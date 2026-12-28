/**
 * Entry timing for synergy signals: wait for a dip and a 5-minute turn instead of buying the signal candle,
 * and leave out a signal with too little room to the edge of the day's likely range (owner 28-Dec-2026: "avoid
 * long entries at the top and short entries at the bottom"). OFF unless SYNERGY_WAIT_FOR_TURN is "true".
 * Traps, the overnight carry, the option-chain vetoes and the Algo's own order rules are not touched.
 *
 * For a buy (a sell is the mirror image). The stop, T1 and T2 stay where the signal put them:
 *   ROOM  from 10:00 on, the top of the 10:00 range (band50, src/dayRangeFixed.js) must be at least 1.5 stop
 *         distances above the signal price. Before 10:00, or on a day without that range, nothing is checked.
 *   DIP   within 60 minutes of the signal, and never past 15:15, price comes back by 0.2 of the stop distance.
 *   TURN  a later 5-minute candle closes above the high of the candle before it: the order goes out then.
 *   END   price touches the stop or T1 first, the turn leaves a stop over 120 points, or the time runs out.
 *
 * Study (NIFTY, Jan-2025 to Dec-2026, judged at the system's own stop and targets, after costs): 382 trades with
 * 37% won at the signal close, 139 with 49% won this way; trades opened in the worst fifth of the day's range fell
 * from 27% to 14%. Better than the signal close in both years and at nearly all nearby settings, but the size of
 * the profit is not proven and hangs on a few big days. The settings are not to be tuned on this data again.
 *
 * Pure: no I/O and no clock reads. api/tv-webhook.js stores the waiting signal and sends the order.
 */
export const WAIT_KEY = "nifty:tv:waiting_entry";
export const WAIT_DONE_PREFIX = "nifty:tv:waiting_done:";
export const WAIT_GRADES = ["SYNERGY_BULL", "SYNERGY_BEAR"];
export const WAIT_RULE = Object.freeze({
  dipShare: 0.2, // of the stop distance
  waitMin: 60,
  lastMin: 915, // 15:15: the last turn candle must be finished by then
  minRoom: 1.5, // stop distances left to the range edge
  roomFromMin: 600, // 10:00
  maxRiskPts: 120, // the Algo's own limit
  maxLateSec: 150, // a turn seen later than this after its candle closed is not traded
  noDataMin: 3, // minutes past the end of the wait before missing candles end it
});
const BAR = 5;

const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const r2 = (v) => Math.round(v * 100) / 100;
/** The level the dip must reach, to the paisa as the message shows it. s is 1 for a buy, -1 for a sell. */
const dipLevel = (s, entry, stop, rule) => r2(entry - s * rule.dipShare * r2(s * (entry - stop)));
const x1 = (v) => `${(Math.floor(v * 10) / 10).toFixed(1)}x`; // rounded down, so 1.49 never reads as 1.5
export const clockOf = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** Read on every call, so a changed switch works from the next request. */
export function waitForTurnEnabled(env = process.env) {
  return String(env?.SYNERGY_WAIT_FOR_TURN ?? "").trim().toLowerCase() === "true";
}

/** Only the signal that was studied: a synergy from the 15-minute chart. */
export function waitsForTurn(fused, env = process.env) {
  return waitForTurnEnabled(env) && WAIT_GRADES.includes(String(fused?.grade)) && String(fused?.timeframe) === "15";
}

/**
 * IST minute of the day at which the signal's candle closed. `barTime` is the alert's own `t`
 * ("2026-12-28T11:30"), right also for an alert that arrives late; without it, the last 5-minute mark before now.
 */
export function signalMinute(barTime, date, nowMin) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(String(barTime ?? ""));
  if (m && m[1] === date) {
    const t = Number(m[2]) * 60 + Number(m[3]);
    if (t % BAR === 0 && t <= nowMin + 1) return t; // + 1: the two clocks may differ by a second
  }
  return Math.floor(nowMin / BAR) * BAR;
}

