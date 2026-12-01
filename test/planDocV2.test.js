/**
 * Plan document, calibrated format (MARKET / ASTRO / FINAL per half, first issue 29-Nov-2026):
 * parsing of the real export, the argon endpoint's acceptance, snapshot, per-track measurement and
 * the PLAN_DOC aggregate. All I/O injected — no network.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

for (const k of [
  "UPSTASH_REDIS_REST_URL", "KV_REST_API_URL", "REDIS_REST_URL", "UPSTASH_REDIS_URL",
  "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_TOKEN", "REDIS_REST_TOKEN", "UPSTASH_REDIS_TOKEN",
  "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "PLAN_DOC_SHADOW_ENABLED", "PLAN_DOC_BAND_PCT", "PLAN_DOC_SNAPSHOT_START",
]) delete process.env[k];

const v2 = await import("../src/planDocV2.js");
const pd = await import("../src/planDocShadow.js");
const sc = await import("../src/scorecard.js");
const argon = await import("../api/argon.js");

const DOC = fs.readFileSync(new URL("./fixtures/plan-doc-calibrated-2026-11-30.txt", import.meta.url), "utf8");
const ist = (date, hm) => {
  const [h, m] = hm.split(":").map(Number);
  return Date.parse(`${date}T00:00:00Z`) + (h * 60 + m - 330) * 60000;
};

/** One tick a minute 09:15–15:30; fut(min) and spot(min) give the prices. Volume rises (no carry-over reset). */
function series(fut, spot = fut) {
  const m = [];
  for (let x = 555; x <= 930; x++) m.push(x);
  return { m, f: m.map(fut), s: m.map(spot), v: m.map((x) => 1000 + x * 10), o: m.map(() => 1), p: m.map(() => 0), c: m.map(() => 0) };
}
// 1st half falls 25,600 → 25,500 (−0.39%); 2nd half rises 25,500 → 25,600 (+0.39%).
const VEE = series((x) => (x <= 750 ? 25600 - ((x - 555) * 100) / 195 : 25500 + ((x - 750) * 100) / 180));

// ─────────────────────────────────────────────────────────────────────────────
//  Parsing the real 30-Nov document
// ─────────────────────────────────────────────────────────────────────────────
test("parseCalibratedPlan: the real 30-Nov document gives one Monday session with three calls per half", () => {
  const sessions = v2.parseCalibratedPlan(DOC);
  assert.equal(sessions.length, 1);
  const s = sessions[0];
  assert.equal(s.format, "CALIBRATED_V2");
  assert.deepEqual([s.day, s.date, s.year, s.label, s.session], ["Monday", "30 Nov", 2026, "Monday · 30 Nov", "Monday, Nov 30, 2026"]);
  const brief = (t) => [t.call, t.prob];
  const [h1, h2] = s.halves;
  assert.equal(h1.half, "FIRST");
  assert.deepEqual(h1.window, { startMins: 555, endMins: 750 });
  assert.deepEqual([brief(h1.market), brief(h1.astro), brief(h1.final)], [["BEARISH", 65], ["BEARISH", 60], ["BEARISH", 65]]);
  assert.equal(h2.half, "SECOND");
  assert.deepEqual(h2.window, { startMins: 750, endMins: 930 });
  assert.deepEqual([brief(h2.market), brief(h2.astro), brief(h2.final)], [["NO_CALL", 55], ["BULLISH", 55], ["NO_CALL", 55]]);
  assert.match(h2.astro.text, /Indra Yoga/);
  assert.equal(h1.note, null);
  assert.equal(s.stance, "1ST-HALF BEARISH 65% · 2ND-HALF NO CALL 55%");
  assert.equal(s.sectors, "LEAD: Pharma & Healthcare, FMCG, Utilities · AVOID: Metals, High-Beta NBFCs, IT");
  assert.match(s.action, /^NO \(0% Stock CE T\+1\/T\+2 hold\)/);
  assert.doesNotMatch(s.action, /Sectors to/);
  assert.match(s.forecast, /^1st Half \(09:15–12:30 IST\): FINAL BEARISH 65% \| MARKET BEARISH 65% \| ASTRO BEARISH 60%/);
  assert.match(s.forecast, /Key levels: Nearest Support Levels: 1\. 25,565\.90/);
  // The step-6 log rows ("Mon Nov 30 — 1st Half (09:15–12:30)") are not read as plan rows.
  assert.doesNotMatch(JSON.stringify(s.halves), /Pending/);
});

