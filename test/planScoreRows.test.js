/**
 * The evening plan's scorecard rows (Claude Duet's plan, counted from 22-Dec-2026): the ± range each half
 * states, the comparison with the odds the plan gave, the closed record of the earlier plan, and how the
 * rows read. Both directions throughout. No network.
 */
import test from "node:test";
import assert from "node:assert/strict";

for (const k of ["PLAN_DOC_SHADOW_ENABLED", "PLAN_DOC_BAND_PCT", "PLAN_DOC_SNAPSHOT_START"]) delete process.env[k];

const v2 = await import("../src/planDocV2.js");
const pd = await import("../src/planDocShadow.js");
const sc = await import("../src/scorecard.js");
const rowsOf = await import("../src/planScoreRows.js");

const FIRST_BAND = "Band: 1st half likely within ±0.49% of the open";
const SECOND_BAND = "Band: 2nd half likely within ±0.37% of the 12:30 price";

/**
 * One tick a minute 09:15–15:30: p0 at 09:15, p1 at 12:30, p2 at 15:30, straight lines between. Spot is the
 * same as futures unless its own three prices are given.
 */
function series(p0, p1, p2, lastMinute = 930, spot = [p0, p1, p2]) {
  const m = [];
  for (let x = 555; x <= lastMinute; x++) m.push(x);
  const line = ([a, b, c]) => m.map((x) => Math.round((x <= 750 ? a + ((b - a) * (x - 555)) / 195 : b + ((c - b) * (x - 750)) / 180) * 100) / 100);
  return { m, f: line([p0, p1, p2]), s: line(spot), v: m.map((x) => 1000 + x * 10), o: m.map(() => 1), p: m.map(() => 0), c: m.map(() => 0) };
}

/** The evening document in its present layout; each half is [call text for all three columns]. */
const planText = (title, first, second) => [
  `Next Session Plan — ${title}`,
  "Half Window (IST)", "\tStep 1: MARKET_BIAS", "\tStep 2: ASTRO_BIAS", "\tStep 3: FINAL",
  "\t1st Half (09:15–12:30 IST)", `\t${first} — market reasons. ${FIRST_BAND}.`, `\t${first} — screen. ${FIRST_BAND} (held 70% out of sample). Also checked.`, `\t${first} — both agree. ${FIRST_BAND} (about ±125 pts); close likely within ±210 pts of 25,526.00.`,
  "\t2nd Half (12:30–15:30 IST)", `\t${second} — market reasons. ${SECOND_BAND}.`, `\t${second} — screen. ${SECOND_BAND} (held 64% out of sample). Also checked.`, `\t${second} — both agree. ${SECOND_BAND} (about ±94 pts).`,
  "",
].join("\n");

/** A finished day: document → pre-open snapshot → events → outcomes. */
function day(date, title, first, second, s, lock = "LOCKED") {
  const session = v2.parseCalibratedPlan(planText(title, first, second))[0];
  const snap = pd.buildPlanSnapshot({ isoDate: date, session, fetchedAtMs: Date.parse(`${date}T03:30:00Z`), source: "google_doc_live" });
  snap.astroLock = { FIRST: { status: lock, counted: lock === "LOCKED" }, SECOND: { status: lock, counted: lock === "LOCKED" } };
  const events = sc.buildPlanEvents(snap);
  return { date, events, series: s, outcomes: Object.fromEntries(events.map((e) => [e.id, sc.measureEvent(e, s)])) };
}
const tally = (v) => [v.hits, v.measurable];

