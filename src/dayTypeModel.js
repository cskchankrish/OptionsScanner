/**
 * Day type and likely range for the rest of the session (13-Dec-2026, owner request).
 *
 * Coefficients come from research/day_type_study (1,219 full NIFTY sessions, Jan-2022 to 11-Dec-2026,
 * 5-minute bars, India VIX at the same minute). Checked walk-forward, training only on earlier years:
 *   - range: the 80% band held the whole rest of the day on 79-84% of days, the 50% band on 47-58%;
 *   - day type: readings of 60%+ ended as trend days 60-77% of the time, readings of 20% or less 7-24%
 *     (33% of all days are trend days);
 *   - expiry days are a little weaker: the 80% band held on 77% of them;
 *   - direction: after a move of half a VIX-day or more, the rest of the day went the same way only
 *     49-57% of the time. So the day type describes the DAY, it is not a call that the move goes on.
 *
 * DISPLAY ONLY. Pure: no I/O, no clock reads; returns a status instead of throwing.
 * sigma = price x VIX% / sqrt(252) (one VIX day). x = range so far / sigma, mv = |price - open| / sigma,
 * body = |price - open| / range so far.
 *   band half-width = sigma * exp(b0 + b1 ln x + q)
 *   P(trend day) = logistic(w . [1, mv, x, body]); trend day = the close is at least 0.6 of the day's
 *   range AND at least half a sigma away from the open.
 */
export const DAY_TYPE_MODEL = Object.freeze([
  { t: 585, band: [-0.2036, 0.3242], q50: -0.0062, q80: 0.4189, trend: [-1.1522, 1.4202, -0.3477, 0.5001], cont: 0.504 },
  { t: 615, band: [-0.3171, 0.3798], q50: -0.014, q80: 0.4224, trend: [-1.4972, 1.7433, -0.2118, 0.7459], cont: 0.536 },
  { t: 630, band: [-0.375, 0.3853], q50: -0.0165, q80: 0.4413, trend: [-1.746, 1.5378, -0.1051, 1.1754], cont: 0.52 },
  { t: 660, band: [-0.4447, 0.4119], q50: 0.0136, q80: 0.4654, trend: [-2.4216, 0.2564, 0.5135, 2.5314], cont: 0.531 },
  { t: 690, band: [-0.5194, 0.4317], q50: 0.013, q80: 0.445, trend: [-1.7958, 2.0827, -0.5069, 1.3335], cont: 0.548 },
  { t: 720, band: [-0.6027, 0.4435], q50: -0.0225, q80: 0.4562, trend: [-1.8138, 2.5961, -0.8124, 1.323], cont: 0.569 },
  { t: 750, band: [-0.6941, 0.4559], q50: -0.0015, q80: 0.4465, trend: [-2.299, 2.4012, -0.8394, 2.3306], cont: 0.566 },
  { t: 780, band: [-0.8061, 0.4104], q50: -0.0271, q80: 0.4335, trend: [-2.3919, 3.0236, -0.9779, 2.0941], cont: 0.531 },
  { t: 810, band: [-0.9272, 0.3673], q50: -0.016, q80: 0.441, trend: [-2.1952, 3.9285, -1.5566, 1.7993], cont: 0.529 },
  { t: 840, band: [-1.0782, 0.332], q50: -0.0296, q80: 0.4244, trend: [-3.0045, 3.2585, -1.1131, 3.0856], cont: 0.554 },
  { t: 870, band: [-1.2574, 0.3328], q50: -0.0418, q80: 0.4278, trend: [-3.1536, 3.7342, -1.529, 3.4295], cont: 0.492 },
]);
export const DAY_TYPE_FROM_MIN = 585; // 09:45, the first tested time
export const TREND_FROM_MIN = 615; // at 09:45 the odds were no better than a guess (60%+ readings: 2 of 8)
export const DAY_TYPE_TO_MIN = 885; // 14:45: last tested time is 14:30, whose slightly wider bands are used to the end
export const STRONG_MOVE = 0.5; // in VIX days
export const TREND_LIKELY = 0.6;
export const RANGE_LIKELY = 0.2;
export const TREND_BASE_RATE = 0.33;

const fin = (v) => (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : NaN);
const r1 = (v) => Math.round(v * 10) / 10;

const featuresOf = (price, open, high, low, vix) => {
  const sigma = (price * vix) / 100 / Math.sqrt(252);
  return {
    sigma,
    x: Math.min(4, Math.max(0.15, (high - low) / sigma)),
    mv: Math.min(4, Math.abs(price - open) / sigma),
    body: Math.abs(price - open) / (high - low),
  };
};

