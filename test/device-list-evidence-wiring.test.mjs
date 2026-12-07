import "./fixtures/no-socket-guard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createDeviceView } from "../src/device-view.mjs";
import { createState } from "../src/state.mjs";
import { createWsServer } from "../src/ws-server.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function fixture(t) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(Date, "now", () => Date.UTC(2026, 9, 23));
  const state = createState();
  state.flags.ready = true;
  const scope = { epoch: 0 };
  const rows = [
    { sn: "A", stationSn: "S", model: "T8423", raw: { device_channel: 0 } },
    { sn: "S", model: "T9000" },
  ];
  const calls = { roster: 0, models: [], storage: 0, health: 0 };
  let roster = async () => rows;
  let model = async (sn) => ({
    sn,
    stationSn: "S",
    describe: () => ({ sn, model: sn === "A" ? "T8423" : "T9000", capabilities: sn === "A" ? ["camera"] : [] }),
    getProperties: () => ({}),
  });
  const defaultModel = model;
  const ctx = {
    eufy: {
      getInventoryScope: () => scope,
      async getDevices() {
        calls.roster++;
        return roster();
      },
      async getDevice(sn) {
        calls.models.push(sn);
        return model(sn);
      },
    },
    state,
    syncStorageTelemetryDevices() {
      calls.storage++;
    },
    syncCameraHealthDevices() {
      calls.health++;
    },
  };
  Object.assign(ctx, createDeviceView(ctx));
  return {
    ctx,
    calls,
    rows,
    defaultModel,
    time(value) {
      now = value;
    },
    roster(value) {
      roster = value;
    },
    model(value) {
      model = value;
    },
  };
}

test("deviceList wires fresh roster and parallel description timing while preserving ordered summaries and topology", async (t) => {
  const f = fixture(t);
  const roster = deferred();
  const camera = deferred();
  const station = deferred();
  f.roster(() => roster.promise);
  f.model((sn) => (sn === "A" ? camera.promise : station.promise));
  const pending = f.ctx.deviceList();
  await tick();
  assert.equal(f.calls.roster, 1);
  assert.deepEqual(f.calls.models, []);
  f.time(2000);
  roster.resolve(f.rows);
  await tick();
  assert.deepEqual(f.calls.models, ["A", "S"], "all descriptions start before either resolves");
  f.time(7000);
  station.resolve(await f.defaultModel("S"));
  await tick();
  f.time(7001);
  camera.resolve(await f.defaultModel("A"));
  const summaries = await pending;
  assert.deepEqual(
    summaries.map((item) => item.sn),
    ["A", "S"],
  );
  assert.equal(summaries[0].stream, "/stream/A");
  assert.equal(f.calls.storage, 1);
  assert.equal(f.calls.health, 1);
  const before = f.calls.roster;
  const topology = await f.ctx.resolveMediaTopology("A");
  assert.equal(topology.station, "S");
  assert.equal(f.calls.roster, before, "published topology remains usable without a roster lookup");
  assert.deepEqual(f.ctx.getDeviceListEvidence().recent[0], {
    startedAtMs: Date.UTC(2026, 9, 23),
    durationMs: 7001,
    outcome: "succeeded",
    roster: { source: "fresh_sdk", durationMs: 2000 },
    describe: {
      durationMs: 5001,
      deviceCount: 2,
      completedCount: 2,
      maxDurationMs: 5001,
      slowCount: 1,
      failedCount: 0,
    },
  });
});

test("overlapping lists share only the in-flight roster and the next list refreshes after settlement", async (t) => {
  const f = fixture(t);
  const roster = deferred();
  f.roster(() => roster.promise);
  const first = f.ctx.deviceList();
  await tick();
  f.time(1000);
  const second = f.ctx.deviceList();
  await tick();
  assert.equal(f.calls.roster, 1);
  f.time(3000);
  roster.resolve(f.rows);
  await Promise.all([first, second]);
  let evidence = f.ctx.getDeviceListEvidence();
  assert.deepEqual(
    evidence.recent.map((item) => item.roster),
    [
      { source: "fresh_sdk", durationMs: 3000 },
      { source: "shared_listing", durationMs: 2000 },
    ],
  );
  assert.deepEqual(f.calls.models, ["A", "S"], "model promise sharing remains intact");
  f.roster(async () => f.rows);
  await f.ctx.deviceList();
  assert.equal(f.calls.roster, 2);
  evidence = f.ctx.getDeviceListEvidence();
  assert.equal(evidence.recent.at(-1).roster.source, "fresh_sdk");
});

test("settled roster is not reused while descriptions from an earlier list remain pending", async (t) => {
  const f = fixture(t);
  const model = deferred();
  f.model(() => model.promise);
  const first = f.ctx.deviceList();
  await tick();
  const second = f.ctx.deviceList();
  await tick();
  assert.equal(f.calls.roster, 2);
  model.resolve(await f.defaultModel("S"));
  await Promise.all([first, second]);
  assert.ok(f.ctx.getDeviceListEvidence().recent.every((item) => item.roster.source === "fresh_sdk"));
});

