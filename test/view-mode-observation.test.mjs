import assert from "node:assert/strict";
import { test } from "node:test";
import { createHttpHandler } from "../src/http-routes.mjs";
import { createState } from "../src/state.mjs";

const camera = "fixture-camera";
const route = `/experimental/view-mode/${camera}`;
const row = { value: 5, source: "station_read", receivedAtMs: 4000, producerTimeMs: 3000 };

function fixture(overrides = {}) {
  const state = createState();
  state.flags.ready = true;
  const calls = [];
  const eufy = {
    getViewModeObservation(target) {
      calls.push(["get", target]);
      const internal = { ...row, internal: "private detail" };
      return { current: internal, recent: [internal], nonNumericCount: 1 };
    },
    async readViewModeObservation(target) {
      calls.push(["read", target]);
      return { readBack: { ...row, internal: "private detail" }, notificationCorrelation: "temporal-only" };
    },
    ...overrides,
  };
  const handler = createHttpHandler({
    cfg: {}, state, eufy, eventImageStore: {}, authStatus: () => ({ state: "ok" }),
  });
  async function call(method, url = route, options = {}) {
    const req = {
      method, url,
      socket: { remoteAddress: options.address ?? "::1" },
      headers: { host: options.host ?? "localhost", ...options.headers },
    };
    const headers = {};
    const res = {
      setHeader(key, value) { headers[key] = value; },
      writeHead(status) { this.status = status; },
      end(body) { this.body = JSON.parse(body); },
    };
    await handler(req, res);
    return { status: res.status, body: res.body, headers };
  }
  return { call, calls, state };
}

test("serves only raw values, sources and times and runs one explicit read", async () => {
  const { call, calls } = fixture();
  const snapshot = await call("GET");
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.headers["Cache-Control"], "no-store");
  assert.deepEqual(snapshot.body, { current: row, recent: [row], nonNumericCount: 1 });
  const read = await call("POST", `${route}/read`);
  assert.equal(read.status, 200);
  assert.equal(read.headers["Cache-Control"], "no-store");
  assert.deepEqual(read.body, { readBack: row, notificationCorrelation: "temporal-only" });
  assert.deepEqual(calls, [["get", camera], ["read", camera]]);
});

test("reports why a station read has no numeric result", async () => {
  for (const reason of ["missing", "inconsistent", "non_numeric"]) {
    const { call } = fixture({
      readViewModeObservation: async () => ({
        readBack: null, readBackReason: reason, notificationCorrelation: "temporal-only", internal: "private detail",
      }),
    });
    const { status, body } = await call("POST", `${route}/read`);
    assert.equal(status, 200);
    assert.deepEqual(body, { readBack: null, readBackReason: reason, notificationCorrelation: "temporal-only" });
  }
});

test("rejects nonlocal peers, hosts, browser POSTs, and requests before authentication", async () => {
  const { call, calls, state } = fixture();
  assert.equal((await call("GET", route, { address: "" })).status, 403);
  assert.equal((await call("GET", route, { host: "nonlocal.invalid" })).status, 403);
  assert.equal((await call("GET", `http://localhost${route}`, { host: "nonlocal.invalid" })).status, 403);
  assert.equal((await call("GET", `/\\localhost${route}`, { host: "nonlocal.invalid" })).status, 403);
  assert.equal((await call("POST", `${route}/read`, { headers: { origin: "http://localhost" } })).status, 403);
  state.flags.ready = false;
  assert.equal((await call("GET")).status, 503);
  assert.deepEqual(calls, []);
});

test("allows only GET on the observation and POST on the read", async () => {
  const { call, calls } = fixture();
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
    const response = await call(method, `${route}?value=12`);
    assert.equal(response.status, 405);
    assert.equal(response.headers.Allow, "GET");
  }
  assert.equal((await call("GET", `${route}/read`)).headers.Allow, "POST");
  assert.equal((await call("POST", `${route}/read?value=2`)).status, 400);
  assert.equal((await call("POST", `${route}/write`)).status, 404);
  assert.equal((await call("GET", `${route},fixture-sibling`)).status, 404);
  assert.deepEqual(calls, []);
});

test("returns sanitized errors for missing, unsupported, busy and failed reads", async () => {
  for (const [reason, status] of [
    ["unknown_camera", 404], ["unsupported_target", 409], ["station_busy", 409], ["unexpected", 502],
  ]) {
    const refuse = () => {
      throw Object.assign(new Error("private detail"), { name: "ViewModeObservationError", reason });
    };
    const { call } = fixture({ getViewModeObservation: refuse, readViewModeObservation: refuse });
    for (const response of [await call("GET"), await call("POST", `${route}/read`)]) {
      assert.equal(response.status, status);
      assert.doesNotMatch(JSON.stringify(response.body), /private detail/);
    }
  }
});
