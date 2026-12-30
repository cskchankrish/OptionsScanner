/**
 * Three once-a-day information alerts (owner requests, 27 and 30-Dec-2026). TELEGRAM ONLY: nothing here feeds a
 * decision, a veto, the EOD score, the carry or the Algo. Pure text builders plus small dispatchers that
 * take their I/O as deps ({ setNx, del, send }) and never throw.
 *
 * 1. Trend or range? — final reading. The day type (src/dayTypeModel.js) is recomputed every minute
 *    from 09:45 and stops at 14:45; the dashboard then keeps the 14:45 reading. That reading is the
 *    "final result": it is sent once, between 14:45 and 15:00. Measured on 1,219 sessions (2022 to
 *    11-Dec-2026): the reading changes about twice a day before 14:30, so earlier readings are not
 *    sent. Out of sample (walk-forward), a 14:30 reading of Trend ended as a trend day 77% of the time
 *    and a reading of Range 7% (all days: 33%).
 *
 * 2. Price up, PCR down — the owner's 15:35 check. Nifty above yesterday's close and the near-expiry
 *    PCR down at least 2% from yesterday's close reading (the daily point on the PCR chart). Sent once,
 *    between 15:35 and 15:45. Not on a weekly expiry day: the expiring chain stops at 15:30 and the
 *    chart's daily point moves to the next expiry, so the two PCRs would be of different chains.
 *    Tested before building (2009 to 24-Dec-2026): the pattern was NOT followed by more falls than an
 *    ordinary up day. The alert says so in every message.
 *
 * 3. Price down, PCR up — the same minutes, any rise of the PCR (0.95 → 0.96 counts), on expiry days
 *    too: src/pcrDay.js reads the page's daily PCR and one expiry on both days, and either may be the
 *    one that rose. Measured on 179 down days, June 2025 to 24-Dec-2026: Nifty stood higher at 09:20 the
 *    next morning after 34 of 59 such days (58%), after the other 120 down days 52% of the time.
 */

import { isExpiryDay } from "./pcrChart.js";
import { previousCloseRow, pcrPairText } from "./pcrDay.js";
import { previousSessionDate } from "./carryCheck.js";

export { previousCloseRow };

export const DAYTYPE_FINAL_FROM = 885; // 14:45, when the day type stops (DAY_TYPE_TO_MIN)
export const DAYTYPE_FINAL_TO = 900; // 15:00: a reading not sent by then is not sent late
export const PCR_CHECK_FROM = 935; // 15:35
export const PCR_CHECK_TO = 945; // 15:45, F&O close (from 7-Dec-2026)
export const PCR_MIN_DROP = 0.02; // a smaller fall is within the gap between a live PCR and the close reading
export const PCR_LARGE_DROP = 0.10;

// Measured 27-Dec-2026 (research numbers; see docs/daily-alerts.md). Dashboard series = the PCR chart's
// daily points: NSE bhavcopy near expiry Dec-2024 to 21-Dec-2026, then the dashboard's own close readings.
export const PCR_HISTORY = Object.freeze({
  small: { n: 12, down: 4, up: 8, fell1: 0 }, // price up, PCR down 2-10%
  large: { n: 25, down: 11, up: 14, fell1: 1 }, // price up, PCR down 10% or more
  allUp: { n: 212, down: 102, fell1: 17 }, // every up day, for comparison
  long: { n: 227, downPct: 40, allUpDownPct: 45 }, // 2009-2026 NSE bhavcopy, PCR down 2% or more
});

const DAY_TYPE_ACCURACY = "Tested 2022-26 on days the model had not seen: a 14:30 reading of Trend ended as a trend day 77% of the time, a reading of Range 7% (any day: 33%).";

const isMins = (m) => Number.isFinite(m);
export const inDayTypeWindow = (m) => isMins(m) && m >= DAYTYPE_FINAL_FROM && m < DAYTYPE_FINAL_TO;
export const inPcrWindow = (m) => isMins(m) && m >= PCR_CHECK_FROM && m < PCR_CHECK_TO;
/** True when this minute can send one of the two alerts (callers skip all I/O otherwise). */
export const dailyAlertMinute = (m) => inDayTypeWindow(m) || inPcrWindow(m);

