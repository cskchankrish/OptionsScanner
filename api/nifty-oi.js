import {
  CANONICAL_EOD_SEED_HISTORY,
  normalizeDateToIso,
  formatIsoToDisplayDate,
  sanitizeEodHistory,
  healMisdatedResolutions,
  reconcileEodHistory,
  runEodHistoryRepairOnce,
  repairEodHistory,
  repairEodHistoryV2,
  nseTimestampIstMinutes,
  cashCheckDatesNeeded,
  eodVerdictFields,
  sentCallFromClaim,
} from "../src/eodTrackRecord.js";
import {
  parseNseFuturesPayload,
  classifyFuturesQuadrant,
  evaluateSmartMoneyFusion,
} from "../src/smartMoneyFusion.js";
import { authorizeRequest } from "../src/webhookAuth.js";
import { isFreshPushedSnapshot } from "../src/upstoxBundle.js";
import { convertUpstoxBackfill } from "../src/upstoxBackfill.js";

import { firstLiveIndexByVolume } from "../src/sessionOpen.js";
import { fnoCloseMinsFor, fnoCloseTimeStrFor, weekdayClock, istIsoDate } from "../src/sessionClock.js";
import {
  closingAuctionNote,
  isSpotFrozenAt,
  spotWindowTouchesAuction,
  decomposeWritingDelta,
  classifyIntradayFuturesQuadrant,
  getFusionQuadrantMode,
} from "../src/flowCalc.js";
import { windowCoverage, computeDataQuality, mergeTimelines, hhmm as dqHhmm, DQ_WINDOW_MAX_GAP_MIN } from "../src/dataQuality.js";
import { getCarryConfig, readCarryAutomation, carryClaimKey, storeFromCommand as carryStoreFromCommand } from "../src/carryBridge.js";
import { buildEodCard, formatEodCardLines } from "../src/eodCard.js";
import { keys as scKeys, recordReading, recordFlowPoint, completePendingEod, finaliseDay, scStoreFromCommand, settingsSnapshot, SC_CLOSE_MEASURE_MINS, timelineKeysFor } from "../src/scorecard.js";
import { getTurnConfig } from "../src/turnTracker.js";
import { evaluateShadowTraps, getTrapShadowConfig, compactTrapShadow } from "../src/trapShadow.js";
import { PRICE_DEADBAND_PCT, OI_DEADBAND_PCT } from "../src/smartMoneyFusion.js";
import { INTRADAY_PRICE_DEADBAND_PCT, INTRADAY_OI_DEADBAND_PCT, getIntradayQuadrantWindowMins } from "../src/flowCalc.js";
import { getFlowBridgeConfig } from "../src/flowBridge.js";
import { describeCarryConfig } from "../src/carryBridge.js";
export { buildEodCard, formatEodCardLines };
import { computeTurnTracker, dispatchTurnAlert } from "../src/turnTracker.js";
import { sendTurnCopies, turnCopyChatIds } from "../src/turnCopies.js";
import { istParts, getSessionKindForDate, isMuhuratTomorrow, getSessionDayOfWeek } from "../src/marketCalendar.js";
import { getSwingConfig, shouldCaptureSwing, runSwingCapture, loadSwingHistory, lastDates, swingKeys } from "../src/swingSummary.js";
import { rebaseOiOnPrevClose, liveDataSessionDate, prevCloseCandidateDates } from "../src/prevCloseOi.js";
import { summariseAtmIv } from "../src/ivShadow.js";
import { macroTickFields, buildMacroView } from "../src/macroPanel.js";
import { BRENT_KEY } from "../src/brentQuote.js";
import { STOCK_LIVE_KEY, STOCK_PICKS_KEY } from "../src/stockPicks.js";
import { longPctOf } from "../src/holdShadow.js";
import { stepPositioning, positioningKey, positioningLastKey } from "../src/optionPositioning.js";
import { computeDayType } from "../src/dayTypeModel.js";
import { stepFixedRange } from "../src/dayRangeFixed.js";
import { saveSwingDay } from "../src/swingLevels.js";
import { holdEodAfterWindow, holdSentDecision } from "../src/eodHold.js";
import { readPcrDay, stbtPcrVeto } from "../src/pcrDay.js";
import { dailyAlertMinute, dispatchDailyAlerts, dailyAlertSwitches } from "../src/dailyAlerts.js";
import { stepOpeningRange } from "../src/dayBias.js";
import { computeDayPlan, planTelegramLine } from "../src/dayPlan.js";
import {
  timelineStoreMode, isoOfDateKey, tlHashKey, tlBackfillHashKey, TL_TTL_SEC, readHashTicks, readHashMissing,
  writeHashTicks, readDayTimeline, ticksToWrite, stripTimelineForStore,
} from "../src/timelineStore.js";

let cache = {
  data: null,
  timestamp: 0,
};

let cacheByExpiry = new Map();
let lastKnownExpiryDates = [
  "09-Nov-2026",
  "17-Nov-2026",
  "23-Nov-2026",
  "01-Dec-2026",
  "08-Dec-2026"
];

/**
 * Floor/roof migration text vs this instance's previous reading. When that reading is more than
 * DQ_WINDOW_MAX_GAP_MIN minutes old the text says so (data gap; not a continuous migration) and
 * the coverage verdict is not ok. Pure.
 */
export function describeFloorRoofShift({ previous = {}, nowMins, floor, roof }) {
  const prevAt = previous?.atMins;
  const gapMin = Number.isFinite(prevAt) ? nowMins - prevAt : null;
  const gapNote = gapMin !== null && gapMin > DQ_WINDOW_MAX_GAP_MIN
    ? ` — compared with the ${dqHhmm(prevAt)} reading, ${gapMin} min earlier (data gap; not a continuous migration)`
    : "";
  const one = (name, prev, cur) => {
    if (prev === null || prev === undefined) return `${name} at ${cur} (no earlier reading to compare)`;
    if (prev !== cur) return `${name} moved from ${prev} to ${cur}${gapNote}`;
    return `${name} holding steady at ${cur}${gapNote}`;
  };
  const hasPrev = previous?.floor !== null && previous?.floor !== undefined;
  return {
    floorShift: one("Floor", previous?.floor, floor),
    roofShift: one("Roof", previous?.roof, roof),
    coverage: gapNote
      ? { ok: false, text: `not enough data for floor/roof migration (previous reading ${dqHhmm(prevAt)}, ${gapMin} min earlier)` }
      : { ok: hasPrev ? true : null, text: hasPrev ? null : "no earlier reading to compare" },
  };
}

// Stale-open detection for the session anchor. Evidence 13-Nov-2026: the 09:15 and 09:16 ticks
// carried a carry-over futures quote (25314, OI 216128) while spot was live — basis 104 / 161 vs
// 16–54 on every later tick, OI 1.6–1.8% above every later reading. Anchoring there pinned the day
// quadrant at LONG_UNWINDING for 377 of 378 minutes. A candidate is stale when, against the median
// of the valid ticks that follow it, its basis differs by more than max(30 pts, 0.12% of price) or
// its combined OI differs by more than 1%.
export const ANCHOR_STALE_BASIS_MIN_PTS = 30;
export const ANCHOR_STALE_BASIS_PCT = 0.12; // % of the futures price
export const ANCHOR_STALE_OI_PCT = 1; // % of the followers' median combined OI
export const ANCHOR_FOLLOWERS_MAX = 5; // compare with up to the next 5 valid ticks …
export const ANCHOR_FOLLOWERS_WINDOW_MIN = 10; // … within 10 minutes of the candidate
export const ANCHOR_FOLLOWERS_MIN = 3; // fewer followers → cannot judge yet (provisional)
export const ANCHOR_MAX_CANDIDATES = 15; // bounded search before falling back to the first valid tick

const anchorMedian = (xs) => {
  const s = xs.slice().sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};

/**
 * "Since open" futures anchor for the intraday basis delta, session OI change and session price
 * change. Valid ticks have a futures price, futures OI and spot (> 0, not a frozen-auction spot,
 * not a synthetic placeholder, |basis| < 2% of price). The anchor is the first valid tick whose
 * futures quote is plausibly LIVE — consistent in basis and OI with the valid ticks that follow it
 * (see ANCHOR_STALE_*); stale carry-over quotes at the open are skipped (`skippedStaleTicks`).
 * Before that test, valid ticks before the first live tick by the cumulative futures volume reset
 * (`futVolume`, src/sessionOpen.js firstLiveIndexByVolume) are never candidates
 * (`volumeResetSkipped`, also counted in `skippedStaleTicks`); without volume data nothing changes.
 * `provisional: true` when the chosen tick could not yet be checked (too few ticks so far) or when
 * every early candidate failed and the first valid (after a volume reset: first live) tick is used
 * as a fallback (`reason` says why).
 * Recomputed from the timeline on every call, so a provisional anchor self-corrects.
 * Otherwise a stored Redis baseline that passes the validity checks (a reading taken with
 * futPrice 0 is rejected). Returns null when no valid anchor exists — callers must then report
 * "unavailable", never 0. Pure.
 */
export function pickSessionFuturesAnchor({ timeline = [], cachedBase = null } = {}) {
  const ok = (fut, spot) => Number(fut) > 0 && Number(spot) > 0 && Math.abs(Number(fut) - Number(spot)) < 0.02 * Number(fut);
  const valid = (Array.isArray(timeline) ? timeline : [])
    .filter((p) => p && Number.isFinite(Number(p.minutes)) && p.synthetic !== true && !p.spotFrozen)
    .filter((p) => ok(p.futPrice, p.spot) && Number(p.futCombinedOI) > 0)
    .slice()
    .sort((a, b) => a.minutes - b.minutes);
  const buildAnchor = (t, extra) => ({
    source: "timeline",
    time: t.time || dqHhmm(t.minutes),
    minutes: t.minutes,
    futPrice: Number(t.futPrice),
    spot: Number(t.spot),
    futCombinedOI: Number(t.futCombinedOI),
    rawBasis: Number((Number(t.futPrice) - Number(t.spot)).toFixed(2)),
    ...extra,
  });
  if (valid.length) {
    const basisOf = (p) => Number(p.futPrice) - Number(p.spot);
    const lastMin = Number(valid[valid.length - 1].minutes);
    // Carry-over ticks by the cumulative futures volume reset (src/sessionOpen.js, same rule as the
    // scorecard): every valid tick before the first live one is never a candidate. No volume → 0.
    const live = firstLiveIndexByVolume(valid.map((p) => ({ minutes: Number(p.minutes), volume: p.futVolume })));
    const liveStart = live.index > 0 ? live.index : 0;
    const limit = Math.min(valid.length, liveStart + ANCHOR_MAX_CANDIDATES);
    const build = (t, extra) => buildAnchor(t, { ...extra, volumeResetSkipped: liveStart });
    for (let i = liveStart; i < limit; i++) {
      const c = valid[i];
      const cMin = Number(c.minutes);
      const followers = valid
        .slice(i + 1, i + 1 + ANCHOR_FOLLOWERS_MAX)
        .filter((p) => Number(p.minutes) - cMin <= ANCHOR_FOLLOWERS_WINDOW_MIN);
      if (followers.length < ANCHOR_FOLLOWERS_MIN) {
        // Window still filling (start of session) → best guess so far, re-judged on the next call.
        if (lastMin - cMin < ANCHOR_FOLLOWERS_WINDOW_MIN) {
          return build(c, {
            provisional: true,
            skippedStaleTicks: i,
            reason: `only ${followers.length} tick(s) after ${c.time || dqHhmm(cMin)} so far — anchor not yet confirmed live`,
          });
        }
        // Sparse capture: the window has closed with too few ticks to judge — accept as before.
        return build(c, { provisional: false, skippedStaleTicks: i, reason: "too few ticks in the following window to check for a stale quote" });
      }
      const price = Number(c.futPrice);
      const basisTol = Math.max(ANCHOR_STALE_BASIS_MIN_PTS, (ANCHOR_STALE_BASIS_PCT / 100) * price);
      const basisOff = Math.abs(basisOf(c) - anchorMedian(followers.map(basisOf)));
      const medOi = anchorMedian(followers.map((p) => Number(p.futCombinedOI)));
      const oiOffPct = (Math.abs(Number(c.futCombinedOI) - medOi) / medOi) * 100;
      if (basisOff <= basisTol && oiOffPct <= ANCHOR_STALE_OI_PCT) {
        return build(c, { provisional: false, skippedStaleTicks: i });
      }
    }
    // Every early candidate looked stale — never lose the anchor over a noisy open. After a volume
    // reset, fall back to the first LIVE tick (never a carry-over quote).
    if (liveStart > 0) {
      return build(valid[liveStart], {
        provisional: true,
        skippedStaleTicks: liveStart,
        reason: `all first ${limit - liveStart} live ticks disagreed with the ticks after them — using the first live tick (after the futures volume reset)`,
      });
    }
    return build(valid[0], {
      provisional: true,
      skippedStaleTicks: 0,
      reason: `all first ${limit} valid ticks disagreed with the ticks after them — using the first valid tick`,
    });
  }
  const b = cachedBase;
  if (b && Number(b.openPrice) > 0 && Number(b.openOI) > 0 && Number.isFinite(Number(b.openBasis)) &&
      Math.abs(Number(b.openBasis)) < 0.02 * Number(b.openPrice)) {
    return {
      source: "redis-baseline",
      time: b.time || (Number(b.timestamp) > 0 ? new Date(Number(b.timestamp)).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false }) : null),
      minutes: null,
      futPrice: Number(b.openPrice),
      spot: Number(b.openSpot) > 0 ? Number(b.openSpot) : null,
      futCombinedOI: Number(b.openOI),
      rawBasis: Number(Number(b.openBasis).toFixed(2)),
    };
  }
  return null;
}

// Previous floor/roof reading of THIS instance and when it was taken (IST minutes). Starts empty:
// the old hard-coded 22600/22800 made every cold instance report a fake "migration".
let previousState = {
  floor: null,
  roof: null,
  atMins: null,
};

let intradayHistory = [];
let sessionDate = "";
// Per-minute timeline hash (src/timelineStore.js): the minutes this instance knows the day's hash
// holds, and the write in flight (awaited before a snapshot that refers to the hash is stored).
let tlKnown = { key: "", minutes: new Set() };
let tlPendingWrite = null;
// Last confirmed timeline anchor written to the Redis futures baseline (dedupes the write only).
let lastSavedAnchorBaselineKey = "";

// Previous session's recorded close (swing day summary) for the close-to-close whole-day OI
// (src/prevCloseOi.js). Only the expected session's summary is cached for the day; a miss, a Redis
// error or an older fallback summary is re-checked after PREV_CLOSE_RETRY_MS. One load in flight per
// instance; each refresh waits at most PREV_CLOSE_MAX_WAIT_MS (less near its deadline) and otherwise
// proceeds with the since-open reading.
export const PREV_CLOSE_RETRY_MS = 60 * 1000;
export const PREV_CLOSE_MAX_WAIT_MS = 1500;
let prevCloseDayCache = { dataDate: null, day: null, exact: false, fetchedAt: 0 };
let prevCloseInFlight = null; // { dataDate, promise }
let prevCloseLoaderOverride = null;
export function __setPrevCloseLoaderForTests(fn) {
  prevCloseLoaderOverride = typeof fn === "function" ? fn : null;
  prevCloseDayCache = { dataDate: null, day: null, exact: false, fetchedAt: 0 };
  prevCloseInFlight = null;
}
async function fetchPrevCloseDay(dataDate) {
  if (prevCloseLoaderOverride) return { day: await prevCloseLoaderOverride(dataDate), exact: true, error: false };
  if (!REDIS_URL || !REDIS_TOKEN) return { day: null, exact: false, error: false };
  const store = scStoreFromCommand(redisRestCommand);
  let error = false;
  // loadSwingHistory swallows mget errors; record them so a Redis blip is not read as "not recorded".
  const mget = async (ks) => {
    try {
      return await store.mget(ks);
    } catch (e) {
      error = true;
      throw e;
    }
  };
  const candidates = prevCloseCandidateDates(dataDate);
  const { days } = await loadSwingHistory({ mget, dates: candidates });
  const byDate = new Map(days.map((d) => [d.date, d]));
  const day = candidates.map((d) => byDate.get(d)).find(Boolean) || null;
  if (day || error) return { day, exact: Boolean(day), error };
  // No summary for the expected session: pass the latest one on file so the gap is named.
  const t0 = Date.parse(`${dataDate}T00:00:00Z`);
  const back = [];
  for (let k = 1; k <= 10; k++) back.push(new Date(t0 - k * 86400000).toISOString().slice(0, 10));
  const older = await loadSwingHistory({ mget, dates: back.filter((d) => !candidates.includes(d)) });
  return { day: older.days.length ? older.days[older.days.length - 1] : null, exact: false, error };
}
/**
 * { day, status }: status "ok" (a summary was found), "none" (nothing on file), "error" (Redis
 * failed; backed off for PREV_CLOSE_RETRY_MS so a degraded Redis does not slow every refresh) or
 * "timeout" (not loaded within the wait; the load carries on in the background).
 */
async function loadPrevCloseDay(dataDate, maxWaitMs = PREV_CLOSE_MAX_WAIT_MS) {
  if (!dataDate) return { day: null, status: "none" };
  const cached = () => {
    const c = prevCloseDayCache;
    return c.dataDate === dataDate ? { day: c.day, status: c.day ? "ok" : c.status || "none" } : null;
  };
  const c = prevCloseDayCache;
  if (c.dataDate === dataDate && (c.exact || Date.now() - c.fetchedAt < PREV_CLOSE_RETRY_MS)) return cached();
  if (!(maxWaitMs > 0)) return cached() || { day: null, status: "timeout" };
  if (!prevCloseInFlight || prevCloseInFlight.dataDate !== dataDate) {
    const keepSameDate = () => (prevCloseDayCache.dataDate === dataDate ? prevCloseDayCache.day : null);
    const promise = fetchPrevCloseDay(dataDate)
      .catch(() => ({ day: null, exact: false, error: true }))
      .then((r) => {
        const day = r.error ? r.day || keepSameDate() : r.day;
        const status = day ? "ok" : r.error ? "error" : "none";
        prevCloseDayCache = { dataDate, day, exact: !r.error && r.exact, status, fetchedAt: Date.now() };
        return { day, status };
      })
      .finally(() => {
        if (prevCloseInFlight?.promise === promise) prevCloseInFlight = null;
      });
    prevCloseInFlight = { dataDate, promise };
  }
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), maxWaitMs);
  });
  try {
    const r = await Promise.race([prevCloseInFlight.promise, timeout]);
    // Timed out: use whatever is cached for this date.
    return r || cached() || { day: null, status: "timeout" };
  } finally {
    clearTimeout(timer);
  }
}

// Upstash Redis / Vercel KV REST integration (Zero extra npm packages needed)
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || process.env.REDIS_REST_URL || process.env.UPSTASH_REDIS_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || process.env.REDIS_REST_TOKEN || process.env.UPSTASH_REDIS_TOKEN;

export const DEFAULT_EOD_SEED_HISTORY = CANONICAL_EOD_SEED_HISTORY;

// ── Generic Upstash REST helpers (used by the EOD radar dispatcher) ──
// Upstash REST accepts a JSON command array POSTed to the base URL.
export async function redisRestCommand(args) {
  if (!REDIS_URL || !REDIS_TOKEN) throw new Error("Redis not configured");
  const res = await fetch(REDIS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) throw new Error(`Redis command failed: HTTP ${res.status}`);
  const json = await res.json();
  if (json && json.error) throw new Error(`Redis command error: ${json.error}`);
  return json ? json.result : null;
}

export async function redisRestGet(key) {
  try {
    const result = await redisRestCommand(["GET", key]);
    if (result === null || result === undefined) return null;
    try {
      return typeof result === "string" ? JSON.parse(result) : result;
    } catch (e) {
      return result;
    }
  } catch (e) {
    return null;
  }
}

export async function redisRestSet(key, value, exSeconds = 86400) {
  try {
    const body = typeof value === "string" ? value : JSON.stringify(value);
    const result = await redisRestCommand(["SET", key, body, "EX", String(exSeconds)]);
    return result === "OK";
  } catch (e) {
    return false;
  }
}

/** Atomic claim: SET key value NX EX ttl. Returns true only for the single caller that created the key. */
export async function redisRestSetNx(key, value, exSeconds = 86400) {
  const body = typeof value === "string" ? value : JSON.stringify(value);
  const result = await redisRestCommand(["SET", key, body, "NX", "EX", String(exSeconds)]);
  return result === "OK";
}

export async function redisRestDel(key) {
  try {
    await redisRestCommand(["DEL", key]);
    return true;
  } catch (e) {
    return false;
  }
}

// ── EOD carry radar schedule ──
// Scheduled alerts run 14:15–15:38 IST: 15-minute slots 14:15, 14:30, 14:45, 15:00, then
// 5-minute slots 15:05 … 15:35 (15:35 = last scheduled update before the F&O close: 15:40, 15:45 from 7-Dec-2026).
export const EOD_WINDOW_START_MINS = 855; // 14:15 IST
export const EOD_WINDOW_END_MINS = 938; // 15:38 IST
export const EOD_FIVE_MIN_SLOTS_FROM = 905; // 15:05 IST
export const EOD_LAST_SLOT_MINS = 935; // 15:35 IST

/** Slot start (IST minutes) for a minute inside the EOD window, or null outside it. */
export function getEodSlotMinutes(istMinutes) {
  if (!Number.isFinite(istMinutes)) return null;
  if (istMinutes < EOD_WINDOW_START_MINS || istMinutes > EOD_WINDOW_END_MINS) return null;
  if (istMinutes < EOD_FIVE_MIN_SLOTS_FROM) return Math.floor(istMinutes / 15) * 15;
  return Math.min(EOD_LAST_SLOT_MINS, Math.floor(istMinutes / 5) * 5);
}

function minsToHHMM(mins) {
  return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
}

/**
 * Carry category of an eodDecision, keyed on `bias` as set by calculateEODDecision:
 * "BULLISH" (verdict "CARRY NIFTY CE (BTST)") → BTST, "BEARISH" ("CARRY NIFTY PE (STBT)") → STBT,
 * anything else ("NEUTRAL", verdict "EXIT TO CASH / DO NOT CARRY") → NO_CARRY.
 */
export function getEodCarryCategory(eodDecision) {
  const bias = eodDecision?.bias;
  if (bias === "BULLISH") return "BTST";
  if (bias === "BEARISH") return "STBT";
  return "NO_CARRY";
}

export function getEodFlipMinGapSeconds() {
  const v = Number(process.env.EOD_FLIP_MIN_GAP_SECONDS);
  return Number.isFinite(v) && v > 0 ? v : 120;
}

/**
 * BTST/STBT carry radar dispatcher (scheduled slots + immediate flip alerts).
 *
 * Slots: atomic SET NX claim on `nifty:eod_slot_dispatched:<date>:<HH:MM>` BEFORE sending,
 * released on send failure so a later poll in the same slot can retry.
 *
 * Flips: when the carry category (see getEodCarryCategory) differs from the category of the
 * last EOD message actually sent today (`nifty:eod_last_sent:<date>`, written only after a
 * successful send), an alert is sent immediately. Concurrency: atomic claim on
 * `nifty:eod_flip_claim:<date>:<FROM>-<TO>:<bucket>` (bucket = flip-gap-sized time bucket),
 * released on failure. Throttle: at most one flip alert per EOD_FLIP_MIN_GAP_SECONDS (default
 * 120s); because the throttle is purely time-since-last-flip, a flip is never held back longer
 * than that gap (plus one poll interval). If a slot is also due, ONE merged message is sent.
 *
 * Without Redis (or if a claim errors) nothing is sent, except for the explicit authenticated
 * `test=eod_alert` path which bypasses dedupe.
 */
export async function dispatchEodRadarAlert({
  istMinutes,
  istDateStr,
  isEodTest = false,
  eodDecision,
  spot,
  floorStrike,
  roofStrike,
  deps = {},
}) {
  const hasRedis = deps.hasRedis !== undefined ? deps.hasRedis : Boolean(REDIS_URL && REDIS_TOKEN);
  const setNx = deps.setNx || redisRestSetNx;
  const set = deps.set || redisRestSet;
  const get = deps.get || redisRestGet;
  const del = deps.del || redisRestDel;
  const nowMs = deps.now ? deps.now() : Date.now();
  const flipGapSec = deps.flipGapSeconds || getEodFlipMinGapSeconds();
  const flipClaimTtl = Math.max(60, Math.ceil(flipGapSec * 2));
  const sendAlert = deps.sendAlert || (async (...args) => {
    const { sendTelegramEODAlert } = await import("./tv-webhook.js");
    return sendTelegramEODAlert(...args);
  });

  if (isEodTest) {
    const slotTimeStr = "15:15";
    const sent = await sendAlert(eodDecision, spot, floorStrike, roofStrike, slotTimeStr);
    return { status: "TEST_SENT", sent: Boolean(sent), slotTimeStr };
  }

  const slotMins = getEodSlotMinutes(istMinutes);
  if (slotMins === null) return { status: "OUTSIDE_WINDOW", sent: false };
  const slotTimeStr = minsToHHMM(slotMins);
  const nowTimeStr = minsToHHMM(Math.floor(istMinutes));
  const slotKey = `nifty:eod_slot_dispatched:${istDateStr}:${slotTimeStr}`;
  const lastSentKey = `nifty:eod_last_sent:${istDateStr}`;

  if (!hasRedis) return { status: "NO_REDIS_SKIPPED", sent: false, slotTimeStr };

  const category = getEodCarryCategory(eodDecision);
  let lastSent = null;
  try {
    lastSent = await get(lastSentKey);
  } catch (e) {
    lastSent = null;
  }
  if (lastSent && typeof lastSent !== "object") lastSent = null;
  const flipDue = Boolean(lastSent && lastSent.category && lastSent.category !== category);

  // 1. Flip claim first, so the poll that owns the flip also owns any slot due right now
  //    (one merged message instead of a flip + a slot from two concurrent polls).
  let flipKey = null;
  let flipThrottled = false;
  if (flipDue) {
    const lastFlipMs = lastSent.lastFlipAt ? Date.parse(lastSent.lastFlipAt) : NaN;
    flipThrottled = Number.isFinite(lastFlipMs) && nowMs - lastFlipMs < flipGapSec * 1000;
    if (!flipThrottled) {
      const bucket = Math.floor(nowMs / (flipGapSec * 1000));
      const candidate = `nifty:eod_flip_claim:${istDateStr}:${lastSent.category}-${category}:${bucket}`;
      let flipClaimed = false;
      try {
        flipClaimed = await setNx(candidate, { claimedAt: new Date(nowMs).toISOString(), state: "SENDING" }, flipClaimTtl);
      } catch (e) {
        console.error("EOD flip dedupe claim failed; not sending:", e.message);
        return { status: "CLAIM_ERROR", sent: false, slotTimeStr };
      }
      // Another poll owns this flip (and will also take any due slot): stay quiet.
      if (!flipClaimed) return { status: "FLIP_ALREADY_CLAIMED", sent: false, slotTimeStr, flip: true };
      flipKey = candidate;
    }
  }

  // 2. Slot claim.
  let slotClaimed = false;
  try {
    slotClaimed = await setNx(slotKey, { claimedAt: new Date(nowMs).toISOString(), state: "SENDING" }, 86400);
  } catch (e) {
    console.error("EOD radar dedupe claim failed; not sending:", e.message);
    if (flipKey) await del(flipKey);
    return { status: "CLAIM_ERROR", sent: false, slotTimeStr };
  }

  if (!flipKey && !slotClaimed) {
    return { status: flipThrottled ? "FLIP_THROTTLED" : "ALREADY_CLAIMED", sent: false, slotTimeStr, flip: flipDue };
  }

  // Whenever the category changed and we send at all, the message is flip-labelled
  // (a throttled flip may still ride along with a due slot: still one message).
  const isFlipMessage = flipDue;
  const opts = {
    isScheduledSlot: slotClaimed,
    isLastScheduled: slotClaimed && slotMins === EOD_LAST_SLOT_MINS,
    flip: isFlipMessage
      ? {
          fromCategory: lastSent.category,
          toCategory: category,
          fromScore: lastSent.score,
          toScore: eodDecision?.score,
          fromVerdict: lastSent.verdict,
          fromTime: lastSent.time,
          toTime: nowTimeStr,
        }
      : null,
  };
  const msgTimeStr = slotClaimed ? slotTimeStr : nowTimeStr;

  let sent = false;
  try {
    sent = await sendAlert(eodDecision, spot, floorStrike, roofStrike, msgTimeStr, opts);
  } catch (e) {
    console.error("EOD radar send failed:", e.message);
    sent = false;
  }

  if (!sent) {
    if (slotClaimed) await del(slotKey);
    if (flipKey) await del(flipKey);
    return { status: "SEND_FAILED_RELEASED", sent: false, slotTimeStr, flip: isFlipMessage };
  }

  const sentAtIso = new Date(nowMs).toISOString();
  if (slotClaimed) await set(slotKey, { sentAt: sentAtIso, state: "SENT", flip: isFlipMessage }, 86400);
  if (flipKey) await set(flipKey, { sentAt: sentAtIso, state: "SENT" }, flipClaimTtl);
  await set(lastSentKey, {
    category,
    score: eodDecision?.score ?? null,
    verdict: eodDecision?.verdict ?? null,
    time: nowTimeStr,
    sentAt: sentAtIso,
    kind: slotClaimed ? (isFlipMessage ? "SLOT_FLIP" : "SLOT") : "FLIP",
    lastFlipAt: isFlipMessage ? sentAtIso : (lastSent?.lastFlipAt || null),
  }, 86400);

  const status = slotClaimed ? (isFlipMessage ? "SENT_SLOT_WITH_FLIP" : "SENT") : "FLIP_SENT";
  return { status, sent: true, slotTimeStr, flip: isFlipMessage, category };
}

// ── Test hooks for module-level session state ──
export function __getIntradayHistoryForTests() {
  return intradayHistory;
}
export function __resetSessionStateForTests() {
  intradayHistory = [];
  sessionDate = "";
  tlKnown = { key: "", minutes: new Set() };
  tlPendingWrite = null;
  cache = { data: null, timestamp: 0 };
  cacheByExpiry = new Map();
  lastEodRows = null;
}

export function getActiveExpiryDate(contractExpiry) {
  if (contractExpiry && typeof contractExpiry === "string" && contractExpiry.trim().length > 0) {
    const trimmed = contractExpiry.trim();
    const expDate = new Date(trimmed);
    const nowIst = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
    if (!isNaN(expDate.getTime()) && expDate >= new Date(nowIst.getFullYear(), nowIst.getMonth(), nowIst.getDate() - 1)) {
      return trimmed;
    }
  }

  // NSE Special Holiday / Diwali Schedule (Diwali Muhurat week special Monday 09-Nov-2026 expiry)
  const istDate = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const year = istDate.getFullYear();
  const month = istDate.getMonth(); // 10 = Nov
  const date = istDate.getDate();
  const mins = istDate.getHours() * 60 + istDate.getMinutes();

  if (year === 2026 && month === 10) {
    if (date <= 9 && (date < 9 || mins <= 930)) {
      return "09-Nov-2026";
    }
  }

  // Standard upcoming Thursday in IST
  const day = istDate.getDay(); // 0 = Sun, 4 = Thu
  let daysUntilThu = (4 - day + 7) % 7;
  if (day === 4 && mins > 930) {
    daysUntilThu = 7;
  }
  const expiryDate = new Date(istDate.getTime() + daysUntilThu * 86400000);
  const d = String(expiryDate.getDate()).padStart(2, "0");
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const m = monthNames[expiryDate.getMonth()];
  const y = expiryDate.getFullYear();
  return `${d}-${m}-${y}`;
}

