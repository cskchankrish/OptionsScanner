/**
 * Authenticated option-chain poller: GET/POST /api/poll
 *
 * Auth (either):
 *   - the webhook secret via authorizeRequest (`x-webhook-secret` header preferred; `key` query works
 *     but puts the secret in URLs/logs, so schedulers should use the header), or
 *   - an Upstash QStash `Upstash-Signature` JWT verified with QSTASH_CURRENT_SIGNING_KEY /
 *     QSTASH_NEXT_SIGNING_KEY (no secret in the URL).
 *
 * Behaviour:
 *   - Outside the live session (getMarketSessionInfo().isLiveMarket: Mon–Fri 09:15–15:40 IST, and
 *     14:00–16:00 IST only on a weekend date in the Muhurat list — src/marketCalendar.js, default
 *     2026-11-08, extendable with MUHURAT_DATES; every other Saturday/Sunday is closed)
 *     → 200 { ok: true, status: "MARKET_CLOSED" }, no NSE call.
 *   - Otherwise always runs the shared refresh core (no 5s memory cache), awaits the Redis
 *     `nifty:flow:latest` write, then:
 *       200 { ok: true, status: "LIVE_POLL_SUCCESS", snapshotAt, ageSec, ticks, ... } and writes the
 *           heartbeat `nifty:poller:last_ok`;
 *       502 { ok: false, status: "NSE_FETCH_FAILED" } when NSE fetch/compute fails;
 *       503 { ok: false, status: "REDIS_WRITE_FAILED" } when the snapshot write fails.
 *   - Every live-session call (success or failure) runs the scanner-blind watchdog.
 *   - Several pollers (VM `x-poll-source: vm`, QStash, GitHub cron): if a live snapshot younger than
 *     POLL_MIN_INTERVAL_SEC (default 20) already exists, return 200 { status: "FRESH_ENOUGH" }
 *     without calling NSE, so three pollers do not triple the NSE load — but only when that snapshot
 *     already holds a tick for the current IST minute; otherwise the refresh runs as usual (the
 *     success response and record then carry `forcedForMinute: true`), so no minute loses its tick.
 *   - Collector bookkeeping (read by GET /api/collector-status): per-source last success / failure
 *     (`nifty:poller:src_ok:<source>`, `nifty:poller:src_fail:<source>`) and capped lists of the last
 *     100 failures and 100 successes (`nifty:poller:failures`, `nifty:poller:successes`).
 */
import { authorizeRequest } from "../src/webhookAuth.js";
import { convertUpstoxBundle, isFreshPushedSnapshot, PUSH_SOURCE } from "../src/upstoxBundle.js";
import { verifyQstashSignature, getQstashSigningKeys } from "../src/qstashVerify.js";
import { checkFlowWatchdog } from "../src/flowWatchdog.js";
import {
  refreshLiveSnapshot,
  ingestUpstoxBackfill,
  getMarketSessionInfo,
  redisRestGet,
  redisRestSet,
  redisRestSetNx,
  redisRestCommand,
  withStoredTimeline,
} from "./nifty-oi.js";
import { sendTelegramText, stepWaitingEntry } from "./tv-webhook.js";
import { notePollerSuccess } from "../src/collectorAlerts.js";
import { takePreOpenPlanSnapshot, recordPlanEventsOnce } from "../src/planDocShadow.js";
import { istParts } from "../src/marketCalendar.js";
import { fnoCloseMinsFor } from "../src/sessionClock.js";
import { scStoreFromCommand, buildPlanEvents, recordEvent as scRecordEvent } from "../src/scorecard.js";
import { fetchArgonSessionsLive, getCachedArgonSessions } from "./argon.js";
import { ingestOfficialEod, OFFICIAL_SEND_OPTS } from "../src/officialOi.js";
import { loadSwingHistory } from "../src/swingSummary.js";
import { ingestBrent } from "../src/brentQuote.js";
import { ingestStockLive, ingestStockPicks } from "../src/stockPicks.js";
import { STREAM_HEADER, wantsStreamPayload, buildStreamPayload } from "../src/streamPayload.js";
import { buildCarryRead } from "../src/carryBridge.js";
import { buildTurnRead } from "../src/turnRead.js";
import { SIGNAL_KEY, SIGNAL_TTL_SEC, buildSignalRead, signalKeyOk, signalKeys } from "../src/signalFeed.js";
import { buildDayViewRead } from "../src/dayViewRead.js";
import { positioningKey } from "../src/optionPositioning.js";

