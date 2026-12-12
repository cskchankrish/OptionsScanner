/**
 * Scorecard comparators (MEASUREMENT ONLY — nothing here changes a decision). Added 12-Dec-2026
 * after the 20-session signal audit (research/signal_audit_dec/RESULTS.md) found that raw hit rates
 * could not tell signal skill from the day's direction:
 *
 *  1. Same-day random-entry baseline: for each measured event, entries at every futures tick within
 *     ±SC_BASELINE_WINDOW_MIN minutes of it (its own minute excluded), SAME day and SAME direction,
 *     scored with the event's own rule:
 *       - SIGNAL / CANDIDATE: the event's own T1 and stop distances on futures, first touch, to 15:38
 *         (same tick → stop first, as measureSignal);
 *       - directional sections (FUSION, TURN, RADAR, TRAP_SHADOW): the ±band first within 60 minutes
 *         (an entry whose 60-minute window is cut by the 15:38 close and resolves neither way is
 *         skipped, as measureDirectional marks it unmeasurable).
 *     The event's placebo rate p = hits / entries. A section's expected hit rate is the mean of p over
 *     its events, so "edge" = actual hit rate − expected, in percentage points. Caveat: the window
 *     includes entries before the event, so on a trend day the comparator also rides the trend; an
 *     edge near 0 means "no better than being in that direction around that time of that day".
 *  2. Independent calls: events on the same date in the same direction are one call (the first one,
 *     by minute); same-bar duplicates (e.g. BEAR_TRAP_BUY and SYNERGY_BULL on one bar) collapse too.
 *  3. Late unresolved: directional events whose 60-minute window was cut by the 15:38 close without
 *     either band being reached are unmeasurable and excluded from the hit rate; they are counted and
 *     an alternative hit rate counts them as misses.
 *  4. EOD next-session guards: an outcome measured on a date that was not a trading session (holiday)
 *     is corrected on read; a next-session window whose quotes never moved is a stale feed.
 * Pure functions; never throw to callers.
 */
import { getSessionKindForDate } from "./marketCalendar.js";

export const SC_BASELINE_WINDOW_MIN = 30;
export const SC_BASELINE_MIN_ENTRIES = 10;
const CLOSE_MINS = 938; // 15:38, as SC_CLOSE_MEASURE_MINS
const OPEN_MINS = 555; // 09:15
export const SC_DIRECTIONAL_SECTIONS = ["FUSION", "TURN", "RADAR", "TRAP_SHADOW"];
export const SC_BASELINE_SECTIONS = [...SC_DIRECTIONAL_SECTIONS, "SIGNAL", "CANDIDATE"];
export const LATE_UNRESOLVED_PREFIX = "60-min window cut by the 15:38 close";

const dirOf = (ev) => (ev?.direction === "BULLISH" ? 1 : ev?.direction === "BEARISH" ? -1 : 0);

/** Futures ticks [{m, f}] (minutes ascending) up to 15:38 from a compact series (compute once per day). */
export function ticksOf(series) {
  const out = [];
  const m = series?.m;
  const f = series?.f;
  if (!Array.isArray(m) || !Array.isArray(f)) return out;
  for (let i = 0; i < m.length; i++) {
    const p = Number(f[i]);
    const mm = Number(m[i]);
    if (p > 0 && Number.isFinite(mm) && mm <= CLOSE_MINS) out.push({ m: mm, f: p });
  }
  out.sort((a, b) => a.m - b.m);
  return out;
}

/** First touch from index i: +1 favourable, -1 adverse (checked first), 0 neither by `endMin`; null if cut. */
function firstTouch(ticks, i, dir, upPts, downPts, endMin) {
  const p0 = ticks[i].f;
  for (let j = i + 1; j < ticks.length && ticks[j].m <= endMin; j++) {
    const d = dir * (ticks[j].f - p0);
    if (d <= -downPts) return -1;
    if (d >= upPts) return 1;
  }
  return 0;
}

/**
 * Same-day, same-direction random-entry rate for one measured event.
 * @returns {{ entries:number, hits:number, rate:number } | null} null when not applicable.
 */
export function baselineForEvent(event, outcome, series, { windowMin = SC_BASELINE_WINDOW_MIN, ticks: preTicks = null } = {}) {
  try {
    if (!event || outcome?.status !== "MEASURED") return null;
    const dir = dirOf(event);
    if (!dir) return null;
    const ticks = Array.isArray(preTicks) ? preTicks : ticksOf(series);
    if (ticks.length < 2) return null;
    const m0 = Number(event.minutes);
    if (!Number.isFinite(m0)) return null;
    let up;
    let down;
    let rule;
    if (event.section === "SIGNAL" || event.section === "CANDIDATE") {
      const t1 = Number(outcome.t1Fut);
      const sl = Number(outcome.slFut);
      // Entry on futures as measureSignal sees it: the spot entry plus the recorded basis, else the tick.
      const basis = Number(outcome.basis);
      const at = ticks.filter((t) => t.m <= m0).pop();
      const e = Number(event.data?.entry) > 0 && Number.isFinite(basis) ? Number(event.data.entry) + basis : at?.f;
      if (!(t1 > 0) || !(sl > 0) || !(e > 0)) return null;
      up = dir * (t1 - e);
      down = dir * (e - sl);
      rule = "signal";
    } else if (SC_DIRECTIONAL_SECTIONS.includes(event.section)) {
      const bandPct = Number(outcome.band60?.bandPct);
      const p0 = Number(outcome.refPrice);
      if (!(bandPct > 0) || !(p0 > 0)) return null;
      up = (p0 * bandPct) / 100;
      down = up;
      rule = "band60";
    } else return null;
    if (!(up > 0) || !(down > 0)) return null;
    let entries = 0;
    let hits = 0;
    for (let i = 0; i < ticks.length; i++) {
      const m = ticks[i].m;
      if (m === m0 || m < OPEN_MINS || m >= CLOSE_MINS || Math.abs(m - m0) > windowMin) continue;
      const end = rule === "signal" ? CLOSE_MINS : Math.min(m + 60, CLOSE_MINS);
      const r = firstTouch(ticks, i, dir, up, down, end);
      if (rule === "band60" && r === 0 && m + 60 > CLOSE_MINS) continue; // cut by the close: unmeasurable
      entries++;
      if (r === 1) hits++;
    }
    if (entries < SC_BASELINE_MIN_ENTRIES) return null;
    return { entries, hits, rate: Math.round((hits / entries) * 10000) / 10000 };
  } catch (e) {
    return null;
  }
}