test("parseArgonDoc: the calibrated plan wins over the archived weekly tables; the endpoint accepts one session", () => {
  const sessions = argon.parseArgonDoc(DOC);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].format, "CALIBRATED_V2");
  assert.equal(argon.isUsableSessions(sessions), true);
  assert.equal(v2.isCalibratedSessions(sessions), true);
  // The old weekly format still needs four weekdays.
  assert.equal(argon.isUsableSessions([{ day: "Monday" }, { day: "Tuesday" }]), false);
  assert.equal(argon.isUsableSessions([{}, {}, {}, {}]), true);
  assert.equal(argon.isUsableSessions(null), false);
  assert.equal(argon.isUsableSessions([]), false);
  // A document without the heading falls through to the old parser unchanged.
  assert.deepEqual(v2.parseCalibratedPlan(DOC.replace(/Next Session Plan/g, "Plan")), []);
});

test("findSessionForDate: the calibrated session matches only its own date", () => {
  const sessions = argon.parseArgonDoc(DOC);
  assert.equal(pd.findSessionForDate(sessions, "2026-11-30"), sessions[0]);
  assert.equal(pd.findSessionForDate(sessions, "2026-12-01"), null);
  assert.equal(pd.findSessionForDate(sessions, "2026-11-27"), null);
});

test("parseCallCell: call words, probabilities and RANGE bands; anything else is UNPARSED", () => {
  const c = (s) => { const r = v2.parseCallCell(s); return [r.call, r.prob, r.band]; };
  assert.deepEqual(c("BEARISH (65%) — Reasons: (1) x"), ["BEARISH", 65, null]);
  assert.deepEqual(c("bullish (55%) — Factors: y"), ["BULLISH", 55, null]);
  assert.deepEqual(c("NO CALL (55%) — mixed"), ["NO_CALL", 55, null]);
  assert.deepEqual(c("NO_CALL"), ["NO_CALL", null, null]);
  assert.deepEqual(c("NO-CALL (50%)"), ["NO_CALL", 50, null]);
  assert.deepEqual(c("NO\\_CALL (50%)"), ["NO_CALL", 50, null]);
  assert.deepEqual(c("RANGE 25,800–25,950 (60%) — straddle 0.4%"), ["RANGE", 60, { low: 25800, high: 25950 }]);
  assert.deepEqual(c("RANGE 25,800 – 25,950 (60%) — spaced en dash"), ["RANGE", 60, { low: 25800, high: 25950 }]);
  assert.deepEqual(c("RANGE 25,800 - 25,950 (60%)"), ["RANGE", 60, { low: 25800, high: 25950 }]);
  assert.deepEqual(c("RANGE (60%) — no band stated"), ["RANGE", 60, null]);
  assert.deepEqual(c("RANGE 25,950–25,800 (60%)"), ["RANGE", 60, null]); // reversed band: not a band
  // The probability belongs to the call word, not to a number in the reasons.
  assert.deepEqual(c("BEARISH — Reasons: PCR fell (12%) on the day"), ["BEARISH", null, null]);
  assert.deepEqual(c("BULLISH (120%)"), ["BULLISH", null, null]);
  for (const bad of ["LEAN BEARISH (60%)", "Bearish bias", "", "   ", "MODERATELY BULLISH"]) {
    assert.equal(v2.parseCallCell(bad).call, bad.startsWith("Bearish bias") ? "BEARISH" : "UNPARSED", bad);
  }
});

