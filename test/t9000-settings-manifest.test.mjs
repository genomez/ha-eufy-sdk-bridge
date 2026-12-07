import "./fixtures/no-socket-guard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { EufyMega, StateConvergenceError } from "@mega-yfue/eufy-sdk";
import { createDeviceView } from "../src/device-view.mjs";
import { createState } from "../src/state.mjs";
import { commandFailureEvent } from "../src/pilot-log.mjs";
import { wireDeviceEvents } from "../src/device-events.mjs";
import { createWsServer } from "../src/ws-server.mjs";

const params = {
  1010: "1",
  1035: "0",
  1045: "1",
  1204: "1",
  1207: "0",
  1230: "50",
  1240: "1",
  1241: "1",
  1288: "0",
  1400: "0",
  1401: "50",
  1403: "1",
  1421: JSON.stringify({
    schedule: [{ day: 1, latitude: "private-value", nested: { longtitude: "private-value", start: 2 } }],
    latitude: "private-value",
    longtitude: "private-value",
  }),
  1422: JSON.stringify({
    enable: 1,
    time: 30,
    brightness: 50,
    mode: 1,
    schedule: [],
    latitude: "private-value",
    longtitude: "private-value",
  }),
  1702: "1",
  1703: "1",
  1704: "1",
  1705: "1",
  1708: "50",
  1716: "1",
  2731: JSON.stringify({ cur_mode: 0, mode_0: { quality: 3 }, mode_1: { quality: 2 } }),
  6090: "1",
};
export async function sdkFixture(model, deviceType, parent = "T9000", parameterValues = params) {
  const eufy = new EufyMega({
    email: "fixture@example.invalid",
    password: "fixture",
    autoRealtime: false,
    pollMs: 0,
    storedSnapshotCache: false,
  });
  eufy.registry.devices = [
    {
      sn: "fixture-station",
      stationSn: "fixture-station",
      model: parent,
      params: {},
      raw: { device_type: parent === "T9000" ? 27 : 18 },
    },
    {
      sn: "fixture-camera",
      stationSn: "fixture-station",
      model,
      params: parameterValues,
      ...(6243 in parameterValues ? { deviceClass: "camera" } : {}),
      api: "mega",
      category: "eufy_security",
      raw: { parent_sn: "fixture-station", device_channel: 2, device_type: deviceType },
    },
  ];
  eufy.mega.getDeviceParamList = async () => ({
    params: Object.entries(parameterValues).map(([param_type, param_value]) => ({
      param_type: Number(param_type),
      param_value,
    })),
  });
  eufy.getDevices = async () => eufy.registry.devices;
  const view = createDeviceView({ eufy, state: createState() });
  const dev = await view.getDevice("fixture-camera");
  return { eufy, dev, view };
}

const dualView = { 0: "Single View", 12: "Dual View" };
const watchView = { 2: "PiP top-left", 3: "PiP top-right", 4: "PiP bottom-left", 5: "PiP bottom-right", 12: "Stacked" };

