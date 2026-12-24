/**
 * Weekly Astro Lock (1-Dec-2026): the Locked Astro Grid is parsed from the appendix, every row is stored
 * the first time a pre-open snapshot sees it, and each day's ASTRO cell is compared with that first-seen
 * row. A changed call is measured but never counted.
 */
import test from "node:test";
import assert from "node:assert/strict";

for (const k of [
  "UPSTASH_REDIS_REST_URL", "KV_REST_API_URL", "REDIS_REST_URL", "UPSTASH_REDIS_URL",
  "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_TOKEN", "REDIS_REST_TOKEN", "UPSTASH_REDIS_TOKEN",
  "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "PLAN_DOC_SHADOW_ENABLED", "PLAN_DOC_BAND_PCT", "PLAN_DOC_SNAPSHOT_START",
]) delete process.env[k];

const v2 = await import("../src/planDocV2.js");
const pd = await import("../src/planDocShadow.js");
const sc = await import("../src/scorecard.js");

const ist = (date, hm) => {
  const [h, m] = hm.split(":").map(Number);
  return Date.parse(`${date}T00:00:00Z`) + (h * 60 + m - 330) * 60000;
};

/** The real 1-Dec grid layout (Google Docs text export: tab-led cells). */
const GRID = (rows, written = "Dec 1, 2026") => [
  `Locked Astro Grid — Week 49 (written ${written}; Mumbai Timings; Blind to Wed–Fri Market Data)`,
  "Note: Wed Dec 2 through Fri Dec 4 are locked blind here.",
  "Day and Half (IST)",
  "\tLocked ASTRO_BIAS (Copy Verbatim Into Step 2)",
  ...rows.flatMap(([label, cell]) => [`\t${label}`, `\t${cell}`]),
  "\t________________",
  "",
  "",
  "Completed Week Archive & Correlation Log",
].join("\n");
const WEEK = [
  ["Wednesday, Dec 2 — 1st Half (09:15–12:30 IST)", "BEARISH (55%) — Vishkambha Yoga with Yamaganda."],
  ["Wednesday, Dec 2 — 2nd Half (12:30–15:30 IST)", "BEARISH (60%) — Vishkambha Yoga with Rahu Kaal."],
  ["Thursday, Dec 3 — 1st Half (09:15–12:30 IST)", "BULLISH (55%) — Priti Yoga, Hasta."],
  ["Thursday, Dec 3 — 2nd Half (12:30–15:30 IST)", "BEARISH (55%) — Rahu Kaal 13:51–15:13."],
  ["Friday, Dec 4 — 1st Half (09:15–12:30 IST)", "NO CALL — conflicting."],
  ["Friday, Dec 4 — 2nd Half (12:30–15:30 IST)", "BULLISH (55%) — Ayushman Yoga."],
];
const row = (label, ...cells) => [`\t${label}`, ...cells.map((x) => `\t${x}`)].join("\n");
/** A nightly document for `day` whose ASTRO cells are a1 / a2, with the given grid rows. */
const doc = (dayTitle, a1, a2, gridRows = WEEK) => [
  `Next Session Plan — ${dayTitle}`,
  "Half Window (IST)", "\tStep 1: MARKET_BIAS", "\tStep 2: ASTRO_BIAS", "\tStep 3: FINAL",
  row("1st Half (09:15–12:30 IST)", "BULLISH (60%) — market", a1, "BULLISH (60%) — follow market"),
  row("2nd Half (12:30–15:30 IST)", "NO CALL — mixed", a2, "NO CALL — follow market"),
  "",
  "Weekly Overview Appendix — Week 49",
  GRID(gridRows),
].join("\n");

