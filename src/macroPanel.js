/**
 * Crude oil + USDINR context panel (8-Dec-2026, owner request).
 * Since 13-Dec-2026 the header shows Brent in dollars (src/brentQuote.js) instead of MCX crude in
 * rupees. The MCX price is still pushed and stored on each tick, but is no longer displayed.
 *
 * The VM adds `macro` to its minute bundle (nifty-algo live/chain_collector.py): the Upstox quote
 * of the active MCX crude-oil future and the active NSE USDINR future. This module turns that into
 * the numbers the dashboard header shows, and into two fields on each timeline tick so the day's
 * path can be drawn.
 *
 * DISPLAY ONLY. Nothing here feeds a grade, a veto, a signal or an order. The "tailwind / headwind"
 * wording is the textbook reading (cheaper crude and a firmer rupee are usually counted as helpful
 * for Indian equities); it has not been tested against Nifty in this project.
 *
 * Pure: no I/O, no clock reads. Every function returns null / {} rather than throwing, so a bad
 * macro block can never fail a push.
 */

import { BRENT_QUIET_MS } from "./brentQuote.js";

/** Sanity bands: a value outside these is a bad quote, not a price. */
export const MACRO_BOUNDS = {
  crude: { min: 500, max: 50000 }, // MCX crude, rupees per barrel
  usdinr: { min: 40, max: 200 },
};
/** Daily move (percent vs previous close) below which a name is called flat. */
export const MACRO_FLAT_PCT = { crude: 0.25, usdinr: 0.05 };
/** A daily move larger than this (percent) is a bad previous close (a contract that did not trade), not a move. */
export const MACRO_MAX_DAY_PCT = { crude: 25, usdinr: 5 };
const NAMES = ["crude", "usdinr"];

const fin = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  if (typeof v !== "string" || v.trim() === "") return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};
const round = (v, dp) => (Number.isFinite(v) ? Number(v.toFixed(dp)) : null);
const inBand = (name, v) => Number.isFinite(v) && v >= MACRO_BOUNDS[name].min && v <= MACRO_BOUNDS[name].max;
const pct = (now, base) => (Number.isFinite(now) && base > 0 ? ((now - base) / base) * 100 : NaN);

function normalizeOne(name, q) {
  if (!q || typeof q !== "object") return null;
  const last = fin(q.last_price);
  if (!inBand(name, last)) return null;
  const dp = name === "usdinr" ? 4 : 2;
  const netChange = fin(q.net_change);
  // Upstox: net_change = last − previous close. ohlc.close is NOT the previous close intraday.
  const prevRaw = Number.isFinite(netChange) ? last - netChange : NaN;
  const prevClose = inBand(name, prevRaw) && Math.abs(pct(last, prevRaw)) <= MACRO_MAX_DAY_PCT[name] ? prevRaw : NaN;
  const open = fin(q.ohlc?.open);
  const high = fin(q.ohlc?.high);
  const low = fin(q.ohlc?.low);
  const tradedAt = fin(q.last_trade_time);
  return {
    symbol: typeof q.symbol === "string" ? q.symbol.slice(0, 40) : null,
    expiry: /^\d{4}-\d{2}-\d{2}$/.test(String(q.expiry || "")) ? String(q.expiry) : null,
    last: round(last, dp),
    prevClose: round(prevClose, dp),
    change: Number.isFinite(prevClose) ? round(last - prevClose, dp) : null,
    changePct: round(pct(last, prevClose), 2),
    open: inBand(name, open) ? round(open, dp) : null,
    high: inBand(name, high) ? round(high, dp) : null,
    low: inBand(name, low) ? round(low, dp) : null,
    sinceOpenPct: inBand(name, open) ? round(pct(last, open), 2) : null,
    tradedAt: tradedAt > 1e12 ? Math.round(tradedAt) : null,
  };
}

