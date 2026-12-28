/**
 * The day view for the VM's Zen guard (nifty-algo live/zen_guard.py, owner 28-Dec-2026), returned by
 * GET /api/poll?read=dayView. Same code and inputs as the dashboard panel (src/dayPlan.js), so the VM and
 * the screen never disagree. Pure: no I/O, no clock reads.
 *   OK     the 10:00 plan is in place: side 1 bullish, -1 bearish, 0 ranging
 *   WAIT   nothing to act on: before 10:00, or no plan was saved today
 *   STALE  the stored snapshot, or its last price, is more than 3 minutes old, or from another day
 */
import { computeDayPlan, planText } from "./dayPlan.js";
import { istParts } from "./marketCalendar.js";

export const DAY_VIEW_MAX_AGE_MIN = 3;
const minsOf = (t) => { const m = /^(\d{2}):(\d{2})$/.exec(String(t || "")); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

/** snapshot: nifty:flow:latest with its timeline; doc: the day's positioning document (10:00 range, 09:30 range). */
export function buildDayViewRead({ snapshot, doc = null, nowMs }) {
  const { date, minutes } = istParts(nowMs);
  const out = (status, message, x = {}) => ({ status, date, side: 0, message, ...x });
  const at = Number(snapshot?.snapshotAt);
  if (!(at > 0) || istParts(at).date !== date) return out("STALE", "There is no reading from today.");
  const ageSec = Math.max(0, Math.round((nowMs - at) / 1000));
  if (ageSec > DAY_VIEW_MAX_AGE_MIN * 60) return out("STALE", `The last reading is ${Math.round(ageSec / 60)} minutes old.`, { ageSec });
  // No readings in the middle of the day = they could not be read just now, not "no plan": the VM asks again.
  if (minutes >= 600 && !snapshot.intradayTimeline?.length) return out("STALE", "Today's readings could not be read just now.", { ageSec });
  const v = computeDayPlan({
    timeline: snapshot.intradayTimeline, nowMins: minutes, date, today: date,
    official: doc?.openRange ?? snapshot.openRange ?? null, dayFixed: doc?.dayFixed ?? snapshot.dayFixed ?? null,
  });
  if (v.phase !== "PLAN" || !v.headline) return out("WAIT", v.message || "There is no 10:00 plan yet.", { ageSec });
  const last = minsOf(v.time);
  if (last === null || minutes - last > DAY_VIEW_MAX_AGE_MIN) return out("STALE", `The last price is from ${v.time}.`, { ageSec });
  return {
    status: "OK", date, side: v.headline.d, kind: v.headline.k, label: v.headline.label, since: v.headline.since,
    plan: planText(v.plan), low: v.plan.down, high: v.plan.up, price: v.price, time: v.time, nextCheck: v.nextCheck, ageSec,
  };
}