/** Expected hit rate from the baseline and the edge, over rows {outcome, baseline}. */
export function baselineStats(rows) {
  const m = (rows || []).filter((r) => r?.outcome?.status === "MEASURED" && r.baseline && Number.isFinite(r.baseline.rate));
  if (!m.length) return { matched: 0, hitRate: null, expectedRate: null, edgePp: null };
  const hits = m.filter((r) => r.outcome.hit === true).length;
  const expected = m.reduce((s, r) => s + r.baseline.rate, 0) / m.length;
  const hr = hits / m.length;
  return {
    matched: m.length,
    hitRate: Math.round(hr * 1000) / 1000,
    expectedRate: Math.round(expected * 1000) / 1000,
    edgePp: Math.round((hr - expected) * 1000) / 10,
  };
}

/**
 * Independent calls: measured directional rows grouped by date + direction, first by minute.
 * Also counts same-bar duplicates (same date, minute and direction as an earlier row).
 */
export function independentCalls(rows, wilson) {
  const measured = (rows || []).filter((r) => r?.outcome?.status === "MEASURED" && dirOf(r.event));
  const sorted = measured.slice().sort((a, b) => (a.date === b.date ? Number(a.event.minutes) - Number(b.event.minutes) : a.date < b.date ? -1 : 1));
  const first = new Map();
  const bars = new Set();
  let sameBarDuplicates = 0;
  for (const r of sorted) {
    const k = `${r.date}|${r.event.direction}`;
    const b = `${k}|${r.event.minutes}`;
    if (bars.has(b)) sameBarDuplicates++;
    bars.add(b);
    if (!first.has(k)) first.set(k, r);
  }
  const calls = [...first.values()];
  const hits = calls.filter((r) => r.outcome.hit === true).length;
  const n = calls.length;
  return {
    n,
    hits,
    hitRate: n ? Math.round((hits / n) * 1000) / 1000 : null,
    wilson95: typeof wilson === "function" ? wilson(hits, n) : null,
    days: new Set(calls.map((r) => r.date)).size,
    sameBarDuplicates,
  };
}

/** Late unresolved count and the hit rate if they were counted as misses. */
export function lateUnresolved(rows) {
  const late = (rows || []).filter((r) => r?.outcome?.status === "UNMEASURABLE" && String(r.outcome.reason || "").startsWith(LATE_UNRESOLVED_PREFIX)).length;
  const measured = (rows || []).filter((r) => r?.outcome?.status === "MEASURED");
  const hits = measured.filter((r) => r.outcome.hit === true).length;
  const n = measured.length + late;
  return { lateUnresolved: late, hitRateLateAsMiss: late && n ? Math.round((hits / n) * 1000) / 1000 : null };
}

/**
 * Read-time correction of a stored EOD next-session outcome measured on a date that was not a trading
 * session (e.g. 23-Nov-2026 measured on the 24-Nov holiday from a stale quote). Nothing is written;
 * returns the same doc when nothing applies.
 */
export function withCorrectedEodOutcome(doc) {
  try {
    const o = doc?.eodOutcome;
    if (!o || o.status !== "MEASURED" || !o.nextDate) return doc;
    if (getSessionKindForDate(o.nextDate) !== "CLOSED") return doc;
    return {
      ...doc,
      eodOutcome: {
        status: "UNMEASURABLE",
        reason: `measured on ${o.nextDate}, which was not a trading session (stale quotes); the next real session was not measured`,
        corrected: true,
        storedHit: o.hit ?? null,
        storedNextDate: o.nextDate,
      },
    };
  } catch (e) {
    return doc;
  }
}

/**
 * True when at least 3 futures ticks of the next session's 09:15–09:20 window all carry the same price as
 * the reference AND the cumulative futures volume is present and never rises: a stale feed (holiday or a
 * frozen quote), not a session. Missing volume is inconclusive (never stale), so a real but flat open
 * without volume data is still measured (review 12-Dec-2026).
 */
export function isStaleNextWindow(series, refPrice, { from = OPEN_MINS, to = 560 } = {}) {
  try {
    const m = series?.m || [];
    const f = series?.f || [];
    const v = series?.v || [];
    const idx = [];
    for (let i = 0; i < m.length; i++) if (Number(m[i]) >= from && Number(m[i]) <= to && Number(f[i]) > 0) idx.push(i);
    if (idx.length < 3) return false;
    const p0 = Number(f[idx[0]]);
    if (!idx.every((i) => Number(f[i]) === p0)) return false;
    if (Math.abs(p0 - Number(refPrice)) / Number(refPrice) > 0.0005) return false;
    const vols = idx.map((i) => Number(v[i])).filter((x) => Number.isFinite(x) && x > 0);
    return vols.length >= 3 && vols.every((x) => x === vols[0]);
  } catch (e) {
    return false;
  }
}
