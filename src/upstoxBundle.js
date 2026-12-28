/**
 * Upstox → NSE-shape converter for the VM-pushed option-chain bundle (4-Dec-2026).
 *
 * Why: from 4-Dec-2026 NSE (Akamai) refuses Vercel's servers outright (403 on the first page load,
 * no cookies), so the scanner cannot fetch the chain itself. The always-on VM fetches the chain and
 * futures from Upstox's official API and POSTs them, nearly raw, to /api/poll. This module turns
 * that into exactly the JSON the NSE fetch used to return, so every calculation downstream
 * (floors/roofs, PCR, fusion, OI quadrants, swing capture) runs unchanged. The mapping lives here,
 * not on the VM, so a unit or format fix deploys with the scanner and never needs a VM login.
 *
 * Pure: no I/O, no clock reads (nowMs is passed in).
 *
 * Input (VM → scanner), version 1:
 * {
 *   v: 1, provider: "upstox",
 *   fetchedAt: ISO string or epoch ms (when the VM started this fetch),
 *   lotSize: number (NIFTY lot size from the Upstox contract list),
 *   expiries: ["YYYY-MM-DD", ...]  (all NIFTY option expiries, any order),
 *   index: { last_price, ohlc: { open, high, low, close }, net_change } | null,
 *   chains: { "YYYY-MM-DD": [ Upstox /v2/option/chain data rows ] },
 *   futures: [ { expiry: "YYYY-MM-DD", trading_symbol, lot_size, quote: { last_price, net_change, oi, volume } } ]
 * }
 *
 * Units (verified against NSE, see test/upstoxBundle.test.js): NSE reports OI in contracts (lots);
 * Upstox reports quantity (shares). The unit is detected from the data, not assumed: when every
 * non-zero option OI is a multiple of the lot size the values are shares and are divided by it.
 * IV: NSE gives percent (11.8); a fractional Upstox IV (0.118) is scaled ×100.
 */

import { weekdayClock } from "./sessionClock.js";
import { normalizeMacro } from "./macroPanel.js";
import { normalizePivots } from "./pivots.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const BUNDLE_VERSION = 1;
export const DEFAULT_MAX_AGE_SEC = 150; // a push older than this is not "live" data
export const DEFAULT_MAX_FUTURE_SEC = 60; // tolerated VM clock lead
export const MIN_NEAR_ROWS = 10;
const UNIT_MIN_SAMPLES = 20;

// A field the VM could not read arrives as JSON null. Number(null) is 0, which would turn a missing
// prev_oi into "the whole OI was written today" (review 4-Dec), so null / "" / non-numbers are NaN.
const num = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  if (typeof v !== "string" || v.trim() === "") return NaN;
  const n = Number(v.replace(/,/g, ""));
  return Number.isFinite(n) ? n : NaN;
};
/** Largest share of near-band legs with OI that may lack prev_oi (or legs that may lack OI). */
export const MAX_MISSING_OI_SHARE = 0.2;
/**
 * No index quote time and the VM clock past the spot index's last live minute (15:15 until
 * 4-Dec-2026, 15:30 from 7-Dec-2026, src/sessionClock.js): leave the data time unknown.
 */
const lateSessionMins = (todayIso) => weekdayClock(todayIso).spotLastLiveMins;
const pos = (v) => {
  const n = num(v);
  return n > 0 ? n : NaN;
};

/** "2026-12-08" → "08-Dec-2026" (NSE format); null when malformed. */
export function isoToNseExpiry(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || "").trim());
  if (!m) return null;
  const mi = Number(m[2]) - 1;
  if (mi < 0 || mi > 11 || Number(m[3]) < 1 || Number(m[3]) > 31) return null;
  return `${m[3]}-${MONTHS[mi]}-${m[1]}`;
}

