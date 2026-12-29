// The Turn Tracker's reading in the answer to a VM push (src/turnRead.js), used by the VM's LIKELY spread.
import test from "node:test";
import assert from "node:assert/strict";
import { computeTurnTracker, getTurnConfig } from "../src/turnTracker.js";
import { buildTurnRead } from "../src/turnRead.js";

const at = Date.parse("2026-12-28T09:37:21+05:30");
const tick = (minutes, futPrice, oi, put, call) => ({
  minutes, time: `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`,
  futPrice, futCombinedOI: oi, putWriting: put, callWriting: call, netDiff: put - call,
});

test("turn read: the tracker's own stage, prices and stop, nothing recomputed", () => {
  const timeline = [tick(571, 25232, 200000, 100000, 100000)];
  for (let m = 572; m <= 577; m++) timeline.push(tick(m, 25232 + (m - 571) * 7, 200000 + (m - 571) * 60, 100000 + (m - 571) * 12000, 100000 + (m - 571) * 2000));
  const t = computeTurnTracker({ timeline, isoDate: "2026-12-28", config: getTurnConfig({}) });
  assert.equal(t.stage, "LIKELY_TURN", t.message);
  assert.deepEqual(buildTurnRead(t, { snapshotAt: at, futuresExpiry: "29-Dec-2026" }), {
    status: "OK", stage: "LIKELY_TURN", direction: "BULLISH", at: "2026-12-28T04:07:21.000Z",
    now: { kind: undefined, time: "09:37", minutes: 577, price: 25274 }, extreme: { kind: "low", time: "09:31", minutes: 571, price: 25232 },
    stop: 25222, futuresExpiry: "29-Dec-2026",
  });
});

test("turn read: no stage, no tracker, no time", () => {
  assert.deepEqual(buildTurnRead({ status: "BUILDING", stage: null, direction: null }, { snapshotAt: at }), {
    status: "BUILDING", stage: null, direction: null, at: "2026-12-28T04:07:21.000Z", now: null, extreme: null, stop: null, futuresExpiry: null,
  });
  for (const t of [null, undefined, "x", {}]) assert.equal(buildTurnRead(t, { snapshotAt: at }), null);
  assert.equal(buildTurnRead({ status: "OK" }, {}), null);
});
