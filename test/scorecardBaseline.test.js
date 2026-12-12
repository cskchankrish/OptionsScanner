/**
 * Scorecard comparators (12-Dec-2026): same-day random-entry baseline, independent calls, late
 * unresolved events, and the EOD next-session guards (holiday, stale feed, read-time correction).
 */
import test from "node:test";
import assert from "node:assert/strict";

const bl = await import("../src/scorecardBaseline.js");
const sc = await import("../src/scorecard.js");

// Compact series from [minute, futPrice] pairs, one tick per minute, linear between points.
function series(points, { vol = true } = {}) {
  const m = [];
  const f = [];
  for (let i = 1; i < points.length; i++) {
    const [a, pa] = points[i - 1];
    const [b, pb] = points[i];
    for (let x = i === 1 ? a : a + 1; x <= b; x++) { m.push(x); f.push(Math.round((pa + ((pb - pa) * (x - a)) / (b - a)) * 100) / 100); }
  }
  return { m, f, o: m.map(() => 200000), v: vol ? m.map((_, i) => 1000 + i * 10) : m.map(() => null), s: f.map((p) => p - 40), p: m.map(() => 0), c: m.map(() => 0) };
}

test("baseline: directional band rule — steady uptrend gives longs ~100%, shorts 0%", () => {
  const s = series([[555, 26000], [938, 26400]]); // ~1 pt/min, band 0.2% = 52 pts reached in ~50 min
  const ev = (direction) => ({ section: "FUSION", type: "QUADRANT_CHANGE", direction, minutes: 640 });
  const out = (direction) => ({ status: "MEASURED", refPrice: 26085, band60: { status: "OK", first: "FAVOURABLE", bandPct: 0.2 }, hit: direction === "BULLISH" });
  const up = bl.baselineForEvent(ev("BULLISH"), out("BULLISH"), s);
  const dn = bl.baselineForEvent(ev("BEARISH"), out("BEARISH"), s);
  assert.ok(up.entries >= 50);
  assert.equal(up.rate, 1);
  assert.equal(dn.rate, 0);
});

test("baseline: signal rule uses the event's own T1 / stop distances", () => {
  const s = series([[555, 26000], [700, 26000], [760, 26200], [938, 26200]]);
  const ev = { section: "SIGNAL", type: "SYNERGY_BULL", direction: "BULLISH", minutes: 690, data: { entry: 25960, t1: 26060, sl: 25910 } };
  const o = { status: "MEASURED", first: "T1", basis: 40, t1Fut: 26100, slFut: 25950, hit: true };
  const r = bl.baselineForEvent(ev, o, s);
  // entries 660–720 at 26000..26050 all reach +100 before −50 on the rally
  assert.ok(r.entries >= 50);
  assert.equal(r.rate, 1);
  // a bearish event with the same distances on that path never hits
  const evS = { ...ev, direction: "BEARISH", data: { entry: 25960, t1: 25860, sl: 26010 } };
  const oS = { status: "MEASURED", first: "STOP", basis: 40, t1Fut: 25900, slFut: 26050, hit: false };
  assert.equal(bl.baselineForEvent(evS, oS, s).rate, 0);
});

test("baseline: not applicable without a measured outcome, direction or enough entries", () => {
  const s = series([[555, 26000], [938, 26000]]);
  const ev = { section: "TURN", type: "EARLY", direction: "BULLISH", minutes: 700 };
  assert.equal(bl.baselineForEvent(ev, { status: "UNMEASURABLE" }, s), null);
  assert.equal(bl.baselineForEvent({ ...ev, direction: null }, { status: "MEASURED", refPrice: 26000, band60: { bandPct: 0.2 } }, s), null);
  assert.equal(bl.baselineForEvent(ev, { status: "MEASURED", refPrice: 26000, band60: { bandPct: 0.2 } }, series([[700, 26000], [705, 26000]])), null);
  assert.equal(bl.baselineForEvent({ ...ev, section: "EOD_SLOT" }, { status: "MEASURED", refPrice: 26000, band60: { bandPct: 0.2 } }, s), null);
});

test("baseline stats: expected rate and edge in percentage points", () => {
  const rows = [
    { outcome: { status: "MEASURED", hit: true }, baseline: { rate: 0.5 } },
    { outcome: { status: "MEASURED", hit: false }, baseline: { rate: 0.3 } },
    { outcome: { status: "MEASURED", hit: true }, baseline: null },
    { outcome: { status: "UNMEASURABLE" }, baseline: { rate: 0.9 } },
  ];
  assert.deepEqual(bl.baselineStats(rows), { matched: 2, hitRate: 0.5, expectedRate: 0.4, edgePp: 10 });
  assert.deepEqual(bl.baselineStats([]), { matched: 0, hitRate: null, expectedRate: null, edgePp: null });
});

test("independent calls: first per date+direction, same-bar duplicates counted", () => {
  const r = (date, minutes, direction, hit) => ({ date, event: { minutes, direction }, outcome: { status: "MEASURED", hit } });
  const rows = [
    r("2026-12-11", 765, "BULLISH", true),
    r("2026-12-11", 750, "BULLISH", false), // earlier → this one is the call
    r("2026-12-11", 750, "BULLISH", true), // same bar duplicate
    r("2026-12-11", 800, "BEARISH", true),
    r("2026-12-10", 600, "BULLISH", true),
    { date: "2026-12-10", event: { minutes: 600, direction: null }, outcome: { status: "MEASURED", hit: true } },
  ];
  const ind = bl.independentCalls(rows, sc.wilson);
  assert.equal(ind.n, 3);
  assert.equal(ind.hits, 2);
  assert.equal(ind.days, 2);
  assert.equal(ind.sameBarDuplicates, 1);
  assert.ok(ind.wilson95.lo > 0 && ind.wilson95.hi <= 1);
});