for (const [model, type, parent, options] of [
  ["T8425", 47, "T9000", dualView],
  ["T8416", 104, "T9000", dualView],
  ["T8214", 94, "T9000", watchView],
  ["T8426", 45, "T9000"],
  ["T8425", 47, "T8030"],
]) {
  test(`View Mode manifest and normal set path for ${model} on ${parent}`, async () => {
    const { eufy, dev, view } = await sdkFixture(model, type, parent, { ...params, 6243: model === "T8214" ? "2" : "0" });
    const output = [];
    const state = createState();
    state.flags.ready = true;
    const socket = { OPEN: 1, readyState: 1, send: (raw) => output.push(JSON.parse(raw)) };
    const server = createWsServer(
      {
        eufy,
        state,
        cfg: {},
        dbg() {},
        authStatus: () => ({ state: "ok" }),
        getDevice: view.getDevice,
        propertySpecs: view.propertySpecs,
        decodedProperties: view.decodedProperties,
      },
      http.createServer(),
    );
    const request = async (cmd, args = {}) => {
      await server.handleMessage(socket, Buffer.from(JSON.stringify({ id: 1, cmd, sn: dev.sn, ...args })));
      return output.at(-1);
    };
    try {
      const reply = await request("device.properties");
      assert.equal(reply.ok, true);
      const spec = reply.properties.find(({ name }) => name === "viewMode");
      let sent = 0;
      let requested;
      let report;
      let missingAck = false;
      eufy.rtc.dispatchCommandWithReceipt = async (_target, command, options) => {
        sent++;
        assert.equal(command.cmd, 6243);
        assert.equal(command.channel, 2);
        assert.equal(command.payload.video_type, requested);
        options.onSent(Date.now());
        if (missingAck) throw new Error("RTC command ACK timed out; outcome unknown");
        const frame = {
          commandId: 1103,
          channel: 255,
          segment: 0,
          isResponse: 0,
          linkType: 3,
          data: { params: [{ channel: 2, param_type: 6243, param_value: report }] },
        };
        eufy.onRtcFrame("fixture-station", frame, { readGeneration: 1 });
        options.onInformation({ frame, notificationCorrelation: "temporal-only" });
        return { status: "acknowledged", sendAttempted: true, effect: "unconfirmed" };
      };
      const write = (value) => {
        requested = value;
        return request("device.set", { name: "viewMode", value });
      };
      if (!options) {
        assert.equal(spec, undefined);
        assert.equal((await write(12)).ok, false);
        assert.equal(sent, 0);
        return;
      }
      assert.equal(spec.writable, true);
      assert.deepEqual(spec.enumValues, options);
      assert.equal((await write(model === "T8214" ? 0 : 2)).ok, false);
      assert.equal(sent, 0);
      for (const value of Object.keys(options).map(Number)) {
        report = value;
        assert.equal((await write(value)).ok, true);
        assert.equal((await view.describeDevice(dev.sn)).state.viewMode, value);
        assert.equal(view.propertyEvent({ deviceSn: dev.sn, property: "viewMode", value }).value, value);
      }
      report = 7;
      assert.deepEqual(await write(12), { id: 1, ok: false, error: "Operation failed", code: "view_mode_unconfirmed" });
      assert.equal(view.propertyEvent({ deviceSn: dev.sn, property: "viewMode" }).value, null);
      assert.equal((await view.describeDevice(dev.sn)).state.viewMode, undefined);
      missingAck = true;
      assert.equal((await write(12)).code, "command_ack_timeout");
      assert.equal(sent, Object.keys(options).length + 2);
    } finally {
      await server.closeWebSocketServer();
      await eufy.disconnect();
    }
  });
}