/** Between two tested times: a straight line between their two answers. */
function evalBetween(t, f) {
  const M = DAY_TYPE_MODEL;
  const hi = M.findIndex((m) => m.t >= t);
  if (hi === -1) return evalAt(M[M.length - 1], f);
  if (hi === 0 || M[hi].t === t) return evalAt(M[hi], f);
  const a = evalAt(M[hi - 1], f);
  const b = evalAt(M[hi], f);
  const w = (t - M[hi - 1].t) / (M[hi].t - M[hi - 1].t);
  return Object.fromEntries(Object.keys(a).map((k) => [k, a[k] + (b[k] - a[k]) * w]));
}

function evalAt(m, { sigma, x, mv, body }) {
  const base = m.band[0] + m.band[1] * Math.log(x);
  const z = m.trend[0] + m.trend[1] * mv + m.trend[2] * x + m.trend[3] * body;
  return { k50: sigma * Math.exp(base + m.q50), k80: sigma * Math.exp(base + m.q80), p: 1 / (1 + Math.exp(-z)), cont: m.cont };
}

/**
 * Trend-day odds (0-1) at any time from 09:45 to 14:45, without computeDayType's 10:15 start. The 10:00
 * day plan uses it (src/dayPlan.js): walk-forward on 972 days (2023-26), odds under 33% at 10:00 ended
 * as trend days 23% of the time, odds of 42% or more 50%, against 32% for any day.
 * @returns {number|null}
 */
export function trendOddsAt(t, { price, open, high, low, vix } = {}) {
  const P = fin(price), O = fin(open), V = fin(vix);
  if (!(t >= DAY_TYPE_FROM_MIN && t <= DAY_TYPE_TO_MIN) || !(P > 0) || !(O > 0) || !(V >= 5 && V <= 100)) return null;
  const h = Math.max(fin(high), P, O), l = Math.min(fin(low), P, O);
  if (!Number.isFinite(h) || !Number.isFinite(l) || !(h > l)) return null;
  return evalBetween(t, featuresOf(P, O, h, l, V)).p;
}

/**
 * @param {{ minutes, price, open, high, low, vix }} i  minutes = IST minutes since midnight; high and
 *   low are the day's so far; vix in percent
 * @returns {{ status: "OK", ... } | { status: "EARLY"|"LATE"|"NO_DATA", message }}
 */
export function computeDayType(i = {}) {
  const t = fin(i.minutes);
  const price = fin(i.price);
  const open = fin(i.open);
  const vix = fin(i.vix);
  if (t < DAY_TYPE_FROM_MIN) return { status: "EARLY", message: "Starts at 09:45, the first time of day that was tested." };
  if (t > DAY_TYPE_TO_MIN) return { status: "LATE", message: "Stops at 14:45: too little of the day is left." };
  if (!(t > 0) || !(price > 0) || !(open > 0)) return { status: "NO_DATA", message: "Waiting for today's open, high and low." };
  if (!(vix >= 5 && vix <= 100)) return { status: "NO_DATA", message: "Waiting for India VIX, which sets the size of the range." };
  const high = Math.max(fin(i.high), price, open);
  const low = Math.min(fin(i.low), price, open);
  if (!Number.isFinite(high) || !Number.isFinite(low) || !(high > low)) return { status: "NO_DATA", message: "Waiting for today's open, high and low." };

  const f = featuresOf(price, open, high, low, vix);
  const e = evalBetween(t, f);
  const sigma = f.sigma;
  const trendReady = t >= TREND_FROM_MIN;
  const type = !trendReady ? "EARLY" : e.p >= TREND_LIKELY ? "TREND" : e.p <= RANGE_LIKELY ? "RANGE" : "UNDECIDED";
  return {
    status: "OK",
    type,
    trendPct: trendReady ? Math.round(e.p * 100) : null,
    basePct: Math.round(TREND_BASE_RATE * 100),
    dir: price > open ? "UP" : price < open ? "DOWN" : "FLAT",
    strong: f.mv >= STRONG_MOVE, // the continuation figure was measured only after such moves
    continuePct: Math.round(e.cont * 100),
    price: r1(price),
    open: r1(open),
    high: r1(high),
    low: r1(low),
    vix: Math.round(vix * 100) / 100,
    band50: [Math.round(price - e.k50), Math.round(price + e.k50)],
    band80: [Math.round(price - e.k80), Math.round(price + e.k80)],
    movedPts: r1(price - open),
    rangePts: r1(high - low),
    vixDayPts: Math.round(sigma),
  };
}
