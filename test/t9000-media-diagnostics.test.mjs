import "./fixtures/no-socket-guard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMediaDiagnostics } from "../src/t9000-media-diagnostics.mjs";
import { createDiagnostics } from "../src/diagnostics.mjs";
import { createState } from "../src/state.mjs";

function fixture() {
  let time = 0;
  const diagnostics = createMediaDiagnostics({ enabled: true, now: () => time });
  const attempt = diagnostics.begin("camera");
  return {
    diagnostics,
    attempt,
    at: (value) => {
      time = value;
    },
    row: () => diagnostics.snapshot().recent[0],
    chunk: () => attempt.data(Buffer.alloc(1)),
  };
}

test("media snapshot exposes schema 3 and the stall threshold", () => {
  const { diagnostics } = fixture();
  assert.equal(diagnostics.snapshot().schemaVersion, 3);
  assert.equal(diagnostics.snapshot().stallGapMs, 10_000);
  assert.equal(createMediaDiagnostics(), null);
});

test("classifies SDK keyframe failures and current RTC start failures without retaining exception text", () => {
  for (const [message, reason] of [
    ["no clean keyframe within 20000ms (source state: warming)", "keyframe_timeout"],
    ["timeout waiting for a clean keyframe", "keyframe_timeout"],
    ["source ended before a keyframe (state: idle)", "keyframe_source_ended"],
    ["rtc live channel 2: first IDR frame timed out", "first_video_timeout"],
    ["rtc live channel 2: command channel not open", "start_send_refused"],
    ["[rtc] channel 2 live start rejected: -108", "start_rejected"],
    ["rtc live channel 2: session closed", "session_closed"],
  ]) {
    const f = fixture();
    f.attempt.fail(new Error(message), "acquire");
    assert.equal(f.row().error, reason);
    assert.equal(JSON.stringify(f.row()).includes(message), false);
  }
});

test("keyframe counters distinguish media surfaces and detach their diagnostics output", () => {
  const diagnostics = createDiagnostics({ eufy: {}, state: createState() });
  diagnostics.recordMediaFailure("snapshot", new Error("no clean keyframe within 15000ms"));
  diagnostics.recordMediaFailure("streamAcquire", new Error("timeout waiting for a clean keyframe"));
  diagnostics.recordMediaFailure("streamFeed", new Error("source ended before a keyframe"));
  diagnostics.recordMediaFailure("streamFeed", new Error("private-text"));
  const snapshot = diagnostics.diagnostics(false).mediaFailures;
  assert.deepEqual(snapshot, {
    snapshot: { keyframe_timeout: 1, keyframe_source_ended: 0 },
    streamAcquire: { keyframe_timeout: 1, keyframe_source_ended: 0 },
    streamFeed: { keyframe_timeout: 0, keyframe_source_ended: 1 },
  });
  snapshot.streamFeed.keyframe_source_ended = 0;
  assert.equal(diagnostics.diagnostics(false).mediaFailures.streamFeed.keyframe_source_ended, 1);
});

test("thumbnail diagnostics expose only the recognized v1 owner counters", () => {
  const diagnostics = createDiagnostics({
    state: createState(),
    eufy: {
      getThumbnailDiagnostics: () => ({
        enabled: true,
        counters: { v1_owner_camera: 2, v1_owner_parent: 1, v1_owner_mismatch: 0, v1_owner_other: 4 },
      }),
    },
  });
  const { counters } = diagnostics.diagnostics(false).thumbnailPipeline.sdk;
  assert.equal(counters.v1_owner_camera, 2);
  assert.equal(counters.v1_owner_parent, 1);
  assert.equal(counters.v1_owner_mismatch, 0);
  assert.equal(Object.hasOwn(counters, "v1_owner_other"), false);
});

test("media chunk stamps advance while first byte stays fixed and max gap retains the largest", () => {
  const f = fixture();
  f.at(100);
  f.chunk();
  assert.equal(f.row().firstByteAtMs, 100);
  assert.equal(f.row().lastByteAtMs, 100);
  assert.equal(f.row().maxGapMs, 0);
  f.at(400);
  f.chunk();
  assert.equal(f.row().lastByteAtMs, 400);
  assert.equal(f.row().maxGapMs, 300);
  f.at(1400);
  f.chunk();
  f.at(1500);
  f.chunk();
  assert.equal(f.row().firstByteAtMs, 100);
  assert.equal(f.row().lastByteAtMs, 1500);
  assert.equal(f.row().maxGapMs, 1000);
  assert.equal(f.row().chunks, 4);
  assert.equal(f.row().bytes, 4);
  assert.equal(f.row().stalls, 0);
});