for (const [model, type] of [
  ["T8425", 47],
  ["T8426", 87],
]) {
  test(`${model} and T9000 retained and joined summaries match ordinary SDK reads`, async (t) => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { eufy, dev, view } = await sdkFixture(model, type);
    t.after(() => eufy.disconnect());
    const devices = eufy.registry.devices;
    devices[0].params[1224] = "1";
    const station = await view.getDevice("fixture-station");
    dev.applyParams({ 65001: "fixture-value" });
    const models = new Map([
      [station.sn, station],
      [dev.sn, dev],
    ]);
    const scope = { epoch: 0 };
    const snapshot = {
      devices,
      inventoryEvidence: {
        version: 1,
        generation: 1,
        completedAtMs: 10,
        quality: "complete",
        attempted: 1,
        failed: 0,
        lastCompleteSuccessMs: 10,
        rows: Object.fromEntries(devices.map(({ sn }) => [sn, { quality: "fresh", lastSuccessfulObservationMs: 10 }])),
      },
    };
    const sdk = {
      api: { auth: { userId: "fixture" } },
      getInventoryScope: () => scope,
      getInventorySnapshot: () => snapshot,
      getDevicesWithInventory: async () => snapshot,
      getDevice: async (sn) => models.get(sn),
    };
    let publication;
    const host = createDeviceView({
      eufy: sdk,
      state: createState(),
      recordings: { syncInventory: () => publication?.promise },
    });
    const withoutInventoryEvidence = (summaries) => summaries.map(({ inventoryEvidence, ...summary }) => summary);
    const ordinary = await host.deviceList();
    assert.equal(ordinary[0].decodedState.arming.mode, 1);
    const camera = ordinary[1];
    assert.equal(camera.state.lightSchedule, "null");
    assert.deepEqual(JSON.parse(camera.decodedState.light.lightSchedule), [{ day: 1, nested: { start: 2 } }]);
    assert.equal(camera.decodedState.light.isOn, false);
    assert.equal(typeof camera.decodedState.camera.recordingQuality, "number");
    assert.equal(typeof camera.decodedState.camera.statusLed, "boolean");
    assert.equal(camera.state.unknown_65001, "fixture-value");

    const refresh = t.mock.fn(async () => {});
    for (const device of models.values()) device.setFreshnessPolicy({ staleAfterMs: -1, refresh });
    const cloud = Promise.withResolvers();
    sdk.getDevicesWithInventory = () => cloud.promise;
    const first = host.deviceList({ host: true });
    now = 8000;
    t.mock.timers.tick(8000);
    const retained = await first;
    assert.equal(host.getInventoryEvidence(retained).quality, "retained");
    assert.deepEqual(withoutInventoryEvidence(retained), withoutInventoryEvidence(ordinary));

    const revisions = [station.projectionRevision, dev.projectionRevision];
    station.applyParams({ 1224: "0" });
    dev.applyParams({ 1400: "1", 65001: "updated-value" });
    assert.ok(station.projectionRevision > revisions[0]);
    assert.ok(dev.projectionRevision > revisions[1]);
    const updated = await host.deviceList({ host: true });
    assert.equal(host.getInventoryEvidence(updated).quality, "retained");
    assert.equal(updated[0].decodedState.arming.mode, 0);
    assert.equal(updated[1].decodedState.light.isOn, true);
    assert.equal(updated[1].state.unknown_65001, "updated-value");
    assert.equal(refresh.mock.callCount(), 0);

    const independent = createDeviceView({
      eufy: { ...sdk, getDevicesWithInventory: async () => snapshot },
      state: createState(),
    });
    assert.deepEqual(withoutInventoryEvidence(updated), withoutInventoryEvidence(await independent.deviceList()));
    assert.equal(refresh.mock.callCount(), 2);
    cloud.resolve(snapshot);
    await new Promise(setImmediate);

    publication = Promise.withResolvers();
    const original = host.deviceList({ host: true });
    await new Promise(setImmediate);
    dev.applyParams({ 1400: "0" });
    station.applyParams({ 1224: "1" });
    const joiner = host.deviceList({ host: true });
    publication.resolve();
    const [preUpdate, joined] = await Promise.all([original, joiner]);
    assert.equal(preUpdate[0].decodedState.arming.mode, 0);
    assert.equal(preUpdate[1].decodedState.light.isOn, true);
    assert.equal(host.getInventoryEvidence(joined).quality, "complete");
    assert.equal(joined[0].decodedState.arming.mode, 1);
    assert.equal(joined[1].decodedState.light.isOn, false);
    assert.deepEqual(withoutInventoryEvidence(joined), withoutInventoryEvidence(await independent.deviceList()));
  });
}

for (const [model, type] of [
  ["T8425", 47],
  ["T8416", 104],
  ["T8170", 48],
  ["T8214", 93],
  ["T8134", 19],
  ["T8171", 48],
  ["T8426", 87],
])
  test(`${model} uses real bound SDK metadata and safe settings snapshots`, async () => {
    const { dev, view } = await sdkFixture(model, type);
    const manifest = view.decodedProperties(dev);
    const reads = manifest.details.flatMap((c) => c.reads);
    // App-verified extra tiers: T8416 Ultra 4K = 4, T8170 Auto = 0.
    const qualityLabels =
      model === "T8416"
        ? { 1: "720P", 2: "1080P", 3: "2K", 4: "4K" }
        : model === "T8170"
          ? { 0: "Auto", 1: "720P", 2: "1080P", 3: "3K" }
          : { 1: "720P", 2: "1080P", 3: "3K" };
    assert.deepEqual(reads.find((r) => r.property === "recordingQuality").labels, qualityLabels);
    assert.deepEqual(view.propertySpecs(dev).find((p) => p.name === "recordingQuality").enumValues, qualityLabels);
    assert.equal(typeof dev.camera().setPrivacy, model === "T8416" ? "function" : "undefined");
    assert.equal(
      view.propertySpecs(dev).find((p) => p.name === "privacy")?.writable,
      model === "T8416" ? true : undefined,
    );
    if (["T8425", "T8426"].includes(model)) {
      for (const name of [
        "brightness",
        "spotlightEnabled",
        "motionLightEnabled",
        "motionLightDuration",
        "motionLightBrightness",
        "motionLightMode",
        "lightSchedule",
      ])
        assert.equal(reads.find((r) => r.property === name)?.writable, true, name);
      const cold = await view.describeDevice("fixture-camera");
      assert.equal(JSON.stringify(cold.state).includes("private-value"), false);
      const summary = await view.describeDevice("fixture-camera");
      assert.equal(JSON.stringify(summary.state).includes("private-value"), false);
      assert.equal(JSON.stringify(summary.decodedState).includes("private-value"), false);
      assert.deepEqual(JSON.parse(summary.decodedState.light.lightSchedule), [{ day: 1, nested: { start: 2 } }]);
    }
    if (["T8134", "T8170"].includes(model)) assert.equal(reads.find((r) => r.property === "light")?.writable, false);
    for (const name of ["enabled", "statusLed"])
      assert.equal(reads.find((r) => r.property === name)?.writable, true, name);
    if (model === "T8171") {
      // The station never reports 1207 for this model, so the flip is offered as a write-only setting.
      assert.equal(
        reads.find((r) => r.property === "imageFlipped"),
        undefined,
      );
      assert.deepEqual(
        view
          .propertySpecs(dev)
          .filter((p) => p.name === "imageFlipped")
          .map((p) => [p.writable, p.writeOnly]),
        [[true, true]],
      );
    } else assert.equal(reads.find((r) => r.property === "imageFlipped")?.writable, true, "imageFlipped");
  });

