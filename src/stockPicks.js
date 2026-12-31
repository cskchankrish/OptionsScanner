/**
 * The stock names of the 14:45 list (until 31-Dec-2026: 15:15) for the Top tab (owner, 30-Dec-2026): the first two for calls and the first two for
 * puts, each side with a third in reserve.
 *
 * The VM pushes them to POST /api/poll as { stockPicks: {...} } (header secret only). This module checks the push, keeps the
 * newest list and says for which day it is meant. The page reads it at GET /api/nifty-oi?stockPicks=1.
 * Every 5 minutes of the session it also pushes { stockLive: {...} }: how the names stand now (nifty-algo live/stock_live.py).
 * With the list comes which of all F&O stocks have clearly dearer calls or puts (31-Dec-2026, nifty-algo live/stock_dear.py).
 *
 * DISPLAY ONLY: nothing here feeds a signal, an alert or an order.
 */
import { istParts } from "./marketCalendar.js";

export const STOCK_PICKS_KEY = "stocks:picks:latest";
export const STOCK_PICKS_TTL_SEC = 14 * 86400;
export const STOCK_LIVE_KEY = "stocks:picks:live";
export const STOCK_LIVE_TTL_SEC = 86400;
/** Minutes after which the prices of the session are called late: they come every 5 minutes. */
const LIVE_LATE = 12;
/** Minutes of the day (IST): the list is made at 14:45 and is on the website a minute later; by 14:50 something is wrong. */
export const LIST_AT = 885;
export const LIST_DUE = 890;
/** At 15:15 the names of the list before are sold or stay, and today's are looked at once more; that is here a minute later. */
export const SETTLED_AT = "15:15";
const SETTLED_BY = 930;
const MAX_NAMES = 3;
const MAX_LIVE = 24;
const MAX_DEAR = 12; // stocks a side with dearer options
const MAX_RUNS = 18; // names of the two lists before the last one that may still run
const DAY_MS = 86400000;

const isDate = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
const isTime = (v) => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isPrice = (v) => isNum(v) && v > 0;
const isLot = (v) => Number.isInteger(v) && v > 0;
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isName = (v) => typeof v === "string" && /^[A-Z0-9&-]{1,20}$/.test(v);
const isOption = (v, side) => typeof v === "string" && /^\d{2} [A-Z][a-z]{2} \d+(\.\d+)? (CE|PE)$/.test(v) && v.endsWith(side);
const isWords = (v, most) => Array.isArray(v) && v.length <= most && v.every((x) => typeof x === "string" && x && x.length <= 80);
const orNull = (v, good) => v === null || v === undefined || good(v);
const pick = (from, keys) => Object.fromEntries(keys.map((k) => [k, from[k] ?? null]));

const goodName = (x, side) => Boolean(x) && isName(x.sym) && isPrice(x.price) && isPrice(x.level)
  && (side === "CE" ? x.level >= x.price : x.level <= x.price) && isOption(x.option, side) && isPrice(x.premium)
  && isLot(x.lot) && isWords(x.why, 6) && isWords(x.more, 12) && orNull(x.watched, isDate) && orNull(x.against, isDate)
  && orNull(x.until, isDate) && orNull(x.negation, (v) => isPrice(v) && (side === "CE" ? v <= x.price : v >= x.price));

const goodFollowUp = (x) => Boolean(x) && (x.side === "CE" || x.side === "PE") && isName(x.sym) && isOption(x.option, x.side)
  && isLot(x.lot) && isPrice(x.was) && orNull(x.now, isPrice) && orNull(x.broke, isTime)
  && orNull(x.unread, (v) => Array.isArray(v) && v.every((what) => what === "stock" || what === "option"))
  && orNull(x.day, isDate) && orNull(x.price, isPrice) && orNull(x.negation, isPrice) && orNull(x.until, isDate)
  && orNull(x.stay, (v) => ["run", "out", "over", "wrong"].includes(v) && isPrice(x.price) && isDate(x.until) && (v !== "wrong" || isPrice(x.negation)))
  && orNull(x.stock, isPrice) && orNull(x.crossed, isTime) && orNull(x.traded, isTime) && orNull(x.broke_on, isDate) && orNull(x.crossed_on, isDate) && orNull(x.own, (v) => typeof v === "boolean" && (!v || isPrice(x.negation)));