test("per-device catch preserves partial summaries and failure evidence across later successful lists", async (t) => {
  const f = fixture(t);
  f.model(async (sn) => {
    if (sn === "A") throw new Error("synthetic private description failure");
    return f.defaultModel(sn);
  });
  const rows = await f.ctx.deviceList();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].sn, "A");
  assert.ok(rows[0].error);
  assert.equal(rows[1].sn, "S");
  const first = f.ctx.getDeviceListEvidence();
  assert.equal(first.recent[0].outcome, "partial_failure");
  assert.equal(first.recent[0].describe.failedCount, 1);
  assert.equal(first.recent[0].describe.completedCount, 2);
  f.model(f.defaultModel);
  for (let i = 0; i < 21; i++) await f.ctx.deviceList();
  const evidence = f.ctx.getDeviceListEvidence();
  assert.ok(evidence.recent.every((item) => item.outcome === "succeeded"));
  assert.equal(evidence.slowOrFailedRecent.length, 1);
  assert.deepEqual(evidence.slowOrFailedRecent[0], first.recent[0]);
  assert.equal(JSON.stringify(evidence).includes("private"), false);
  assert.equal(JSON.stringify(evidence).includes('"sn"'), false);
});

test("rejected shared roster retains both failed callers, original rejection and subsequent fresh lookup", async (t) => {
  const f = fixture(t);
  const roster = deferred();
  f.roster(() => roster.promise);
  const first = f.ctx.deviceList();
  const second = f.ctx.deviceList();
  const failure = new Error("synthetic private roster failure");
  const failures = Promise.all([
    assert.rejects(first, (error) => error === failure),
    assert.rejects(second, (error) => error === failure),
  ]);
  await tick();
  f.time(5001);
  roster.reject(failure);
  await failures;
  const evidence = f.ctx.getDeviceListEvidence();
  assert.deepEqual(
    evidence.recent.map((item) => item.roster.source),
    ["fresh_sdk", "shared_listing"],
  );
  assert.ok(evidence.recent.every((item) => item.outcome === "failed" && item.roster.durationMs === 5001));
  assert.equal(evidence.slowOrFailedRecent.length, 2);
  assert.deepEqual(f.calls.models, []);
  assert.equal(JSON.stringify(evidence).includes("private"), false);
  f.roster(async () => f.rows);
  await f.ctx.deviceList();
  assert.equal(f.calls.roster, 2);
});

test("empty roster succeeds and evidence getters neither refresh nor share mutable data", async (t) => {
  const f = fixture(t);
  const empty = f.ctx.getDeviceListEvidence();
  assert.equal(empty.completed, 0);
  assert.deepEqual(empty.recent, []);
  assert.equal(f.calls.roster, 0);
  f.roster(async () => []);
  assert.deepEqual(await f.ctx.deviceList(), []);
  const first = f.ctx.getDeviceListEvidence();
  assert.equal(first.recent[0].outcome, "succeeded");
  assert.equal(first.recent[0].describe.deviceCount, 0);
  first.recent[0].roster.source = "changed";
  assert.equal(f.ctx.getDeviceListEvidence().recent[0].roster.source, "fresh_sdk");
  assert.equal(f.calls.roster, 1);
});

test("all description failures remain partial results with complete failure counts", async (t) => {
  const f = fixture(t);
  f.model(async () => {
    throw new Error("synthetic failure");
  });
  const rows = await f.ctx.deviceList();
  assert.ok(rows.every((row) => row.error));
  const sample = f.ctx.getDeviceListEvidence().recent[0];
  assert.equal(sample.outcome, "partial_failure");
  assert.equal(sample.describe.failedCount, 2);
  assert.equal(sample.describe.completedCount, 2);
  assert.equal(sample.describe.deviceCount, 2);
});

test("failure after descriptions preserves original rejection and retains a failed request", async (t) => {
  const f = fixture(t);
  const failure = new Error("synthetic publication failure");
  let reads = 0;
  Object.defineProperty(f.rows[0], "raw", {
    get() {
      if (++reads > 1) throw failure;
      return { device_channel: 0 };
    },
  });
  await assert.rejects(f.ctx.deviceList(), (error) => error === failure);
  const sample = f.ctx.getDeviceListEvidence().slowOrFailedRecent[0];
  assert.equal(sample.outcome, "failed");
  assert.equal(sample.describe.completedCount, 2);
  assert.equal(sample.describe.failedCount, 0);
});