test("T8426 advertises preset list and preview in the projected P2P device manifest", async () => {
  const { dev, view } = await sdkFixture("T8426", 87, "T8030");
  const ptz = view.decodedProperties(dev).details.find(({ accessor }) => accessor === "ptz");
  assert.ok(ptz?.undescribedActions.includes("preset.list"));
  assert.ok(ptz.undescribedActions.includes("preset.preview"));
});

test("T8426 advertises preset preview on T9000 without offering preset list", async () => {
  const { dev, view } = await sdkFixture("T8426", 87);
  const ptz = view.decodedProperties(dev).details.find(({ accessor }) => accessor === "ptz");
  assert.ok(ptz?.undescribedActions.includes("preset.preview"));
  assert.equal(ptz.undescribedActions.includes("preset.list"), false);
  assert.equal(
    ptz.actions.some(({ name }) => name === "preset.list"),
    false,
  );
});

test("non-T9000 recording options remain the SDK's legacy labels", async () => {
  const { dev, view } = await sdkFixture("T8425", 47, "T8030");
  assert.deepEqual(
    view
      .decodedProperties(dev)
      .details.flatMap((c) => c.reads)
      .find((r) => r.property === "recordingQuality").labels,
    { 1: "HD (720P)", 2: "Full HD (1080P)", 3: "Max" },
  );
});

test("structured light changes invalidate every decoded setting without publishing null or config", async () => {
  const { eufy, view } = await sdkFixture("T8425", 47);
  const output = [];
  const stop = wireDeviceEvents({
    eufy,
    state: createState(),
    cfg: {},
    dbg() {},
    bumpActivity() {},
    FORWARDED_EVENTS: ["propertyChanged"],
    DETECTION_EVENTS: new Set(),
    broadcast: (event) => output.push(event),
    eventLog() {},
    propertyEvent: view.propertyEvent,
  });
  try {
    for (const property of ["motionLightEnabled", "lightSchedule"])
      eufy.emit("propertyChanged", {
        deviceSn: "fixture-camera",
        property,
        value: { enable: 0, time: 45, brightness: 75, mode: 2, latitude: "private-value" },
      });
    assert.equal(output.length, 2);
    for (const event of output) {
      assert.equal(event.event, "propertyChanged");
      assert.equal(Object.hasOwn(event, "value"), false);
      assert.equal(JSON.stringify(event).includes("private-value"), false);
    }
    const snapshot = await view.describeDevice("fixture-camera");
    assert.equal(snapshot.decodedState.light.motionLightDuration, 30);
    assert.equal(snapshot.decodedState.light.motionLightBrightness, 50);
    assert.equal(snapshot.decodedState.light.motionLightMode, 1);
  } finally {
    stop();
    await eufy.disconnect();
  }
});
for (const [model, type] of [
  ["T8425", 47],
  ["T8426", 87],
])
  test(`${model} app composite reports invalidate the scalar primary and refresh every sibling`, async () => {
    const { eufy, dev, view } = await sdkFixture(model, type);
    const output = [];
    const announced = [];
    eufy.on("propertyChanged", (event) => announced.push(event));
    const stop = wireDeviceEvents({
      eufy,
      state: createState(),
      cfg: {},
      dbg() {},
      bumpActivity() {},
      FORWARDED_EVENTS: ["propertyChanged"],
      DETECTION_EVENTS: new Set(),
      broadcast: (event) => output.push(event),
      eventLog() {},
      propertyEvent: view.propertyEvent,
    });
    let config = JSON.parse(params[1422]);
    try {
      for (const patch of [{ mode: 0 }, { time: 180 }, { brightness: 75 }, { enable: 0 }]) {
        config = { ...config, ...patch };
        output.length = 0;
        announced.length = 0;
        eufy.applyRealtimeState("fixture-camera", { 1422: JSON.stringify(config) });
        assert.equal(announced.length, 1);
        assert.equal(announced[0].property, "motionLightEnabled");
        assert.equal(announced[0].value, config.enable === 1);
        assert.equal(output.length, 1);
        assert.equal(output[0].property, "motionLightEnabled");
        assert.equal(Object.hasOwn(output[0], "value"), false);
        assert.equal(JSON.stringify(output).includes("private-value"), false);
        const snapshot = (await view.describeDevice("fixture-camera")).decodedState.light;
        assert.equal(snapshot.motionLightMode, config.mode);
        assert.equal(snapshot.motionLightDuration, config.time);
        assert.equal(snapshot.motionLightBrightness, config.brightness);
        assert.equal(snapshot.motionLightEnabled, config.enable === 1);
      }
      output.length = 0;
      eufy.applyRealtimeState("fixture-camera", { 1422: JSON.stringify(config) });
      assert.equal(output.length, 0);
      // RTC receipts project through the same function and must keep the switch value.
      for (const enabled of [true, false]) {
        const receipt = view.propertyEvent({
          deviceSn: "fixture-camera",
          property: "motionLightEnabled",
          value: enabled,
        });
        assert.equal(receipt.value, enabled);
      }
    } finally {
      stop();
      await eufy.disconnect();
    }
  });

