/**
 * Brent crude in US dollars for the dashboard header (13-Dec-2026, owner request; it replaced the
 * MCX crude tile, which is in rupees and follows US WTI rather than Brent).
 *
 * Source: Yahoo's chart of one NYMEX Brent contract (e.g. BZG27.NYM), about 10 minutes delayed. Its
 * daily closes equal ICE Brent's front month. The generic symbol BZ=F is NOT used: it changes
 * contract without notice and glues their prices together, about $2 apart in Dec 2026.
 *
 * DISPLAY ONLY. Pure: no I/O, no clock reads.
 */
const MONTHS = "FGHJKMNQUVXZ";
const DAY = 86400000;
const BOUNDS = { min: 10, max: 400 };
const MAX_DAY_PCT = 30;
/** Yahoo's previous close is used only when it agrees (percent) with the settlement seen in the path. */
const PREV_AGREE_PCT = 0.4;
/** A trade older than this means the market is shut (daily break, weekend). Allows for the delay. */
export const BRENT_QUIET_MS = 45 * 60 * 1000;

const ok = (v) => typeof v === "number" && Number.isFinite(v) && v >= BOUNDS.min && v <= BOUNDS.max;
const r2 = (v) => (Number.isFinite(v) ? Number(v.toFixed(2)) : null);
const pct = (a, b) => ((a - b) / b) * 100;

/**
 * The front contract. Month M stops trading on the last business day of the second month before it
 * (a day earlier at New Year), so from the third-last weekday of a month the next one is shown.
 * @returns {{ symbol: string, label: string }} e.g. { symbol: "BZG27.NYM", label: "Feb 2027" }
 */
export function brentContract(nowMs) {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  let weekdaysLeft = 0; // from today to the month's end, today included
  for (let t = Date.UTC(y, m, d.getUTCDate()); new Date(t).getUTCMonth() === m; t += DAY) {
    const w = new Date(t).getUTCDay();
    if (w !== 0 && w !== 6) weekdaysLeft += 1;
  }
  const c = new Date(Date.UTC(y, m + (weekdaysLeft <= 3 ? 3 : 2), 1));
  return {
    symbol: `BZ${MONTHS[c.getUTCMonth()]}${String(c.getUTCFullYear()).slice(2)}.NYM`,
    label: c.toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" }),
  };
}

export const brentUrl = (symbol) =>
  `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=15m&range=5d`;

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
 * Price at the 19:30 London settlement of the latest trading day before `day`, or null when that
 * day has no trade in its last half hour (US holiday, half day): Yahoo's own figure is kept then.
 */
function settlementBefore(bars, day) {
  let prior = null;
  for (let i = bars.length - 1; i >= 0; i -= 1) {
    const [ms, price] = bars[i];
    const d = tradeDay(ms);
    if (d >= day) continue;
    if (prior === null) prior = d;
    if (d !== prior) return null;
    const p = parts(LON, ms);
    const min = p.hour * 60 + p.minute; // bars are stamped at their start: 19:15 closes at 19:30
    if (min >= 19 * 60 && min <= 19 * 60 + 15) return price;
  }
  return null;
}

/**
 * Yahoo chart answer → the tile's quote, or null when it is not a usable Brent price.
 * @returns {{ symbol, contract, last, prevClose, change, changePct, high, low, tradedAt, path, pathFrom, pathPct } | null}
 */
export function parseBrentChart(json, contract) {
  try {
    const r = json?.chart?.result?.[0];
    const m = r?.meta;
    if (!m || m.currency !== "USD" || (contract?.symbol && m.symbol !== contract.symbol)) return null;
    const last = m.regularMarketPrice;
    const tradedAt = Number(m.regularMarketTime) * 1000;
    if (!ok(last) || !(tradedAt > 1e12)) return null;
    const closes = r.indicators?.quote?.[0]?.close || [];
    const bars = (r.timestamp || []).map((t, i) => [t * 1000, closes[i]])
      .filter(([t, v]) => t > 1e12 && t <= tradedAt && ok(v));
    const seen = settlementBefore(bars, tradeDay(tradedAt));
    const given = ok(m.previousClose) ? m.previousClose : null;
    let prev = given;
    if (seen !== null && (given === null || Math.abs(pct(given, seen)) > PREV_AGREE_PCT)) prev = seen;
    if (prev !== null && Math.abs(pct(last, prev)) > MAX_DAY_PCT) prev = null;
    const path = bars.filter((_, i) => i % 2 === 0).map(([, v]) => r2(v));
    path.push(r2(last));
    return {
      symbol: String(m.symbol).slice(0, 20),
      contract: contract?.label || null,
      last: r2(last),
      prevClose: r2(prev ?? NaN),
      change: prev === null ? null : r2(last - prev),
      changePct: prev === null ? null : r2(pct(last, prev)),
      high: ok(m.regularMarketDayHigh) ? r2(m.regularMarketDayHigh) : null,
      low: ok(m.regularMarketDayLow) ? r2(m.regularMarketDayLow) : null,
      tradedAt,
      path: path.length > 2 ? path : [],
      pathFrom: path.length > 2 ? bars[0][0] : null,
      pathPct: path.length > 2 ? r2(pct(last, bars[0][1])) : null,
    };
  } catch (e) {
    return null;
  }
}