test("statedRangeOf: each half's own range, and how often the plan says it holds", () => {
  const plain = `BEARISH (40%) — base rate. ${FIRST_BAND}; close likely within ±210 pts of 25,526.00.`;
  const claimed = `BEARISH (40%) — screen. ${FIRST_BAND} (held 70% out of sample). Also checked, none confirmed.`;
  const second = `RANGE (37%) — agree. ${SECOND_BAND} (held 64% out of sample).`;
  assert.deepEqual(v2.statedRangeOf("FIRST", [plain, null, claimed]), { pct: 0.49, claimedPct: 70 });
  assert.deepEqual(v2.statedRangeOf("SECOND", [second]), { pct: 0.37, claimedPct: 64 });
  assert.deepEqual(v2.statedRangeOf("FIRST", [plain]), { pct: 0.49, claimedPct: null });
  assert.deepEqual(v2.statedRangeOf("FIRST", ["First-half likely within +/-0.5% of the open (held 71.5% out of sample)"]), { pct: 0.5, claimedPct: 71.5 });
  // The other half's sentence, and the day's closing range in points, are not this half's range.
  assert.equal(v2.statedRangeOf("SECOND", [plain, claimed]), null);
  assert.equal(v2.statedRangeOf("FIRST", ["close likely within ±210 pts of 25,526.00"]), null);
  // FINAL comes first; a claim made for another figure, or in another sentence, is not borrowed.
  assert.deepEqual(v2.statedRangeOf("FIRST", [plain.replace("0.49", "0.55"), claimed]), { pct: 0.55, claimedPct: null });
  assert.deepEqual(v2.statedRangeOf("FIRST", [`${FIRST_BAND}. Older test (held 64% out of sample).`]), { pct: 0.49, claimedPct: null });
  for (const none of [["1st half likely within ±0% of the open"], ["no range"], [], null]) assert.equal(v2.statedRangeOf("FIRST", none), null);
  assert.equal(v2.statedRangeOf("FULL", [plain]), null);
});

test("stated range: read from the document, kept on the event, measured both ways, and never the call's hit", () => {
  const build = (first, second, s) => { const d = day("2026-12-28", "Monday, Dec 28, 2026", first, second, s); return d.events.map((e) => ({ e, o: d.outcomes[e.id] })); };
  const [a] = build("BULLISH (40%)", "RANGE (37%)", series(25000, 25075, 25075)); // +0.30%
  assert.deepEqual(a.e.data.statedRange, { pct: 0.49, claimedPct: 70 });
  assert.deepEqual([a.o.hit, a.o.statedRange], [true, { pct: 0.49, claimedPct: 70, held: true, spotMovePct: 0.3, from: "09:15", to: "12:30" }]);
  const [up] = build("BULLISH (40%)", "RANGE (37%)", series(25000, 25150, 25150)); // +0.60%: right call, range broken upwards
  assert.deepEqual([up.o.hit, up.o.statedRange.held], [true, false]);
  const [down] = build("BEARISH (40%)", "RANGE (37%)", series(25000, 24850, 24850)); // −0.60%: the mirror
  assert.deepEqual([down.o.hit, down.o.statedRange.held], [true, false]);
  for (const end of [25122.5, 24877.5]) { // exactly ±0.49% still counts as inside
    const [edge] = build("RANGE (40%)", "RANGE (37%)", series(25000, end, end));
    assert.deepEqual([Math.abs(edge.o.movePct), edge.o.statedRange.held, edge.o.hit], [0.49, true, false]);
  }
  // A NO CALL is not scored, but its range still is.
  const [, quiet] = build("BULLISH (40%)", "NO CALL", series(25000, 25000, 25200)); // second half +0.80%
  assert.deepEqual([quiet.o.status, quiet.o.hit, quiet.o.statedRange], ["NOT_SCORED", null, { pct: 0.37, claimedPct: 64, held: false, spotMovePct: 0.8, from: "12:30", to: "15:30" }]);
  // A half that is not over yet has no answer.
  const [, open] = build("BULLISH (40%)", "RANGE (37%)", series(25000, 25000, 25000, 800));
  assert.deepEqual([open.o.status, open.o.statedRange.held], ["UNMEASURABLE", null]);
  // A plan without a range is measured exactly as before.
  assert.equal("statedRange" in pd.measurePlanCall({ half: "FIRST", call: "BULLISH", startMins: 555, endMins: 750 }, series(25000, 25100, 25100)), false);
});