test("sanitized RTC errors retain their finite command outcome", () => {
  for (const [message, outcome] of [
    ["rtc: rejected cmd 1700 (err -17)", "command_rejected"],
    ["RTC command channel not open, cmd 1700 not sent", "command_not_sent"],
    ["RTC session closed before command send", "command_session_closed"],
    ["RTC command kind or scalar shape is not routable", "command_unsupported"],
  ])
    assert.equal(commandFailureEvent(new Error(message)), outcome);
});

test("reviewed T9000 controls have usable topology gates and compatible volume reads", async () => {
  for (const [model, type] of [
    ["T8134", 19],
    ["T8214", 93],
  ]) {
    const { eufy, dev, view } = await sdkFixture(model, type);
    try {
      const reads = view.decodedProperties(dev).details.flatMap((d) => d.reads);
      assert.equal(reads.find((r) => r.property === "light")?.writable, model === "T8214");
      assert.equal((await view.describeDevice("fixture-station")).canReboot, false);
      if (model === "T8214") {
        assert.equal(reads.find((r) => r.property === "recordingQuality")?.writable, false);
        assert.equal(reads.find((r) => r.property === "ringtoneVolume")?.writable, true);
        assert.equal(dev.getPropertyValue("ringtoneVolume"), 50);
        const ringtone = view.propertySpecs(dev).find((p) => p.name === "ringtoneVolume");
        assert.equal(ringtone.writeOnly, undefined);
        assert.deepEqual([ringtone.min, ringtone.max], [0, 100]);
      }
      const station = await view.getDevice("fixture-station");
      const prompt = view.propertySpecs(station).find((p) => p.name === "promptVolume");
      assert.equal(prompt.writeOnly, true);
      assert.deepEqual([prompt.min, prompt.max], [0, 100]);
    } finally {
      await eufy.disconnect();
    }
  }
});

test("T8214 projects a writable spotlight and forwards fresh station observations", async () => {
  const { eufy, dev, view } = await sdkFixture("T8214", 94);
  const output = [];
  const stop = wireDeviceEvents({
    eufy,
    state: createState(),
    cfg: {},
    dbg() {},
    bumpActivity() {},
    FORWARDED_EVENTS: ["propertyChanged"],
    DETECTION_EVENTS: new Set(),
    broadcast: (event) => output.push(event),
    eventLog() {},
    propertyEvent: view.propertyEvent,
  });
  try {
    const light = view.propertySpecs(dev).find((spec) => spec.name === "light");
    assert.equal(light.type, "bool");
    assert.equal(light.writable, true);
    assert.equal(light.boundedStateWrites, undefined);
    for (const value of [true, false]) {
      eufy.onRtcFrame("fixture-station", {
        commandId: 1103,
        channel: 255,
        segment: 0,
        isResponse: 0,
        linkType: 3,
        data: { params: [{ channel: 2, param_type: 1400, param_value: Number(value) }] },
      });
      const report = output.at(-1);
      assert.equal(report.event, "propertiesObserved");
      assert.equal(report.deviceSn, "fixture-camera");
      assert.equal(report.source, "rtc");
      assert.deepEqual(report.properties, { light: value });
      assert.equal(dev.getPropertyValue("light"), value);
    }
  } finally {
    stop();
    await eufy.disconnect();
  }
});