/** Minute at which the wait ends for a signal of minute `from`. */
export const waitUntil = (from, rule = WAIT_RULE) => Math.min(from + rule.waitMin, rule.lastMin);

/** { edge, room }: the range edge ahead and the stop distances left to it. Null when the day has no 10:00 range. */
export function roomToRange({ dir, entry, stop, dayFixed, date }) {
  if (dayFixed?.status !== "OK" || dayFixed.date !== date) return null;
  const edge = num(dir === "LONG" ? dayFixed.band50?.[1] : dayFixed.band50?.[0]);
  const s = dir === "LONG" ? 1 : -1;
  const risk = s * (entry - stop);
  if (!(edge > 0) || !(risk > 0)) return null;
  return { edge, room: Math.round(((s * (edge - entry)) / risk) * 1e6) / 1e6 }; // so exactly 1.5 is not 1.4999999
}

/**
 * The pushed candles, [start minute, open, high, low, close] of today's finished 5-minute candles, as objects
 * in time order. A malformed candle is left out (its minute then counts as missing, never as "no turn").
 */
export function readCandles(raw) {
  const by = new Map();
  for (const c of Array.isArray(raw) ? raw : []) {
    const [m, o, h, l, x] = Array.isArray(c) ? c.map(num) : [];
    if (!Number.isInteger(m) || m % BAR !== 0 || !(l > 0) || !(h >= Math.max(o, x)) || !(l <= Math.min(o, x))) continue;
    by.set(m, { m, o, h, l, c: x });
  }
  return [...by.values()].sort((a, b) => a.m - b.m);
}

/**
 * Plays the finished candles since the signal through the rule. Same answer for the same candles, so it can be
 * asked again every minute.
 * @returns {{ state: "WAIT", dipAt, missing } | { state: "ENTER", at, price, risk, dipAt }
 *   | { state: "CANCEL", why: "STOP"|"TARGET"|"RISK"|"TIME", at, dipAt }}  minutes are candle ends
 */
export function replayTurn({ dir, entry, stop, t1, from, bars, rule = WAIT_RULE }) {
  const s = dir === "LONG" ? 1 : -1;
  const dip = dipLevel(s, entry, stop, rule);
  const until = waitUntil(from, rule);
  const at = new Map(bars.map((b) => [b.m, b]));
  let dipAt = null;
  let prev = null;
  for (let m = from; m < until; m += BAR) {
    const b = at.get(m);
    if (!b) return { state: "WAIT", dipAt, missing: m }; // not finished yet, or lost: nothing after it is judged
    const back = s > 0 ? b.l : b.h;
    const fwd = s > 0 ? b.h : b.l;
    const end = m + BAR;
    if (s * (back - stop) <= 0) return { state: "CANCEL", why: "STOP", at: end, dipAt };
    if (s * (fwd - t1) >= 0) return { state: "CANCEL", why: "TARGET", at: end, dipAt };
    if (dipAt !== null && prev && s * (b.c - (s > 0 ? prev.h : prev.l)) > 0) {
      const left = s * (b.c - stop);
      if (left > rule.maxRiskPts) return { state: "CANCEL", why: "RISK", at: end, dipAt };
      return { state: "ENTER", at: end, price: b.c, risk: r2(left), dipAt };
    }
    if (dipAt === null && s * (back - dip) <= 0) dipAt = end;
    prev = b;
  }
  return { state: "CANCEL", why: "TIME", at: until, dipAt };
}

/**
 * What to do with a signal that passed every check, at the moment it arrives.
 * @returns {{ decision: "WAIT_FOR_TURN"|"SKIP_...", reasoning, wait }}
 */