test("stated range: on Nifty spot from the official open, while the call stays on futures; both directions", () => {
  const first = (call) => ({ half: "FIRST", call, startMins: 555, endMins: 750, statedRange: { pct: 0.49, claimedPct: 70 } });
  const second = { half: "SECOND", call: "RANGE", startMins: 750, endMins: 930, statedRange: { pct: 0.37, claimedPct: 64 } };
  for (const side of [1, -1]) {
    const call = side > 0 ? "BULLISH" : "BEARISH";
    // Futures move 0.46%, spot 0.60%: the call is judged on futures, the range on spot.
    const s = series(25000, 25000 + side * 115, 25000 + side * 115, 930, [24950, 24950 + side * 149.7, 24950 + side * 149.7]);
    const o = pd.measurePlanCall(first(call), s);
    assert.deepEqual([o.movePct, o.hit, o.statedRange], [side * 0.46, true, { pct: 0.49, claimedPct: 70, held: false, spotMovePct: side * 0.6, from: "09:15", to: "12:30" }]);
    // With the official open known, the range starts there (and here it held); the call does not change.
    const known = pd.measurePlanCall(first(call), s, { spotOpen: 24950 + side * 50 });
    assert.deepEqual([known.movePct, known.hit, known.statedRange.held, known.statedRange.from], [side * 0.46, true, true, "OPEN"]);
    // The open belongs to the first half only: the second starts from the 12:30 price.
    assert.deepEqual(pd.measurePlanCall(second, s, { spotOpen: 24950 }).statedRange, { pct: 0.37, claimedPct: 64, held: true, spotMovePct: 0, from: "12:30", to: "15:30" });
  }
  const s = series(25000, 25100, 25100); // +0.40%
  const without = (key, from, to) => ({ ...s, [key]: s[key].map((v, i) => (s.m[i] >= from && s.m[i] <= to ? null : v)) });
  // Not a usable open: missing, or nowhere near the day's prices.
  for (const spotOpen of [undefined, null, 0, "x", 2500, 50000]) assert.equal(pd.measurePlanCall(first("BULLISH"), s, { spotOpen }).statedRange.from, "09:15");
  // Spot missing at the end of the half: no answer for the range, the call is still scored.
  const cut = pd.measurePlanCall(first("BULLISH"), without("s", 740, 760), { spotOpen: 25000 });
  assert.deepEqual([cut.hit, cut.statedRange], [true, { pct: 0.49, claimedPct: 70, held: null }]);
  // Spot missing at the start: only the official open can answer.
  assert.equal(pd.measurePlanCall(first("BULLISH"), without("s", 555, 570)).statedRange.held, null);
  assert.equal(pd.measurePlanCall(first("BULLISH"), without("s", 555, 570), { spotOpen: 25000 }).statedRange.held, true);
  // Futures missing at the start: the call cannot be scored, the range still can.
  const noFut = pd.measurePlanCall(first("BULLISH"), without("f", 555, 570));
  assert.deepEqual([noFut.status, noFut.statedRange.held], ["UNMEASURABLE", true]);
  assert.equal(pd.measurePlanCall(first("BULLISH"), { m: [], f: [] }).statedRange.held, null);
});

test("finalising a day keeps the official open, and the first half's range is measured from it", async () => {
  const s = series(25000, 24900, 24900, 930, [24950, 24850, 24850]); // spot −0.40% from the first tick
  const { events } = day("2026-12-28", "Monday, Dec 28, 2026", "BEARISH (40%)", "RANGE (37%)", s);
  const run = async (spotOpen) => {
    const kv = new Map([[sc.keys.events("2026-12-28"), events]]);
    const store = { get: async (k) => kv.get(k) ?? null, set: async (k, v) => { kv.set(k, v); return true; }, setNx: async (k, v) => (kv.has(k) ? false : (kv.set(k, v), true)), del: async (k) => kv.delete(k), lrange: async (k) => kv.get(k) ?? [] };
    const timeline = s.m.map((minutes, i) => ({ minutes, futPrice: s.f[i], spot: s.s[i], futVolume: s.v[i], futCombinedOI: 1 }));
    const r = await sc.finaliseDay({ store, date: "2026-12-28", spotOpen, env: {}, deps: { getTimeline: async () => timeline, now: () => Date.UTC(2026, 11, 28, 10, 10) } });
    assert.equal(r.status, "FINALISED");
    return { doc: kv.get(sc.keys.day("2026-12-28")), view: sc.publicDayView(r.doc) };
  };
  const id = "PLAN_DOC:FIRST:555:";
  const known = await run(25000); // −0.60% from the official open
  assert.deepEqual([known.doc.spotOpen, known.doc.outcomes[id].statedRange.held, known.doc.outcomes[id].statedRange.from, known.doc.outcomes[id].hit], [25000, false, "OPEN", true]);
  assert.deepEqual(known.view.outcomes[id].statedRange, known.doc.outcomes[id].statedRange, "reading the day again gives the same answer");
  assert.deepEqual(sc.aggregate([known.doc]).sections.PLAN_DOC.byRange.FIRST.hits, 0);
  const unknown = await run(null);
  assert.deepEqual(["spotOpen" in unknown.doc, unknown.doc.outcomes[id].statedRange.held, unknown.doc.outcomes[id].statedRange.from], [false, true, "09:15"]);
});

