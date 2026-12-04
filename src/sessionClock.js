/**
 * src/sessionClock.js — the weekday session's clock, by date (added 4-Dec-2026).
 *
 * NSE changed the closing session twice. Each date keeps the timings it actually traded under, so
 * stored timelines, scorecards and replays of older days read exactly as before:
 *
 *   CAS_1540 (3-Aug-2026 .. 4-Dec-2026, and every older date the scanner holds):
 *     F&O trade 09:15–15:40. Auction stocks stop at 15:15, so the NIFTY spot index is frozen
 *     15:15–15:30; the auction close is published at ~15:30.
 *   CAS_1545 (from Mon 7-Dec-2026, SEBI circular 15-Oct-2026, NSE circulars 6-Nov-2026):
 *     every stock trades continuously to 15:30, the closing auction runs 15:30–15:40 (random close
 *     15:38–15:40) and the official close is published after it. F&O trade 09:15–15:45, except index
 *     contracts expiring that day, which stop at 15:30. So the spot index is live to 15:30, stale
 *     15:31–15:40 (until the auction close is published), and the futures keep trading to 15:45.
 *
 * Minutes are IST minutes since midnight (555 = 09:15). Pure module: no I/O, safe in the browser.
 */

export const CAS_1545_FROM = "2026-12-07";

export const REGIME = Object.freeze({ CAS_1540: "CAS_1540", CAS_1545: "CAS_1545" });

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const IST_OFFSET_MS = 330 * 60 * 1000;

/** IST calendar date (YYYY-MM-DD) of an epoch-ms instant. */
export function istIsoDate(ms = Date.now()) {
  return new Date(Number(ms) + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * The regime a date traded under. A missing or malformed date means "today" when `nowMs` is given,
 * otherwise the regime in force now (so a live caller that forgets the date still gets today's clock).
 */
export function sessionRegime(isoDate, nowMs = Date.now()) {
  const iso = ISO_RE.test(String(isoDate || "")) ? String(isoDate) : istIsoDate(nowMs);
  return iso >= CAS_1545_FROM ? REGIME.CAS_1545 : REGIME.CAS_1540;
}

const CLOCKS = Object.freeze({
  [REGIME.CAS_1540]: Object.freeze({
    regime: REGIME.CAS_1540,
    openMins: 555,
    closeMins: 940, // F&O close
    closeTimeStr: "15:40",
    // Spot index is a stale print in [spotFreezeStartMins, spotFreezeEndMins) (15:15–15:29).
    spotFreezeStartMins: 915,
    spotFreezeEndMins: 930,
    // From this minute the spot shows the official (auction) close.
    officialCloseMins: 930,
    // Last minute the spot index prints continuous trading.
    spotLastLiveMins: 915,
    // Futures daily close: VWAP over [start, closeMins].
    futVwapStartMins: 910,
    expiringIndexCloseMins: 940,
    freezeNote: "spot frozen 15:15–15:30 IST for the NSE closing auction",
  }),
  [REGIME.CAS_1545]: Object.freeze({
    regime: REGIME.CAS_1545,
    openMins: 555,
    closeMins: 945,
    closeTimeStr: "15:45",
    // 15:31–15:40: the spot repeats its 15:30 print while the auction runs; the official close is
    // published after the random close (15:38–15:40), so from 15:41 a changed value is the close.
    spotFreezeStartMins: 931,
    spotFreezeEndMins: 941,
    officialCloseMins: 940,
    spotLastLiveMins: 930,
    futVwapStartMins: 915, // NSE: derivatives' daily close = VWAP of the last half hour, 15:15–15:45
    expiringIndexCloseMins: 930,
    freezeNote: "spot not updating 15:31–15:40 IST while the NSE closing auction runs",
  }),
});

/** The weekday clock of a date (see the regimes above). */
export function weekdayClock(isoDate, nowMs = Date.now()) {
  return CLOCKS[sessionRegime(isoDate, nowMs)];
}

/** F&O close (IST minutes) of a weekday date: 940 before 7-Dec-2026, 945 from it. */
export function fnoCloseMinsFor(isoDate, nowMs = Date.now()) {
  return weekdayClock(isoDate, nowMs).closeMins;
}

/** "HH:MM" of the F&O close of a weekday date. */
export function fnoCloseTimeStrFor(isoDate, nowMs = Date.now()) {
  return weekdayClock(isoDate, nowMs).closeTimeStr;
}

/** Ticks a complete weekday session holds (one per minute, open to close inclusive): 386 or 391. */
export function expectedWeekdayTicks(isoDate, nowMs = Date.now()) {
  const c = weekdayClock(isoDate, nowMs);
  return c.closeMins - c.openMins + 1;
}