test("dashboard helpers: key levels parsed into support / resistance lists; explanation without the call prefix", () => {
  const s = v2.parseCalibratedPlan(DOC)[0];
  assert.deepEqual(s.levels.supports.map((x) => x.value), ["25,565.90", "25,428.79", "25,303.17"]);
  assert.deepEqual(s.levels.resistances.map((x) => x.value), ["25,647.88", "25,700.00", "25,785.61"]);
  assert.match(s.levels.supports[0].label, /^Prior Day Low/);
  assert.deepEqual(v2.parseLevels([]), { supports: [], resistances: [] });
  assert.deepEqual(v2.parseLevels(["Nearest Support Levels:", "1. 26,142.42 – 26,150.55 — Cam R5 & prior close", "Nearest Resistance Levels (Above 26,051.75):", "2) 26,200 — Call wall", "not a level"]), {
    supports: [{ value: "26,142.42 – 26,150.55", label: "Cam R5 & prior close" }],
    resistances: [{ value: "26,200", label: "Call wall" }],
  });
  const e = v2.explanationOf;
  assert.equal(e("BULLISH (60%) — Reasons: (1) x"), "Reasons: (1) x");
  assert.equal(e("NO CALL — Market and Astro disagree"), "Market and Astro disagree");
  assert.equal(e("RANGE 25,800 — 25,950 (60%) — Reasons: band"), "Reasons: band");
  assert.equal(e("RANGE 25,800–25,950 (60%) — straddle"), "straddle");
  assert.equal(e("BEARISH 65% — x"), "x");
  assert.equal(e("free text — no call word"), "free text — no call word");
  assert.equal(e(null), "");
});

// ─────────────────────────────────────────────────────────────────────────────
//  Format slips
// ─────────────────────────────────────────────────────────────────────────────
const HEAD = "Next Session Plan — Tuesday, Dec 1, 2026\nSteps 1–3: Half-by-Half Calibrated Forecast — Tuesday, Dec 1, 2026\n";
const row = (label, ...cells) => [`\t${label}`, ...cells.map((x) => `\t${x}`)].join("\n");

test("format slips: a missing half, a short row, reordered columns, an unreadable window, a duplicate row", () => {
  // Second-half row missing → SECOND is UNPARSED with a note (never silently dropped).
  let s = v2.parseCalibratedPlan(`${HEAD}Half Window (IST)\n\tStep 1: MARKET_BIAS\n\tStep 2: ASTRO_BIAS\n\tStep 3: FINAL\n${row("1st Half (09:15–12:30 IST)", "BULLISH (60%)", "BEARISH (55%)", "BULLISH (60%)")}\n`)[0];
  assert.deepEqual([s.day, s.date], ["Tuesday", "1 Dec"]);
  assert.deepEqual(s.halves.map((h) => h.final.call), ["BULLISH", "UNPARSED"]);
  assert.equal(s.halves[1].note, "half row not found in the document");
  let calls = pd.parsePlanCalls(s).calls;
  assert.deepEqual(calls.map((x) => [x.half, x.call, x.startMins, x.endMins]), [["FIRST", "BULLISH", 555, 750], ["SECOND", "UNPARSED", 750, 930]]);

  // Short first row: the next row's label is never read as a call.
  s = v2.parseCalibratedPlan(`${HEAD}${row("1st Half (09:15–12:30 IST)", "BULLISH (60%)", "BEARISH (55%)")}\n${row("2nd Half (12:30–15:30 IST)", "RANGE 25,800–25,950 (60%)", "RANGE (55%)", "RANGE 25,800–25,950 (60%)")}\n`)[0];
  assert.deepEqual(s.halves[0].final, { call: "UNPARSED", prob: null, band: null, text: "", reason: "cell missing" });
  assert.deepEqual([s.halves[1].market.call, s.halves[1].final.band], ["RANGE", { low: 25800, high: 25950 }]);

  // Columns in another order are mapped by their headers.
  s = v2.parseCalibratedPlan(`${HEAD}Half Window (IST)\n\tStep 3: FINAL CALL\n\tStep 1: MARKET\\_BIAS\n\tStep 2: ASTRO\\_BIAS\n${row("1st Half (09:15–12:30 IST)", "BEARISH (70%)", "BEARISH (65%)", "BULLISH (55%)")}\n`)[0];
  assert.deepEqual([s.halves[0].final.call, s.halves[0].final.prob, s.halves[0].market.prob, s.halves[0].astro.call], ["BEARISH", 70, 65, "BULLISH"]);

  // A window that cannot be read (end before start) keeps the default window and says so.
  s = v2.parseCalibratedPlan(`${HEAD}${row("1st Half (12:30–09:15 IST)", "BULLISH (60%)", "BULLISH (60%)", "BULLISH (60%)")}\n`)[0];
  assert.equal(s.halves[0].window, null);
  assert.match(s.halves[0].note, /default window/);
  calls = pd.parsePlanCalls(s).calls;
  assert.deepEqual([calls[0].startMins, calls[0].endMins], [555, 720]);

  // Two first-half rows: the first is used, flagged.
  s = v2.parseCalibratedPlan(`${HEAD}${row("1st Half (09:15–12:30 IST)", "BULLISH (60%)", "BULLISH (60%)", "BULLISH (60%)")}\n${row("1st Half (09:15–12:30 IST)", "BEARISH (60%)", "BEARISH (60%)", "BEARISH (60%)")}\n`)[0];
  assert.equal(s.halves[0].final.call, "BULLISH");
  assert.match(s.halves[0].note, /two rows/);
});

