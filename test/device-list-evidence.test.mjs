import "./fixtures/no-socket-guard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate, setTimeout } from "node:timers/promises";
import { createDeviceListEvidence, deviceListEvidence } from "../src/device-list-evidence.mjs";
import { createDeviceView } from "../src/device-view.mjs";
import { createState } from "../src/state.mjs";
import { createStateInventoryFixture } from "./helpers/state-inventory-fixture.mjs";
import * as sdk from "@mega-yfue/eufy-sdk";

function freezeTree(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freezeTree);
    Object.freeze(value);
  }
}

test("device-list projections follow property revisions and model replacement while topology uses the latest roster", async () => {
  const state = createState();
  const rows = [
    { sn: "base", model: "T9000" },
    { sn: "camera", stationSn: "base", model: "T8425", raw: { device_channel: 1 } },
  ];
  let builds = 0;
  const cameraModel = (model) => ({
    sn: "camera",
    stationSn: "base",
    projectionRevision: 0,
    light: true,
    describe() {
      return { sn: this.sn, model, modelName: "Fixture camera", codec: "camera", capabilities: ["camera"] };
    },
    getProperties() {
      builds++;
      return { light: { value: this.light } };
    },
    refreshPropertiesIfStale() {},
  });
  const base = {
    sn: "base",
    describe: () => ({ sn: "base", model: "T9000", codec: "station", capabilities: [] }),
    getProperties: () => ({}),
  };
  let device = cameraModel("T8425");
  const ctx = {
    state,
    eufy: { getDevices: async () => rows, getDevice: async (sn) => (sn === "camera" ? device : base) },
  };
  Object.assign(ctx, createDeviceView(ctx));
  const listJson = async () => JSON.parse(JSON.stringify(await ctx.deviceList()));
  const golden = [
    {
      sn: "base",
      stationSn: null,
      channel: null,
      model: "T9000",
      codec: "station",
      firmwareVersion: null,
      capabilities: [],
      state: {},
      decodedState: {},
      decodedProperties: { details: [] },
      canReboot: false,
    },
    {
      sn: "camera",
      stationSn: "base",
      channel: 1,
      model: "T8425",
      modelName: "Fixture camera",
      codec: "camera",
      firmwareVersion: null,
      capabilities: ["camera"],
      state: { light: true },
      decodedState: {},
      decodedProperties: { details: [] },
      stream: "/stream/camera",
      streaming: false,
      power: "wired",
      canReboot: false,
    },
  ];
  assert.deepEqual(await listJson(), golden);
  assert.deepEqual(await listJson(), golden);
  assert.equal(builds, 1);
  device.light = false;
  device.projectionRevision++;
  assert.deepEqual((await listJson())[1].state, { light: false });
  assert.equal(builds, 2);
  rows[1].raw.device_channel = 7;
  assert.equal((await listJson())[1].channel, 7);
  assert.equal(builds, 2);
  device = cameraModel("T8423");
  rows[1].model = "T8423";
  assert.equal((await listJson())[1].model, "T8423");
  assert.equal(builds, 3);
});

test("one slow cloud lookup per device stays concurrent and preserves cached list output", async (t) => {
  const { eufy, fixtures } = createStateInventoryFixture(sdk);
  t.after(() => eufy.rtc.close());
  t.mock.method(Date, "now", () => 100_000);
  const ctx = { state: createState(), eufy };
  Object.assign(ctx, createDeviceView(ctx));

  const baseline = await ctx.deviceList();
  assert.equal(baseline.length, 21);
  assert.ok(baseline.every((row) => !row.error));
  for (const row of baseline) {
    freezeTree(row.state);
    freezeTree(row.decodedState);
    freezeTree(row.decodedErrors);
    freezeTree(row.decodedProperties);
  }
  const expected = JSON.stringify(baseline);

  const delay = 200;
  const getParams = eufy.api.getDeviceParamList;
  let started = 0;
  let inFlight = 0;
  let peak = 0;
  eufy.api.getDeviceParamList = async () => {
    started++;
    peak = Math.max(peak, ++inFlight);
    await setTimeout(delay);
    inFlight--;
    return { params: [] };
  };
  const start = performance.now();
  const delayed = await ctx.deviceList();
  const elapsed = performance.now() - start;

  assert.equal(started, fixtures.length);
  assert.equal(peak, fixtures.length);
  assert.ok(elapsed < delay * 2.5, `list took ${elapsed.toFixed(0)} ms for a ${delay} ms lookup`);
  assert.equal(JSON.stringify(delayed), expected);
  assert.equal(delayed[1].state, baseline[1].state);
  eufy.api.getDeviceParamList = getParams;
  assert.equal(
    JSON.stringify(await ctx.describeDevice(fixtures[1].device_sn)),
    JSON.stringify(baseline[1], (key, value) => (key === "inventoryEvidence" ? undefined : value)),
  );
});