function hostFixture(t, { deviceCount = 2, ...options } = {}) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const state = createState();
  state.flags.ready = true;
  const rows = [
    { sn: "A", stationSn: "A", model: "T9000" },
    { sn: "B", stationSn: "A", model: "T8425", raw: { device_channel: 1 } },
  ];
  for (let i = rows.length; i < deviceCount; i++)
    rows.push({ ...rows[1], sn: `fixture-${i}`, raw: { device_channel: i } });
  let scope = { epoch: 0 };
  let snapshot;
  function roster(devices) {
    const generation = (snapshot?.inventoryEvidence.generation ?? 0) + 1;
    if (snapshot && devices !== snapshot.devices) scope = { epoch: scope.epoch };
    snapshot = {
      devices,
      inventoryEvidence: Object.freeze({
        version: 1,
        generation,
        completedAtMs: 105 + generation,
        quality: "complete",
        attempted: 2,
        failed: 0,
        lastCompleteSuccessMs: 105 + generation,
        rows: Object.freeze(
          Object.fromEntries(
            devices.map(({ sn }, index) => [
              sn,
              Object.freeze({ quality: "fresh", lastSuccessfulObservationMs: 100 + generation + index }),
            ]),
          ),
        ),
      }),
    };
    return snapshot;
  }
  roster(rows);
  const calls = {
    refresh: 0,
    snapshots: 0,
    models: 0,
    freshness: 0,
    storage: 0,
    health: 0,
    recordings: [],
    recovery: [],
  };
  const models = new Map(
    rows.map(({ sn, stationSn, model }) => {
      const property = sn === "A" ? "armingMode" : "light";
      const accessor = sn === "A" ? "guard" : "light";
      const camera = sn !== "A";
      let suppressed = false;
      const dev = {
        stationSn,
        properties: [{ name: property, type: camera ? "bool" : "enum", writable: true }],
        projectionRevision: 0,
        value: camera ? false : 0,
        describe: () => ({
          sn,
          model,
          codec: camera ? "camera" : "station",
          capabilities: camera ? ["camera"] : ["guard"],
          bound: true,
          details: [
            {
              capability: accessor,
              accessor,
              reads: [{ accessor: property, property }],
              actions: [],
              undescribedActions: [],
            },
          ],
        }),
        getProperties() {
          if (!suppressed) calls.freshness++;
          return { [property]: { value: this.value } };
        },
        refreshPropertiesIfStale() {
          if (!suppressed) calls.freshness++;
        },
        readWithoutRefresh(read) {
          suppressed = true;
          try {
            return read();
          } finally {
            suppressed = false;
          }
        },
        [accessor]() {
          if (!suppressed) calls.freshness++;
          return { [property]: this.value };
        },
      };
      return [sn, dev];
    }),
  );
  let refresh = async () => snapshot;
  let describe = async (sn) => models.get(sn);
  let syncInventory = async () => {};
  const ctx = {
    cfg: {},
    dbg() {},
    state,
    eufy: {
      api: { auth: { userId: "first" } },
      getInventoryScope: () => scope,
      async getDevicesWithInventory() {
        calls.refresh++;
        return refresh();
      },
      getInventorySnapshot() {
        calls.snapshots++;
        return snapshot;
      },
      async getDevice(sn) {
        calls.models++;
        return describe(sn);
      },
    },
    recordings: {
      async syncInventory(records) {
        calls.recordings.push(records.map(({ sn }) => sn));
        await syncInventory();
      },
      preempt() {},
    },
    syncStorageTelemetryDevices() {
      calls.storage++;
    },
    syncCameraHealthDevices() {
      calls.health++;
    },
    maybeRecoverSession(error) {
      calls.recovery.push(error);
    },
  };
  Object.assign(ctx, createDeviceView(ctx, options), createWsServer(ctx, http.createServer()));
  t.after(() => ctx.closeWebSocketServer());
  const sent = [];
  const ws = { OPEN: 1, readyState: 1, send: (frame) => sent.push(frame) };
  return {
    ctx,
    calls,
    rows,
    roster,
    sent,
    models,
    command(id, cmd = "devices.list", fields = {}) {
      return ctx.handleMessage(ws, Buffer.from(JSON.stringify({ id, cmd, ...fields })));
    },
    reply(id) {
      return sent.map((frame) => JSON.parse(frame)).find((frame) => frame.id === id);
    },
    waitForRoster() {
      const gate = Promise.withResolvers();
      refresh = () => gate.promise;
      return gate;
    },
    waitForDescription() {
      const gate = Promise.withResolvers();
      describe = (sn) => (sn === "B" ? gate.promise : models.get(sn));
      return gate;
    },
    setDescription(value) {
      describe = value;
    },
    waitForPublication(once = false) {
      const gate = Promise.withResolvers();
      syncInventory = () => {
        if (once) syncInventory = async () => {};
        return gate.promise;
      };
      return gate;
    },
    useCurrentRoster() {
      refresh = async () => snapshot;
    },
    advance(ms) {
      now += ms;
      t.mock.timers.tick(ms);
    },
    replaceEpoch() {
      scope = { epoch: scope.epoch + 1 };
    },
  };
}

function fallbackEvents(t) {
  const records = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (chunk, ...args) => {
    if (typeof chunk === "string" && chunk.includes('"devices_list_retained_fallback"')) {
      const { ts, ...record } = JSON.parse(chunk);
      records.push(record);
      return true;
    }
    return write(chunk, ...args);
  });
  return records;
}

