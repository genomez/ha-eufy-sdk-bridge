import "./fixtures/no-socket-guard.mjs";
import { setImmediate, setTimeout } from "node:timers/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { createStateInventoryFixture } from "./helpers/state-inventory-fixture.mjs";

// Run from the bridge root. Optional arguments select the SDK bundle and bridge src directory.
const [sdkPath, bridgePath = "src"] = process.argv.slice(2);
const sdk = await import(sdkPath ? pathToFileURL(resolve(sdkPath)).href : "@mega-yfue/eufy-sdk");
const fromBridge = (file) => import(pathToFileURL(resolve(bridgePath, file)).href);
const [{ createDeviceView }, { wireDeviceEvents }, { redactSecrets }, { createState }] = await Promise.all([
  fromBridge("device-view.mjs"),
  fromBridge("device-events.mjs"),
  fromBridge("redact.mjs"),
  fromBridge("state.mjs"),
]);
const { Device } = sdk;
const { eufy, fixtures, session, station, parameterCount, reportValue } = createStateInventoryFixture(sdk);

let stages = {};
const samples = {};
function record(label, started) {
  (stages[label] ??= []).push(performance.now() - started);
}
function measure(label, callback) {
  const started = performance.now();
  try {
    return callback();
  } finally {
    record(label, started);
  }
}
function wrap(object, method, label) {
  const original = object[method];
  object[method] = function (...args) {
    return measure(label, () => original.apply(this, args));
  };
}
wrap(Device, "fromRecord", "model construction");
wrap(Device.prototype, "describe", "device manifest");
wrap(Device.prototype, "applyParams", "property application");
wrap(Device.prototype, "bindActions", "model binding");
wrap(Device.prototype, "reresolve", "model resolution");
wrap(eufy, "onRtcFrame", "application and fanout");
wrap(session, "information", "command callback");

const ctx = {
  eufy,
  state: createState(),
  dbg() {},
  bumpActivity() {},
  DETECTION_EVENTS: new Set(),
  FORWARDED_EVENTS: ["propertyChanged"],
  broadcast(event) {
    measure("event serialization", () => redactSecrets(JSON.stringify(event)));
  },
};
Object.assign(ctx, createDeviceView(ctx));
wrap(ctx, "propertyEvent", "bridge property projection");
const stop = wireDeviceEvents(ctx);
const parse = JSON.parse;
const wallNow = Date.now;
Date.now = () => Date.UTC(2026, 10, 28);
eufy.evidenceOwner().runtimeGeneration = "00000000-0000-4000-8000-000000000000";
JSON.parse = function (input, ...args) {
  if (typeof input === "string" && input.startsWith('{"params":[{"channel":'))
    return measure("information JSON parse", () => parse(input, ...args));
  return parse(input, ...args);
};

function collect(phase) {
  for (const [label, values] of Object.entries(stages)) {
    const records = (samples[`${phase}: ${label}`] ??= []);
    records.push({
      calls: values.length,
      total: values.reduce((sum, value) => sum + value, 0),
      max: Math.max(...values),
    });
  }
}
async function list() {
  const started = performance.now();
  const tick = setImmediate().then(() => record("delay until next loop turn", started));
  const devices = await ctx.deviceList();
  record("list wall", started);
  assert.equal(devices.length, fixtures.length);
  assert.ok(devices.every((device) => !device.error));
  const inventoryEvidence = ctx.getInventoryEvidence(devices);
  const json = measure("WS list serialization", () => redactSecrets(JSON.stringify({ devices, inventoryEvidence })));
  await tick;
  return createHash("sha256").update(json).digest("hex");
}
try {
  await list();
  const golden = await list();
  const output = createHash("sha256");
  for (let run = 0; run < 12; run++) {
    stages = {};
    reportValue(run % 2);
    const result = await eufy.refreshDeviceState(station);
    assert.ok(result.parametersUpdated > 0);
    collect("RTC");
    stages = {};
    output.update(await list());
    collect("changed list");
    stages = {};
    output.update(await list());
    collect("unchanged list");
  }
  const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const delayed = [];
  for (const delayMs of [200, 1_000]) {
    eufy.api.getDeviceParamList = async () => {
      await setTimeout(delayMs);
      return { params: [] };
    };
    const times = [];
    for (let run = 0; run < 3; run++) {
      stages = {};
      output.update(await list());
      times.push(...stages["list wall"]);
    }
    delayed.push({ lookupMs: delayMs, medianListMs: Number(median(times).toFixed(2)) });
  }
  console.log(
    JSON.stringify({
      roster: fixtures.length,
      parameters: parameterCount,
      golden,
      listOutput: output.digest("hex"),
      delayed,
    }),
  );
  console.table(
    Object.fromEntries(
      Object.entries(samples).map(([key, records]) => [
        key,
        {
          calls: median(records.map((r) => r.calls)),
          "median total ms": median(records.map((r) => r.total)).toFixed(2),
          "max call ms": Math.max(...records.map((r) => r.max)).toFixed(2),
        },
      ]),
    ),
  );
} finally {
  JSON.parse = parse;
  Date.now = wallNow;
  stop();
  eufy.rtc.close();
}