test("legacy station reboot and light controls remain available", async () => {
  const { eufy, dev, view } = await sdkFixture("T8134", 19, "T8030");
  try {
    assert.equal((await view.describeDevice("fixture-station")).canReboot, true);
    assert.equal(
      view
        .decodedProperties(dev)
        .details.flatMap((d) => d.reads)
        .find((r) => r.property === "light")?.writable,
      true,
    );
  } finally {
    await eufy.disconnect();
  }
});

test("device.set forwards a write-driven T8416 privacy receipt and reports unconfirmed writes", async () => {
  const { eufy, dev, view } = await sdkFixture("T8416", 104);
  const output = [];
  const ctx = {
    eufy,
    state: createState(),
    cfg: {},
    dbg() {},
    authStatus: () => ({ state: "ok" }),
    FORWARDED_EVENTS: ["propertyChanged"],
    DETECTION_EVENTS: new Set(),
    broadcast: (event) => output.push(event),
    eventLog() {},
    bumpActivity() {},
    propertyEvent: view.propertyEvent,
  };
  ctx.state.flags.ready = true;
  const stop = wireDeviceEvents(ctx);
  const { wss, closeWebSocketServer } = createWsServer(ctx, http.createServer());
  const socket = new EventEmitter();
  Object.assign(socket, { OPEN: 1, readyState: 1, send: (raw) => output.push(JSON.parse(raw)), terminate() {} });
  wss.emit("connection", socket, {});
  const write = async (id, value) => {
    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          id,
          cmd: "device.set",
          sn: "fixture-camera",
          name: "privacy",
          value,
        }),
      ),
    );
    for (let turn = 0; turn < 20; turn++) {
      await new Promise(setImmediate);
      const reply = output.find((row) => row.id === id);
      if (reply) return reply;
    }
    throw new Error("fixture write did not settle");
  };
  try {
    eufy.rtc.getSessionScope = () => ({ station: "fixture-station", sessionGeneration: 1 });
    let updateTime;
    eufy.rtc.dispatchCommandWithReceipt = async (_sn, command, options) => {
      assert.equal(command.kind, "set-channel-payload");
      assert.deepEqual(command.payload, { switch: 1 });
      const sentAt = Date.now();
      updateTime = Math.floor(sentAt / 1000);
      options.onSent(sentAt);
      eufy.onRtcFrame(
        "fixture-station",
        {
          commandId: 1351,
          cmd: 1103,
          channel: 255,
          segment: 0,
          isResponse: 0,
          linkType: 3,
          data: {
            cmd: 1103,
            db_bypass_str: [{ channel: 2, param_type: 6250, param_value: "MQ==", update_time: updateTime }],
          },
        },
        { sessionGeneration: 1, sequence: 1, receivedAtMonotonicMs: performance.now() },
      );
      return { status: "acknowledged", sendAttempted: true, effect: "unconfirmed" };
    };
    assert.equal((await write(1, true)).ok, true);
    assert.equal(dev.getPropertyValue("privacy"), true);
    const event = output.find((row) => row.event === "propertiesObserved" && row.properties?.privacy === true);
    assert.equal(event?.evidence?.privacy?.source, "rtc_push");
    assert.equal(event?.evidence?.privacy?.producerTimeMs, updateTime * 1000);
    assert.ok(output.indexOf(event) < output.findIndex((row) => row.id === 1));

    eufy.setProperty = async () => {
      throw new StateConvergenceError({
        sn: "fixture-camera",
        property: "privacy",
        param: 6250,
        expected: false,
        timeoutMs: 5000,
      });
    };
    assert.deepEqual(await write(2, false), {
      id: 2,
      ok: false,
      code: "privacy_unconfirmed",
      error: "Operation failed",
    });
  } finally {
    stop();
    ctx.state.clients.clear();
    await closeWebSocketServer();
    await eufy.disconnect();
  }
});