// `carryRead` (2026-12-23): the latest BTST/STBT reading for the VM's carry-or-close choice
// (nifty-algo live/carry_choice.py, which keeps the last one from its every-minute poll). Only
// when a reading exists; a failure here never changes the poll answer.
function withCarryRead(eodDecision, snapshotAt) {
  try {
    const r = buildCarryRead(eodDecision, { snapshotAt });
    return r ? { carryRead: r } : {};
  } catch (e) {
    return {};
  }
}

// `turn` (2026-12-29): the Turn Tracker's reading of this very push, for the VM's LIKELY spread (nifty-algo
// live/likely_spread.py). Only in the answer to a VM push; a failure here never changes the poll answer.
function withTurnRead(payload, snapshotAt) {
  try {
    const r = buildTurnRead(payload?.turnTracker, { snapshotAt, futuresExpiry: payload?.futures?.expiryDate });
    return r ? { turn: r } : {};
  } catch (e) {
    return {};
  }
}

/** Official end-of-day records are kept ~400 days (small: one key per session). */
const OFFICIAL_TTL_SEC = 400 * 86400;

// Plan-document shadow (measurement only; docs/plan-doc-shadow.md). Hard caps so it can never push
// a poll past Vercel's 15 s maxDuration: the pre-open step runs only on MARKET_CLOSED polls; the
// first-live-poll step runs after all normal poll work and only within the remaining budget.
const PLAN_PREOPEN_MAX_MS = 11000;
const PLAN_EVENTS_MAX_MS = 3000;
const PLAN_EVENTS_DEADLINE_FROM_START_MS = 14000;
const PLAN_REPORTED = ["TAKEN", "RETRY", "NO_ENTRY", "RECORDED", "TIMEOUT"];

// Per-instance memo: the IST date for which this warm instance already knows each plan step is
// settled, so later polls that day skip it without a Redis call. Only settled answers are memoised
// (pre-open: TAKEN / lock already claimed; events: RECORDED / NO_ENTRY / already done). RETRY,
// TIMEOUT and ERROR never are, so a later poll still retries.
const PLAN_SNAP_SETTLED = ["TAKEN", "ALREADY_CLAIMED"];
const PLAN_EVENTS_SETTLED = ["RECORDED", "NO_ENTRY", "ALREADY_DONE"];
const planMemo = { snapDate: null, eventsDate: null };

/** Test-only: clears the module-level plan memo. */
export function resetPlanMemoForTesting() {
  planMemo.snapDate = null;
  planMemo.eventsDate = null;
}

/** Runs one plan step with a hard time cap; never throws. */
async function runPlanStep(fn, ms) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ status: "TIMEOUT" }), ms); }),
    ]);
  } catch (e) {
    return { status: "ERROR", reason: e?.message || String(e) };
  } finally {
    clearTimeout(timer);
  }
}

// A synergy that waits for its dip and turn (src/waitForTurn.js): the time by which its step must be done.
const WAIT_STEP_DEADLINE_FROM_START_MS = 13000;

const SIGNAL_SAVE_MAX_MS = 1500;

export const HEARTBEAT_KEY = "nifty:poller:last_ok";
const HEARTBEAT_TTL_SEC = 7 * 86400;
// Vercel maxDuration is 15s; keep ~3s for heartbeat + watchdog + response.
const POLL_REFRESH_BUDGET_MS = 12000;

// "vm-push": the VM's Upstox collector, which POSTs the chain itself (NSE refuses Vercel since 4-Dec-2026).
export const POLL_SOURCES = ["vm-push", "vm", "qstash", "github-actions", "secret"];
export const POLL_FAILURES_KEY = "nifty:poller:failures";
export const POLL_SUCCESSES_KEY = "nifty:poller:successes";
export const POLL_EVENTS_CAP = 100;
export const sourceOkKey = (src) => `nifty:poller:src_ok:${src}`;
export const sourceFailKey = (src) => `nifty:poller:src_fail:${src}`;
const SOURCE_TTL_SEC = 14 * 86400;