test("retained replies read updated SDK models without fetching or scheduling device properties", async (t) => {
  const { eufy, fixtures } = createStateInventoryFixture(sdk, 2);
  t.after(() => eufy.rtc.close());
  t.mock.getter(eufy.api, "auth", () => ({ userId: "fixture" }));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now() - 1000);
  const models = new Map();
  const missing = fixtures[2].device_sn;
  const lookup = eufy.getDevice.bind(eufy);
  const modelLookup = t.mock.method(eufy, "getDevice", async (sn, options) => {
    if (sn === missing) throw new Error();
    const model = await lookup(sn, options);
    models.set(sn, model);
    return model;
  });
  const ctx = { state: createState(), eufy };
  Object.assign(ctx, createDeviceView(ctx));
  const normal = await ctx.deviceList();
  const baseline = eufy.getInventorySnapshot();
  const station = models.get(fixtures[0].device_sn);
  const camera = models.get(fixtures[1].device_sn);
  const refresh = t.mock.fn(async () => {});
  for (const model of [station, camera]) model.setFreshnessPolicy({ staleAfterMs: 0, refresh });
  station.applyParams({ 1224: "63" });
  camera.applyParams({ 1400: "0" });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const post = eufy.api.post.bind(eufy.api);
  const cloud = t.mock.method(eufy.api, "post", async (module, path, body) => {
    if (path.endsWith("/get_house_list")) {
      entered.resolve();
      await release.promise;
    }
    return post(module, path, body);
  });
  const pending = ctx.deviceList({ host: true });
  await entered.promise;
  t.mock.timers.tick(8000);
  try {
    const rows = await pending;
    assert.equal(rows.length, 3);
    assert.equal(rows[0].state.armingMode, 63);
    assert.equal(rows[0].decodedState.arming.mode, 63);
    assert.equal(rows[1].state.light, false);
    assert.equal(rows[1].decodedState.light.isOn, false);
    assert.equal(cloud.mock.callCount(), 1);
    assert.equal(modelLookup.mock.callCount(), 3);
    assert.equal(refresh.mock.callCount(), 0);
    const evidence = ctx.getInventoryEvidence(rows);
    assert.equal(evidence.quality, "retained");
    const { inventoryEvidence: retainedErrorEvidence, ...retainedError } = rows[2];
    const { inventoryEvidence: normalErrorEvidence, ...normalError } = normal[2];
    assert.deepEqual(retainedError, normalError);
    assert.deepEqual(retainedErrorEvidence, { ...normalErrorEvidence, quality: "retained" });
    assert.deepEqual(evidence.rows[missing], retainedErrorEvidence);
    assert.deepEqual(eufy.getInventorySnapshot(), baseline);
  } finally {
    release.resolve();
    await setImmediate();
  }
});

test("overlapping lists with a stale roster queue one recordings inventory refresh", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const synced = Promise.withResolvers();
  let scope = { epoch: 0 };
  let roster = [{ sn: "first" }];
  let rosterReads = 0;
  const enrolled = [];
  const ctx = {
    state: createState(),
    eufy: {
      getInventoryScope: () => scope,
      async getDevices() {
        rosterReads++;
        return roster;
      },
      async getDevice(sn) {
        if (sn === "first") {
          entered.resolve();
          await release.promise;
        }
        return { describe: () => ({ sn, capabilities: [] }), getProperties: () => ({}) };
      },
    },
    recordings: {
      async syncInventory(records) {
        enrolled.push(records.map(({ sn }) => sn));
        synced.resolve();
      },
    },
  };
  Object.assign(ctx, createDeviceView(ctx));

  const first = ctx.deviceList();
  await entered.promise;
  const second = ctx.deviceList();
  await setImmediate();
  assert.equal(rosterReads, 2);
  roster = [{ sn: "second" }];
  scope = { epoch: 0 };
  release.resolve();

  for (const rows of await Promise.all([first, second]))
    assert.deepEqual(
      rows.map(({ sn }) => sn),
      ["first"],
    );
  assert.deepEqual(enrolled, []);
  await synced.promise;
  await setImmediate();
  assert.equal(rosterReads, 3);
  assert.deepEqual(enrolled, [["second"]]);
});