/** IST calendar parts for an epoch-ms instant. */
function istParts(ms) {
  const d = new Date(ms + 330 * 60000);
  const pad = (n) => String(n).padStart(2, "0");
  return {
    iso: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    nse: `${pad(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`,
    time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`,
  };
}

/** NSE's records.timestamp format, "04-Dec-2026 10:31:05" (IST). */
export function nseTimestamp(ms) {
  const p = istParts(ms);
  return `${p.nse} ${p.time}`;
}

function parseFetchedAt(v) {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : NaN;
  const str = String(v ?? "").trim();
  if (/^\d{12,14}$/.test(str)) return Number(str); // Upstox last_trade_time: epoch ms as a string
  const t = Date.parse(str);
  return Number.isFinite(t) ? t : NaN;
}

/**
 * records.timestamp for the scanner: the index quote's own exchange time (Upstox last_trade_time),
 * never later than the fetch. It feeds the EOD "data is from after the close" check, so VM wall
 * clock must not stand in for it near the close: without a quote time, from 15:15 IST (15:30 from
 * 7-Dec-2026) it is null.
 */
function dataTimestamp(idx, fetchedAt, todayIso) {
  const qt = parseFetchedAt(idx?.last_trade_time);
  if (Number.isFinite(qt) && istParts(qt).iso === todayIso) return nseTimestamp(Math.min(qt, fetchedAt));
  const p = istParts(fetchedAt);
  const [hh, mm] = p.time.split(":").map(Number);
  return hh * 60 + mm >= lateSessionMins(todayIso) ? null : nseTimestamp(fetchedAt);
}

/**
 * Detect the OI unit: "shares" when at least UNIT_MIN_SAMPLES non-zero values are mostly (>= 80%)
 * multiples of the lot size, "contracts" when at most 20% are, "unknown" in between. Random contract
 * counts are multiples of 65 only ~1.5% of the time; share counts can miss it after a lot-size change
 * (positions opened at the old lot size), which is why "all" is not required.
 */
export function detectOiUnit(values, lotSize) {
  const lot = pos(lotSize);
  const vals = values.map(num).filter((v) => Number.isFinite(v) && v > 0);
  if (!(lot > 1) || vals.length < UNIT_MIN_SAMPLES) return "unknown";
  const multiples = vals.filter((v) => v % lot === 0).length;
  const share = multiples / vals.length;
  if (share >= 0.8) return "shares";
  if (share <= 0.2) return "contracts";
  return "unknown";
}

/** Scale for IV to reach percent: 100 when the median quoted IV is a fraction (< 2), else 1. */
export function detectIvScale(ivs) {
  const v = ivs.map(num).filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (v.length === 0) return 1;
  const median = v[Math.floor(v.length / 2)];
  return median < 2 ? 100 : 1;
}

function legOf(leg, div, ivScale) {
  const md = leg?.market_data || {};
  const g = leg?.option_greeks || {};
  const oi = num(md.oi);
  const prev = num(md.prev_oi);
  const iv = num(g.iv);
  const out = {};
  // Exact division, no rounding: NSE itself reports fractional contracts where positions were opened
  // at an earlier lot size (e.g. 41451.77 on a 29-Dec strike on 4-Dec-2026).
  if (Number.isFinite(oi)) out.openInterest = oi / div;
  if (Number.isFinite(oi) && Number.isFinite(prev)) out.changeinOpenInterest = (oi - prev) / div;
  if (Number.isFinite(iv) && iv > 0) out.impliedVolatility = Math.round(iv * ivScale * 100) / 100;
  const ltp = num(md.ltp);
  if (Number.isFinite(ltp)) out.lastPrice = ltp;
  const vol = num(md.volume);
  if (Number.isFinite(vol)) out.totalTradedVolume = vol / div;
  return out;
}

function chainToV3(rows, { div, ivScale, spot, timestamp, expiry }) {
  const byStrike = new Map();
  for (const r of rows) {
    const k = num(r?.strike_price);
    if (!(k > 0)) continue;
    byStrike.set(k, {
      strikePrice: k,
      expiryDates: expiry,
      CE: legOf(r.call_options, div, ivScale),
      PE: legOf(r.put_options, div, ivScale),
    });
  }
  const data = [...byStrike.values()].sort((a, b) => a.strikePrice - b.strikePrice);
  const tot = (side) => data.reduce((s, r) => s + (Number(r[side].openInterest) || 0), 0);
  return {
    records: { underlyingValue: spot, timestamp, data },
    filtered: { data, CE: { totOI: tot("CE") }, PE: { totOI: tot("PE") } },
  };
}

/**
 * @param {object} raw   the VM's POST body field `upstox`
 * @param {{ nowMs: number, maxAgeSec?: number, maxFutureSec?: number }} opts
 * @returns {{ ok: true, bundle: object, meta: object } | { ok: false, error: string }}
 *   bundle = { expiryDates, chains: { "DD-Mon-YYYY": v3Json }, futures: { data }, allIndices, fetchedAt }
 */
export function convertUpstoxBundle(raw, { nowMs, maxAgeSec = DEFAULT_MAX_AGE_SEC, maxFutureSec = DEFAULT_MAX_FUTURE_SEC } = {}) {
  const fail = (error) => ({ ok: false, error });
  if (!raw || typeof raw !== "object") return fail("bundle missing");
  if (Number(raw.v) !== BUNDLE_VERSION) return fail(`unsupported bundle version ${raw.v}`);
  if (!Number.isFinite(nowMs)) return fail("nowMs required");

  const fetchedAt = parseFetchedAt(raw.fetchedAt);
  if (!Number.isFinite(fetchedAt)) return fail("fetchedAt missing or invalid");
  const ageSec = (nowMs - fetchedAt) / 1000;
  if (ageSec > maxAgeSec) return fail(`bundle is ${Math.round(ageSec)}s old (limit ${maxAgeSec}s)`);
  if (ageSec < -maxFutureSec) return fail(`bundle fetchedAt is ${Math.round(-ageSec)}s in the future (VM clock?)`);
  const todayIso = istParts(nowMs).iso;
  if (istParts(fetchedAt).iso !== todayIso) return fail("bundle is from another IST day");

  const lotSize = pos(raw.lotSize);
  if (!(lotSize > 0)) return fail("lotSize missing");

  // Expiries: today or later, NSE format, ascending.
  const isoExpiries = [...new Set((Array.isArray(raw.expiries) ? raw.expiries : []).map((e) => String(e).trim()))]
    .filter((e) => isoToNseExpiry(e) && e >= todayIso)
    .sort();
  if (isoExpiries.length === 0) return fail("no current expiries");
  const nearIso = isoExpiries[0];

  const chainsIn = raw.chains && typeof raw.chains === "object" ? raw.chains : {};
  const nearRows = Array.isArray(chainsIn[nearIso]) ? chainsIn[nearIso] : [];
  if (nearRows.length < MIN_NEAR_ROWS) return fail(`near expiry ${nearIso} chain has ${nearRows.length} rows (need ${MIN_NEAR_ROWS})`);

  // Spot: the index quote, else the chain's own underlying price.
  const idx = raw.index && typeof raw.index === "object" ? raw.index : null;
  const chainSpot = pos(nearRows.find((r) => pos(r?.underlying_spot_price) > 0)?.underlying_spot_price);
  const spot = pos(idx?.last_price) || chainSpot;
  if (!(spot > 0)) return fail("spot price missing");

  // Units, from the near chain (the largest sample, and the one every metric uses).
  const oiSample = [];
  const ivSample = [];
  for (const r of nearRows) {
    for (const leg of [r?.call_options, r?.put_options]) {
      oiSample.push(leg?.market_data?.oi, leg?.market_data?.prev_oi);
      ivSample.push(leg?.option_greeks?.iv);
    }
  }
  const unit = detectOiUnit(oiSample, lotSize);
  if (unit === "unknown") return fail("could not tell whether OI is in shares or contracts");
  const div = unit === "shares" ? lotSize : 1;
  const ivScale = detectIvScale(ivSample);
  const timestamp = dataTimestamp(idx, fetchedAt, todayIso);

  // Missing OI fields in the band the scanner reads (spot ± 550): a few are tolerated (the leg simply
  // carries no OI change), a broad gap means the feed is broken and the push is refused.
  let withOi = 0;
  let noPrev = 0;
  let legs = 0;
  let noOi = 0;
  for (const r of nearRows) {
    const k = num(r?.strike_price);
    if (!(Math.abs(k - spot) <= 550)) continue;
    for (const leg of [r?.call_options, r?.put_options]) {
      legs += 1;
      const oi = num(leg?.market_data?.oi);
      if (!Number.isFinite(oi)) { noOi += 1; continue; }
      if (oi > 0) {
        withOi += 1;
        if (!Number.isFinite(num(leg?.market_data?.prev_oi))) noPrev += 1;
      }
    }
  }
  if (legs > 0 && noOi / legs > MAX_MISSING_OI_SHARE) return fail(`near chain: ${noOi} of ${legs} legs near spot have no OI`);
  if (withOi > 0 && noPrev / withOi > MAX_MISSING_OI_SHARE) return fail(`near chain: ${noPrev} of ${withOi} legs near spot have no previous-day OI`);

  const chains = {};
  for (const iso of isoExpiries) {
    const rows = chainsIn[iso];
    if (!Array.isArray(rows) || rows.length === 0) continue;
    const nse = isoToNseExpiry(iso);
    const rowSpot = pos(rows.find((r) => pos(r?.underlying_spot_price) > 0)?.underlying_spot_price);
    chains[nse] = chainToV3(rows, { div, ivScale, spot: rowSpot || spot, timestamp, expiry: nse });
  }
  // The near chain always uses the index spot (what NSE's records.underlyingValue was).
  chains[isoToNseExpiry(nearIso)].records.underlyingValue = spot;

  // Futures: NSE liveEquity-derivatives rows, today or later, ascending.
  const futures = (Array.isArray(raw.futures) ? raw.futures : [])
    .map((f) => {
      const iso = String(f?.expiry || "").trim();
      const nse = isoToNseExpiry(iso);
      const q = f?.quote || {};
      const last = pos(q.last_price);
      if (!nse || iso < todayIso || !(last > 0)) return null;
      const fLot = pos(f.lot_size) || lotSize;
      const fDiv = unit === "shares" ? fLot : 1;
      const chg = num(q.net_change);
      const prevClose = Number.isFinite(chg) ? last - chg : NaN;
      const oi = num(q.oi);
      const vol = num(q.volume);
      const [y, m, d] = iso.split("-");
      return {
        underlying: "NIFTY",
        instrumentType: "FUTIDX",
        identifier: `FUTIDXNIFTY${d}-${m}-${y}XX0.00`,
        expiryDate: nse,
        _iso: iso,
        lastPrice: last,
        underlyingValue: spot,
        ...(Number.isFinite(chg) ? { change: Math.round(chg * 100) / 100 } : {}),
        ...(prevClose > 0 ? { pChange: Math.round((chg / prevClose) * 10000) / 100 } : {}),
        ...(Number.isFinite(oi) ? { openInterest: oi / fDiv } : {}),
        ...(Number.isFinite(vol) ? { totalTradedVolume: vol / fDiv } : {}),
      };
    })
    .filter(Boolean)
    .sort((a, b) => (a._iso < b._iso ? -1 : a._iso > b._iso ? 1 : 0));
  if (futures.length === 0) return fail("no NIFTY futures quote with a price");
  // The scanner's combined OI is near + next month; one leg missing would read as a ~90% unwind.
  for (const row of futures.slice(0, 2)) {
    if (!Number.isFinite(row.openInterest)) return fail(`futures ${row._iso} quote has no OI`);
  }
  const futuresOut = futures.filter((row) => Number.isFinite(row.openInterest)).map(({ _iso, ...row }) => row);

  // Official index open/high/low/last for the swing capture (allIndices shape). `last` is the
  // live price, never ohlc.close (Upstox's previous close).
  let allIndices = null;
  const o = pos(idx?.ohlc?.open);
  const h = pos(idx?.ohlc?.high);
  const l = pos(idx?.ohlc?.low);
  if (o > 0 && h > 0 && l > 0 && h >= l) allIndices = { data: [{ index: "NIFTY 50", open: o, high: h, low: l, last: spot }] };

  const macro = normalizeMacro(raw.macro);
  // India VIX for the day-range display (src/dayTypeModel.js). Optional; absent or odd = left out.
  const vix = num(raw.vix?.last_price);
  // Weekly and monthly pivot for the day view (src/pivots.js). Optional, display only.
  let pivots = null;
  try { pivots = normalizePivots(raw.pivots, { high: h, low: l, last: spot }); } catch (e) { /* display only */ }
  return {
    ok: true,
    bundle: {
      expiryDates: isoExpiries.map(isoToNseExpiry),
      chains,
      futures: { data: futuresOut },
      allIndices,
      fetchedAt,
      lotSize,
      ...(vix >= 5 && vix <= 100 ? { vix } : {}),
      ...(pivots ? { pivots } : {}),
      // Crude oil + USDINR quotes for the dashboard header (display only, src/macroPanel.js).
      // Optional: a bundle without them, or with unusable ones, converts exactly as before.
      ...(macro ? { macro: { ...macro, at: fetchedAt } } : {}),
    },
    meta: { ...(macro ? { macro: Object.keys(macro) } : {}), unit, divisor: div, ivScale, ageSec: Math.round(ageSec), chains: Object.keys(chains).length, futures: futuresOut.length, dataTime: timestamp },
  };
}

/** Snapshot source stamped on VM-pushed snapshots. */
export const PUSH_SOURCE = "vm-push";

/**
 * Seconds a VM-pushed snapshot counts as current (env POLL_PUSH_FRESH_SEC, default 90): while it
 * is, pollers and browser views use it instead of calling NSE (which refuses Vercel).
 */
export function getPushFreshSec(env = process.env) {
  const v = Number(env.POLL_PUSH_FRESH_SEC);
  return Number.isFinite(v) && v > 0 ? v : 90;
}

/** True when `snapshot` was pushed by the VM and is younger than getPushFreshSec(). */
export function isFreshPushedSnapshot(snapshot, nowMs, env = process.env) {
  if (!snapshot || snapshot.snapshotSource !== PUSH_SOURCE) return false;
  const at = Number(snapshot.snapshotAt);
  if (!(at > 0)) return false;
  const ageSec = (nowMs - at) / 1000;
  return ageSec >= 0 && ageSec < getPushFreshSec(env);
}