const FOLLOWED = ["day", "side", "sym", "option", "lot", "was", "now", "broke", "unread", "price", "negation", "until", "stay", "own", "crossed", "stock", "traded", "broke_on", "crossed_on"]; // _on: the date, when it was not that day

/** A stock whose calls or puts are clearly dearer: by how much of its price (%, and rupees a share), since which list, and
 *  the price whose break to watch (below it for puts, above it for calls). */
const goodDear = (x) => Boolean(x) && isPrice(x.pct) && x.pct < 100 && isPrice(x.rs) && orNull(x.since, isDate) && orNull(x.level, isPrice);
const DEAR = ["pct", "rs", "since", "level"];

/** An extra: when it is not right it is left out, and the list stays. */
function dearFromPush(raw) {
  if (!raw || !isTime(raw.at) || !isLot(raw.of)) return null;
  const good = (rows) => Array.isArray(rows) && rows.length <= MAX_DEAR && rows.every((x) => goodDear(x) && isName(x.sym));
  if (!good(raw.CE) || !good(raw.PE)) return null;
  const rows = (side) => raw[side].map((x) => pick(x, ["sym", ...DEAR]));
  const more = (side) => (isCount(raw.more?.[side]) ? raw.more[side] : 0);
  return { at: raw.at, of: raw.of, CE: rows("CE"), PE: rows("PE"), more: { CE: more("CE"), PE: more("PE") } };
}

/** An extra too: whether the names still pass at 15:15. Only when it is about the names of this list. */
function checkFromPush(raw, names) {
  if (!raw || !isTime(raw.at)) return null;
  const good = (side) => Array.isArray(raw[side]) && raw[side].length === names[side].length && raw[side].every((x, i) => Boolean(x)
    && x.sym === names[side][i].sym && orNull(x.ok, (v) => typeof v === "boolean") && typeof x.why === "string" && x.why.length <= 200);
  if (!good("CE") || !good("PE")) return null;
  const rows = (side) => raw[side].map((x) => pick(x, ["sym", "ok", "why"]));
  return { at: raw.at, CE: rows("CE"), PE: rows("PE") };
}

/** The VM's push → what is stored, or null when any part of it is not right: half a list would mislead. Never throws. */
export function picksFromPush(raw, nowMs) {
  try {
    if (!raw || raw.v !== 1 || !isDate(raw.day) || !isDate(raw.next) || raw.next <= raw.day || !isTime(raw.at)) return null;
    if (raw.day > istParts(nowMs).date || Date.parse(raw.day) < nowMs - 10 * DAY_MS) return null;
    const { nifty, last, runs, result } = raw;
    if (!nifty || !isPrice(nifty.close) || !isNum(nifty.change) || !["good", "mixed", "caution"].includes(nifty.word)
      || !isWords(nifty.against, 5)) return null;
    const names = {};
    for (const side of ["CE", "PE"]) {
      if (!Array.isArray(raw[side]) || raw[side].length > MAX_NAMES || !raw[side].every((x) => goodName(x, side))) return null;
      names[side] = raw[side].map((x) => pick(x, ["sym", "price", "level", "option", "premium", "lot", "why", "more", "watched", "against", "negation", "until"]))
        .map((x, i) => {
          const { dear } = raw[side][i];
          return { ...x, dear: goodDear(dear) && ["CE", "PE"].includes(dear.side) ? pick(dear, ["side", ...DEAR]) : null };
        });
    }
    if (last && (!isDate(last.day) || !Array.isArray(last.rows) || last.rows.length > 2 * MAX_NAMES || !last.rows.every(goodFollowUp))) return null;
    if (runs && (!Array.isArray(runs) || runs.length > MAX_RUNS || !runs.every((x) => goodFollowUp(x) && isDate(x.day)))) return null;
    const totals = {};
    for (const side of ["CE", "PE"]) {
      const r = result?.[side];
      if (!r) continue;
      if (!Array.isArray(r) || !isCount(r[0]) || !isCount(r[1]) || r[1] > r[0] || !isNum(r[2])) return null;
      totals[side] = { n: r[0], won: r[1], rupees: r[2] };
    }
    return {
      day: raw.day, at: raw.at, next: raw.next,
      nifty: pick(nifty, ["close", "change", "word", "against"]),
      ...names,
      last: last ? { day: last.day, rows: last.rows.map((x) => pick(x, FOLLOWED)) } : null,
      runs: (runs || []).map((x) => pick(x, FOLLOWED)),
      result: Object.keys(totals).length ? totals : null,
      dear: dearFromPush(raw.dear),
      check: checkFromPush(raw.check, names),
      settled: isTime(raw.settled) ? raw.settled : null,
    };
  } catch (e) {
    return null;
  }
}