test("a roster change during recordings sync receives one follow-up sync", async () => {
  let scope = { epoch: 0 };
  let roster = [{ sn: "first" }];
  const enrolled = [];
  const synced = Promise.withResolvers();
  const ctx = {
    state: createState(),
    eufy: {
      getInventoryScope: () => scope,
      getDevices: async () => roster,
      getDevice: async (sn) => ({ describe: () => ({ sn, capabilities: [] }), getProperties: () => ({}) }),
    },
    recordings: {
      async syncInventory(records) {
        enrolled.push(records.map(({ sn }) => sn));
        if (enrolled.length === 1) {
          roster = [{ sn: "second" }];
          scope = { epoch: 0 };
        } else {
          synced.resolve();
        }
      },
    },
  };
  Object.assign(ctx, createDeviceView(ctx));
  await ctx.deviceList();
  await synced.promise;
  await setImmediate();
  assert.deepEqual(enrolled, [["first"], ["second"]]);
});

test("failed follow-up recordings inventory refreshes log a fixed event at most once per minute", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const logged = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (chunk, ...args) => {
    if (typeof chunk !== "string") return write(chunk, ...args);
    logged.push(JSON.parse(chunk));
    return true;
  });
  let scope = { epoch: 0 };
  let refreshes = 0;
  const ctx = {
    state: createState(),
    eufy: {
      getInventoryScope: () => scope,
      getDevices: async () => [],
    },
    recordings: {
      async syncInventory() {
        if (++refreshes % 2) scope = { epoch: 0 };
        else throw new Error("private fixture detail");
      },
    },
  };
  Object.assign(ctx, createDeviceView(ctx));

  for (const [elapsed, expectedLogs] of [
    [0, 1],
    [59_999, 1],
    [60_000, 2],
  ]) {
    now = elapsed;
    assert.deepEqual(await ctx.deviceList(), []);
    await setImmediate();
    assert.deepEqual(
      logged.map(({ ts, ...record }) => record),
      Array.from({ length: expectedLogs }, () => ({ event: "recordings_inventory_refresh_failed" })),
    );
  }
  assert.equal(refreshes, 6);
});

for (const supersededBy of ["shutdown", "account", "SDK epoch", "topology change", "newer publication"]) {
  test(`a follow-up recordings failure is silent after ${supersededBy}`, async (t) => {
    const write = process.stdout.write.bind(process.stdout);
    const logged = [];
    t.mock.method(process.stdout, "write", (chunk, ...args) => {
      if (typeof chunk !== "string" || !chunk.includes('"recordings_inventory_refresh_failed"'))
        return write(chunk, ...args);
      logged.push(chunk);
      return true;
    });
    let scope = { epoch: 0 };
    let refreshes = 0;
    const entered = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const ctx = {
      state: createState(),
      eufy: {
        api: { auth: { userId: "first" } },
        getInventoryScope: () => scope,
        getDevices: async () => [],
      },
      recordings: {
        preempt() {},
        async syncInventory() {
          if (++refreshes === 1) scope = { epoch: 0 };
          else if (refreshes === 2) {
            entered.resolve();
            await pending.promise;
          }
        },
      },
    };
    Object.assign(ctx, createDeviceView(ctx));
    await ctx.deviceList();
    await entered.promise;
    if (supersededBy === "shutdown") ctx.state.flags.stopping = true;
    if (supersededBy === "account") ctx.eufy.api.auth.userId = "second";
    if (supersededBy === "SDK epoch") scope = { epoch: 1 };
    if (supersededBy === "topology change") scope = { epoch: 0 };
    if (supersededBy === "newer publication") await ctx.deviceList();
    pending.reject(new Error());
    await setImmediate();
    assert.deepEqual(logged, []);
  });
}