test("rows after the active plan (weekly appendix, Tab 2, archive) are never read; a plan with no readable FINAL is no plan", () => {
  const doc = `${HEAD}Steps 1–3\nWeekly Overview Appendix — Week 49\n${row("1st Half (09:15–12:30 IST)", "BULLISH (60%)", "BULLISH (60%)", "BULLISH (60%)")}\n`;
  assert.deepEqual(v2.parseCalibratedPlan(doc), []);
  // Heading present but table not pasted yet / tabs lost in the export: nothing, so the endpoint keeps
  // its last good cache and the pre-open snapshot retries instead of freezing an UNPARSED day.
  assert.deepEqual(v2.parseCalibratedPlan(`${HEAD}${"filler ".repeat(100)}`), []);
  assert.deepEqual(argon.parseArgonDoc(DOC.replace(/\t/g, "    ")).filter((s) => s.format), []);
  assert.equal(argon.isUsableSessions(argon.parseArgonDoc(DOC.replace(/\t/g, "    "))), false);
  // A client POST of an all-UNPARSED calibrated session is not accepted either.
  const bad = { ...SESSION(), halves: SESSION().halves.map((h) => ({ ...h, final: { ...h.final, call: "UNPARSED" } })) };
  assert.equal(v2.isCalibratedSessions([bad]), false);
  assert.equal(argon.isUsableSessions([bad]), false);
});

// ── Review findings 29-Nov (each reproduced, then fixed) ──
test("review: a result cell that mentions MARKET_BIAS never changes the column order of the next row", () => {
  const doc = DOC.replace("BEARISH (65%) — Market and Astro agree.", "BEARISH (65%) — Following MARKET_BIAS; ASTRO_BIAS agrees. FINAL view.");
  const [h1, h2] = v2.parseCalibratedPlan(doc)[0].halves;
  assert.deepEqual([h1.market.call, h1.astro.call, h1.final.call], ["BEARISH", "BEARISH", "BEARISH"]);
  assert.deepEqual([h2.market.call, h2.astro.call, h2.final.call], ["NO_CALL", "BULLISH", "NO_CALL"]);
});

test("review: a sentence that mentions Tab 2: or the Weekly Overview Appendix before the table does not cut the plan", () => {
  const doc = DOC.replace("under Vaidhriti Yoga.", "under Vaidhriti Yoga (see Weekly Overview Appendix below; details in Tab 2: Q4 map).");
  assert.notEqual(doc, DOC);
  const s = v2.parseCalibratedPlan(doc)[0];
  assert.deepEqual(s.halves.map((h) => h.final.call), ["BEARISH", "NO_CALL"]);
});

