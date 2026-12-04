/**
 * src/upstoxBackfill.js — rebuild minutes the scanner missed from Upstox 1-minute candles (4-Dec-2026).
 *
 * When the scanner was blind (NSE refusing Vercel), the VM tool live/chain_backfill.py fetches, for
 * the near expiry, every strike's 1-minute OI candles, plus the NIFTY index and the near / next
 * futures, and POSTs them once. This module turns that into one NSE-shaped reading per minute (the
 * same shapes the live path reads: option-chain-v3 rows and liveEquity-derivatives futures rows), so
 * the scanner computes each past minute's tick with its own unchanged formulas.
 *
 * Per minute M the reading is "as of M:00": the last candle that had CLOSED by then (start <= M-1),
 * which is what a live poll a few seconds into minute M would have seen. The session's first minute
 * has no closed candle yet and uses the first one. An option strike with no trade yet today keeps its
 * previous-day OI (no change). A minute without both near and next futures is skipped (no tick).
 *
 * What candles cannot give: implied volatility (not used by any tick field) and the next expiry's
 * corridor on an expiry-day afternoon (nextPutWriting / nextCallWriting are left out).
 *
 * Raw input (the VM's POST body field `upstoxBackfill`):
 *   { v: 1, date: "YYYY-MM-DD", fetchedAt, lotSize, expiry: "YYYY-MM-DD", fromMin, toMin,
 *     index:   [[minuteOfDayIst, close], ...],
 *     strikes: [{ strike, ce: { prevOi, oi: [[min, oi], ...] }, pe: { ... } }, ...],
 *     futures: [{ expiry, lotSize, prevClose, candles: [[min, close, oi, volume], ...] }, ...] }
 *   OI and volume are as Upstox sends them (shares); the unit is detected, never assumed.
 */
import { detectOiUnit, isoToNseExpiry } from "./upstoxBundle.js";
import { fnoCloseMinsFor } from "./sessionClock.js";

export const BACKFILL_VERSION = 1;
export const MIN_BACKFILL_STRIKES = 10;
export const MAX_BACKFILL_STRIKES = 150;
const MAX_SERIES_POINTS = 420;
/** Largest share of legs near spot (±550 at the first minute) that may lack previous-day OI. */
export const MAX_MISSING_PREV_SHARE = 0.1;
/** Expiry day: from 14:00 the live view measures the NEXT expiry, which candles do not rebuild. */
const EXPIRY_DAY_ROLL_MIN = 14 * 60;

const num = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  if (typeof v !== "string" || v.trim() === "") return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};

function istIso(ms) {
  const d = new Date(ms + 330 * 60000);
  return d.toISOString().slice(0, 10);
}