const n0 = (v) => Math.round(Number(v)).toLocaleString("en-IN");
const n2 = (v) => Number(v).toFixed(2);
const sg = (v) => `${v >= 0 ? "+" : "−"}${n0(Math.abs(v))}`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** "Mon 28-Dec" from "2026-12-28". */
export function dayLabel(iso) {
  const t = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isFinite(t)) return String(iso || "");
  const d = new Date(t);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}`;
}
/** "2026-12-29" from "29-Dec-2026" (the chain's expiry format); null when unreadable. */
export function isoOfExpiry(s) {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(String(s || "").trim());
  if (!m) return null;
  const mi = MONTHS.findIndex((x) => x.toLowerCase() === m[2].toLowerCase());
  return mi < 0 ? null : `${m[3]}-${String(mi + 1).padStart(2, "0")}-${String(m[1]).padStart(2, "0")}`;
}

/* ------------------------------------------------------------------ Trend or range? final reading */

const TYPE_LINE = { TREND: "Trend day likely", RANGE: "Range day likely", UNDECIDED: "No clear day type" };

/** The Telegram text for the final day-type reading, or null when there is no usable reading. */
export function buildDayTypeFinalText(dayType, date) {
  const d = dayType;
  if (!d || d.status !== "OK" || !TYPE_LINE[d.type] || !Number.isFinite(Number(d.trendPct))) return null;
  const dir = d.type === "TREND" ? (d.dir === "UP" ? " (up)" : d.dir === "DOWN" ? " (down)" : "") : "";
  const icon = d.type === "TREND" ? (d.dir === "DOWN" ? "📉" : "📈") : d.type === "RANGE" ? "↔️" : "⚖️";
  const lines = [
    `🧭 *Trend or range? Final reading ${d.at || "14:45"}* — ${dayLabel(date)}`,
    `${icon} *${TYPE_LINE[d.type]}${dir}* — trend-day odds ${d.trendPct}% (any day: ${d.basePct ?? 33}%)`,
    `• Day so far: ${sg(d.movedPts)} pts from the open ${n0(d.open)}, range ${n0(d.rangePts)} pts (one VIX day ≈ ${n0(d.vixDayPts)} pts)`,
  ];
  if (Array.isArray(d.band50) && Array.isArray(d.band80)) {
    lines.push(`• Likely range to the close: ${n0(d.band50[0])}–${n0(d.band50[1])} (50%) · ${n0(d.band80[0])}–${n0(d.band80[1])} (80%)`);
  }
  lines.push(
    `• ${DAY_TYPE_ACCURACY}`,
    "• It describes the day so far; whether the move goes on was a coin flip (49–57%).",
  );
  return lines.join("\n");
}

/* ------------------------------------------------------------------ price up, PCR down (15:35) */

/**
 * @returns {{ status: "MATCH"|"NO_MATCH"|"SKIP", reason?, ... }}
 *   inputs: date (IST ISO), spot and pcr now, expiry (chain expiry, "29-Dec-2026"), eodHistory
 */
export function evaluatePcrDivergence({ date, spot, pcr, expiry, eodHistory }) {
  const s = Number(spot), p = Number(pcr);
  if (!(s > 0) || !(p > 0)) return { status: "SKIP", reason: "no live price or PCR" };
  const exp = isoOfExpiry(expiry);
  // Both checks: after 15:30 on an expiry day the pushed chain may already be next week's, so the
  // calendar (Tuesday, or the trading day before a Tuesday holiday) decides even when the chain does not.
  if ((exp && exp === date) || isExpiryDay(date)) return { status: "SKIP", reason: "weekly expiry day (the PCR chain changes at the close)" };
  // Yesterday's row only: when the track record cannot be read, the rows given here can be old ones.
  const y = previousCloseRow(eodHistory, date);
  if (!y || y.date !== previousSessionDate(date)) return { status: "SKIP", reason: "no close reading for the previous session" };
  const movePts = s - y.close;
  const dropPct = 1 - p / y.pcr; // > 0 when PCR fell
  const out = { date, spot: s, pcr: p, expiry: exp, prev: y, movePts, movePct: (movePts / y.close) * 100, pcrChangePct: -dropPct * 100 };
  if (movePts > 0 && dropPct >= PCR_MIN_DROP) return { ...out, status: "MATCH", large: dropPct >= PCR_LARGE_DROP };
  return { ...out, status: "NO_MATCH" };
}

/** The Telegram text for a MATCH. */
export function buildPcrDivergenceText(e, timeStr = "15:35") {
  const h = e.large ? PCR_HISTORY.large : PCR_HISTORY.small;
  const size = e.large ? "10% or more" : "2–10%";
  const expTxt = e.expiry ? ` (expiry ${dayLabel(e.expiry).split(" ")[1]})` : "";
  return [
    `📉 *Price up, PCR down* — your 15:35 check, ${dayLabel(e.date)}`,
    `• Nifty *${n0(e.spot)}* at ${timeStr}: ${sg(e.movePts)} pts (${e.movePct >= 0 ? "+" : ""}${e.movePct.toFixed(2)}%) vs the ${dayLabel(e.prev.date)} close ${n0(e.prev.close)} (today's official close is set at about 15:40)`,
    `• PCR *${n2(e.pcr)}*: ${e.pcrChangePct.toFixed(0)}% vs the ${dayLabel(e.prev.date)} close reading ${n2(e.prev.pcr)}${expTxt}`,
    `• *What followed before* (PCR chart data, Dec-2024 to Dec-2026): ${h.n} days like this (price up, PCR down ${size}). The next day Nifty fell ${h.down} times and rose ${h.up}; ${h.fell1 === 0 ? "it never fell 1% or more" : `it fell 1% or more ${h.fell1 === 1 ? "once" : `${h.fell1} times`}`}. On any up day it fell next day ${Math.round((PCR_HISTORY.allUp.down / PCR_HISTORY.allUp.n) * 100)}% of the time.`,
    `• 2009–2026 (NSE data, ${PCR_HISTORY.long.n} such days): next day down ${PCR_HISTORY.long.downPct}% of the time, against ${PCR_HISTORY.long.allUpDownPct}% after any up day. So far this pattern has not pointed to a fall.`,
  ].join("\n");
}