test("websocket lists share a deadline and serve live retained state while the real roster publishes", async (t) => {
  const f = hostFixture(t);
  const events = fallbackEvents(t);
  const clearTimer = t.mock.method(globalThis, "clearTimeout");
  const baseline = await f.ctx.deviceList();
  const evidence = f.ctx.getInventoryEvidence(baseline);
  await f.command(1);
  assert.equal(f.sent[0], JSON.stringify({ id: 1, ok: true, devices: baseline, inventoryEvidence: evidence }));
  assert.equal(clearTimer.mock.callCount(), 1);
  const before = { ...f.calls };
  const cloud = f.waitForRoster();
  const first = f.command(2);
  await tick();
  f.advance(7000);
  const joiner = f.command(3);
  f.advance(999);
  await tick();
  assert.equal(f.sent.length, 1);
  for (const [sn, value] of [
    ["A", 2],
    ["B", true],
  ]) {
    const dev = f.models.get(sn);
    dev.value = value;
    dev.projectionRevision++;
  }
  f.advance(1);
  await Promise.all([first, joiner]);
  await f.command(4);
  for (const id of [2, 3, 4]) {
    const { devices, inventoryEvidence } = f.reply(id);
    const rows = { A: { ...evidence.rows.A, quality: "retained" }, B: { ...evidence.rows.B, quality: "retained" } };
    assert.deepEqual(inventoryEvidence, { ...evidence, quality: "retained", rows });
    assert.deepEqual(
      devices.map(({ inventoryEvidence: row }) => row),
      Object.values(rows),
    );
    assert.deepEqual(
      devices.map(({ state }) => state),
      [{ armingMode: 2 }, { light: true }],
    );
    assert.deepEqual(
      devices.map(({ decodedState }) => decodedState),
      [{ guard: { armingMode: 2 } }, { light: { light: true } }],
    );
  }
  assert.equal(f.calls.refresh, before.refresh + 1);
  assert.equal(f.calls.snapshots, 3);
  for (const key of ["models", "freshness", "storage", "health"]) assert.equal(f.calls[key], before[key], key);
  assert.deepEqual(f.calls.recordings, [
    ["A", "B"],
    ["A", "B"],
  ]);
  assert.equal(f.ctx.getDeviceListEvidence().retainedFallbacks, 3);
  assert.deepEqual(events, [{ event: "devices_list_retained_fallback" }]);
  const oldTopology = await f.ctx.resolveMediaTopology("B");
  assert.equal(oldTopology.station, "A");

  const previousCamera = f.models.get("B");
  f.models.set("C", { ...previousCamera, describe: () => ({ ...previousCamera.describe(), sn: "C" }) });
  cloud.resolve(f.roster([f.rows[0], { ...f.rows[1], sn: "C" }]));
  await tick();
  assert.equal(f.calls.storage, before.storage + 1);
  assert.equal(f.calls.health, before.health + 1);
  assert.deepEqual(f.calls.recordings.at(-1), ["A", "C"]);
  assert.throws(() => oldTopology.assertCurrent());
  assert.equal(f.ctx.getCachedStationSn("B"), undefined);
  assert.equal((await f.ctx.resolveMediaTopology("C")).station, "A");
  assert.equal(f.calls.refresh, before.refresh + 1);
  f.useCurrentRoster();
  await f.command(5);
  assert.deepEqual(
    f.reply(5).devices.map(({ sn }) => sn),
    ["A", "C"],
  );
  assert.equal(f.reply(5).inventoryEvidence.quality, "complete");
  assert.equal(f.reply(5).devices[0].inventoryEvidence.quality, "fresh");
  assert.equal(f.calls.refresh, before.refresh + 2);
});

test("clock starts with an authoritative device.state lookup and only the websocket list can fall back", async (t) => {
  const f = hostFixture(t, { hostWaitMs: 80 });
  await f.ctx.deviceList();
  const cloud = f.waitForRoster();
  const description = f.command(1, "device.state", { sn: "B" });
  const internal = f.ctx.deviceList();
  await tick();
  f.advance(81);
  await f.command(2);
  assert.equal(f.reply(2).inventoryEvidence.quality, "retained");
  assert.equal(f.reply(1), undefined);
  assert.equal(f.calls.refresh, 2);
  assert.equal(f.calls.recordings.length, 1);
  cloud.resolve(f.roster(f.rows));
  await Promise.all([description, internal]);
  assert.equal(f.reply(1).ok, true);
  assert.ok(f.calls.recordings.length > 1);
});