export function planWait({ fused, dayFixed, date, nowMin, rule = WAIT_RULE }) {
  const dir = String(fused?.direction || "").toUpperCase();
  const s = dir === "LONG" ? 1 : dir === "SHORT" ? -1 : 0;
  const [entry, stop, t1, t2] = [fused?.entryPrice, fused?.stopLoss, fused?.target1Price, fused?.target2Price].map(num);
  const risk = s && entry > 0 && stop > 0 ? r2(s * (entry - stop)) : 0;
  if (!(risk > 0) || !(s * (t1 - entry) > 0) || !(s * (t2 - t1) >= 0) || !(t1 > 0) || !(t2 > 0)) {
    return { decision: "SKIP_BAD_LEVELS", wait: null, reasoning: "The signal's stop or a target is missing or on the wrong side." };
  }
  const from = signalMinute(fused.istTime, date, nowMin);
  const until = waitUntil(from, rule);
  const room = from >= rule.roomFromMin ? roomToRange({ dir, entry, stop, dayFixed, date }) : null;
  const dip = dipLevel(s, entry, stop, rule);
  const wait = { v: 1, date, from, until, dir, entry, stop, t1, t2, dip, room };
  if (risk > rule.maxRiskPts) {
    return { decision: "SKIP_STOP_TOO_WIDE", wait, reasoning: `The stop is ${risk} points away; the Algo takes up to ${rule.maxRiskPts}.` };
  }
  if (until - from < 2 * BAR) {
    return { decision: "SKIP_NO_TIME", wait, reasoning: `Too late in the day: a dip and a turn cannot finish by ${clockOf(rule.lastMin)}.` };
  }
  if (nowMin >= until) {
    return { decision: "SKIP_NO_TIME", wait, reasoning: `The alert came too late: the wait for this signal ended at ${clockOf(until)}.` };
  }
  if (room && room.room < rule.minRoom) {
    return { decision: "SKIP_NO_ROOM", wait, reasoning: noRoomText(room, dir, rule) };
  }
  return {
    decision: "WAIT_FOR_TURN",
    wait,
    reasoning: `Not ${s > 0 ? "bought" : "sold"} at the signal candle. Waiting for a ${s > 0 ? "dip" : "bounce"} to ${dip}, then a 5-minute close ${s > 0 ? "above the high" : "below the low"} of the candle before it, until ${clockOf(until)}.`,
  };
}

const noRoomText = (room, dir, rule = WAIT_RULE) =>
  `Too close to the ${dir === "LONG" ? "top" : "bottom"} of today's likely range (${room.edge}): ${room.room <= 0 ? "price is already past it" : `only ${x1(room.room)} the stop distance is left`}, ${rule.minRoom}x is needed.`;

/**
 * The state of a waiting signal now.
 * @param {{ wait, bars, dayFixed, nowMin, nowSec }} i  nowSec: seconds since IST midnight
 * @returns {{ state: "WAIT"|"ENTER"|"CANCEL", ... , reasoning? }}
 */
export function stepWait({ wait, bars, dayFixed, nowMin, nowSec, rule = WAIT_RULE }) {
  const { dir, entry, stop, t1, from, until, date } = wait;
  // The 10:00 signal arrives seconds before the 10:00 range is saved: its room is checked here.
  let room = wait.room ?? null;
  if (!room && from >= rule.roomFromMin) {
    room = roomToRange({ dir, entry, stop, dayFixed, date });
    if (room && room.room < rule.minRoom) {
      return { state: "CANCEL", why: "ROOM", at: nowMin, room, reasoning: noRoomText(room, dir, rule) };
    }
  }
  const r = replayTurn({ dir, entry, stop, t1, from, bars, rule });
  const word = dir === "LONG" ? "dip" : "bounce";
  if (r.state === "WAIT") {
    if (nowMin < until + rule.noDataMin) return { ...r, room };
    return { state: "CANCEL", why: "NO_DATA", at: nowMin, dipAt: r.dipAt, room, reasoning: `${bars.length ? `The 5-minute candle of ${clockOf(r.missing)} never arrived` : "The 5-minute candles stopped arriving"}, so the turn could not be judged.` };
  }
  if (r.state === "ENTER") {
    const lateSec = Math.round(nowSec - r.at * 60);
    if (lateSec <= rule.maxLateSec) return { ...r, room, lateSec };
    return { state: "CANCEL", why: "LATE", at: r.at, dipAt: r.dipAt, room, reasoning: `The turn came at ${clockOf(r.at)}, but it could only be acted on ${lateSec} seconds later. The price has moved on.` };
  }
  const why = {
    STOP: `Price touched the stop level ${stop} by ${clockOf(r.at)}, before any turn.`,
    TARGET: `Price reached T1 ${t1} by ${clockOf(r.at)} without the ${word} and turn.`,
    RISK: `The turn at ${clockOf(r.at)} was more than ${rule.maxRiskPts} points from the stop.`,
    TIME: r.dipAt === null ? `No ${word} by ${clockOf(until)}.` : `The ${word} came at ${clockOf(r.dipAt)}, but no turn by ${clockOf(until)}.`,
  }[r.why];
  return { ...r, room, reasoning: why };
}

