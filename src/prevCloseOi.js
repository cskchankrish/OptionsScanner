/**
 * Whole-day futures OI, close to close (2-Dec-2026, owner decision).
 *
 * NSE's live derivatives feed omits changeinOpenInterest, so the scanner measured combined
 * (near + next) futures OI from the session's first reading. That number is structurally inflated:
 * OI drops ~1.5% overnight and rebuilds during the day, so the median day read +2.9% "build-up"
 * (456 sessions; see the carry study). On 2-Dec the live line read SHORT BUILDUP (ΔOI +3.01% since
 * open) while OI was −2.0% against the previous close, i.e. long unwinding.
 *
 * This re-bases combinedOiChangePct / combinedChgOI on the previous session's recorded closing OI
 * (the swing day summary's fut.oiClose), with the same guards as the carry check (src/carryCheck.js):
 *   - previous session not recorded (or a session gap)  → keep the since-open reading, say why;
 *   - futures contract rolled since that close           → keep the since-open reading (combined
 *     near + next OI is a different contract pair, ~−20% close to close on a roll);
 *   - contract expiry not recorded and OI ≤ −10%         → probable roll, same fallback.
 * The since-open figures stay on the object as sessionChgOI / sessionOiChangePct (reference only).
 *
 * Price follows the same base: parseNseFuturesPayload swaps the price change to the since-open move
 * when that is larger (or NSE's change is under 5 pts). With OI vs the previous close, a since-open
 * price would mix bases (gap down 100, rally 120 → "+120 pts" on OI that includes the gap's
 * unwinding), so when OI is re-based the price is re-based too, on the same recorded futures close
 * (same contract: re-basing only happens when there was no roll). The since-open price stays as
 * sessionPriceChange / sessionPriceChangePct.
 *
 * A cached (stale) snapshot is never re-based: it carries no session date and may belong to an
 * earlier session.
 * Pure: no I/O.
 */
import { contractRolled, previousSessionDate, CARRY_CHECK_DEFAULTS } from "./carryCheck.js";
import { getSessionKindForDate } from "./marketCalendar.js";

export const ROLL_OI_DROP_PCT = CARRY_CHECK_DEFAULTS.rollOiDropPct; // 10

const round2 = (v) => Math.round(v * 100) / 100;
const pos = (v) => (Number(v) > 0 ? Number(v) : NaN);

export const FUTURES_OPEN_MINS = 555; // 09:15 IST: futures OI starts changing

/**
 * The session the live futures data belongs to: today on a session day from 09:15 IST, otherwise
 * the last session before it (weekend, holiday and pre-09:15 feeds still carry that session's close).
 * istMinutes is optional (minutes since IST midnight); without it a session day counts as today.
 */
export function liveDataSessionDate(todayIso, istMinutes = null) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(todayIso || ""))) return null;
  const preOpen = Number.isFinite(istMinutes) && istMinutes < FUTURES_OPEN_MINS;
  return getSessionKindForDate(todayIso) !== "CLOSED" && !preOpen ? todayIso : previousSessionDate(todayIso);
}

/**
 * Dates whose summary may serve as "the previous close" for the given data session: the session
 * before it, or the weekday before it when that session was a Muhurat session (often not summarised).
 * Most-preferred first.
 */
export function prevCloseCandidateDates(dataDate) {
  const a = previousSessionDate(dataDate);
  const b = previousSessionDate(dataDate, true);
  return [...new Set([a, b].filter(Boolean))];
}

/**
 * Returns a copy of futuresMetrics with OI re-based on the previous close when possible.
 * Adds: oiChangeBase ("PREV_CLOSE" | "SESSION_OPEN"), oiChangeNote (why the since-open reading
 * was kept, or null), prevOiClose, prevOiDate, sessionChgOI, sessionOiChangePct.
 * @param {object|null} futuresMetrics  parseNseFuturesPayload result (may be a cached snapshot)
 * @param {object|null} prevDay         swing day summary ({ date, fut:{ oiClose, expiry } })
 * @param {{ dataDate?: string, rollOiDropPct?: number }} opts
 */
