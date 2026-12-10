import "./fixtures/no-socket-guard.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { test } from "node:test";
import { Device } from "@mega-yfue/eufy-sdk";
import { wireDeviceEvents } from "../src/device-events.mjs";
import { createState } from "../src/state.mjs";
import { createWsServer } from "../src/ws-server.mjs";

const sn = "fixture-camera";
const stationSn = "fixture-station";
const deviceTypes = { T8425: 47, T8416: 104, T8170: 48 };

function fixture(
  t,
  {
    model = "T8425",
    rtcMedia = true,
    conflicts = [],
    failure,
    privacy,
    parentLink = "consistent",
    hasZoom = true,
  } = {},
) {
  const calls = [];
  const propertyWrites = [];
  const messages = [];
  const telemetry = [];
  const debug = [];
  const device = Device.fromRecord(sn, { model, deviceType: deviceTypes[model], parentSn: stationSn });
  device.setStationContext({ stationModel: "T9000", channelIsUnambiguous: true });
  const reportPrivacy = (value) => device.applyParams({ 6250: value ? "1" : "0" });
  if (privacy !== undefined) reportPrivacy(privacy);
  let lookups = 0;
  const zoom = async (...args) => {
    calls.push(args);
    if (failure) throw new Error(failure);
  };
  const ctx = {
    cfg: {},
    state: createState(),
    dbg: (message) => debug.push(message),
    recordCommand: (outcome, _error, metadata) => telemetry.push({ outcome, metadata }),
    eufy: {
      async getDevice() {
        lookups++;
        return {
          sn,
          stationSn,
          model,
          hasProperty: (name) => device.hasProperty(name),
          getPropertyValue: (name) => device.getPropertyValue(name),
          ptz: () => (hasZoom ? { zoom, preset: () => ({ zoom }) } : {}),
        };
      },
      async setProperty(...args) {
        propertyWrites.push(args);
      },
      getCachedDeviceContext: () => ({ parentLink, rtcMedia }),
      getInventoryConflicts: () => conflicts,
    },
  };
  ctx.state.flags.ready = true;
  const owner = { OPEN: 1, readyState: 1, send: (raw) => messages.push(JSON.parse(raw)) };
  ctx.state.clients.add(owner);
  const ws = createWsServer(ctx, http.createServer());
  t.after(async () => {
    ctx.state.clients.delete(owner);
    await ws.closeWebSocketServer();
  });
  const request = (cmd, fields) =>
    ws.handleMessage(
      owner,
      Buffer.from(
        JSON.stringify({
          id: 1,
          cmd,
          sn,
          ...fields,
        }),
      ),
    );
  const select = (args, action = "lensZoom") => request("device.action", { action, args });
  return {
    calls,
    messages,
    select,
    request,
    propertyWrites,
    telemetry,
    debug,
    device,
    reportPrivacy,
    lookups: () => lookups,
  };
}

test("normal WS action sends once per level without a running stream and publishes ACK state", async (t) => {
  const f = fixture(t);
  assert.equal(f.device.hasProperty("privacy"), false);
  for (const level of [1, 2, 3]) await f.select([level]);
  assert.deepEqual(
    f.calls,
    [1, 2, 3].map((level) => [level, undefined, { requireAcknowledgement: true }]),
  );
  assert.deepEqual(
    f.messages,
    [1, 2, 3].flatMap((level) => [
      { event: "lensZoomChanged", deviceSn: sn, level },
      { id: 1, ok: true, result: null },
    ]),
  );
  assert.deepEqual(
    f.telemetry.map(({ outcome }) => outcome),
    Array(3).fill(["started", "completed"]).flat(),
  );
  assert.deepEqual(
    f.debug,
    Array(3).fill(["device.action lensZoom started", "device.action lensZoom completed"]).flat(),
  );
});

test("new lens zoom models use the same acknowledged action on an eligible route", async (t) => {
  for (const model of ["T8416", "T8170"]) {
    await t.test(model, async (sub) => {
      const f = fixture(sub, { model, privacy: model === "T8416" ? false : undefined });
      assert.equal(f.device.hasProperty("privacy"), model === "T8416");
      await f.select([2]);
      assert.deepEqual(f.calls, [[2, undefined, { requireAcknowledgement: true }]]);
      assert.deepEqual(f.messages, [
        { event: "lensZoomChanged", deviceSn: sn, level: 2 },
        { id: 1, ok: true, result: null },
      ]);
    });
  }
});

