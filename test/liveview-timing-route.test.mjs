import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHttpHandler } from "../src/http-routes.mjs";
import { createState } from "../src/state.mjs";

function setup({ accept = true, ready = true } = {}) {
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
      if (accept === "throw") throw new Error("down");
      return accept;
    },
    eventLog() {},
    broadcast() {},
  };
  return { handler: createHttpHandler(ctx), patches };
}

async function call(handler, method, url) {
  const req = Object.assign(new EventEmitter(), { method, url, headers: { host: "localhost" }, socket: {} });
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
    active: {},
  });
  assert.deepEqual(await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=steady"), {
    code: 200,
    body: { ok: true, variant: "steady" },
  });
  assert.deepEqual(patches, [["SYNTH_CAMERA", "src-steady"]]);
  assert.deepEqual((await call(handler, "GET", "/liveview-timing")).body.active, { SYNTH_CAMERA: "steady" });
  await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=default");
  assert.deepEqual(patches.at(-1), ["SYNTH_CAMERA", "src-default"]);
  assert.deepEqual((await call(handler, "GET", "/liveview-timing")).body.active, {});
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

test("a refused or failed go2rtc patch keeps the previous state", async () => {
  for (const accept of [false, "throw"]) {
    const { handler } = setup({ accept });
    assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=passthrough")).code, 502);
    assert.deepEqual((await call(handler, "GET", "/liveview-timing")).body.active, {});
  }
});

test("the switch is unavailable before the bridge is ready", async () => {
  const { handler, patches } = setup({ ready: false });
  assert.equal((await call(handler, "POST", "/liveview-timing/SYNTH_CAMERA?variant=steady")).code, 503);
  assert.deepEqual(patches, []);
});