test("each midstream gap counts once at 10 seconds, but not at 9.9 seconds", () => {
  const f = fixture();
  f.chunk();
  f.at(9900);
  f.chunk();
  assert.equal(f.row().stalls, 0);
  f.at(19900);
  f.chunk();
  assert.equal(f.row().stalls, 1);
  f.at(19901);
  f.chunk();
  assert.equal(f.row().stalls, 1);
  f.at(39901);
  f.chunk();
  assert.equal(f.row().stalls, 2);
  f.at(39902);
  f.attempt.finish("ended");
  assert.equal(f.row().stalls, 2);
  assert.equal(f.row().maxGapMs, 20000);
});

for (const gap of [9900, 10000, 10001]) {
  test(`trailing gap of ${gap} ms is counted exactly once at finish`, () => {
    const f = fixture();
    f.at(100);
    f.chunk();
    f.at(100 + gap);
    assert.equal(f.row().stalls, 0);
    f.attempt.finish("request_aborted");
    assert.equal(f.row().stalls, gap >= 10000 ? 1 : 0);
    assert.equal(f.row().maxGapMs, 0);
    assert.equal(f.row().endedAtMs, 100 + gap);
    assert.equal(f.row().outcome, "request_aborted");
    assert.equal(f.row().error, null);
    const finished = f.row();
    f.at(50000);
    f.attempt.finish("closed");
    f.chunk();
    assert.deepEqual(f.row(), finished);
  });
}

test("no bytes keeps null media stamps and max gap with zero stalls", () => {
  const f = fixture();
  f.attempt.data(Buffer.alloc(0));
  f.attempt.data("ignored");
  f.at(20000);
  f.attempt.finish("ended");
  assert.equal(f.row().firstByteAtMs, null);
  assert.equal(f.row().lastByteAtMs, null);
  assert.equal(f.row().maxGapMs, null);
  assert.equal(f.row().stalls, 0);
  assert.equal(f.row().chunks, 0);
  assert.equal(f.row().bytes, 0);
});

test("finish records a trailing stall after fail and preserves feed_error", () => {
  const f = fixture();
  f.chunk();
  f.attempt.fail(new Error("RTC session closed"), "feed");
  f.at(10000);
  f.attempt.finish("request_aborted");
  assert.equal(f.row().stalls, 1);
  assert.equal(f.row().outcome, "feed_error");
  assert.equal(f.row().error, "session_closed");
});

test("finish preserves acquire_error", () => {
  const f = fixture();
  f.attempt.fail(new Error("RTC live session closed during start"), "acquire");
  f.attempt.finish("closed");
  assert.equal(f.row().outcome, "acquire_error");
  assert.equal(f.row().error, "session_closed");
});

for (const reason of [
  "ended",
  "closed",
  "response_closed",
  "response_error",
  "request_aborted",
  "stopping",
  "no_live_capability",
  "unexpected",
]) {
  test(`finish preserves outcome mapping for ${reason}`, () => {
    const f = fixture();
    f.attempt.finish(reason);
    assert.equal(f.row().outcome, reason === "unexpected" ? "cleanup" : reason);
    assert.equal(f.row().error, null);
  });
}

test("invalid and backward clock stamps do not invent stalls or negative gaps", () => {
  const f = fixture();
  f.at(100);
  f.chunk();
  f.at(50);
  f.chunk();
  assert.equal(f.row().maxGapMs, 0);
  f.at(NaN);
  f.chunk();
  assert.equal(f.row().lastByteAtMs, null);
  f.at(20000);
  f.chunk();
  assert.equal(f.row().lastByteAtMs, 20000);
  assert.equal(f.row().maxGapMs, 0);
  f.at(Infinity);
  f.attempt.finish("ended");
  assert.equal(f.row().endedAtMs, null);
  assert.equal(f.row().stalls, 0);
});

test("largest valid clock gap stays within safe integer bounds", () => {
  const f = fixture();
  f.chunk();
  f.at(Number.MAX_SAFE_INTEGER);
  f.chunk();
  f.attempt.finish("ended");
  assert.equal(f.row().lastByteAtMs, Number.MAX_SAFE_INTEGER);
  assert.equal(f.row().maxGapMs, Number.MAX_SAFE_INTEGER);
  assert.equal(f.row().stalls, 1);
});