test("review: a blank cell stays in its column (UNPARSED) and never shifts FINAL into ASTRO", () => {
  const astro = DOC.split("\n").find((l) => l.startsWith("\tBEARISH (60%) — Factors"));
  const doc = DOC.replace(astro, "\t");
  const h1 = v2.parseCalibratedPlan(doc)[0].halves[0];
  assert.deepEqual([h1.market.call, h1.astro.call, h1.astro.reason, h1.final.call, h1.final.prob], ["BEARISH", "UNPARSED", "empty cell", "BEARISH", 65]);
  // The second half is untouched.
  assert.equal(v2.parseCalibratedPlan(doc)[0].halves[1].astro.call, "BULLISH");
});

test("review: bold markers around calls, labels and sectors are ignored", () => {
  const doc = DOC.replace(/\t(BEARISH|BULLISH|NO CALL) \((\d+)%\)/g, "\t**$1 ($2%)**").replace(/\t(1st|2nd) Half/g, "\t**$1 Half").replace("Sectors to Lead:", "**Sectors to Lead:**");
  const s = v2.parseCalibratedPlan(doc)[0];
  assert.deepEqual(s.halves.map((h) => [h.market.call, h.astro.call, h.final.call]), [["BEARISH", "BEARISH", "BEARISH"], ["NO_CALL", "BULLISH", "NO_CALL"]]);
  assert.match(s.sectors, /^LEAD: Pharma/);
  assert.deepEqual([v2.parseCallCell("**NO CALL** (55%)").call, v2.parseCallCell("__BEARISH__ (60%)").prob], ["NO_CALL", 60]);
});

test("review: em-dash bands, unbracketed probabilities, and a missing probability is flagged", () => {
  const c = (s) => { const r = v2.parseCallCell(s); return [r.call, r.prob, r.band]; };
  assert.deepEqual(c("RANGE 25,800 — 25,950 (60%) — Reasons: x"), ["RANGE", 60, { low: 25800, high: 25950 }]);
  assert.deepEqual(c("BEARISH 65% — x"), ["BEARISH", 65, null]);
  assert.deepEqual(c("BEARISH ~65% — x"), ["BEARISH", 65, null]);
  assert.deepEqual(c("BEARISH (60–65%) — a span is not one number"), ["BEARISH", null, null]);
  assert.match(v2.parseCallCell("BEARISH — x").reason, /no probability stated/);
  assert.doesNotMatch(v2.parseCallCell("NO CALL — x").reason, /no probability/);
});

