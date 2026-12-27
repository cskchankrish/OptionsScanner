/**
 * Prevailing trend for the day (owner request, 27-Dec-2026): one reading that holds until an
 * important level breaks, instead of a label that flips with every new high or low. DISPLAY ONLY:
 * nothing reads it back; no Telegram, no decision, never sent to the Algo.
 *
 * Price reference: the opening range, Nifty spot 09:15-09:30. The trend is set by the first 5-minute
 * close more than 0.05% beyond one side and holds until a 5-minute close as far beyond the OTHER side
 * (the flip level). Back inside the range does not flip it. Positioning (futures OI vs the previous
 * close, and option flow since the open) only grades the reading; it never sets or flips it, because
 * the studies found it mostly restates price (option OI study 10-Dec, positioning study 13-Dec).
 *
 * Tested on 1,219 sessions (Jan-2022 to 11-Dec-2026, 5-minute bars, research/day_type_study raw data):
 *   - set on 96% of days, by 10:30 on 73%; about 0.28 changes a day (one every 3-4 days);
 *   - at 12:00 it matched the day's close against its open 78% of the time, but the REST of the day
 *     went its way only 55%: it describes the day, it is not a forecast.
 *
 * Pure: no I/O, no clock reads (pass nowMins for a live view). Ticks are the dashboard's 1-minute
 * timeline ({ minutes, spot, synthetic? }). The opening range is NSE's official day high and low as
 * they stood at 09:30 (stepOpeningRange, saved by the server), as in the research's 5-minute bars; the
 * 1-minute readings miss the opening print and quick spikes (24-Dec: official high 25,496 at the open,
 * highest reading 25,465), so they are only the fallback when the official range was not saved.
 */
export const OR_FROM = 555; // 09:15
export const OR_TO = 570; // 09:30 (exclusive)
export const OR_CAPTURE_LATEST = 572; // 09:32: an official high/low read later can include prices after 09:30
export const BAR_MINS = 5;
export const BREAK_BUFFER = 0.0005; // 0.05% of price, about 13 points at 25,500
export const CASH_CLOSE = 930; // 15:30: later readings are the closing auction, not continuous trading
const MIN_OR_TICKS = 8; // of the 15 one-minute readings
const MAX_FIRST_TICK = 557; // the range must start by 09:17

export const BIAS_TESTED = Object.freeze({ sessions: 1219, setPct: 96, setBy1030Pct: 73, changesPerDay: 0.28, dayAgreePct: 78, restAgreePct: 55 });

const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const r1 = (v) => Math.round(v * 10) / 10;

const QUADRANT_WORDS = {
  LONG_BUILDUP: "long build-up",
  SHORT_BUILDUP: "short build-up",
  SHORT_COVERING: "short covering",
  LONG_UNWINDING: "long unwinding",
};
const FUT_SIDE = { LONG_BUILDUP: "BULLISH", SHORT_COVERING: "BULLISH", SHORT_BUILDUP: "BEARISH", LONG_UNWINDING: "BEARISH" };

/**
 * Grades a trend against positioning. quadrant: the futures quadrant for the day (vs the previous
 * close); lean: option flow since the open ("LONG" | "SHORT" | "BALANCED").
 * @returns {{ verdict: "AGREES"|"MIXED"|"DISAGREES"|"UNKNOWN", futures, options, text }}
 */