export function isTodayExpiryDate(expiryStr, currentDate = new Date()) {
  if (!expiryStr || typeof expiryStr !== "string") return false;
  const istDate = new Date(currentDate.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const d = String(istDate.getDate()).padStart(2, "0");
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const m = monthNames[istDate.getMonth()];
  const y = istDate.getFullYear();
  const todayStr = `${d}-${m}-${y}`;
  return expiryStr.trim().toLowerCase() === todayStr.toLowerCase();
}

export function getActiveMonthlyExpiry(expiryDates = [], currentDate = new Date()) {
  if (!Array.isArray(expiryDates) || expiryDates.length === 0) return "";
  const istDate = new Date(currentDate.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const dayOfMonth = istDate.getDate();
  const currentMonthIdx = istDate.getMonth();
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  
  // Rule: If <= 15th, use current month's monthly expiry. If > 15th, roll to next month's monthly expiry
  // (year rolls over when rolling from December to January)
  let targetMonthIdx = currentMonthIdx;
  let targetYear = istDate.getFullYear();
  if (dayOfMonth > 15) {
    targetMonthIdx = (currentMonthIdx + 1) % 12;
    if (currentMonthIdx === 11) targetYear += 1;
  }
  const targetKey = targetYear * 12 + targetMonthIdx;
  const lowerMonths = monthNames.map(m => m.toLowerCase());

  // Parse "DD-Mon-YYYY" entries; skip non-strings and malformed values.
  const parsed = [];
  for (const raw of expiryDates) {
    if (typeof raw !== "string") continue;
    const parts = raw.trim().split("-");
    if (parts.length !== 3) continue;
    const day = Number(parts[0]);
    const mIdx = lowerMonths.indexOf(parts[1].toLowerCase());
    const year = Number(parts[2]);
    if (!Number.isInteger(day) || day < 1 || day > 31 || mIdx === -1 || !Number.isInteger(year)) continue;
    parsed.push({ raw, day, key: year * 12 + mIdx });
  }

  // Latest-day expiry within a month/year group (by day number, not list position).
  const lastInGroup = key => parsed
    .filter(p => p.key === key)
    .reduce((best, p) => (!best || p.day > best.day ? p : best), null);

  const exact = lastInGroup(targetKey);
  if (exact) return exact.raw;

  // Target month missing: use the earliest later month/year group instead of an arbitrary index.
  const laterKeys = parsed.map(p => p.key).filter(k => k > targetKey);
  if (laterKeys.length > 0) return lastInGroup(Math.min(...laterKeys)).raw;

  return expiryDates[expiryDates.length > 2 ? 2 : expiryDates.length - 1] || expiryDates[0] || "";
}

export function calculateDte(expiryDateStr, currentDate = new Date()) {
  if (!expiryDateStr || typeof expiryDateStr !== "string") return 0;
  const parts = expiryDateStr.split("-");
  if (parts.length < 3) return 0;
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mIdx = monthNames.indexOf(parts[1]);
  if (mIdx === -1) return 0;
  const exp = new Date(Number(parts[2]), mIdx, Number(parts[0]), 15, 30, 0);
  const now = new Date(currentDate.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const diffMs = exp.getTime() - now.getTime();
  return Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
}

export function extractOptionChainMetrics(records = [], spot = 25000) {
  const filteredRows = records.filter(r => {
    const st = Number(r.strikePrice);
    return st && Math.abs(st - spot) <= 550;
  });

  let maxPutDoi = -Infinity;
  let floorStrike = Math.floor(spot / 100) * 100;
  let maxCallDoi = -Infinity;
  let roofStrike = Math.ceil(spot / 100) * 100 + 100;

  let totPutWriting = 0;
  let totCallWriting = 0;
  let totPutOI = 0;
  let totCallOI = 0;

  for (const r of filteredRows) {
    const strike = Number(r.strikePrice);
    const pe = r.PE || {};
    const ce = r.CE || {};

    const pDoi = Number(pe.changeinOpenInterest) || 0;
    const cDoi = Number(ce.changeinOpenInterest) || 0;
    const pOi = Number(pe.openInterest) || 0;
    const cOi = Number(ce.openInterest) || 0;

    totPutOI += pOi;
    totCallOI += cOi;

    if (pDoi > 0) totPutWriting += pDoi;
    if (cDoi > 0) totCallWriting += cDoi;

    if (strike <= spot && pDoi > maxPutDoi) {
      maxPutDoi = pDoi;
      floorStrike = strike;
    }

    if (strike >= spot && cDoi > maxCallDoi) {
      maxCallDoi = cDoi;
      roofStrike = strike;
    }
  }

  const deltaPcr = calculateDeltaPcr(totPutWriting, totCallWriting);
  const pcr = Number((totPutOI / (totCallOI || 1)).toFixed(2));

  return {
    totPutWriting,
    totCallWriting,
    totPutOI,
    totCallOI,
    floorStrike,
    roofStrike,
    deltaPcr,
    pcr,
  };
}

/**
 * Session state from the market calendar (src/marketCalendar.js). Weekends are closed unless the
 * IST date is in the Muhurat date list.
 *
 * Legacy field semantics (read by many consumers): `isSunday` means "this is the Muhurat session"
 * (14:00–16:00 IST), `isSaturday` means "weekend closed, reviewing Friday's settled session". An
 * ordinary Sunday is therefore isSunday=false, isSaturday=true. Prefer the explicit
 * `isMuhuratSession` / `isWeekendClosed` / `sessionKind` fields in new code.
 *
 * @param {number} [nowMs] epoch ms (defaults to now; injectable for tests)
 */
export function getMarketSessionInfo(nowMs = Date.now()) {
  const ist = istParts(nowMs);
  const day = ist.dow; // calendar day: 0 = Sun, 1..5 = Mon..Fri, 6 = Sat
  const mins = ist.minutes;
  const sessionKind = getSessionKindForDate(ist.date);
  const isMuhuratSession = sessionKind === "MUHURAT";
  const isWeekendClosed = sessionKind === "CLOSED";
  const muhuratTomorrow = isMuhuratTomorrow(nowMs);
  const isSunday = isMuhuratSession;
  const isSaturday = isWeekendClosed;
  const isWeekday = sessionKind === "WEEKDAY";

  let isLiveMarket = false;
  let isPostMarketSettled = false;
  let isPreMarket = false;
  let tradingWindow = "";
  let nextOpenDescription = "";

  if (isSunday) {
    // Sunday Diwali Muhurat Window: 14:00 opens, 14:20 - 15:20 trading, 16:00 close
    isLiveMarket = (mins >= 840 && mins <= 960);
    isPostMarketSettled = (mins > 960);
    isPreMarket = (mins < 840);
    tradingWindow = "14:20 - 15:20 IST";
    nextOpenDescription = mins < 840 ? "Opens Today 14:00 IST (Trading 14:20 - 15:20)" : "Monday 09:15 IST";
  } else if (isSaturday) {
    isLiveMarket = false;
    isPostMarketSettled = true; // Reviewing the last settled session
    isPreMarket = false;
    // A closed Mon–Fri is an NSE trading holiday (src/marketCalendar.js, since 24-Nov-2026).
    const isHoliday = day >= 1 && day <= 5;
    tradingWindow = isHoliday ? "Closed (Exchange holiday)" : "Closed (Weekend)";
    nextOpenDescription = muhuratTomorrow
      ? "🪔 Diwali Muhurat Tomorrow (Sunday) 14:00 - 16:00 IST"
      : isHoliday || day === 5 ? "Next Trading Day 09:15 IST" : "Monday 09:15 IST";
  } else {
    // Weekday (Mon - Fri)
    // F&O close by date (src/sessionClock.js): 15:40 until 4-Dec-2026, 15:45 from 7-Dec-2026.
    const closeMins = fnoCloseMinsFor(ist.date, nowMs);
    isLiveMarket = (mins >= 555 && mins <= closeMins);
    isPostMarketSettled = (mins > closeMins);
    isPreMarket = (mins < 555);
    tradingWindow = `09:15 - ${fnoCloseTimeStrFor(ist.date, nowMs)} IST`;
    nextOpenDescription = mins < 555 ? "Opens Today 09:15 IST" : "Next Trading Day 09:15 IST";
  }

  return {
    isSunday,
    isSaturday,
    isWeekday,
    isMuhuratSession,
    isWeekendClosed,
    isMuhuratTomorrow: muhuratTomorrow,
    sessionKind,
    calendarDayOfWeek: day,
    istDate: ist.date,
    isLiveMarket,
    isPostMarketSettled,
    isPreMarket,
    tradingWindow,
    nextOpenDescription,
  };
}

export async function getRedisSessionPayload() {
  if (!REDIS_URL || !REDIS_TOKEN) return null;
  try {
    const res = await fetch(`${REDIS_URL}/get/nifty_latest_session_payload_v2`, {
      headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (!json.result) return null;
    return await withStoredTimeline(typeof json.result === "string" ? JSON.parse(json.result) : json.result);
  } catch (e) {
    console.warn("Redis session payload fetch error:", e.message);
    return null;
  }
}

/**
 * A stored snapshot with its timeline back in place: snapshots written with a `timelineRef` carry
 * no `intradayTimeline` (src/timelineStore.js), so it is read from the day's hash (old key as
 * fallback). A snapshot that still carries one, or has no ref, is returned as it is. Never throws.
 */
export async function withStoredTimeline(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot.intradayTimeline) || !snapshot.timelineRef?.date) return snapshot;
  let timeline = null;
  try { timeline = await getRedisTimeline(snapshot.timelineRef.date); } catch (e) { timeline = null; }
  return { ...snapshot, intradayTimeline: Array.isArray(timeline) ? timeline : [] };
}

/**
 * @param {object} payload
 * @param {{ snapshotAt?: number, source?: string }} [opts] snapshotAt (epoch ms) must only be
 *   supplied by the live NSE fetch path; it is what the webhook uses to reject stale snapshots.
 *   source (browser|cron|poller|webhook-refresh) is stamped as `snapshotSource` for provenance.
 * @returns {Promise<{ ok: boolean, error: string|null }>} ok reflects the `nifty:flow:latest` write.
 */
export async function saveRedisSessionPayloadDetailed(payload, opts = {}) {
  if (!REDIS_URL || !REDIS_TOKEN) return { ok: false, error: "Redis not configured" };
  if (!payload) return { ok: false, error: "No payload to persist" };
  try {
    // Both snapshots refer to the day's timeline hash instead of carrying it (src/timelineStore.js),
    // once the hash write of this refresh has finished (at most 2 s); readers fetch it with
    // withStoredTimeline. Blob mode, a placeholder timeline or a failed hash write keep it inline.
    const mode = timelineStoreMode();
    if (mode !== "blob" && Array.isArray(payload.intradayTimeline) && payload.intradayTimeline.length && sessionDate) {
      let hashOk = true;
      if (tlPendingWrite) {
        let t = null;
        hashOk = await Promise.race([tlPendingWrite, new Promise((r) => { t = setTimeout(() => r(false), 2000); })]);
        clearTimeout(t);
      }
      if (hashOk) {
        payload = stripTimelineForStore(payload, sessionDate, mode);
      }
    }
    const { snapshotAt: _ignoredSnapshotAt, snapshotSource: _ignoredSource, ...payloadWithoutStamp } = payload;
    const bridgeSnapshot = {
      ...payloadWithoutStamp,
      ...(Number.isFinite(opts.snapshotAt) && opts.snapshotAt > 0 ? { snapshotAt: opts.snapshotAt } : {}),
      ...(typeof opts.source === "string" && opts.source ? { snapshotSource: opts.source } : {}),
      corridor: {
        deltaPCR: payload.deltaPcr,
        floorStrike: payload.floor,
        roofStrike: payload.roof,
        totalPutWriting: payload.totalPutWriting,
        totalCallWriting: payload.totalCallWriting,
        strikes: payload.strikes,
      },
      smartMoneyFusion: {
        primaryScenario: payload.fusion?.scenarioId,
        actionTag: payload.fusion?.eodCarryVeto,
        scoreBoost: payload.fusion?.scoreBoost,
        headline: payload.fusion?.headline,
      },
    };

    const p1 = fetch(`${REDIS_URL}/set/nifty_latest_session_payload_v2?ex=1209600`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${REDIS_TOKEN}`,
        "Content-Type": "text/plain",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(3000),
    });

    const p2 = fetch(`${REDIS_URL}/set/nifty:flow:latest?ex=86400`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${REDIS_TOKEN}`,
        "Content-Type": "text/plain",
      },
      body: JSON.stringify(bridgeSnapshot),
      signal: AbortSignal.timeout(2500),
    });

    const [r1, r2] = await Promise.allSettled([p1, p2]);
    const describe = (r) => {
      if (r.status !== "fulfilled") return r.reason?.message || String(r.reason);
      if (!r.value.ok) return `HTTP ${r.value.status}`;
      return null;
    };
    const sessionErr = describe(r1);
    if (sessionErr) console.warn("Redis session payload (v2) write failed:", sessionErr);
    // nifty:flow:latest is what the webhook verifies against, so it decides success.
    const flowErr = describe(r2);
    if (flowErr) return { ok: false, error: `Redis write of nifty:flow:latest failed: ${flowErr}` };
    return { ok: true, error: null };
  } catch (e) {
    console.warn("Redis session payload save error:", e.message);
    return { ok: false, error: `Redis write failed: ${e.message}` };
  }
}

/**
 * @param {object} payload
 * @param {{ snapshotAt?: number, source?: string }} [opts]
 * @returns {Promise<boolean>} true only when the `nifty:flow:latest` write succeeded.
 */
export async function saveRedisSessionPayload(payload, opts = {}) {
  const r = await saveRedisSessionPayloadDetailed(payload, opts);
  return r.ok;
}

let lastEodRows = null; // the track record as this instance last read or saved it, shown when a read fails

/**
 * The stored track record: { ok, rows }. ok false: it could not be read, so nothing may be saved over
 * it. ok true with rows null: nothing is stored yet.
 */
async function readRedisEodHistory() {
  if (!REDIS_URL || !REDIS_TOKEN) return { ok: false, rows: null };
  try {
    const res = await fetch(`${REDIS_URL}/get/nifty_eod_history_v3`, {
      headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (json?.error || json?.result === undefined) throw new Error(String(json?.error || "no result in the answer"));
    const rows = typeof json.result === "string" ? JSON.parse(json.result) : json.result;
    if (Array.isArray(rows) && rows.length) lastEodRows = rows;
    return { ok: true, rows };
  } catch (e) {
    console.warn("Redis EOD history fetch error:", e.message);
    return { ok: false, rows: null };
  }
}

export async function getRedisEodHistory() {
  return (await readRedisEodHistory()).rows;
}

export async function saveRedisEodHistory(historyArray) {
  if (!REDIS_URL || !REDIS_TOKEN || !Array.isArray(historyArray)) return false;
  try {
    const res = await fetch(`${REDIS_URL}/set/nifty_eod_history_v3?ex=7776000`, { // 90 days retention
      method: "POST",
      headers: {
        Authorization: `Bearer ${REDIS_TOKEN}`,
        "Content-Type": "text/plain",
      },
      body: JSON.stringify(historyArray.slice(0, 60)),
      signal: AbortSignal.timeout(2500),
    });
    return res.ok;
  } catch (e) {
    console.warn("Redis EOD history save error:", e.message);
    return false;
  }
}

/**
 * Sanitised + misdated-resolution-healed history; saves it back when the stored copy changed
 * (closed days and settled serves, where the live reconcile does not run). Never throws.
 * save false: the stored copy could not be read, so these rows are for display only.
 */
async function healAndPersistEodHistory(history, { save }) {
  const healed = healMisdatedResolutions(sanitizeEodHistory(history, { limit: 60 }));
  try {
    const before = JSON.stringify(sanitizeEodHistory(history, { limit: 60 }));
    if (save && JSON.stringify(healed) !== before) await saveRedisEodHistory(healed);
  } catch (e) { /* display data only */ }
  return healed;
}

/** A settled (cached / persisted) payload served with its track record repaired from the store. */
async function withHealedEodHistory(payload) {
  if (!payload || typeof payload !== "object") return payload;
  try {
    const stored = await readRedisEodHistory();
    let history = stored.rows;
    if (!Array.isArray(history) || !history.length) history = Array.isArray(payload.eodHistory) ? payload.eodHistory : null;
    if (!history) return payload;
    return { ...payload, eodHistory: await healAndPersistEodHistory(history, { save: stored.ok }) };
  } catch (e) {
    return payload;
  }
}

export async function getRedisFuturesSnapshot() {
  if (!REDIS_URL || !REDIS_TOKEN) return null;
  try {
    const res = await fetch(`${REDIS_URL}/get/nifty_futures_latest_v1`, {
      headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (!json.result) return null;
    return typeof json.result === "string" ? JSON.parse(json.result) : json.result;
  } catch (e) {
    return null;
  }
}

export async function saveRedisFuturesSnapshot(futuresData) {
  if (!REDIS_URL || !REDIS_TOKEN || !futuresData) return false;
  try {
    await fetch(`${REDIS_URL}/set/nifty_futures_latest_v1?ex=86400`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${REDIS_TOKEN}`,
        "Content-Type": "text/plain",
      },
      body: JSON.stringify(futuresData),
      signal: AbortSignal.timeout(2000),
    });
    return true;
  } catch (e) {
    return false;
  }
}

export async function getRedisFuturesBaseline(dateStr) {
  if (!REDIS_URL || !REDIS_TOKEN || !dateStr) return null;
  try {
    const res = await fetch(`${REDIS_URL}/get/nifty_fut_base_${encodeURIComponent(dateStr)}`, {
      headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (!json.result) return null;
    return typeof json.result === "string" ? JSON.parse(json.result) : json.result;
  } catch (e) {
    return null;
  }
}

export async function saveRedisFuturesBaseline(dateStr, baselineData) {
  if (!REDIS_URL || !REDIS_TOKEN || !dateStr || !baselineData) return false;
  try {
    await fetch(`${REDIS_URL}/set/nifty_fut_base_${encodeURIComponent(dateStr)}?ex=1209600`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${REDIS_TOKEN}`,
        "Content-Type": "text/plain",
      },
      body: JSON.stringify(baselineData),
      signal: AbortSignal.timeout(2000),
    });
    return true;
  } catch (e) {
    return false;
  }
}

export function calculateDeltaPcr(totPutWriting, totCallWriting) {
  const pWriting = Number(totPutWriting) || 0;
  const cWriting = Number(totCallWriting) || 0;
  if (cWriting > 0 && pWriting > 0) {
    return Number((pWriting / cWriting).toFixed(2));
  }
  if (cWriting <= 0 && pWriting > 0) {
    return 2.5; // Call unwinding / short-covering + active put writing: Dominant Bullish flow
  }
  if (pWriting <= 0 && cWriting > 0) {
    return 0.35; // Put unwinding + active call writing: Dominant Bearish flow
  }
  if (cWriting < 0 && pWriting < 0) {
    return cWriting !== 0 ? Number((pWriting / cWriting).toFixed(2)) : 1.0;
  }
  return 1.0;
}

// One-off repair of the stored EOD track record (repairEodHistory in src/eodTrackRecord.js), claimed
// with an atomic Redis marker so exactly one refresh runs it. Per-instance flag: a warm instance
// tries the claim once, so the timeline reads happen only on the one repairing refresh.
// DISPLAY / HISTORY ONLY — nothing reads eodHistory back into a decision.
export const EOD_HISTORY_REPAIR_KEY = "nifty_eod_history_repair_v1";
// Second repair: undoes the first repair's entry prices taken from the 15:15–15:30 frozen spot
// (repairEodHistoryV2). Runs after v1's check, so a fresh database is correct in one pass.
export const EOD_HISTORY_REPAIR_V2_KEY = "nifty_eod_history_repair_v2";
const EOD_HISTORY_REPAIR_TTL_SEC = 180 * 86400;
let eodRepairChecked = false;
let eodRepairV2Checked = false;

function eodRepairTimelineReader(todayIso, timeline) {
  return async (iso) => {
    if (iso === todayIso) return Array.isArray(timeline) ? timeline : [];
    return readDayTimeline(redisRestCommand, iso, { legacyKeys: timelineKeysFor(iso), mode: timelineStoreMode() });
  };
}

/** The carry call sent to the Algo today (the day's claim), from the first minute an order can go out; null when none was sent or Redis cannot be read. */
async function readSentCall(date, nowMins) {
  if (!REDIS_URL || !REDIS_TOKEN || !(nowMins >= getCarryConfig(process.env).windowStartMins)) return null;
  try {
    return sentCallFromClaim(await redisRestGet(carryClaimKey(date)));
  } catch (e) {
    return null; // the next refresh reads it again
  }
}

export async function resolveAndSyncEodHistory({ spot, floorStrike, roofStrike, eodDecision, timeline = [], spotIsReal = false, nseDataMins = null, sentCall = null }) {
  const todayIso = getISTIsoDateStr();
  const dayName = new Date().toLocaleDateString("en-US", { timeZone: "Asia/Kolkata", weekday: "long" });
  const timeStr = `${getISTTimeStr()} IST`;
  const nowMins = getISTMinutes();
  const dayOfWeek = getSessionDayOfWeek(); // calendar-gated: 0 only on a Muhurat day

  // A failed read is not an empty record: this answer then shows the rows read last (or the built-in
  // ones) and saves nothing, so one slow read can never replace the stored record.
  const stored = await readRedisEodHistory();
  let history = stored.ok ? stored.rows : lastEodRows;
  if (!Array.isArray(history) || history.length === 0) {
    history = [...CANONICAL_EOD_SEED_HISTORY];
  }
  // A closed day (weekend or exchange holiday) has no session: never resolve outcomes or record a
  // "today" entry (stored closed-day rows are still not served). Misdated resolutions ARE repaired and
  // saved here (24-Nov-2026: a holiday-graded 23-Nov row must not wait for the next session).
  if (dayOfWeek === 6) {
    return healAndPersistEodHistory(history, { save: stored.ok });
  }

  const repairKeysRan = [];
  if (stored.ok && !eodRepairChecked) {
    eodRepairChecked = true;
    const repair = await runEodHistoryRepairOnce({
      history,
      todayIso,
      claim: () => redisRestSetNx(EOD_HISTORY_REPAIR_KEY, JSON.stringify({ at: Date.now() }), EOD_HISTORY_REPAIR_TTL_SEC),
      release: () => redisRestDel(EOD_HISTORY_REPAIR_KEY),
      getTimelineForDate: eodRepairTimelineReader(todayIso, timeline),
      repair: repairEodHistory,
    });
    if (repair.ran) {
      repairKeysRan.push(EOD_HISTORY_REPAIR_KEY);
      history = repair.history;
      console.log(`EOD history repair: ${repair.changes.length} row(s) changed, dropped ${repair.dropped.join(", ") || "none"}`);
    } else if (repair.error) {
      console.warn("EOD history repair skipped:", repair.error);
      if (repair.error.startsWith("claim failed")) eodRepairChecked = false; // Redis unreachable: try again later
    }
  }
  if (stored.ok && !eodRepairV2Checked) {
    eodRepairV2Checked = true;
    const repair = await runEodHistoryRepairOnce({
      history,
      todayIso,
      claim: () => redisRestSetNx(EOD_HISTORY_REPAIR_V2_KEY, JSON.stringify({ at: Date.now() }), EOD_HISTORY_REPAIR_TTL_SEC),
      release: () => redisRestDel(EOD_HISTORY_REPAIR_V2_KEY),
      getTimelineForDate: eodRepairTimelineReader(todayIso, timeline),
      repair: repairEodHistoryV2,
    });
    if (repair.ran) {
      repairKeysRan.push(EOD_HISTORY_REPAIR_V2_KEY);
      history = repair.history;
      console.log(`EOD history repair v2: ${repair.changes.length} row(s) changed`);
    } else if (repair.error) {
      console.warn("EOD history repair v2 skipped:", repair.error);
      if (repair.error.startsWith("claim failed")) eodRepairV2Checked = false;
    }
  }

  // No-carry check for past cash rows: read the next sessions' timelines it needs (only for rows not
  // yet checked, so after one save this reads nothing). A date Redis no longer holds comes back
  // empty and the row is marked "open not recorded".
  let timelinesByDate = null;
  if (stored.ok) {
    const clean = sanitizeEodHistory(history);
    // Plus the day of a held-verdict row (7-Dec-2026 on) still IN_PROGRESS from an earlier session:
    // its official close is read from that day's timeline (settleStaleProvisionalRows).
    const heldDays = clean.filter(r => r && r.outcome === "IN_PROGRESS" && r.verdictLock && r.isoDate < todayIso).map(r => r.isoDate);
    const need = [...new Set([...heldDays, ...cashCheckDatesNeeded(clean, todayIso)])].slice(0, 10);
    if (need.length) {
      const read = eodRepairTimelineReader(todayIso, timeline);
      timelinesByDate = {};
      for (const iso of need) {
        try {
          timelinesByDate[iso] = await read(iso);
        } catch (e) {
          // unreadable now: leave it out so the row is retried on a later refresh
        }
      }
    }
  }

  // Sanitise (closed-weekend rows dropped), settle stale in-progress rows, upsert today's row
  // (IN_PROGRESS until 15:38), resolve every PENDING row whose next session is today from the
  // first real tick of today's timeline, and record the next open of no-carry rows.
  history = reconcileEodHistory({
    history,
    todayIso,
    nowMins,
    timeStr,
    dayName,
    spot,
    floorStrike,
    roofStrike,
    eodDecision,
    todayTimeline: timeline,
    timelinesByDate,
    limit: 60,
    spotIsReal, // finalise only from NSE's real spot ...
    nseDataMins, // ... with data from after the closing-session freeze
    sentCall, // the call that went to the Algo is the day's verdict
  });

  if (stored.ok) {
    lastEodRows = history;
    if (repairKeysRan.length) {
      const saved = await saveRedisEodHistory(history);
      if (!saved) {
        // Not persisted: release the markers so a later refresh repairs again.
        for (const k of repairKeysRan) await redisRestDel(k);
      }
    } else {
      saveRedisEodHistory(history).catch(() => {});
    }
  }

  return history;
}

/** Old whole-array key of a day (blob mode, and the fallback for days stored before the hash). */
async function getRedisTimelineBlob(dateKey) {
  if (!REDIS_URL || !REDIS_TOKEN) return null;
  try {
    const cleanKey = dateKey.replace(/\//g, "-");
    const res = await fetch(`${REDIS_URL}/get/nifty_timeline_v2_${encodeURIComponent(cleanKey)}`, {
      headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (!json.result) return null;
    return typeof json.result === "string" ? JSON.parse(json.result) : json.result;
  } catch (e) {
    console.warn("Redis timeline fetch error:", e.message);
    return null;
  }
}

/**
 * A day's whole timeline for readers (history view, snapshot readers): hash or old key per
 * TIMELINE_STORE, the other one as fallback. null when nothing is stored or Redis is off.
 */
async function getRedisTimeline(dateKey) {
  if (!REDIS_URL || !REDIS_TOKEN) return null;
  const cleanKey = String(dateKey || "").replace(/\//g, "-");
  const iso = isoOfDateKey(cleanKey);
  if (!iso) return getRedisTimelineBlob(cleanKey);
  const legacyKeys = [...new Set([`nifty_timeline_v2_${cleanKey}`, ...timelineKeysFor(iso)])];
  const ticks = await readDayTimeline(redisRestCommand, iso, { legacyKeys, mode: timelineStoreMode() });
  return ticks.length ? ticks : null;
}

/**
 * Stores this refresh's timeline. blob: the whole array (as before). hash/both: only the ticks that
 * changed plus any held tick the hash lacks; both also keeps writing the whole array.
 * @param {object[]} changed ticks this refresh created or updated (ignored in blob mode)
 * @param {{ replace?: boolean }} opts replace: the day's hash is cleared first (sync endpoint)
 */
function persistTimeline(dateKey, timelineArray, changed = [], { replace = false } = {}) {
  const mode = timelineStoreMode();
  const jobs = [];
  if (mode !== "hash") jobs.push(setRedisTimeline(dateKey, timelineArray));
  if (mode !== "blob" && REDIS_URL && REDIS_TOKEN) {
    const iso = isoOfDateKey(String(dateKey || "").replace(/\//g, "-"));
    if (iso) {
      const key = tlHashKey(iso);
      if (tlKnown.key !== key) tlKnown = { key, minutes: new Set() };
      jobs.push((async () => {
        try {
          if (replace) {
            await redisRestCommand(["DEL", key]);
            tlKnown.minutes = new Set();
          }
          const toWrite = replace ? (Array.isArray(timelineArray) ? timelineArray : []) : ticksToWrite(timelineArray, changed, tlKnown.minutes);
          const written = await writeHashTicks(redisRestCommand, key, toWrite, TL_TTL_SEC);
          if (tlKnown.key === key) for (const m of written) tlKnown.minutes.add(m);
          return true;
        } catch (e) {
          console.warn("Redis timeline hash write error:", e.message);
          return false;
        }
      })());
    }
  }
  const p = Promise.all(jobs).then((r) => r.every(Boolean)).catch(() => false);
  tlPendingWrite = p;
  return p;
}

async function setRedisTimeline(dateKey, timelineArray) {
  if (!REDIS_URL || !REDIS_TOKEN || !Array.isArray(timelineArray) || timelineArray.length === 0) return false;
  try {
    const cleanKey = dateKey.replace(/\//g, "-");
    const res = await fetch(`${REDIS_URL}/set/nifty_timeline_v2_${encodeURIComponent(cleanKey)}?ex=1209600`, { // 14-day retention (preserves 7-day 1-min history easily)
      method: "POST",
      headers: {
        Authorization: `Bearer ${REDIS_TOKEN}`,
        "Content-Type": "text/plain",
      },
      body: JSON.stringify(timelineArray),
      signal: AbortSignal.timeout(2500),
    });
    return res.ok;
  } catch (e) {
    console.warn("Redis timeline save error:", e.message);
    return false;
  }
}

// Placeholder timeline shown when no real ticks exist (cold instance outside market hours). Its
// ticks are marked synthetic: they never count as data coverage, so nothing history-based is
// concluded from them (12-Nov data-quality rule).
export function getCanonicalSettledTimeline(totPut, totCall, spot, futuresMetrics) {
  const pTot = Number(totPut) || 279500;
  const cTot = Number(totCall) || 157500;
  const sp = Number(spot) || 25030.35;
  const fut = futuresMetrics ? {
    futPrice: Number(futuresMetrics.lastPrice) || (sp + 82.50),
    futCombinedOI: Number(futuresMetrics.combinedOI) || 208763,
    futChgOI: Number(futuresMetrics.combinedChgOI) || 5050,
    futBasis: Number(futuresMetrics.adjustedBasisSpread != null ? futuresMetrics.adjustedBasisSpread : futuresMetrics.rawBasis) || 18.20,
    futQuadrant: futuresMetrics.quadrant || "LONG_BUILDUP",
  } : {
    futPrice: sp + 82.50,
    futCombinedOI: 208763,
    futChgOI: 5050,
    futBasis: 18.20,
    futQuadrant: "LONG_BUILDUP",
  };

  return [
    { time: "09:15", minutes: 555, putWriting: 0, callWriting: 0, netDiff: 0, spot: sp - 25, isLiveTick: false, synthetic: true, ...fut },
    { time: "09:30", minutes: 570, putWriting: 24000, callWriting: 12000, netDiff: 12000, spot: sp - 18, isLiveTick: false, synthetic: true, ...fut },
    { time: "10:00", minutes: 600, putWriting: 55000, callWriting: 36500, netDiff: 18500, spot: sp - 10, isLiveTick: false, synthetic: true, ...fut },
    { time: "11:00", minutes: 660, putWriting: 95000, callWriting: 70000, netDiff: 25000, spot: sp - 5, isLiveTick: false, synthetic: true, ...fut },
    { time: "12:00", minutes: 720, putWriting: 135000, callWriting: 103000, netDiff: 32000, spot: sp + 8, isLiveTick: false, synthetic: true, ...fut },
    { time: "13:00", minutes: 780, putWriting: 168000, callWriting: 140000, netDiff: 28000, spot: sp + 2, isLiveTick: false, synthetic: true, ...fut },
    { time: "14:00", minutes: 840, putWriting: 195000, callWriting: 173000, netDiff: 22000, spot: sp - 12, isLiveTick: false, synthetic: true, ...fut },
    { time: "14:15", minutes: 855, putWriting: 202000, callWriting: 180000, netDiff: 22000, spot: sp - 15, isLiveTick: false, synthetic: true, ...fut },
    { time: "14:30", minutes: 870, putWriting: 225000, callWriting: 180000, netDiff: 45000, spot: sp + 5, isLiveTick: false, synthetic: true, ...fut },
    { time: "15:00", minutes: 900, putWriting: 252000, callWriting: 174000, netDiff: 78000, spot: sp + 20, isLiveTick: false, synthetic: true, ...fut },
    { time: "15:15", minutes: 915, putWriting: 268000, callWriting: 173000, netDiff: 95000, spot: sp + 28, isLiveTick: false, synthetic: true, ...fut },
    { time: "15:30", minutes: 930, putWriting: pTot, callWriting: cTot, netDiff: pTot - cTot, spot: sp, isLiveTick: false, synthetic: true, ...fut },
    { time: "15:40", minutes: 940, putWriting: pTot, callWriting: cTot, netDiff: pTot - cTot, spot: sp, isLiveTick: false, synthetic: true, ...fut },
  ];
}

export function getSessionTimelineByDate(isoDate, seed) {
  const cleanIso = normalizeDateToIso(isoDate);
  const sp = seed?.entrySpot || 25000;

  if (cleanIso === "2026-11-06") {
    return getCanonicalSettledTimeline(279500, 157500, 25030.35);
  }

  if (cleanIso === "2026-11-05") {
    // Thursday 05-Nov-2026 (Late Call Blitz scenario)
    return [
      { time: "09:15", minutes: 555, putWriting: 0, callWriting: 0, netDiff: 0, spot: 24530, isLiveTick: false, futPrice: 24590, futQuadrant: "NEUTRAL_CHOP" },
      { time: "10:00", minutes: 600, putWriting: 35000, callWriting: 15000, netDiff: 20000, spot: 24560, isLiveTick: false, futPrice: 24620, futQuadrant: "LONG_BUILDUP" },
      { time: "11:30", minutes: 690, putWriting: 85000, callWriting: 32000, netDiff: 53000, spot: 24610, isLiveTick: false, futPrice: 24680, futQuadrant: "LONG_BUILDUP" },
      { time: "13:00", minutes: 780, putWriting: 120000, callWriting: 42000, netDiff: 78000, spot: 24640, isLiveTick: false, futPrice: 24710, futQuadrant: "LONG_BUILDUP" },
      { time: "14:15", minutes: 855, putWriting: 130000, callWriting: 48000, netDiff: 82000, spot: 24630, isLiveTick: false, futPrice: 24700, futQuadrant: "LONG_BUILDUP" },
      { time: "14:30", minutes: 870, putWriting: 134000, callWriting: 75000, netDiff: 59000, spot: 24600, isLiveTick: false, futPrice: 24660, futQuadrant: "SHORT_BUILDUP" },
      { time: "15:00", minutes: 900, putWriting: 140000, callWriting: 125000, netDiff: 15000, spot: 24560, isLiveTick: false, futPrice: 24610, futQuadrant: "SHORT_BUILDUP" },
      { time: "15:15", minutes: 915, putWriting: 143000, callWriting: 152000, netDiff: -9000, spot: 24545, isLiveTick: false, futPrice: 24595, futQuadrant: "SHORT_BUILDUP" },
      { time: "15:30", minutes: 930, putWriting: 145000, callWriting: 172000, netDiff: -27000, spot: 24536.60, isLiveTick: false, futPrice: 24585, futQuadrant: "SHORT_BUILDUP" },
      { time: "15:40", minutes: 940, putWriting: 145000, callWriting: 172000, netDiff: -27000, spot: 24536.60, isLiveTick: false, futPrice: 24585, futQuadrant: "SHORT_BUILDUP" },
    ];
  }

  if (cleanIso === "2026-11-04") {
    // Wednesday 04-Nov-2026 (Bullish expansion)
    return [
      { time: "09:15", minutes: 555, putWriting: 0, callWriting: 0, netDiff: 0, spot: 23880, isLiveTick: false, futPrice: 23940, futQuadrant: "LONG_BUILDUP" },
      { time: "10:00", minutes: 600, putWriting: 42000, callWriting: 22000, netDiff: 20000, spot: 23900, isLiveTick: false, futPrice: 23960, futQuadrant: "LONG_BUILDUP" },
      { time: "11:30", minutes: 690, putWriting: 95000, callWriting: 48000, netDiff: 47000, spot: 23925, isLiveTick: false, futPrice: 23990, futQuadrant: "LONG_BUILDUP" },
      { time: "13:00", minutes: 780, putWriting: 145000, callWriting: 78000, netDiff: 67000, spot: 23940, isLiveTick: false, futPrice: 24010, futQuadrant: "LONG_BUILDUP" },
      { time: "14:15", minutes: 855, putWriting: 181000, callWriting: 105000, netDiff: 76000, spot: 23950, isLiveTick: false, futPrice: 24020, futQuadrant: "LONG_BUILDUP" },
      { time: "15:00", minutes: 900, putWriting: 205000, callWriting: 118000, netDiff: 87000, spot: 23955, isLiveTick: false, futPrice: 24030, futQuadrant: "LONG_BUILDUP" },
      { time: "15:30", minutes: 930, putWriting: 215000, callWriting: 128000, netDiff: 87000, spot: 23960.60, isLiveTick: false, futPrice: 24040, futQuadrant: "LONG_BUILDUP" },
      { time: "15:40", minutes: 940, putWriting: 215000, callWriting: 128000, netDiff: 87000, spot: 23960.60, isLiveTick: false, futPrice: 24040, futQuadrant: "LONG_BUILDUP" },
    ];
  }

  if (cleanIso === "2026-11-03") {
    // Tuesday 03-Nov-2026 (Neutral chop)
    return [
      { time: "09:15", minutes: 555, putWriting: 0, callWriting: 0, netDiff: 0, spot: 23830, isLiveTick: false, futPrice: 23880, futQuadrant: "NEUTRAL_CHOP" },
      { time: "10:30", minutes: 630, putWriting: 28000, callWriting: 32000, netDiff: -4000, spot: 23820, isLiveTick: false, futPrice: 23870, futQuadrant: "NEUTRAL_CHOP" },
      { time: "12:00", minutes: 720, putWriting: 62000, callWriting: 68000, netDiff: -6000, spot: 23815, isLiveTick: false, futPrice: 23865, futQuadrant: "NEUTRAL_CHOP" },
      { time: "13:30", minutes: 810, putWriting: 98000, callWriting: 95000, netDiff: 3000, spot: 23825, isLiveTick: false, futPrice: 23875, futQuadrant: "NEUTRAL_CHOP" },
      { time: "14:15", minutes: 855, putWriting: 115000, callWriting: 118000, netDiff: -3000, spot: 23815, isLiveTick: false, futPrice: 23865, futQuadrant: "NEUTRAL_CHOP" },
      { time: "15:30", minutes: 930, putWriting: 142000, callWriting: 145000, netDiff: -3000, spot: 23810.85, isLiveTick: false, futPrice: 23860, futQuadrant: "NEUTRAL_CHOP" },
      { time: "15:40", minutes: 940, putWriting: 142000, callWriting: 145000, netDiff: -3000, spot: 23810.85, isLiveTick: false, futPrice: 23860, futQuadrant: "NEUTRAL_CHOP" },
    ];
  }

  if (cleanIso === "2026-11-02") {
    // Monday 02-Nov-2026 (Put underwriting)
    return [
      { time: "09:15", minutes: 555, putWriting: 0, callWriting: 0, netDiff: 0, spot: 23380, isLiveTick: false, futPrice: 23430, futQuadrant: "LONG_BUILDUP" },
      { time: "11:00", minutes: 660, putWriting: 68000, callWriting: 38000, netDiff: 30000, spot: 23410, isLiveTick: false, futPrice: 23465, futQuadrant: "LONG_BUILDUP" },
      { time: "13:00", minutes: 780, putWriting: 125000, callWriting: 78000, netDiff: 47000, spot: 23430, isLiveTick: false, futPrice: 23485, futQuadrant: "LONG_BUILDUP" },
      { time: "14:15", minutes: 855, putWriting: 165000, callWriting: 105000, netDiff: 60000, spot: 23435, isLiveTick: false, futPrice: 23490, futQuadrant: "LONG_BUILDUP" },
      { time: "15:30", minutes: 930, putWriting: 198000, callWriting: 130000, netDiff: 68000, spot: 23440.80, isLiveTick: false, futPrice: 23495, futQuadrant: "LONG_BUILDUP" },
      { time: "15:40", minutes: 940, putWriting: 198000, callWriting: 130000, netDiff: 68000, spot: 23440.80, isLiveTick: false, futPrice: 23495, futQuadrant: "LONG_BUILDUP" },
    ];
  }

  // Generic fallback for any historical seed:
  const isBull = (seed?.deltaPcr || 1) >= 1.2;
  const pTot = isBull ? 160000 : 130000;
  const cTot = isBull ? 120000 : 150000;
  return [
    { time: "09:15", minutes: 555, putWriting: 0, callWriting: 0, netDiff: 0, spot: sp, isLiveTick: false },
    { time: "11:30", minutes: 690, putWriting: Math.round(pTot * 0.4), callWriting: Math.round(cTot * 0.4), netDiff: Math.round((pTot - cTot) * 0.4), spot: sp, isLiveTick: false },
    { time: "14:15", minutes: 855, putWriting: Math.round(pTot * 0.8), callWriting: Math.round(cTot * 0.8), netDiff: Math.round((pTot - cTot) * 0.8), spot: sp, isLiveTick: false },
    { time: "15:30", minutes: 930, putWriting: pTot, callWriting: cTot, netDiff: pTot - cTot, spot: sp, isLiveTick: false },
    { time: "15:40", minutes: 940, putWriting: pTot, callWriting: cTot, netDiff: pTot - cTot, spot: sp, isLiveTick: false },
  ];
}

async function syncRedisHistory(today) {
  const sessionInfo = getMarketSessionInfo();
  const isSunday = sessionInfo.isSunday;
  const openMins = isSunday ? 840 : 555;
  const closeMins = isSunday ? 960 : fnoCloseMinsFor(getISTIsoDateStr());
  const closeTimeStr = isSunday ? "16:00" : fnoCloseTimeStrFor(getISTIsoDateStr());
  const nowMins = getISTMinutes();

  // Only reset session for a brand new trading day once live market trading actually begins
  if (sessionInfo.isLiveMarket && sessionDate && sessionDate !== today) {
    intradayHistory = [];
    sessionDate = today;
    return;
  }

  if (sessionInfo.isLiveMarket && !sessionDate) {
    sessionDate = today;
  }

  // Merge the shared Redis timeline into memory on EVERY refresh (12-Nov fix). The poller, the
  // browser and the webhook run in separate function instances, each with its own memory, and
  // each writes the whole timeline back to Redis. Previously a warm instance only read Redis when
  // it held < 5 ticks, so it overwrote the shared key with its own sparse copy and other callers'
  // ticks were lost. Union by minute; this instance's tick wins for the same minute.
  if (REDIS_URL) {
    const [remote, backfill] = await Promise.all([
      readSessionTimelineForSync(sessionDate || today),
      readSessionBackfillForSync(sessionDate || today),
    ]);
    if (Array.isArray(remote) && remote.length > 0) {
      const inSession = remote.filter(pt => {
        if (!pt) return false;
        const m = pt.minutes || 0;
        // During live market: strictly only include ticks that belong to today's active session!
        // Cannot be earlier than market open, and CANNOT be in the future (greater than current minute)!
        if (sessionInfo.isLiveMarket) {
          return m >= openMins && m <= nowMins;
        }
        return m <= closeMins && (pt.time || "") <= closeTimeStr;
      });
      // Real ticks always beat backfilled copies, whichever side holds them (review 4-Dec: a warm
      // instance's backfilled copy must never overwrite a live tick another instance stored).
      const mem = intradayHistory || [];
      const real = mergeTimelines(mem.filter(pt => pt && pt.backfilled !== true), inSession.filter(pt => pt && pt.backfilled !== true));
      const copies = mergeTimelines(mem.filter(pt => pt && pt.backfilled === true), inSession.filter(pt => pt && pt.backfilled === true));
      intradayHistory = mergeTimelines(real, copies);
    }
    // Minutes rebuilt from Upstox candles after a blind spell (src/upstoxBackfill.js) have the
    // lowest priority: a real tick for the same minute always wins, whichever copy (this
    // instance's or the shared one) holds it. Only past minutes of this session are used.
    if (Array.isArray(backfill) && backfill.length > 0) {
      const usable = backfill.filter(pt => pt && pt.backfilled === true && (pt.minutes || 0) >= openMins &&
        (pt.minutes || 0) <= (sessionInfo.isLiveMarket ? nowMins : closeMins) && (pt.time || "") <= closeTimeStr);
      const all = intradayHistory || [];
      intradayHistory = mergeTimelines(all.filter(pt => pt && pt.backfilled !== true), [...all.filter(pt => pt && pt.backfilled === true), ...usable]);
    }
  }
}

const BACKFILL_KEY_PREFIX = "nifty_timeline_backfill_";
const BACKFILL_TTL_SEC = 14 * 86400;

/**
 * The shared timeline for syncRedisHistory. blob: the whole old key. hash/both: only the minutes
 * this instance does not hold as a real tick (a backfilled copy is replaced by a real one); the
 * whole old key only while the day's hash is empty (a day stored before the switch).
 */
async function readSessionTimelineForSync(dateKey) {
  const mode = timelineStoreMode();
  if (mode === "blob") return getRedisTimelineBlob(dateKey);
  const iso = isoOfDateKey(String(dateKey || "").replace(/\//g, "-"));
  if (!iso) return getRedisTimelineBlob(dateKey);
  const key = tlHashKey(iso);
  try {
    const have = new Set((intradayHistory || []).filter((pt) => pt && pt.backfilled !== true).map((pt) => Number(pt.minutes)));
    const { ticks, minutes } = await readHashMissing(redisRestCommand, key, have);
    if (tlKnown.key !== key) tlKnown = { key, minutes: new Set() };
    tlKnown.minutes = new Set([...tlKnown.minutes, ...minutes]);
    if (minutes.size > 0) return ticks;
  } catch (e) {
    console.warn("Redis timeline hash read error:", e.message);
  }
  return getRedisTimelineBlob(dateKey);
}

/** Backfilled ticks for syncRedisHistory: the hash's minutes this instance holds nothing for. */
async function readSessionBackfillForSync(dateKey) {
  const mode = timelineStoreMode();
  if (mode === "blob") return getRedisBackfillTimeline(dateKey);
  const iso = isoOfDateKey(String(dateKey || "").replace(/\//g, "-"));
  if (!iso) return getRedisBackfillTimeline(dateKey);
  try {
    const have = new Set((intradayHistory || []).filter(Boolean).map((pt) => Number(pt.minutes)));
    const { ticks, minutes } = await readHashMissing(redisRestCommand, tlBackfillHashKey(iso), have);
    if (minutes.size > 0 || mode === "hash") return ticks;
  } catch (e) {
    console.warn("Redis backfill hash read error:", e.message);
  }
  return getRedisBackfillTimeline(dateKey);
}

async function getRedisBackfillTimeline(dateKey) {
  if (!REDIS_URL || !REDIS_TOKEN) return null;
  const v = await redisRestGet(`${BACKFILL_KEY_PREFIX}${String(dateKey).replace(/\//g, "-")}`);
  return Array.isArray(v) ? v : null;
}

/**
 * Ticks for past minutes, computed with the live formulas from per-minute NSE-shaped readings
 * (convertUpstoxBackfill). Two passes: the session anchor (open OI / basis / price) is chosen by
 * pickSessionFuturesAnchor over all the rebuilt minutes, exactly as the live path will choose it
 * once these ticks are in the timeline, then every minute is computed against it. Pure.
 */
export function computeBackfillTicks(minutesData, { prevCloseDay = null, dataDate = null, mode = getFusionQuadrantMode(), isSunday = false } = {}) {
  const rows = Array.isArray(minutesData) ? minutesData : [];
  const raw = rows.map((r) => {
    const fm = parseNseFuturesPayload(r.futures, r.spot, null, null, null);
    return {
      minutes: r.minutes,
      time: toClockTimeStr(r.minutes),
      spot: r.spot,
      futPrice: fm ? Number(fm.lastPrice) : undefined,
      futCombinedOI: fm ? Number(fm.combinedOI) : undefined,
      ...(fm && Number(fm.volume) > 0 ? { futVolume: Number(fm.volume) } : {}),
    };
  });
  const anchor = pickSessionFuturesAnchor({ timeline: raw });
  const ticks = [];
  for (const r of rows) {
    const m = extractOptionChainMetrics(r.records, r.spot);
    let fm = parseNseFuturesPayload(r.futures, r.spot, anchor?.rawBasis ?? null, anchor?.futCombinedOI ?? null, anchor?.futPrice ?? null);
    if (fm) {
      try {
        fm = rebaseOiOnPrevClose(fm, prevCloseDay, { dataDate });
      } catch (e) { /* keep the since-open reading */ }
      const intradayQuadrant = classifyIntradayFuturesQuadrant(ticks, {
        current: { minutes: r.minutes, time: toClockTimeStr(r.minutes), futPrice: Number(fm.lastPrice), futCombinedOI: Number(fm.combinedOI) },
      });
      const fusion = evaluateSmartMoneyFusion(fm, {
        deltaPcr: m.deltaPcr, pcr: m.pcr, totalPutWriting: m.totPutWriting, totalCallWriting: m.totCallWriting,
        roofCallWritingBlitz: false, floorPutWritingBlitz: false,
      }, { intradayQuadrant, mode });
      if (fusion?.quadrantInfo?.quadrant) {
        fm.quadrant = fusion.quadrantInfo.quadrant;
        fm.quadrantSource = fusion.quadrantSource;
      }
    }
    ticks.push({
      time: toClockTimeStr(r.minutes),
      minutes: r.minutes,
      putWriting: m.totPutWriting,
      callWriting: m.totCallWriting,
      netDiff: m.totPutWriting - m.totCallWriting,
      spot: r.spot,
      isLiveTick: false,
      backfilled: true,
      ...(isSpotFrozenAt(r.minutes, getISTIsoDateStr()) && !isSunday ? { spotFrozen: true } : {}),
      ...timelineFutFields(fm),
      ...(m.floorStrike > 0 && m.roofStrike > 0 ? { floor: m.floorStrike, roof: m.roofStrike } : {}),
    });
  }
  return { ticks, anchor };
}

/**
 * The VM backfill push: convert, compute and store in its own Redis key (merged into every
 * instance's timeline by syncRedisHistory at the lowest priority). No refresh, no Telegram, no EOD,
 * no carry, no baseline write: past minutes only fill the timeline.
 */
export async function ingestUpstoxBackfill(raw, { nowMs = Date.now() } = {}) {
  if (getSessionKindForDate(istParts(nowMs).date) === "CLOSED") {
    return { ok: false, status: "BACKFILL_REJECTED", error: "today is not a trading session" };
  }
  const conv = convertUpstoxBackfill(raw, { nowMs });
  if (!conv.ok) return { ok: false, status: "BACKFILL_REJECTED", error: conv.error };
  if (!REDIS_URL || !REDIS_TOKEN) return { ok: false, status: "BACKFILL_FAILED", error: "Redis not configured" };
  const dataDate = liveDataSessionDate(getISTIsoDateStr(), getISTMinutes());
  let prevCloseDay = null;
  try {
    prevCloseDay = (await loadPrevCloseDay(dataDate)).day ?? null;
  } catch (e) { prevCloseDay = null; }
  const computed = computeBackfillTicks(conv.minutes, {
    prevCloseDay, dataDate, isSunday: getMarketSessionInfo().isSunday,
  });
  const anchor = computed.anchor;
  const ticks = computed.ticks.filter((t) => t.minutes >= conv.meta.fromMin); // the requested window only
  const dateKey = getISTDateStr();
  const mode = timelineStoreMode();
  let storedCount = ticks.length;
  let stored = true;
  if (mode !== "hash") {
    const existing = (await getRedisBackfillTimeline(dateKey)) || [];
    const merged = mergeTimelines(ticks, existing); // a newer backfill of the same minute wins
    storedCount = merged.length;
    stored = await redisRestSet(`${BACKFILL_KEY_PREFIX}${dateKey}`, merged, BACKFILL_TTL_SEC);
  }
  const iso = isoOfDateKey(dateKey);
  if (mode !== "blob" && iso) {
    try {
      await writeHashTicks(redisRestCommand, tlBackfillHashKey(iso), ticks, BACKFILL_TTL_SEC); // newer backfill wins
      if (mode === "hash") storedCount = Number(await redisRestCommand(["HLEN", tlBackfillHashKey(iso)])) || ticks.length;
    } catch (e) {
      if (mode === "hash") stored = false;
      console.warn("Redis backfill hash write error:", e.message);
    }
  }
  if (!stored) return { ok: false, status: "BACKFILL_FAILED", error: "Redis write failed" };
  return {
    ok: true,
    status: "BACKFILL_STORED",
    ticks: ticks.length,
    stored: storedCount,
    from: ticks[0]?.time ?? null,
    to: ticks[ticks.length - 1]?.time ?? null,
    anchor: anchor ? { time: anchor.time, futPrice: anchor.futPrice, futCombinedOI: anchor.futCombinedOI, provisional: anchor.provisional ?? null } : null,
    prevClose: prevCloseDay ? "loaded" : "missing (since-open OI)",
    meta: conv.meta,
  };
}

function getISTMinutes() {
  const istDate = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  return istDate.getHours() * 60 + istDate.getMinutes();
}

function getISTIsoDateStr() {
  try {
    const parts = new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date());
    const y = parts.find(p => p.type === "year")?.value;
    const m = parts.find(p => p.type === "month")?.value;
    const d = parts.find(p => p.type === "day")?.value;
    return `${y}-${m}-${d}`;
  } catch (e) {
    return new Date().toISOString().slice(0, 10);
  }
}

function getISTDateStr() {
  return new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" }).replace(/\//g, "-");
}

function getISTTimeStr() {
  return new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });
}

/** The futures fields of a timeline tick (shared by live ticks and backfilled ones). */
function timelineFutFields(futuresMetrics) {
  return futuresMetrics ? {
    futPrice: Number(futuresMetrics.lastPrice) || undefined,
    futCombinedOI: Number(futuresMetrics.combinedOI) || undefined,
    futChgOI: Number(futuresMetrics.combinedChgOI) || undefined,
    futBasis: Number(futuresMetrics.adjustedBasisSpread != null ? futuresMetrics.adjustedBasisSpread : futuresMetrics.rawBasis) || undefined,
    futQuadrant: futuresMetrics.quadrant || undefined,
    futQuadrantSource: futuresMetrics.quadrantSource || undefined,
    // Cumulative traded futures volume (near month) at this tick — recorded for the scorecard.
    ...(Number(futuresMetrics.volume) > 0 ? { futVolume: Number(futuresMetrics.volume) } : {}),
  } : {};
}

function buildTimeline(totPut, totCall, spot, futuresMetrics, levels = null, nextChain = null, macro = null) {
  const today = getISTDateStr();
  const now = Date.now();
  const nowMins = getISTMinutes();
  const nowStr = getISTTimeStr();
  const sessionInfo = getMarketSessionInfo();
  const isSunday = sessionInfo.isSunday;
  const openMins = isSunday ? 840 : 555;
  const closeMins = isSunday ? 960 : fnoCloseMinsFor(getISTIsoDateStr());
  const closeTimeStr = isSunday ? "16:00" : fnoCloseTimeStrFor(getISTIsoDateStr());

  const fut = timelineFutFields(futuresMetrics);
  // Crude oil / USDINR at this tick (display only, src/macroPanel.js); {} when the push had none.
  const mx = macroTickFields(macro);
  // Floor / roof strikes at this tick (used by the Turn Tracker for strike migration since an extreme).
  const lv = levels && Number(levels.floor) > 0 && Number(levels.roof) > 0 ? { floor: Number(levels.floor), roof: Number(levels.roof) } : {};
  // Expiry-day afternoon: the NEXT expiry's corridor writing totals at this tick. The expiring
  // contract's writing collapses mechanically into settlement (17-Nov: 21.6L → 6.0L puts in the
  // last 85 minutes), so the EOD closing flow is scored on these instead (see calculateEODDecision).
  const nx = nextChain && Number.isFinite(Number(nextChain.putWriting)) && Number.isFinite(Number(nextChain.callWriting))
    ? { nextPutWriting: Number(nextChain.putWriting), nextCallWriting: Number(nextChain.callWriting), ...(nextChain.expiry ? { nextExpiry: String(nextChain.expiry) } : {}) }
    : {};

  // 1. Outside Live Market Hours (Weekends, Evenings, Nights, Pre-market)
  // Preserve settled session timeline until the new market session actually opens
  if (!sessionInfo.isLiveMarket) {
    if (intradayHistory && intradayHistory.length >= 3) {
      return intradayHistory.filter(pt => pt && (pt.minutes || 0) <= closeMins && (pt.time || "") <= closeTimeStr);
    }
    return getCanonicalSettledTimeline(totPut, totCall, spot, futuresMetrics);
  }

  // 2. Live Market Hours: Reset for brand new day only once trading commences
  if (sessionDate && sessionDate !== today) {
    intradayHistory = [];
    sessionDate = today;
  } else if (!sessionDate) {
    sessionDate = today;
  }

  // Crucial: During live market, strip ANY legacy ticks from a prior session or future ticks!
  intradayHistory = intradayHistory.filter(pt => {
    if (!pt) return false;
    const m = pt.minutes || 0;
    return m >= openMins && m <= nowMins;
  });

  // 2. Post-Market Evening Review Window (closeMins to 23:00 IST)
  // Market is closed. Today's minute-by-minute data must be preserved until 23:00 IST.
  // Never wipe or mutate the timeline with ad-hoc post-market ticks.
  if (nowMins > closeMins) {
    intradayHistory = intradayHistory.filter(pt => pt && (pt.minutes || 0) <= closeMins && (pt.time || "") <= closeTimeStr);

    const last = intradayHistory[intradayHistory.length - 1];
    if (last && last.minutes < closeMins && intradayHistory.length >= 3) {
      // Add official closing settlement tick if missing
      intradayHistory.push({
        time: closeTimeStr,
        minutes: closeMins,
        putWriting: totPut,
        callWriting: totCall,
        netDiff: totPut - totCall,
        spot: spot,
        isLiveTick: false,
        ...fut,
        ...nx,
      });
      if (REDIS_URL) {
        persistTimeline(today, intradayHistory, [intradayHistory[intradayHistory.length - 1]]).catch(() => {});
      }
    } else if (last && last.minutes === closeMins) {
      last.putWriting = totPut;
      last.callWriting = totCall;
      last.netDiff = totPut - totCall;
      last.spot = spot;
      if (fut.futPrice !== undefined) Object.assign(last, fut);
      Object.assign(last, nx);
    }

    return intradayHistory;
  }

  // 3. Live Market Hours (openMins to closeMins IST)
  const capMins = Math.min(closeMins, nowMins);
  const tickTime = nowMins >= closeMins ? closeTimeStr : nowStr;

  // Filter out any invalid post-market ticks that may have been previously appended
  intradayHistory = intradayHistory.filter(pt => pt && pt.minutes <= closeMins && pt.time <= closeTimeStr);

  // Append or update latest live tick (1-min granularity) strictly with REAL exchange data
  const last = intradayHistory[intradayHistory.length - 1];
  let didUpdate = false;
  if (!last || (last.minutes < capMins && last.time !== tickTime)) {
    intradayHistory.push({
      time: tickTime,
      minutes: capMins,
      putWriting: totPut,
      callWriting: totCall,
      netDiff: totPut - totCall,
      spot: spot,
      isLiveTick: true,
      ...(isSpotFrozenAt(capMins, getISTIsoDateStr()) && !isSunday ? { spotFrozen: true } : {}),
      ...fut,
      ...lv,
      ...nx,
      ...mx,
    });
    didUpdate = true;
  } else if (last) {
    last.putWriting = totPut;
    last.callWriting = totCall;
    last.netDiff = totPut - totCall;
    last.spot = spot;
    last.time = tickTime;
    last.isLiveTick = true;
    delete last.backfilled; // a live reading replaces a rebuilt minute entirely
    if (isSpotFrozenAt(capMins, getISTIsoDateStr()) && !isSunday) last.spotFrozen = true;
    if (fut.futPrice !== undefined) Object.assign(last, fut);
    Object.assign(last, lv);
    // A refresh whose next-chain fetch failed keeps the values an earlier refresh of this minute stored.
    Object.assign(last, nx);
    Object.assign(last, mx);
    didUpdate = true;
  }

  // Fire-and-forget save to Redis if available (the snapshot write waits for it: tlPendingWrite)
  if (didUpdate && REDIS_URL) {
    persistTimeline(today, intradayHistory, [intradayHistory[intradayHistory.length - 1]]).catch(() => {});
  }

  return intradayHistory;
}

function formatLots(n) {
  if (n == null || isNaN(n)) return "0";
  const abs = Math.abs(n);
  const sign = n > 0 ? "+" : n < 0 ? "-" : "";
  if (abs >= 100000) return `${sign}${(abs / 100000).toFixed(1)}L`;
  if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(1)}k`;
  return `${sign}${abs.toLocaleString("en-IN")}`;
}

export function formatLotsAbs(n) {
  if (n == null || isNaN(n)) return "0";
  const abs = Math.abs(n);
  if (abs >= 100000) return `${(abs / 100000).toFixed(1)}L`;
  if (abs >= 1000) return `${(abs / 1000).toFixed(1)}k`;
  return `${abs.toLocaleString("en-IN")}`;
}

function toClockTimeStr(m) {
  const h = Math.floor(m / 60);
  const mn = m % 60;
  return `${String(h).padStart(2, "0")}:${String(mn).padStart(2, "0")}`;
}

// Minimum live ticks inside EACH 15-minute candle before the macro engine may declare a turn.
// The poller targets one tick a minute; 3 ticks = at least one print per ~5 minutes, enough to
// show the move is not a single print while tolerating normal feed gaps. On 11-Nov the
// 15:30–15:45 candle had a single tick (15:36) and must not produce a verdict.
export const MACRO_MIN_TICKS_PER_CANDLE = 3;
// Start/end anchor ticks must sit within this many minutes of the candle boundary.
const MACRO_ANCHOR_TOLERANCE_MINS = 5;

function fmtPts(n) {
  return `${n >= 0 ? "+" : ""}${Number(n).toFixed(1)}`;
}

/**
 * 30-minute macro turn engine (2 × 15-minute clock candles).
 * - Candles never end after the current tick or after the F&O close (15:40; 15:45 from 7-Dec-2026).
 * - Each candle needs ≥ MACRO_MIN_TICKS_PER_CANDLE live ticks.
 * - If the 30-minute window touches the 15:15–15:30 closing-auction freeze (or straddles the
 *   15:30 auction print), price is measured with FUTURES (futPrice) instead of spot; if
 *   futures ticks are missing, no turn is declared.
 * - A trap is declared only when the opposing writing flow is WRITING-driven (call writing up
 *   for a bull trap, put writing up for a bear trap). Unwinding-driven or mixed flow is
 *   described honestly and does not trigger.
 */
export function detectMacroTurn({ timeline = [], spot, floorStrike, roofStrike, isoDate = null }) {
  const sessionIso = isoDate || getISTIsoDateStr(); // the session's own clock (replays of older days pass theirs)
  const ticks = (Array.isArray(timeline) ? timeline : [])
    .filter(pt => pt && Number.isFinite(Number(pt.minutes)))
    .slice()
    .sort((a, b) => a.minutes - b.minutes);
  if (ticks.length < 12) {
    return {
      isTriggered: false,
      status: "BUILDING",
      message: "● 30-Min Macro Engine: Collecting 2x 15-minute candle history...",
    };
  }

  const tNow = ticks[ticks.length - 1];
  const fnoClose = fnoCloseMinsFor(sessionIso);
  const nowMins = Math.min(tNow.minutes || 0, fnoClose);

  const currentSlotStart = Math.floor(nowMins / 15) * 15;
  const minsIntoSlot = nowMins - currentSlotStart;

  let c1Start, c1End, c2Start, c2End;
  if (minsIntoSlot < 3) {
    // Use the two previously completed candles.
    c2Start = currentSlotStart - 15;
    c2End = currentSlotStart;
    c1Start = c2Start - 15;
    c1End = c2Start;
  } else {
    // C1 = prior completed candle; C2 = the forming candle, which ends at the current tick.
    c1Start = currentSlotStart - 15;
    c1End = currentSlotStart;
    c2Start = currentSlotStart;
    c2End = currentSlotStart + 15;
  }
  // Never build a candle that ends after the current tick or after the F&O close.
  c2End = Math.min(c2End, nowMins, fnoClose);

  const c1Label = `C1 (${toClockTimeStr(c1Start)}-${toClockTimeStr(c1End)})`;
  const c2Label = `C2 (${toClockTimeStr(c2Start)}-${toClockTimeStr(c2End)})`;
  const windowStr = `${toClockTimeStr(c1Start)}-${toClockTimeStr(c2End)}`;

  const touchesAuction = spotWindowTouchesAuction(c1Start, c2End, sessionIso);
  const priceKey = touchesAuction ? "futPrice" : "spot";
  const priceName = touchesAuction ? "Futures" : "Spot";
  const auctionNote = touchesAuction ? ` (${closingAuctionNote(sessionIso)}; price measured on NIFTY futures)` : "";

  // Data coverage of THIS window first: never read a turn across a hole in the timeline.
  const coverage = windowCoverage(ticks, c1Start, c2End, { label: `the 30-min radar window ${windowStr}` });
  if (!coverage.ok) {
    return {
      isTriggered: false,
      status: "INSUFFICIENT_DATA",
      dataCoverage: coverage,
      priceSource: touchesAuction ? "FUTURES" : "SPOT",
      window: windowStr,
      message: `⚠️ 30-Min Macro Engine: ${coverage.text} — no reading.`,
    };
  }

  const hasPrice = pt => Number(pt?.[priceKey]) > 0;
  const anchorAtOrBefore = (m) => {
    let best = null;
    for (const pt of ticks) {
      if (pt.minutes <= m && hasPrice(pt)) best = pt;
    }
    return best && m - best.minutes <= MACRO_ANCHOR_TOLERANCE_MINS ? best : null;
  };
  const liveTicksIn = (s, e) => ticks.filter(pt => pt.minutes > s && pt.minutes <= e && pt.isLiveTick !== false && hasPrice(pt)).length;

  const p0 = anchorAtOrBefore(c1Start);
  const p1 = anchorAtOrBefore(c1End);
  const p2 = anchorAtOrBefore(c2End);
  const c1Ticks = liveTicksIn(c1Start, c1End);
  const c2Ticks = liveTicksIn(c2Start, c2End);

  const insufficient = [];
  if (!p0 || !p1 || !p2) insufficient.push(`missing ${priceName.toLowerCase()} anchor tick within ${MACRO_ANCHOR_TOLERANCE_MINS}m of a candle boundary`);
  if (c1Ticks < MACRO_MIN_TICKS_PER_CANDLE) insufficient.push(`${c1Label} has ${c1Ticks} live tick(s)`);
  if (c2Ticks < MACRO_MIN_TICKS_PER_CANDLE) insufficient.push(`${c2Label} has ${c2Ticks} live tick(s)`);
  if (insufficient.length > 0) {
    return {
      isTriggered: false,
      status: "INSUFFICIENT_TICKS",
      priceSource: touchesAuction ? "FUTURES" : "SPOT",
      message: `● 30-Min Macro Engine (${windowStr}): no turn declared — ${insufficient.join("; ")} (need ≥${MACRO_MIN_TICKS_PER_CANDLE} per candle)${auctionNote}.`,
    };
  }

  const c1PriceDelta = p1[priceKey] - p0[priceKey];
  const c2PriceDelta = p2[priceKey] - p1[priceKey];
  const totalPriceDelta = p2[priceKey] - p0[priceKey];

  const c1Flow = decomposeWritingDelta(p0, p1);
  const c2Flow = decomposeWritingDelta(p1, p2);
  const totalFlow = decomposeWritingDelta(p0, p2);
  const c1NetDelta = c1Flow.netDelta;
  const c2NetDelta = c2Flow.netDelta;
  const totalNetDelta = totalFlow.netDelta;

  const candleText = (label, d, f) =>
    `${label}: ${priceName} ${fmtPts(d)} pts | Net ${formatLots(f.netDelta)} (P ${formatLots(f.putLegDelta)} / C ${formatLots(f.callLegDelta)})`;
  const candle1 = candleText(c1Label, c1PriceDelta, c1Flow);
  const candle2 = candleText(c2Label, c2PriceDelta, c2Flow);
  const legsSummary = `put writing ${formatLots(totalFlow.putLegDelta)}, call writing ${formatLots(totalFlow.callLegDelta)}`;
  const base = {
    priceSource: touchesAuction ? "FUTURES" : "SPOT",
    window: windowStr,
    candle1,
    candle2,
    flow: {
      netDelta: Math.round(totalNetDelta),
      putLegDelta: totalFlow.putLegDelta,
      callLegDelta: totalFlow.callLegDelta,
      driver: totalFlow.driver,
      dominantLeg: totalFlow.dominantLeg,
      dominantShare: totalFlow.dominantShare,
    },
    totalPriceDelta: Number(totalPriceDelta.toFixed(1)),
    totalNetDelta: Math.round(totalNetDelta),
    // kept for older readers of this object
    totalSpotDelta: touchesAuction ? null : Number(totalPriceDelta.toFixed(1)),
  };

  const bullCriteria = totalPriceDelta >= 22 && totalNetDelta <= -26000 && (c1NetDelta < -7000 || c2NetDelta < -14000);
  const bearCriteria = totalPriceDelta <= -22 && totalNetDelta >= 28000 && (c1NetDelta > 7000 || c2NetDelta > 14000);

  // Bull trap requires CALL WRITING to drive the bearish flow.
  if (bullCriteria && totalFlow.driver === "WRITING" && totalFlow.dominantLeg === "CALL") {
    const targetDrop = Math.max(50, Math.min(100, Math.round(spot - floorStrike)));
    const targetPrice = Math.round(spot - targetDrop);
    const invPrice = Math.round(Math.max(p2[priceKey], p1[priceKey], p0[priceKey]) + 15);
    return {
      ...base,
      isTriggered: true,
      type: "BULL_TRAP_REVERSAL",
      direction: "BEARISH_TURN",
      title: `🚨 30-MIN MACRO BULL TRAP CONFIRMED (${windowStr})`,
      action: `High-Probability 50–100 pt Reversal Down. Call writers sold into the 30m rally (${legsSummary}).`,
      targetMove: `50–80 pts (Target: ~${targetPrice})`,
      invalidation: `Above ${invPrice} (30m ${priceName.toLowerCase()} high + 15 pts)`,
      summary: `30m Total (${windowStr}): ${priceName} ${fmtPts(totalPriceDelta)} pts, Net Writing Delta ${formatLots(totalNetDelta)} (${legsSummary})`,
      message: `🚨 30-MIN MACRO BULL TRAP (${windowStr}): ${priceName} pushed ${fmtPts(totalPriceDelta)} pts while call writing rose (${legsSummary}; net ${formatLots(totalNetDelta)}). High-probability 50–80 pt drop toward ~${targetPrice}. Invalidation: Above ${invPrice}.${auctionNote}`,
    };
  }

  // Bear trap requires PUT WRITING to drive the bullish flow.
  if (bearCriteria && totalFlow.driver === "WRITING" && totalFlow.dominantLeg === "PUT") {
    const targetBounce = Math.max(50, Math.min(100, Math.round(roofStrike - spot)));
    const targetPrice = Math.round(spot + targetBounce);
    const invPrice = Math.round(Math.min(p2[priceKey], p1[priceKey], p0[priceKey]) - 15);
    return {
      ...base,
      isTriggered: true,
      type: "BEAR_TRAP_REVERSAL",
      direction: "BULLISH_TURN",
      title: `🟢 30-MIN MACRO BEAR TRAP / ABSORPTION CONFIRMED (${windowStr})`,
      action: `High-Probability 50–100 pt Reversal Up. Put writers absorbed the 30m dip (${legsSummary}).`,
      targetMove: `50–80 pts (Target: ~${targetPrice})`,
      invalidation: `Below ${invPrice} (30m ${priceName.toLowerCase()} low - 15 pts)`,
      summary: `30m Total (${windowStr}): ${priceName} ${fmtPts(totalPriceDelta)} pts, Net Writing Delta ${formatLots(totalNetDelta)} (${legsSummary})`,
      message: `🟢 30-MIN MACRO BEAR TRAP (${windowStr}): ${priceName} dipped ${fmtPts(totalPriceDelta)} pts while put writing rose (${legsSummary}; net ${formatLots(totalNetDelta)}). High-probability 50–80 pt bounce toward ~${targetPrice}. Invalidation: Below ${invPrice}.${auctionNote}`,
    };
  }

  if (bullCriteria || bearCriteria) {
    // The net numbers diverge from price, but the flow is not fresh writing on the opposing side.
    const dirWord = bullCriteria ? "rose" : "fell";
    return {
      ...base,
      isTriggered: false,
      type: totalFlow.driver === "UNWINDING" ? "UNWINDING_DIVERGENCE" : "MIXED_DIVERGENCE",
      direction: bullCriteria ? "BEARISH_LEAN" : "BULLISH_LEAN",
      message: `● 30-Min Divergence, not a trap (${windowStr}): ${priceName} ${dirWord} ${fmtPts(totalPriceDelta)} pts with net writing ${formatLots(totalNetDelta)}, but the flow is ${totalFlow.driver === "UNWINDING" ? "UNWINDING-driven" : totalFlow.driver.toLowerCase()} — ${totalFlow.wording}.${auctionNote}`,
    };
  }

  return {
    ...base,
    isTriggered: false,
    type: "IN_SYNC",
    message: `● 30-Min Flow (${windowStr}): ${priceName} ${fmtPts(totalPriceDelta)} pts | Net Delta ${formatLots(totalNetDelta)} — ${totalFlow.driver === "FLAT" ? "flat" : `${totalFlow.driver.toLowerCase()}-driven`}: ${totalFlow.wording}. No trap / divergence trigger.${auctionNote}`,
  };
}

// ── SMART MONEY / INSTITUTIONAL CALCULATIONS ──
function calculateMaxPain(strikes) {
  if (!strikes || strikes.length === 0) return 22700;
  let minLoss = Infinity;
  let maxPainStrike = strikes[0].strike;

  for (const target of strikes) {
    const sTarget = target.strike;
    let totalLoss = 0;
    for (const s of strikes) {
      if (s.strike < sTarget) {
        // Call options are In-The-Money for writers
        totalLoss += (sTarget - s.strike) * (s.callOI || 0);
      } else if (s.strike > sTarget) {
        // Put options are In-The-Money for writers
        totalLoss += (s.strike - sTarget) * (s.putOI || 0);
      }
    }
    if (totalLoss < minLoss) {
      minLoss = totalLoss;
      maxPainStrike = sTarget;
    }
  }
  return maxPainStrike;
}

function analyzeSmartMoney({ strikes, spot, floorStrike, roofStrike, intradayHistory }) {
  if (!strikes || strikes.length === 0) {
    return {
      stance: "RANGE-BOUND (DELTA NEUTRAL)",
      bias: "NEUTRAL",
      conviction: 60,
      action: "Institutions writing both wings. Range-bound pinning expected.",
      atmStrike: 22700,
      maxPainStrike: 22700,
      instPutWritingFormatted: "+0",
      instCallWritingFormatted: "+0",
      putDominance: 50,
      floorMigration: `● Defending ${floorStrike}`,
      roofMigration: `● Capping at ${roofStrike}`,
      trapAlert: "● Flow In-Sync: Price action aligned with writing delta.",
    };
  }

  // Find ATM strike (closest to spot)
  const atmStrike = strikes.reduce((prev, curr) =>
    Math.abs(curr.strike - spot) < Math.abs(prev.strike - spot) ? curr : prev,
    strikes[0]
  ).strike;

  const maxPainStrike = calculateMaxPain(strikes);

  // Focus on the high-liquidity Institutional Zone: ATM +/- 200 points
  const corridorStrikes = strikes.filter(s => Math.abs(s.strike - atmStrike) <= 200);

  let instPutWriting = 0;
  let instCallWriting = 0;
  let instPutUnwinding = 0;
  let instCallUnwinding = 0;

  for (const s of corridorStrikes) {
    if (s.putDeltaOI > 0) instPutWriting += s.putDeltaOI;
    else if (s.putDeltaOI < 0) instPutUnwinding += Math.abs(s.putDeltaOI);

    if (s.callDeltaOI > 0) instCallWriting += s.callDeltaOI;
    else if (s.callDeltaOI < 0) instCallUnwinding += Math.abs(s.callDeltaOI);
  }

  const totalInst = instPutWriting + instCallWriting;
  const putDominance = totalInst > 0 ? Math.round((instPutWriting / totalInst) * 100) : 50;

  let stance = "RANGE-BOUND (DELTA NEUTRAL)";
  let bias = "NEUTRAL";
  let conviction = 60;
  let action = `Institutions writing both calls & puts near ATM ${atmStrike}. Expect index to pin within ${floorStrike} – ${roofStrike}.`;

  if (instCallUnwinding > 25000 && instPutWriting > instCallWriting) {
    stance = "SHORT COVERING SQUEEZE";
    bias = "BULLISH";
    conviction = Math.min(95, 75 + Math.round(instCallUnwinding / 5000));
    action = "Call writers actively exiting short hedges under upside pressure. Favorable for momentum upside continuation.";
  } else if (instPutUnwinding > 25000 && instCallWriting > instPutWriting) {
    stance = "SUPPORT COLLAPSE / LONG UNWINDING";
    bias = "BEARISH";
    conviction = Math.min(95, 75 + Math.round(instPutUnwinding / 5000));
    action = "Put writers abandoning support strikes and cutting loss. Downside slippage risk elevated.";
  } else if (instPutWriting > 1.35 * instCallWriting) {
    stance = "INSTITUTIONAL ACCUMULATION";
    bias = "BULLISH";
    conviction = Math.min(98, putDominance);
    action = `Big players heavily underwriting Put strikes near ${floorStrike} (${putDominance}% dominance). Dips toward support are institutional buying zones.`;
  } else if (instCallWriting > 1.35 * instPutWriting) {
    stance = "INSTITUTIONAL CAPPING (DISTRIBUTION)";
    bias = "BEARISH";
    conviction = Math.min(98, 100 - putDominance);
    action = `Big players building aggressive Call resistance at ${roofStrike} (${100 - putDominance}% call dominance). Overhead rallies are capped by institutional supply.`;
  } else {
    stance = "RANGE-BOUND (DELTA NEUTRAL STRADDLE)";
    bias = "NEUTRAL";
    conviction = 65;
    action = `Institutions writing both Calls and Puts around ATM ${atmStrike}. High theta-decay zone; pin expected between ${floorStrike} and ${roofStrike}.`;
  }

  // Floor & Roof Migration
  let floorMigration = `● ROCK SOLID at ${floorStrike} (Institutional Base)`;
  if (previousState.floor && previousState.floor !== floorStrike) {
    if (floorStrike > previousState.floor) {
      floorMigration = `▲ MIGRATED UP from ${previousState.floor} to ${floorStrike} (+${floorStrike - previousState.floor} pts) · Raising Support`;
    } else {
      floorMigration = `▼ MIGRATED DOWN from ${previousState.floor} to ${floorStrike} (-${previousState.floor - floorStrike} pts) · Lowering Defense`;
    }
  }

  let roofMigration = `● ROCK SOLID at ${roofStrike} (Institutional Cap)`;
  if (previousState.roof && previousState.roof !== roofStrike) {
    if (roofStrike > previousState.roof) {
      roofMigration = `▲ CEILING LIFTED from ${previousState.roof} to ${roofStrike} (+${roofStrike - previousState.roof} pts) · Room for Expansion`;
    } else {
      roofMigration = `▼ CEILING LOWERED from ${previousState.roof} to ${roofStrike} (-${previousState.roof - roofStrike} pts) · Compressing Range`;
    }
  }

  // 30-MINUTE MACRO ENGINE (2x 15-Minute Candles) for 50-100 Pt Turns
  const macroTurn = detectMacroTurn({
    timeline: intradayHistory,
    spot,
    floorStrike,
    roofStrike,
    maxPainStrike,
  });

  const trapAlert = macroTurn.message;

  return {
    stance,
    bias,
    conviction,
    action,
    atmStrike,
    maxPainStrike,
    instPutWritingFormatted: formatLots(instPutWriting),
    instCallWritingFormatted: formatLots(instCallWriting),
    putDominance,
    floorMigration,
    roofMigration,
    trapAlert,
    macroTurn,
  };
}

// ── EOD carry decision: three independent evidence groups ──
// A · Options positioning level (full-day writing ratio, PCR/ΔPCR, spot vs walls). The full-day
//     writing ratio IS ΔPCR (calculateDeltaPcr = put writing / call writing) and the walls come
//     from the same per-strike ΔOI, so these are one source and the group is capped at ±2.
// B · Closing options flow (14:15+ change in netDiff, decomposed into put/call legs): ±3.
// C · Futures (quadrant used by fusion + basis): ±2.
// The fusion scenario adds NO points (its quadrant is scored in C and its options leg in A);
// its trap vetoes stay as guardrails that can only block the opposite carry. The 30-min macro
// turn adds no points either: after 14:15 its window lies inside group B's window, so the same
// closing delta would be counted twice.
// Old scale: fusion ±1 + full-day ±2 + closing ±3 + PCR ±1 + levels ±1 = ±8, carry at ±3 (±4 Fri).
// New scale: A ±2 + B ±3 + C ±2 = ±7. The carry thresholds stay ±3 (±4 Friday): every old
// path to ±3 that did not rely on double counting still reaches it (e.g. B blitz alone = 3,
// or A 2 + B 1), so the intent "≥3 net points of evidence" is unchanged.
/**
 * Weekday EOD status label built from the schedule constants: EOD radar alerts
 * EOD_WINDOW_START_MINS–EOD_WINDOW_END_MINS (14:15–15:38), the carry instruction window
 * (CARRY_WINDOW_START/END, default 15:31–15:37) and the F&O close (15:40, or 15:45 from 7-Dec-2026).
 */
export function eodScheduleLabel({ nowMins, env = process.env, nowMs = Date.now(), isoDate = null } = {}) {
  const hh = (m) => minsToHHMM(m);
  const carry = getCarryConfig(env);
  const cs = carry.windowStartMins;
  const ce = carry.windowEndMins;
  const alerts = `EOD alerts ${hh(EOD_WINDOW_START_MINS)}–${hh(EOD_WINDOW_END_MINS)}`;
  const carryTxt = `carry instruction ${hh(cs)}–${hh(ce)}${carry.enabled ? "" : " (automation off)"}`;
  const fnoClose = fnoCloseMinsFor(isoDate || istIsoDate(nowMs));
  const close = `close ${hh(fnoClose)}`;
  if (nowMins >= 1380 || nowMins < 555) return `PRE-MARKET · AWAITING ${hh(555)} IST OPEN`;
  if (nowMins > fnoClose) return `MARKET CLOSED · EOD DECISION SETTLED AT ${hh(fnoClose)} IST (Active until 23:00 IST)`;
  if (nowMins < EOD_WINDOW_START_MINS) return `MONITORING · ${alerts} · ${carryTxt} · ${close} IST`;
  if (nowMins < cs) return `EOD ALERT WINDOW (${hh(EOD_WINDOW_START_MINS)}–${hh(EOD_WINDOW_END_MINS)} IST) · ${carryTxt} · ${close}`;
  if (nowMins <= ce) return `CARRY INSTRUCTION WINDOW (${hh(cs)}–${hh(ce)} IST)${carry.enabled ? "" : " · automation off"} · EOD alerts until ${hh(EOD_WINDOW_END_MINS)} · ${close}`;
  return `FINAL MINUTES · EOD alerts until ${hh(EOD_WINDOW_END_MINS)} · ${close} IST`;
}

export const EOD_GROUP_CAPS = { A: 2, B: 3, C: 2 };
// Agreement score caps by number of independent groups agreeing with a carry verdict.
// One group can be wrong for one reason (60); each further independent confirmation adds 15;
// never above 90 because these are hand-set rules, not a calibrated hit rate.
export const EOD_AGREEMENT_CAPS = { 0: 30, 1: 60, 2: 75, 3: 90 };

/**
 * Scorecard reading from values the refresh core already computed (nothing computed here feeds
 * any decision). Pure.
 */
export function buildScorecardReading({ nowMs, minutes, futuresMetrics, spot, dataQuality, fusion, turnTracker, macroTurn, eodDecision, trapShadow = null }) {
  return {
    // Shadow trap rules (src/trapShadow.js) — measured by the scorecard only.
    trapShadow: trapShadow || null,
    t: nowMs,
    minutes,
    futPrice: futuresMetrics && !futuresMetrics.isStale && Number(futuresMetrics.lastPrice) > 0 ? Number(futuresMetrics.lastPrice) : null,
    spot,
    futuresExpiry: futuresMetrics?.expiryDate || null,
    dq: { state: dataQuality?.state || null, coveragePct: dataQuality?.coveragePct ?? null },
    fusion: { quadrant: fusion?.quadrantInfo?.quadrant || null, scenario: fusion?.scenarioId || null },
    turn: turnTracker || null,
    radar: macroTurn || null,
    eod: eodDecision ? {
      verdict: eodDecision.verdict, bias: eodDecision.bias, score: eodDecision.score,
      groups: { A: eodDecision.groups?.A?.contribution ?? null, B: eodDecision.groups?.B?.contribution ?? null, C: eodDecision.groups?.C?.contribution ?? null },
      unverifiedGroups: eodDecision.unverifiedGroups || [],
      slot: getEodSlotMinutes(minutes),
      category: getEodCarryCategory(eodDecision),
      stopLoss: eodDecision.stopLoss ?? null,
    } : null,
  };
}

/** Every threshold / setting in effect (non-secret values only), for the scorecard snapshot. */
export function scorecardSettings(env = process.env) {
  const flow = getFlowBridgeConfig(env);
  return settingsSnapshot({
    env,
    constants: {
      turnTracker: getTurnConfig(env),
      trapShadow: getTrapShadowConfig(env),
      radar: { minTicksPerCandle: MACRO_MIN_TICKS_PER_CANDLE, anchorToleranceMins: MACRO_ANCHOR_TOLERANCE_MINS, bullTrap: { minPricePts: 22, maxNetDelta: -26000, c1NetBelow: -7000, c2NetBelow: -14000 }, bearTrap: { maxPricePts: -22, minNetDelta: 28000, c1NetAbove: 7000, c2NetAbove: 14000 } },
      fusion: { dayPriceDeadbandPct: PRICE_DEADBAND_PCT, dayOiDeadbandPct: OI_DEADBAND_PCT, intradayPriceDeadbandPct: INTRADAY_PRICE_DEADBAND_PCT, intradayOiDeadbandPct: INTRADAY_OI_DEADBAND_PCT, intradayWindowMins: getIntradayQuadrantWindowMins(), quadrantMode: getFusionQuadrantMode() },
      eod: { groupCaps: EOD_GROUP_CAPS, agreementCaps: EOD_AGREEMENT_CAPS, carryThreshold: { weekday: 3, friday: 4 }, closingTiers: { full: 75000, two: 30000, one: 10000 }, alertWindow: minsToHHMM(EOD_WINDOW_START_MINS) + "–" + minsToHHMM(EOD_WINDOW_END_MINS) },
      carry: describeCarryConfig(getCarryConfig(env)),
      flowBridge: { enabled: flow.enabled, decisions: flow.decisions, timeoutMs: flow.timeoutMs },
      flowMaxAgeSec: Number(env.FLOW_MAX_AGE_SEC) > 0 ? Number(env.FLOW_MAX_AGE_SEC) : 900,
    },
  });
}
export const EOD_AGREEMENT_LABEL = "Agreement score (rule-based, not a probability)";
const OPPOSING_GROUP_PENALTY = 10;

const clampAbs = (v, cap) => Math.max(-cap, Math.min(cap, v));
const signedPts = (v) => `${v > 0 ? "+" : ""}${v} pt${Math.abs(v) === 1 ? "" : "s"}`;

export function calculateEODDecision({
  spot = 22696.65,
  floorStrike = 22600,
  roofStrike = 22800,
  totPutWriting = 0,
  totCallWriting = 0,
  pcr = 1.0,
  deltaPcr = 1.0,
  timeline = [],
  dayOfWeek = 5,
  nowMins = 905,
  fusion = null,
  targetContract = null,
  isRollover = false,
  futuresQuadrant = null,
  futuresMetrics = null,
  macroTurn = null,
  // Expiry-day afternoon rollover: { expiry, nextChainAvailable }. When set, group B (closing flow)
  // is scored on the next expiry's per-tick writing (nextPutWriting / nextCallWriting) and ticks
  // without it count as gaps, so a missing next-chain series makes group B UNVERIFIED (0 pts,
  // carry blocked) instead of reading the expiring contract's settlement unwind as smart money.
  expiryRollover = null,
  // Only the weekend-closed status label reads this: true when tomorrow is a Muhurat date
  // (src/marketCalendar.js). dayOfWeek must be calendar-gated by the caller: 0 = the Muhurat
  // session, 6 = a closed weekend day (Saturday or an ordinary Sunday).
  muhuratTomorrow = false,
  // The session's ISO date (default today, IST): the F&O close and the closing-auction window are by date.
  sessionIsoDate = null,
  // The owner's rule for shorts (src/pcrDay.js, 30-Dec-2026): { on, tried, checked, reason, veto }. `veto` is
  // the text that stops an STBT (Nifty down on the day, PCR not lower); null = the rule does not object.
  // tried but not checked: no reading could be made, and then no short is sent (src/carryBridge.js).
  pcrRule = null,
}) {
  const sessionIso = sessionIsoDate || getISTIsoDateStr();
  const audit = [];
  const detailAudit = [];

  // Expiry Day Rollover Protocol Audit
  if (isRollover && targetContract) {
    audit.push({
      label: "Expiry Day Rollover Protocol",
      group: "INFO",
      status: "NEXT_WEEK_EVALUATED",
      detail: `Expiry Day active. Evaluated Next Week contract (${targetContract}) for overnight carry instead of expiring 0DTE contracts.`,
      impact: "Active",
    });
  }

  const isSunday = (dayOfWeek === 0);
  const isSaturday = (dayOfWeek === 6);
  const isFriday = (dayOfWeek === 5);
  const openMins = isSunday ? 840 : 555;
  const closeMins = isSunday ? 960 : fnoCloseMinsFor(sessionIso);
  const closeTimeStr = isSunday ? "16:00" : fnoCloseTimeStrFor(sessionIso);
  const anchorTargetMins = isSunday ? 860 : 855; // 14:20 IST on Sunday Muhurat, 14:15 IST on weekdays
  const flowActivateMins = isSunday ? 880 : 870; // 14:40 IST on Sunday Muhurat, 14:30 IST on weekdays
  const flowAnchorStr = isSunday ? "14:20" : "14:15";
  const flowLabel = isSunday ? "Diwali Muhurat Closing Flow (14:20+)" : "Closing Hour Flow (14:15+)";
  const isSettledReview = isSaturday || (isSunday && (nowMins < 840 || nowMins > 960)) || (nowMins > closeMins);
  // The weekday spot index is frozen 15:15–15:30 for the NSE closing auction.
  const spotFrozenNow = !isSunday && isSpotFrozenAt(nowMins, sessionIso);

  // ═════════════ GROUP A · Options positioning level ═════════════
  let rawA = 0;

  // A1. Full Day Writing Ratio
  let fullDayPts = 0;
  let fullDayStatus = "NEUTRAL";
  let fullDayDetail = "Balanced / non-directional writing";
  if (totPutWriting > 1.35 * totCallWriting) {
    fullDayPts = 2;
    fullDayStatus = "BULLISH";
    fullDayDetail = `Put writing dominates full day (${formatLots(totPutWriting)} P vs ${formatLots(totCallWriting)} C)`;
  } else if (totCallWriting > 1.35 * totPutWriting) {
    fullDayPts = -2;
    fullDayStatus = "BEARISH";
    fullDayDetail = `Call writing dominates full day (${formatLots(totCallWriting)} C vs ${formatLots(totPutWriting)} P)`;
  }
  rawA += fullDayPts;
  detailAudit.push({
    label: "Full Day Writing",
    group: "A",
    status: fullDayStatus,
    detail: fullDayDetail,
    impact: fullDayPts > 0 ? "+2 pts" : fullDayPts < 0 ? "-2 pts" : "0 pts",
  });

  // A2. PCR & Delta PCR with 2-Tier 5-Year Historical Boundary Guardrails
  let pcrPts = 0;
  let pcrStatus = "NEUTRAL";
  let pcrDetail = `PCR ${Number(pcr).toFixed(2)} · ΔPCR ${Number(deltaPcr).toFixed(2)}`;
  let pcrWarning = null;

  const numPcr = Number(pcr);
  const numDelta = Number(deltaPcr);

  if (numPcr >= 1.65) {
    pcrPts = -1; // Active contrarian penalty
    pcrStatus = "HISTORICAL_PEAK_OVERBOUGHT";
    pcrWarning = `🚨 HISTORICAL PEAK OVERBOUGHT (PCR ${numPcr.toFixed(2)} ≥ 1.65 — 5-Yr Extreme Exhaustion)`;
    pcrDetail = `5-Year Historical Extreme (98th %ile). Severe put-writing crowding (>165 Puts / 100 Calls). Statistically precedes violent downward mean-reversion within 24-48h. Penalty (-1 pt) applied.`;
  } else if (numPcr >= 1.40) {
    pcrStatus = "EXTREME_OVERBOUGHT";
    pcrWarning = `⚠️ OVERBOUGHT EXTENSION / EXTREME OVERBOUGHT (PCR ${numPcr.toFixed(2)} ≥ 1.40)`;
    pcrDetail = `Overbought territory (${numPcr.toFixed(2)}). Put underwriting saturated. Bullish points frozen (0 pts) to prevent chasing extended tops.`;
  } else if (numPcr <= 0.52) {
    pcrPts = 1; // Active contrarian bounce bonus
    pcrStatus = "HISTORICAL_CAPITULATION_FLOOR";
    pcrWarning = `🚀 HISTORICAL CAPITULATION FLOOR (PCR ${numPcr.toFixed(2)} ≤ 0.52 — 5-Yr Contrarian Bounce Zone)`;
    pcrDetail = `5-Year Historical Panic Floor (<2nd %ile). Severe call-writing crowding (>190 Calls / 100 Puts). Statistically precedes violent short-covering squeezes (+150-300 pts). Contrarian bonus (+1 pt) applied.`;
  } else if (numPcr <= 0.65) {
    pcrStatus = "EXTREME_OVERSOLD";
    pcrWarning = `⚠️ OVERSOLD EXTENSION / DEEPLY OVERSOLD (PCR ${numPcr.toFixed(2)} ≤ 0.65)`;
    pcrDetail = `Deeply oversold (${numPcr.toFixed(2)}). Call underwriting saturated. Bearish points frozen (0 pts) to prevent shorting into support.`;
  } else if ((numDelta >= 1.25 && numPcr >= 0.98) || (numPcr >= 1.15 && numDelta >= 1.10) || (totCallWriting <= 0 && totPutWriting > 20000)) {
    pcrPts = 1;
    pcrStatus = "BULLISH";
    pcrDetail = `Bullish PCR expansion (PCR ${numPcr.toFixed(2)}, ΔPCR ${numDelta.toFixed(2)}) — Healthy put writing without overbought crowding`;
  } else if ((numDelta <= 0.80 && numPcr <= 1.02) || (numPcr <= 0.88 && numDelta <= 0.90) || (totPutWriting <= 0 && totCallWriting > 20000)) {
    pcrPts = -1;
    pcrStatus = "BEARISH";
    pcrDetail = `Bearish PCR compression (PCR ${numPcr.toFixed(2)}, ΔPCR ${numDelta.toFixed(2)}) — Healthy call writing without oversold exhaustion`;
  } else {
    pcrStatus = "NEUTRAL";
    pcrDetail = `Balanced PCR structure (PCR ${numPcr.toFixed(2)}, ΔPCR ${numDelta.toFixed(2)}) — Non-directional options OI`;
  }
  rawA += pcrPts;

  detailAudit.push({
    label: "PCR Structure",
    group: "A",
    status: pcrStatus,
    detail: pcrDetail,
    warning: pcrWarning,
    impact: pcrStatus === "HISTORICAL_PEAK_OVERBOUGHT"
      ? "🚨 Penalty (-1 pt Reversal Risk)"
      : pcrStatus === "HISTORICAL_CAPITULATION_FLOOR"
      ? "🚀 Bonus (+1 pt Squeeze Potential)"
      : pcrWarning
      ? "⚠️ Warning (0 pts)"
      : pcrStatus === "BULLISH"
      ? "+1 pt"
      : pcrStatus === "BEARISH"
      ? "-1 pt"
      : "0 pts",
  });

  // A3. Spot Price vs Floor / Roof (a level, not a price path)
  let levelPts = 0;
  let levelStatus = "NEUTRAL";
  let levelDetail = `Spot ${Number(spot).toFixed(0)} between ${floorStrike} and ${roofStrike}`;
  if (spot >= floorStrike + 30 && spot <= roofStrike - 15) {
    levelPts = 1;
    levelStatus = "BULLISH";
    levelDetail = `Spot holding firmly above Floor support (${floorStrike})`;
  } else if (spot <= floorStrike + 15) {
    levelPts = -1;
    levelStatus = "BEARISH";
    levelDetail = `Spot breaking down near Floor support (${floorStrike})`;
  } else if (spot >= roofStrike - 10) {
    levelPts = -1;
    levelStatus = "BEARISH";
    levelDetail = `Spot pinned at Roof resistance (${roofStrike})`;
  }
  if (spotFrozenNow) levelDetail += ` [${closingAuctionNote(sessionIso)}: last pre-auction spot]`;
  rawA += levelPts;
  detailAudit.push({
    label: "Spot vs Levels",
    group: "A",
    status: levelStatus,
    detail: levelDetail,
    impact: levelPts > 0 ? "+1 pt" : levelPts < 0 ? "-1 pt" : "0 pts",
  });
  const groupA = clampAbs(rawA, EOD_GROUP_CAPS.A);

  // ═════════════ GROUP B · Closing options flow ═════════════
  // Tiers on |Δ netDiff| since 14:15: ≥75k → 3, ≥30k → 2, ≥10k → 1. Full weight only when the
  // move is WRITING-driven (opposing-side writing up). UNWINDING-driven, MIXED or leg-less
  // flow is one tier lower and never labelled a blitz.
  const sessionTimeline = (Array.isArray(timeline) ? timeline : []).filter(
    pt => pt && Number.isFinite(pt.minutes) && pt.minutes >= openMins && pt.minutes <= closeMins && Number.isFinite(pt.netDiff)
  );
  const rolloverExpiry = expiryRollover && expiryRollover.expiry ? String(expiryRollover.expiry) : null;
  // On the expiry-day afternoon the closing flow is measured on the next expiry's series only.
  const validTimeline = rolloverExpiry
    ? sessionTimeline
        .filter(pt => Number.isFinite(Number(pt.nextPutWriting)) && Number.isFinite(Number(pt.nextCallWriting)) &&
          (!pt.nextExpiry || String(pt.nextExpiry) === rolloverExpiry))
        .map(pt => ({
          ...pt,
          putWriting: Number(pt.nextPutWriting),
          callWriting: Number(pt.nextCallWriting),
          netDiff: Number(pt.nextPutWriting) - Number(pt.nextCallWriting),
        }))
    : sessionTimeline;
  const rolloverNote = rolloverExpiry ? ` [next expiry ${rolloverExpiry} chain — expiring contract excluded]` : "";

  let isClosingDataValid = false;
  let p1415 = null;
  let pClose = null;
  let lastHourNetDelta = 0;
  let closingFlow = null;
  let groupB = 0;
  let closingFlowStatus = "NEUTRAL";
  let closingFlowDetail = isSunday ? "Neutral Diwali Muhurat flow" : "Neutral closing hour flow";
  let closingImpact = "0 pts";
  let closingFlowPending = false;
  let closingCoverage = null;

  if (validTimeline.length >= 3) {
    let minAnchorDiff = Infinity;
    for (const pt of validTimeline) {
      const d = Math.abs(pt.minutes - anchorTargetMins);
      if (d <= (isSunday ? 30 : 25) && d < minAnchorDiff) {
        minAnchorDiff = d;
        p1415 = pt;
      }
    }

    if (nowMins < flowActivateMins && !isSettledReview) {
      closingFlowPending = true;
      closingFlowStatus = "MONITORING";
      closingFlowDetail = isSunday
        ? "Diwali Muhurat flow accumulating (14:20+ window activates after 14:40 IST)"
        : "Intraday flow accumulating (14:15+ closing window activates after 14:30 IST)";
      closingImpact = isSunday ? "0 pts (Pending 14:40+)" : "0 pts (Pending 14:30+)";
    } else if (!p1415) {
      closingFlowStatus = "AWAITING_DATA";
      closingFlowDetail = `Data Integrity Notice: Missing ${flowAnchorStr} IST baseline tick. Closing flow scoring held neutral.`;
      closingImpact = "0 pts (Data Pending)";
    } else {
      pClose = validTimeline[validTimeline.length - 1];
      const spanMinutes = (pClose.minutes || 0) - (p1415.minutes || 0);

      // Coverage of the WHOLE closing window (anchor target → latest tick): a delta across a
      // hole in the timeline is not a continuous closing flow, so it is not scored.
      closingCoverage = windowCoverage(validTimeline, anchorTargetMins, pClose.minutes, {
        label: `the closing-flow window ${flowAnchorStr}–${pClose.time || dqHhmm(pClose.minutes)}`,
      });
      if (spanMinutes < 15) {
        closingFlowStatus = "AWAITING_DATA";
        closingFlowDetail = `Data Integrity Notice: Insufficient closing tick span (${spanMinutes}m < 15m required). Scoring held neutral.`;
        closingImpact = "0 pts (Data Pending)";
      } else if (!closingCoverage.ok) {
        closingFlowStatus = "UNVERIFIED";
        closingFlowDetail = `UNVERIFIED — ${closingCoverage.text}. Closing flow and last-hour delta not scored.`;
        closingImpact = "0 pts (UNVERIFIED)";
      } else {
        isClosingDataValid = true;
        closingFlow = decomposeWritingDelta(p1415, pClose);
        lastHourNetDelta = closingFlow.netDelta;
        const windowStr = `(${p1415.time || flowAnchorStr} to ${pClose.time || closeTimeStr})`;
        const absNet = Math.abs(lastHourNetDelta);
        const fullTier = absNet >= 75000 ? 3 : absNet >= 30000 ? 2 : absNet >= 10000 ? 1 : 0;
        const isWriting = closingFlow.driver === "WRITING";
        const tier = isWriting ? fullTier : Math.max(0, fullTier - 1);
        const sign = lastHourNetDelta > 0 ? 1 : -1;
        groupB = fullTier === 0 ? 0 : sign * tier;
        const legs = `P ${formatLots(closingFlow.putLegDelta)} / C ${formatLots(closingFlow.callLegDelta)}`;
        const netTxt = `net ${formatLots(lastHourNetDelta)}`;

        if (fullTier === 0) {
          closingFlowDetail = `Closing flow steady (${netTxt}, ${closingFlow.legsText} ${windowStr})`;
        } else if (isWriting) {
          if (sign > 0) {
            closingFlowStatus = fullTier === 3 ? "INSTITUTIONAL_PUT_BLITZ" : fullTier === 2 ? "BULLISH" : "MILD_BULLISH";
            closingFlowDetail = `${fullTier === 3 ? "Massive late Put writing" : fullTier === 2 ? "Strong late Put writing" : "Moderate late Put addition"} — WRITING-driven (${netTxt}: ${closingFlow.legsText} ${windowStr}).${fullTier === 3 ? " Aggressive institutional floor defense." : ""}`;
          } else {
            closingFlowStatus = fullTier === 3 ? "INSTITUTIONAL_CALL_BLITZ" : fullTier === 2 ? "BEARISH" : "MILD_BEARISH";
            closingFlowDetail = `${fullTier === 3 ? "Massive late Call writing" : fullTier === 2 ? "Heavy late Call writing" : "Moderate late Call addition"} — WRITING-driven (${netTxt}: ${closingFlow.legsText} ${windowStr}).${fullTier === 3 ? " Aggressive institutional ceiling." : ""}`;
          }
        } else if (closingFlow.driver === "UNWINDING") {
          closingFlowStatus = sign > 0 ? "BULLISH_CALL_UNWINDING" : "BEARISH_PUT_UNWINDING";
          closingFlowDetail = sign > 0
            ? `Call writers closing / resistance withdrawn — UNWINDING-driven, not fresh put writing (${netTxt}: ${closingFlow.legsText} ${windowStr}). Weighted one tier lower.`
            : `Put writers closing / support withdrawn — UNWINDING-driven, not fresh call writing (${netTxt}: ${closingFlow.legsText} ${windowStr}). Weighted one tier lower.`;
        } else if (closingFlow.driver === "MIXED") {
          closingFlowStatus = sign > 0 ? "MIXED_BULLISH" : "MIXED_BEARISH";
          closingFlowDetail = `Mixed closing flow (${netTxt}: ${closingFlow.legsText} ${windowStr}) — neither leg dominates. Weighted one tier lower.`;
        } else {
          closingFlowStatus = sign > 0 ? "BULLISH_UNCONFIRMED" : "BEARISH_UNCONFIRMED";
          closingFlowDetail = `Closing flow ${netTxt} ${windowStr}; put/call legs unavailable, driver unknown. Weighted one tier lower.`;
        }
        closingImpact = groupB === 0 ? "0 pts" : `${signedPts(groupB)}${closingFlowStatus.includes("BLITZ") ? " (Institutional Blitz)" : ""}${!isWriting && fullTier > 0 ? ` (${legs}, one tier lower)` : ""}`;
      }
    }
  } else {
    closingFlowStatus = "AWAITING_DATA";
    closingFlowDetail = "Data Integrity Notice: Insufficient intraday timeline ticks (< 3). Scoring held neutral.";
    closingImpact = "0 pts (Data Pending)";
  }

  if (rolloverExpiry && closingFlowDetail && !closingFlowDetail.includes(rolloverNote)) {
    closingFlowDetail += rolloverNote;
  }

  // Once the closing window is active, missing / gappy data makes group B UNVERIFIED (0 pts).
  const closingWindowActive = isSettledReview || nowMins >= flowActivateMins;
  const groupBUnverified = closingWindowActive && !closingFlowPending &&
    (closingFlowStatus === "UNVERIFIED" || closingFlowStatus === "AWAITING_DATA");
  if (groupBUnverified && closingFlowStatus === "AWAITING_DATA") {
    closingFlowDetail = `UNVERIFIED — ${closingFlowDetail}`;
    closingImpact = "0 pts (UNVERIFIED)";
  }

  detailAudit.push({
    label: flowLabel,
    group: "B",
    unverified: groupBUnverified,
    coverage: closingCoverage,
    status: closingFlowStatus,
    detail: closingFlowDetail,
    impact: closingImpact,
    flow: closingFlow ? {
      netDelta: closingFlow.netDelta,
      putLegDelta: closingFlow.putLegDelta,
      callLegDelta: closingFlow.callLegDelta,
      driver: closingFlow.driver,
      dominantLeg: closingFlow.dominantLeg,
      dominantShare: closingFlow.dominantShare,
    } : null,
  });

  if (macroTurn && macroTurn.message) {
    detailAudit.push({
      label: "30-Min Macro Turn",
      group: "INFO",
      status: macroTurn.type || macroTurn.status || "INFO",
      detail: `${macroTurn.message} Not scored: its window overlaps the ${flowAnchorStr}+ closing window already scored in Group B (same closing delta counted once).`,
      impact: "0 pts (counted in Group B)",
    });
  }

  // ═════════════ GROUP C · Futures (quadrant + basis) ═════════════
  const quadInfo = futuresQuadrant || fusion?.quadrantInfo || null;
  const quadrant = quadInfo?.quadrant || "UNAVAILABLE";
  const quadSource = quadInfo?.sourceLabel || fusion?.quadrantSourceLabel || null;
  let quadPts = 0;
  if (quadrant === "LONG_BUILDUP") quadPts = 1;
  else if (quadrant === "SHORT_BUILDUP") quadPts = -1;
  const quadDir = ["LONG_BUILDUP", "SHORT_COVERING"].includes(quadrant) ? 1
    : ["SHORT_BUILDUP", "LONG_UNWINDING"].includes(quadrant) ? -1 : 0;

  let basisPts = 0;
  let basisDetail = "basis unavailable";
  if (futuresMetrics && Number.isFinite(Number(futuresMetrics.rawBasis))) {
    if (spotFrozenNow) {
      basisDetail = `basis not scored (${closingAuctionNote(sessionIso)}; futures − frozen spot is not a basis)`;
    } else {
      const adj = Number(futuresMetrics.adjustedBasisSpread ?? 0);
      // Since-open basis change: null when there is no valid session anchor → "unavailable",
      // and it then takes no part in the basis direction (never measured from zero).
      const intraRaw = futuresMetrics.intradayBasisDelta;
      const intra = intraRaw === null || intraRaw === undefined || !Number.isFinite(Number(intraRaw)) ? null : Number(intraRaw);
      const anchorTime = futuresMetrics.intradayBasisAnchor?.time || null;
      const raw = Number(futuresMetrics.rawBasis ?? 0);
      const basisBull = adj >= -5 || (intra !== null && intra >= 5);
      const basisBear = raw < 0 || adj <= -10 || (intra !== null && intra <= -5);
      const basisDir = basisBull && !basisBear ? 1 : basisBear && !basisBull ? -1 : 0;
      basisPts = quadDir !== 0 && basisDir === quadDir ? basisDir : 0;
      const intraTxt = intra === null
        ? "Δ since open unavailable (no valid session anchor tick)"
        : `Δ ${intra}${anchorTime ? ` since ${anchorTime}` : ""}`;
      basisDetail = `basis raw ${raw}, adj ${adj}, ${intraTxt} → ${basisDir > 0 ? "bullish" : basisDir < 0 ? "bearish" : "mixed"}${basisPts !== 0 ? " (confirms quadrant)" : quadDir !== 0 && basisDir !== 0 ? " (contradicts quadrant, 0 pts)" : ""}`;
    }
  }
  // Futures missing or stale (cached snapshot) → group C UNVERIFIED (0 pts).
  const groupCUnverified = quadrant === "UNAVAILABLE" || futuresMetrics?.isStale === true;
  const groupCReason = !groupCUnverified ? null
    : futuresMetrics?.isStale === true ? "futures snapshot is stale (cached, not live)" : "futures quadrant unavailable";
  const groupC = groupCUnverified ? 0 : clampAbs(quadPts + basisPts, EOD_GROUP_CAPS.C);
  detailAudit.push({
    label: "Futures Quadrant & Basis",
    group: "C",
    unverified: groupCUnverified,
    status: quadrant,
    detail: groupCUnverified
      ? `UNVERIFIED — ${groupCReason}. Futures not scored.`
      : `Quadrant ${quadrant.replace(/_/g, " ")}${quadSource ? ` [${quadSource}]` : ""}: ${signedPts(quadPts)}; ${basisDetail}${basisPts ? `: ${signedPts(basisPts)}` : ""}.`,
    impact: groupCUnverified ? "0 pts (UNVERIFIED)" : groupC === 0 ? "0 pts" : signedPts(groupC),
  });

  // ═════════════ Guardrails (no points) ═════════════
  let score = groupA + groupB + groupC;

  let lateVetoWarning = null;
  // A late blitz veto needs WRITING-driven flow on the opposing side (fresh calls / fresh puts).
  const isLateCallBlitz = isClosingDataValid && lastHourNetDelta <= -50000 &&
    closingFlow?.driver === "WRITING" && closingFlow?.dominantLeg === "CALL";
  const isLatePutBlitz = isClosingDataValid && lastHourNetDelta >= 50000 &&
    closingFlow?.driver === "WRITING" && closingFlow?.dominantLeg === "PUT";

  const slShort = roofStrike && Number(roofStrike) > Number(spot) ? Number(roofStrike) : Math.round(Number(spot) + 35);
  const targetShort = floorStrike && Number(floorStrike) < Number(spot) ? Number(floorStrike) : Math.round(Number(spot) - 70);

  const slLong = floorStrike && Number(floorStrike) < Number(spot) ? Number(floorStrike) : Math.round(Number(spot) - 35);
  const targetLong = roofStrike && Number(roofStrike) > Number(spot) ? Number(roofStrike) : Math.round(Number(spot) + 70);

  const vetoAnchorTime = p1415?.time || flowAnchorStr;
  const guardAudit = [];

  if (isLateCallBlitz) {
    score = Math.min(1, score);
    const callLots = formatLotsAbs(lastHourNetDelta);
    lateVetoWarning = `⚠️ LATE CALL BLITZ VETO: Heavy Call writing (${callLots} lots net; ${closingFlow.legsText}) entered after ${vetoAnchorTime}. BTST strictly forbidden. Short / STBT PE carry with Strict SL at ${slShort} (Roof Resistance). Target: Morning gap-down toward Floor (${targetShort}).`;
    guardAudit.push({
      label: isSunday ? "Muhurat Institutional Veto Guardrail" : "14:15+ Institutional Veto Guardrail",
      group: "GUARD",
      status: "BEARISH_VETO",
      detail: lateVetoWarning,
      impact: `VETO BTST · Short SL: ${slShort}`,
    });
  } else if (isLatePutBlitz) {
    score = Math.max(-1, score);
    const putLots = formatLotsAbs(lastHourNetDelta);
    lateVetoWarning = `⚠️ LATE PUT UNDERWRITING VETO: Heavy Put writing (${putLots} lots net; ${closingFlow.legsText}) entered after ${vetoAnchorTime}. STBT strictly forbidden. Long / BTST CE carry with Strict SL at ${slLong} (Floor Support). Target: Morning gap-up toward Roof (${targetLong}).`;
    guardAudit.push({
      label: isSunday ? "Muhurat Institutional Veto Guardrail" : "14:15+ Institutional Veto Guardrail",
      group: "GUARD",
      status: "BULLISH_VETO",
      detail: lateVetoWarning,
      impact: `VETO STBT · Long SL: ${slLong}`,
    });
  }

  // Smart Money Futures Fusion: veto guardrail / information only — no points.
  let fusionVetoWarning = null;
  if (fusion?.eodCarryVeto === "VETO_BTST") {
    score = Math.min(1, score);
    fusionVetoWarning = `🚨 FUSION BULL TRAP VETO: ${fusion.headline}. BTST strictly forbidden. ${fusion.rationale}`;
    guardAudit.push({
      label: "Smart Money Futures Fusion",
      group: "GUARD",
      status: "BEARISH_VETO",
      impact: "VETO BTST (Bull Trap)",
      detail: fusionVetoWarning,
    });
  } else if (fusion?.eodCarryVeto === "VETO_STBT") {
    score = Math.max(-1, score);
    fusionVetoWarning = `🟢 FUSION BEAR TRAP VETO: ${fusion.headline}. STBT strictly forbidden. ${fusion.rationale}`;
    guardAudit.push({
      label: "Smart Money Futures Fusion",
      group: "GUARD",
      status: "BULLISH_VETO",
      impact: "VETO STBT (Bear Trap)",
      detail: fusionVetoWarning,
    });
  } else if (fusion) {
    guardAudit.push({
      label: "Smart Money Futures Fusion",
      group: "INFO",
      status: fusion.scenarioId,
      impact: "0 pts (scored via Groups A and C)",
      detail: `${fusion.badge}: ${fusion.headline}. ${fusion.rationale}`,
    });
  }

  // The owner's PCR rule: a short that every other check would have carried is not carried.
  let pcrVeto = null;
  if (pcrRule?.on && pcrRule.veto && score <= -(isFriday ? 4 : 3)) {
    pcrVeto = `The score says short (${score}). ${pcrRule.veto}`;
    score = Math.max(-1, score);
    guardAudit.push({
      label: "Price down, PCR not lower (owner's rule)",
      group: "GUARD",
      status: "BULLISH_VETO",
      detail: pcrVeto,
      impact: "VETO STBT",
    });
  }

  const groups = {
    A: { id: "A", name: "Options positioning (PCR / ΔPCR / walls)", contribution: groupA, raw: rawA, cap: EOD_GROUP_CAPS.A },
    B: { id: "B", name: `Closing options flow (${flowAnchorStr}+)`, contribution: groupB, raw: groupB, cap: EOD_GROUP_CAPS.B, driver: closingFlow?.driver || null, unverified: groupBUnverified, pending: !closingWindowActive || closingFlowPending, coverage: closingCoverage, chainExpiry: rolloverExpiry },
    C: { id: "C", name: "Futures (quadrant + basis)", contribution: groupC, raw: quadPts + basisPts, cap: EOD_GROUP_CAPS.C, quadrant, quadrantSource: quadSource, unverified: groupCUnverified, unverifiedReason: groupCReason },
  };
  groups.A.unverified = false;
  const groupSummary = (g, parts) => ({
    label: `Group ${g.id} · ${g.name}`,
    group: g.id,
    isGroupSummary: true,
    unverified: Boolean(g.unverified),
    status: g.unverified ? "UNVERIFIED" : g.contribution > 0 ? "BULLISH" : g.contribution < 0 ? "BEARISH" : "NEUTRAL",
    contribution: g.contribution,
    detail: parts,
    impact: `${g.contribution === 0 ? "0 pts" : signedPts(g.contribution)}${g.unverified ? " (UNVERIFIED)" : ""} (cap ±${g.cap})`,
  });
  audit.push(
    groupSummary(groups.A, `Full-day writing ${signedPts(fullDayPts)}, PCR ${signedPts(pcrPts)}, walls ${signedPts(levelPts)} → raw ${signedPts(rawA)}${rawA !== groupA ? `, capped to ${signedPts(groupA)} (writing ratio and ΔPCR are the same ratio)` : ""}.`),
    groupSummary(groups.B, closingFlowDetail),
    groupSummary(groups.C, groupCUnverified ? `UNVERIFIED — ${groupCReason}. Futures not scored.` : `Quadrant ${quadrant.replace(/_/g, " ")}${quadSource ? ` [${quadSource}]` : ""} ${signedPts(quadPts)}; ${basisDetail}.`),
    ...detailAudit,
    ...guardAudit,
  );

  const isDecisionWindow = isSunday
    ? (nowMins >= 900 && nowMins <= 960) // 15:00 to 16:00 IST on Sunday Muhurat
    : (nowMins >= 885 && nowMins <= closeMins); // 14:45 to the F&O close (15:40; 15:45 from 7-Dec-2026) on weekdays

  let statusLabel = "EARLY MONITORING";
  if (isSaturday) {
    statusLabel = muhuratTomorrow
      ? "WEEKEND CLOSED · PREVIOUS SESSION SETTLED (🪔 Diwali Muhurat Tomorrow 14:00 - 16:00 IST)"
      : "WEEKEND CLOSED · PREVIOUS SESSION SETTLED (Next session Monday 09:15 IST)";
  } else if (isSunday) {
    if (isDecisionWindow) {
      statusLabel = "🪔 DIWALI MUHURAT EXECUTION WINDOW (15:00 - 15:20 IST)";
    } else if (nowMins > 960 && nowMins < 1380) {
      statusLabel = "🪔 DIWALI MUHURAT CLOSED · EOD DECISION SETTLED AT 16:00 IST (Active until 23:00 IST)";
    } else if (nowMins >= 1380 || nowMins < 840) {
      statusLabel = "🪔 DIWALI MUHURAT PRE-MARKET · WINDOW OPENS AT 14:00 IST (Trading 14:20 - 15:20)";
    } else {
      statusLabel = "🪔 DIWALI MUHURAT MONITORING · TRADING ACTIVE (14:20 - 15:20 IST)";
    }
  } else {
    // Weekday label derived from the real schedule constants (12-Nov: the old fixed text said
    // "ACTIVE EXECUTION WINDOW (15:00 - 15:25 IST)", which matched nothing that actually runs).
    statusLabel = eodScheduleLabel({ nowMins, isoDate: sessionIso });
  }

  let verdict;
  let bias;
  let sizing;
  let action;
  const thresh = isFriday ? 4 : 3;

  if (score >= thresh) {
    verdict = "CARRY NIFTY CE (BTST)";
    bias = "BULLISH";
    sizing = isFriday ? "50% Size (Weekend Risk Control)" : "75% Normal Size";
    action = `Favorable for holding overnight Nifty CE. Smart money has underwritten downside risk. Target: Morning gap-up continuation toward ${roofStrike}. Strict SL: Close below Floor Support (${slLong}).`;
    if (pcrWarning) {
      action += ` [${pcrWarning}: Tighten stop at ${slLong} due to extreme PCR stretch].`;
    }
  } else if (score <= -thresh) {
    verdict = "CARRY NIFTY PE (STBT)";
    bias = "BEARISH";
    sizing = isFriday ? "50% Size (Weekend Risk Control)" : "75% Normal Size";
    action = closingFlow?.driver === "UNWINDING" && groupB < 0
      ? `Favorable for holding overnight Nifty PE. Put support was withdrawn into the close (not fresh call writing). Target: Morning gap-down slippage toward ${floorStrike}. Strict SL: Close above Roof Resistance (${slShort}).`
      : `Favorable for holding overnight Nifty PE. Smart money heavily capped resistance. Target: Morning gap-down slippage toward ${floorStrike}. Strict SL: Close above Roof Resistance (${slShort}).`;
    if (pcrWarning) {
      action += ` [${pcrWarning}: Tighten stop at ${slShort} due to oversold squeeze risk].`;
    }
  } else {
    verdict = "EXIT TO CASH / DO NOT CARRY";
    bias = "NEUTRAL";
    sizing = "0% (Cash Only)";
    if (pcrVeto) {
      action = pcrVeto;
    } else if (fusionVetoWarning) {
      action = `${fusionVetoWarning} Carry 0 overnight leverage in cash.`;
    } else if (lateVetoWarning) {
      action = `${lateVetoWarning} Conservative / Friday weekend risk: Carry 0 leverage in cash.`;
    } else {
      const riskReason = isFriday
        ? "Friday weekend alert: 2 full days of theta decay + weekend event risk without clear 80%+ institutional dominance"
        : isSunday
        ? "Diwali Muhurat session showing balanced writing without clear overnight edge"
        : pcrWarning
        ? `Market showing mixed signals under ${pcrWarning}`
        : "Balanced intraday flow without clear overnight edge";
      action = `${riskReason}. Carry 0 overnight leverage and preserve capital for next market open.`;
    }
  }

  // Agreement score (replaces the old "conviction %" = 72 + 4×|score|, which was not a probability).
  const groupList = [groups.A, groups.B, groups.C];
  let conviction;
  let agreeing = [];
  let opposing = [];
  if (bias !== "NEUTRAL") {
    const dir = bias === "BULLISH" ? 1 : -1;
    agreeing = groupList.filter(g => Math.sign(g.contribution) === dir);
    opposing = groupList.filter(g => Math.sign(g.contribution) === -dir);
    const strength = agreeing.length
      ? agreeing.reduce((s, g) => s + Math.abs(g.contribution) / g.cap, 0) / agreeing.length
      : 0;
    const cap = EOD_AGREEMENT_CAPS[agreeing.length];
    conviction = Math.max(0, Math.round(cap * (0.5 + 0.5 * strength)) - OPPOSING_GROUP_PENALTY * opposing.length);
  } else {
    // No carry: NO agreement percentage (12-Nov showed "90" on a score-0 NO CARRY, which read as
    // confidence). Show how far the score is from each threshold instead.
    conviction = null;
  }
  const thresholdDistance = {
    score,
    btstThreshold: thresh,
    stbtThreshold: -thresh,
    toBtst: Math.max(0, thresh - score),
    toStbt: Math.max(0, score + thresh),
    text: `Score ${score >= 0 ? "+" : ""}${score} · ${Math.max(0, thresh - score)} pt${Math.abs(thresh - score) === 1 ? "" : "s"} short of BTST (≥ +${thresh}) · ${Math.max(0, score + thresh)} pt${Math.abs(score + thresh) === 1 ? "" : "s"} short of STBT (≤ −${thresh})`,
  };
  const agreement = bias === "NEUTRAL"
    ? {
        kind: "THRESHOLD_DISTANCE",
        isProbability: false,
        label: "No carry: distance to each threshold (no agreement figure)",
        value: null,
        cap: null,
        groupsAgreeing: [],
        groupsOpposing: [],
        verdictSide: "STAND_ASIDE",
        thresholdDistance,
      }
    : {
        kind: "RULE_BASED_AGREEMENT",
        isProbability: false,
        label: EOD_AGREEMENT_LABEL,
        value: conviction,
        cap: EOD_AGREEMENT_CAPS[agreeing.length],
        groupsAgreeing: agreeing.map(g => g.id),
        groupsOpposing: opposing.map(g => g.id),
        verdictSide: bias,
      };

  // Data-quality caveat: an UNVERIFIED group scored 0 because its window lacked coverage.
  const unverifiedGroups = groupList.filter(g => g.unverified).map(g => g.id);
  const unverifiedReasons = unverifiedGroups.map(id => id === "B"
    ? `Group B closing flow: ${closingFlowDetail.replace(/^UNVERIFIED — /, "")}`
    : `Group C futures: ${groupCReason}`);
  const dataQualityCaveat = unverifiedGroups.length
    ? `⚠️ Data caveat: ${unverifiedReasons.join("; ")} — scored 0 (UNVERIFIED); the verdict rests on the verified groups only.`
    : null;
  if (dataQualityCaveat) action = `${dataQualityCaveat} ${action}`;
  const pcrUnchecked = bias === "BEARISH" && pcrRule?.on && pcrRule.tried && !pcrRule.checked
    ? `⚠️ No short is sent: your PCR rule could not be checked (${pcrRule.reason || "no reading"}).`
    : null;
  if (pcrUnchecked) action = `${pcrUnchecked} ${action}`;

  const decisionStop = (bias === "BEARISH" || isLateCallBlitz || fusion?.eodCarryVeto === "VETO_BTST") ? slShort : (bias === "BULLISH" || isLatePutBlitz || fusion?.eodCarryVeto === "VETO_STBT") ? slLong : null;
  const card = buildEodCard({
    bias, score, thresh, conviction, thresholdDistance, dataQualityCaveat, veto: pcrVeto || pcrUnchecked,
    stop: bias === "NEUTRAL" ? null : decisionStop, targetContract, isRollover,
    a: { contribution: groupA, fullDayStatus, pcrStatus, levelStatus, levelDetail },
    b: { contribution: groupB, pending: !closingWindowActive || closingFlowPending, unverified: groupBUnverified, coverage: closingCoverage,
      status: closingFlowStatus, net: lastHourNetDelta, anchor: flowAnchorStr, activate: minsToHHMM(flowActivateMins), chainExpiry: rolloverExpiry },
    c: { contribution: groupC, unverified: groupCUnverified, quadrant, basisPts, quadDir, basisDetail },
  });

  return {
    card,
    unverifiedGroups,
    dataQualityCaveat,
    pcrVeto,
    pcrRule: pcrRule ? { on: Boolean(pcrRule.on), checked: Boolean(pcrRule.checked), reason: pcrRule.reason || null } : null,
    verdict,
    bias,
    conviction,
    convictionLabel: bias === "NEUTRAL" ? "No carry: no agreement figure (see thresholdDistance)" : EOD_AGREEMENT_LABEL,
    thresholdDistance,
    agreement,
    sizing,
    action,
    stopLoss: (bias === "BEARISH" || isLateCallBlitz || fusion?.eodCarryVeto === "VETO_BTST") ? slShort : (bias === "BULLISH" || isLatePutBlitz || fusion?.eodCarryVeto === "VETO_STBT") ? slLong : null,
    target: (bias === "BEARISH" || isLateCallBlitz || fusion?.eodCarryVeto === "VETO_BTST") ? targetShort : (bias === "BULLISH" || isLatePutBlitz || fusion?.eodCarryVeto === "VETO_STBT") ? targetLong : null,
    score,
    groups,
    isFriday,
    isSunday,
    isDecisionWindow,
    statusLabel,
    audit,
    pcrWarning,
    pcr: numPcr,
    deltaPcr: numDelta,
    isClosingDataValid,
    lastHourNetDelta,
    closingFlow: closingFlow ? {
      netDelta: closingFlow.netDelta,
      putLegDelta: closingFlow.putLegDelta,
      callLegDelta: closingFlow.callLegDelta,
      driver: closingFlow.driver,
      dominantLeg: closingFlow.dominantLeg,
      dominantShare: closingFlow.dominantShare,
      wording: closingFlow.wording,
    } : null,
    fusion,
    targetContract: targetContract || null,
    isRollover: Boolean(isRollover),
  };
}

/**
 * Open an NSE browser-like session: load the option-chain page and collect its
 * cookies. Uses Headers.getSetCookie() so each Set-Cookie stays whole; joining
 * them with commas and splitting on "," broke on the commas inside Expires
 * dates and sent junk cookie fragments to NSE.
 */
export function parseSetCookies(res) {
  let list = [];
  if (typeof res.headers.getSetCookie === "function") list = res.headers.getSetCookie();
  if (!list.length) {
    const raw = res.headers.get("set-cookie") || "";
    // Split only on commas that start a new "name=" pair, not those inside Expires dates.
    list = raw ? raw.split(/,(?=\s*[^;,=\s]+=)/) : [];
  }
  const pairs = list
    .map(c => c.split(";")[0].trim())
    .filter(p => /^[^=\s]+=/.test(p));
  return { cookieHeader: pairs.join("; "), cookieNames: pairs.map(p => p.split("=")[0]) };
}

// NSE moved www.nseindia.com → www.nseindia.in (301) on 4-Dec-2026. API calls to the old host are
// refused (403 / connection reset): the session cookies now belong to the new host. The warmup follows
// redirects and every later call uses the origin it landed on, so a further move is followed
// automatically; NSE_ORIGIN is only the starting point.
export const NSE_ORIGIN = "https://www.nseindia.in";
/** Origin of the page the warmup actually landed on (after redirects), else NSE_ORIGIN. */
export function nseOriginFrom(res) {
  try {
    const o = new URL(res?.url || "").origin;
    return /^https:\/\/([a-z0-9-]+\.)*nseindia\.(in|com)$/i.test(o) ? o : NSE_ORIGIN;
  } catch { return NSE_ORIGIN; }
}

async function openNseSession(headers, signal) {
  const warmup = await fetch(`${NSE_ORIGIN}/option-chain`, {
    headers,
    signal,
  });
  const { cookieHeader, cookieNames } = parseSetCookies(warmup);
  const origin = nseOriginFrom(warmup);
  if (!warmup.ok) console.warn(`NSE warmup returned ${warmup.status}; cookies: ${cookieNames.join(",") || "none"}`);
  return { cookieHeader, cookieNames, warmupStatus: warmup.status, origin };
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-webhook-secret");
  res.setHeader("Cache-Control", "s-maxage=30, stale-while-revalidate=60");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const today = getISTDateStr();
  const now = Date.now();

  // Handle client-to-server sync via POST (e.g. mobile or desktop sharing gathered 1-min ticks or EOD history)
  // Requires the webhook secret (fail closed: 503 if unconfigured, 401 if missing/wrong).
  if (req.method === "POST") {
    let body = null;
    try {
      body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    } catch (e) {
      body = null;
    }
    const auth = authorizeRequest(req, body);
    if (!auth.ok) {
      return res.status(auth.status).json({ success: false, error: auth.error });
    }
    try {
      if (!body || typeof body !== "object") throw new Error("Invalid sync payload");
      if (body?.action === "sync_eod_history" && Array.isArray(body?.history)) {
        // Closed-weekend rows are dropped; dates normalised and deduplicated (src/eodTrackRecord.js).
        const cleanHistory = sanitizeEodHistory(body.history, { limit: 60 });
        if (REDIS_URL) {
          await saveRedisEodHistory(cleanHistory);
        }
        cache = { data: null, timestamp: 0 };
        return res.status(200).json({ success: true, count: cleanHistory.length });
      }
      const incoming = body?.timeline;
      if (Array.isArray(incoming) && incoming.length > 0) {
        const sessionInfo = getMarketSessionInfo();
        const isSunday = sessionInfo.isSunday;
        const openMins = isSunday ? 840 : 555;
        const closeMins = isSunday ? 960 : fnoCloseMinsFor(getISTIsoDateStr());
        const nowMins = getISTMinutes();

        const filterFn = pt => {
          if (!pt) return false;
          const m = pt.minutes || 0;
          if (sessionInfo.isLiveMarket) {
            return m >= openMins && m <= nowMins;
          }
          return m <= closeMins;
        };

        if (body?.replaceTimeline) {
          intradayHistory = incoming
            .filter(filterFn)
            .sort((a, b) => (a.minutes || 0) - (b.minutes || 0));
        } else {
          const map = new Map();
          for (const pt of intradayHistory) {
            if (filterFn(pt)) map.set(pt.time, pt);
          }
          for (const pt of incoming) {
            if (filterFn(pt)) map.set(pt.time, pt);
          }
          intradayHistory = Array.from(map.values()).sort((a, b) => (a.minutes || 0) - (b.minutes || 0));
        }
        if (REDIS_URL) {
          await persistTimeline(today, intradayHistory, intradayHistory, { replace: Boolean(body?.replaceTimeline) });
        }
        cache = { data: null, timestamp: 0 }; // invalidate cache on sync
        return res.status(200).json({ success: true, count: intradayHistory.length });
      }
      return res.status(200).json({ success: true, count: intradayHistory.length });
    } catch (e) {
      return res.status(400).json({ error: "Invalid sync payload" });
    }
  }

  // Handle multi-day historical timeline query (last 7-14 days)
  if (req.query?.timelineDate) {
    const reqDate = String(req.query.timelineDate).trim();
    const cleanKey = reqDate.replace(/\//g, "-");

    if (REDIS_URL) {
      const remote = await getRedisTimeline(cleanKey);
      if (Array.isArray(remote) && remote.length > 0) {
        return res.status(200).json({
          success: true,
          date: cleanKey,
          timeline: remote,
          source: "redis"
        });
      }
    }

    const iso = normalizeDateToIso(cleanKey);
    const seed = CANONICAL_EOD_SEED_HISTORY.find(s => s.isoDate === iso || s.date === cleanKey);
    if (seed) {
      const canonicalTimeline = getSessionTimelineByDate(iso, seed);
      return res.status(200).json({
        success: true,
        date: iso,
        timeline: canonicalTimeline,
        source: "canonical",
        session: seed,
      });
    }

    return res.status(404).json({
      success: false,
      error: `Timeline not found for date ${cleanKey}`
    });
  }

  // Brent + USDINR for the dashboard header: two stored reads (both pushed by the VM), never NSE
  // and never an outside price feed.
  if (req.query?.macro === "1" || req.query?.macro === "true") {
    const nowMs = Date.now();
    const brentRead = REDIS_URL ? redisRestGet(BRENT_KEY) : null; // alongside the snapshot read; null on failure
    let snap = null;
    try { snap = REDIS_URL ? await withStoredTimeline(await redisRestGet("nifty:flow:latest")) : null; } catch (e) { snap = null; }
    if (!snap?.macro) { try { snap = (await getRedisSessionPayload()) || snap; } catch (e) { /* keep what we have */ } }
    const view = buildMacroView(snap || cache.data, (await brentRead)?.quote || null, nowMs);
    return res.status(200).json(view ? { success: true, ...view } : { success: false, reason: "NO_MACRO_DATA" });
  }

  // The stock names of the 15:15 list for the Top tab and how they stand now: two stored reads (pushed by the VM), never NSE.
  if (req.query?.stockPicks === "1") {
    const [kept, now] = REDIS_URL ? await Promise.all([redisRestGet(STOCK_PICKS_KEY), redisRestGet(STOCK_LIVE_KEY)]) : [];
    return res.status(200).json(kept?.picks ? { success: true, picks: kept.picks, live: now?.live || null } : { success: false, reason: "NO_PICKS" });
  }

  // `force=true` (bypass market-hours/caches) and `test=eod_alert` (sends Telegram) require the secret.
  if (req.query?.force === "true" || req.query?.test === "eod_alert") {
    const auth = authorizeRequest(req);
    if (!auth.ok) {
      return res.status(auth.status).json({ success: false, error: auth.error });
    }
  }

  const sessionInfo = getMarketSessionInfo();
  const force = req.query?.force === "true";
  const isCronRequest = req.query?.cron === "true" ||
                        req.query?.cron === "1" ||
                        req.query?.compact === "true" ||
                        /cron|uptime|ping|curl/i.test(req.headers?.["user-agent"] || "");

  const queryExpiry = req.query?.expiry ? String(req.query.expiry).trim().toLowerCase() : null;
  const isSpecificExpiry = Boolean(queryExpiry && queryExpiry !== "auto");

  // 1. Outside live market hours (Weekends, Evenings, Nights, Pre-market)
  // If specific expiry is NOT requested, serve the settled session state without querying NSE (which is closed)
  if (!sessionInfo.isLiveMarket && !force && !isSpecificExpiry) {
    if (isCronRequest) {
      return res.status(200).json({
        ok: true,
        cron: true,
        status: "MARKET_CLOSED_SETTLED",
        timestamp: getISTTimeStr(),
        nextOpen: sessionInfo.nextOpenDescription
      });
    }
    const nearCached = cacheByExpiry.get("near") || cacheByExpiry.get("default") || (cache.data?.expiryDate ? cache : null);
    if (nearCached && (nearCached.data.isSettledSession || now - nearCached.timestamp < 3600000)) {
      return res.status(200).json({
        ...(await withHealedEodHistory(nearCached.data)),
        isLive: false,
        isSettledSession: true,
        fallbackNotice: `Market Closed · Displaying last settled trading session (Preserved until ${sessionInfo.nextOpenDescription})`,
      });
    }

    if (REDIS_URL) {
      const persisted = await getRedisSessionPayload();
      if (persisted) {
        const enriched = {
          ...(await withHealedEodHistory(persisted)),
          isLive: false,
          isSettledSession: true,
          fallbackNotice: `Market Closed · Displaying last settled trading session (Preserved until ${sessionInfo.nextOpenDescription})`,
        };
        cache = { data: enriched, timestamp: now };
        cacheByExpiry.set("near", { data: enriched, timestamp: now });
        cacheByExpiry.set("default", { data: enriched, timestamp: now });
        return res.status(200).json(enriched);
      }
    }

    const fallbackPayload = getFallbackData();
    cache = { data: fallbackPayload, timestamp: now };
    cacheByExpiry.set("near", { data: fallbackPayload, timestamp: now });
    cacheByExpiry.set("default", { data: fallbackPayload, timestamp: now });
    return res.status(200).json(fallbackPayload);
  }

  // Outside live market hours with a specific expiry requested: serve from cache if available (valid for 1 hr)
  if (!sessionInfo.isLiveMarket && !force && isSpecificExpiry) {
    const cached = cacheByExpiry.get(queryExpiry);
    if (cached && (cached.data.isSettledSession || now - cached.timestamp < 3600000)) {
      return res.status(200).json({
        ...cached.data,
        isLive: false,
        isSettledSession: true,
        fallbackNotice: `Market Closed · Displaying last settled trading session (Preserved until ${sessionInfo.nextOpenDescription})`,
      });
    }
  }

  // 2. During Live Market Hours: serve memory cache if fresh (< 5 seconds) for this specific expiry
  const cacheKey = queryExpiry || "near";
  const cachedForExpiry = cacheByExpiry.get(cacheKey) || (queryExpiry ? null : (cache.data ? cache : null));
  if (!force && cachedForExpiry?.data && cachedForExpiry.data.isLive && (now - cachedForExpiry.timestamp < 5000)) {
    if (isCronRequest) {
      return res.status(200).json({
        ok: true,
        cron: true,
        status: "CACHED_FRESH",
        timestamp: cachedForExpiry.data.timestamp,
        spot: cachedForExpiry.data.spotPrice
      });
    }
    return res.status(200).json(cachedForExpiry.data);
  }

  // NSE refuses Vercel (4-Dec-2026): while the VM keeps pushing Upstox data, the default and near
  // views are served from its snapshot instead of a doomed NSE call. The poll computes that snapshot
  // as "near", which on an expiry-day afternoon already carries next week's floor / roof / writing
  // (rollover.isEvaluatingNextExpiry). The decision is not taken from lastKnownExpiryDates: this
  // lambda never refreshes that list while NSE is blocked (review 4-Dec). Specific / next / monthly
  // expiries still try NSE as before.
  const wantsNear = !queryExpiry || queryExpiry === "near" || queryExpiry === "today";
  if (!force && wantsNear && REDIS_URL) {
    try {
      const pushed = await redisRestGet("nifty:flow:latest");
      if (isFreshPushedSnapshot(pushed, now)) {
        if (isCronRequest) {
          return res.status(200).json({ ok: true, cron: true, status: "PUSHED_FRESH", timestamp: pushed.timestamp, spot: pushed.spotPrice });
        }
        return res.status(200).json(await withStoredTimeline(pushed));
      }
    } catch (e) {
      console.warn("Pushed snapshot read failed, trying NSE:", e.message);
    }
  }

  // Live fetch → compute → payload → persist runs through the shared refresh core.
  // The browser path keeps the fire-and-forget Redis write so response latency is unchanged.
  const refresh = await refreshLiveSnapshot({
    now,
    sessionInfo,
    queryExpiry,
    rolloverRequested: req.query?.rollover === "true",
    isEodTest: req.query?.test === "eod_alert", // authorised above
    awaitPersist: false,
    source: isCronRequest ? "cron" : "browser",
  });
  if (refresh.ok) {
    const payload = refresh.payload;
    if (isCronRequest) {
      return res.status(200).json({
        ok: true,
        cron: true,
        status: "LIVE_POLL_SUCCESS",
        timestamp: payload.timestamp,
        spot: payload.spotPrice,
        pcr: payload.pcr,
        ticks: intradayHistory.length
      });
    }
    return res.status(200).json(payload);
  }
  {
    const err = refresh.errorObject || new Error(refresh.error);
    console.error("NSE Live fetch error, falling back to cached state:", err);
    if (isCronRequest) {
      return res.status(200).json({
        ok: true,
        cron: true,
        status: "FALLBACK_CACHED",
        spot: cache.data?.spotPrice || 25030.35
      });
    }

    if (isSpecificExpiry) {
      const cachedExpiry = cacheByExpiry.get(queryExpiry);
      if (cachedExpiry) {
        return res.status(200).json({
          ...cachedExpiry.data,
          isLive: false,
          isSettledSession: true,
          fallbackNotice: `Market Closed · Displaying last settled trading session (Preserved until ${sessionInfo.nextOpenDescription})`,
        });
      }
    }

    if (!isSpecificExpiry && cache.data) {
      return res.status(200).json({
        ...cache.data,
        isLive: false,
        isSettledSession: true,
        fallbackNotice: `Market Closed · Displaying last settled trading session (Preserved until ${sessionInfo.nextOpenDescription})`,
      });
    }

    if (!isSpecificExpiry && REDIS_URL) {
      const persisted = await getRedisSessionPayload();
      if (persisted) {
        return res.status(200).json({
          ...persisted,
          isLive: false,
          isSettledSession: true,
          fallbackNotice: `Market Closed · Displaying last settled trading session (Preserved until ${sessionInfo.nextOpenDescription})`,
        });
      }
    }

    // High fidelity default fallback based on real Friday settled session
    const fallbackPayload = getFallbackData(queryExpiry);
    return res.status(200).json(fallbackPayload);
  }
}

/**
 * Shared live refresh core: NSE fetch → compute → payload → in-memory cache → Redis snapshot.
 * Used by the browser handler (awaitPersist=false, unchanged fire-and-forget write), the
 * authenticated poller and the webhook's on-demand refresh (awaitPersist=true: the
 * `nifty:flow:latest` write is awaited and a failure is reported, never swallowed).
 *
 * @param {object} [opts]
 * @param {number} [opts.now] epoch ms used for cache timestamps and snapshotAt
 * @param {object} [opts.sessionInfo] getMarketSessionInfo() result
 * @param {string|null} [opts.queryExpiry] lower-cased expiry selector (null = default selection)
 * @param {boolean} [opts.rolloverRequested] mirrors `?rollover=true`
 * @param {boolean} [opts.isEodTest] mirrors the authorised `?test=eod_alert`
 * @param {boolean} [opts.awaitPersist] await the Redis snapshot write and fail on error
 * @param {string} [opts.source] provenance stamped on the snapshot (browser|cron|poller|webhook-refresh)
 * @param {number|null} [opts.deadlineMs] absolute epoch-ms deadline; NSE fetch timeouts shrink to fit
 * @returns {Promise<{ ok: boolean, payload?: object, error?: string, stage?: "nse"|"redis",
 *   persisted?: boolean|null, snapshotAt?: number, ticks?: number, targetExpiry?: string, nearExpiry?: string }>}
 */
// ── Daily swing summary capture (SHADOW — src/swingSummary.js, docs/weekly-outlook.md) ──
// Runs only AFTER refreshLiveSnapshotCore has returned (payload computed, snapshot persisted or
// its write started). Reads values the core already computed, writes only nifty:swing:* keys, sends
// no Telegram; nothing in the refresh, decision, order, EOD or scorecard paths reads what it writes.
let swingCaptureOverride = null;
/** Tests only: replace the capture step (e.g. with one that throws). null restores the default. */
export function __setSwingCaptureForTests(fn) {
  swingCaptureOverride = typeof fn === "function" ? fn : null;
}

async function captureSwingSummary(ctx, opts = {}) {
  const cfg = getSwingConfig(process.env);
  const nowMs = Date.now();
  const deadlineMs = Number.isFinite(opts.deadlineMs) ? opts.deadlineMs : null;
  const decision = shouldCaptureSwing({
    cfg,
    sessionKind: ctx.sessionInfo?.sessionKind,
    isLiveMarket: ctx.sessionInfo?.isLiveMarket,
    istMinutes: getISTMinutes(),
    targetExpiry: ctx.targetExpiry,
    nearExpiry: ctx.nearExpiry,
    isEodTest: Boolean(opts.isEodTest),
    hasRedis: Boolean(REDIS_URL && REDIS_TOKEN),
    source: opts.source ?? "browser",
    nowMs,
    deadlineMs,
  });
  if (!decision.capture) return { status: "SKIPPED", reason: decision.reason };
  // Hard cap: never past the caller's deadline (minus a margin), never longer than maxCaptureMs.
  const capMs = Math.min(cfg.maxCaptureMs, deadlineMs !== null ? deadlineMs - nowMs - 250 : Infinity);
  if (!(capMs > 0)) return { status: "SKIPPED", reason: "no-time" };
  // Copy the tick list now: the module-level history may change under a later refresh.
  const timeline = Array.isArray(ctx.timeline) ? ctx.timeline.map((p) => ({ ...p })) : [];
  const store = scStoreFromCommand(redisRestCommand);
  const work = runSwingCapture({
    cfg,
    fetchExtras: decision.fetchExtras,
    ctx: { ...ctx, timeline },
    deps: {
      now: () => Date.now(),
      dteOf: (e) => calculateDte(e),
      claimLock: (k, ttl) => redisRestSetNx(k, String(nowMs), ttl),
      set: (k, v, ttl) => redisRestSet(k, v, ttl),
      mget: (ks) => store.mget(ks),
      fetchChain: async (expiry, timeoutMs) => {
        if (ctx.nseBundle) {
          const j = ctx.nseBundle.chains?.[expiry];
          if (!j) throw new Error(`pushed bundle has no chain for ${expiry}`);
          return { rows: j.filtered?.data || j.records?.data || [], spot: Number(j.records?.underlyingValue) || null };
        }
        const left = deadlineMs !== null ? deadlineMs - Date.now() - 300 : timeoutMs;
        if (left < 200) throw new Error("no time left in this refresh");
        const url = `${ctx.nseOrigin || NSE_ORIGIN}/api/option-chain-v3?type=Indices&symbol=NIFTY&expiry=${encodeURIComponent(expiry)}`;
        const r = await fetch(url, { headers: ctx.sessionHeaders, signal: AbortSignal.timeout(Math.min(timeoutMs, left)) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        return { rows: j.filtered?.data || j.records?.data || [], spot: Number(j.records?.underlyingValue) || null };
      },
      // Official NIFTY 50 open/high/low (parsed and checked against the ticks in src/swingSummary.js).
      fetchIndexQuote: async (timeoutMs) => {
        if (ctx.nseBundle) {
          if (!ctx.nseBundle.allIndices) throw new Error("pushed bundle has no index quote");
          return ctx.nseBundle.allIndices;
        }
        // Leave SWING_QUOTE_WRITE_RESERVE_MS (default 1500) for the day / outlook writes after it.
        const reserve = Number(process.env.SWING_QUOTE_WRITE_RESERVE_MS) > 0 ? Number(process.env.SWING_QUOTE_WRITE_RESERVE_MS) : 1500;
        const left = deadlineMs !== null ? deadlineMs - Date.now() - 300 - reserve : timeoutMs;
        if (left < 300) throw new Error("not enough time left in this refresh");
        const r = await fetch(`${ctx.nseOrigin || NSE_ORIGIN}/api/allIndices`, { headers: ctx.sessionHeaders, signal: AbortSignal.timeout(Math.min(timeoutMs, left)) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      },
    },
  });
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: "TIMEOUT", capMs }), capMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Live fetch → compute → payload → persist (refreshLiveSnapshotCore, unchanged), then the shadow
 * swing capture. The capture can never fail or change the refresh result: its errors are
 * swallowed; on awaited-persist callers (poller) it is awaited within the deadline budget, on
 * every other caller it is not awaited (no added response latency).
 */
export async function refreshLiveSnapshot(opts = {}) {
  const swingCtx = {};
  const result = await refreshLiveSnapshotCore(opts, swingCtx);
  if (!result?.ok || !swingCtx.ready) return result;
  try {
    const run = swingCaptureOverride || captureSwingSummary;
    const p = Promise.resolve(run(swingCtx, opts)).catch((e) => {
      console.error("Swing capture error:", e?.message);
      return { status: "ERROR" };
    });
    if (opts?.awaitPersist) await p;
  } catch (e) {
    console.error("Swing capture error:", e?.message);
  }
  return result;
}

/**
 * Option positioning since the open + day type / likely range (src/optionPositioning.js,
 * src/dayTypeModel.js). DISPLAY ONLY: called after every decision, read back by nothing, never
 * throws. Needs a VM push (lot size, VIX). One GET + one SET a minute on its own key.
 */
const KEEP_DAY_FROM_MIN = 870; // 14:30
const KEEP_POS_FROM_MIN = 900; // 15:00
const clockStr = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/**
 * good: a reading to save (the current one is returned unchanged). With no good reading and
 * mayRecall, the day's last saved reading is returned with frozen: true and the current message as
 * frozenReason, or `current` when there is none. Errors only lose the fallback, never the current one.
 */
async function keepOrRecall(command, key, current, good, mayRecall) {
  try {
    if (good) {
      await command(["SET", key, JSON.stringify(good), "EX", 172800]);
      return current;
    }
    if (!mayRecall) return current;
    const raw = await command(["GET", key]);
    const last = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (last && typeof last === "object" && last.status === "OK") {
      return { ...last, frozen: true, frozenReason: current?.message || null };
    }
  } catch (e) { /* display only */ }
  return current;
}

export async function buildPositioning({ nseBundle, rows, spot, expiry, date, minutes, nowMs, command, budgetMs = 2000 }) {
  const out = {};
  try {
    const q = nseBundle?.allIndices?.data?.[0] || {};
    out.dayType = { ...computeDayType({ minutes, price: spot, open: q.open, high: q.high, low: q.low, vix: nseBundle?.vix }), date };
  } catch (e) { /* display only */ }
  if (!command || !(budgetMs >= 400)) return out;
  let timer;
  try {
    const work = (async () => {
      const key = positioningKey(date, expiry);
      // A failed read must not look like "no document": that would replace the opening snapshot.
      const stored = await command(["GET", key]);
      let doc = stored || null;
      if (typeof stored === "string") {
        try { doc = JSON.parse(stored); } catch (e) { doc = null; } // unreadable: start again, labelled as a late start
      }
      const step = stepPositioning({ doc, date, minutes, rows, spot, lotSize: nseBundle?.lotSize, expiry, nowMs });
      // The range as it stood at 10:00, kept in the same document (no extra Redis calls).
      try {
        const q = nseBundle?.allIndices?.data?.[0] || {};
        const fixed = stepFixedRange({ saved: doc?.dayFixed, dayType: out.dayType, date, minutes, spot, high: q.high, low: q.low });
        if (step.doc && fixed.status === "OK") step.doc.dayFixed = fixed;
        if (step.doc || doc?.dayFixed || fixed.status !== "OK") out.dayFixed = fixed; // never show one that was not saved
      } catch (e) { /* display only */ }
      // The opening range as NSE's official high and low stood at 09:30, for the day view
      // (src/dayBias.js, src/dayPlan.js). Same document, no extra Redis calls. Display only.
      try {
        const q = nseBundle?.allIndices?.data?.[0] || {};
        const or = stepOpeningRange({ saved: doc?.openRange, date, minutes, spot, high: q.high, low: q.low, open: q.open });
        if (step.doc && or.status === "OK") step.doc.openRange = or;
        if (or.status === "OK" && (step.doc || doc?.openRange)) out.openRange = or; // never show one that was not saved
      } catch (e) { /* display only */ }
      if (step.doc) await command(["SET", key, JSON.stringify(step.doc), "EX", 259200]);
      // Keep the day's last good readings, so the panel still shows them after 14:45 (day type stops
      // there) and after the close (the expiring chain can stop giving usable figures). To keep Upstash
      // traffic near zero, a reading is saved only in the last stretch before it matters (day type from
      // 14:30, ~0.3 KB; puts against calls from 15:00, ~11 KB) and read back only on a minute without a
      // good reading after that. Never decides anything.
      out.dayType = await keepOrRecall(command, positioningLastKey(date, "day"), out.dayType,
        out.dayType?.status === "OK" && minutes >= KEEP_DAY_FROM_MIN ? { ...out.dayType, at: clockStr(minutes) } : null,
        out.dayType?.status !== "OK" && minutes > KEEP_DAY_FROM_MIN);
      return keepOrRecall(command, positioningLastKey(date, "pos"), step.view,
        step.view?.status === "OK" && minutes >= KEEP_POS_FROM_MIN ? step.view : null,
        step.view?.status !== "OK" && minutes > KEEP_POS_FROM_MIN);
    })();
    work.catch(() => {});
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), budgetMs); });
    out.positioning = await Promise.race([work, timeout]);
  } catch (e) {
    out.positioning = { status: "WAIT", message: "Storage was slow this minute, so positioning was skipped. It retries next minute." };
    console.warn("Positioning skipped:", e?.message);
  } finally {
    clearTimeout(timer);
  }
  return out;
}

async function refreshLiveSnapshotCore({
  now = Date.now(),
  sessionInfo = getMarketSessionInfo(),
  queryExpiry = null,
  rolloverRequested = false,
  isEodTest = false,
  awaitPersist = false,
  source = "browser",
  deadlineMs = null,
  nseBundle = null, // VM-pushed data already in NSE shape (src/upstoxBundle.js); replaces every NSE call
} = {}, swingCtx = null) {
  const today = getISTDateStr();
  // Keep ~2.5s for the awaited Redis write when a deadline is set.
  const fetchDeadline = Number.isFinite(deadlineMs) ? deadlineMs - (awaitPersist ? 2500 : 0) : null;
  const fetchSignal = (ms) => {
    if (fetchDeadline === null) return AbortSignal.timeout(ms);
    const remaining = fetchDeadline - Date.now();
    if (remaining <= 0) throw new Error("refresh deadline exceeded before NSE fetch");
    return AbortSignal.timeout(Math.max(200, Math.min(ms, remaining)));
  };

  let payload = null;
  let targetExpiry = null;
  let nearExpiry = null;
  let nseOrigin = NSE_ORIGIN;
  try {
    // Preload history from Redis if memory is empty
    await syncRedisHistory(today);

    const headers = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9",
      "Accept": "*/*",
      "Referer": `${NSE_ORIGIN}/option-chain`,
    };

    // 1. Session warmup with 6.5s timeout (resilient against busy closing NSE traffic)
    let session = nseBundle
      ? { cookieHeader: "", cookieNames: [], warmupStatus: "pushed", origin: NSE_ORIGIN }
      : await openNseSession(headers, fetchSignal(6500));
    nseOrigin = session.origin;
    let sessionHeaders = { ...headers, Referer: `${nseOrigin}/option-chain`, Cookie: session.cookieHeader };

    // 2. Fetch contract info to identify current expiry with 6.5s timeout
    let expiryDates = lastKnownExpiryDates;
    if (nseBundle) {
      if (!Array.isArray(nseBundle.expiryDates) || nseBundle.expiryDates.length === 0) throw new Error("pushed bundle has no expiry dates");
      expiryDates = [...nseBundle.expiryDates];
      lastKnownExpiryDates = expiryDates;
    } else try {
      const contractRes = await fetch(`${nseOrigin}/api/option-chain-contract-info?symbol=NIFTY`, {
        headers: sessionHeaders,
        signal: fetchSignal(6500),
      });
      if (contractRes.ok) {
        const contractData = await contractRes.json();
        if (Array.isArray(contractData.expiryDates) && contractData.expiryDates.length > 0) {
          expiryDates = contractData.expiryDates;
          lastKnownExpiryDates = expiryDates;
        }
      }
    } catch (e) {
      console.warn("Contract info fetch warning, using last known expiry dates:", e.message);
    }

    const activeWeekly = getActiveExpiryDate();
    nearExpiry = getActiveExpiryDate(expiryDates[0]) || activeWeekly;
    const nextExpiry = expiryDates.find(e => {
      const d = new Date(e);
      const nd = new Date(nearExpiry);
      return !isNaN(d.getTime()) && d > nd;
    }) || expiryDates[1] || "";
    const monthlyExpiry = getActiveMonthlyExpiry(expiryDates);
    const isExpiryDay = isTodayExpiryDate(nearExpiry);
    const currentMinutes = getISTMinutes();
    const isAfternoonRollover = (isExpiryDay && nextExpiry && (currentMinutes >= 840 || rolloverRequested));

    targetExpiry = nearExpiry;
    if (queryExpiry === "next" && nextExpiry) {
      targetExpiry = nextExpiry;
    } else if (queryExpiry === "today" || queryExpiry === "near") {
      targetExpiry = nearExpiry;
    } else if (queryExpiry === "monthly" && monthlyExpiry) {
      targetExpiry = monthlyExpiry;
    } else if (queryExpiry && expiryDates.some(e => e.toLowerCase() === queryExpiry)) {
      targetExpiry = expiryDates.find(e => e.toLowerCase() === queryExpiry);
    } else if (isAfternoonRollover && nextExpiry) {
      // Default to next week's expiry on expiry day afternoon (after 14:00 IST)
      targetExpiry = nextExpiry;
    }

    // 3. Fetch v3 option chain AND Nifty Futures concurrently via Promise.allSettled
    const v3Url = `${nseOrigin}/api/option-chain-v3?type=Indices&symbol=NIFTY&expiry=${encodeURIComponent(targetExpiry)}`;
    const futUrl = `${nseOrigin}/api/liveEquity-derivatives?index=nse50_fut`;

    // A pushed bundle answers each "request" locally with the NSE-shaped JSON (same downstream code).
    const pushedResponse = (obj, what) => Promise.resolve(obj
      ? new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ error: `pushed bundle has no ${what}` }), { status: 404 }));
    const pushedChain = (expiry) => pushedResponse(nseBundle.chains?.[expiry], `chain for ${expiry}`);
    const fetchPromises = nseBundle
      ? [pushedChain(targetExpiry), pushedResponse(nseBundle.futures, "futures")]
      : [
          fetch(v3Url, { headers: sessionHeaders, signal: fetchSignal(6500) }),
          fetch(futUrl, { headers: sessionHeaders, signal: fetchSignal(4500) }),
        ];

    const shouldFetchSecondaryChain = isAfternoonRollover && targetExpiry === nearExpiry && nextExpiry;
    if (shouldFetchSecondaryChain) {
      const nextV3Url = `${nseOrigin}/api/option-chain-v3?type=Indices&symbol=NIFTY&expiry=${encodeURIComponent(nextExpiry)}`;
      fetchPromises.push(nseBundle ? pushedChain(nextExpiry) : fetch(nextV3Url, { headers: sessionHeaders, signal: fetchSignal(6500) }));
    }

    const settledResults = await Promise.allSettled(fetchPromises);
    let v3Settled = settledResults[0];

    // NSE (Akamai) answers 401/403 when the session cookies are missing, stale or
    // rejected. Open a fresh session once and retry the chain on short timeouts,
    // keeping inside the 15 s function budget.
    if (!nseBundle && v3Settled.status === "fulfilled" && (v3Settled.value.status === 401 || v3Settled.value.status === 403)) {
      console.warn(`v3 option chain ${v3Settled.value.status}; reopening NSE session and retrying once`);
      try {
        session = await openNseSession(headers, fetchSignal(3500));
        sessionHeaders = { ...headers, Referer: `${session.origin}/option-chain`, Cookie: session.cookieHeader };
        const retry = await fetch(v3Url, { headers: sessionHeaders, signal: fetchSignal(3500) });
        v3Settled = { status: "fulfilled", value: retry };
      } catch (e) {
        console.warn("v3 retry after fresh session failed:", e.message);
      }
    }
    const futSettled = settledResults[1];
    const nextSettled = shouldFetchSecondaryChain ? settledResults[2] : null;

    if (v3Settled.status !== "fulfilled" || !v3Settled.value.ok) {
      if (nseBundle) throw new Error(`pushed bundle has no chain for ${targetExpiry}`);
      throw new Error(`v3 option chain failed: status ${v3Settled.status === "fulfilled" ? v3Settled.value.status : v3Settled.reason?.message} (warmup ${session.warmupStatus}, cookies [${session.cookieNames.join(",") || "none"}])`);
    }
    const v3Data = await v3Settled.value.json();

    const spot = Number(v3Data.records?.underlyingValue) || 25030.35;
    const records = v3Data.filtered?.data || v3Data.records?.data || [];
    const expiryDate = getActiveExpiryDate(targetExpiry);
    const timestampStr = v3Data.records?.timestamp || new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" });

    // Parse Next Expiry metrics if fetched during Expiry Day Rollover
    let nextMetrics = null;
    let swingPrefetchedNextRows = null; // read only by the shadow swing capture after the refresh
    if (nextSettled && nextSettled.status === "fulfilled" && nextSettled.value.ok) {
      try {
        const nextV3Data = await nextSettled.value.json();
        const nextRows = nextV3Data.filtered?.data || nextV3Data.records?.data || [];
        swingPrefetchedNextRows = nextRows;
        nextMetrics = extractOptionChainMetrics(nextRows, spot);
        nextMetrics.expiry = nextExpiry;
      } catch (e) {
        console.warn("Next expiry chain parse warning:", e.message);
      }
    }

    // Parse Nifty Futures with Rollover Protection & Graceful Degradation
    let futuresMetrics = null;
    // Session ("since open") anchor: the first tick with a VALID, live futures price, OI and spot —
    // never a null/0 tick (12-Nov: a 09:15 tick with futPrice null made the basis delta Δ 25302) and
    // never a stale carry-over quote (13-Nov). A timeline anchor always wins over the Redis baseline.
    let cachedBase = null;
    let sessionAnchor = pickSessionFuturesAnchor({ timeline: intradayHistory });
    if (!sessionAnchor && REDIS_URL) {
      cachedBase = await getRedisFuturesBaseline(today);
      sessionAnchor = pickSessionFuturesAnchor({ timeline: [], cachedBase });
    }
    const openOiBaseline = sessionAnchor?.futCombinedOI ?? null;
    const openBasisBaseline = sessionAnchor?.rawBasis ?? null;
    const openPriceBaseline = sessionAnchor?.futPrice ?? null;

    if (futSettled.status === "fulfilled" && futSettled.value.ok) {
      try {
        const rawFutJson = await futSettled.value.json();
        futuresMetrics = parseNseFuturesPayload(
          rawFutJson,
          spot,
          openBasisBaseline,
          openOiBaseline,
          openPriceBaseline
        );
        if (futuresMetrics) {
          futuresMetrics.intradayBasisAnchor = sessionAnchor
            ? {
                time: sessionAnchor.time,
                source: sessionAnchor.source,
                rawBasis: sessionAnchor.rawBasis,
                provisional: sessionAnchor.provisional ?? null,
                skippedStaleTicks: sessionAnchor.skippedStaleTicks ?? null,
                volumeResetSkipped: sessionAnchor.volumeResetSkipped ?? null,
                ...(sessionAnchor.reason ? { reason: sessionAnchor.reason } : {}),
              }
            : null;
        }
        if (futuresMetrics && REDIS_URL) {
          saveRedisFuturesSnapshot(futuresMetrics).catch(() => {});
          // A confirmed (non-provisional) timeline anchor replaces the stored baseline, which may
          // have been written from a stale first reading (13-Nov). Once per instance per anchor.
          if (sessionAnchor?.source === "timeline" && sessionAnchor.provisional === false) {
            const key = `${today}|${sessionAnchor.time}|${sessionAnchor.futPrice}|${sessionAnchor.futCombinedOI}`;
            if (key !== lastSavedAnchorBaselineKey) {
              lastSavedAnchorBaselineKey = key;
              saveRedisFuturesBaseline(today, {
                openOI: sessionAnchor.futCombinedOI,
                openBasis: sessionAnchor.rawBasis,
                openPrice: sessionAnchor.futPrice,
                openSpot: sessionAnchor.spot,
                time: sessionAnchor.time,
                timestamp: Date.now(),
              }).catch(() => {});
            }
          }
          // Only a fully valid reading may become the day's baseline.
          if (!sessionAnchor && futuresMetrics.combinedOI > 0 && futuresMetrics.lastPrice > 0 && futuresMetrics.spotPrice > 0) {
            saveRedisFuturesBaseline(today, {
              openOI: futuresMetrics.combinedOI,
              openBasis: futuresMetrics.rawBasis,
              openPrice: futuresMetrics.lastPrice,
              openSpot: futuresMetrics.spotPrice,
              time: getISTTimeStr(),
              timestamp: Date.now(),
            }).catch(() => {});
          }
        }
      } catch (e) {
        console.warn("Futures parse error:", e.message);
      }
    }

    if (!futuresMetrics && REDIS_URL) {
      const cachedFut = await getRedisFuturesSnapshot();
      if (cachedFut) {
        futuresMetrics = { ...cachedFut, isStale: true };
      }
    }

    // Baseline fallback patch: Ensure combinedChgOI is computed even if cached snapshot had 0 delta
    if (futuresMetrics && (!futuresMetrics.combinedChgOI || futuresMetrics.combinedChgOI === 0)) {
      const baseOI = openOiBaseline;
      if (baseOI && futuresMetrics.combinedOI > 0) {
        const delta = futuresMetrics.combinedOI - Number(baseOI);
        const deltaPct = Number(((delta / Number(baseOI)) * 100).toFixed(2));
        futuresMetrics.combinedChgOI = delta;
        futuresMetrics.combinedOiChangePct = deltaPct;
        futuresMetrics.nearChgOI = delta;
        const basePrice = openPriceBaseline;
        if (basePrice && futuresMetrics.lastPrice) {
          const sessionPts = Number((futuresMetrics.lastPrice - Number(basePrice)).toFixed(2));
          const sessionPct = Number(((sessionPts / Number(basePrice)) * 100).toFixed(2));
          if (Math.abs(sessionPts) > Math.abs(futuresMetrics.priceChange || 0) || Math.abs(futuresMetrics.priceChange || 0) < 5) {
            futuresMetrics.priceChange = sessionPts;
            futuresMetrics.priceChangePct = sessionPct;
          }
        }
        if (REDIS_URL) {
          saveRedisFuturesSnapshot(futuresMetrics).catch(() => {});
        }
      }
    }

    // Whole-day OI close to close: re-base on the previous session's recorded closing OI (the
    // since-open figure is inflated by the overnight OI reset). Falls back to since-open, labelled,
    // when the previous close is missing, a session is missing, or the contract rolled.
    if (futuresMetrics) {
      try {
        const dataDate = liveDataSessionDate(getISTIsoDateStr(), getISTMinutes()); // ISO; `today` is DD-MM-YYYY
        // Bounded wait: never eat into the time reserved for the awaited persist.
        const left = fetchDeadline === null ? PREV_CLOSE_MAX_WAIT_MS : fetchDeadline - Date.now() - 300;
        const loaded = futuresMetrics.isStale ? { day: null, status: "none" } : await loadPrevCloseDay(dataDate, Math.min(PREV_CLOSE_MAX_WAIT_MS, left));
        const missingNote = loaded.status === "timeout"
          ? "previous close not loaded in time"
          : loaded.status === "error" ? "previous close unavailable (Redis error)" : undefined;
        futuresMetrics = rebaseOiOnPrevClose(futuresMetrics, loaded.day, { dataDate, missingNote });
      } catch (e) {
        console.warn("Prev-close OI re-base skipped:", e.message);
      }
    }

    // Focus on strikes near spot (e.g. +/- 550 points)
    const filteredRows = records.filter(r => {
      const st = Number(r.strikePrice);
      return st && Math.abs(st - spot) <= 550;
    });

    let maxPutDoi = -Infinity;
    let floorStrike = Math.floor(spot / 100) * 100;
    let maxCallDoi = -Infinity;
    let roofStrike = Math.ceil(spot / 100) * 100 + 100;

    let totPutWriting = 0;
    let totCallWriting = 0;
    let totPutOI = 0;
    let totCallOI = 0;

    const strikes = [];

    for (const r of filteredRows) {
      const strike = Number(r.strikePrice);
      const pe = r.PE || {};
      const ce = r.CE || {};

      const pDoi = Number(pe.changeinOpenInterest) || 0;
      const cDoi = Number(ce.changeinOpenInterest) || 0;
      const pOi = Number(pe.openInterest) || 0;
      const cOi = Number(ce.openInterest) || 0;

      totPutOI += pOi;
      totCallOI += cOi;

      if (pDoi > 0) totPutWriting += pDoi;
      if (cDoi > 0) totCallWriting += cDoi;

      // Track floor (peak put writing below spot)
      if (strike <= spot && pDoi > maxPutDoi) {
        maxPutDoi = pDoi;
        floorStrike = strike;
      }

      // Track roof (peak call writing above spot)
      if (strike >= spot && cDoi > maxCallDoi) {
        maxCallDoi = cDoi;
        roofStrike = strike;
      }

      strikes.push({
        strike,
        putDeltaOI: pDoi,
        callDeltaOI: cDoi,
        putOI: pOi,
        callOI: cOi,
        putDeltaFormatted: formatLots(pDoi),
        callDeltaFormatted: formatLots(cDoi),
        putType: pDoi > 0 ? "BUILT" : pDoi < 0 ? "REMOVED" : "UNCLEAR",
        callType: cDoi > 0 ? "BUILT" : cDoi < 0 ? "REMOVED" : "UNCLEAR",
      });
    }

    // Sort strikes descending (higher strike at top)
    strikes.sort((a, b) => b.strike - a.strike);

    // Compute balance and shifts
    let balanceStatus = "Balanced";
    let recommendation = "Market balanced. Wait for directional breakout.";
    if (totPutWriting > 1.2 * totCallWriting) {
      balanceStatus = "Support Heavier";
      recommendation = "Put writing dominates. Favorable for stock CALLS on dips to support.";
    } else if (totCallWriting > 1.2 * totPutWriting) {
      balanceStatus = "Resistance Heavier";
      recommendation = "Call writing dominates. Favorable for stock PUTS / avoid fresh longs.";
    }

    // Floor/roof migration compares with this instance's previous reading. If that reading is
    // more than DQ_WINDOW_MAX_GAP_MIN minutes old, say so: it is not a continuous migration.
    const shiftNowMins = getISTMinutes();
    const shifts = describeFloorRoofShift({ previous: previousState, nowMins: shiftNowMins, floor: floorStrike, roof: roofStrike });
    let floorShift = shifts.floorShift;
    let roofShift = shifts.roofShift;
    const floorRoofCoverage = shifts.coverage;
    previousState.floor = floorStrike;
    previousState.roof = roofStrike;
    previousState.atMins = shiftNowMins;

    // Compute True Full Expiry Cumulative Open Interest across ALL strikes in option chain
    let fullExpiryPutOI = Number(v3Data.filtered?.PE?.totOI) || 0;
    let fullExpiryCallOI = Number(v3Data.filtered?.CE?.totOI) || 0;

    if (!fullExpiryPutOI || !fullExpiryCallOI) {
      fullExpiryPutOI = 0;
      fullExpiryCallOI = 0;
      for (const r of records) {
        fullExpiryPutOI += Number(r.PE?.openInterest) || 0;
        fullExpiryCallOI += Number(r.CE?.openInterest) || 0;
      }
    }

    // True Total Cumulative PCR across entire active expiry
    const pcr = fullExpiryCallOI > 0 ? Number((fullExpiryPutOI / fullExpiryCallOI).toFixed(2)) : 1.0;

    // Near-strike truncated PCR (+/- 550 strikes from spot)
    const nearPcr = totCallOI > 0 ? Number((totPutOI / totCallOI).toFixed(2)) : 1.0;

    const deltaPcr = calculateDeltaPcr(totPutWriting, totCallWriting);

    // Evaluate strike concentration for Corridor Blitz
    let roofCallDelta = 0;
    let floorPutDelta = 0;
    let totalCorridorDoi = 0;
    for (const s of strikes) {
      const pD = Math.max(0, s.putDeltaOI || 0);
      const cD = Math.max(0, s.callDeltaOI || 0);
      totalCorridorDoi += (pD + cD);
      if (s.strike === roofStrike) roofCallDelta = cD;
      if (s.strike === floorStrike) floorPutDelta = pD;
    }
    const roofCallWritingBlitz = totalCorridorDoi > 0 && (roofCallDelta / totalCorridorDoi) >= 0.20 && (totCallWriting > 1.2 * totPutWriting);
    const floorPutWritingBlitz = totalCorridorDoi > 0 && (floorPutDelta / totalCorridorDoi) >= 0.20 && (totPutWriting > 1.2 * totCallWriting);

    const optionsMetrics = {
      deltaPcr,
      pcr,
      totalPutWriting: totPutWriting,
      totalCallWriting: totCallWriting,
      roofCallWritingBlitz,
      floorPutWritingBlitz,
    };

    // Rolling-window (default 30m) futures quadrant from the stored per-minute ticks plus the
    // current reading (the current tick is appended to the timeline only after this point).
    const sessionCloseMins = sessionInfo.isSunday ? 960 : fnoCloseMinsFor(getISTIsoDateStr());
    const currentTickMins = Math.min(getISTMinutes(), sessionCloseMins);
    const intradayQuadrant = futuresMetrics && !futuresMetrics.isStale
      ? classifyIntradayFuturesQuadrant(intradayHistory, {
          current: {
            minutes: currentTickMins,
            time: toClockTimeStr(currentTickMins),
            futPrice: Number(futuresMetrics.lastPrice),
            futCombinedOI: Number(futuresMetrics.combinedOI),
          },
        })
      : null;
    const fusion = evaluateSmartMoneyFusion(futuresMetrics, optionsMetrics, {
      intradayQuadrant,
      mode: getFusionQuadrantMode(),
    });
    // Publish the quadrant fusion actually used (day by default; intraday only when
    // FUSION_QUADRANT_MODE=intraday and the window is available) so timeline
    // ticks (futQuadrant), futures.quadrant and the webhook's futures veto agree, and expose both.
    if (futuresMetrics && fusion?.quadrantInfo?.quadrant) {
      futuresMetrics.quadrant = fusion.quadrantInfo.quadrant;
      futuresMetrics.quadrantSource = fusion.quadrantSource;
      futuresMetrics.quadrantSourceLabel = fusion.quadrantSourceLabel;
      futuresMetrics.quadrantSourceReason = fusion.quadrantSourceReason;
      futuresMetrics.quadrantDay = fusion.quadrantDay;
      futuresMetrics.quadrantIntraday = fusion.quadrantIntraday;
      futuresMetrics.quadrantIntradayInformational = fusion.quadrantIntradayInformational;
      futuresMetrics.quadrantIntradayInfoLabel = fusion.quadrantIntradayInfoLabel;
    }
    // A floor/roof "shift" right after the 15:30 auction print is the corridor re-centring on
    // the auction close, not price action; say so.
    const prevTickMins = intradayHistory.length ? intradayHistory[intradayHistory.length - 1].minutes : null;
    const auctionPrintMins = weekdayClock(getISTIsoDateStr()).spotFreezeEndMins;
    if (!sessionInfo.isSunday && prevTickMins !== null && prevTickMins < auctionPrintMins && currentTickMins >= auctionPrintMins) {
      const note = ` (reference moved with the ${toClockTimeStr(auctionPrintMins)} closing-auction print — not a price move)`;
      if (floorShift.startsWith("Floor moved")) floorShift += note;
      if (roofShift.startsWith("Roof moved")) roofShift += note;
    }

    // Near expiry: always record the tick (buildTimeline appends the first tick of the
    // session even when history is empty). Any other expiry: read-only copy of the real
    // near-expiry history (possibly empty) — never synthetic ticks, never a mutation.
    const nextChainForTick = (isAfternoonRollover && nextMetrics)
      ? { putWriting: nextMetrics.totPutWriting, callWriting: nextMetrics.totCallWriting, expiry: nextExpiry }
      : null;
    const timeline = (targetExpiry === nearExpiry)
      ? buildTimeline(totPutWriting, totCallWriting, spot, futuresMetrics, { floor: floorStrike, roof: roofStrike }, nextChainForTick, nseBundle?.macro || null)
      : (Array.isArray(intradayHistory) ? intradayHistory.map(pt => ({ ...pt })) : []);

    // Compute Smart Money / Institutional Analysis
    const smartMoney = analyzeSmartMoney({
      strikes,
      spot,
      floorStrike,
      roofStrike,
      intradayHistory: timeline,
    });

    // The day's row, the BTST/STBT messages and the carry order follow the poller's chain only: another
    // expiry opened on the website scores differently (as the default view does on an expiry afternoon).
    const isMainChain = targetExpiry === nearExpiry;
    // The call that went to the Algo today, if any: the track record keeps it.
    const sentCall = await readSentCall(getISTIsoDateStr(), getISTMinutes());
    const shortSentAt = sentCall?.bias === "BEARISH" ? sentCall.at : null;

    // Today's PCR against yesterday's (src/pcrDay.js), from the first BTST/STBT message (14:15): the owner's
    // rule for shorts below and the 15:35 Telegram. On an expiry-day afternoon both use the next expiry, like the score.
    const pcrRuleOn = !/^(off|false|0|no)$/i.test(String(process.env.STBT_PCR_VETO || "").trim());
    const rolled = Boolean(isAfternoonRollover && nextMetrics);
    let pcrDay = null;
    if (REDIS_URL && REDIS_TOKEN && isMainChain && sessionInfo.isLiveMarket && !sessionInfo.isSunday && getISTMinutes() >= EOD_WINDOW_START_MINS) {
      pcrDay = isAfternoonRollover && !nextMetrics
        ? { ok: false, reason: "the next expiry's chain is missing" }
        : readPcrDay({
            date: getISTIsoDateStr(),
            spot: Number(v3Data.records?.underlyingValue) > 0 ? spot : null, // never the display fallback
            pcr: rolled ? nextMetrics.pcr : fullExpiryCallOI > 0 && fullExpiryPutOI > 0 ? pcr : null,
            rows: rolled ? swingPrefetchedNextRows : records,
            expiry: rolled ? nextExpiry : expiryDate,
            eodHistory: await getRedisEodHistory(),
          });
    }

    const isTargetRollover = Boolean(isExpiryDay && targetExpiry === nextExpiry);
    const isEvaluatingNextExpiry = Boolean(isTargetRollover || (isAfternoonRollover && nextMetrics));
    const eodDecision = calculateEODDecision({
      spot,
      floorStrike: (isAfternoonRollover && nextMetrics) ? nextMetrics.floorStrike : floorStrike,
      roofStrike: (isAfternoonRollover && nextMetrics) ? nextMetrics.roofStrike : roofStrike,
      totPutWriting: (isAfternoonRollover && nextMetrics) ? nextMetrics.totPutWriting : totPutWriting,
      totCallWriting: (isAfternoonRollover && nextMetrics) ? nextMetrics.totCallWriting : totCallWriting,
      pcr: (isAfternoonRollover && nextMetrics) ? nextMetrics.pcr : pcr,
      deltaPcr: (isAfternoonRollover && nextMetrics) ? nextMetrics.deltaPcr : deltaPcr,
      timeline,
      dayOfWeek: getSessionDayOfWeek(), // calendar-gated: 0 only on a Muhurat day, 6 on a closed weekend
      muhuratTomorrow: Boolean(sessionInfo.isMuhuratTomorrow),
      nowMins: getISTMinutes(),
      fusion,
      // On the expiry-day afternoon the carry is evaluated on the next expiry, so name that contract.
      targetContract: (isAfternoonRollover && nextExpiry) ? nextExpiry : targetExpiry,
      // Expiry-day afternoon: score the closing flow on the next expiry's writing (recorded per tick
      // as nextPutWriting / nextCallWriting), never on the expiring contract's settlement unwind.
      expiryRollover: isAfternoonRollover && nextExpiry
        ? { expiry: nextExpiry, nextChainAvailable: Boolean(nextMetrics) }
        : null,
      isRollover: Boolean(isTargetRollover || isAfternoonRollover),
      futuresQuadrant: fusion?.quadrantInfo || null,
      futuresMetrics,
      macroTurn: smartMoney.macroTurn,
      pcrRule: { on: pcrRuleOn, tried: Boolean(pcrDay), checked: Boolean(pcrDay?.ok), reason: pcrDay ? pcrDay.reason || null : `checked from ${minsToHHMM(EOD_WINDOW_START_MINS)}`, veto: stbtPcrVeto(pcrDay, { sentAt: shortSentAt }) },
    });

    smartMoney.eodDecision = eodDecision;

    // Data quality of today's timeline + the coverage verdict of each history-based panel.
    const dqFull = computeDataQuality({
      timeline,
      nowMins: getISTMinutes(),
      isSunday: sessionInfo.isSunday,
      isLive: sessionInfo.isLiveMarket,
      snapshotAgeSec: 0,
      isoDate: getISTIsoDateStr(),
    });
    const { _gapMins: dqGapMins, ...dataQuality } = dqFull;
    const panel = (ok, text) => ({ ok, text: text || null });
    dataQuality.panels = {
      radar30: smartMoney.macroTurn?.status === "INSUFFICIENT_DATA"
        ? panel(false, smartMoney.macroTurn.dataCoverage?.text)
        : smartMoney.macroTurn?.status === "BUILDING" ? panel(null, "building") : panel(true),
      closingFlow: eodDecision.groups?.B?.pending
        ? panel(null, "closing window not active yet")
        : eodDecision.groups?.B?.unverified ? panel(false, eodDecision.groups.B.coverage?.text || "closing-flow data missing") : panel(true),
      intradayQuadrant: futuresMetrics?.quadrantIntraday?.dataCoverage
        ? panel(false, futuresMetrics.quadrantIntraday.dataCoverage.text)
        : futuresMetrics?.quadrantIntraday?.available === false ? panel(null, futuresMetrics.quadrantIntraday.reason) : panel(true),
      floorRoof: panel(floorRoofCoverage.ok, floorRoofCoverage.text),
      eod: panel(!(eodDecision.unverifiedGroups || []).length, eodDecision.dataQualityCaveat),
    };

    // Turn Tracker (Part 4): swing-extreme futures + options legs, stages NO TURN / EARLY / LIKELY
    // TURN / CONFIRMED. DISPLAY AND TELEGRAM ONLY — computed after fusion, vetoes, EOD scoring and
    // the snapshot fields the webhook reads; nothing reads it back. Never sent to the Algo.
    const turnTracker = computeTurnTracker({ timeline, isoDate: getISTIsoDateStr() });
    dataQuality.panels.turnTracker = turnTracker.status === "INSUFFICIENT_DATA"
      ? panel(false, turnTracker.coverage?.text)
      : turnTracker.status === "OK" ? panel(true) : panel(null, turnTracker.message);
    if (eodDecision.card) eodDecision.card.turnTracker = turnTracker.message; // card detail only, not scored

    // SHADOW trap rules (src/trapShadow.js) — MEASUREMENT ONLY. Computed after fusion, EOD and the
    // Turn Tracker from values already computed; no network call; errors swallowed. Only the
    // scorecard reading and a display-only payload field receive it; no decision reads it.
    let trapShadow = null;
    try {
      const tsCfg = getTrapShadowConfig(process.env);
      if (tsCfg.enabled) {
        trapShadow = evaluateShadowTraps({
          quadrant: fusion?.quadrantInfo?.quadrant || null,
          optionsMetrics,
          spot,
          floorStrike,
          roofStrike,
          timeline,
          nowMins: currentTickMins,
          config: tsCfg,
        });
      }
    } catch (e) {
      trapShadow = null;
    }

    // EOD verdict card: data row and the carry automation status in plain words (display only).
    if (eodDecision.card) {
      const gapTxt = dataQuality.gaps?.length ? ` · gaps ${dataQuality.gaps.map(g => `${g.from}–${g.to}`).join(", ")}` : "";
      eodDecision.card.dataLine = `NSE data ${v3Data.records?.timestamp || "time unknown"} · coverage ${dataQuality.coveragePct ?? "?"}% since ${dataQuality.sessionStart}${gapTxt}`;
      try {
        eodDecision.card.automation = await readCarryAutomation({
          store: REDIS_URL && REDIS_TOKEN ? carryStoreFromCommand(redisRestCommand) : null,
          nowMins: getISTMinutes(),
          date: getISTIsoDateStr(),
        });
      } catch (e) {
        eodDecision.card.automation = { state: "UNKNOWN", text: "status unavailable" };
      }
    }

    // Collector alerts: one Telegram per newly closed ≥5-min gap; on non-poller refreshes also a
    // poller-heartbeat check (the poller may be down while browser loads keep data "fresh").
    if (REDIS_URL && REDIS_TOKEN && sessionInfo.isLiveMarket && !isEodTest) {
      try {
        const { alertNewGaps, checkPollerHeartbeat } = await import("../src/collectorAlerts.js");
        const { sendTelegramText, resolveVercelWaitUntil } = await import("./tv-webhook.js");
        const alertDeps = {
          setNx: (k, v, ttl) => redisRestSetNx(k, v, ttl),
          del: async (k) => Number(await redisRestCommand(["DEL", k])) || 0,
          send: (t) => sendTelegramText(t),
          getHeartbeat: () => redisRestGet("nifty:poller:last_ok"),
        };
        await alertNewGaps({ dataQuality: { ...dataQuality, _gapMins: dqGapMins }, istDateStr: getISTIsoDateStr(), deps: alertDeps });
        if (source !== "poller" && source !== "vm-push") {
          await checkPollerHeartbeat({ nowMs: Date.now(), isLiveMarket: true, trigger: source, deps: alertDeps });
        }
        if (turnTracker.stage === "LIKELY_TURN" || turnTracker.stage === "CONFIRMED") {
          const turnAlert = await dispatchTurnAlert({
            tracker: turnTracker,
            istDateStr: getISTIsoDateStr(),
            deps: { ...alertDeps, get: (k) => redisRestGet(k), set: (k, v, ttl) => redisRestSet(k, v, ttl) },
            // The day view (src/dayPlan.js): the 10:00 plan and headline, and whether this turn agrees.
            // Read only when an alert goes out: one extra GET per alert, for the 09:30 range and 10:00
            // plan. A failed read leaves the lines out; it never says a plan is missing.
            dayView: async () => {
              const doc = await redisRestGet(positioningKey(getISTIsoDateStr(), expiryDate));
              if (!doc) return null;
              return planTelegramLine(computeDayPlan({
                timeline,
                nowMins: getISTMinutes(),
                date: getISTIsoDateStr(),
                official: doc.openRange,
                dayFixed: doc.dayFixed,
                pivots: nseBundle?.pivots || null,
              }), turnTracker);
            },
          });
          // The same text for the people on the private list (src/turnCopies.js), in the background where the
          // platform allows it: the VM trades a turn on the answer to this very push and must not wait for them.
          const copyTo = turnAlert.sent ? turnCopyChatIds(turnTracker.stage) : [];
          if (copyTo.length) {
            const copies = sendTurnCopies({ text: turnAlert.text, ids: copyTo, send: sendTelegramText });
            const waitUntil = await resolveVercelWaitUntil();
            if (waitUntil) waitUntil(copies); else await copies;
          }
        }
      } catch (e) {
        console.error("Collector alert error:", e?.message);
      }
    }

    // Daily scorecard (src/scorecard.js) — MEASUREMENT ONLY. Runs after every decision above has
    // been made, reads only values already computed, makes no NSE call, and swallows its errors.
    // Weekday sessions only (the measurement windows assume the weekday schedule; close by date).
    if (REDIS_URL && REDIS_TOKEN && !isEodTest && targetExpiry === nearExpiry && sessionInfo.isLiveMarket && !sessionInfo.isSunday) {
      try {
        const scStore = scStoreFromCommand(redisRestCommand);
        const scMins = getISTMinutes();
        const scDate = getISTIsoDateStr();
        // Two tries within 4.5 s: at 15:38 the carry report follows in the same poll.
        const scSend = async (text) => {
          const { sendTelegramText } = await import("./tv-webhook.js");
          return sendTelegramText(text, { timeoutMs: 3000, totalMs: 4500, retry: true, markRepeat: true });
        };
        await recordReading({
          store: scStore,
          date: scDate,
          reading: buildScorecardReading({ nowMs: Date.now(), minutes: scMins, futuresMetrics, spot, dataQuality, fusion, turnTracker, macroTurn: smartMoney.macroTurn, eodDecision, trapShadow }),
        });
        await completePendingEod({ store: scStore, today: scDate, timeline, nowMins: scMins, futuresExpiry: futuresMetrics?.expiryDate || null, send: scSend });
        if (scMins >= SC_CLOSE_MEASURE_MINS) {
          const fin = await finaliseDay({
            store: scStore,
            date: scDate,
            futuresExpiry: futuresMetrics?.expiryDate || null,
            spotOpen: nseBundle?.allIndices?.data?.[0]?.open ?? null, // official open, already in the pushed bundle
            deps: {
              getTimeline: async () => timeline,
              computeDataQuality: (tl) => computeDataQuality({ timeline: tl, nowMins: Math.min(scMins, fnoCloseMinsFor(scDate)), isSunday: false, isLive: false, isoDate: scDate }),
              settings: scorecardSettings(),
              send: scSend,
            },
          });
          // Swing levels (src/swingLevels.js): today's 5m bars (for 125m candles) and finished paper trades, once a day.
          // Display and measurement only; capped, and a slow minute is retried by the next refresh.
          if (fin?.doc?.series && (fetchDeadline === null || fetchDeadline - Date.now() > 4000)) {
            let swTimer;
            await Promise.race([
              saveSwingDay({ store: scStore, date: scDate, series: fin.doc.series, dayKey: scKeys.day, officialKey: swingKeys.day, dates: lastDates(scDate, 45).filter((d) => getSessionKindForDate(d) === "WEEKDAY") }),
              new Promise((resolve) => { swTimer = setTimeout(resolve, 2500); }),
            ]);
            clearTimeout(swTimer);
          }
        }
      } catch (e) {
        console.error("Scorecard error:", e?.message);
      }
    }

    const eodHistory = await resolveAndSyncEodHistory({
      spot,
      floorStrike,
      roofStrike,
      eodDecision: isMainChain ? eodDecision : null, // null: today's stored row stays as it is
      timeline, // today's ticks: the opening tick resolves the previous session's carry
      // Finalisation guard: `spot` above may be the display fallback; the row is finalised only
      // from NSE's real underlying value with a data time after the 15:15–15:30 freeze.
      spotIsReal: Number(v3Data.records?.underlyingValue) > 0,
      nseDataMins: nseTimestampIstMinutes(v3Data.records?.timestamp, getISTIsoDateStr()),
      sentCall,
    });

    // A closed weekend day (Saturday or an ordinary Sunday; src/marketCalendar.js) has no session:
    // a forced / specific-expiry refresh then sends no lifecycle, EOD radar or carry message.
    const weekendClosed = Boolean(sessionInfo?.isWeekendClosed);

    // Automatic lifecycle check on active TradingView trade against live spot
    if (!weekendClosed) try {
      const { evaluateActiveTradeLifecycle } = await import("./tv-webhook.js");
      await evaluateActiveTradeLifecycle(spot);
    } catch (e) {}

    // Automatic BTST / STBT Carry Radar + flip alerts (14:15 to 15:38 IST; see dispatchEodRadarAlert)
    const istMinutes = getISTMinutes();
    const istDateStr = getISTIsoDateStr();
    if ((!weekendClosed && isMainChain) || isEodTest) try { // the authorised ?test=eod_alert stays a manual test
      await dispatchEodRadarAlert({
        istMinutes,
        istDateStr,
        isEodTest,
        eodDecision,
        spot,
        floorStrike,
        roofStrike,
      });
    } catch (err) {
      console.error("Error dispatching 15-minute EOD radar alert:", err);
    }

    // Overnight carry bridge (BTST/STBT → Algo, src/carryBridge.js). Inert unless
    // CARRY_BRIDGE_ENABLED=true and the flow-bridge URL + secret are set.
    if (!isEodTest && !weekendClosed && isMainChain) {
      try {
        const { runCarryDispatch, storeFromCommand, newCarryId } = await import("../src/carryBridge.js");
        const rawSpot = Number(v3Data.records?.underlyingValue);
        const sentNow = await runCarryDispatch({
          call: eodVerdictFields(eodDecision, { floor: floorStrike, roof: roofStrike }),
          istMinutes,
          istDateStr,
          dayOfWeek: getSessionDayOfWeek(), // calendar-gated: a closed weekend day is never a weekday
          eodDecision,
          // The real NSE print only (never the hard-coded fallback used for display).
          spot: Number.isFinite(rawSpot) && rawSpot > 0 ? rawSpot : null,
          dataTimestamp: v3Data.records?.timestamp ?? null,
          deadlineMs,
          store: REDIS_URL && REDIS_TOKEN ? storeFromCommand(redisRestCommand) : null,
          deps: {
            env: () => process.env,
            now: () => Date.now(),
            fetchImpl: (...a) => globalThis.fetch(...a),
            sendText: async (text, opts) => {
              const { sendTelegramText } = await import("./tv-webhook.js");
              return sendTelegramText(text, opts);
            },
            newId: newCarryId,
          },
        });
        // The card keeps showing the call that was sent (src/eodHold.js), like the track record.
        if (sentNow?.status === "DISPATCHED") {
          await holdSentDecision({ store: scStoreFromCommand(redisRestCommand), date: istDateStr, nowMins: istMinutes, decision: eodDecision });
        }
      } catch (err) {
        console.error("Carry dispatch error:", err?.message);
      }
    }

    // Hold the official 15:38 verdict on screen (src/eodHold.js): from 15:38 the card shows the
    // decision of the first refresh at or after 15:38 (what the carry automation and the track record
    // act on); a later reading that differs is shown beside it as "after the window, not acted on".
    // Display only — every decision above already used this refresh's own eodDecision.
    let shownEodDecision = eodDecision;
    if (REDIS_URL && REDIS_TOKEN && !isEodTest && targetExpiry === nearExpiry && sessionInfo.isLiveMarket && !sessionInfo.isSunday) {
      shownEodDecision = await holdEodAfterWindow({
        store: scStoreFromCommand(redisRestCommand),
        date: getISTIsoDateStr(),
        nowMins: getISTMinutes(),
        decision: eodDecision,
      });
      smartMoney.eodDecision = shownEodDecision;
    }

    // Positioning + day range for the Fusion section (display only, after every decision above).
    const posView = nseBundle && targetExpiry === nearExpiry && sessionInfo.isLiveMarket && !sessionInfo.isSunday
      ? await buildPositioning({
          nseBundle,
          rows: records,
          spot,
          expiry: expiryDate,
          date: getISTIsoDateStr(),
          minutes: getISTMinutes(),
          nowMs: Date.now(),
          command: REDIS_URL && REDIS_TOKEN ? redisRestCommand : null,
          budgetMs: fetchDeadline === null ? 2000 : Math.min(2000, fetchDeadline - Date.now()),
        })
      : {};

    // Daily information alerts (src/dailyAlerts.js) — TELEGRAM ONLY, after every decision above: the
    // Trend/Range final reading (14:45-15:00) and the owner's "price up, PCR down" check (15:35-15:45).
    // Each sends once a day (SET NX claim). No I/O outside those minutes; skipped (and retried next
    // minute) when the request deadline is near; errors swallowed.
    const daMins = getISTMinutes();
    if (REDIS_URL && REDIS_TOKEN && !isEodTest && targetExpiry === nearExpiry && sessionInfo.isLiveMarket && sessionInfo.isWeekday
      && dailyAlertMinute(daMins) && (fetchDeadline === null || fetchDeadline - Date.now() > 4000)) {
      try {
        const { sendTelegramText } = await import("./tv-webhook.js");
        const daRes = await dispatchDailyAlerts({
          date: getISTIsoDateStr(),
          minutes: daMins,
          timeStr: clockStr(daMins),
          dayType: posView.dayType,
          spot: Number(v3Data.records?.underlyingValue) > 0 ? spot : null, // never the display fallback
          pcr: fullExpiryCallOI > 0 && fullExpiryPutOI > 0 ? pcr : null,
          expiry: expiryDate,
          eodHistory,
          pcrDay,
          shortStopped: Boolean(eodDecision.pcrVeto),
          shortSentAt,
          enabled: dailyAlertSwitches(process.env),
          deps: {
            setNx: (k, v, ttl) => redisRestSetNx(k, v, ttl),
            del: async (k) => Number(await redisRestCommand(["DEL", k])) || 0,
            send: (t) => sendTelegramText(t),
          },
        });
        if (daRes.dayType?.status === "SENT" || daRes.pcr?.status === "SENT" || daRes.pcrUp?.status === "SENT" || daRes.error) {
          console.log("Daily alerts:", JSON.stringify({ dayType: daRes.dayType?.status, pcr: daRes.pcr?.status, pcrUp: daRes.pcrUp?.status, error: daRes.error || null }));
        }
      } catch (e) {
        console.error("Daily alert error:", e?.message);
      }
    }

    // Hold shadow (src/holdShadow.js) — MEASUREMENT ONLY: this minute's PCR and long %, for the
    // after-close replay. Capped at 500 ms so a slow store never delays the snapshot.
    if (REDIS_URL && REDIS_TOKEN && !isEodTest && targetExpiry === nearExpiry && sessionInfo.isLiveMarket && !sessionInfo.isSunday
      && (fetchDeadline === null || fetchDeadline - Date.now() > 500)) {
      let timer;
      await Promise.race([
        recordFlowPoint({
          store: scStoreFromCommand(redisRestCommand),
          date: getISTIsoDateStr(),
          minutes: getISTMinutes(),
          pcr: fullExpiryCallOI > 0 && fullExpiryPutOI > 0 ? pcr : null,
          longPct: longPctOf(posView.positioning),
        }),
        new Promise((resolve) => { timer = setTimeout(resolve, 500); }),
      ]);
      clearTimeout(timer);
    }

    payload = {
      success: true,
      isLive: true,
      isSettledSession: false,
      symbol: "NIFTY",
      spotPrice: spot,
      spotIsReal: Number(v3Data.records?.underlyingValue) > 0, // false → spotPrice is the display fallback
      expiryDate,
      timestamp: timestampStr,
      floor: floorStrike,
      roof: roofStrike,
      floorShift,
      roofShift,
      totalPutWriting: totPutWriting,
      totalCallWriting: totCallWriting,
      totalPutWritingFormatted: formatLots(totPutWriting),
      totalCallWritingFormatted: formatLots(totCallWriting),
      balanceStatus,
      recommendation,
      pcr,
      nearPcr,
      deltaPcr,
      totalPutOI: fullExpiryPutOI,
      totalCallOI: fullExpiryCallOI,
      pcrWarning: eodDecision.pcrWarning,
      strikes,
      // IV shadow (measurement only): ATM implied volatility of this chain, recorded on signals.
      ivAtm: summariseAtmIv(filteredRows, spot, { expiry: expiryDate }),
      smartMoney,
      futures: futuresMetrics,
      fusion,
      eodDecision: shownEodDecision, // the held 15:38 verdict after the window (src/eodHold.js)
      eodHistory,
      intradayTimeline: timeline,
      // Crude oil + USDINR (display only). Present only when this refresh's VM push carried them.
      ...(nseBundle?.macro ? { macro: nseBundle.macro } : {}),
      ...(nseBundle?.pivots ? { pivots: nseBundle.pivots } : {}), // weekly and monthly pivot (src/pivots.js), display only
      ...posView, // { positioning, dayType, dayFixed } — display only
      dataQuality,
      turnTracker,
      trapShadow: compactTrapShadow(trapShadow), // display only — nothing server-side reads it
      hasRedis: Boolean(REDIS_URL),
      rollover: {
        isExpiryDay,
        nearExpiry,
        nextExpiry,
        monthlyExpiry,
        activeContract: targetExpiry,
        isAfternoonRollover,
        isEvaluatingNextExpiry,
        nextExpiryMetrics: nextMetrics || null,
      },
      swingRadar: {
        monthlyExpiry,
        dte: calculateDte(monthlyExpiry),
        underlyingSpot: spot,
        // T+2 swing context keeps the day-level quadrant (vs previous close / session open).
        futuresBuildup: futuresMetrics?.quadrantDay?.quadrant || futuresMetrics?.quadrant || "NEUTRAL",
        futuresBasis: futuresMetrics?.rawBasis || 0,
        adjustedBasisSpread: futuresMetrics?.adjustedBasisSpread || 0,
        protocol: "Monthly Expiry (<=15th: current month, >15th: next month) · T+2 Holding Window",
        executionVehicle: ((futuresMetrics?.quadrantDay?.quadrant || futuresMetrics?.quadrant) === "LONG_BUILDUP" || eodDecision.bias === "BULLISH")
          ? "BULL_CALL_SPREAD (+ATM CE / -OTM CE) [Zero Theta Burn & Gap-Protection]"
          : ((futuresMetrics?.quadrantDay?.quadrant || futuresMetrics?.quadrant) === "SHORT_BUILDUP" || eodDecision.bias === "BEARISH")
          ? "BEAR_PUT_SPREAD (+ATM PE / -OTM PE) [Zero Theta Burn & Gap-Protection]"
          : "NEUTRAL_WAIT_FOR_125M_BREAK",
        timeHorizon: "T+2 Days (6 to 7 bars of 125m)",
        riskWarning: "Strictly avoid naked OTM option buying overnight due to binary gap risk. Spreads or Deep ITM (Delta >= 0.70) are mandatory.",
      },
      sessionWindow: {
        // Calendar-gated (src/marketCalendar.js): isSundayDiwali only on a Muhurat date,
        // isSaturday on any closed weekend day (Saturday or an ordinary Sunday).
        isSundayDiwali: sessionInfo.isSunday,
        isSaturday: sessionInfo.isSaturday,
        isWeekday: sessionInfo.isWeekday,
        tradingWindow: sessionInfo.tradingWindow,
        isLiveMarket: sessionInfo.isLiveMarket,
        isSettledSession: false,
        nextOpenDescription: sessionInfo.nextOpenDescription,
      },
    };

    cacheByExpiry.set(targetExpiry.toLowerCase(), { data: payload, timestamp: now });
    if (queryExpiry) {
      cacheByExpiry.set(queryExpiry, { data: payload, timestamp: now });
    }
    if (targetExpiry === nearExpiry) {
      cacheByExpiry.set("near", { data: payload, timestamp: now });
      cacheByExpiry.set("default", { data: payload, timestamp: now });
      cache = { data: payload, timestamp: now };
    }
    // Shadow swing capture context: references to values computed above, used only by the
    // wrapper (refreshLiveSnapshot) after this function returns. Nothing here reads it back.
    if (swingCtx) {
      Object.assign(swingCtx, {
        ready: true,
        date: getISTIsoDateStr(),
        sessionInfo,
        sessionHeaders,
        nseOrigin,
        nseBundle,
        targetExpiry,
        nearExpiry,
        nextExpiry,
        monthlyExpiry,
        expiryDates: Array.isArray(expiryDates) ? [...expiryDates] : [],
        isExpiryDay,
        spot,
        nearRows: records,
        prefetchedNextRows: nextExpiry ? swingPrefetchedNextRows : null,
        timeline,
        futuresMetrics,
        dataQuality,
        nearIntraday: { floor: floorStrike, roof: roofStrike, pcr, deltaPcr, totalPutWriting: totPutWriting, totalCallWriting: totCallWriting },
      });
    }
  } catch (err) {
    return { ok: false, stage: "nse", error: err?.message || String(err), errorObject: err };
  }

  const ticks = Array.isArray(intradayHistory) ? intradayHistory.length : 0;
  const base = { payload, ticks, targetExpiry, nearExpiry };
  if (targetExpiry !== nearExpiry) {
    // Unchanged rule: only the near-expiry payload is written to the shared snapshot.
    return { ok: true, ...base, persisted: false, persistSkippedReason: "NON_NEAR_EXPIRY_TARGET" };
  }
  if (!REDIS_URL || !REDIS_TOKEN) {
    if (awaitPersist) return { ok: false, stage: "redis", error: "Redis not configured; snapshot not persisted", ...base };
    return { ok: true, ...base, persisted: false };
  }
  if (!awaitPersist) {
    // snapshotAt marks this as a live NSE fetch; the webhook rejects snapshots older than FLOW_MAX_AGE_SEC.
    saveRedisSessionPayload(payload, { snapshotAt: now, source }).catch(() => {});
    return { ok: true, ...base, persisted: null, snapshotAt: now };
  }
  const write = await saveRedisSessionPayloadDetailed(payload, { snapshotAt: now, source });
  if (!write.ok) return { ok: false, stage: "redis", error: write.error, ...base };
  return { ok: true, ...base, persisted: true, snapshotAt: now };
}

export function getFallbackExpirySchedule() {
  const nearExpiry = getActiveExpiryDate();
  if (Array.isArray(lastKnownExpiryDates) && lastKnownExpiryDates.length >= 2) {
    const near = lastKnownExpiryDates[0] || nearExpiry;
    const next = lastKnownExpiryDates[1] || "17-Nov-2026";
    const monthly = getActiveMonthlyExpiry(lastKnownExpiryDates) || "26-Nov-2026";
    return { nearExpiry: near, nextExpiry: next, monthlyExpiry: monthly };
  }
  const istDate = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const nearDateObj = new Date(nearExpiry);
  let nextDateObj = !isNaN(nearDateObj.getTime())
    ? new Date(nearDateObj.getTime() + 7 * 86400000)
    : new Date(istDate.getTime() + 7 * 86400000);
  const d = String(nextDateObj.getDate()).padStart(2, "0");
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const m = monthNames[nextDateObj.getMonth()];
  const y = nextDateObj.getFullYear();
  const nextExpiry = `${d}-${m}-${y}`;
  const monthlyExpiry = getActiveMonthlyExpiry([nearExpiry, nextExpiry, "26-Nov-2026"]) || "26-Nov-2026";
  return { nearExpiry, nextExpiry, monthlyExpiry };
}

function getFallbackData(requestedExpiry = null) {
  const spot = 25030.35;
  const { nearExpiry, nextExpiry, monthlyExpiry } = getFallbackExpirySchedule();

  let targetExpiry = nearExpiry;
  const reqLower = requestedExpiry ? String(requestedExpiry).trim().toLowerCase() : null;
  if (reqLower === "next") {
    targetExpiry = nextExpiry;
  } else if (reqLower === "monthly") {
    targetExpiry = monthlyExpiry;
  } else if (reqLower === "near" || reqLower === "today") {
    targetExpiry = nearExpiry;
  } else if (requestedExpiry && typeof requestedExpiry === "string" && reqLower !== "auto") {
    targetExpiry = requestedExpiry;
  }

  const expiryDate = targetExpiry;
  const sessionInfo = getMarketSessionInfo();

  const strikesData = [
    { strike: 25400, pDoi: -1500, cDoi: 12000, pOi: 12000, cOi: 92000 },
    { strike: 25350, pDoi: -800, cDoi: 8500, pOi: 16000, cOi: 64000 },
    { strike: 25300, pDoi: 1200, cDoi: 15400, pOi: 38000, cOi: 118000 },
    { strike: 25250, pDoi: 3400, cDoi: 18200, pOi: 48000, cOi: 75000 },
    { strike: 25200, pDoi: 14500, cDoi: 42000, pOi: 135000, cOi: 185000 }, // Roof
    { strike: 25150, pDoi: 18200, cDoi: 19500, pOi: 92000, cOi: 62000 },
    { strike: 25100, pDoi: 38500, cDoi: 21500, pOi: 182000, cOi: 95000 },
    { strike: 25050, pDoi: 42000, cDoi: 14200, pOi: 118000, cOi: 42000 },
    { strike: 25000, pDoi: 86500, cDoi: 18500, pOi: 345000, cOi: 112000 }, // Floor
    { strike: 24950, pDoi: 34500, cDoi: -2500, pOi: 98000, cOi: 28000 },
    { strike: 24900, pDoi: 45000, cDoi: -6200, pOi: 205000, cOi: 54000 },
    { strike: 24850, pDoi: 22000, cDoi: -1800, pOi: 68000, cOi: 18000 },
    { strike: 24800, pDoi: 28500, cDoi: -4200, pOi: 165000, cOi: 36000 },
    { strike: 24750, pDoi: 12500, cDoi: -900, pOi: 48000, cOi: 12000 },
    { strike: 24700, pDoi: 16000, cDoi: -1200, pOi: 90000, cOi: 7000 },
  ];

  const strikes = strikesData.map(r => ({
    strike: r.strike,
    putDeltaOI: r.pDoi,
    callDeltaOI: r.cDoi,
    putOI: r.pOi,
    callOI: r.cOi,
    putDeltaFormatted: formatLots(r.pDoi),
    callDeltaFormatted: formatLots(r.cDoi),
    putType: r.pDoi > 0 ? "BUILT" : r.pDoi < 0 ? "REMOVED" : "UNCLEAR",
    callType: r.cDoi > 0 ? "BUILT" : r.cDoi < 0 ? "REMOVED" : "UNCLEAR",
  }));

  const fallbackFutMetrics = {
    contract: "NIFTY 26-Nov-2026",
    expiryDate: "26-Nov-2026",
    dte: 19,
    lastPrice: 25112.85,
    spotPrice: spot,
    priceChange: 105.0,
    priceChangePct: 0.42,
    nearOI: 185977,
    nearChgOI: 3850,
    nextOI: 22786,
    nextChgOI: 1200,
    combinedOI: 208763,
    combinedChgOI: 5050,
    combinedOiChangePct: 2.48,
    rawBasis: 82.50,
    fairBasis: 64.30,
    adjustedBasisSpread: 18.20,
    intradayBasisDelta: 5.40,
    volume: 8133905,
    isStale: false,
  };

  const timeline = getCanonicalSettledTimeline(279500, 157500, spot, fallbackFutMetrics);
  const smartMoney = analyzeSmartMoney({
    strikes,
    spot,
    floorStrike: 25000,
    roofStrike: 25200,
    intradayHistory: timeline,
  });

  

  const fallbackFusion = evaluateSmartMoneyFusion(fallbackFutMetrics, {
    deltaPcr: 1.58,
    pcr: 1.66,
    totalPutWriting: 279500,
    totalCallWriting: 157500,
    roofCallWritingBlitz: false,
    floorPutWritingBlitz: true,
  });

  const eodDecision = calculateEODDecision({
    spot,
    floorStrike: 25000,
    roofStrike: 25200,
    totPutWriting: 279500,
    totCallWriting: 157500,
    pcr: 1.66,
    deltaPcr: 1.58,
    timeline,
    dayOfWeek: 5, // Friday settled session
    nowMins: 940, // 15:40 IST closing settlement
    sessionIsoDate: "2026-11-06",
    fusion: fallbackFusion,
  });

  if (sessionInfo.isSaturday) {
    eodDecision.statusLabel = `WEEKEND CLOSED · PREVIOUS SESSION SETTLED (${sessionInfo.nextOpenDescription})`;
  }

  smartMoney.eodDecision = eodDecision;

  return {
    success: true,
    isLive: false,
    isSettledSession: true,
    fallbackNotice: `Market Closed · Displaying last settled trading session (Preserved until ${sessionInfo.nextOpenDescription})`,
    symbol: "NIFTY",
    spotPrice: spot,
    expiryDate,
    timestamp: "06-Nov-2026 15:40 IST (Last Settled Session)",
    floor: 25000,
    roof: 25200,
    floorShift: "Floor held firmly at 25000",
    roofShift: "Roof holding steady at 25200",
    totalPutWriting: 279500,
    totalCallWriting: 157500,
    totalPutWritingFormatted: "+2.8L",
    totalCallWritingFormatted: "+1.6L",
    balanceStatus: "Support Heavier",
    recommendation: "Put writing dominates at 25,000 floor. Smart money defended 25,000. Favorable for stock CALLS on dips; strict SL: 24,950.",
    pcr: 1.66,
    nearPcr: 1.64,
    deltaPcr: 1.58,
    totalPutOI: 1660000,
    totalCallOI: 1000000,
    pcrWarning: eodDecision.pcrWarning,
    strikes,
    smartMoney,
    futures: fallbackFutMetrics,
    fusion: fallbackFusion,
    eodDecision,
    eodHistory: CANONICAL_EOD_SEED_HISTORY,
    intradayTimeline: timeline,
    hasRedis: Boolean(REDIS_URL),
    rollover: {
      isExpiryDay: isTodayExpiryDate(nearExpiry),
      nearExpiry,
      nextExpiry,
      monthlyExpiry,
      activeContract: targetExpiry,
      isAfternoonRollover: false,
      isEvaluatingNextExpiry: Boolean(targetExpiry === nextExpiry),
      nextExpiryMetrics: null,
    },
    sessionWindow: {
      // Calendar-gated: isSundayDiwali only on a Muhurat date, isSaturday on any closed weekend day.
      isSundayDiwali: sessionInfo.isSunday,
      isSaturday: sessionInfo.isSaturday,
      isWeekday: sessionInfo.isWeekday,
      tradingWindow: sessionInfo.tradingWindow,
      isLiveMarket: false,
      isSettledSession: true,
      nextOpenDescription: sessionInfo.nextOpenDescription,
    },
  };
}