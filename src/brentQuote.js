/**
 * Brent crude in US dollars for the dashboard header (13-Dec-2026, owner request).
 *
 * The VM reads Brent from Upstox (nifty-algo live/brent_feed.py) and pushes it to POST /api/poll as
 * { brent: { v: 1, source, last, tradedAt, bars: [[ms, close], ...] } }. This module checks that and
 * turns it into the tile's quote. The dashboard itself never fetches a price from outside.
 *
 * Bars are 15-minute closes stamped at their start. Upstox follows the front-month contract and
 * moves to the next month a few business days before month end, which shows as a jump of 2 to 7%.
 *
 * DISPLAY ONLY. Pure: no I/O, no clock reads.
 */
const DAY = 86400000;
const BOUNDS = { min: 10, max: 400 };
const MAX_DAY_PCT = 30;
const MAX_BARS = 1200;
/** In a month's last weekdays, a jump this large (percent) between two bars is a change of contract. */
const ROLL_WEEKDAYS = 4;
const ROLL_STEP_PCT = 1.5;
/** A trade older than this means the market is shut (daily break, weekend) or the push has stopped. */
export const BRENT_QUIET_MS = 30 * 60 * 1000;
export const BRENT_KEY = "macro:brent";
export const BRENT_TTL_SEC = 8 * 86400;

const ok = (v) => typeof v === "number" && Number.isFinite(v) && v >= BOUNDS.min && v <= BOUNDS.max;
const r2 = (v) => (Number.isFinite(v) ? Number(v.toFixed(2)) : null);
const pct = (a, b) => ((a - b) / b) * 100;

const fmt = (timeZone) => new Intl.DateTimeFormat("en-GB", {
  timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const NY = fmt("America/New_York");
const LON = fmt("Europe/London");
const parts = (f, ms) => Object.fromEntries(f.formatToParts(new Date(ms)).map((p) => [p.type, Number(p.value)]));

/** Trading day (as a UTC midnight) a moment belongs to: a new one starts at 18:00 New York. */
function tradeDay(ms) {
  const p = parts(NY, ms);
  return Date.UTC(p.year, p.month - 1, p.day) + (p.hour >= 18 ? DAY : 0);
}

/**
 * Previous close: the price at the 19:30 London settlement of the latest earlier trading day.
 * A day without that bar counts by its last price if it traded into the London evening (Upstox's
 * history stops at 18:15 London on Fridays; half days); a holiday's few overnight bars are passed over.
 */
function settlementBefore(bars, day) {
  let seen = null;
  let fallback = null;
  for (let i = bars.length - 1; i >= 0; i -= 1) {
    const [ms, price] = bars[i];
    const d = tradeDay(ms);
    if (d >= day) continue;
    const evening = parts(NY, ms).hour >= 18; // the opening hours of trading day d
    const p = parts(LON, ms);
    const min = evening ? -1 : p.hour * 60 + p.minute;
    if (d !== seen) {
      if (fallback !== null) return fallback;
      seen = d;
      if (min >= 17 * 60) fallback = price;
    }
    if (min >= 19 * 60 && min <= 19 * 60 + 15) return price; // 19:15 closes at 19:30
  }
  return fallback;
}

/** Weekdays from this UTC date to the end of its month, itself included. */
function weekdaysLeft(ms) {
  const d = new Date(ms);
  const m = d.getUTCMonth();
  let n = 0;
  for (let t = Date.UTC(d.getUTCFullYear(), m, d.getUTCDate()); new Date(t).getUTCMonth() === m; t += DAY) {
    const w = new Date(t).getUTCDay();
    if (w !== 0 && w !== 6) n += 1;
  }
  return n;
}

/**
 * Only the bars of the contract quoted now: the path never runs across a change of contract.
 * Upstox changes it in the first minutes of a trading day (18:00-20:00 New York), so only a jump
 * there counts. Sunday evening is left out: a 2% gap after a weekend is ordinary news.
 */
function sameContract(bars) {
  for (let i = bars.length - 1; i > 0; i -= 1) {
    if (Math.abs(pct(bars[i][1], bars[i - 1][1])) < ROLL_STEP_PCT) continue;
    const day = tradeDay(bars[i][0]);
    const hour = parts(NY, bars[i][0]).hour;
    if (hour < 18 || hour >= 20 || new Date(day).getUTCDay() === 1 || weekdaysLeft(day) > ROLL_WEEKDAYS) continue;
    return { bars: bars.slice(i), rolledOn: day };
  }
  return { bars, rolledOn: null };
}

/**
 * The VM's push → the tile's quote, or null when it is not usable. Never throws.
 * @returns {{ source, last, prevClose, change, changePct, high, low, tradedAt, newContract, path, pathFrom, pathPct } | null}
 */
export function quoteFromPush(raw, nowMs) {
  try {
    if (!raw || raw.v !== 1 || !Array.isArray(raw.bars) || raw.bars.length > MAX_BARS) return null;
    const { last, tradedAt } = raw;
    if (!ok(last) || !Number.isFinite(tradedAt) || tradedAt > nowMs + 120000 || tradedAt < nowMs - 10 * DAY) return null;
    const byTime = new Map(raw.bars.filter((b) => Array.isArray(b) && Number.isFinite(b[0]) && b[0] <= tradedAt && ok(b[1])));
    const all = [...byTime].sort((a, b) => a[0] - b[0]);
    const day = tradeDay(tradedAt);
    const { bars, rolledOn } = sameContract(all);
    const newContract = rolledOn !== null && rolledOn === day;
    let prev = newContract ? null : settlementBefore(bars, day);
    if (prev !== null && Math.abs(pct(last, prev)) > MAX_DAY_PCT) prev = null;
    const today = bars.filter(([t]) => tradeDay(t) === day).map(([, v]) => v).concat(last);
    const from = bars.filter(([t]) => t >= tradedAt - 6 * DAY);
    const path = from.filter((_, i) => i % 2 === 0).map(([, v]) => r2(v)).concat(r2(last));
    const drawn = path.length > 2;
    return {
      source: String(raw.source || "").slice(0, 20),
      last: r2(last),
      prevClose: prev === null ? null : r2(prev),
      change: prev === null ? null : r2(last - prev),
      changePct: prev === null ? null : r2(pct(last, prev)),
      high: r2(Math.max(...today)),
      low: r2(Math.min(...today)),
      tradedAt,
      newContract,
      path: drawn ? path : [],
      pathFrom: drawn ? from[0][0] : null,
      pathPct: drawn ? r2(pct(last, from[0][1])) : null,
    };
  } catch (e) {
    return null;
  }
}

/** Stores the VM's push. An older trade never replaces a newer one. */
export async function ingestBrent(raw, { nowMs, get, set }) {
  const quote = quoteFromPush(raw, nowMs);
  if (!quote) return { ok: false, status: "BRENT_REJECTED", error: "not a usable Brent push" };
  const stored = await get(BRENT_KEY);
  if (Number(stored?.quote?.tradedAt) > quote.tradedAt) return { ok: true, status: "BRENT_NOT_NEWER" };
  if (!(await set(BRENT_KEY, { at: nowMs, quote }, BRENT_TTL_SEC))) {
    return { ok: false, status: "BRENT_FAILED", error: "Redis SET failed" };
  }
  return { ok: true, status: "BRENT_STORED", last: quote.last };
}