/**
 * The TradingView alert as if it had been sent at the turn: entry at the turn's close, the signal's own stop and
 * targets. It then goes through every check a new signal goes through.
 */
export function alertAtTurn({ tv, wait, at, price }) {
  const dist = (level) => r2(Math.abs(level - price));
  return {
    ...tv, t: `${wait.date}T${clockOf(at)}`, close: price,
    sl: wait.stop, cappedSl: wait.stop, rDist: dist(wait.stop),
    t1: wait.t1, t2: wait.t2, t1Dist: dist(wait.t1), t2Dist: dist(wait.t2),
  };
}

/** Telegram lines for the decisions of this module, or null for any other. `esc` escapes free text. */
export function waitAlertLines(fused, esc = String) {
  const d = String(fused?.decision || "");
  const buy = fused?.direction === "LONG";
  const side = buy ? "BUY" : "SELL";
  const w = fused?.wait || {};
  const at = clockOf(w.from ?? 0);
  const signal = `• *Signal:* ${w.from != null ? `${at}, ` : ""}price \`${fused?.entryPrice}\` | SL \`${fused?.stopLoss ?? "N/A"}\` (${fused?.riskPoints ?? "--"} pts) | T1 \`${fused?.target1Price ?? "N/A"}\` | T2 \`${fused?.target2Price ?? "N/A"}\``;
  if (d === "WAIT_FOR_TURN") {
    return [
      `⏳ *SYNERGY ${side} · WAIT, NO ORDER YET*`,
      signal,
      `• *The order goes out only after:* a ${buy ? "dip" : "bounce"} to \`${w.dip}\` or ${buy ? "lower" : "higher"}, then a 5-minute candle that closes ${buy ? "above the high" : "below the low"} of the candle before it.`,
      `• *Until:* ${clockOf(w.until)}. The Algo does this by itself.`,
      `• *Dropped if* price touches the SL or T1 first.`,
      w.room ? `• *Room:* the ${buy ? "top" : "bottom"} of today's likely range is \`${w.room.edge}\`, ${x1(w.room.room)} the stop distance away.` : null,
      fused.replaces ? `• This replaces the ${esc(fused.replaces)} signal that was still waiting.` : null,
    ].filter(Boolean);
  }
  if (d.startsWith("SKIP_")) {
    return [`🚫 *SYNERGY ${side} · SKIPPED, NO ORDER*`, signal, `• *Why:* ${esc(fused.reasoning)}`];
  }
  if (d === "WAIT_CANCELLED") {
    return [`🚫 *SYNERGY ${side} · DROPPED, NO ORDER WAS SENT*`, signal, `• *Why:* ${esc(fused.reasoning)}`];
  }
  return null;
}

/** One line for the normal order message, saying where the entry came from. */
export function turnLine(fused) {
  const t = fused?.turn;
  if (!t) return null;
  return `• *Entry timing:* ${clockOf(t.signalAt)} signal at \`${t.signalPrice}\`, ${fused.direction === "LONG" ? "dip" : "bounce"} by ${clockOf(t.dipAt)}, 5-minute turn at ${clockOf(t.at)}.`;
}