function memStore() {
  const m = new Map();
  return {
    m,
    get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null),
    setNx: async (k, v) => (m.has(k) ? false : (m.set(k, JSON.stringify(v)), true)),
    del: async (k) => m.delete(k),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
test("parseAstroGrid: the 1-Dec grid layout gives six dated rows with calls and probabilities", () => {
  const g = v2.parseAstroGrid(GRID(WEEK));
  assert.deepEqual(g.grids.map((x) => x.writtenOn), ["2026-12-01"]);
  assert.deepEqual(g.entries.map((e) => [e.date, e.half, e.call, e.prob]), [
    ["2026-12-02", "FIRST", "BEARISH", 55], ["2026-12-02", "SECOND", "BEARISH", 60],
    ["2026-12-03", "FIRST", "BULLISH", 55], ["2026-12-03", "SECOND", "BEARISH", 55],
    ["2026-12-04", "FIRST", "NO_CALL", null], ["2026-12-04", "SECOND", "BULLISH", 55],
  ]);
  assert.equal(g.conflicts.length, 0);
  // Short weekday names, a January row in a December grid, and a duplicate row with another call.
  const g2 = v2.parseAstroGrid(GRID([
    ["Thu, Dec 31 — 1st Half (09:15–12:30 IST)", "BULLISH (50%) — x"],
    ["Fri, Jan 1 — 2nd Half (12:30–15:30 IST)", "BEARISH (50%) — y"],
    ["Thu, Dec 31 — 1st Half (09:15–12:30 IST)", "BEARISH (50%) — z"],
  ], "Dec 27, 2026"));
  assert.deepEqual(g2.entries.map((e) => [e.date, e.half, e.call]), [["2026-12-31", "FIRST", "BULLISH"], ["2027-01-01", "SECOND", "BEARISH"]]);
  assert.deepEqual(g2.conflicts, [{ date: "2026-12-31", half: "FIRST", kept: { call: "BULLISH", prob: 50 }, ignored: { call: "BEARISH", prob: 50 } }]);
  assert.deepEqual(v2.parseAstroGrid("no grid here"), { grids: [], entries: [], conflicts: [] });
});

test("parseCalibratedPlan: the grid rides with the session; each half shows whether its ASTRO cell repeats the grid", () => {
  const same = v2.parseCalibratedPlan(doc("Wednesday, Dec 2, 2026", "BEARISH (55%) — copied (locked 1-Dec)", "BEARISH (60%) — copied"))[0];
  assert.equal(same.isoDate, "2026-12-02");
  assert.equal(same.astroGrid.entries.length, 6);
  assert.equal(same.astroGrid.entries[0].text, undefined, "the full cell text is not carried");
  assert.equal(same.astroGrid.entries[0].reason, "Vishkambha Yoga with Yamaganda.", "only the reason after the call, for the weekly view");
  assert.equal(same.astroGrid.entries[4].reason, "conflicting.");
  assert.deepEqual(same.halves.map((h) => h.astroLock.status), ["LOCKED", "LOCKED"]);
  const drift = v2.parseCalibratedPlan(doc("Wednesday, Dec 2, 2026", "BEARISH (55%) — ok", "BEARISH (50%) — softened"))[0];
  assert.deepEqual(drift.halves.map((h) => h.astroLock.status), ["LOCKED", "CHANGED"]);
  // The plan table is still read from the active section only (the grid's rows are not plan rows).
  assert.deepEqual(drift.halves.map((h) => h.final.call), ["BULLISH", "NO_CALL"]);
  assert.equal(v2.parseCalibratedPlan(doc("Monday, Dec 7, 2026", "BULLISH (50%) — a", "BULLISH (50%) — b"))[0].halves[0].astroLock, null, "no row for that date");
});

test("weeklyAstroDays: one row per day in date order, today and past days marked, missing halves null", () => {
  const grid = v2.parseCalibratedPlan(doc("Wednesday, Dec 2, 2026", "BEARISH (55%) — a", "BEARISH (60%) — b"))[0].astroGrid;
  const days = v2.weeklyAstroDays(grid, "2026-12-03");
  assert.deepEqual(days.map((d) => [d.label, d.status, d.FIRST?.call ?? null, d.SECOND?.call ?? null]), [
    ["Wed 2-Dec", "PAST", "BEARISH", "BEARISH"],
    ["Thu 3-Dec", "TODAY", "BULLISH", "BEARISH"],
    ["Fri 4-Dec", "UPCOMING", "NO_CALL", "BULLISH"],
  ]);
  // Out of order, a lone half, a duplicate (first kept) and junk rows.
  const odd = v2.weeklyAstroDays({ entries: [
    { date: "2027-01-01", half: "SECOND", call: "BEARISH" },
    { date: "2026-12-31", half: "FIRST", call: "BULLISH" },
    { date: "2026-12-31", half: "FIRST", call: "BEARISH" },
    { date: "Dec 31", half: "FIRST", call: "BULLISH" },
    { date: "2026-12-31", half: "THIRD", call: "BULLISH" },
    null,
  ] }, "2026-12-31");
  assert.deepEqual(odd.map((d) => [d.label, d.status, d.FIRST?.call ?? null, d.SECOND?.call ?? null]), [
    ["Thu 31-Dec", "TODAY", "BULLISH", null],
    ["Fri 1-Jan", "UPCOMING", null, "BEARISH"],
  ]);
  assert.deepEqual(v2.weeklyAstroDays(null, "2026-12-02"), []);
  assert.deepEqual(v2.weeklyAstroDays({ entries: "x" }, "2026-12-02"), []);
});

test("recordAstroLocks: rows are stored the first time they are seen; later grid edits do not move the lock", async () => {
  const store = memStore();
  // Wed 08:50: the 1-Dec grid is seen for the first time; Wednesday's cells repeat it.
  const wed = v2.parseCalibratedPlan(doc("Wednesday, Dec 2, 2026", "BEARISH (55%) — copied", "BEARISH (60%) — copied"))[0];
  const a = await pd.recordAstroLocks({ store, session: wed, date: "2026-12-02", nowMs: ist("2026-12-02", "08:50") });
  assert.deepEqual([a.FIRST.status, a.SECOND.status], ["LOCKED", "LOCKED"]);
  assert.equal([...store.m.keys()].filter((k) => k.startsWith("nifty:plan:astro_lock:")).length, 6);
  // Wed night Gemini rewrites Thursday's grid row AND the cell (BULLISH 55 → BEARISH 55): the document is
  // self-consistent, but the first-seen lock says BULLISH, so Thursday's first half is CHANGED.
  const edited = WEEK.map((r) => (r[0].startsWith("Thursday, Dec 3 — 1st") ? [r[0], "BEARISH (55%) — rewritten"] : r));
  const thu = v2.parseCalibratedPlan(doc("Thursday, Dec 3, 2026", "BEARISH (55%) — rewritten", "BEARISH (55%) — copied", edited))[0];
  assert.equal(thu.halves[0].astroLock.status, "LOCKED", "the document alone cannot see the rewrite");
  const b = await pd.recordAstroLocks({ store, session: thu, date: "2026-12-03", nowMs: ist("2026-12-03", "08:50") });
  assert.equal(b.FIRST.status, "CHANGED");
  assert.deepEqual([b.FIRST.lockedCall, b.FIRST.lockedProb, b.FIRST.cellCall, b.FIRST.writtenOn, b.FIRST.firstSeenAt], ["BULLISH", 55, "BEARISH", "2026-12-01", new Date(ist("2026-12-02", "08:50")).toISOString()]);
  assert.equal(b.SECOND.status, "LOCKED");
  // Past dates are never (re-)recorded.
  const s2 = memStore();
  await pd.recordAstroLocks({ store: s2, session: thu, date: "2026-12-03", nowMs: 0 });
  assert.equal(await s2.get(pd.planKeys.astroLock("2026-12-02", "FIRST")), null);
  // No grid at all / a date the grid does not cover / not a calibrated session / a failing store.
  const plain = v2.parseCalibratedPlan(doc("Monday, Dec 7, 2026", "BULLISH (50%) — a", "BULLISH (50%) — b").replace(/Locked Astro Grid[^]*$/, ""))[0];
  const ng = (await pd.recordAstroLocks({ store: memStore(), session: plain, date: "2026-12-07", nowMs: 0 })).FIRST;
  assert.deepEqual([ng.status, ng.counted], ["NO_GRID", false], "after the lock start a missing grid is not counted");
  const ngOld = (await pd.recordAstroLocks({ store: memStore(), session: plain, date: "2026-12-01", nowMs: 0 })).FIRST;
  assert.deepEqual([ngOld.status, ngOld.counted], ["NO_GRID", true], "the nightly era (before 2-Dec) still counts");
  const outside = v2.parseCalibratedPlan(doc("Monday, Dec 7, 2026", "BULLISH (50%) — a", "BULLISH (50%) — b"))[0];
  const nig = (await pd.recordAstroLocks({ store: memStore(), session: outside, date: "2026-12-07", nowMs: 0 })).FIRST;
  assert.deepEqual([nig.status, nig.counted], ["NOT_IN_GRID", false]);
  assert.equal(await pd.recordAstroLocks({ store: memStore(), session: { day: "Monday" }, date: "2026-12-07", nowMs: 0 }), null);
});

test("review: a failing store fails CLOSED (UNKNOWN, not counted); one failed row never skips the others", async () => {
  const wed = v2.parseCalibratedPlan(doc("Wednesday, Dec 2, 2026", "BEARISH (55%) — copied", "BEARISH (60%) — copied"))[0];
  const down = { get: async () => { throw new Error("down"); }, setNx: async () => { throw new Error("down"); } };
  const r = await pd.recordAstroLocks({ store: down, session: wed, date: "2026-12-02", nowMs: 0 });
  assert.deepEqual([r.FIRST.status, r.FIRST.counted, r.SECOND.status], ["UNKNOWN", false, "UNKNOWN"]);
  // Only the 2026-12-03 FIRST write fails: every other row is still recorded.
  const store = memStore();
  const flaky = { ...store, setNx: async (k, v, t) => { if (k.endsWith("2026-12-03:FIRST")) throw new Error("blip"); return store.setNx(k, v, t); } };
  const r2 = await pd.recordAstroLocks({ store: flaky, session: wed, date: "2026-12-02", nowMs: 0 });
  assert.equal(r2.FIRST.status, "LOCKED");
  assert.equal([...store.m.keys()].filter((k) => k.startsWith("nifty:plan:astro_lock:")).length, 5);
  // Today's own row failing to record (and not readable) is UNKNOWN, not NOT_IN_GRID.
  const s3 = memStore();
  const flaky3 = { ...s3, setNx: async (k, v, t) => { if (k.endsWith("2026-12-02:FIRST")) throw new Error("blip"); return s3.setNx(k, v, t); } };
  assert.equal((await pd.recordAstroLocks({ store: flaky3, session: wed, date: "2026-12-02", nowMs: 0 })).FIRST.status, "UNKNOWN");
  assert.equal(await pd.recordAstroLocks({ store: null, session: wed, date: "2026-12-02", nowMs: 0 }).then((x) => x.FIRST.status), "UNKNOWN");
});

test("review: a row first seen on its own day is LATE_ROW unless the day is the first session after the grid was written", async () => {
  // Grid written Sun 6-Dec covering Mon 7 and Tue 8; first seen Mon 08:50.
  const rows = [
    ["Monday, Dec 7 — 1st Half (09:15–12:30 IST)", "BULLISH (50%) — a"],
    ["Monday, Dec 7 — 2nd Half (12:30–15:30 IST)", "BEARISH (50%) — b"],
    ["Tuesday, Dec 8 — 1st Half (09:15–12:30 IST)", "BEARISH (50%) — c"],
  ];
  const sundayGrid = (dayTitle, a1, a2, rs, written) => doc(dayTitle, a1, a2, rs).replace("written Dec 1, 2026", `written ${written}`);
  const store = memStore();
  const mon = v2.parseCalibratedPlan(sundayGrid("Monday, Dec 7, 2026", "BULLISH (50%) — a", "BEARISH (50%) — b", rows, "Dec 6, 2026"))[0];
  const m = await pd.recordAstroLocks({ store, session: mon, date: "2026-12-07", nowMs: ist("2026-12-07", "08:50") });
  assert.deepEqual([m.FIRST.status, m.FIRST.counted, m.FIRST.verified], ["LOCKED", true, false], "Monday after a Sunday write: nothing could have seen it earlier");
  // Tuesday's row was first seen on Monday → verified lock on Tuesday.
  const tue = v2.parseCalibratedPlan(sundayGrid("Tuesday, Dec 8, 2026", "BEARISH (50%) — c", "NO CALL — x", rows, "Dec 6, 2026"))[0];
  const t = await pd.recordAstroLocks({ store, session: tue, date: "2026-12-08", nowMs: ist("2026-12-08", "08:50") });
  assert.deepEqual([t.FIRST.status, t.FIRST.verified, t.FIRST.firstSeenOn], ["LOCKED", true, "2026-12-07"]);
  assert.equal(t.SECOND.status, "NOT_IN_GRID");
  // Wednesday's row appears only on Tuesday night with the matching cell, claiming "written Dec 6":
  // first seen Wed, two sessions after its written date → LATE_ROW, not counted.
  const late = [...rows, ["Wednesday, Dec 9 — 1st Half (09:15–12:30 IST)", "BULLISH (50%) — added late"]];
  const wed = v2.parseCalibratedPlan(sundayGrid("Wednesday, Dec 9, 2026", "BULLISH (50%) — added late", "NO CALL — x", late, "Dec 6, 2026"))[0];
  const w = await pd.recordAstroLocks({ store, session: wed, date: "2026-12-09", nowMs: ist("2026-12-09", "08:50") });
  assert.deepEqual([w.FIRST.status, w.FIRST.counted], ["LATE_ROW", false]);
  // A row with no written date first seen on its own day is LATE_ROW too.
  const noDate = v2.parseCalibratedPlan(doc("Monday, Dec 14, 2026", "BULLISH (50%) — a", "NO CALL — x", [["Monday, Dec 14 — 1st Half (09:15–12:30 IST)", "BULLISH (50%) — a"]]).replace("(written Dec 1, 2026;", "("))[0];
  assert.equal((await pd.recordAstroLocks({ store: memStore(), session: noDate, date: "2026-12-14", nowMs: 0 })).FIRST.status, "LATE_ROW");
});

test("re-review: the late (post-open) path never records rows; pre-lock days always use the nightly rule; notes never cut the grid", async () => {
  // Pre-open snapshot missed on Wed: the late path sees the grid first, after the open.
  const store = memStore();
  const wed = v2.parseCalibratedPlan(doc("Wednesday, Dec 2, 2026", "BEARISH (55%) — copied", "BEARISH (60%) — copied"))[0];
  const late = await pd.recordAstroLocks({ store, session: wed, date: "2026-12-02", nowMs: ist("2026-12-02", "11:00"), late: true });
  assert.deepEqual([late.FIRST.status, late.FIRST.counted], ["LATE_ROW", false]);
  assert.equal([...store.m.keys()].filter((k) => k.startsWith("nifty:plan:astro_lock:")).length, 0, "nothing recorded after the open");
  // So Thursday's row is first seen at Thursday's pre-open: not "verified", and LATE_ROW (sessions passed since writing).
  const thu = v2.parseCalibratedPlan(doc("Thursday, Dec 3, 2026", "BULLISH (55%) — copied", "BEARISH (55%) — copied"))[0];
  const t = await pd.recordAstroLocks({ store, session: thu, date: "2026-12-03", nowMs: ist("2026-12-03", "08:50") });
  assert.deepEqual([t.FIRST.status, t.FIRST.counted], ["LATE_ROW", false]);
  // A late snapshot after a normal pre-open recording still reads the earlier lock.
  const s2 = memStore();
  await pd.recordAstroLocks({ store: s2, session: wed, date: "2026-12-02", nowMs: ist("2026-12-02", "08:50") });
  const lateThu = await pd.recordAstroLocks({ store: s2, session: thu, date: "2026-12-03", nowMs: ist("2026-12-03", "11:00"), late: true });
  assert.deepEqual([lateThu.FIRST.status, lateThu.FIRST.verified], ["LOCKED", true]);

  // Tue 1-Dec (before the lock start) counts as the nightly era even when the document already has a grid.
  const tue = v2.parseCalibratedPlan(doc("Tuesday, Dec 1, 2026", "BEARISH (55%) — nightly", "BEARISH (60%) — nightly"))[0];
  const r = await pd.recordAstroLocks({ store: memStore(), session: tue, date: "2026-12-01", nowMs: 0 });
  assert.deepEqual([r.FIRST.status, r.FIRST.counted], ["NO_GRID", true]);

  // Notes above the rows that start with "Step 2" / "Model Track" / a "Session and Half" header do not cut the grid.
  for (const note of ["Step 2 cells are copied verbatim.", "Model Track is excluded.", "Astro Factor tally below."]) {
    const g = v2.parseAstroGrid(GRID(WEEK.slice(0, 2)).replace("Note: Wed Dec 2 through Fri Dec 4 are locked blind here.", note));
    assert.equal(g.entries.length, 2, note);
  }
  assert.equal(v2.parseAstroGrid(GRID(WEEK.slice(0, 2)).replace("Day and Half (IST)", "Session and Half (IST)")).entries.length, 2);
});

test("review: grid parsing — line-start heading only, mechanical-log rows rejected, ordinals, Dec/Jan years", () => {
  // A prose mention before the log and dated log rows must not become grid rows.
  const log = [
    "Next Session Plan — Tuesday, Dec 1, 2026",
    "Steps 1–3: copy Step 2 from the Locked Astro Grid every night.",
    "Session and Half",
    "\tTue Dec 1 — 1st Half (09:15–12:30)", "\tBULLISH (60%) / BEARISH (55%) / BULLISH (60%)", "\tPending",
  ].join("\n");
  assert.deepEqual(v2.parseAstroGrid(log).entries, []);
  // Grid followed directly by the log (no Completed Week marker): the log rows are not read.
  const g = v2.parseAstroGrid(`${GRID(WEEK.slice(0, 1)).replace("Completed Week Archive & Correlation Log", "")}\nSession and Half\n\tThu Dec 3 — 1st Half (09:15–12:30)\n\tBEARISH (55%) / BEARISH (55%) / BEARISH (55%)`);
  assert.deepEqual(g.entries.map((e) => e.date), ["2026-12-02"]);
  // Ordinals in rows and in the written date; day-first written date.
  const o = v2.parseAstroGrid(GRID([["Wednesday, Dec 2nd — 1st Half (09:15–12:30 IST)", "BEARISH (50%) — x"]], "2nd Dec 2026"));
  assert.deepEqual([o.entries[0].date, o.entries[0].writtenOn], ["2026-12-02", "2026-12-02"]);
  // No parsable written date: the year comes from the plan's own date, across the Dec/Jan boundary.
  const yl = v2.parseAstroGrid(GRID([["Thursday, Dec 31 — 1st Half (09:15–12:30 IST)", "BEARISH (50%) — x"], ["Monday, Jan 4 — 1st Half (09:15–12:30 IST)", "BULLISH (50%) — y"]], "soon"), 2026, "2026-12-31");
  assert.deepEqual(yl.entries.map((e) => e.date), ["2026-12-31", "2027-01-04"]);
});

test("pre-open snapshot → events → measurement → aggregate: a changed ASTRO call is UNLOCKED and never counted", async () => {
  const store = memStore();
  // Wed: cells repeat the grid.
  const wedDoc = doc("Wednesday, Dec 2, 2026", "BEARISH (55%) — copied", "BEARISH (60%) — copied");
  const r1 = await pd.takePreOpenPlanSnapshot({ nowMs: ist("2026-12-02", "08:50"), store, fetchLiveSessions: async () => v2.parseCalibratedPlan(wedDoc), env: {} });
  assert.equal(r1.status, "TAKEN");
  const snapWed = await store.get(pd.planKeys.snap("2026-12-02"));
  assert.deepEqual([snapWed.astroLock.FIRST.status, snapWed.astroLock.SECOND.status], ["LOCKED", "LOCKED"]);
  // Thu: the first-half ASTRO cell was flipped after the grid was first seen.
  const thuDoc = doc("Thursday, Dec 3, 2026", "BEARISH (55%) — flipped", "BEARISH (55%) — copied");
  await pd.takePreOpenPlanSnapshot({ nowMs: ist("2026-12-03", "08:50"), store, fetchLiveSessions: async () => v2.parseCalibratedPlan(thuDoc), env: {} });
  const snapThu = await store.get(pd.planKeys.snap("2026-12-03"));
  assert.equal(snapThu.astroLock.FIRST.status, "CHANGED");

  // Both days fall 0.4% in the first half and rise 0.4% in the second.
  const m = [];
  for (let x = 555; x <= 930; x++) m.push(x);
  const series = { m, f: m.map((x) => (x <= 750 ? 26000 - ((x - 555) * 104) / 195 : 25896 + ((x - 750) * 104) / 180)), v: m.map((x) => 1e6 + x * 100), o: m.map(() => 2e5) };
  const dayDoc = (snap) => {
    const events = sc.buildPlanEvents(snap);
    return { date: snap.date, events, outcomes: Object.fromEntries(events.map((e) => [e.id, sc.measureEvent(e, series)])), series };
  };
  const wed = dayDoc(snapWed);
  const thu = dayDoc(snapThu);
  assert.equal(wed.events[0].data.astroLock.status, "LOCKED");
  const thuAstro = thu.outcomes["PLAN_DOC:FIRST:555:"].tracks.ASTRO;
  assert.deepEqual([thuAstro.status, thuAstro.hit, thuAstro.lock], ["UNLOCKED", true, "CHANGED"], "measured for information, not counted");
  assert.match(thuAstro.reason, /differs from the first-seen locked grid row; not counted/);
  assert.equal(wed.outcomes["PLAN_DOC:FIRST:555:"].tracks.ASTRO.status, "MEASURED");

  // The same two days under the current plan (the section counts from 22-Dec-2026).
  const agg = sc.aggregate([{ ...wed, date: "2026-12-30" }, { ...thu, date: "2026-12-31" }]);
  const s = agg.sections.PLAN_DOC;
  // ASTRO: Wed FIRST BEARISH hit, Wed SECOND BEARISH miss, Thu SECOND BEARISH miss; Thu FIRST not counted.
  assert.deepEqual([s.byAstroLock.LOCKED.hits, s.byAstroLock.LOCKED.measurable, s.byAstroLock.CHANGED.events, s.byAstroLock.CHANGED.measurable], [1, 3, 1, 0]);
  assert.equal(s.byAstroLock.NO_GRID.events, 0);
  // Each side is compared with its own stated odds: ASTRO 55 / 60 / 55%, MARKET 60% twice (the window fell).
  assert.deepEqual(s.byAstroLock.LOCKED.stated, { n: 3, avgPct: 56.7, edgePp: -23.3 });
  assert.deepEqual(s.byAstroLock.CHANGED.stated, { n: 0, avgPct: null, edgePp: null });
  assert.deepEqual([s.byTrack.MARKET.hits, s.byTrack.MARKET.measurable, s.byTrack.MARKET.stated], [0, 2, { n: 2, avgPct: 60, edgePp: -60 }]);
  assert.match(sc.aggregateToCsv(agg), /PLAN_DOC,astroLock:LOCKED/);
  // On their real dates both days belong to the closed record, whatever their lock says.
  const old = sc.aggregate([wed, thu]).sections.PLAN_DOC;
  assert.deepEqual([old.events, old.byAstroLock.LOCKED.events, old.closed.events], [0, 0, 4]);
});

test("older snapshots without a lock: the stored outcome is unchanged and the day is in the closed record", () => {
  const session = v2.parseCalibratedPlan(doc("Monday, Dec 7, 2026", "BEARISH (55%) — a", "BEARISH (55%) — b").replace(/Locked Astro Grid[^]*$/, ""))[0];
  const snap = pd.buildPlanSnapshot({ isoDate: "2026-12-07", session, fetchedAtMs: ist("2026-12-07", "08:50"), source: "google_doc_live" });
  const ev = sc.buildPlanEvents(snap);
  assert.equal(ev[0].data.astroLock, undefined);
  const m = [];
  for (let x = 555; x <= 930; x++) m.push(x);
  const series = { m, f: m.map((x) => 26000 - x), v: m.map((x) => 1e6 + x * 100), o: m.map(() => 2e5) };
  const out = sc.measureEvent(ev[0], series);
  assert.equal(out.tracks.ASTRO.status, "MEASURED");
  assert.equal(out.tracks.ASTRO.lock, undefined, "no lock key on unlocked-era outcomes (stored outcomes stay byte-identical)");
  const s = sc.aggregate([{ date: "2026-12-07", events: ev, outcomes: { [ev[0].id]: out, [ev[1].id]: sc.measureEvent(ev[1], series) }, series }]).sections.PLAN_DOC;
  assert.deepEqual([s.byAstroLock.NO_GRID.events, s.events, s.closed.events], [0, 0, 2]);
});
