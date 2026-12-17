/**
 * Hold shadow (owner 17-Dec-2026): instead of dropping a signal, what if it waited for better
 * conditions and was then taken? MEASUREMENT ONLY — nothing here feeds a decision, an alert or an
 * order, and nothing is ever held or sent. Replayed after the close from the recorded day.
 *
 *   PCR_HOLD   a signal blocked by the extreme-PCR rule waits until the whole-expiry PCR is back inside
 *              the level it was blocked at (bear: PCR > low; bull: PCR < high).
 *   FLOW_HOLD  a signal the chain approved, but against a one-sided "Puts against calls, since the open"
 *              reading (bear with longs > 90%, bull with longs < 10%), waits until the longs are back at
 *              90% or less (bull: 10% or more).
 *
 * Conventions:
 * - The wait ends at the first minute AFTER the signal that meets the condition, within HOLD_MAX_MINS
 *   and before HOLD_LAST_ENTRY_MINS. If futures touch the stop or T1 first, the idea is dropped.
 * - Both the immediate entry and the held entry keep the signal's own stop and targets and are managed
 *   as the exit-rule BASELINE (src/exitRuleShadow.js): futures points, not rupees.
 * - A held signal that is never released is no trade: 0 points.
 * - The plain block is always 0 points, so the totals compare block / immediate / hold directly.
 * - The single-position lock is ignored: signals that arrived during an open trade are measured too.
 */
import { windowCoverage, hhmm } from "./dataQuality.js";
import { simulateExitRules } from "./exitRuleShadow.js";

export const HOLD_MAX_MINS = 60;
export const HOLD_LAST_ENTRY_MINS = 915; // 15:15: no held entry at or after this minute
export const HOLD_MIN_SAMPLE = 30;
export const HOLD_LONG_HIGH = 90; // a bear signal waits while longs are above this
export const HOLD_LONG_LOW = 10; // a bull signal waits while longs are below this
export const HOLD_RULES = [
  { key: "PCR_HOLD", label: "PCR block: wait until PCR is back inside the limit" },
  { key: "FLOW_HOLD", label: `Longs above ${HOLD_LONG_HIGH}% / below ${HOLD_LONG_LOW}%: wait until they ease` },
];