test("re-review: probability only right after the call word; header variants; ordinal dates; Jan plan in Dec", () => {
  const c = (s) => { const r = v2.parseCallCell(s); return [r.call, r.prob]; };
  assert.deepEqual(c("NO CALL — (55%)"), ["NO_CALL", 55]);
  assert.deepEqual(c("BEARISH – Nifty fell 1.07% on Friday"), ["BEARISH", null]);
  assert.deepEqual(c("BEARISH — 3 factors; fell 1.07% Friday"), ["BEARISH", null]);
  assert.deepEqual(c("BEARISH — 70% of FIIs short"), ["BEARISH", null]);
  assert.deepEqual(c("BEARISH (65%) — 70% of FIIs"), ["BEARISH", 65]);
  assert.deepEqual(c("RANGE 25,800 — 25,950 (60%) — 70% chance"), ["RANGE", 60]);
  assert.deepEqual(c("RANGE (25,800–25,950) 60%"), ["RANGE", 60]);
  // Header variants map columns; unrecognised headers say the default order was assumed.
  const rows = `${row("1st Half (09:15–12:30 IST)", "BULLISH (60%)", "BEARISH (55%)", "RANGE (50%)")}\n${row("2nd Half (12:30–15:30 IST)", "BULLISH (60%)", "BEARISH (55%)", "RANGE (50%)")}\n`;
  for (const hdr of [["Step 3 — FINAL", "Step 1 — MARKET_BIAS", "Step 2 — ASTRO_BIAS"], ["3. FINAL", "1. MARKET_BIAS", "2. ASTRO_BIAS"], ["Step 3 FINAL", "Step 1 MARKET_BIAS", "Step 2 ASTRO_BIAS"], ["Step 3:\n\nFINAL", "Step 1:\n\nMARKET_BIAS", "Step 2:\n\nASTRO_BIAS"]]) {
    const h = v2.parseCalibratedPlan(`${HEAD}Half Window (IST)\n${hdr.map((x) => `\t${x}`).join("\n")}\n${rows}`)[0].halves[0];
    assert.deepEqual([h.final.call, h.market.call, h.astro.call, h.note], ["BULLISH", "BEARISH", "RANGE", null], JSON.stringify(hdr));
  }
  const noHdr = v2.parseCalibratedPlan(`${HEAD}${rows}`)[0].halves[0];
  assert.match(noHdr.note, /column headers not recognised/);
  // Ordinal days keep the year; a year-less January plan read on 31 Dec is NEXT, not STALE.
  assert.deepEqual(v2.parsePlanHeading("Next Session Plan — Monday, Nov 30th, 2026"), { day: "Monday", date: "30 Nov", year: 2026, title: "Monday, Nov 30, 2026" });
  const jan = { format: "CALIBRATED_V2", date: "1 Jan", year: null };
  assert.equal(v2.calibratedPlanTiming(jan, ist("2026-12-31", "20:00")), "NEXT");
});

test("review: calibratedPlanTiming labels the plan TODAY / NEXT / STALE from its own date", () => {
  const s = SESSION(); // Monday 30 Nov 2026
  assert.equal(v2.calibratedPlanTiming(s, ist("2026-11-30", "08:50")), "TODAY");
  assert.equal(v2.calibratedPlanTiming(s, ist("2026-11-27", "20:00")), "NEXT"); // Friday evening
  assert.equal(v2.calibratedPlanTiming(s, ist("2026-11-29", "10:00")), "NEXT"); // Sunday
  assert.equal(v2.calibratedPlanTiming(s, ist("2026-12-01", "08:45")), "STALE"); // not rewritten yet
  assert.equal(v2.calibratedPlanTiming({ ...s, year: null, date: "31 Dec" }, ist("2027-01-01", "09:00")), "STALE");
  assert.equal(v2.calibratedPlanTiming({ day: "Monday", date: "30 Nov" }, ist("2026-11-30", "09:00")), null); // old format
});

// ─────────────────────────────────────────────────────────────────────────────
//  Snapshot, measurement, events, aggregate
// ─────────────────────────────────────────────────────────────────────────────
const SESSION = () => argon.parseArgonDoc(DOC)[0];

test("parsePlanCalls / buildPlanSnapshot: FINAL is the call, MARKET and ASTRO ride along; raw re-parses to the same calls", () => {
  const p = pd.parsePlanCalls(SESSION());
  assert.equal(p.format, "CALIBRATED_V2");
  assert.equal(p.conviction, null);
  assert.deepEqual(p.calls.map((c) => [c.half, c.call, c.prob, c.startMins, c.endMins, c.tracks.MARKET.call, c.tracks.ASTRO.call]), [
    ["FIRST", "BEARISH", 65, 555, 750, "BEARISH", "BEARISH"],
    ["SECOND", "NO_CALL", 55, 750, 930, "NO_CALL", "BULLISH"],
  ]);
  const snap = pd.buildPlanSnapshot({ isoDate: "2026-11-30", session: SESSION(), fetchedAtMs: ist("2026-11-30", "08:50"), source: "google_doc_live" });
  assert.equal(snap.raw.format, "CALIBRATED_V2");
  assert.equal(snap.raw.halves.length, 2);
  assert.deepEqual(pd.parsePlanCalls(snap.raw), snap.parsed);
  assert.deepEqual(JSON.parse(JSON.stringify(snap)).parsed, snap.parsed); // survives the Redis JSON round trip
});

