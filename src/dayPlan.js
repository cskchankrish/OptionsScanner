/**
 * The day view (owner 28-Dec-2026): what kind of day to expect, fixed at 10:00, and one headline that
 * changes only when a level shown beforehand breaks on a 15-minute close. DISPLAY ONLY, plus lines in
 * the Turn Tracker Telegram: no decision, veto, order or carry reads it.
 *
 * 10:00 plan: the trend-day odds from src/dayTypeModel.js at 10:00 (stored with the 10:00 range by
 * src/dayRangeFixed.js). 42% or more: a TREND day, in the direction of the move from the open. Below
 * that: a RANGE day, between the edges of the 10:00 50% band.
 * Headline from 10:00, on 15-minute closes:
 *   - RANGE plan: RANGING until a close outside the band makes it LIKELY that way. A close back inside
 *     by 0.05% returns it to RANGING.
 *   - TREND plan: LIKELY in the plan's direction. A close past the middle of the opening range cancels
 *     the plan, and the RANGE rules apply from there (the day's open is used when the opening range was
 *     not recorded).
 *   - Whenever it is LIKELY, a close 0.05% beyond the last hour's other end (its high when bearish, its
 *     low when bullish) makes it EARLY the other way; a close as far beyond the near end restores it.
 * Before 10:00 it shows the morning read: the opening-range rule of src/dayBias.js.
 *
 * Tested on 972 sessions, 2023 to 11-Dec-2026, 5-minute bars, with odds the model had not seen (each
 * year scored by a model trained on earlier years). The 50% band was fitted on all years; refitted on
 * earlier years only it gives the same figures.
 *   - Known at 10:00: a RANGE plan ended as a trend day 28% of the time (23% with odds under 33%), a
 *     TREND plan 50%, any day 32%. In 2026 alone: 31%, 48% and 36%.
 *   - Known only later: a range plan whose band broke by 14:30 ended as a trend day 43% of the time,
 *     against 21% when it held; a trend plan cancelled by 14:30 became a trend day its way 10% of the
 *     time, against 67% when it held. Part of that gap is the move itself.
 *   - Live odds against the headline (src/dayTypeModel.js, from 10:15): "trend day likely" while it says
 *     RANGING came up on 19% of days, and 64% of those ended as trend days; "range day likely" while it
 *     says LIKELY or EARLY on 14%, of which 10% did. The panel warns; the headline still waits for a level.
 *   - The headline changes about 0.9 times a day after 10:00. After LIKELY the rest of the day went
 *     that way 55% of the time, after EARLY 50% (coin flips): the levels matter, not the label.
 * Pure: no I/O, no clock reads.
 */
import { computeDayBias, gradePositioning, readTicks, OR_FROM, CASH_CLOSE } from "./dayBias.js";
import { trendOddsAt, TREND_BASE_RATE } from "./dayTypeModel.js";
import { readPivots, pivotText } from "./pivots.js";

export const PLAN_AT = 600; // 10:00
export const TREND_PLAN_FROM = 0.42;
const PLAN_LATEST = 616; // the 10:00 range can be saved up to 10:15 (src/dayRangeFixed.js)
const CANDLE = 15;
const CLOSE_WITHIN = 3; // a 15-minute close needs a reading in the candle's last 3 minutes
const LAST_HOUR = 60;
const BUF = 0.0005; // 0.05% of price, about 13 points at 25,500
const VALUE_BIN = 5; // points
const VALUE_SHARE = 0.7;
const VALUE_MIN_TICKS = 30;

export const PLAN_TESTED = Object.freeze({
  sessions: 972, rangeTrendPct: 28, trendTrendPct: 50, cancelledPct: 10, likelyRestPct: 55, earlyRestPct: 50,
});