const r2 = (v) => Math.round(v * 100) / 100;
const finite = (v) => (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const positive = (v) => { const n = finite(v); return n !== null && n > 0 ? n : null; };

/** The longs' share (0-100) of a live positioning view; null when it is waiting or an earlier reading. */
export function longPctOf(positioning) {
  return positioning?.status === "OK" && !positioning.frozen ? finite(positioning.open?.longPct) : null;
}

/**
 * Stored on a fused signal for this shadow; taken before the staleness and one-position checks, so
 * `chainDecision` is what the option chain alone said. Never throws.
 */
export function flowShadowOf(snapshot, chainDecision, pcrLevels) {
  try {
    return {
      longPct: longPctOf(snapshot?.positioning),
      longAt: snapshot?.positioning?.at ?? null,
      chainDecision: String(chainDecision || ""),
      pcrHigh: positive(pcrLevels?.high),
      pcrLow: positive(pcrLevels?.low),
    };
  } catch (e) {
    return null;
  }
}

/** Recorded points [minute, pcr, longPct] (several a minute, any order) -> columns { m, r, l }. */
export function compactFlowPath(points) {
  const by = new Map();
  for (const p of Array.isArray(points) ? points : []) {
    const m = Array.isArray(p) ? finite(p[0]) : null;
    if (m === null) continue;
    const cur = by.get(m) || { r: null, l: null };
    // A refresh without one of the values never wipes a value another refresh recorded this minute.
    by.set(m, { r: positive(p[1]) ?? cur.r, l: finite(p[2]) ?? cur.l });
  }
  const ms = [...by.keys()].sort((a, b) => a - b);
  return { m: ms, r: ms.map((m) => by.get(m).r), l: ms.map((m) => by.get(m).l) };
}

/** Which hold rule a SIGNAL event falls under, with its release test; null when neither applies. */
export function holdRuleFor(event) {
  const d = event?.data || {};
  const f = d.flow;
  const dir = event?.direction === "BULLISH" ? 1 : event?.direction === "BEARISH" ? -1 : 0;
  if (event?.section !== "SIGNAL" || !f || !dir) return null;
  if (d.decision === "VETO_STALE_OPTION_CHAIN" || d.decision === "LOG_ONLY") return null;
  if (f.chainDecision === "VETO_EXTREME_PCR") {
    const level = positive(dir > 0 ? f.pcrHigh : f.pcrLow);
    if (level === null) return null;
    return { key: "PCR_HOLD", dir, col: "r", at: finite(d.pcr), level, released: (v) => (dir > 0 ? v < level : v > level) };
  }
  const longPct = finite(f.longPct);
  if (longPct === null || !String(f.chainDecision || "").startsWith("EXECUTE")) return null;
  if (dir < 0 ? longPct > HOLD_LONG_HIGH : longPct < HOLD_LONG_LOW) {
    const level = dir < 0 ? HOLD_LONG_HIGH : HOLD_LONG_LOW;
    return { key: "FLOW_HOLD", dir, col: "l", at: longPct, level, released: (v) => (dir < 0 ? v <= level : v >= level) };
  }
  return null;
}

/**
 * One signal: taken at once, against held.
 * @returns {{ status: "MEASURED"|"UNMEASURABLE", reason?, immediate?, hold? }}
 *   hold.outcome: RELEASED | STOP_FIRST | TARGET_FIRST | NOT_RELEASED
 */
export function simulateHold(event, series, path, rule = holdRuleFor(event)) {
  const no = (reason) => ({ status: "UNMEASURABLE", reason });
  try {
    if (!rule) return no("no hold rule applies");
    const m0 = Number(event.minutes);
    if (!(m0 < HOLD_LAST_ENTRY_MINS - 1)) return no("signal too late in the day to hold");
    const now = simulateExitRules(event, series);
    if (now.status !== "MEASURED") return no(now.reason);
    const base = now.rules.BASELINE;
    const immediate = { pts: base.pts, exit: base.exit, reason: base.reason };

    const fut = new Map();
    (series?.m || []).forEach((m, i) => { if (Number(series.f?.[i]) > 0) fut.set(Number(m), Number(series.f[i])); });
    const cond = new Map();
    (path?.m || []).forEach((m, i) => { const v = finite(path[rule.col]?.[i]); if (v !== null) cond.set(Number(m), v); });
    const last = Math.min(m0 + HOLD_MAX_MINS, HOLD_LAST_ENTRY_MINS - 1);
    const { slFut, t1Fut } = now.entry;
    let end = last;
    let outcome = "NOT_RELEASED";
    for (let m = m0 + 1; m <= last; m++) {
      const p = fut.get(m);
      if (p !== undefined) {
        if (rule.dir > 0 ? p <= slFut : p >= slFut) { outcome = "STOP_FIRST"; end = m; break; }
        if (rule.dir > 0 ? p >= t1Fut : p <= t1Fut) { outcome = "TARGET_FIRST"; end = m; break; }
      }
      // Released only on a minute with both a reading and a futures price to enter at.
      if (p !== undefined && cond.has(m) && rule.released(cond.get(m))) { outcome = "RELEASED"; end = m; break; }
    }
    const label = `wait ${hhmm(m0 + 1)}–${hhmm(end)}`;
    for (const [src, name] of [[fut, "futures"], [cond, rule.col === "r" ? "PCR" : "long %"]]) {
      // netDiff: windowCoverage skips points that carry no value field at all.
      const c = windowCoverage([...src.keys()].map((minutes) => ({ minutes, netDiff: 0 })), m0 + 1, end, { label: `${name}, ${label}` });
      if (!c.ok) return no(c.text);
    }
    let hold = { outcome, at: hhmm(end), waitMins: end - m0, pts: 0 };
    if (outcome === "RELEASED") {
      const later = simulateExitRules({ ...event, minutes: end }, series);
      if (later.status !== "MEASURED") return no(`held entry: ${later.reason}`);
      const b = later.rules.BASELINE;
      hold = { ...hold, value: cond.get(end), entryFut: later.entry.fut, pts: b.pts, exit: b.exit, reason: b.reason };
    }
    return { status: "MEASURED", entryFut: now.entry.fut, immediate, hold, holdVsImmediate: r2(hold.pts - immediate.pts) };
  } catch (e) {
    return no("error");
  }
}

/** Every signal of one FINISHED scorecard day that a hold rule applies to (a live day returns []). */
export function evaluateDayHolds(doc) {
  if (!doc?.finalisedAt) return [];
  return (Array.isArray(doc.events) ? doc.events : []).flatMap((e) => {
    const rule = holdRuleFor(e);
    if (!rule) return [];
    return [{
      date: doc.date, id: e.id, time: e.time, rule: rule.key, grade: e.data?.grade || e.type, direction: e.direction,
      decision: e.data?.decision || null, at: rule.at, level: rule.level,
      result: simulateHold(e, doc.series, doc.flowPath, rule),
    }];
  });
}

/** Rolling summary per rule. A plain block is 0 points by definition. */
export function aggregateHolds(days, { minSample = HOLD_MIN_SAMPLE } = {}) {
  const rows = (Array.isArray(days) ? days : []).flatMap((d) => evaluateDayHolds(d));
  const rules = {};
  for (const { key, label } of HOLD_RULES) {
    const all = rows.filter((x) => x.rule === key);
    const m = all.filter((x) => x.result.status === "MEASURED");
    const sum = (f) => r2(m.reduce((a, x) => a + f(x.result), 0));
    const n = (o) => m.filter((x) => x.result.hold.outcome === o).length;
    rules[key] = {
      label, signals: all.length, measurable: m.length, unmeasurable: all.length - m.length,
      sessions: new Set(m.map((x) => x.date)).size, minSample, tooFewToJudge: m.length < minSample,
      immediatePts: sum((r) => r.immediate.pts), holdPts: sum((r) => r.hold.pts),
      released: n("RELEASED"), stopFirst: n("STOP_FIRST"), targetFirst: n("TARGET_FIRST"), notReleased: n("NOT_RELEASED"),
      holdBetter: m.filter((x) => x.result.holdVsImmediate > 0).length,
      holdWorse: m.filter((x) => x.result.holdVsImmediate < 0).length,
    };
  }
  return { shadow: true, note: "Measurement only. Futures index points; no signal is ever held or sent.", maxWaitMins: HOLD_MAX_MINS, rules, rows };
}
