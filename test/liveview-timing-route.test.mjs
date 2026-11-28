import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHttpHandler } from "../src/http-routes.mjs";
import { createState } from "../src/state.mjs";

function setup({ accept = true, ready = true, delays = [] } = {}) {
  const state = createState();
  state.flags.ready = ready;
  const patches = [];
  const ctx = {
    cfg: { streamIdleMs: 0 },
    state,
    eventImageDir: path.join(os.tmpdir(), "liveview-timing-fixture-no-images"),
    eventImageStore: { read: () => { throw new Error("No image"); } },
    eufy: { getDevices: async () => [] },
    streamConsumerLogMs: 0,
    authStatus: () => ({ state: "ok" }),
    t9000TimingSource: (sn, variant) =>
      sn === "SYNTH_CAMERA" && ["default", "steady", "passthrough"].includes(variant) ? `src-${variant}` : null,
    patchGo2rtcSource: async (sn, src) => {
      patches.push([sn, src]);
      const delay = delays.shift();
      if (delay) await new Promise((r) => setTimeout(r, delay));
      const outcome = Array.isArray(accept) ? accept.shift() : accept;
      if (outcome === "throw") throw new Error("down");
      return outcome;
    },
    eventLog() {},
    broadcast() {},
  };
  return { handler: createHttpHandler(ctx), patches };
}

async function call(handler, method, url, remoteAddress = "127.0.0.1") {
  const req = Object.assign(new EventEmitter(), { method, url, headers: { host: "localhost" }, socket: { remoteAddress } });
  const chunks = [];
  const res = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
  res.writeHead = (code) => { res.statusCode = code; };
  const done = new Promise((r) => res.on("finish", r));
  await handler(req, res);
  await done;
  return { code: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || "null") };
}

test("switching a bound camera patches go2rtc and is listed until switched back", async () => {
  const { handler, patches } = setup();
  assert.deepEqual((await call(handler, "GET", "/liveview-timing")).body, {
    variants: ["default", "steady", "passthrough"],
    configured: {},
  });
  assert.deepEqual(await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=steady"), {
    code: 200,
    body: { ok: true, variant: "steady" },
  });
  assert.deepEqual(patches, [["SYNTH_CAMERA", "src-steady"]]);
  assert.deepEqual((await call(handler, "GET", "/liveview-timing")).body.configured, { SYNTH_CAMERA: "steady" });
  await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=default");
  assert.deepEqual(patches.at(-1), ["SYNTH_CAMERA", "src-default"]);
  assert.deepEqual((await call(handler, "GET", "/liveview-timing")).body.configured, {});
});

test("unknown cameras, unknown variants and wrong methods never reach go2rtc", async () => {
  const { handler, patches } = setup();
  assert.equal((await call(handler, "POST", "/liveview-timing/OTHER?variant=steady")).code, 404);
  assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=fast")).code, 404);
  assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA")).code, 404);
  assert.equal((await call(handler, "GET", "/liveview-timing/SYNTH_CAMERA?variant=steady")).code, 405);
  assert.equal((await call(handler, "POST", "/liveview-timing")).code, 405);
  assert.deepEqual(patches, []);
});

test("a refused patch keeps the previous state and a failed one reports unknown", async () => {
  for (const accept of [false, "throw"]) {
    const { handler } = setup({ accept });
    assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=passthrough")).code, 502);
    assert.deepEqual(
      (await call(handler, "GET", "/liveview-timing")).body.configured,
      accept === "throw" ? { SYNTH_CAMERA: "unknown" } : {},
    );
  }
});

test("the switch is unavailable before the bridge is ready", async () => {
  const { handler, patches } = setup({ ready: false });
  assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=steady")).code, 503);
  assert.deepEqual(patches, []);
});

test("only loopback callers can read or switch timing", async () => {
  const { handler, patches } = setup();
  for (const address of ["192.0.2.10", "::ffff:192.0.2.10", ""]) {
    assert.equal((await call(handler, "GET", "/liveview-timing", address)).code, 403);
    assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=steady", address)).code, 403);
  }
  assert.equal((await call(handler, "GET", "/liveview-timing", "::1")).code, 200);
  assert.deepEqual(patches, []);
});

test("extra path segments and repeated variants are refused", async () => {
  const { handler, patches } = setup();
  assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA/extra?variant=steady")).code, 405);
  assert.equal((await call(handler, "GET", "/liveview-timing/")).code, 405);
  assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=steady&variant=passthrough")).code, 404);
  assert.deepEqual(patches, []);
});

test("overlapping switches for one camera apply in request order", async () => {
  const { handler, patches } = setup({ delays: [30, 0] });
  const first = call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=steady");
  const second = call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=passthrough");
  assert.equal((await second).code, 200);
  assert.equal((await first).code, 200);
  assert.deepEqual(patches.map(([, src]) => src), ["src-steady", "src-passthrough"]);
  assert.deepEqual((await call(handler, "GET", "/liveview-timing")).body.configured, { SYNTH_CAMERA: "passthrough" });
});

test("a failed switch after a successful one keeps the earlier variant", async () => {
  const { handler, patches } = setup({ accept: [true, false, "throw"] });
  assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=steady")).code, 200);
  assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=passthrough")).code, 502);
  assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=default")).code, 502);
  assert.equal(patches.length, 3);
  // A refusal keeps the earlier variant; an exception (timeout, lost reply) is reported as unknown.
  assert.deepEqual((await call(handler, "GET", "/liveview-timing")).body.configured, { SYNTH_CAMERA: "unknown" });
});

test("a refusal after a successful switch keeps the earlier variant", async () => {
  const { handler } = setup({ accept: [true, false] });
  await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=steady");
  assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=passthrough")).code, 502);
  assert.deepEqual((await call(handler, "GET", "/liveview-timing")).body.configured, { SYNTH_CAMERA: "steady" });
});

test("a later successful switch clears an unknown variant", async () => {
  const { handler } = setup({ accept: ["throw", true, "throw", true] });
  assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=steady")).code, 502);
  assert.deepEqual((await call(handler, "GET", "/liveview-timing")).body.configured, { SYNTH_CAMERA: "unknown" });
  assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=passthrough")).code, 200);
  assert.deepEqual((await call(handler, "GET", "/liveview-timing")).body.configured, { SYNTH_CAMERA: "passthrough" });
  assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=steady")).code, 502);
  assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=default")).code, 200);
  assert.deepEqual((await call(handler, "GET", "/liveview-timing")).body.configured, {});
});