test("RTC media and a full information response are serviced before a heavy device list finishes", async (t) => {
  const { eufy, station, session } = createStateInventoryFixture(sdk, 48);
  const ctx = { state: createState(), eufy };
  Object.assign(ctx, createDeviceView(ctx));
  await ctx.deviceList();
  const lease = await eufy.rtc.sessionFor(station);
  const live = new sdk.RtcLive({
    session,
    seg: new sdk.SegmentCounter(),
    stationSn: station,
    channel: 1,
    accountId: "fixture",
    onIdle() {},
  });
  const feed = live.attach();
  t.after(() => {
    feed.detach();
    lease.release();
    eufy.rtc.close();
  });
  let received = 0;
  feed.onMedia(() => received++);
  let settled = false;
  const listing = ctx.deviceList().finally(() => {
    settled = true;
  });
  const traffic = (async () => {
    await setImmediate();
    assert.equal(settled, false);
    session.keyframe();
    const result = await eufy.refreshDeviceState(station);
    assert.equal(settled, false);
    assert.ok(result.parametersUpdated > 0);
    session.keyframe();
  })();
  await Promise.all([listing, traffic]);
  assert.equal(received, 2);
});

test("list evidence rejects proxies before reading any trap", () => {
  let traps = 0;
  const trap = () => {
    traps++;
    throw new Error("synthetic-private");
  };
  const proxy = new Proxy({}, { getPrototypeOf: trap, ownKeys: trap, getOwnPropertyDescriptor: trap });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.equal(deviceListEvidence(proxy), null);
  assert.equal(deviceListEvidence(revoked.proxy), null);
  const nested = evidence();
  nested.recent = new Proxy([], { getPrototypeOf: trap, getOwnPropertyDescriptor: trap });
  assert.equal(deviceListEvidence(nested), null);
  assert.equal(traps, 0);
});

function fixture() {
  let now = 0;
  let wall = Date.UTC(2026, 9, 23);
  const recorder = createDeviceListEvidence({ monotonicNow: () => now, wallNow: () => wall });
  return {
    recorder,
    time(value) {
      now = value;
    },
    wall(value) {
      wall = value;
    },
  };
}

function completed(f, { duration = 0, failed = false, descriptionFailed = false } = {}) {
  f.time(0);
  const sample = f.recorder.start();
  sample.rosterSource("fresh_sdk");
  sample.rosterSettled();
  sample.beginDescriptions(1);
  const finish = sample.startDescription();
  f.time(duration);
  finish(descriptionFailed);
  sample.descriptionsSettled();
  sample.finish(failed);
  return sample;
}

function evidence() {
  const f = fixture();
  completed(f, { descriptionFailed: true });
  return f.recorder.getEvidence();
}

test("records UTC wall start and independent monotonic total, roster and concurrent description timings", () => {
  const f = fixture();
  f.time(10.25);
  const sample = f.recorder.start();
  sample.rosterSource("shared_listing");
  f.time(1010.25);
  sample.rosterSettled();
  sample.beginDescriptions(2);
  const first = sample.startDescription();
  const second = sample.startDescription();
  f.wall(0);
  f.time(6010.25);
  first(false);
  f.time(6011.25);
  second(true);
  sample.descriptionsSettled();
  f.time(7011.25);
  sample.finish();
  assert.deepEqual(f.recorder.getEvidence().recent, [
    {
      startedAtMs: Date.UTC(2026, 9, 23),
      durationMs: 7001,
      outcome: "partial_failure",
      roster: { source: "shared_listing", durationMs: 1000 },
      describe: {
        durationMs: 5001,
        deviceCount: 2,
        completedCount: 2,
        maxDurationMs: 5001,
        slowCount: 1,
        failedCount: 1,
      },
    },
  ]);
});

test("strict greater-than threshold applies to request and description durations", () => {
  const f = fixture();
  completed(f, { duration: 5000 });
  completed(f, { duration: 5001 });
  completed(f, { duration: 5000.01 });
  const raw = f.recorder.getEvidence();
  assert.deepEqual(
    raw.recent.map((item) => item.describe.slowCount),
    [0, 1, 1],
  );
  assert.equal(raw.slowOrFailed, 2);
  assert.equal(raw.slowOrFailedRecent[0].durationMs, 5001);
});

