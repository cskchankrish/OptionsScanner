import test from "node:test";
import assert from "node:assert/strict";
import { flowShadowOf, longPctOf, compactFlowPath, holdRuleFor, simulateHold, evaluateDayHolds, aggregateHolds } from "../src/holdShadow.js";
import { buildSignalEvent, recordFlowPoint, finaliseDay, keys, publicDayView } from "../src/scorecard.js";
import { buildFlowEntry } from "../src/flowBridge.js";

// One tick a minute 09:15–15:40, spot = futures − 30.
function series(priceAt) {
  const m = [], f = [], s = [];
  for (let x = 555; x <= 940; x++) { m.push(x); f.push(priceAt(x)); s.push(priceAt(x) - 30); }
  return { m, f, s };
}
const path = (pcrAt, longAt = () => 50) => compactFlowPath(Array.from({ length: 386 }, (_, i) => [555 + i, pcrAt(555 + i), longAt(555 + i)]));
// Bear at 10:00, spot 25000 (futures 25030): stop 25060, T1 24900, T2 24800 (spot).
const bear = (flow = {}, data = {}) => ({
  id: "S1", section: "SIGNAL", type: "SYNERGY_BEAR", time: "10:00", minutes: 600, direction: "BEARISH",
  data: { grade: "SYNERGY_BEAR", decision: "VETO_EXTREME_PCR", pcr: 0.6, entry: 25000, sl: 25060, t1: 24900, t2: 24800,
    flow: { longPct: 50, chainDecision: "VETO_EXTREME_PCR", pcrHigh: 1.63, pcrLow: 0.65, ...flow }, ...data },
});
const bull = (flow = {}, data = {}) => ({
  ...bear(), direction: "BULLISH", type: "SYNERGY_BULL",
  data: { grade: "SYNERGY_BULL", decision: "VETO_EXTREME_PCR", pcr: 1.7, entry: 25000, sl: 24940, t1: 25100, t2: 25200,
    flow: { longPct: 50, chainDecision: "VETO_EXTREME_PCR", pcrHigh: 1.63, pcrLow: 0.65, ...flow }, ...data },
});

test("which rule applies: PCR block, one-sided longs on an approved signal, or neither", () => {
  assert.equal(holdRuleFor(bear()).key, "PCR_HOLD");
  assert.equal(holdRuleFor(bull()).level, 1.63);
  const ok = { chainDecision: "EXECUTE_HIGH_CONVICTION_SYNERGY" };
  const d = { decision: "EXECUTE_HIGH_CONVICTION_SYNERGY" };
  assert.equal(holdRuleFor(bear({ ...ok, longPct: 91 }, d)).key, "FLOW_HOLD");
  assert.equal(holdRuleFor(bear({ ...ok, longPct: 90 }, d)), null); // "more than 90%"
  assert.equal(holdRuleFor(bull({ ...ok, longPct: 9 }, d)).key, "FLOW_HOLD");
  assert.equal(holdRuleFor(bull({ ...ok, longPct: 95 }, d)), null); // longs agree with a bull
  assert.equal(holdRuleFor(bear({ ...ok, longPct: null }, d)), null);
  assert.equal(holdRuleFor(bear({ chainDecision: "VETO_DIVERGENT_SYNERGY", longPct: 95 })), null);
  // Arrived during an open trade: still measured. Stale chain: never.
  assert.equal(holdRuleFor(bear({}, { decision: "BLOCKED_BY_ACTIVE_TRADE" })).key, "PCR_HOLD");
  assert.equal(holdRuleFor(bear({}, { decision: "VETO_STALE_OPTION_CHAIN" })), null);
  assert.equal(holdRuleFor({ ...bear(), data: { decision: "VETO_EXTREME_PCR" } }), null); // recorded before this shadow
});