const num = (v) => (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const r1 = (v) => Math.round(v * 10) / 10;
const n0 = (v) => Math.round(v).toLocaleString("en-IN");

export const labelText = ({ k, d }) => (k === "RANGING" ? "RANGING" : `${k} ${d > 0 ? "BULLISH" : "BEARISH"}`);
export const labelIcon = ({ k, d }) => (k === "RANGING" ? "◆" : d > 0 ? "▲" : "▼");

/** The plan frozen with the 10:00 range, or worked out from it for a session saved before 28-Dec. */
export function readPlan(f, dayType) {
  if (f?.status !== "OK" || !(num(f.price) > 0) || !Array.isArray(f.band50) || !Array.isArray(f.band80)) return null;
  const open = num(f.open) ?? num(dayType?.open);
  let p = num(f.trendP);
  let reconstructed = false;
  if (p === null) {
    p = trendOddsAt(PLAN_AT, { price: f.price, open, high: f.h0, low: f.l0, vix: num(f.vix) ?? num(dayType?.vix) });
    reconstructed = p !== null;
  }
  const up = num(f.band50[1]), down = num(f.band50[0]);
  if (p === null || open === null || !(up > down)) return null;
  const dir = Math.sign(f.price - open);
  return {
    mode: p >= TREND_PLAN_FROM && dir ? "TREND" : "RANGE", dir, p, at: f.at || hhmm(PLAN_AT), price: f.price, open,
    up, down, strongUp: num(f.band80[1]), strongDown: num(f.band80[0]), reconstructed,
  };
}

/** 15-minute candles from the readings; the opening candle uses the official range when it is known. */
function toCandles(ticks, live, range) {
  const last = ticks[ticks.length - 1];
  const out = [];
  for (let m = OR_FROM; m < CASH_CLOSE; m += CANDLE) {
    const t = ticks.filter((x) => x.m >= m && x.m < m + CANDLE);
    if (!t.length) continue;
    const end = m + CANDLE;
    const done = last.m >= end || (live !== null && live >= end) || (end >= CASH_CLOSE && last.m >= CASH_CLOSE - 1);
    const c = { m, end, h: Math.max(...t.map((x) => x.s)), l: Math.min(...t.map((x) => x.s)), c: t[t.length - 1].s, done, hasClose: done && t[t.length - 1].m >= end - CLOSE_WITHIN };
    if (m === OR_FROM && range) { c.h = Math.max(c.h, range.high); c.l = Math.min(c.l, range.low); }
    out.push(c);
  }
  return out;
}

/** High and low, with the 0.05% buffer, of the completed candles in the hour before the one starting at m. */
function lastHour(candles, m) {
  const prev = candles.filter((x) => x.done && x.m < m && x.m >= m - LAST_HOUR);
  return prev.length ? { high: Math.max(...prev.map((x) => x.h)) * (1 + BUF), low: Math.min(...prev.map((x) => x.l)) * (1 - BUF) } : null;
}

/** Where Nifty spent 70% of the day so far (time at price, 5-point steps). */
export function valueArea(ticks) {
  if (ticks.length < VALUE_MIN_TICKS) return null;
  const bins = new Map();
  for (const t of ticks) { const b = Math.floor(t.s / VALUE_BIN); bins.set(b, (bins.get(b) || 0) + 1); }
  const lowest = Math.min(...bins.keys()), highest = Math.max(...bins.keys());
  let busiest = lowest;
  for (let b = lowest; b <= highest; b++) if ((bins.get(b) || 0) > bins.get(busiest)) busiest = b;
  let lo = busiest, hi = busiest, got = bins.get(busiest);
  while (got < ticks.length * VALUE_SHARE && (lo > lowest || hi < highest)) {
    const up = hi < highest ? bins.get(hi + 1) || 0 : -1, dn = lo > lowest ? bins.get(lo - 1) || 0 : -1;
    if (up >= dn) { hi++; got += up; } else { lo--; got += dn; }
  }
  return { low: lo * VALUE_BIN, high: (hi + 1) * VALUE_BIN };
}

/**
 * @param {{ timeline, nowMins?, date?, today?, official?, dayFixed?, dayType?, quadrant?, lean?, pivots? }} i
 *   nowMins: the clock, for a live session only; date: the session's date, today: today's (both
 *   YYYY-MM-DD; a saved range or plan from another date is not used, and an earlier session is over);
 *   official: the saved 09:30 range; dayFixed: the 10:00 range with the plan (src/dayRangeFixed.js);
 *   dayType: the live trend odds, shown next to the plan; also used to work out the plan of a session
 *   saved without one; pivots: the weekly and monthly pivot (src/pivots.js), shown and never followed
 * @returns {{ status, phase: "MORNING"|"PLAN"|"NO_PLAN", over, headline, plan, levels, value, ... }}
 */
export function computeDayPlan({ timeline, nowMins = null, date = null, today = null, official = null, dayFixed = null, dayType = null, quadrant = null, lean = null, pivots = null } = {}) {
  const live = Number.isFinite(nowMins) ? nowMins : null;
  const ofDay = (x) => (date && x?.date && x.date !== date ? null : x);
  const morning = computeDayBias({ timeline, nowMins, official: ofDay(official), quadrant, lean });
  const ticks = readTicks(timeline, live);
  const last = ticks[ticks.length - 1] || null;
  const now = live ?? last?.m ?? 0;
  const over = Boolean(date && today && date !== today) || (last?.m >= CASH_CLOSE - 1 && (live === null || live >= CASH_CLOSE));
  const plan = readPlan(ofDay(dayFixed), ofDay(dayType));
  const near = (side) => readPivots(pivots, { price: last?.s, side, date });
  const base = { status: "OK", over, morning, value: valueArea(ticks), price: last && r1(last.s), time: last && hhmm(last.m), pivots: near(morning.bias === "BULLISH" ? 1 : morning.bias === "BEARISH" ? -1 : 0) };
  if (!last || now < PLAN_AT || !plan) {
    const phase = now < PLAN_AT ? "MORNING" : "NO_PLAN";
    if (morning.status !== "OK") return { ...base, status: morning.status, phase, message: morning.message };
    const wait = phase === "MORNING" ? "The 10:00 plan decides what kind of day to expect." : now <= PLAN_LATEST && !over ? "The 10:00 plan is being set." : "There is no 10:00 plan for this session, so the morning read stands.";
    return { ...base, phase, message: `${morning.message} ${wait}` };
  }

  const range = morning.status === "OK" ? morning.range : null;
  const cancelLevel = range ? (range.high + range.low) / 2 : plan.open;
  const candles = toCandles(ticks, live, range);
  const zone = (price) => (price > plan.up ? 1 : price < plan.down ? -1 : 0);
  let mode = plan.mode;
  let kind = mode === "TREND" ? "LIKELY" : "RANGING";
  let side = mode === "TREND" ? plan.dir : 0; // the way it is LIKELY; EARLY points the other way
  const reading = () => ({ k: kind, d: kind === "EARLY" ? -side : side });
  // Where a LIKELY reading ends: the plan's cancel level, or back inside the 10:00 range.
  const endLevel = () => (mode === "TREND" ? cancelLevel : side > 0 ? plan.up * (1 - BUF) : plan.down * (1 + BUF));
  let label = labelText(reading()), since = plan.at, brokeAt = null, cancelledAt = null;
  const changes = [{ at: plan.at, label, price: plan.price }];
  for (const c of candles.filter((x) => x.hasClose && x.m >= PLAN_AT)) {
    const h = lastHour(candles, c.m);
    if (kind === "RANGING" || side * (c.c - endLevel()) < 0) {
      if (mode === "TREND") { mode = "RANGE"; cancelledAt = hhmm(c.end); }
      side = zone(c.c);
      kind = side ? "LIKELY" : "RANGING";
    } else if (h && c.c > h.high) kind = side > 0 ? "LIKELY" : "EARLY";
    else if (h && c.c < h.low) kind = side < 0 ? "LIKELY" : "EARLY";
    const next = labelText(reading());
    if (next === label) continue;
    label = next; since = hhmm(c.end);
    if (kind !== "RANGING" && !brokeAt) brokeAt = since;
    changes.push({ at: since, label, price: r1(c.c) });
  }

  // The levels that change the headline next, judged at the next 15-minute close.
  const nextM = over ? CASH_CLOSE : OR_FROM + Math.floor((now - OR_FROM) / CANDLE) * CANDLE;
  const levels = [];
  const add = (where, level, to, why, note = "") => levels.push({
    side: where, level: Math.round(level), ...to, to: labelText(to) + note, why,
    away: Math.round(Math.abs(level - last.s)), testing: where === "above" ? last.s > level : last.s < level,
  });
  if (kind === "RANGING") {
    add("above", plan.up, { k: "LIKELY", d: 1 }, "top of the 10:00 range");
    add("below", plan.down, { k: "LIKELY", d: -1 }, "bottom of the 10:00 range");
  } else {
    const h = lastHour(candles, nextM), end = endLevel(), back = side > 0 ? "below" : "above", on = side > 0 ? "above" : "below";
    const why = { above: "highest of the last hour", below: "lowest of the last hour" };
    const edge = h && (kind === "LIKELY") === (side > 0) ? h.low : h?.high;
    if (h && kind === "EARLY") add(on, edge, { k: "LIKELY", d: side }, why[on]);
    // Beyond the end level the reading is over anyway, so an EARLY level further out never applies.
    if (h && kind === "LIKELY" && side * (edge - end) > 0) add(back, edge, { k: "EARLY", d: -side }, why[back]);
    if (mode === "TREND") add(back, end, { k: zone(end) ? "LIKELY" : "RANGING", d: zone(end) }, range ? "middle of the opening range" : "the day's open", ", plan cancelled");
    else add(back, end, { k: "RANGING", d: 0 }, "back inside the 10:00 range");
  }
  levels.sort((a, b) => a.away - b.away);

  const dt = over ? null : ofDay(dayType);
  const odds = dt?.status === "OK" && Number.isFinite(dt.trendPct)
    ? { pct: dt.trendPct, at: dt.frozen ? dt.at : null, against: kind === "RANGING" ? dt.type === "TREND" : dt.type === "RANGE" } : null;
  const v = base.value, cur = reading();
  const state = cancelledAt ? "CANCELLED" : plan.mode === "TREND" ? (kind === "EARLY" ? "TESTED" : "VALID") : kind !== "RANGING" ? "BROKEN" : brokeAt ? "RETURNED" : "VALID";
  return {
    ...base, phase: "PLAN",
    pivots: near(cur.d),
    headline: { ...cur, label, icon: labelIcon(cur), since },
    place: kind !== "RANGING" || !v ? null : last.s > v.high ? "above value" : last.s < v.low ? "below value" : "inside value",
    plan: { ...plan, state, brokeAt, cancelledAt, cancelLevel: Math.round(cancelLevel) },
    odds, levels, nextCheck: over || live === null ? null : hhmm(nextM + CANDLE), changes: changes.slice(-6),
    positioning: cur.d ? gradePositioning(cur.d > 0 ? "BULLISH" : "BEARISH", quadrant, lean) : { ...gradePositioning(null, quadrant, lean), verdict: null },
  };
}

/** "TREND-DOWN DAY, trend odds 46% (usual: 33%)" */
export function planText(plan) {
  const odds = `trend odds ${Math.round(plan.p * 100)}% (usual: ${Math.round(TREND_BASE_RATE * 100)}%)`;
  if (plan.mode === "TREND") return `${plan.dir > 0 ? "TREND-UP" : "TREND-DOWN"} DAY, ${odds}`;
  return `RANGE DAY ${n0(plan.down)}–${n0(plan.up)}, ${odds}${plan.p > TREND_BASE_RATE ? ", so watch the edges" : ""}`;
}

/** Where the plan stops being right, or what became of it. */
export function planStatus({ plan, headline, over }) {
  const limit = plan.mode === "TREND" ? `${plan.dir > 0 ? "below" : "above"} ${n0(plan.cancelLevel)}` : "outside it";
  if (plan.state === "CANCELLED") return `Cancelled at ${plan.cancelledAt}`;
  if (plan.state === "BROKEN") return `Range broken at ${plan.brokeAt}`;
  if (plan.state === "RETURNED") return `Range broken at ${plan.brokeAt}, back inside since ${headline.since}`;
  if (over) return plan.state === "TESTED" ? "Under test at the close" : "Held to the close";
  return plan.state === "TESTED" ? `Under test; it fails on a 15-minute close ${limit}` : `Valid until a 15-minute close ${limit}`;
}

/** How a Turn Tracker turn sits with the day view, or null. */
export function planRelation(p, tracker) {
  if (!tracker || tracker.status !== "OK" || !tracker.stage || tracker.stage === "NO_TURN" || !tracker.direction) return null;
  if (p?.phase !== "PLAN") {
    const b = p?.morning?.bias;
    return b ? (b === tracker.direction ? "runs with the morning read" : "runs against the morning read") : null;
  }
  if (!p.headline.d) return `comes inside a ranging day, ${n0(p.plan.down)}–${n0(p.plan.up)}`;
  return tracker.direction === (p.headline.d > 0 ? "BULLISH" : "BEARISH") ? "runs with the day view" : "runs against the day view";
}

/** Markdown-safe lines for the Turn Tracker Telegram, or null when there is nothing to say. */
export function planTelegramLine(p, tracker) {
  if (!p || p.status !== "OK") return null;
  const rel = planRelation(p, tracker)?.replace(/the (day view|morning read)$/, "it");
  const turn = rel ? ` This turn ${rel}.` : "";
  const pv = p.over ? null : p.pivots?.find((x) => x.near);
  const pivot = pv ? [`• *Pivot:* ${pivotText(pv)}`] : [];
  if (p.phase !== "PLAN") {
    const b = p.morning.bias;
    if (!b) return null;
    return [`• *Day view:* ${b === "BEARISH" ? "▼" : "▲"} morning read ${b.toLowerCase()} since ${p.morning.since}${p.phase === "MORNING" ? "; the plan comes at 10:00" : ""}.${turn}`, ...pivot].join("\n");
  }
  const lv = p.levels[0];
  return [
    `• *Day view:* ${p.headline.icon} ${p.headline.label}${p.place ? ` (${p.place})` : ""} since ${p.headline.since}.${turn}`,
    `• *10:00 plan:* ${planText(p.plan)}. ${planStatus(p)}.`,
    `• *Next level:* ${lv.to} on a 15-minute close ${lv.side} \`${n0(lv.level)}\`.`,
    ...pivot,
  ].join("\n");
}