/** Minimum age (s) of the existing live snapshot before a poll calls NSE again. */
export function getPollMinIntervalSec(env = process.env) {
  const v = Number(env.POLL_MIN_INTERVAL_SEC);
  return Number.isFinite(v) && v >= 0 ? v : 20;
}

/**
 * The IST minute a refresh run now would stamp its tick with: capped at the session close
 * (16:00 = 960 on the Muhurat session, else the F&O close by date: 15:40 = 940 until 4-Dec-2026,
 * 15:45 = 945 from 7-Dec-2026), as the tick stamping in nifty-oi.js does.
 */
export function currentTickMinute(nowMs, sessionInfo) {
  const p = istParts(nowMs);
  const closeMins = sessionInfo?.isSunday || sessionInfo?.isMuhuratSession ? 960 : fnoCloseMinsFor(p.date);
  return Math.min(p.minutes, closeMins);
}

/** True when the stored snapshot's latest timeline tick (max `minutes`) is at or past `minute`. */
export function hasTickForMinute(snapshot, minute) {
  const timeline = snapshot?.intradayTimeline;
  // A snapshot stored without its timeline (src/timelineStore.js) names its latest minute instead.
  if (!Array.isArray(timeline) && Number.isFinite(Number(snapshot?.timelineRef?.lastMinute))) {
    return Number(snapshot.timelineRef.lastMinute) >= minute;
  }
  if (!Array.isArray(timeline) || timeline.length === 0) return false;
  let latest = -Infinity;
  for (const t of timeline) {
    const m = Number(t?.minutes);
    if (Number.isFinite(m) && m > latest) latest = m;
  }
  return latest >= minute;
}

/** Known sources keep their name; anything else is bucketed as "secret" (authenticated caller). */
export function normalizePollSource(src) {
  return POLL_SOURCES.includes(src) ? src : "secret";
}