test("released when PCR goes above the level, and not at the level itself", () => {
  const sr = series((x) => (x <= 600 ? 25030 : 25030 - (x - 600))); // −1 a minute
  const r = simulateHold(bear(), sr, path((x) => (x < 610 ? 0.6 : x < 620 ? 0.65 : 0.66)));
  assert.equal(r.status, "MEASURED");
  assert.equal(r.hold.outcome, "RELEASED");
  assert.equal(r.hold.at, "10:20");
  assert.equal(r.hold.entryFut, 25010);
  assert.equal(r.immediate.pts, 200); // T2
  assert.equal(r.hold.pts, 180); // same exit, 20 points later
  assert.equal(r.holdVsImmediate, -20);
});

test("bull is the mirror: released when PCR falls below the high level", () => {
  const r = simulateHold(bull(), series((x) => (x <= 600 ? 25030 : 25030 + (x - 600))), path((x) => (x < 615 ? 1.63 : 1.62)));
  assert.equal(r.hold.at, "10:15");
  assert.equal(r.hold.pts, 185);
});

test("dropped without a trade: stop first, target first, or never released in 60 minutes", () => {
  const never = path(() => 0.5);
  const stop = simulateHold(bear(), series((x) => (x <= 600 ? 25030 : 25030 + 2 * (x - 600))), never);
  assert.equal(stop.hold.outcome, "STOP_FIRST");
  assert.equal(stop.hold.pts, 0);
  assert.equal(stop.immediate.pts, -60);
  assert.equal(stop.holdVsImmediate, 60);
  const target = simulateHold(bear(), series((x) => (x <= 600 ? 25030 : 25030 - 4 * (x - 600))), never);
  assert.equal(target.hold.outcome, "TARGET_FIRST");
  const late = simulateHold(bear(), series(() => 25030), path((x) => (x <= 660 ? 0.6 : 0.8))); // eases at minute 61
  assert.deepEqual([late.hold.outcome, late.hold.waitMins, late.hold.pts], ["NOT_RELEASED", 60, 0]);
});

test("stop and release in the same minute: the stop wins", () => {
  const r = simulateHold(bear(), series((x) => (x < 610 ? 25030 : 25095)), path((x) => (x < 610 ? 0.6 : 0.8)));
  assert.equal(r.hold.outcome, "STOP_FIRST");
});

test("long %: a bear waits until longs are 90% or less", () => {
  const ev = bear({ chainDecision: "EXECUTE_MODERATE_SYNERGY", longPct: 94 }, { decision: "EXECUTE_MODERATE_SYNERGY", pcr: 0.9 });
  const r = simulateHold(ev, series((x) => (x <= 600 ? 25030 : 25030 - (x - 600))), path(() => 0.9, (x) => (x < 605 ? 94 : 90)));
  assert.equal(r.hold.at, "10:05");
  assert.equal(r.hold.value, 90);
});

test("missing readings are unmeasurable, never a guess", () => {
  const sr = series(() => 25030);
  assert.equal(simulateHold(bear(), sr, null).status, "UNMEASURABLE");
  assert.equal(simulateHold(bear(), sr, path((x) => (x > 605 && x < 630 ? null : 0.6))).status, "UNMEASURABLE");
  assert.equal(simulateHold({ ...bear(), minutes: 920 }, sr, path(() => 0.6)).status, "UNMEASURABLE");
  assert.equal(simulateHold(bear({}, { sl: null }), sr, path(() => 0.6)).status, "UNMEASURABLE");
});

test("no held entry at or after 15:15", () => {
  const r = simulateHold({ ...bear(), minutes: 900 }, series(() => 25030), path((x) => (x < 915 ? 0.6 : 0.8)));
  assert.deepEqual([r.hold.outcome, r.hold.at], ["NOT_RELEASED", "15:14"]);
});

test("flow path: merges several refreshes of a minute without losing a value", () => {
  const p = compactFlowPath([[601, 0.6, 94], [600, 0.7, null], [601, 0.61, null], ["x", 1, 1], null, [600, null, 40]]);
  assert.deepEqual(p, { m: [600, 601], r: [0.7, 0.61], l: [40, 94] });
  assert.deepEqual(compactFlowPath(null), { m: [], r: [], l: [] });
});