function istMinutes(ms) {
  const d = new Date(ms + 330 * 60000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/** Sorted [[min, ...values]] with finite minutes, last entry per minute kept. */
function series(rows) {
  const byMin = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!Array.isArray(r)) continue;
    const m = num(r[0]);
    const v = r.map(num);
    // A point without a value (null OI / price) is dropped, never read as 0 or as "no trade yet".
    if (Number.isInteger(m) && m >= 0 && m < 1440 && Number.isFinite(v[1])) byMin.set(m, v);
  }
  return [...byMin.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
}

/** The entry as of minute M: the last one starting at or before M-1, else (first minute) at or before M. */
function asOf(s, m) {
  let hit = null;
  for (const e of s) {
    if (e[0] <= m - 1) hit = e;
    else break;
  }
  if (hit) return hit;
  return s.length && s[0][0] <= m ? s[0] : null;
}

/**
 * @returns {{ ok: true, minutes: Array<{ minutes, spot, records, futures }>, meta } | { ok: false, error }}
 *   records = option-chain-v3 `records.data` rows; futures = liveEquity-derivatives `{ data }`.
 */
export function convertUpstoxBackfill(raw, { nowMs } = {}) {
  const fail = (error) => ({ ok: false, error });
  if (!raw || typeof raw !== "object") return fail("backfill missing");
  if (Number(raw.v) !== BACKFILL_VERSION) return fail(`unsupported backfill version ${raw.v}`);
  if (!Number.isFinite(nowMs)) return fail("nowMs required");
  const todayIso = istIso(nowMs);
  if (String(raw.date || "") !== todayIso) return fail(`backfill is for ${raw.date}, not today (${todayIso})`);
  const lotSize = num(raw.lotSize);
  if (!(lotSize > 1)) return fail("lotSize missing");
  const expiryIso = String(raw.expiry || "");
  const expiry = isoToNseExpiry(expiryIso);
  if (!expiry || expiryIso < todayIso) return fail("near expiry missing or past");

  const index = series(raw.index).filter((e) => e[1] > 0);
  if (index.length === 0) return fail("no index candles");

  if (Array.isArray(raw.strikes) && raw.strikes.length > MAX_BACKFILL_STRIKES) return fail(`${raw.strikes.length} strikes (limit ${MAX_BACKFILL_STRIKES})`);
  const tooLong = (a) => Array.isArray(a) && a.length > MAX_SERIES_POINTS;
  if (tooLong(raw.index) || (raw.strikes || []).some((s) => tooLong(s?.ce?.oi) || tooLong(s?.pe?.oi)) ||
    (raw.futures || []).some((f) => tooLong(f?.candles))) return fail(`a series has more than ${MAX_SERIES_POINTS} points`);
  const strikes = (Array.isArray(raw.strikes) ? raw.strikes : [])
    .map((s) => ({
      strike: num(s?.strike),
      ce: { prev: num(s?.ce?.prevOi), oi: series(s?.ce?.oi) },
      pe: { prev: num(s?.pe?.prevOi), oi: series(s?.pe?.oi) },
    }))
    .filter((s) => s.strike > 0)
    .sort((a, b) => a.strike - b.strike);
  if (strikes.length < MIN_BACKFILL_STRIKES) return fail(`${strikes.length} strikes (need ${MIN_BACKFILL_STRIKES})`);

  const sample = [];
  for (const s of strikes) {
    for (const leg of [s.ce, s.pe]) {
      sample.push(leg.prev);
      for (const e of leg.oi) sample.push(e[1]);
    }
  }
  // Legs near the opening spot without previous-day OI would show no writing all day: refuse.
  const spot0 = index[0][1];
  let band = 0;
  let noPrev = 0;
  for (const s of strikes) {
    if (Math.abs(s.strike - spot0) > 550) continue;
    for (const leg of [s.ce, s.pe]) {
      band += 1;
      if (!Number.isFinite(leg.prev)) noPrev += 1;
    }
  }
  if (band > 0 && noPrev / band > MAX_MISSING_PREV_SHARE) return fail(`${noPrev} of ${band} legs near spot have no previous-day OI`);
  const unit = detectOiUnit(sample, lotSize);
  if (unit === "unknown") return fail("could not tell whether OI is in shares or contracts");
  const div = unit === "shares" ? lotSize : 1;

  const futures = (Array.isArray(raw.futures) ? raw.futures : [])
    .map((f) => {
      const iso = String(f?.expiry || "");
      const nse = isoToNseExpiry(iso);
      const candles = series(f?.candles).filter((e) => e[1] > 0);
      if (!nse || iso < todayIso || candles.length === 0) return null;
      const fLot = num(f?.lotSize) > 1 ? num(f.lotSize) : lotSize;
      // Cumulative volume at each candle (the live quote's day volume at that time).
      let cum = 0;
      const withCum = candles.map((e) => {
        cum += Number.isFinite(e[3]) && e[3] > 0 ? e[3] : 0;
        return [...e, cum];
      });
      return { iso, nse, prevClose: num(f?.prevClose), div: unit === "shares" ? fLot : 1, candles: withCum };
    })
    .filter(Boolean)
    .sort((a, b) => (a.iso < b.iso ? -1 : a.iso > b.iso ? 1 : 0));
  if (futures.length < 2) return fail("need the near and next futures candles");

  const nowMin = istMinutes(nowMs);
  const fromMin = Math.max(555, Number.isInteger(num(raw.fromMin)) ? num(raw.fromMin) : 555);
  const expiryDay = expiryIso === todayIso;
  // The date's F&O close: 15:40 until 4-Dec-2026, 15:45 from 7-Dec-2026 (src/sessionClock.js).
  const closeMin = fnoCloseMinsFor(todayIso);
  const toMin = Math.min(closeMin, nowMin - 1, Number.isInteger(num(raw.toMin)) ? num(raw.toMin) : closeMin,
    expiryDay ? EXPIRY_DAY_ROLL_MIN - 1 : closeMin);

  const out = [];
  let skipped = 0;
  // Every minute from the open is computed (the session anchor is chosen over all of them, as the
  // live path will once these ticks are in the timeline); fromMin only limits what is stored.
  for (let m = 555; m <= toMin; m++) {
    const ix = asOf(index, m);
    if (!ix) { skipped += 1; continue; }
    const spot = ix[1];
    const fut = [];
    for (const f of futures) {
      const c = asOf(f.candles, m);
      if (!c) continue;
      const last = c[1];
      const chg = f.prevClose > 0 ? last - f.prevClose : NaN;
      fut.push({
        underlying: "NIFTY",
        instrumentType: "FUTIDX",
        identifier: `FUTIDXNIFTY${f.iso.slice(8, 10)}-${f.iso.slice(5, 7)}-${f.iso.slice(0, 4)}XX0.00`,
        expiryDate: f.nse,
        lastPrice: last,
        underlyingValue: spot,
        ...(Number.isFinite(chg) ? { change: Math.round(chg * 100) / 100, pChange: Math.round((chg / f.prevClose) * 10000) / 100 } : {}),
        ...(Number.isFinite(c[2]) && c[2] > 0 ? { openInterest: c[2] / f.div } : {}),
        totalTradedVolume: c[4] / f.div,
      });
    }
    // Combined OI is near + next: both must be there, with OI, or the minute is not computed.
    if (fut.length < 2 || !(fut[0].openInterest > 0) || !(fut[1].openInterest > 0)) { skipped += 1; continue; }

    const records = strikes.map((s) => {
      const leg = (l) => {
        const e = asOf(l.oi, m);
        const oi = e && Number.isFinite(e[1]) ? e[1] : l.prev; // no trade yet today → OI unchanged
        const o = {};
        if (Number.isFinite(oi)) o.openInterest = oi / div;
        if (Number.isFinite(oi) && Number.isFinite(l.prev)) o.changeinOpenInterest = (oi - l.prev) / div;
        return o;
      };
      return { strikePrice: s.strike, expiryDates: expiry, CE: leg(s.ce), PE: leg(s.pe) };
    });
    out.push({ minutes: m, spot, records, futures: { data: fut } });
  }
  if (out.length === 0) return fail("no minute could be rebuilt from the candles");
  return {
    ok: true,
    minutes: out,
    meta: { unit, divisor: div, expiry, strikes: strikes.length, fromMin, toMin, rebuilt: out.length, skipped,
      ...(expiryDay ? { note: "expiry day: rebuilt only up to 13:59 (the live view rolls to the next expiry at 14:00)" } : {}) },
  };
}