test("aggregate: hit rates against the odds the plan stated, bullish and bearish alike", () => {
  const days = [
    day("2026-12-28", "Monday, Dec 28, 2026", "BULLISH (40%)", "BEARISH (50%)", series(25000, 25075, 25000)), // +0.30% hit · −0.30% hit
    day("2026-12-29", "Tuesday, Dec 29, 2026", "BEARISH (40%)", "RANGE (37%)", series(25000, 25150, 25150)), // +0.60% miss, range broken · flat hit
    day("2026-12-30", "Wednesday, Dec 30, 2026", "BULLISH (60%)", "NO CALL", series(25000, 24850, 24850), "CHANGED"), // −0.60% miss, range broken · not scored
    day("2026-12-31", "Thursday, Dec 31, 2026", "BEARISH (40%)", "BULLISH (40%)", series(25000, 24900, 24900, 660)), // data ends 11:00: nothing measurable
  ];
  const agg = sc.aggregate(days);
  const s = agg.sections.PLAN_DOC;
  assert.deepEqual([s.events, s.measurable, s.hits, s.excludedUnmeasurable, s.notScored], [8, 5, 3, 2, 1]);
  assert.deepEqual(s.stated, { n: 5, avgPct: 45.4, edgePp: 14.6 }); // 60% right against 45.4% stated
  assert.deepEqual([tally(s.byCall.BULLISH), tally(s.byCall.BEARISH), tally(s.byCall.RANGE)], [[1, 2], [1, 2], [1, 1]]);
  assert.deepEqual([tally(s.byProbability.UNDER_45), tally(s.byProbability["45-54"]), tally(s.byProbability["55_UP"])], [[2, 3], [1, 1], [0, 1]]);
  // Ranges: the plan claimed 70% and 64%. The NO CALL half still counts here, the cut day does not.
  assert.deepEqual([tally(s.byRange.FIRST), s.byRange.FIRST.excludedUnmeasurable, s.byRange.FIRST.stated], [[1, 3], 1, { n: 3, avgPct: 70, edgePp: -36.7 }]);
  assert.deepEqual([tally(s.byRange.SECOND), s.byRange.SECOND.stated], [[3, 3], { n: 3, avgPct: 64, edgePp: 36 }]);
  // Astro: Mon and Tue match the grid; Wed's first half was rewritten and never counts.
  assert.deepEqual([tally(s.byAstroLock.LOCKED), s.byAstroLock.CHANGED.events, s.byAstroLock.CHANGED.measurable], [[3, 4], 1, 0]);
  assert.deepEqual(s.outcomeMix, { UP: 2, DOWN: 2, FLAT: 2, windows: 6 });
  assert.equal(s.tooFewToJudge, true);
  // CSV: the odds the plan stated have their own columns, not the same-day baseline's.
  const [head, ...lines] = sc.aggregateToCsv(agg).split("\n").map((l) => l.split(","));
  const col = (split, name) => lines.find((l) => l[0] === "PLAN_DOC" && l[1] === split)[head.indexOf(name)];
  assert.deepEqual([col("all", "plan_stated_rate"), col("all", "plan_edge_pp"), col("all", "baseline_expected_rate"), col("range:FIRST", "plan_stated_rate")], ["0.454", "14.6", "", "0.7"]);
  assert.match(sc.dayToCsv({ ...days[0] }), /,0\.49,true,0\.3\n[^]*,0\.37,true,-0\.2991$/);
});