test("measurePlanCall: each track scored on the same window; NO CALL not scored; ASTRO scored even when FINAL is NO CALL", () => {
  const [first, second] = pd.parsePlanCalls(SESSION()).calls;
  const a = pd.measurePlanCall(first, VEE);
  assert.equal(a.status, "MEASURED");
  assert.equal(a.outcome, "DOWN");
  assert.equal(a.hit, true);
  assert.deepEqual(a.tracks, {
    MARKET: { call: "BEARISH", prob: 65, status: "MEASURED", hit: true },
    ASTRO: { call: "BEARISH", prob: 60, status: "MEASURED", hit: true },
  });
  const b = pd.measurePlanCall(second, VEE);
  assert.equal(b.status, "NOT_SCORED");
  assert.equal(b.outcome, "UP");
  assert.deepEqual(b.tracks, {
    MARKET: { call: "NO_CALL", prob: 55, status: "NOT_SCORED", hit: null },
    ASTRO: { call: "BULLISH", prob: 55, status: "MEASURED", hit: true },
  });
  // A window with no data: every scored track is UNMEASURABLE with the same reason.
  const empty = pd.measurePlanCall(second, { m: [], f: [] });
  assert.equal(empty.status, "NOT_SCORED");
  assert.equal(empty.tracks.ASTRO.status, "UNMEASURABLE");
  assert.match(empty.tracks.ASTRO.reason, /no futures tick/);
  assert.equal(empty.tracks.MARKET.status, "NOT_SCORED");
  // Old-format calls are measured exactly as before (no tracks key).
  const old = pd.measurePlanCall({ half: "FIRST", call: "BEARISH", startMins: 555, endMins: 750 }, VEE);
  assert.equal(old.tracks, undefined);
  assert.equal(old.hit, true);
});

test("RANGE: the hit stays the ±0.15% FLAT rule; a stated band only adds an informational bandCheck on spot", () => {
  const flat = series(() => 25850, (x) => 25850 + (x % 3));
  const call = { half: "SECOND", call: "RANGE", startMins: 750, endMins: 930, band: { low: 25800, high: 25950 }, tracks: { MARKET: { call: "RANGE", band: { low: 25900, high: 26000 } }, ASTRO: { call: "BEARISH" } } };
  const r = pd.measurePlanCall(call, flat);
  assert.equal(r.hit, true);
  assert.deepEqual(r.bandCheck, { low: 25800, high: 25950, endSpot: 25850 + (930 % 3), inside: true });
  assert.equal(r.tracks.MARKET.hit, true);
  assert.equal(r.tracks.MARKET.bandCheck.inside, false);
  assert.equal(r.tracks.ASTRO.hit, false);
  assert.equal(r.tracks.ASTRO.bandCheck, undefined);
});