test("independent failure and slow retention survives routine success eviction with exact counters", () => {
  const f = fixture();
  completed(f, { failed: true });
  completed(f, { descriptionFailed: true });
  completed(f, { duration: 5001 });
  for (let i = 0; i < 25; i++) completed(f);
  let raw = f.recorder.getEvidence();
  assert.equal(raw.completed, 28);
  assert.equal(raw.recent.length, 20);
  assert.equal(raw.recentEvicted, 8);
  assert.equal(raw.slowOrFailed, 3);
  assert.equal(raw.slowOrFailedEvicted, 0);
  assert.deepEqual(
    raw.slowOrFailedRecent.map((item) => item.outcome),
    ["failed", "partial_failure", "succeeded"],
  );
  for (let i = 0; i < 21; i++) completed(f, { failed: true });
  raw = f.recorder.getEvidence();
  assert.equal(raw.completed, 49);
  assert.equal(raw.recentEvicted, 29);
  assert.equal(raw.slowOrFailed, 24);
  assert.equal(raw.slowOrFailedEvicted, 4);
  assert.equal(raw.slowOrFailedRecent.length, 20);
  assert.ok(raw.slowOrFailedRecent.every((item) => item.outcome === "failed"));
});

test("roster failure records elapsed time without descriptions or arbitrary failure strings", () => {
  const f = fixture();
  const sample = f.recorder.start();
  sample.rosterSource("fresh_sdk");
  f.time(3000);
  sample.finish(true);
  const raw = f.recorder.getEvidence();
  assert.deepEqual(raw.recent[0], {
    startedAtMs: Date.UTC(2026, 9, 23),
    durationMs: 3000,
    outcome: "failed",
    roster: { source: "fresh_sdk", durationMs: 3000 },
    describe: { durationMs: 0, deviceCount: 0, completedCount: 0, maxDurationMs: 0, slowCount: 0, failedCount: 0 },
  });
  assert.equal(raw.slowOrFailedRecent.length, 1);
});

test("submillisecond, backwards and oversized timing values remain nonnegative safe integers", () => {
  const f = fixture();
  completed(f, { duration: 0.75 });
  completed(f, { duration: -100 });
  f.wall(Number.MAX_VALUE);
  completed(f, { duration: Number.MAX_VALUE });
  f.wall(NaN);
  completed(f, { duration: NaN });
  const raw = f.recorder.getEvidence();
  assert.deepEqual(
    raw.recent.map((item) => item.durationMs),
    [1, 0, Number.MAX_SAFE_INTEGER, 0],
  );
  assert.equal(raw.recent[2].startedAtMs, Number.MAX_SAFE_INTEGER);
  assert.equal(raw.recent[3].startedAtMs, 0);
});

test("settling is idempotent and snapshots detach both rings and every nested object", () => {
  const f = fixture();
  const sample = completed(f, { descriptionFailed: true });
  sample.finish(true);
  const first = f.recorder.getEvidence();
  const projected = deviceListEvidence(first);
  assert.deepEqual(projected, first);
  projected.recent[0].describe.failedCount = 9;
  first.recent[0].roster.source = "changed";
  first.slowOrFailedRecent[0].describe.deviceCount = 123;
  first.recent.length = 0;
  const next = f.recorder.getEvidence();
  assert.equal(next.completed, 1);
  assert.equal(next.recent[0].roster.source, "fresh_sdk");
  assert.equal(next.recent[0].describe.failedCount, 1);
  assert.equal(next.slowOrFailedRecent[0].describe.deviceCount, 1);
  assert.notEqual(next.recent[0], next.slowOrFailedRecent[0]);
});