/** Raw `macro` block of the VM bundle → { crude?, usdinr? } or null when nothing usable. */
export function normalizeMacro(raw) {
  try {
    if (!raw || typeof raw !== "object") return null;
    const out = {};
    for (const name of NAMES) {
      const one = normalizeOne(name, raw[name]);
      if (one) out[name] = one;
    }
    return Object.keys(out).length ? out : null;
  } catch (e) {
    return null;
  }
}

/**
 * The fields a timeline tick carries: { crude: 7608, crudeExp: "2026-12-18", usdinr: 92.79,
 * usdinrExp: "2026-12-29" } (absent when unknown). The expiry says which contract the price is
 * from, so a path never runs across a change of contract.
 */
export function macroTickFields(macro) {
  const out = {};
  if (!macro || typeof macro !== "object") return out;
  for (const name of NAMES) {
    const v = fin(macro[name]?.last);
    if (!inBand(name, v)) continue;
    out[name] = v;
    if (macro[name].expiry) out[`${name}Exp`] = String(macro[name].expiry);
  }
  return out;
}

/** Quote older than this (vs the snapshot time) = the contract is not trading right now. */
export const MACRO_QUIET_MS = 15 * 60 * 1000;
/** Snapshot younger than this is shown as live. */
export const MACRO_LIVE_MS = 3 * 60 * 1000;
const istDay = (ms) => new Date(ms + 330 * 60000).toISOString().slice(0, 10);

/**
 * How current the panel is, for the header label. Pure: both times are passed in.
 * @returns {{ state: "LIVE"|"TODAY"|"OLD"|"UNKNOWN", ageMin: number|null, day: string|null }}
 */
export function macroFreshness(asOfMs, nowMs) {
  const a = Number(asOfMs);
  const n = Number(nowMs);
  if (!(a > 0) || !(n > 0)) return { state: "UNKNOWN", ageMin: null, day: null };
  const ageMin = Math.max(0, Math.round((n - a) / 60000));
  const day = istDay(a);
  if (day !== istDay(n)) return { state: "OLD", ageMin, day };
  return { state: n - a <= MACRO_LIVE_MS ? "LIVE" : "TODAY", ageMin, day };
}

const dirOf = (name, changePct) => {
  if (!Number.isFinite(changePct)) return null;
  if (Math.abs(changePct) < MACRO_FLAT_PCT[name]) return "FLAT";
  return changePct > 0 ? "UP" : "DOWN";
};

/**
 * The plain reading of the two daily moves. Textbook mapping, untested here:
 * crude (Brent) DOWN / USDINR DOWN (rupee firmer) = supportive; UP = pressure.
 * @returns {{ tone, crudeDir, usdinrDir, text } | null}
 */
export function macroRead(macro) {
  if (!macro || typeof macro !== "object") return null;
  const crudeDir = dirOf("crude", fin(macro.crude?.changePct));
  const usdinrDir = dirOf("usdinr", fin(macro.usdinr?.changePct));
  if (!crudeDir && !usdinrDir) return null;
  const score = (d) => (d === "DOWN" ? 1 : d === "UP" ? -1 : 0);
  const s = [crudeDir, usdinrDir].filter(Boolean).map(score);
  const plus = s.filter((x) => x > 0).length;
  const minus = s.filter((x) => x < 0).length;
  let tone = "FLAT";
  if (plus && minus) tone = "MIXED";
  else if (plus) tone = plus === 2 ? "TAILWIND" : "MILD_TAILWIND";
  else if (minus) tone = minus === 2 ? "HEADWIND" : "MILD_HEADWIND";
  const crudeTxt = { DOWN: "Brent falling", UP: "Brent rising", FLAT: "Brent flat" }[crudeDir] || null;
  const inrTxt = { DOWN: "rupee firmer", UP: "rupee weaker", FLAT: "rupee flat" }[usdinrDir] || null;
  return { tone, crudeDir, usdinrDir, text: [crudeTxt, inrTxt].filter(Boolean).join(" · ") };
}

