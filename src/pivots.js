/**
 * Weekly and monthly pivot in the day view (owner 28-Dec-2026): (high + low + close) / 3 of last week and last
 * month, as on TradingView. The VM works them out once a day from Upstox daily candles. DISPLAY ONLY: a pivot
 * never changes the headline, the plan or an alert's decision.
 *
 * Owner's rule: the first test of a weekly or monthly pivot turns price back. Tested on 1-minute Nifty data,
 * January 2022 to 24-Dec-2026, against levels 0.25% to 1% away from the pivot. "Back" = 0.2% back before 0.2%
 * through, same session, after coming from at least 0.15% away:
 *   - weekly, 140 first tests: 48% back, other levels 45%. Reached from above (a bounce) 41% against 46%;
 *     reached from below (a rejection) 55% against 43%.
 *   - monthly, 39 first tests: 53% back, other levels 50%.
 *   - 19 years of daily candles: the day closed back on its side 44% of the time (weekly) and 50% (monthly),
 *     other levels 43% and 46%.
 *   - the day view pointing at an untested pivot within 0.35%: the rest of the day went its way 45% of the time
 *     (42 cases) against 54% with nothing near (659). The one lead worth showing; not proven.
 * Pure: no I/O, no clock reads.
 */
export const NEAR = 0.0035; // of price, about 90 points at 25,300
export const AT_LEVEL = 0.001; // a pivot this close to a headline level is named next to it
const TOUCH = 0.0002; // coming within 0.02%, about 5 points, counts as a test
export const PIVOT_TESTED = Object.freeze({
  week: { n: 140, below: 41, belowOther: 46, above: 55, aboveOther: 43 }, month: { n: 39, back: 53, other: 50 }, ahead: 45, clear: 54, aheadCases: 42,
});

const pos = (v) => (v !== null && v !== undefined && v !== "" && Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : null);
const n0 = (v) => Math.round(v).toLocaleString("en-IN");

/**
 * The VM's block (high and low of the week and month before today) and today's official high and low →
 * { date, week: { p, tested, today }, month: { ... } }, or null. today: tested, and today for the first time.
 */
export function normalizePivots(raw, { high, low, last } = {}) {
  if (!raw || typeof raw !== "object" || !/^\d{4}-\d{2}-\d{2}$/.test(String(raw.date || ""))) return null;
  const out = { date: raw.date };
  for (const k of ["week", "month"]) {
    const p = pos(raw[k]?.p);
    if (p === null || !(pos(last) > 0) || Math.abs(p / last - 1) > 0.25) continue; // not a Nifty level
    const reached = (his, los) => {
      const hi = Math.max(...his.map(pos).filter(Boolean)), lo = Math.min(...los.map(pos).filter(Boolean));
      return lo * (1 - TOUCH) <= p && p <= hi * (1 + TOUCH);
    };
    const before = reached([raw[k].hi], [raw[k].lo]), tested = before || reached([raw[k].hi, high], [raw[k].lo, low]);
    out[k] = { p: Math.round(p * 100) / 100, tested, today: tested && !before };
  }
  return out.week || out.month ? out : null;
}

/**
 * The pivots as the day view shows them, nearest first. side: the headline's direction (1, -1, 0 ranging).
 * near: within 0.35% of price, and not tested yet or today for the first time; ahead: near, not tested yet,
 * and the headline points at it.
 */
export function readPivots(pivots, { price, side = 0, date = null } = {}) {
  if (!pivots || !(pos(price) > 0) || (date && pivots.date !== date)) return [];
  return ["week", "month"].filter((k) => pos(pivots[k]?.p)).map((k) => {
    const { p, tested, today } = pivots[k];
    const where = p >= price ? "above" : "below";
    const near = (!tested || Boolean(today)) && Math.abs(p - price) <= price * NEAR;
    return { k, name: k === "week" ? "weekly pivot" : "monthly pivot", p, tested: Boolean(tested), today: Boolean(today), where, away: Math.round(Math.abs(p - price)), near, ahead: near && !tested && side !== 0 && side === (where === "above" ? 1 : -1) };
  }).sort((a, b) => a.away - b.away);
}

/** "Weekly pivot 25,170 is 30 points below and has not been tested this week." */
export function pivotText(x) {
  const at = `${x.name[0].toUpperCase()}${x.name.slice(1)} ${n0(x.p)} is ${x.away} points ${x.where}`;
  return x.today ? `${at}. Today is its first test this ${x.k}.` : `${at} and has not been tested this ${x.k}.`;
}

/** What the tests say about this one, in one sentence. */
export function pivotOdds(x) {
  const t = PIVOT_TESTED;
  const first = x.k === "month" ? `First tests turned price back ${t.month.back}% of the time (${t.month.n} cases)`
    : x.where === "below" ? `First tests from above bounced ${t.week.below}% of the time (other levels ${t.week.belowOther}%)`
      : `First tests from below were turned back ${t.week.above}% of the time (other levels ${t.week.aboveOther}%)`;
  return x.ahead ? `${first}. With one this close ahead the day view worked out ${t.ahead}% of the time, against ${t.clear}% without (${t.aheadCases} cases).` : `${first}.`;
}

/** The pivot sitting on a headline level, as a short note, or "". */
export function pivotAtLevel(list, level) {
  const x = (list || []).find((y) => Math.abs(y.p - level) <= level * AT_LEVEL);
  return x ? `${x.name} ${n0(x.p)} is here${x.tested ? "" : ", not tested yet"}` : "";
}