test("late unresolved events are counted and the alternative rate treats them as misses", () => {
  const rows = [
    { outcome: { status: "MEASURED", hit: true } },
    { outcome: { status: "MEASURED", hit: false } },
    { outcome: { status: "UNMEASURABLE", reason: "60-min window cut by the 15:38 close (neither ±0.2% reached by then)" } },
    { outcome: { status: "UNMEASURABLE", reason: "data gap" } },
  ];
  assert.deepEqual(bl.lateUnresolved(rows), { lateUnresolved: 1, hitRateLateAsMiss: 0.333 });
  assert.deepEqual(bl.lateUnresolved(rows.slice(0, 2)), { lateUnresolved: 0, hitRateLateAsMiss: null });
});

test("EOD: an outcome measured on a holiday is corrected on read (nothing else touched)", () => {
  const doc = { date: "2026-11-23", eodOutcome: { status: "MEASURED", nextDate: "2026-11-24", hit: true, move0920Pts: 1.1 } };
  const c = bl.withCorrectedEodOutcome(doc);
  assert.equal(c.eodOutcome.status, "UNMEASURABLE");
  assert.equal(c.eodOutcome.corrected, true);
  assert.equal(c.eodOutcome.storedHit, true);
  assert.equal(doc.eodOutcome.status, "MEASURED", "input not mutated");
  const ok = { date: "2026-12-10", eodOutcome: { status: "MEASURED", nextDate: "2026-12-11", hit: true } };
  assert.equal(bl.withCorrectedEodOutcome(ok), ok);
  // public view and aggregate both apply it
  assert.equal(sc.publicDayView(doc).eodOutcome.status, "UNMEASURABLE");
  const agg = sc.aggregate([{ ...doc, events: [], eodFinal: { section: "EOD", type: "FINAL", data: { category: "NO_CARRY" } } }]);
  assert.equal(agg.sections.EOD.measurable, 0);
  assert.equal(agg.sections.EOD.excludedUnmeasurable, 1);
});

test("EOD: a stale next-session window (quotes never move, volume flat) is unmeasurable", () => {
  const final = { futPrice: 25348.7, data: { category: "NO_CARRY" } };
  const stale = { ...series([[555, 25349.8], [570, 25349.8]]) };
  stale.v = stale.m.map(() => 52000); // carry-over quote: cumulative volume frozen
  const o = sc.measureEodNext(final, stale, { nextDate: "2026-11-24" });
  assert.equal(o.status, "UNMEASURABLE");
  assert.match(o.reason, /never moved/);
  const live = series([[555, 25500], [560, 25520], [570, 25510]]);
  assert.equal(sc.measureEodNext(final, live, { nextDate: "2026-11-25" }).status, "MEASURED");
  // flat price with no volume data is inconclusive: measured, not stale
  assert.equal(sc.measureEodNext(final, series([[555, 25349.8], [570, 25349.8]], { vol: false }), { nextDate: "2026-11-25" }).status, "MEASURED");
  // flat price but rising volume is a real (quiet) session, not stale
  const quiet = series([[555, 25349.8], [570, 25349.8]]);
  assert.equal(sc.measureEodNext(final, quiet, { nextDate: "2026-11-25" }).status, "MEASURED");
});

test("EOD: completePendingEod keeps the verdict pending on a closed date", async () => {
  const mem = new Map();
  const store = {
    get: async (k) => (mem.has(k) ? mem.get(k) : null),
    set: async (k, v) => { mem.set(k, v); return "OK"; },
    setNx: async (k, v) => { if (mem.has(k)) return false; mem.set(k, v); return true; },
    del: async (k) => { mem.delete(k); return 1; },
  };
  await store.set(sc.keys.eodPending, { date: "2026-11-23", final: { futPrice: 25348.7, data: { category: "NO_CARRY" } } });
  const r = await sc.completePendingEod({ store, today: "2026-11-24", timeline: [], nowMins: 600 });
  assert.equal(r.status, "NOT_A_SESSION");
  assert.ok(await store.get(sc.keys.eodPending), "still pending");
});

test("aggregate: sections carry baseline, independent and late fields; CSV has the columns", () => {
  const s = series([[555, 26000], [938, 26400]]);
  const ev = { id: "F1", section: "FUSION", type: "QUADRANT_CHANGE", direction: "BULLISH", minutes: 640, futPrice: 26085 };
  const doc = { date: "2026-12-10", series: s, events: [ev], outcomes: { F1: sc.measureEvent(ev, s) } };
  const agg = sc.aggregate([doc]);
  const f = agg.sections.FUSION;
  assert.equal(f.baseline.matched, 1);
  assert.equal(f.baseline.expectedRate, 1);
  assert.equal(f.independent.n, 1);
  assert.equal(f.lateUnresolved, 0);
  const csv = sc.aggregateToCsv(agg);
  assert.match(csv.split("\n")[0], /edge_pp/);
  assert.match(csv.split("\n")[0], /late_unresolved/);
});