test("buildPlanEvents + aggregate: byTrack, byProbability and byAgreement over new-format days only", () => {
  const snap = pd.buildPlanSnapshot({ isoDate: "2026-11-30", session: SESSION(), fetchedAtMs: ist("2026-11-30", "08:50"), source: "google_doc_live" });
  const events = sc.buildPlanEvents(snap);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((e) => [e.id, e.direction, e.data.format, e.data.prob, e.data.tracks.ASTRO.call]), [
    ["PLAN_DOC:FIRST:555:", "BEARISH", "CALIBRATED_V2", 65, "BEARISH"],
    ["PLAN_DOC:SECOND:750:", null, "CALIBRATED_V2", 55, "BULLISH"],
  ]);
  const outcomes = Object.fromEntries(events.map((e) => [e.id, sc.measureEvent(e, VEE)]));
  const day = { date: "2026-11-30", events, outcomes, series: VEE };
  // An old-format day alongside: counted in the section totals, never in byTrack.
  const oldEv = { id: "PLAN_DOC:FIRST:555:", t: 0, time: "09:15", minutes: 555, section: "PLAN_DOC", type: "FIRST", direction: "BULLISH", data: { half: "FIRST", call: "BULLISH", conviction: "HIGH", startMins: 555, endMins: 720 }, dq: { ok: true } };
  const oldDay = { date: "2026-11-27", events: [oldEv], outcomes: { [oldEv.id]: sc.measureEvent(oldEv, VEE) }, series: VEE };
  const s = sc.aggregate([day, oldDay]).sections.PLAN_DOC;
  assert.deepEqual([s.measurable, s.hits], [2, 1]); // 30-Nov FIRST hit; 27-Nov BULLISH into a falling morning missed
  assert.deepEqual(Object.fromEntries(Object.entries(s.byTrack).map(([k, v]) => [k, [v.hits, v.measurable]])), { FINAL: [1, 1], MARKET: [1, 1], ASTRO: [2, 2] });
  assert.deepEqual([s.byProbability["60-69"].measurable, s.byProbability["50-59"].measurable, s.byProbability.OTHER.measurable], [1, 0, 0]);
  assert.deepEqual([s.byAgreement.AGREE.measurable, s.byAgreement.DISAGREE.measurable], [1, 0]);
  assert.equal(s.notScored, 1);
  // Old-format-only windows have no byTrack at all (the dashboard shows nothing new for them).
  assert.equal(sc.aggregate([oldDay]).sections.PLAN_DOC.byTrack, undefined);
  // The re-measure on read keeps the tracks.
  const re = sc.withRemeasuredPlanDoc(day);
  assert.equal(re.outcomes["PLAN_DOC:SECOND:750:"].tracks.ASTRO.hit, true);
  // CSV carries the new rows.
  const csv = sc.aggregateToCsv(sc.aggregate([day]));
  assert.match(csv, /PLAN_DOC,track:ASTRO/);
  assert.match(csv, /PLAN_DOC,probability:60-69/);
  assert.match(csv, /PLAN_DOC,agreement:AGREE/);
});

test("planProbBand / planTracksAgreement", () => {
  assert.deepEqual([50, 59.9, 60, 69, 70, 80, 81, 45, null, undefined, "x"].map(sc.planProbBand), ["50-59", "50-59", "60-69", "60-69", "70-80", "70-80", "OTHER", "OTHER", "NOT_STATED", "NOT_STATED", "NOT_STATED"]);
  assert.equal(sc.planTracksAgreement({ MARKET: { call: "BEARISH" }, ASTRO: { call: "BEARISH" } }), "AGREE");
  assert.equal(sc.planTracksAgreement({ MARKET: { call: "BEARISH" }, ASTRO: { call: "RANGE" } }), "DISAGREE");
  assert.equal(sc.planTracksAgreement({ MARKET: { call: "NO_CALL" }, ASTRO: { call: "BULLISH" } }), null);
  assert.equal(sc.planTracksAgreement(null), null);
});

test("pre-open snapshot end to end: the calibrated document is TAKEN for its own date and NO_ENTRY on another", async () => {
  const mem = new Map();
  const store = {
    get: async (k) => (mem.has(k) ? JSON.parse(mem.get(k)) : null),
    setNx: async (k, v) => (mem.has(k) ? false : (mem.set(k, JSON.stringify(v)), true)),
    del: async (k) => mem.delete(k),
  };
  const fetchLiveSessions = async () => argon.parseArgonDoc(DOC);
  const r = await pd.takePreOpenPlanSnapshot({ nowMs: ist("2026-11-30", "08:50"), store, fetchLiveSessions, env: {} });
  assert.deepEqual(r, { status: "TAKEN", stored: true });
  const snap = await store.get(pd.planKeys.snap("2026-11-30"));
  assert.deepEqual(snap.parsed.calls.map((c) => [c.half, c.call]), [["FIRST", "BEARISH"], ["SECOND", "NO_CALL"]]);
  const r2 = await pd.takePreOpenPlanSnapshot({ nowMs: ist("2026-12-01", "08:50"), store, fetchLiveSessions, env: {} });
  assert.equal(r2.status, "NO_ENTRY");
});