test("start date: 21 Dec 2026 is in the closed record, 22 Dec is the first day counted", () => {
  const mk = (date, title) => day(date, title, "BEARISH (55%)", "BULLISH (55%)", series(25000, 24900, 25000)); // both right
  const s = sc.aggregate([mk("2026-12-22", "Tuesday, Dec 22, 2026"), mk("2026-12-21", "Monday, Dec 21, 2026"), mk("2026-12-18", "Friday, Dec 18, 2026")]).sections.PLAN_DOC;
  assert.deepEqual([s.from, s.events, ...tally(s)], ["2026-12-22", 2, 2, 2]);
  assert.deepEqual([s.closed.from, s.closed.to, s.closed.events, ...tally(s.closed)], ["2026-12-18", "2026-12-21", 4, 4, 4]);
  assert.deepEqual(["2026-12-21", "2026-12-22", "2027-01-04", null, "soon"].map(rowsOf.isCurrentPlanDate), [false, true, true, false, false]);
  assert.deepEqual([rowsOf.planDayLabel("2026-12-21"), rowsOf.planDayLabel("2026-12-22")], ["Gemini plan (closed)", "Claude Duet evening plan"]);
});

test("22–24 Dec 2026 as recorded: 2 of 6 calls right, 3 of 6 stated ranges held", () => {
  // Futures, then spot, at 09:15, 12:30 and 15:30. These days were stored before the range was read from the plan.
  const real = [
    ["2026-12-22", [25593.3, 25365, 25501.4], [25569, 25311.9, 25446.3], 40],
    ["2026-12-23", [25410.3, 25454.7, 25499.9], [25360.85, 25417.6, 25459.6], 41],
    ["2026-12-24", [25484.4, 25365.8, 25307.1], [25464.9, 25314.7, 25263.65], 40],
  ];
  const days = real.map(([date, fut, spot, prob]) => {
    const s = series(...fut, 930, spot);
    const ev = (half, call, p, startMins, endMins) => ({ id: `PLAN_DOC:${half}:${startMins}:`, minutes: startMins, section: "PLAN_DOC", type: half, direction: call === "RANGE" ? null : call, data: { half, call, prob: p, startMins, endMins, format: "CALIBRATED_V2", tracks: { MARKET: { call, prob: p }, ASTRO: { call, prob: p } }, astroLock: { status: "CHANGED", counted: false } } });
    const events = [ev("FIRST", "BEARISH", prob, 555, 750), ev("SECOND", "RANGE", 37, 750, 930)];
    return { date, events, series: s, outcomes: Object.fromEntries(events.map((e) => [e.id, sc.measureEvent(e, s)])) };
  });
  const before = JSON.stringify(days);
  const s = sc.aggregate(days).sections.PLAN_DOC;
  assert.deepEqual([...tally(s), s.stated], [2, 6, { n: 6, avgPct: 38.7, edgePp: -5.3 }]);
  assert.deepEqual([tally(s.byHalf.FIRST), tally(s.byHalf.SECOND)], [[2, 3], [0, 3]]);
  assert.deepEqual([tally(s.byRange.FIRST), tally(s.byRange.SECOND)], [[1, 3], [2, 3]]);
  // From the official opens (25,570.90 · 25,409.60 · 25,490.45), as in the plan's own table.
  assert.deepEqual(days.map((d) => sc.publicDayView(d).outcomes["PLAN_DOC:FIRST:555:"].statedRange.spotMovePct), [-1.0129, 0.0315, -0.6895]);
  assert.deepEqual([s.byAstroLock.LOCKED.events, s.byAstroLock.CHANGED.events, s.byAstroLock.CHANGED.measurable], [0, 6, 0]);
  assert.equal(sc.publicDayView(days[0]).outcomes["PLAN_DOC:FIRST:555:"].statedRange.held, false, "the day view shows it too");
  assert.equal(JSON.stringify(days), before, "nothing stored is modified");
  // Only those three dates are filled in: a later event without a range has none.
  assert.equal(sc.aggregate([{ ...days[0], date: "2026-12-28" }]).sections.PLAN_DOC.byRange.FIRST.events, 0);
});