test("projection rejects non-integer numbers, arbitrary strings, extra fields and inconsistent counters", () => {
  const mutations = [
    (raw) => {
      raw.completed = -1;
    },
    (raw) => {
      raw.completed = 1.5;
    },
    (raw) => {
      raw.completed = Infinity;
    },
    (raw) => {
      raw.completed = NaN;
    },
    (raw) => {
      raw.completed = Number.MAX_SAFE_INTEGER + 1;
    },
    (raw) => {
      raw.recent[0].startedAtMs = "2026-10-23";
    },
    (raw) => {
      raw.recent[0].durationMs = -1;
    },
    (raw) => {
      raw.recent[0].outcome = "private failure";
    },
    (raw) => {
      raw.recent[0].roster.source = "cache";
    },
    (raw) => {
      raw.recent[0].describe.maxDurationMs = 0.5;
    },
    (raw) => {
      raw.recent[0].describe.deviceCount = 0;
    },
    (raw) => {
      raw.recent[0].describe.slowCount = 2;
    },
    (raw) => {
      raw.recent[0].describe.failedCount = 2;
    },
    (raw) => {
      raw.recent[0].outcome = "succeeded";
    },
    (raw) => {
      raw.recent[0].describe.failedCount = 0;
    },
    (raw) => {
      raw.recent[0].private = "private";
    },
    (raw) => {
      raw.recent[0].roster.private = "private";
    },
    (raw) => {
      raw.recent[0].describe.private = "private";
    },
    (raw) => {
      raw.private = "private";
    },
    (raw) => {
      raw[Symbol("private")] = 1;
    },
    (raw) => {
      raw.recentEvicted = 1;
    },
    (raw) => {
      raw.slowOrFailedEvicted = 1;
    },
    (raw) => {
      raw.slowOrFailed = 2;
    },
    (raw) => {
      raw.slowOrFailedRecent[0].outcome = "succeeded";
      raw.slowOrFailedRecent[0].describe.failedCount = 0;
    },
  ];
  for (const mutate of mutations) {
    const raw = evidence();
    mutate(raw);
    assert.equal(deviceListEvidence(raw), null, mutate.toString());
  }
  for (const raw of [null, undefined, false, "private", [], new Date()]) assert.equal(deviceListEvidence(raw), null);
});

test("own data descriptors are required for root, rings, rows and all nested fields without invoking getters", () => {
  const paths = [
    ["completed"],
    ["recent"],
    ["slowOrFailedRecent"],
    ["recent", "0"],
    ["slowOrFailedRecent", "0"],
    ...["startedAtMs", "durationMs", "outcome", "roster", "describe"].map((key) => ["recent", "0", key]),
    ...["source", "durationMs"].map((key) => ["recent", "0", "roster", key]),
    ...["durationMs", "deviceCount", "completedCount", "maxDurationMs", "slowCount", "failedCount"].map((key) => [
      "recent",
      "0",
      "describe",
      key,
    ]),
  ];
  let getterCalls = 0;
  for (const path of paths) {
    for (const inherited of [false, true]) {
      const raw = evidence();
      let target = raw;
      for (const key of path.slice(0, -1)) target = target[key];
      const key = path.at(-1);
      if (inherited) {
        const value = target[key];
        delete target[key];
        Object.setPrototypeOf(target, Object.assign(Object.create(Object.getPrototypeOf(target)), { [key]: value }));
      } else {
        Object.defineProperty(target, key, {
          get() {
            getterCalls++;
            throw new Error("must not run");
          },
          configurable: true,
        });
      }
      assert.equal(deviceListEvidence(raw), null, `${path.join(".")} inherited=${inherited}`);
    }
  }
  assert.equal(getterCalls, 0);
});

test("array projection rejects holes, extra properties, symbols, oversized rings and invalid length descriptors", () => {
  const mutations = [
    (raw) => {
      delete raw.recent[0];
    },
    (raw) => {
      raw.recent.extra = "private";
    },
    (raw) => {
      raw.recent[Symbol("private")] = 1;
    },
    (raw) => {
      raw.recent.length = 21;
    },
    (raw) => {
      raw.recent = { 0: raw.recent[0], length: 1 };
    },
    (raw) => {
      raw.recent = Object.create(raw.recent);
    },
    (raw) => {
      raw.recent = new Proxy(raw.recent, {
        getOwnPropertyDescriptor(target, key) {
          if (key === "length") return undefined;
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      });
    },
  ];
  for (const mutate of mutations) {
    const raw = evidence();
    mutate(raw);
    assert.equal(deviceListEvidence(raw), null);
  }
  const raw = evidence();
  let reads = 0;
  raw.recent = new Proxy(raw.recent, {
    get() {
      reads++;
      throw new Error("must not read array properties");
    },
  });
  assert.equal(deviceListEvidence(raw), null);
  assert.equal(reads, 0);
});

test("null-prototype records project to ordinary detached objects", () => {
  const raw = evidence();
  for (const object of [raw, raw.recent[0], raw.recent[0].roster, raw.recent[0].describe])
    Object.setPrototypeOf(object, null);
  const projected = deviceListEvidence(raw);
  assert.ok(projected);
  assert.equal(Object.getPrototypeOf(projected), Object.prototype);
  assert.equal(Object.getPrototypeOf(projected.recent[0].describe), Object.prototype);
});