function readHeader(headers, name) {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) {
      const v = headers[k];
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

/**
 * Best-effort raw body for the QStash body-hash check. Vercel's Node helpers may already have
 * parsed the body; schedules should send an EMPTY body, which hashes identically either way.
 */
export function getRawBody(req) {
  const b = req?.body;
  if (b === undefined || b === null) return "";
  if (typeof b === "string" || Buffer.isBuffer(b)) return b;
  if (typeof b === "object" && Object.keys(b).length === 0) return "";
  return JSON.stringify(b);
}

function defaultDeps() {
  return {
    now: () => Date.now(),
    getMarketSessionInfo,
    refresh: (opts) => refreshLiveSnapshot(opts),
    getFlowSnapshot: () => redisRestGet("nifty:flow:latest"),
    // The day view for the VM's Zen guard (src/dayViewRead.js): stored readings only, nothing written.
    readDayView: async (nowMs) => {
      const snapshot = await withStoredTimeline(await redisRestGet("nifty:flow:latest"));
      const doc = snapshot?.expiryDate ? await redisRestGet(positioningKey(istParts(nowMs).date, snapshot.expiryDate)) : null;
      return buildDayViewRead({ snapshot, doc, nowMs });
    },
    // The signal feed for a friend's own server (src/signalFeed.js).
    saveSignal: (value) => redisRestSet(SIGNAL_KEY, value, SIGNAL_TTL_SEC),
    readSignal: () => redisRestGet(SIGNAL_KEY),
    setHeartbeat: (value) => redisRestSet(HEARTBEAT_KEY, value, HEARTBEAT_TTL_SEC),
    setNx: (k, v, ttl) => redisRestSetNx(k, v, ttl),
    del: async (k) => Number(await redisRestCommand(["DEL", k])) || 0,
    sendText: sendTelegramText,
    qstashKeys: () => getQstashSigningKeys(),
    // Collector bookkeeping (never allowed to fail a poll).
    pushEvent: async (key, value) => {
      await redisRestCommand(["LPUSH", key, JSON.stringify(value)]);
      await redisRestCommand(["LTRIM", key, "0", String(POLL_EVENTS_CAP - 1)]);
    },
    setSourceStatus: (key, value) => redisRestSet(key, value, SOURCE_TTL_SEC),
    // Plan-document shadow (never allowed to fail or change a poll).
    env: process.env,
    planStore: scStoreFromCommand(redisRestCommand),
    fetchPlanSessionsLive: () => fetchArgonSessionsLive({ timeoutMs: 8000 }),
    getCachedPlanSessions: () => getCachedArgonSessions(),
    planMemo,
    buildPlanEvents,
    recordScorecardEvent: scRecordEvent,
    convertBundle: convertUpstoxBundle,
    stepWaiting: stepWaitingEntry,
    ingestBackfill: (raw, opts) => ingestUpstoxBackfill(raw, opts),
    // Brent for the header tile, pushed by the VM (nifty-algo live/brent_feed.py). Display only.
    ingestBrent: (raw, { nowMs }) => ingestBrent(raw, { nowMs, get: redisRestGet, set: redisRestSet }),
    // The first stock names of the 14:45 list for the Top tab (nifty-algo live/stock_shortlist.py). Display only.
    ingestStockPicks: (raw, { nowMs }) => ingestStockPicks(raw, { nowMs, get: redisRestGet, set: redisRestSet }),
    ingestStockLive: (raw, { nowMs }) => ingestStockLive(raw, { nowMs, set: redisRestSet }),
    // Official end-of-day futures data (NSE bhavcopy) pushed by the VM after ~18:00 IST.
    ingestOfficial: (raw, { nowMs }) => {
      const store = scStoreFromCommand(redisRestCommand);
      return ingestOfficialEod(raw, {
        nowMs,
        todayIso: istParts(nowMs).date,
        set: async (k, v) => {
          if (!(await redisRestSet(k, v, OFFICIAL_TTL_SEC))) throw new Error("Redis SET failed");
        },
        mget: (ks) => store.mget(ks),
        setNx: (k, v, ttl) => redisRestSetNx(k, v, ttl),
        del: (k) => redisRestCommand(["DEL", k]),
        sendText: (t) => sendTelegramText(t, OFFICIAL_SEND_OPTS),
        loadDays: async (dates) => (await loadSwingHistory({ mget: (ks) => store.mget(ks), dates })).days,
      });
    },
  };
}

export function createPollHandler(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };

  const runWatchdog = (snapshotAt, isLiveMarket, lastError) =>
    checkFlowWatchdog({
      snapshotAt,
      isLiveMarket,
      nowMs: deps.now(),
      trigger: "poll",
      lastError,
      deps: { setNx: deps.setNx, del: deps.del, send: deps.sendText },
    });

  return async function pollHandler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET" && req.method !== "POST") {
      return res.status(405).json({ ok: false, error: "Method Not Allowed. Use GET or POST." });
    }

    // ── A friend's own server (src/signalFeed.js): two stored readings, with a key that opens nothing else. ──
    // `read=signal` is answered here in every case, so that it can never start a poll.
    const wants = req.query?.read;
    if (wants === "signal" || (wants === "dayView" && req.method === "GET")) {
      const key = readHeader(req.headers, "x-webhook-secret");
      const friend = signalKeyOk(key, deps.env || process.env);
      if (wants === "signal") {
        if (!friend && !authorizeRequest({ headers: { "x-webhook-secret": key }, query: {} }, null).ok) {
          return res.status(401).json({ ok: false, error: "the signal needs a read key in the x-webhook-secret header" });
        }
        const nowMs = deps.now();
        const live = deps.getMarketSessionInfo(nowMs).isLiveMarket;
        return res.status(200).json({ ok: true, signal: buildSignalRead(live ? await deps.readSignal() : null, { nowMs, live }) });
      }
      if (friend) {
        try {
          return res.status(200).json({ ok: true, dayView: await deps.readDayView(deps.now()) });
        } catch (e) {
          return res.status(502).json({ ok: false, status: "DAY_VIEW_FAILED" });
        }
      }
    }

    // ── Auth: webhook secret, or a valid QStash signature ──
    let parsedBody = null;
    if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) parsedBody = req.body;
    const secretAuth = authorizeRequest(req, parsedBody);
    let authSource = null;
    if (secretAuth.ok) {
      const declared = String(readHeader(req.headers, "x-poll-source") || "");
      authSource = /^[a-z0-9-]{1,32}$/i.test(declared) ? declared : "secret";
    } else {
      const signature = readHeader(req.headers, "upstash-signature");
      if (signature) {
        const v = verifyQstashSignature({
          signature,
          body: getRawBody(req),
          keys: deps.qstashKeys(),
          nowSec: Math.floor(deps.now() / 1000),
          expectedPath: "/api/poll",
        });
        if (!v.ok) return res.status(401).json({ ok: false, error: `QStash signature rejected: ${v.error}` });
        authSource = "qstash";
      } else {
        return res.status(secretAuth.status).json({ ok: false, error: secretAuth.error });
      }
    }

    // Read-only: the dashboard's day view for the VM's Zen guard (nifty-algo live/zen_guard.py). It makes no
    // NSE call, writes nothing and is not counted as a poll. Header secret only, like the pushes below.
    if (secretAuth.ok && req.query?.read === "dayView") {
      if (!authorizeRequest({ headers: { "x-webhook-secret": readHeader(req.headers, "x-webhook-secret") }, query: {} }, null).ok) {
        return res.status(401).json({ ok: false, error: "the day view needs the secret in the x-webhook-secret header" });
      }
      try {
        return res.status(200).json({ ok: true, dayView: await deps.readDayView(deps.now()) });
      } catch (e) {
        return res.status(502).json({ ok: false, status: "DAY_VIEW_FAILED", error: String(e?.message || e).slice(0, 300) });
      }
    }

    // VM backfill (live/chain_backfill.py): minutes the scanner missed, rebuilt from Upstox 1-minute
    // candles and stored in their own key (lowest priority in the timeline). It never refreshes,
    // alerts or decides anything, so it is accepted after the close too. The secret must come in the
    // x-webhook-secret header (not a query string or the body).
    const backfillRaw = secretAuth.ok && parsedBody && parsedBody.upstoxBackfill && typeof parsedBody.upstoxBackfill === "object"
      ? parsedBody.upstoxBackfill : null;
    if (backfillRaw) {
      if (!authorizeRequest({ headers: { "x-webhook-secret": readHeader(req.headers, "x-webhook-secret") }, query: {} }, null).ok) {
        return res.status(401).json({ ok: false, error: "a backfill must send the secret in the x-webhook-secret header" });
      }
      let out;
      try {
        out = await deps.ingestBackfill(backfillRaw, { nowMs: deps.now() });
      } catch (e) {
        out = { ok: false, status: "BACKFILL_FAILED", error: String(e?.message || e).slice(0, 300) };
      }
      const code = out.ok ? 200 : out.status === "BACKFILL_REJECTED" ? 422 : 502;
      return res.status(code).json({ ...out, source: authSource });
    }

    // VM official end-of-day push (live/official_eod.py): NSE's F&O bhavcopy rows for the NIFTY
    // futures, published ~18:00 IST. Display/verdict data only — accepted any time, header secret only.
    const officialRaw = secretAuth.ok && parsedBody && parsedBody.officialEod && typeof parsedBody.officialEod === "object"
      ? parsedBody.officialEod : null;
    if (officialRaw) {
      if (!authorizeRequest({ headers: { "x-webhook-secret": readHeader(req.headers, "x-webhook-secret") }, query: {} }, null).ok) {
        return res.status(401).json({ ok: false, error: "an official push must send the secret in the x-webhook-secret header" });
      }
      let out;
      try {
        out = await deps.ingestOfficial(officialRaw, { nowMs: deps.now() });
      } catch (e) {
        out = { ok: false, status: "OFFICIAL_FAILED", error: String(e?.message || e).slice(0, 300) };
      }
      const code = out.ok ? 200 : out.status === "OFFICIAL_REJECTED" ? 422 : 502;
      return res.status(code).json({ ...out, source: authSource });
    }

    // VM pushes that are only shown: Brent round the clock (live/brent_feed.py) and the stock names of the 15:15 list
    // (live/stock_shortlist.py) with their prices every 5 minutes (live/stock_live.py). They never refresh, alert or decide anything — header secret only, like the pushes above.
    const shown = secretAuth.ok && parsedBody
      ? [["brent", "BRENT", "Brent", deps.ingestBrent], ["stockPicks", "PICKS", "stock list", deps.ingestStockPicks],
        ["stockLive", "PRICES", "stock price", deps.ingestStockLive]].find(([key]) => key in parsedBody)
      : null;
    if (shown) {
      const [key, name, called, ingest] = shown;
      if (!authorizeRequest({ headers: { "x-webhook-secret": readHeader(req.headers, "x-webhook-secret") }, query: {} }, null).ok) {
        return res.status(401).json({ ok: false, error: `a ${called} push must send the secret in the x-webhook-secret header` });
      }
      let out;
      try {
        out = await ingest(parsedBody[key], { nowMs: deps.now() });
      } catch (e) {
        out = { ok: false, status: `${name}_FAILED`, error: String(e?.message || e).slice(0, 300) };
      }
      return res.status(out.ok ? 200 : out.status === `${name}_REJECTED` ? 422 : 502).json({ ...out, source: authSource });
    }

    // The gate for every poller: a closed weekend day (any Saturday/Sunday not in the Muhurat date
    // list) is never live, so no NSE call, tick, heartbeat or Telegram happens on it.
    const sessionInfo = deps.getMarketSessionInfo(deps.now());
    if (!sessionInfo.isLiveMarket) {
      const closedBody = {
        ok: true,
        status: "MARKET_CLOSED",
        nextOpen: sessionInfo.nextOpenDescription,
        source: authSource,
      };
      // Pre-open plan-document snapshot (weekday 08:45–09:14 IST only; no-op otherwise).
      const snapDate = istParts(deps.now()).date;
      if (deps.planMemo?.snapDate !== snapDate) {
        const plan = await runPlanStep(() => takePreOpenPlanSnapshot({
          nowMs: deps.now(),
          store: deps.planStore,
          fetchLiveSessions: deps.fetchPlanSessionsLive,
          env: deps.env || process.env,
        }), PLAN_PREOPEN_MAX_MS);
        if (deps.planMemo && PLAN_SNAP_SETTLED.includes(plan?.status)) deps.planMemo.snapDate = snapDate;
        if (PLAN_REPORTED.includes(plan?.status)) closedBody.planSnapshot = plan.status;
      }
      return res.status(200).json(closedBody);
    }

    const bucket = normalizePollSource(authSource);
    const record = async (ok, rec) => {
      const value = { at: new Date(deps.now()).toISOString(), source: bucket, declaredSource: authSource, ...rec };
      try { await deps.pushEvent?.(ok ? POLL_SUCCESSES_KEY : POLL_FAILURES_KEY, value); } catch (e) { /* bookkeeping only */ }
      try { await deps.setSourceStatus?.(ok ? sourceOkKey(bucket) : sourceFailKey(bucket), value); } catch (e) { /* bookkeeping only */ }
    };

    // VM push: the body carries Upstox data (`upstox`, src/upstoxBundle.js). Only a secret-authenticated
    // caller may push (a QStash schedule sends an empty body). The data replaces every NSE call.
    let nseBundle = null;
    let pushMeta = null;
    const pushedRaw = secretAuth.ok && parsedBody && typeof parsedBody.upstox === "object" ? parsedBody.upstox : null;
    if (pushedRaw) {
      const conv = deps.convertBundle(pushedRaw, { nowMs: deps.now() });
      if (!conv.ok) {
        await record(false, { status: "PUSH_REJECTED", httpStatus: 422, stage: "push", error: String(conv.error).slice(0, 300) });
        return res.status(422).json({ ok: false, status: "PUSH_REJECTED", error: conv.error, source: authSource });
      }
      nseBundle = conv.bundle;
      pushMeta = conv.meta;
    }

    // Several pollers: skip NSE when a fresh enough live snapshot already exists.
    const started = deps.now();
    const minIntervalSec = getPollMinIntervalSec();
    let existing = null;
    try {
      existing = await deps.getFlowSnapshot();
    } catch (e) {
      existing = null;
    }
    const existingAt = Number(existing?.snapshotAt);
    const existingAgeSec = Number.isFinite(existingAt) && existingAt > 0 ? (started - existingAt) / 1000 : null;
    const isFreshByAge = minIntervalSec > 0 && existingAgeSec !== null && existingAgeSec >= 0 && existingAgeSec < minIntervalSec;
    // A tick exists only for a minute in which a refresh ran, so "fresh enough" may skip NSE only
    // when the snapshot already holds a tick for the current IST minute (capped at the session close,
    // exactly as the tick stamping does). Otherwise a refresh in the last seconds of minute M-1 would
    // leave minute M without a tick.
    const forcedForMinute = isFreshByAge && !hasTickForMinute(existing, currentTickMinute(deps.now(), sessionInfo));
    // A fresh VM push covers the empty-body pollers: the VM pushes once a minute, a few seconds in, so
    // the latest push holds a tick for this minute or the one before. NSE is tried again only once
    // the push goes stale (getPushFreshSec, default 90 s).
    const coveredByPush = !nseBundle && isFreshPushedSnapshot(existing, started, deps.env || process.env) &&
      hasTickForMinute(existing, currentTickMinute(deps.now(), sessionInfo) - 1);
    // The session's first minute, when the scanner was last fed by the VM push: the first push of the
    // day lands at hh:mm:20, after the :05 poll. NSE refuses Vercel, so trying it here only produced a
    // daily false NSE_FETCH_FAILED and two doomed retries (review 4-Dec). Wait for the push instead.
    const openMins = sessionInfo?.isSunday || sessionInfo?.isMuhuratSession ? 840 : 555;
    const awaitingFirstPush = !nseBundle && !coveredByPush && existing?.snapshotSource === PUSH_SOURCE &&
      currentTickMinute(deps.now(), sessionInfo) - openMins <= 1;
    if (awaitingFirstPush) {
      await record(true, { status: "AWAITING_PUSH", httpStatus: 200, durationMs: deps.now() - started });
      return res.status(200).json({ ok: true, status: "AWAITING_PUSH", source: authSource, snapshotSource: PUSH_SOURCE });
    }
    if (!nseBundle && ((isFreshByAge && !forcedForMinute) || coveredByPush)) {
      const nowIso = new Date(deps.now()).toISOString();
      try { await deps.setHeartbeat({ at: nowIso, snapshotAt: new Date(existingAt).toISOString(), source: authSource, status: "FRESH_ENOUGH" }); } catch (e) { /* ignore */ }
      await record(true, { status: "FRESH_ENOUGH", httpStatus: 200, durationMs: deps.now() - started, ageSec: Math.round(existingAgeSec) });
      await notePollerSuccess({ source: authSource, deps: { del: deps.del, send: deps.sendText } });
      const watchdog = await runWatchdog(existingAt, true, null);
      return res.status(200).json({
        ok: true,
        status: "FRESH_ENOUGH",
        ageSec: Math.round(existingAgeSec),
        minIntervalSec,
        snapshotAt: new Date(existingAt).toISOString(),
        snapshotSource: existing?.snapshotSource ?? null,
        source: authSource,
        dataQuality: existing?.dataQuality ?? null,
        watchdog: watchdog.status,
        ...withCarryRead(existing?.smartMoney?.eodDecision, existingAt),
        ...(coveredByPush ? { coveredByPush: true } : {}),
      });
    }

    let result;
    try {
      result = await deps.refresh({
        now: started,
        sessionInfo,
        queryExpiry: "near",
        awaitPersist: true,
        source: nseBundle ? PUSH_SOURCE : "poller",
        deadlineMs: started + POLL_REFRESH_BUDGET_MS,
        ...(nseBundle ? { nseBundle } : {}),
      });
    } catch (e) {
      result = { ok: false, stage: "nse", error: e?.message || String(e) };
    }

    // A waiting synergy is judged on the finished 5-minute candles the VM's push brought, against the option chain
    // just saved. It may send the order, so it runs whether or not the refresh worked. A poll without candles can
    // only end a wait whose time is over, so the owner is told also when the VM has stopped. Off: no work at all.
    const waiting = await runPlanStep(() => deps.stepWaiting({ candles: pushedRaw?.candles5, requestStartMs: started }), Math.max(1000, started + WAIT_STEP_DEADLINE_FROM_START_MS - deps.now()));

    if (!result?.ok) {
      const isRedis = result?.stage === "redis";
      const failStatus = isRedis ? "REDIS_WRITE_FAILED" : nseBundle ? "PUSH_FAILED" : "NSE_FETCH_FAILED";
      let lastSnapshotAt = null;
      try {
        lastSnapshotAt = (await deps.getFlowSnapshot())?.snapshotAt ?? null;
      } catch (e) {
        lastSnapshotAt = null;
      }
      const watchdog = await runWatchdog(lastSnapshotAt, true, result?.error || "refresh failed");
      await record(false, {
        status: failStatus,
        httpStatus: isRedis ? 503 : 502,
        stage: result?.stage || "nse",
        error: String(result?.error || "refresh failed").slice(0, 300),
        durationMs: deps.now() - started,
      });
      return res.status(isRedis ? 503 : 502).json({
        ok: false,
        status: failStatus,
        error: result?.error || "refresh failed",
        lastSnapshotAt: lastSnapshotAt ? new Date(lastSnapshotAt).toISOString() : null,
        source: authSource,
        watchdog: watchdog.status,
      });
    }

    const snapshotAt = result.snapshotAt;
    // The same reading the VM gets in this answer, kept for a friend's own server. It runs beside the work below, so it
    // costs the VM no time. No read key set: no work at all.
    const turn = pushMeta ? withTurnRead(result.payload, snapshotAt) : {};
    const signalSaved = pushMeta && signalKeys(deps.env || process.env).length
      ? runPlanStep(() => deps.saveSignal({
        at: new Date(Number(nseBundle?.fetchedAt) || snapshotAt).toISOString(), status: "LIVE_POLL_SUCCESS", turn: turn.turn ?? null,
      }), SIGNAL_SAVE_MAX_MS)
      : null;
    const nowIso = new Date(deps.now()).toISOString();
    let heartbeat = false;
    try {
      heartbeat = Boolean(
        await deps.setHeartbeat({ at: nowIso, snapshotAt: new Date(snapshotAt).toISOString(), source: authSource })
      );
    } catch (e) {
      heartbeat = false;
    }
    const watchdog = await runWatchdog(snapshotAt, true, null);
    await record(true, { status: "LIVE_POLL_SUCCESS", httpStatus: 200, durationMs: deps.now() - started, ticks: result.ticks ?? null, ...(forcedForMinute ? { forcedForMinute: true } : {}) });
    await notePollerSuccess({ source: authSource, deps: { del: deps.del, send: deps.sendText } });

    // Plan-document shadow: first live poll of the day appends the snapshot's calls to the
    // scorecard, once. After all normal poll work; skipped (left to the next poll) when the
    // remaining time budget is short.
    let planEvents = null;
    const planBudgetMs = Math.min(PLAN_EVENTS_MAX_MS, started + PLAN_EVENTS_DEADLINE_FROM_START_MS - deps.now());
    const eventsDate = istParts(deps.now()).date;
    if (planBudgetMs >= 500 && deps.planMemo?.eventsDate !== eventsDate) {
      const plan = await runPlanStep(() => recordPlanEventsOnce({
        nowMs: deps.now(),
        store: deps.planStore,
        getCachedSessions: deps.getCachedPlanSessions,
        buildEvents: deps.buildPlanEvents,
        recordEvent: deps.recordScorecardEvent,
        env: deps.env || process.env,
      }), planBudgetMs);
      if (deps.planMemo && PLAN_EVENTS_SETTLED.includes(plan?.status)) deps.planMemo.eventsDate = eventsDate;
      if (PLAN_REPORTED.includes(plan?.status)) planEvents = plan.status;
    }

    await signalSaved;
    return res.status(200).json({
      ok: true,
      status: "LIVE_POLL_SUCCESS",
      snapshotAt: new Date(snapshotAt).toISOString(),
      ageSec: Math.max(0, Math.round((deps.now() - snapshotAt) / 1000)),
      ticks: result.ticks ?? null,
      spot: result.payload?.spotPrice ?? null,
      expiry: result.targetExpiry ?? null,
      durationMs: deps.now() - started,
      heartbeat,
      source: authSource,
      watchdog: watchdog.status,
      dataQuality: result.payload?.dataQuality ?? null,
      ...withCarryRead(result.payload?.smartMoney?.eodDecision, snapshotAt),
      ...(planEvents ? { planEvents } : {}),
      ...(forcedForMinute ? { forcedForMinute: true } : {}),
      ...(pushMeta ? { pushed: pushMeta, ...turn } : {}),
      ...(waiting && waiting.status !== "OFF" ? { waitForTurn: waiting } : {}),
      // Live stream (phase 2): only a VM push that asks for it gets the slim snapshot back.
      ...(pushMeta && wantsStreamPayload(readHeader(req.headers, STREAM_HEADER))
        ? { stream: buildStreamPayload(result.payload) }
        : {}),
    });
  };
}

export default createPollHandler();