test("hosts joining before and after the roster completes share its deadline and one late publication", async (t) => {
  const f = hostFixture(t);
  const events = fallbackEvents(t);
  await f.ctx.deviceList();
  const roster = f.waitForRoster();
  const description = f.waitForDescription();
  const first = f.command(1);
  await tick();
  f.advance(2000);
  const rosterJoiner = f.command(2);
  f.advance(4000);
  roster.resolve(f.roster(f.rows));
  await tick();
  assert.equal(f.calls.models, 4);
  f.advance(1000);
  const descriptionJoiner = f.command(3);
  f.advance(999);
  await tick();
  assert.equal(f.sent.length, 0);
  f.advance(1);
  await Promise.all([first, rosterJoiner, descriptionJoiner]);
  await f.command(4);
  for (const id of [1, 2, 3, 4]) assert.equal(f.reply(id).inventoryEvidence.quality, "retained");
  assert.equal(f.calls.refresh, 2);
  assert.equal(f.calls.models, 4);
  assert.equal(f.calls.recordings.length, 1);
  assert.equal(events.length, 1);

  f.advance(4000);
  description.resolve(f.models.get("B"));
  await tick();
  assert.deepEqual(f.calls.recordings, [
    ["A", "B"],
    ["A", "B"],
  ]);
  assert.equal(f.ctx.getDeviceListEvidence().recent.at(-1).durationMs, 12_000);
  assert.equal(f.sent.length, 4);

  f.useCurrentRoster();
  await f.command(5);
  assert.equal(f.calls.refresh, 3);
  assert.equal(f.calls.models, 6);
  assert.equal(f.reply(5).inventoryEvidence.quality, "complete");
});

test("a fast roster and descriptions still fall back while recordings inventory publication waits", async (t) => {
  const f = hostFixture(t);
  await f.ctx.deviceList();
  const publication = f.waitForPublication();
  const first = f.command(1);
  await tick();
  assert.equal(f.calls.models, 4);
  assert.equal(f.calls.recordings.length, 2);
  f.advance(7999);
  await tick();
  assert.equal(f.sent.length, 0);
  const second = f.command(2);
  f.advance(1);
  await Promise.all([first, second]);
  for (const id of [1, 2]) assert.equal(f.reply(id).inventoryEvidence.quality, "retained");
  assert.equal(f.calls.refresh, 2);
  assert.equal(f.calls.recordings.length, 2);
  assert.equal(f.ctx.getDeviceListEvidence().completed, 1);
  publication.resolve();
  await tick();
  assert.equal(f.ctx.getDeviceListEvidence().completed, 2);
  assert.equal(f.calls.recordings.length, 2);
});

test("a host starts a fresh roster when the previous host operation is older than 120 seconds", async (t) => {
  const f = hostFixture(t);
  await f.ctx.deviceList();
  const oldRoster = f.waitForRoster();
  const first = f.command(1);
  await tick();
  f.advance(120_000);
  await first;
  await f.command(2);
  assert.equal(f.reply(2).inventoryEvidence.quality, "retained");
  assert.equal(f.calls.refresh, 2);
  f.advance(1);

  f.useCurrentRoster();
  await f.command(3);
  assert.equal(f.calls.refresh, 3);
  assert.equal(f.reply(3).inventoryEvidence.quality, "complete");
  oldRoster.resolve(f.roster(f.rows.slice(0, 1)));
  await tick();
  assert.equal(f.ctx.getCachedStationSn("B"), "A");
  assert.deepEqual(f.calls.recordings, [
    ["A", "B"],
    ["A", "B"],
  ]);
});

for (const scenario of ["cold start", "an older SDK model"]) {
  test(`slow descriptions wait for the authoritative result with ${scenario}`, async (t) => {
    const f = hostFixture(t);
    if (scenario !== "cold start") {
      await f.ctx.deviceList();
      f.models.get("B").readWithoutRefresh = undefined;
    }
    const description = f.waitForDescription();
    const pending = f.command(1);
    await tick();
    f.advance(8000);
    await tick();
    assert.equal(f.sent.length, 0);
    description.resolve(f.models.get("B"));
    await pending;
    assert.equal(f.reply(1).inventoryEvidence.quality, "complete");
  });
}

test("a session expiry in a description after fallback reaches recovery and preserves partial publication", async (t) => {
  const f = hostFixture(t);
  await f.ctx.deviceList();
  const description = f.waitForDescription();
  const pending = f.command(1);
  await tick();
  f.advance(8000);
  await pending;
  const error = Object.assign(new Error(), { name: "SessionExpiredError" });
  description.reject(error);
  await tick();
  assert.deepEqual(f.calls.recovery, [error]);
  assert.equal(f.ctx.getDeviceListEvidence().recent.at(-1).outcome, "partial_failure");
  assert.equal(f.calls.recordings.length, 2);
  assert.equal(f.sent.length, 1);
});

for (const scenario of [
  "cold start",
  "account changed",
  "SDK epoch changed",
  "stopping",
  "session lost",
  "recovering",
]) {
  test(`websocket list waits for the real result when ${scenario}`, async (t) => {
    const f = hostFixture(t);
    if (scenario !== "cold start") await f.ctx.deviceList();
    const cloud = f.waitForRoster();
    const pending = f.command(1);
    await tick();
    if (scenario === "account changed") f.ctx.eufy.api.auth.userId = "second";
    if (scenario === "SDK epoch changed") f.replaceEpoch();
    if (scenario === "stopping") f.ctx.state.flags.stopping = true;
    if (scenario === "session lost") f.ctx.state.flags.sessionLost = true;
    if (scenario === "recovering") f.ctx.state.flags.recovering = true;
    f.advance(8000);
    await tick();
    assert.equal(f.calls.snapshots, 0);
    assert.equal(f.sent.length, 0);
    cloud.resolve(f.roster(f.rows));
    await pending;
    assert.equal(f.reply(1).ok, !scenario.endsWith("changed"));
  });
}