test("long % is taken only from a live reading; the shadow never throws", () => {
  assert.equal(longPctOf({ status: "OK", open: { longPct: 0 } }), 0);
  assert.equal(longPctOf({ status: "OK", frozen: true, open: { longPct: 94 } }), null);
  assert.equal(longPctOf({ status: "WAIT" }), null);
  const s = flowShadowOf(null, "EXECUTE", { high: 1.63, low: 0.65 });
  assert.deepEqual(s, { longPct: null, longAt: null, chainDecision: "EXECUTE", pcrHigh: 1.63, pcrLow: 0.65 });
});

test("the shadow is stored with the signal and never sent to the Algo", () => {
  const flowShadow = flowShadowOf({ positioning: { status: "OK", at: "10:30", open: { longPct: 94 } } }, "VETO_EXTREME_PCR", { high: 1.63, low: 0.65 });
  const fused = { grade: "SYNERGY_BEAR", direction: "SHORT", decision: "VETO_EXTREME_PCR", entryPrice: 25000, stopLoss: 25060, target1Price: 24900, target2Price: 24800 };
  assert.equal(buildSignalEvent({ ...fused, flowShadow }, Date.UTC(2026, 11, 17, 5, 0)).data.flow.longPct, 94);
  const args = { id: "a", ts: 1 };
  assert.deepEqual(buildFlowEntry({ ...args, fused: { ...fused, flowShadow } }), buildFlowEntry({ ...args, fused }));
});

function memStore() {
  const kv = new Map(), lists = new Map(), ttl = new Map();
  return {
    kv, lists, ttl,
    get: async (k) => kv.get(k) ?? null, set: async (k, v) => { kv.set(k, v); return "OK"; },
    setNx: async (k, v) => (kv.has(k) ? false : (kv.set(k, v), true)), del: async (k) => kv.delete(k),
    rpush: async (k, v) => { lists.set(k, [...(lists.get(k) || []), v]); return lists.get(k).length; },
    ltrim: async () => {}, lrange: async (k) => lists.get(k) || [], expire: async (k, t) => { ttl.set(k, t); }, incr: async () => {}, mget: async (ks) => ks.map((k) => kv.get(k) ?? null),
  };
}

test("recorded each minute, saved in the day document, then replayed", async () => {
  const store = memStore();
  const date = "2026-12-17";
  const sr = series((x) => (x <= 600 ? 25030 : 25030 - (x - 600)));
  for (const m of sr.m) await recordFlowPoint({ store, date, minutes: m, pcr: m < 620 ? 0.6 : 0.7, longPct: 50, env: {} });
  assert.ok(store.ttl.get(keys.flow(date)) > 0);
  store.lists.set(keys.events(date), [bear()]);
  const timeline = sr.m.map((minutes, i) => ({ minutes, futPrice: sr.f[i], spot: sr.s[i] }));
  const { doc, status } = await finaliseDay({ store, date, env: {}, deps: { getTimeline: async () => timeline, now: () => Date.UTC(2026, 11, 17, 10, 15) } });
  assert.equal(status, "FINALISED");
  const rows = evaluateDayHolds(publicDayView(doc));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].result.hold.at, "10:20");
  const agg = aggregateHolds([doc]).rules;
  assert.deepEqual([agg.PCR_HOLD.measurable, agg.PCR_HOLD.immediatePts, agg.PCR_HOLD.holdPts, agg.PCR_HOLD.released], [1, 200, 180, 1]);
  assert.equal(agg.PCR_HOLD.tooFewToJudge, true);
  assert.equal(agg.FLOW_HOLD.signals, 0);
  assert.deepEqual(evaluateDayHolds({ ...doc, finalisedAt: null, provisional: true }), []); // a live day is not judged
});

test("a failing store loses the point, never the refresh; switched off with the scorecard", async () => {
  const bad = { rpush: async () => { throw new Error("down"); } };
  assert.equal((await recordFlowPoint({ store: bad, date: "2026-12-17", minutes: 600, pcr: 1, longPct: 1, env: {} })).status, "ERROR");
  assert.equal((await recordFlowPoint({ store: bad, date: "2026-12-17", minutes: 600, env: { SCORECARD_ENABLED: "false" } })).status, "DISABLED");
});
