/**
 * The evening plan's scorecard rows: who writes the plan, from which session it counts, and how each
 * row reads. Pure, no Node or browser APIs: used by src/scorecard.js (server) and src/ScorecardView.jsx
 * (client). See docs/plan-doc-shadow.md.
 */

/** Who writes the plan document and its weekly astro grid now, and the first session that was wholly theirs. */
export const PLAN_WRITER = "Claude Duet";
export const PLAN_WRITER_START = "2026-12-22";
/** The writer before that. Its record is closed: one line, never counted with the current plan. */
export const PLAN_OLD_WRITER = "Gemini";

export const isCurrentPlanDate = (date) => /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) && String(date) >= PLAN_WRITER_START;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-22" → "22 Dec". */
export const shortDate = (iso) => {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(String(iso || ""));
  return m ? `${Number(m[2])} ${MONTHS[Number(m[1]) - 1]}` : "?";
};

/** Section title in the rolling table. */
export const PLAN_SECTION_LABEL = `${PLAN_WRITER} evening plan — half-day calls, shadow`;
/** Section title of one day's rows. */
export const planDayLabel = (date) => (isCurrentPlanDate(date) ? `${PLAN_WRITER} evening plan` : `${PLAN_OLD_WRITER} plan (closed)`);

export const PLAN_RULE = `${PLAN_WRITER} writes this plan every evening. Counted from ${shortDate(PLAN_WRITER_START)} 2026. Calls are measured on futures from the start to the end of the half: BULLISH = up 0.15% or more, BEARISH = down 0.15% or more, RANGE = in between. Three outcomes are possible, so compare each hit rate with the odds the plan stated, not with 50%. Stated ranges are measured on Nifty spot, as the plan words them. Weekly astro calls count only when they match the grid first seen before the open. NO CALL and unreadable calls are not scored. Shadow — feeds nothing.`;

const HALF_ROWS = [["FIRST", "First half"], ["SECOND", "Second half"]];
// All three are always shown, so a plan that never makes one kind of call is visible at a glance.
const CALL_ROWS = [
  ["BULLISH", "Bullish calls (hit = up 0.15% or more)"],
  ["BEARISH", "Bearish calls (hit = down 0.15% or more)"],
  ["RANGE", "Range calls (hit = moved less than 0.15%)"],
];
const PROBABILITY_ROWS = [
  ["UNDER_45", "Under 45% (close to the usual split, no real view)"],
  ["45-54", "45–54%"],
  ["55_UP", "55% or more"],
  ["NOT_STATED", "No probability stated (format slip)"],
];
const ASTRO_ROWS = [
  ["LOCKED", "Weekly astro calls, same as the locked grid"],
  ["CHANGED", "Weekly astro: grid rewritten after it was first seen"],
  ["LATE_ROW", "Weekly astro: row first appeared on its own day"],
  ["NOT_IN_GRID", "Weekly astro: day missing from the grid"],
  ["NO_GRID", "Weekly astro: no grid in the plan"],
  ["UNKNOWN", "Weekly astro: lock could not be checked"],
];

/**
 * Sub-rows of the plan's section, in display order: { key, label, group, stats, uncounted }.
 * `group` is the small heading above a run of rows. Halves, call types and ranges always show;
 * probability groups and uncounted astro rows only once they hold a call.
 */
export function planScoreRows(s) {
  if (!s) return [];
  const sides = "Market side and weekly astro, each on its own";
  const rows = [];
  const add = (group, key, label, stats, uncounted = false) => { if (stats) rows.push({ key, label, group, stats, uncounted }); };
  const used = (v) => (v && v.events > 0 ? v : null);
  for (const [k, label] of HALF_ROWS) add("Final call", `half:${k}`, `${label} calls`, s.byHalf?.[k]);
  add("Final call", "half:FULL", "Whole-day calls (the plan's format slipped)", s.byHalf?.FULL);
  for (const [k, label] of CALL_ROWS) add("Final call", `call:${k}`, label, s.byCall?.[k]);
  for (const [k, label] of PROBABILITY_ROWS) add("Final call by the probability it stated", `probability:${k}`, label, used(s.byProbability?.[k]));
  for (const [k, label] of HALF_ROWS) add("Stated range, on Nifty spot (hit = the half ended inside it)", `range:${k}`, label, s.byRange?.[k]);
  add(sides, "track:MARKET", "Market side (no astrology)", s.byTrack?.MARKET);
  for (const [k, label] of ASTRO_ROWS) add(sides, `astroLock:${k}`, label, k === "LOCKED" ? s.byAstroLock?.[k] : used(s.byAstroLock?.[k]), k !== "LOCKED");
  if (used(s.closed)) add("Closed", "closed", `${PLAN_OLD_WRITER} plan, ${shortDate(s.closed.from)} to ${shortDate(s.closed.to)} (not counted above)`, s.closed);
  return rows;
}

const signed = (pct) => `${pct > 0 ? "+" : ""}${pct}%`;
const mark = (o) => (o?.status === "MEASURED" ? (o.hit ? " ✓" : " ✗") : "");
const LOCK_SHORT = { CHANGED: "grid rewritten", LATE_ROW: "late row", NOT_IN_GRID: "not in the grid", NO_GRID: "no grid", UNKNOWN: "lock not checked" };

/** One half's extra facts for the day table: both sides, the window's move, and the stated range. */
export function planEventNotes(event, outcome) {
  const out = [];
  const tracks = event?.data?.tracks;
  if (tracks) {
    out.push(`market side ${tracks.MARKET?.call || "?"}${mark(outcome?.tracks?.MARKET)}`);
    const astro = outcome?.tracks?.ASTRO;
    const lock = event.data.astroLock?.status;
    out.push(`weekly astro ${tracks.ASTRO?.call || "?"}${mark(astro)}${astro?.status === "UNLOCKED" ? ` (${LOCK_SHORT[astro.lock] || "unlocked"}, not counted)` : lock === "LOCKED" ? " 🔒" : ""}`);
  }
  if (outcome?.outcome) out.push(`futures ${outcome.refAt}–${outcome.endAt} ${signed(outcome.movePct)} (${outcome.outcome})`);
  const r = outcome?.statedRange;
  if (r) out.push(`stated range ±${r.pct}%: ${r.held === null ? "not measured" : `${r.held ? "held" : "broken"} (spot ${signed(r.spotMovePct)} from ${r.from === "OPEN" ? "the open" : r.from})`}`);
  return out;
}

/** "FIRST" → "First half". */
export const planHalfLabel = (type) => ({ FIRST: "First half", SECOND: "Second half", FULL: "Whole day" }[type] || String(type || ""));