test("a background session rejection reaches recovery and the next slow list cannot mask it", async (t) => {
  const f = hostFixture(t);
  await f.ctx.deviceList();
  const cloud = f.waitForRoster();
  const pending = f.command(1);
  await tick();
  f.advance(8000);
  await pending;
  assert.equal(f.reply(1).inventoryEvidence.quality, "retained");

  const error = Object.assign(new Error(), { name: "SessionExpiredError" });
  cloud.reject(error);
  await tick();
  assert.deepEqual(f.calls.recovery, [error]);

  const nextCloud = f.waitForRoster();
  const next = f.command(2);
  await tick();
  f.advance(8000);
  await tick();
  assert.equal(f.calls.snapshots, 1);
  assert.equal(f.sent.length, 1);
  nextCloud.reject(error);
  await next;
  assert.equal(f.reply(2).ok, false);
  assert.deepEqual(f.calls.recovery, [error, error]);
});

for (const lookupMs of [12_000, 14_000, 18_000]) {
  test(`setup gets all 15 property manifests with ${lookupMs / 1000}s SDK lookups`, async (t) => {
    const f = hostFixture(t, { deviceCount: 15 });
    const properties = (id, sn) => f.command(id, "device.properties", { sn });
    await f.command(0);
    await properties(1, f.rows[0].sn);
    const baseline = f.reply(1);
    const gate = Promise.withResolvers();
    f.setDescription(async (sn) => {
      await gate.promise;
      return f.models.get(sn);
    });
    const before = { ...f.calls };
    const list = f.command(2);
    await tick();
    f.advance(7999);
    assert.equal(f.reply(2), undefined);
    f.advance(1);
    await list;
    assert.equal(f.reply(2).inventoryEvidence.quality, "retained");
    assert.equal(f.reply(2).devices.length, 15);
    for (const [index, { sn }] of f.reply(2).devices.entries()) {
      const id = index + 3;
      await properties(id, sn);
      const result = f.reply(id);
      assert.equal(result.ok, true);
      assert.equal(result.sn, sn);
      assert.equal(result.properties.length, 1);
      assert.deepEqual(result.decodedProperties, f.reply(2).devices[index].decodedProperties);
    }
    assert.deepEqual(f.reply(3), { ...baseline, id: 3 });
    assert.equal(f.calls.models, before.models + 15);
    assert.equal(f.calls.refresh, before.refresh + 1);
    assert.equal(f.calls.freshness, before.freshness);
    assert.equal(f.ctx.getDeviceListEvidence().completed, 1);
    f.advance(lookupMs - 8000);
    gate.resolve();
    await tick();
    assert.equal(f.ctx.getDeviceListEvidence().recent.at(-1).durationMs, lookupMs);
    assert.equal(f.calls.models, before.models + 15);
  });
}

for (const hasRetainedModel of [true, false]) {
  test(`a saved list projects an old error row with ${hasRetainedModel ? "a live model" : "no live model"}`, async (t) => {
    const f = hostFixture(t);
    if (hasRetainedModel) await f.ctx.getDevice("B");
    f.setDescription((sn) => {
      if (sn === "B") throw new Error("lookup rejected");
      return f.models.get(sn);
    });
    const baseline = await f.ctx.deviceList();
    assert.equal(baseline[1].error, "Operation failed");
    f.models.get("B").value = true;
    const cloud = f.waitForRoster();
    const pending = f.command(1);
    await tick();
    f.advance(8000);
    await pending;

    const { devices, inventoryEvidence } = f.reply(1);
    assert.equal(inventoryEvidence.quality, "retained");
    assert.equal(devices[1].inventoryEvidence.quality, "retained");
    if (hasRetainedModel) {
      assert.equal(devices[1].error, undefined);
      assert.deepEqual(devices[1].state, { light: true });
    } else {
      assert.equal(devices[1].error, baseline[1].error);
      assert.equal(devices[1].state, undefined);
    }
    cloud.resolve(f.roster(f.rows));
    await tick();
  });
}

test("device.properties distinguishes session loss from ordinary lookup rejection", async (t) => {
  const f = hostFixture(t);
  await f.command(1);
  assert.equal(f.reply(1).ok, true);
  f.ctx.state.flags.sessionLost = true;
  const lookups = f.calls.models;
  await f.command(2, "device.properties", { sn: "B" });
  assert.equal(f.reply(2).ok, false);
  assert.equal(f.reply(2).code, "session_not_ready");
  assert.equal(f.calls.models, lookups);

  f.ctx.state.flags.sessionLost = false;
  f.setDescription(() => {
    throw new Error("lookup rejected");
  });
  await f.command(3, "device.properties", { sn: "B" });
  assert.equal(f.reply(3).ok, false);
  assert.equal(f.reply(3).code, undefined);

  const expired = Object.assign(new Error(), { name: "SessionExpiredError" });
  f.setDescription(() => {
    throw expired;
  });
  await f.command(4, "device.properties", { sn: "B" });
  assert.equal(f.reply(4).code, "session_not_ready");
  assert.deepEqual(f.calls.recovery, [expired]);

  f.setDescription(() => {
    f.ctx.state.flags.sessionLost = true;
    throw new Error("Device lookup superseded");
  });
  await f.command(5, "device.properties", { sn: "B" });
  assert.equal(f.reply(5).ok, false);
  assert.equal(f.reply(5).code, "session_not_ready");
});