export function gradePositioning(bias, quadrant, lean) {
  const want = bias === "BULLISH" ? 1 : bias === "BEARISH" ? -1 : 0;
  const futSide = FUT_SIDE[quadrant] || null;
  const fut = futSide ? (futSide === "BULLISH" ? 1 : -1) : 0;
  const opt = lean === "LONG" ? 1 : lean === "SHORT" ? -1 : 0;
  const parts = [];
  parts.push(QUADRANT_WORDS[quadrant] ? `futures ${QUADRANT_WORDS[quadrant]} vs yesterday` : quadrant && quadrant !== "UNAVAILABLE" ? "futures: no clear build-up" : "futures not available");
  // lean is directional (src/optionPositioning.js): calls bought and puts written count as long.
  parts.push(lean === "LONG" ? "option flow since the open leans bullish" : lean === "SHORT" ? "option flow since the open leans bearish" : lean === "BALANCED" ? "option flow since the open is balanced" : "option flow not available");
  const base = { futures: quadrant || null, options: lean || null, text: parts.join("; ") };
  if (!want || (!quadrant && !lean) || quadrant === "UNAVAILABLE" && !lean) return { verdict: "UNKNOWN", ...base };
  const votes = [fut * want, opt * want];
  const agree = votes.filter((v) => v > 0).length;
  const against = votes.filter((v) => v < 0).length;
  const verdict = agree && !against ? "AGREES" : against && !agree ? "DISAGREES" : agree && against ? "MIXED" : "NEUTRAL";
  return { verdict, ...base };
}

/**
 * Server side, once a day: NSE's official day high and low as they stood at 09:30 = the opening range.
 * Kept in the positioning document like the 10:00 range (api/nifty-oi.js buildPositioning). Pure.
 * spot: Nifty now; it must sit inside the high and low, which keeps a stale quote out.
 * @returns {{ status: "OK", date, at, high, low, open } | { status: "EARLY"|"MISSED" }}
 */
export function stepOpeningRange({ saved, date, minutes, spot, high, low, open } = {}) {
  if (saved?.status === "OK" && saved.date === date) return saved;
  if (!(minutes >= OR_TO)) return { status: "EARLY" };
  if (minutes > OR_CAPTURE_LATEST) return { status: "MISSED" };
  const h = Number(high), l = Number(low), s = Number(spot), o = Number(open);
  const tol = s * 0.001;
  if (!(h > 0 && l > 0 && s > 0 && h >= l && s >= l - tol && s <= h + tol && h - l <= s * 0.04)) return { status: "EARLY" };
  return { status: "OK", date, at: hhmm(minutes), high: r1(h), low: r1(l), open: o > 0 ? r1(o) : null };
}

/** The saved official range, when it is usable next to the readings; else null. */
function usableOfficial(official, readHi, readLo) {
  if (!official || official.status !== "OK") return null;
  const h = Number(official.high), l = Number(official.low);
  if (!(h > 0 && l > 0 && h >= l)) return null;
  // The readings were taken inside the official high and low; allow a point for rounding.
  if (readHi !== null && (readHi > h + 1 || readLo < l - 1)) return null;
  return { high: h, low: l };
}

/**
 * @param {{ timeline: Array<{minutes, spot, synthetic?}>, nowMins?: number, quadrant?: string, lean?: string,
 *   official?: { status, high, low } }} i  official: the saved 09:30 range (stepOpeningRange)
 * @returns {{ status: "OK"|"FORMING"|"INSUFFICIENT_DATA"|"NO_DATA", ... }}
 */