/** Stores the VM's push. The list of an earlier day never replaces a later one; the same day may be sent again. */
export async function ingestStockPicks(raw, { nowMs, get, set }) {
  const picks = picksFromPush(raw, nowMs);
  if (!picks) return { ok: false, status: "PICKS_REJECTED", error: "not a usable stock list" };
  const stored = await get(STOCK_PICKS_KEY);
  if (stored?.picks?.day > picks.day) return { ok: true, status: "PICKS_NOT_NEWER" };
  if (!(await set(STOCK_PICKS_KEY, { at: nowMs, picks }, STOCK_PICKS_TTL_SEC))) {
    return { ok: false, status: "PICKS_FAILED", error: "Redis SET failed" };
  }
  return { ok: true, status: "PICKS_STORED", day: picks.day };
}

/** The VM's prices of the running session → what is stored, or null when any part of it is not right. Never throws. */
export function liveFromPush(raw, nowMs) {
  try {
    if (!raw || raw.v !== 1 || raw.day !== istParts(nowMs).date || !isTime(raw.at) || !Array.isArray(raw.rows) || !raw.rows.length
      || raw.rows.length > MAX_LIVE || !raw.rows.every((x) => goodFollowUp(x) && isDate(x.day))) return null;
    return { day: raw.day, at: raw.at, rows: raw.rows.map((x) => pick(x, FOLLOWED)) };
  } catch (e) {
    return null;
  }
}

export async function ingestStockLive(raw, { nowMs, set }) {
  const live = liveFromPush(raw, nowMs);
  if (!live) return { ok: false, status: "PRICES_REJECTED", error: "not usable stock prices" };
  if (!(await set(STOCK_LIVE_KEY, { at: nowMs, live }, STOCK_LIVE_TTL_SEC))) return { ok: false, status: "PRICES_FAILED", error: "Redis SET failed" };
  return { ok: true, status: "PRICES_STORED", at: live.at };
}

export const minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

/**
 * The prices that belong to the list on the page: { at, late, of(day, side, sym) }, or null when there are none of today or a
 * list of today is already here whose own lines are newer.
 */
export function liveFor(picks, live, nowMs) {
  const { date, minutes } = istParts(nowMs);
  if (!live || live.day !== date || picks.day > live.day) return null;
  if (picks.day === live.day && live.at <= (picks.settled || picks.at)) return null;
  const rows = new Map(live.rows.map((x) => [`${x.day}|${x.side}|${x.sym}`, x]));
  return { at: live.at, late: minutes - minutesOf(live.at) > LIVE_LATE, of: (day, side, sym) => rows.get(`${day}|${side}|${sym}`) || null };
}

/**
 * What became of the names of the list before. DONE: said with the prices of 15:15. OPEN: from the list of 14:45 on until then.
 * MISSED: 15:15 is over and nothing came, so the prices are those of the list.
 */
export function settling(picks, nowMs) {
  if (picks.settled || picks.at >= SETTLED_AT) return "DONE";
  const { date, minutes } = istParts(nowMs);
  return date > picks.day || minutes >= SETTLED_BY ? "MISSED" : "OPEN";
}

/** True while the prices change every few minutes. */
export function pricesExpected(nowMs) {
  const { minutes, dow } = istParts(nowMs);
  return dow >= 1 && dow <= 5 && minutes >= 560 && minutes < SETTLED_BY;
}

/**
 * CURRENT: the list is meant for today or for the next session.
 * WAITING: today's own list should be here by now.
 * OLD: the day it was meant for is over.
 */
export function picksState(picks, nowMs) {
  const { date, minutes } = istParts(nowMs);
  if (date > picks.next) return "OLD";
  return date === picks.next && minutes >= LIST_DUE ? "WAITING" : "CURRENT";
}

/** True while a newer list may come in at any minute, so the page looks once a minute instead of every quarter of an hour. */
export function newListExpected(picks, nowMs) {
  const { date, minutes, dow } = istParts(nowMs);
  return dow >= 1 && dow <= 5 && minutes >= LIST_AT && minutes < 945 && picks?.day !== date;
}