test("rows: a fixed order, both directions always shown, empty and uncounted groups handled in words", () => {
  const s = sc.aggregate([
    day("2026-12-18", "Friday, Dec 18, 2026", "BULLISH (60%)", "BULLISH (60%)", series(25000, 25100, 25200)),
    day("2026-12-28", "Monday, Dec 28, 2026", "BEARISH (40%)", "RANGE (37%)", series(25000, 24900, 24900)),
    day("2026-12-29", "Tuesday, Dec 29, 2026", "BEARISH (40%)", "RANGE (37%)", series(25000, 24900, 24900), "CHANGED"),
  ]).sections.PLAN_DOC;
  const rows = rowsOf.planScoreRows(s);
  assert.deepEqual(rows.map((r) => r.key), [
    "half:FIRST", "half:SECOND", "call:BULLISH", "call:BEARISH", "call:RANGE", "probability:UNDER_45",
    "range:FIRST", "range:SECOND", "track:MARKET", "astroLock:LOCKED", "astroLock:CHANGED", "closed",
  ]);
  assert.equal(rows.find((r) => r.key === "call:BULLISH").stats.events, 0, "shown although this plan made no bullish call");
  assert.deepEqual(rows.filter((r) => r.uncounted).map((r) => [r.key, r.stats.events]), [["astroLock:CHANGED", 2]]);
  assert.equal(rows.at(-1).label, "Gemini plan, 18 Dec to 18 Dec (not counted above)");
  assert.equal(new Set(rows.map((r) => r.group)).size, 5);
  assert.deepEqual(rowsOf.planScoreRows(null), []);
  // Nothing before the start date in the window: no closed row.
  assert.equal(rowsOf.planScoreRows(sc.aggregate([]).sections.PLAN_DOC).some((r) => r.key === "closed"), false);
  // Labels name the writer once, in one place.
  assert.match(rowsOf.PLAN_SECTION_LABEL, /^Claude Duet evening plan/);
  assert.match(sc.HIT_RULES.PLAN_DOC, /^Claude Duet writes this plan every evening\. Counted from 22 Dec 2026\./);
});

test("day table: what each half's line says", () => {
  const notes = (d) => d.events.map((e) => rowsOf.planEventNotes(e, d.outcomes[e.id]));
  const s = series(25000, 24850, 24850); // −0.60%, then flat
  assert.deepEqual(notes(day("2026-12-28", "Monday, Dec 28, 2026", "BEARISH (40%)", "BULLISH (40%)", s)), [
    ["market side BEARISH ✓", "weekly astro BEARISH ✓ 🔒", "futures 09:15–12:30 -0.6% (DOWN)", "stated range ±0.49%: broken (spot -0.6% from 09:15)"],
    ["market side BULLISH ✗", "weekly astro BULLISH ✗ 🔒", "futures 12:30–15:30 0% (FLAT)", "stated range ±0.37%: held (spot 0% from 12:30)"],
  ]);
  const up = day("2026-12-28", "Monday, Dec 28, 2026", "BULLISH (40%)", "RANGE (37%)", series(25000, 25150, 25150));
  assert.equal(rowsOf.planEventNotes(up.events[0], sc.measureEvent(up.events[0], up.series, { spotOpen: 25050 })).at(-1), "stated range ±0.49%: held (spot +0.3992% from the open)");
  const [first] = notes(day("2026-12-28", "Monday, Dec 28, 2026", "BEARISH (40%)", "RANGE (37%)", s, "CHANGED"));
  assert.equal(first[1], "weekly astro BEARISH (grid rewritten, not counted)");
  const [, open] = notes(day("2026-12-28", "Monday, Dec 28, 2026", "BEARISH (40%)", "RANGE (37%)", series(25000, 24850, 24850, 800)));
  assert.deepEqual(open, ["market side RANGE", "weekly astro RANGE 🔒", "stated range ±0.37%: not measured"]);
  assert.deepEqual(rowsOf.planEventNotes({ data: { call: "BULLISH" } }, null), []);
  assert.deepEqual(["FIRST", "SECOND", "FULL"].map(rowsOf.planHalfLabel), ["First half", "Second half", "Whole day"]);
});