test("a slow device.properties lookup continues after fallback and reports a late session expiry once", async (t) => {
  const f = hostFixture(t);
  await f.ctx.deviceList();
  const gate = f.waitForDescription();
  const first = f.command(1, "device.properties", { sn: "B" });
  await tick();
  f.advance(7000);
  const second = f.command(2, "device.properties", { sn: "B" });
  f.advance(999);
  assert.equal(f.sent.length, 0);
  f.advance(1);
  await Promise.all([first, second]);
  assert.deepEqual(f.reply(2), { ...f.reply(1), id: 2 });
  assert.equal(f.reply(1).ok, true);
  assert.equal(f.calls.models, 3);
  const error = Object.assign(new Error(), { name: "SessionExpiredError" });
  gate.reject(error);
  await tick();
  assert.deepEqual(f.calls.recovery, [error]);
  assert.equal(f.sent.length, 2);
});

test("fast device.properties projects the newly resolved model", async (t) => {
  const f = hostFixture(t);
  await f.ctx.deviceList();
  const gate = f.waitForDescription();
  const pending = f.command(1, "device.properties", { sn: "B" });
  await tick();
  f.advance(1000);
  gate.resolve({ ...f.models.get("B"), properties: [] });
  await pending;
  assert.deepEqual(f.reply(1).properties, []);
  assert.equal(f.reply(1).ok, true);
  assert.equal(f.calls.models, 3);
  assert.equal(f.calls.refresh, 1);
  assert.equal(f.calls.snapshots, 0);
});

for (const condition of [
  "fast rejection",
  "SDK epoch changed",
  "last roster rejected",
  "stopping",
  "sessionLost",
  "recovering",
]) {
  test(`device.properties waits for and reports the real rejection when ${condition}`, async (t) => {
    const f = hostFixture(t);
    await f.ctx.deviceList();
    if (condition === "SDK epoch changed") f.replaceEpoch();
    if (condition === "last roster rejected") {
      const roster = f.waitForRoster();
      const list = f.ctx.deviceList();
      roster.reject(new TypeError());
      await assert.rejects(list, TypeError);
    }
    const gate = f.waitForDescription();
    const pending = f.command(1, "device.properties", { sn: "B" });
    await tick();
    if (["stopping", "sessionLost", "recovering"].includes(condition)) f.ctx.state.flags[condition] = true;
    f.advance(condition === "fast rejection" ? 1000 : 8000);
    await tick();
    assert.equal(f.sent.length, 0);
    gate.reject(new TypeError());
    await pending;
    assert.equal(f.reply(1).ok, false);
    assert.equal(f.reply(1).error, "TypeError");
  });
}

function applyRealtimeValues(f) {
  for (const [sn, value] of [
    ["A", 2],
    ["B", true],
  ]) {
    const model = f.models.get(sn);
    model.value = value;
    model.projectionRevision++;
  }
}

function assertRealtimeValues(reply) {
  assert.deepEqual(
    reply.devices.map(({ state }) => state),
    [{ armingMode: 2 }, { light: true }],
  );
  assert.deepEqual(
    reply.devices.map(({ decodedState }) => decodedState),
    [{ guard: { armingMode: 2 } }, { light: { light: true } }],
  );
}

for (const scenario of ["before the deadline", "after the deadline", "without a completed list"]) {
  test(`a list joiner receives current light and guard values ${scenario}`, async (t) => {
    const f = hostFixture(t);
    if (scenario !== "without a completed list") await f.ctx.deviceList();
    else f.replaceEpoch();
    const publication = f.waitForPublication();
    const first = f.command(1);
    await tick();
    assert.ok(f.calls.recordings.length);
    f.advance(scenario === "before the deadline" ? 4000 : 8000);
    if (scenario === "after the deadline") await first;
    applyRealtimeValues(f);
    const joined = f.command(2);
    const before = { ...f.calls };
    if (scenario === "after the deadline") {
      await joined;
      assert.equal(f.reply(2).inventoryEvidence.quality, "retained");
    } else {
      await tick();
      assert.equal(f.sent.length, 0);
      publication.resolve();
      await Promise.all([first, joined]);
      assert.equal(f.reply(2).inventoryEvidence.quality, "complete");
      assert.deepEqual(f.reply(2).inventoryEvidence, f.reply(1).inventoryEvidence);
    }
    assert.deepEqual(
      f.reply(1).devices.map(({ state }) => state),
      [{ armingMode: 0 }, { light: false }],
    );
    assertRealtimeValues(f.reply(2));
    for (const key of ["refresh", "models", "freshness"]) assert.equal(f.calls[key], before[key], key);
    publication.resolve();
    await tick();
  });
}