/**
 * Per-minute path of each name (and Nifty spot) from the timeline ticks.
 * @returns {{ crude: number[][], usdinr: number[][], nifty: number[][] }} each [minutes, price]
 */
export function macroSeries(timeline) {
  const out = { crude: [], usdinr: [], nifty: [] };
  const lastExp = {};
  if (!Array.isArray(timeline)) return out;
  for (const pt of timeline) {
    if (!pt || !Number.isFinite(Number(pt.minutes))) continue;
    const m = Number(pt.minutes);
    for (const name of NAMES) {
      const v = fin(pt[name]);
      if (!inBand(name, v)) continue;
      // A different contract from here on: its price level differs, so the path starts again.
      const exp = pt[`${name}Exp`] || null;
      if (exp && lastExp[name] && exp !== lastExp[name]) out[name] = [];
      if (exp) lastExp[name] = exp;
      out[name].push([m, v]);
    }
    const sp = fin(pt.spot);
    if (sp > 0) out.nifty.push([m, sp]);
  }
  return out;
}

/** Percent move from the first to the last point of a series; null with fewer than two points. */
export function seriesMovePct(series) {
  if (!Array.isArray(series) || series.length < 2) return null;
  return round(pct(series[series.length - 1][1], series[0][1]), 2);
}

/**
 * The light answer of GET /api/nifty-oi?macro=1, built from the stored snapshot.
 * Brent trades nearly round the clock, so it is dated by its own last trade, not by the snapshot.
 * @param {object|null} snapshot the stored Nifty snapshot (rupee, Nifty path)
 * @param {object|null} brent    the stored quote (src/brentQuote.js)
 * @returns {{ brent, macro, read, series, sessionPct, since, asOf } | null} null when there is neither
 */
export function buildMacroView(snapshot, brent = null, nowMs = NaN) {
  try {
    const usdinr = snapshot?.macro?.usdinr || null;
    const oil = brent && Number.isFinite(brent.last) ? brent : null;
    if (!usdinr && !oil) return null;
    const macro = snapshot?.macro || {};
    const all = macroSeries(snapshot?.intradayTimeline);
    // Nifty only over the minutes that also carry a rupee price, so the two moves are comparable.
    const firstMacroMin = all.usdinr[0]?.[0] ?? Infinity;
    const nifty = all.nifty.filter((p) => p[0] >= firstMacroMin);
    const series = { usdinr: all.usdinr, nifty };
    const asOf = Number(macro.at) > 0 ? Number(macro.at) : Number(snapshot?.snapshotAt) > 0 ? Number(snapshot.snapshotAt) : null;
    // A rupee future whose last trade is well behind the snapshot is not trading now: it is shown
    // as such and left out of the reading (it would otherwise call a direction from an old price).
    const quiet = usdinr && asOf > 0 && usdinr.tradedAt > 0 && asOf - usdinr.tradedAt > MACRO_QUIET_MS;
    // The reading is about one moment: Brent joins it only when traded around the snapshot time.
    const together = oil && asOf > 0 && Math.abs(asOf - oil.tradedAt) <= BRENT_QUIET_MS;
    return {
      brent: oil ? { ...oil, ...(nowMs - oil.tradedAt > BRENT_QUIET_MS ? { quiet: true } : {}) } : null,
      macro: usdinr ? { usdinr: quiet ? { ...usdinr, quiet: true } : usdinr } : {},
      read: macroRead({ ...(together ? { crude: oil } : {}), ...(usdinr && !quiet ? { usdinr } : {}) }),
      series,
      sessionPct: { usdinr: seriesMovePct(series.usdinr), nifty: seriesMovePct(series.nifty) },
      // First minute (IST minutes of day) each move above is measured from; null when no path.
      since: { usdinr: series.usdinr[0]?.[0] ?? null, nifty: series.nifty[0]?.[0] ?? null },
      asOf,
    };
  } catch (e) {
    return null;
  }
}