export function computeDayBias({ timeline, nowMins = null, quadrant = null, lean = null, official = null } = {}) {
  const byMin = new Map();
  for (const p of Array.isArray(timeline) ? timeline : []) {
    if (!p || p.synthetic === true) continue;
    const m = Number(p.minutes), s = Number(p.spot);
    if (!Number.isInteger(m) || !(s > 0) || m < OR_FROM || m > CASH_CLOSE) continue;
    byMin.set(m, s); // a later reading of the same minute wins
  }
  const ticks = [...byMin.entries()].map(([m, s]) => ({ m, s })).sort((a, b) => a.m - b.m);
  if (!ticks.length) return { status: "NO_DATA", message: "Waiting for today's first prices." };
  const last = ticks[ticks.length - 1];
  const orTicks = ticks.filter((t) => t.m < OR_TO);
  const readHi = orTicks.length ? Math.max(...orTicks.map((t) => t.s)) : null;
  const readLo = orTicks.length ? Math.min(...orTicks.map((t) => t.s)) : null;
  const off = usableOfficial(official, readHi, readLo);
  const span = { from: hhmm(OR_FROM), to: hhmm(OR_TO) };
  const range = off ? { ...off, ...span, source: "official" } : orTicks.length ? { high: readHi, low: readLo, ...span, source: "readings" } : null;
  const now = { price: r1(last.s), time: hhmm(last.m) };
  const live = Number.isFinite(nowMins) ? nowMins : null;
  if (last.m < OR_TO && (live === null || live < OR_TO)) {
    return { status: "FORMING", range: range && { ...range, high: r1(range.high), low: r1(range.low) }, ...now, message: "The opening range (09:15–09:30) is still forming." };
  }
  if (!range || (!off && (orTicks.length < MIN_OR_TICKS || orTicks[0].m > MAX_FIRST_TICK))) {
    return { status: "INSUFFICIENT_DATA", ...now, message: "The opening range (09:15–09:30) was not recorded fully today, so no prevailing trend is set." };
  }
  // 5-minute closes from 09:30: the last reading inside each bar; a bar counts once a later reading
  // exists (or, live, once its end has passed).
  const bars = [];
  for (let b = OR_TO; b < CASH_CLOSE; b += BAR_MINS) {
    const inBar = ticks.filter((t) => t.m >= b && t.m < b + BAR_MINS);
    if (!inBar.length) continue;
    const done = ticks.some((t) => t.m >= b + BAR_MINS) || (live !== null && live >= b + BAR_MINS) || b + BAR_MINS >= CASH_CLOSE && last.m >= CASH_CLOSE - 1;
    if (!done) break;
    bars.push({ end: b + BAR_MINS, close: inBar[inBar.length - 1].s });
  }
  let bias = null, since = null;
  const changes = [];
  for (const bar of bars) {
    const buf = bar.close * BREAK_BUFFER;
    let next = null;
    if (bar.close > range.high + buf) next = "BULLISH";
    else if (bar.close < range.low - buf) next = "BEARISH";
    if (next && next !== bias) {
      changes.push({ at: hhmm(bar.end), minutes: bar.end, to: next, price: r1(bar.close) });
      bias = next;
      since = bar.end;
    }
  }
  const buf = last.s * BREAK_BUFFER;
  const up = Math.round(range.high + buf), down = Math.round(range.low - buf);
  const out = {
    status: "OK",
    bias,
    since: since === null ? null : hhmm(since),
    ...now,
    range: { ...range, high: r1(range.high), low: r1(range.low) },
    levels: { up, down }, // a 5-minute close beyond these sets or flips the trend
    flipLevel: bias === "BEARISH" ? up : bias === "BULLISH" ? down : null,
    inside: last.s >= range.low && last.s <= range.high,
    changes,
    positioning: gradePositioning(bias, quadrant, lean),
  };
  out.message = describe(out);
  return out;
}

function describe(o) {
  const n = (v) => Math.round(v).toLocaleString("en-IN");
  const rng = `${n(o.range.low)}–${n(o.range.high)}`;
  if (!o.bias) return `No clear trend yet: Nifty is inside or near the opening range ${rng}. A 5-minute close above ${n(o.levels.up)} sets it bullish, below ${n(o.levels.down)} bearish.`;
  const word = o.bias === "BEARISH" ? "below" : "above";
  const other = o.bias === "BEARISH" ? "above" : "below";
  const back = o.inside ? " Price is back inside the opening range, but the trend holds." : "";
  return `Likely ${o.bias.toLowerCase()} since ${o.since}: a 5-minute close ${word} the opening range ${rng}.${back} It holds until a 5-minute close ${other} ${n(o.flipLevel)}.`;
}

/** How a Turn Tracker reading relates to the prevailing trend (display text), or null. */
export function turnRelation(bias, tracker) {
  if (!bias?.bias || !tracker || tracker.status !== "OK" || !tracker.stage || tracker.stage === "NO_TURN" || !tracker.direction) return null;
  return tracker.direction === bias.bias
    ? "in the direction of the prevailing trend"
    : `a counter-move against the ${bias.bias.toLowerCase()} trend; the trend holds unless ${Math.round(bias.flipLevel).toLocaleString("en-IN")} breaks`;
}
