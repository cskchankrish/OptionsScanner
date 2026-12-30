/**
 * Hold the official 15:38 EOD verdict on screen (owner 22-Dec-2026).
 *
 * The verdict becomes final at 15:38 (EOD_FINAL_MINS_WEEKDAY, after the 15:31–15:37 carry window);
 * the carry automation and the EOD track record (verdictLock) both act on it. The refresh keeps
 * recomputing calculateEODDecision until the 15:45 close, so on 22-Dec the card showed STBT (score
 * −4 at 15:45) while the 15:38 verdict and the carry automation were NO CARRY (score −1).
 *
 * From the first refresh at or after 15:38, the decision computed then is stored once per date and
 * the dashboard shows it; a later reading that differs is shown beside it, labelled
 * "after the window, not acted on". Display only: the scorecard keeps measuring the recomputed
 * reading, and nothing decides from the held copy.
 */
import { eodSessionTimes } from "./eodTrackRecord.js";

export const eodHoldKey = (date) => `nifty:eod:held:${date}`;
export const EOD_HOLD_TTL_SEC = 3 * 86400;

const categoryOf = (d) => (d?.bias === "BULLISH" ? "BTST" : d?.bias === "BEARISH" ? "STBT" : "NO_CARRY");
const LABEL = { BTST: "BTST", STBT: "STBT", NO_CARRY: "No carry" };
const fmtScore = (s) => (Number.isFinite(Number(s)) ? (Number(s) > 0 ? `+${Number(s)}` : `${Number(s)}`) : "?");
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** True from the verdict's final minute on a regular weekday session whose verdict is held. */
export function isPastEodFinal(isoDate, nowMins) {
  const t = eodSessionTimes(isoDate);
  return t.kind === "WEEKDAY" && Boolean(t.lockVerdictAtFinal) && Number.isFinite(Number(nowMins)) && Number(nowMins) >= t.finalMins;
}

/**
 * The decision to show: the held one, with this refresh's live card details (carry automation,
 * data line, turn tracker) and, when the recomputed reading differs, `afterWindow`. Pure.
 */
export function heldEodView(held, current, { nowMins } = {}) {
  if (!held?.decision) return current;
  const d = held.decision;
  const heldCat = categoryOf(d);
  const curCat = categoryOf(current);
  const differs = current && (curCat !== heldCat || Number(current.score) !== Number(d.score));
  const afterWindow = differs
    ? {
        at: Number.isFinite(Number(nowMins)) ? hhmm(Number(nowMins)) : null,
        category: curCat,
        verdict: current.verdict ?? null,
        score: current.score ?? null,
        text: `After the window, not acted on${Number.isFinite(Number(nowMins)) ? ` (${hhmm(Number(nowMins))})` : ""}: ${LABEL[curCat]}, score ${fmtScore(current.score)}`,
      }
    : null;
  const card = d.card
    ? {
        ...d.card,
        automation: current?.card?.automation ?? d.card.automation,
        dataLine: current?.card?.dataLine ?? d.card.dataLine,
        turnTracker: current?.card?.turnTracker ?? d.card.turnTracker,
        heldNote: held.sent
          ? `The call sent to the Algo at ${held.at} IST`
          : `Official verdict as at ${held.at} IST, held after the decision window`,
        afterWindow: afterWindow ? afterWindow.text : null,
      }
    : d.card;
  return { ...d, card, heldAt: held.at, afterWindow };
}

/**
 * An order went out (15:31-15:37): the decision it was sent on is the day's official verdict, so it is
 * held from now on (29-Dec-2026: STBT sent at 15:33 while the card said "do not carry" from 15:38).
 * It also replaces a 15:38 reading that another refresh stored while the order was being sent.
 * Never throws; when the write fails the card holds the 15:38 reading, as before.
 */
export async function holdSentDecision({ store, date, nowMins, decision }) {
  try {
    if (!store || !decision) return false;
    await store.set(eodHoldKey(date), { at: hhmm(Math.floor(Number(nowMins))), sent: true, decision }, EOD_HOLD_TTL_SEC);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Stores the first post-15:38 decision of the date (SET NX) and returns the view to show.
 * store: { get(key), setNx(key, value, ttlSec) }. Never throws: the current decision on any error.
 */
export async function holdEodAfterWindow({ store, date, nowMins, decision }) {
  try {
    if (!store || !decision || !isPastEodFinal(date, nowMins)) return decision;
    const key = eodHoldKey(date);
    let held = await store.get(key);
    if (!held?.decision) {
      const rec = { at: hhmm(Number(nowMins)), decision };
      held = (await store.setNx(key, rec, EOD_HOLD_TTL_SEC)) ? rec : await store.get(key);
    }
    return heldEodView(held, decision, { nowMins });
  } catch (e) {
    return decision;
  }
}
