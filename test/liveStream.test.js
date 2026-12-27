// Live stream (phase 2): the slim payload /api/poll returns to the VM, and the dashboard's
// event handling (src/streamPayload.js, src/liveStreamCore.js).
import test from "node:test";
import assert from "node:assert/strict";
import { buildStreamPayload, wantsStreamPayload, STREAM_TICKS } from "../src/streamPayload.js";
import {
  applyStreamMessage,
  createStreamState,
  isStreamStale,
  payloadFromState,
  retryDelayMs,
  streamUrlFrom,
} from "../src/liveStreamCore.js";

const tick = (m, extra = {}) => ({ minutes: m, pcr: 1, ...extra });

test("stream payload: snapshot without the timeline, plus the last few ticks", () => {
  const payload = { spotPrice: 25900, floor: 25800, intradayTimeline: [tick(555), tick(556), tick(557), tick(558)] };
  const p = buildStreamPayload(payload);
  assert.equal(p.v, 1);
  assert.deepEqual(p.snapshot, { spotPrice: 25900, floor: 25800 });
  assert.equal("intradayTimeline" in p.snapshot, false);
  assert.deepEqual(p.ticks.map((t) => t.minutes), [556, 557, 558]);
  assert.equal(STREAM_TICKS, 3);
  assert.equal(payload.intradayTimeline.length, 4, "the input is not changed");
});

test("stream payload: bad input and missing timeline", () => {
  assert.equal(buildStreamPayload(null), null);
  assert.equal(buildStreamPayload([1]), null);
  assert.deepEqual(buildStreamPayload({ spotPrice: 1 }), { v: 1, snapshot: { spotPrice: 1 }, ticks: [] });
  const p = buildStreamPayload({ intradayTimeline: [null, { minutes: "x" }, tick(600)] });
  assert.deepEqual(p.ticks.map((t) => t.minutes), [600]);
});

test("stream header: only an explicit yes asks for the payload", () => {
  for (const v of ["1", "true", "YES", " 1 "]) assert.equal(wantsStreamPayload(v), true, v);
  for (const v of [undefined, null, "", "0", "false", "no"]) assert.equal(wantsStreamPayload(v), false, String(v));
});

test("stream url: https only, read key appended", () => {
  assert.equal(streamUrlFrom("", "k"), null);
  assert.equal(streamUrlFrom("http://vm.example/stream", "k"), null, "plain http is refused (mixed content)");
  assert.equal(streamUrlFrom("https://vm.example.ts.net/stream", ""), "https://vm.example.ts.net/stream");
  assert.equal(streamUrlFrom("https://vm.example.ts.net/stream", "a b"), "https://vm.example.ts.net/stream?key=a%20b");
  assert.equal(streamUrlFrom("https://vm.example.ts.net/stream?x=1", "k"), "https://vm.example.ts.net/stream?x=1&key=k");
});

test("stream state: full replaces the day, tick merges by minute, later tick wins", () => {
  let s = createStreamState();
  assert.equal(payloadFromState(s), null, "no payload before a snapshot");
  s = applyStreamMessage(s, "full", { date: "2026-12-22", seq: 3, snapshot: { spotPrice: 1 }, ticks: [tick(557), tick(555), tick(556)] }).state;
  let p = payloadFromState(s);
  assert.deepEqual(p.intradayTimeline.map((t) => t.minutes), [555, 556, 557], "sorted by minute");
  assert.equal(p.spotPrice, 1);
  assert.equal(p.streamSeq, 3);

  const before = s;
  const r = applyStreamMessage(s, "tick", { date: "2026-12-22", seq: 4, snapshot: { spotPrice: 2 }, ticks: [tick(557, { pcr: 9 }), tick(558)] });
  assert.equal(r.changed, true);
  s = r.state;
  p = payloadFromState(s);
  assert.deepEqual(p.intradayTimeline.map((t) => t.minutes), [555, 556, 557, 558]);
  assert.equal(p.intradayTimeline[2].pcr, 9, "the newer tick for a minute replaces the older one");
  assert.equal(p.spotPrice, 2);
  assert.equal(payloadFromState(before).intradayTimeline.length, 3, "the old state is untouched");

  s = applyStreamMessage(s, "full", { date: "2026-12-22", seq: 9, snapshot: { spotPrice: 3 }, ticks: [tick(600)] }).state;
  assert.deepEqual(payloadFromState(s).intradayTimeline.map((t) => t.minutes), [600], "full replaces everything");
});

test("stream state: a tick from a new day starts the day clean; pings and junk change nothing", () => {
  let s = applyStreamMessage(createStreamState(), "full", { date: "2026-12-22", seq: 1, snapshot: { a: 1 }, ticks: [tick(555)] }).state;
  s = applyStreamMessage(s, "tick", { date: "2026-12-23", seq: 1, snapshot: { a: 2 }, ticks: [tick(556)] }).state;
  assert.deepEqual(payloadFromState(s).intradayTimeline.map((t) => t.minutes), [556]);
  for (const [type, data] of [["ping", { seq: 5 }], ["tick", null], ["other", { ticks: [tick(1)] }]]) {
    const r = applyStreamMessage(s, type, data);
    assert.equal(r.changed, false, type);
    assert.equal(r.state, s);
  }
});

test("stream health: stale after the window, retry back-off is capped", () => {
  assert.equal(isStreamStale(null, 1000), true);
  assert.equal(isStreamStale(1000, 1000 + 45000), false);
  assert.equal(isStreamStale(1000, 1000 + 45001), true);
  assert.deepEqual([0, 1, 2, 3, 4, 50].map(retryDelayMs), [5000, 10000, 30000, 60000, 60000, 60000]);
});