test("a request can fall back after a separate caller completes the first list in the generation", async (t) => {
  const f = hostFixture(t);
  const publication = f.waitForPublication(true);
  const first = f.command(1);
  await tick();
  f.advance(8000);
  assert.equal(f.sent.length, 0);
  await f.ctx.deviceList();
  applyRealtimeValues(f);
  await f.command(2);
  assert.equal(f.reply(1), undefined);
  assert.equal(f.reply(2).inventoryEvidence.quality, "retained");
  assertRealtimeValues(f.reply(2));
  publication.resolve();
  await first;
  assert.equal(f.reply(1).inventoryEvidence.quality, "complete");
});

for (const firstLookup of ["background roster", "device.state"]) {
  test(`a new SDK epoch cannot fall back after only a ${firstLookup} lookup`, async (t) => {
    const f = hostFixture(t, { deviceCount: 3 });
    await f.ctx.deviceList();
    f.replaceEpoch();
    const gate = f.waitForDescription();
    const background = firstLookup === "background roster" ? f.ctx.deviceList() : undefined;
    if (!background) await f.command(1, "device.state", { sn: "A" });
    const pending = f.command(2);
    await tick();
    f.advance(8000);
    await tick();
    assert.equal(f.reply(2), undefined);
    gate.resolve(f.models.get("B"));
    await Promise.all([pending, background]);
    assert.equal(f.reply(2).inventoryEvidence.quality, "complete");
    assert.equal(f.reply(2).devices.length, 3);
  });
}

for (const change of ["added", "empty", "model removed"]) {
  test(`the retained list waits for a full result when the cached roster is ${change}`, async (t) => {
    const f = hostFixture(t);
    await f.ctx.deviceList();
    let publication, background;
    if (change === "model removed") {
      publication = f.waitForPublication(true);
      f.roster(f.rows.slice(0, 1));
      background = f.ctx.deviceList();
      await tick();
      assert.equal(f.ctx.getCachedStationSn("B"), undefined);
      f.roster(f.rows);
    }
    const roster = f.waitForRoster();
    const pending = f.command(1);
    if (change === "added") f.roster([...f.rows, { ...f.rows[1], sn: "fixture-added" }]);
    if (change === "empty") f.roster([]);
    await tick();
    f.advance(8000);
    await tick();
    assert.equal(f.reply(1), undefined);
    roster.resolve(f.roster(f.rows));
    publication?.resolve();
    await Promise.all([pending, background]);
    assert.equal(f.reply(1).inventoryEvidence.quality, "complete");
  });
}

test("a joined list keeps only the rows in the authoritative result", async (t) => {
  const f = hostFixture(t, { deviceCount: 3 });
  await f.ctx.deviceList();
  const publication = f.waitForPublication();
  const remaining = f.rows.slice(0, 2);
  f.roster(remaining);
  const first = f.command(1);
  await tick();
  applyRealtimeValues(f);
  const join = f.command(2);
  publication.resolve();
  await Promise.all([first, join]);
  assertRealtimeValues(f.reply(2));
  assert.deepEqual(
    f.reply(2).devices.map(({ sn }) => sn),
    remaining.map(({ sn }) => sn),
  );
  assert.deepEqual(f.reply(2).inventoryEvidence, f.reply(1).inventoryEvidence);
});

test("a cached list keeps its error row and a joiner only replaces it with a current model", async (t) => {
  const f = hostFixture(t, { deviceCount: 3 });
  const missing = f.rows[2].sn;
  f.setDescription((sn) => {
    if (sn !== "A") throw new TypeError();
    return f.models.get(sn);
  });
  const baseline = await f.ctx.deviceList();
  const roster = f.waitForRoster();
  const first = f.command(1);
  await tick();
  f.advance(8000);
  await first;
  assert.equal(f.reply(1).devices.length, 3);
  for (const index of [1, 2]) {
    const { inventoryEvidence, ...error } = f.reply(1).devices[index];
    assert.equal(inventoryEvidence.quality, "retained");
    assert.deepEqual(error, { sn: baseline[index].sn, error: baseline[index].error });
  }
  roster.resolve(f.roster(f.rows));
  await tick();
  f.useCurrentRoster();
  const publication = f.waitForPublication();
  const second = f.command(2);
  await tick();
  const joined = f.command(3);
  f.setDescription((sn) => f.models.get(sn));
  await f.ctx.getDevice("B");
  publication.resolve();
  await Promise.all([second, joined]);
  assert.equal(f.reply(2).devices[1].error, "TypeError");
  assert.deepEqual(f.reply(3).devices[1].state, { light: false });
  assert.deepEqual(
    f.reply(3).devices.find(({ sn }) => sn === missing),
    f.reply(2).devices[2],
  );
});