export function rebaseOiOnPrevClose(futuresMetrics, prevDay, { dataDate = null, rollOiDropPct = ROLL_OI_DROP_PCT, missingNote = "previous close OI not recorded" } = {}) {
  if (!futuresMetrics || typeof futuresMetrics !== "object") return futuresMetrics;
  const fm = { ...futuresMetrics };
  // Idempotent on a snapshot that was already re-based: start again from the since-open figures.
  if (fm.oiChangeBase === "PREV_CLOSE" && Number.isFinite(Number(fm.sessionOiChangePct))) {
    fm.combinedChgOI = Number(fm.sessionChgOI);
    fm.combinedOiChangePct = Number(fm.sessionOiChangePct);
    fm.nearChgOI = fm.combinedChgOI - (Number(fm.nextChgOI) || 0);
  }
  if (fm.priceRebased && Number.isFinite(Number(fm.sessionPriceChange))) {
    fm.priceChange = Number(fm.sessionPriceChange);
    fm.priceChangePct = Number(fm.sessionPriceChangePct);
    fm.priceChangeBase = "SESSION_OPEN";
  }
  delete fm.priceRebased;
  delete fm.sessionPriceChange;
  delete fm.sessionPriceChangePct;
  fm.sessionChgOI = Number.isFinite(Number(fm.combinedChgOI)) ? Number(fm.combinedChgOI) : null;
  fm.sessionOiChangePct = Number.isFinite(Number(fm.combinedOiChangePct)) ? Number(fm.combinedOiChangePct) : null;
  fm.prevOiClose = null;
  fm.prevOiDate = null;

  const keepSessionOpen = (note) => {
    fm.oiChangeBase = "SESSION_OPEN";
    fm.oiChangeNote = note;
    return fm;
  };

  if (fm.isStale) return keepSessionOpen("cached snapshot: session date unknown, OI as last computed");
  const expected = dataDate ? prevCloseCandidateDates(dataDate) : [];
  if (!prevDay || !prevDay.date) return keepSessionOpen(missingNote || "previous close OI not recorded");
  if (expected.length && !expected.includes(prevDay.date)) {
    return keepSessionOpen(`previous session (${expected[0]}) not recorded; the last close on file is ${prevDay.date}`);
  }
  const prevOi = pos(prevDay?.fut?.oiClose);
  const curOi = pos(fm.combinedOI);
  if (!(prevOi > 0)) return keepSessionOpen(`closing OI of ${prevDay.date} not recorded`);
  if (!(curOi > 0)) return keepSessionOpen("live combined OI unavailable");

  const rolled = contractRolled({ fut: { expiry: fm.expiryDate } }, prevDay);
  const raw = ((curOi - prevOi) / prevOi) * 100;
  if (rolled === true) {
    return keepSessionOpen(`futures contract rolled (${prevDay.fut.expiry} → ${fm.expiryDate}): OI not comparable close to close`);
  }
  if (rolled === null && raw <= -Number(rollOiDropPct)) {
    return keepSessionOpen(`combined OI ${round2(raw)}% vs ${prevDay.date} close with a contract expiry not recorded: probable roll, OI not comparable`);
  }

  fm.combinedChgOI = curOi - prevOi;
  fm.combinedOiChangePct = round2(raw);
  // NSE gives no per-contract change; the net flow sits on the near leg (as before).
  fm.nearChgOI = fm.combinedChgOI - (Number(fm.nextChgOI) || 0);
  fm.prevOiClose = prevOi;
  fm.prevOiDate = prevDay.date;
  fm.oiChangeBase = "PREV_CLOSE";
  fm.oiChangeNote = null;
  // Price on the same base (see header): only when the parser fell back to the since-open move.
  const prevClose = pos(prevDay?.fut?.close);
  const last = pos(fm.lastPrice);
  if (fm.priceChangeBase === "SESSION_OPEN" && prevClose > 0 && last > 0) {
    fm.sessionPriceChange = Number(fm.priceChange);
    fm.sessionPriceChangePct = Number(fm.priceChangePct);
    fm.priceChange = round2(last - prevClose);
    fm.priceChangePct = round2(((last - prevClose) / prevClose) * 100);
    fm.priceChangeBase = "PREV_CLOSE";
    fm.priceRebased = true;
  }
  return fm;
}
