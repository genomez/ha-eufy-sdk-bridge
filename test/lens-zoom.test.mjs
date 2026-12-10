import "./fixtures/no-socket-guard.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { test } from "node:test";
import { wireDeviceEvents } from "../src/device-events.mjs";
import { createState } from "../src/state.mjs";
import { createWsServer } from "../src/ws-server.mjs";

const sn = "fixture-camera";
const stationSn = "fixture-station";

function fixture(t, { model = "T8425", rtcMedia = true, conflicts = [], failure } = {}) {
  const calls = [];
  const messages = [];
  const telemetry = [];
  const debug = [];
  let lookups = 0;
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
          ptz: () => ({
            zoom: async (...args) => {
              calls.push(args);
              if (failure) throw new Error(failure);
            },
          }),
        };
      },
      getCachedDeviceContext: () => ({ parentLink: "consistent", rtcMedia }),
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
  const select = (args) =>
    ws.handleMessage(
      owner,
      Buffer.from(
        JSON.stringify({
          id: 1,
          cmd: "device.action",
          sn,
          action: "lensZoom",
          args,
        }),
      ),
    );
  return { calls, messages, select, telemetry, debug, lookups: () => lookups };
}

test("normal WS action sends once per level without a running stream and publishes ACK state", async (t) => {
  const f = fixture(t);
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
    sibling: { model: "T8416" },
    other: { model: "T8426" },
    legacy: { rtcMedia: false },
    conflict: { conflicts: [stationSn] },
  })) {
    await t.test(label, async (sub) => {
      const f = fixture(sub, options);
      await f.select([1]);
      assert.equal(f.messages.pop().code, "command_unsupported");
      assert.deepEqual(f.calls, []);
    });
  }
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
    assert.deepEqual(
      events,
      [1, 2, 3, null, null, null, null].map((level) => ({
        event: "lensZoomChanged",
        deviceSn: sn,
        level,
      })),
    );
  } finally {
    stop();
  }
  assert.equal(eufy.listenerCount("lensZoomChanged"), 0);
});