/* ------------------------------------------------------------------ price down, PCR up (15:35) */

export const PCR_UP_HISTORY = Object.freeze({ n: 59, higher: 34, otherPct: 52 });

/** The Telegram text when Nifty is down on the day and the PCR is up, or null. `d` is readPcrDay's answer. */
export function buildPcrUpText(d, { timeStr = "15:35", shortStopped = false, shortSentAt = null } = {}) {
  if (!d || !d.ok || !d.priceDown || !d.pcrUp) return null;
  const h = PCR_UP_HISTORY;
  const short = shortSentAt ? ` The short call was already sent at ${shortSentAt}.` : shortStopped ? " The score wanted a short tonight; your rule stopped it." : "";
  return [
    `📈 *Price down, PCR up* — ${dayLabel(d.date)}, ${timeStr}`,
    `Nifty *${n0(d.spot)}*, ${n0(Math.abs(d.movePts))} below the ${dayLabel(d.prev.date)} close. *${pcrPairText(d)}*.`,
    `After such days Nifty was higher at 09:20 the next morning ${h.higher} times out of ${h.n} (${Math.round((h.higher / h.n) * 100)}%; after other down days ${h.otherPct}%).${short}`,
  ].join("\n");
}

/* ------------------------------------------------------------------ dispatch */

async function claimAndSend({ key, text, deps, ttlSec = 3 * 86400 }) {
  let claimed = false;
  try { claimed = await deps.setNx(key, { at: Date.now() }, ttlSec); } catch (e) { return { status: "CLAIM_ERROR", sent: false }; }
  if (!claimed) return { status: "ALREADY_SENT", sent: false };
  let ok = false;
  try { ok = await deps.send(text); } catch (e) { ok = false; }
  if (!ok) {
    try { await deps.del(key); } catch (e) { /* a later minute in the window retries */ }
    return { status: "SEND_FAILED_RELEASED", sent: false };
  }
  return { status: "SENT", sent: true, text };
}

export const dayTypeClaimKey = (date) => `nifty:alert:daytype-final:${date}`;
export const pcrClaimKey = (date) => `nifty:alert:pcr-divergence:${date}`;
export const pcrUpClaimKey = (date) => `nifty:alert:pcr-up-price-down:${date}`;

/**
 * Runs the checks for this minute. Each sends at most once a day (SET NX claim, released when the
 * send fails so a later minute in its window retries). Never throws.
 * @param {{ date, minutes, timeStr, dayType, spot, pcr, expiry, eodHistory, pcrDay, shortStopped, shortSentAt, enabled?: { dayType, pcr }, deps }} i
 *   pcrDay: readPcrDay's answer (src/pcrDay.js); shortStopped: the owner's PCR rule stopped a short today;
 *   shortSentAt: a short had already gone to the Algo ("15:33 IST")
 */
export async function dispatchDailyAlerts(i) {
  const res = { dayType: { status: "NOT_DUE" }, pcr: { status: "NOT_DUE" }, pcrUp: { status: "NOT_DUE" } };
  try {
    const en = i.enabled || {};
    if (en.dayType !== false && inDayTypeWindow(i.minutes)) {
      const text = buildDayTypeFinalText(i.dayType, i.date);
      res.dayType = text ? await claimAndSend({ key: dayTypeClaimKey(i.date), text, deps: i.deps }) : { status: "NO_READING" };
    }
    if (en.pcr !== false && inPcrWindow(i.minutes)) {
      const e = evaluatePcrDivergence(i);
      res.pcr = e.status === "MATCH"
        ? await claimAndSend({ key: pcrClaimKey(i.date), text: buildPcrDivergenceText(e, i.timeStr), deps: i.deps })
        : { status: e.status, reason: e.reason || null };
      const text = buildPcrUpText(i.pcrDay, { timeStr: i.timeStr, shortStopped: i.shortStopped, shortSentAt: i.shortSentAt });
      res.pcrUp = text
        ? await claimAndSend({ key: pcrUpClaimKey(i.date), text, deps: i.deps })
        : { status: i.pcrDay?.ok ? "NO_MATCH" : "SKIP", reason: i.pcrDay?.reason || null };
    }
  } catch (e) {
    res.error = e?.message || String(e);
  }
  return res;
}

/** Env switches: DAYTYPE_FINAL_ALERT=off / PCR_DIVERGENCE_ALERT=off (both PCR checks) turn an alert off. */
export function dailyAlertSwitches(env = {}) {
  const off = (v) => /^(off|false|0|no)$/i.test(String(v || "").trim());
  return { dayType: !off(env.DAYTYPE_FINAL_ALERT), pcr: !off(env.PCR_DIVERGENCE_ALERT) };
}