test("zoom validates exact integer choices and rejects unsupported model or topology", async (t) => {
  await t.test("invalid arguments never resolve the camera", async (sub) => {
    const f = fixture(sub);
    for (const args of [undefined, [true], ["2"], [0], [4], [1.5], [3, {}], { level: 2 }]) {
      await f.select(args);
      assert.equal(f.messages.pop().code, "command_rejected");
    }
    assert.equal(f.lookups(), 0);
    assert.deepEqual(f.telemetry, []);
  });
  for (const [label, options] of Object.entries({
    T8426: { model: "T8426" },
    T8171: { model: "T8171" },
    T8134: { model: "T8134" },
    T8214: { model: "T8214" },
    "SoloCam without portal media": { model: "T8170", rtcMedia: false },
    "inconsistent parent": { parentLink: "conflicting" },
    conflict: { conflicts: [stationSn] },
    "zoom action missing": { hasZoom: false },
  })) {
    await t.test(label, async (sub) => {
      const f = fixture(sub, options);
      await f.select([1]);
      assert.equal(f.messages.pop().code, "command_unsupported");
      assert.deepEqual(f.calls, []);
      assert.deepEqual(f.telemetry, []);
    });
  }
});

test("T8416 requires privacy to be reported off before lens zoom can send", async (t) => {
  const f = fixture(t, { model: "T8416" });
  assert.equal(f.device.hasProperty("privacy"), true);
  assert.equal(f.device.getPropertyValue("privacy"), undefined);
  await f.select([2]);
  assert.equal(f.messages.pop().code, "command_unsupported");
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.telemetry, []);

  f.reportPrivacy(false);
  await f.select([2]);
  assert.equal(f.messages.pop().ok, true);
  assert.deepEqual(f.calls, [[2, undefined, { requireAcknowledgement: true }]]);

  f.reportPrivacy(true);
  await f.select([3]);
  assert.equal(f.messages.pop().code, "command_unsupported");
  assert.equal(f.calls.length, 1);
});

test("generic actions and property writes cannot bypass lens zoom checks", async (t) => {
  const f = fixture(t);
  for (const action of ["zoom", "preset.zoom", "ptz.zoom"]) {
    await f.select([2], action);
    assert.equal(f.messages.pop().code, "command_unsupported");
  }
  await f.request("device.set", { name: "zoom", value: 2 });
  assert.equal(f.messages.pop().code, "command_unsupported");
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.propertyWrites, []);
  assert.equal(f.lookups(), 0);
});

test("rejection and timeout each surface once without publishing ACK state", async (t) => {
  for (const [code, failure] of Object.entries({
    command_rejected: "rtc: rejected cmd 6203 (err -17)",
    command_ack_timeout: "RTC command ACK timed out; outcome unknown",
  })) {
    await t.test(code, async (sub) => {
      const f = fixture(sub, { failure });
      await f.select([3]);
      assert.equal(f.calls.length, 1);
      assert.deepEqual(f.messages, [{ id: 1, ok: false, code, error: "Operation failed" }]);
      assert.deepEqual(
        f.telemetry.map(({ outcome }) => outcome),
        ["started", "failed"],
      );
      const { elapsedMs } = f.telemetry[1].metadata;
      assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0);
      assert.deepEqual(f.telemetry[1].metadata, { elapsedMs });
    });
  }
});

test("forwards only scoped lens zoom state with unrecognized levels mapped to unknown", () => {
  const eufy = new EventEmitter();
  const events = [];
  const stop = wireDeviceEvents({
    eufy,
    FORWARDED_EVENTS: [],
    bumpActivity() {},
    broadcast: (event) => events.push(event),
  });
  try {
    eufy.emit("lensZoomChanged", { level: 3 });
    for (const level of [1, 2, 3, 4, "3", true, undefined]) {
      eufy.emit("lensZoomChanged", { deviceSn: sn, level, other: "ignored" });
    }
    eufy.emit("lensZoomChanged", { deviceSn: "fixture-indoor", level: 2 });
    eufy.emit("lensZoomChanged", { deviceSn: "fixture-solocam", level: 3 });
    assert.deepEqual(events, [
      ...[1, 2, 3, null, null, null, null].map((level) => ({ event: "lensZoomChanged", deviceSn: sn, level })),
      { event: "lensZoomChanged", deviceSn: "fixture-indoor", level: 2 },
      { event: "lensZoomChanged", deviceSn: "fixture-solocam", level: 3 },
    ]);
  } finally {
    stop();
  }
  assert.equal(eufy.listenerCount("lensZoomChanged"), 0);
});
