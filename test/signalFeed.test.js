// The read-only signal feed for a friend's own server (src/signalFeed.js, GET /api/poll?read=signal).
import test from "node:test";
import assert from "node:assert/strict";
import { createPollHandler } from "../api/poll.js";
import { buildSignalRead, signalKeyOk, signalKeys } from "../src/signalFeed.js";

const MASTER = "master-secret-for-this-test", FRIEND = "friend-read-key-0123456789abcdef", OTHER = "second-read-key-0123456789abcdef";
const T = Date.parse("2027-01-04T09:37:24+05:30"), FETCHED = T - 4000;
const TRACKER = { status: "OK", stage: "LIKELY_TURN", direction: "BULLISH", current: { time: "09:37", minutes: 577, price: 25274 },
  reference: { kind: "low", time: "09:31", minutes: 571, price: 25232 }, stop: { level: 25222 } };

async function withHandler(fn, over = {}) {
  const prev = process.env.TV_WEBHOOK_SECRET;
  process.env.TV_WEBHOOK_SECRET = MASTER;
  const state = { stored: null, saves: 0, refreshes: 0, sent: 0, other: 0 };
  const handler = createPollHandler({
    now: () => T, env: { SIGNAL_READ_KEYS: `${FRIEND}, ${OTHER}` },
    getMarketSessionInfo: () => ({ isLiveMarket: true }),
    convertBundle: () => ({ ok: true, bundle: { fetchedAt: FETCHED }, meta: { chains: 2 } }),
    refresh: async () => { state.refreshes++; return { ok: true, snapshotAt: T, payload: { turnTracker: TRACKER, futures: { expiryDate: "25-Jan-2027" } } }; },
    getFlowSnapshot: async () => null, setHeartbeat: async () => { state.other++; return true; }, setNx: async () => false, del: async () => 0,
    sendText: async () => { state.sent++; return true; }, qstashKeys: () => [], pushEvent: async () => { state.other++; }, setSourceStatus: async () => {},
    planMemo: { snapDate: "2027-01-04", eventsDate: "2027-01-04" }, stepWaiting: async () => ({ status: "OFF" }),
    saveSignal: async (v) => { state.saves++; state.stored = JSON.parse(JSON.stringify(v)); return true; }, readSignal: async () => state.stored,
    readDayView: async () => ({ status: "OK", side: 1 }), ...over,
  });
  const call = async ({ method = "GET", key, query = {}, body } = {}) => {
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, setHeader() { return this; }, json(d) { this.body = d; return this; } };
    await handler({ method, headers: key ? { "x-webhook-secret": key } : {}, query, body }, res);
    return res;
  };
  try { await fn(call, state); } finally { if (prev === undefined) delete process.env.TV_WEBHOOK_SECRET; else process.env.TV_WEBHOOK_SECRET = prev; }
}

test("signal feed: the friend reads exactly what the VM got, with the time the prices were read", () => withHandler(async (call, state) => {
  const push = await call({ method: "POST", key: MASTER, body: { upstox: {} } });
  assert.equal(push.body.turn.stage, "LIKELY_TURN");
  assert.equal(state.saves, 1);
  const got = await call({ key: FRIEND, query: { read: "signal" } });
  assert.equal(got.statusCode, 200);
  assert.deepEqual(got.body, { ok: true, signal: { at: new Date(FETCHED).toISOString(), status: "LIVE_POLL_SUCCESS", turn: JSON.parse(JSON.stringify(push.body.turn)) } });
  assert.equal(state.refreshes, 1);
}));

test("signal feed: the read key opens the signal and the day view and nothing else", () => withHandler(async (call, state) => {
  assert.equal((await call({ key: OTHER, query: { read: "dayView" } })).body.dayView.side, 1);
  for (const x of [{}, { query: { read: "other" } }, { method: "POST" }, { method: "POST", body: { upstox: {} } }, { method: "POST", body: { brent: {} } }, { method: "POST", query: { read: "dayView" } },
    { method: "POST", body: { upstoxBackfill: {} } }, { method: "POST", body: { stockPicks: {} } }, { method: "POST", body: { officialEod: {} } }]) {
    assert.equal((await call({ ...x, key: FRIEND })).statusCode, 401, JSON.stringify(x));
  }
  assert.deepEqual([state.refreshes, state.saves, state.sent, state.other], [0, 0, 0, 0]);
}));

test("signal feed: no key, a wrong key, a key in the address: 401, and never a poll", () => withHandler(async (call, state) => {
  for (const x of [{}, { key: "x" }, { query: { key: FRIEND } }, { query: { key: MASTER } }, { method: "POST" }]) {
    assert.equal((await call({ ...x, query: { ...x.query, read: "signal" } })).statusCode, 401, JSON.stringify(x));
  }
  assert.equal((await call({ key: MASTER, query: { read: "signal" } })).statusCode, 200);
  assert.deepEqual([state.refreshes, state.other], [0, 0]);
}));

test("signal feed: without read keys nothing is stored; a store that fails or hangs never spoils the push", async () => {
  await withHandler(async (call, state) => {
    assert.equal((await call({ method: "POST", key: MASTER, body: { upstox: {} } })).statusCode, 200);
    assert.equal(state.saves, 0);
  }, { env: { SIGNAL_READ_KEYS: "short" } });
  for (const saveSignal of [async () => { throw new Error("redis down"); }, () => new Promise(() => {})]) {
    await withHandler(async (call) => {
      const r = await call({ method: "POST", key: MASTER, body: { upstox: {} } });
      assert.deepEqual([r.statusCode, r.body.turn.stage], [200, "LIKELY_TURN"]);
    }, { saveSignal });
  }
});

test("signal feed: a closed market says so, and yesterday's reading is never handed out", () => {
  const stored = { at: new Date(FETCHED).toISOString(), status: "LIVE_POLL_SUCCESS", turn: { stage: "LIKELY_TURN" } };
  assert.deepEqual(buildSignalRead(stored, { nowMs: T, live: true }), stored);
  assert.deepEqual(buildSignalRead(stored, { nowMs: T, live: false }), { at: new Date(T).toISOString(), status: "MARKET_CLOSED", turn: null });
  for (const x of [null, {}, { at: "x" }, stored]) assert.equal(buildSignalRead(x, { nowMs: T + (x === stored ? 86400000 : 0), live: true }).status, "NO_READING");
});

test("signal feed: keys", () => {
  assert.deepEqual(signalKeys({ SIGNAL_READ_KEYS: ` ${FRIEND},short\n${OTHER} ` }), [FRIEND, OTHER]);
  assert.deepEqual([signalKeyOk(FRIEND, { SIGNAL_READ_KEYS: FRIEND }), signalKeyOk("", { SIGNAL_READ_KEYS: "," }), signalKeyOk(undefined, {}), signalKeyOk("short", { SIGNAL_READ_KEYS: "short" })], [true, false, false, false]);
});
