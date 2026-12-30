/**
 * Today's put-call ratio against yesterday's (owner request, 30-Dec-2026): "price down, PCR up".
 *
 * Two readings, because the PCR belongs to one expiry and the page changes expiry on Tuesdays:
 * - onScreen: the page's daily PCR, now against the previous session's stored one (29-Dec: 0.95 → 0.96,
 *   the first from the 29-Dec expiry, the second from the 5-Jan expiry);
 * - sameExpiry: one expiry on both days, every strike. Yesterday's open interest is today's minus the
 *   day's change, both in the chain itself (29-Dec, 5-Jan expiry: 0.71 → 0.71).
 *
 * It is used twice: the 15:35 Telegram (src/dailyAlerts.js) and the owner's rule that no short is carried
 * overnight (STBT) when Nifty is below yesterday's close and the PCR is not lower. Pure module.
 */
import { previousSessionDate } from "./carryCheck.js";

const r2 = (v) => Math.round(Number(v) * 100) / 100;
const pos = (v) => (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

/** { now, prev } PCR of one expiry from its option-chain rows, or null when either day has no open interest. */
export function expiryPcrOf(rows) {
  let p = 0, c = 0, p0 = 0, c0 = 0;
  for (const r of Array.isArray(rows) ? rows : []) {
    const po = Number(r?.PE?.openInterest) || 0, co = Number(r?.CE?.openInterest) || 0;
    p += po;
    c += co;
    p0 += Math.max(0, po - (Number(r?.PE?.changeinOpenInterest) || 0));
    c0 += Math.max(0, co - (Number(r?.CE?.changeinOpenInterest) || 0));
  }
  return p > 0 && c > 0 && p0 > 0 && c0 > 0 ? { now: r2(p / c), prev: r2(p0 / c0) } : null;
}

/**
 * Yesterday's close reading: the newest settled EOD row before `date` with a close and a PCR (the
 * row list is newest first; the PCR chart draws the same rows).
 */
export function previousCloseRow(eodHistory, date) {
  for (const r of Array.isArray(eodHistory) ? eodHistory : []) {
    if (!r || typeof r.isoDate !== "string" || !(r.isoDate < date) || r.provisional) continue;
    const close = Number(r.entrySpot), pcr = Number(r.pcr);
    if (close > 0 && pcr > 0) return { date: r.isoDate, close, pcr };
  }
  return null;
}

/**
 * @param {{ date, spot, pcr, rows, expiry, eodHistory }} i  spot: NSE's real value; pcr: the page's daily
 *   PCR now; rows/expiry: the chain the carry is judged on (the next expiry on an expiry-day afternoon)
 * @returns {{ ok: false, reason } | { ok: true, date, spot, prev, movePts, pcr, sameExpiry, expiry,
 *   priceDown, pcrUp, pcrNotLower }}
 */
export function readPcrDay({ date, spot, pcr, rows, expiry = null, eodHistory }) {
  const s = pos(spot), p = pos(pcr);
  if (s === null || p === null) return { ok: false, reason: "no live price or PCR" };
  const prev = previousCloseRow(eodHistory, date);
  // An older row would compare two days' move with one day's PCR.
  if (!prev || prev.date !== previousSessionDate(date)) return { ok: false, reason: "no close reading for the previous session" };
  const same = expiryPcrOf(rows);
  return {
    ok: true, date, spot: s, prev, movePts: s - prev.close, pcr: r2(p), sameExpiry: same, expiry,
    priceDown: s < prev.close,
    pcrUp: r2(p) > r2(prev.pcr) || Boolean(same && same.now > same.prev),
    pcrNotLower: r2(p) >= r2(prev.pcr) || Boolean(same && same.now >= same.prev),
  };
}

const n2 = (v) => Number(v).toFixed(2);

/** "PCR 0.96, was 0.95 (5-Jan expiry alone: 0.71, was 0.71)": the brackets only when they add something. */
export function pcrPairText(d) {
  const e = /^(\d{1,2})-([A-Za-z]{3})/.exec(String(d.expiry || ""));
  const same = d.sameExpiry;
  const extra = same && (same.now !== d.pcr || same.prev !== r2(d.prev.pcr))
    ? ` (${e ? `${Number(e[1])}-${e[2]} expiry` : "this expiry"} alone: ${n2(same.now)}, was ${n2(same.prev)})`
    : "";
  return `PCR ${n2(d.pcr)}, was ${n2(d.prev.pcr)}${extra}`;
}

/**
 * The owner's rule for this reading: why an STBT is stopped, or null when the rule does not object.
 * sentAt ("15:33 IST"): a short already went to the Algo today, so the text must not say it was stopped.
 */
export function stbtPcrVeto(d, { sentAt = null } = {}) {
  if (!d || !d.ok || !d.priceDown || !d.pcrNotLower) return null;
  return `${sentAt ? `The short call was already sent at ${sentAt}; your rule would stop it now` : "Stopped by your rule"}: Nifty is ${Math.round(Math.abs(d.movePts))} points down but the PCR is not lower. ${pcrPairText(d)}.`;
}
