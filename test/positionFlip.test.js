/**
 * Close-and-flip on an opposite signal, and SIGNAL_NEGATED exits (src/positionFlip.js + wiring in
 * api/tv-webhook.js). All I/O is injected — no network.
 */
import test from "node:test";
import assert from "node:assert/strict";

for (const k of [
  "UPSTASH_REDIS_REST_URL", "KV_REST_API_URL", "REDIS_REST_URL", "UPSTASH_REDIS_URL",
  "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_TOKEN", "REDIS_REST_TOKEN", "UPSTASH_REDIS_TOKEN",
  "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "FLOW_MAX_AGE_SEC", "FLOW_REFRESH_TIMEOUT_MS",
  "FLOW_BRIDGE_ENABLED", "FLOW_BRIDGE_URL", "FLOW_BRIDGE_SECRET", "FLOW_BRIDGE_DECISIONS", "FLOW_BRIDGE_TIMEOUT_MS",
  "SIGNAL_FLIP_ENABLED", "SIGNAL_NEGATION_EXIT_ENABLED", "FLOW_EXIT_ENABLED", "FLOW_EXIT_URL",
  "FLIP_LONG_MIN_DELTA_PCR", "FLIP_SHORT_MAX_DELTA_PCR",
]) delete process.env[k];

const webhook = await import("../api/tv-webhook.js");
const flip = await import("../src/positionFlip.js");

const SECRET = "flip-test-webhook-secret";
const KEY = "nifty:tv:active_trade";
const BRIDGE_ON = { FLOW_BRIDGE_ENABLED: "true", FLOW_BRIDGE_URL: "https://algo.example.test/flow", FLOW_BRIDGE_SECRET: "flip-test-hmac" };
const FLIP_ON = { SIGNAL_FLIP_ENABLED: "true" };
const tick = () => new Promise((r) => setImmediate(r));

function createFakeRedis(initial = {}) {
  const store = { ...initial };
  const ttl = {};
  const lists = {};
  return {
    store, ttl, lists,
    async get(k) { await tick(); return store[k] ?? null; },
    async set(k, v, opts = {}) { await tick(); if (opts.nx && k in store) return null; store[k] = v; ttl[k] = opts.ex ?? null; return "OK"; },
    async del(k) { await tick(); if (k in store) { delete store[k]; return 1; } return 0; },
    async lpush(k, v) { (lists[k] ||= []).unshift(v); return lists[k].length; },
    async ltrim() { return "OK"; },
    async lrange(k) { return lists[k] || []; },
  };
}
function mockReqRes(body) {
  const req = { method: "POST", body: JSON.stringify(body), query: {}, headers: {} };
  const res = {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; }, setHeader() { return this; },
    json(d) { this.body = d; return this; }, send(d) { this.body = d; return this; }, end() { return this; },
  };
  return { req, res };
}
async function post(body) {
  const { req, res } = mockReqRes(body);
  await webhook.default(req, res);
  return res;
}
const stored = (redis) => (redis.store[KEY] ? JSON.parse(redis.store[KEY]) : null);
const archive = (redis) => (redis.lists["nifty:tv:signals:master_archive"] || []).map((x) => JSON.parse(x));

const openShort = (extra = {}) => ({
  active: true, grade: "SYNERGY_BEAR", direction: "SHORT", timeframe: "15",
  entryPrice: 25100, stopLoss: 25165, riskPoints: 65, target1Price: 25035, target2Price: 24970,
  target1Dist: 65, target2Dist: 130, istTime: "2026-12-17T10:30", id: "ft-old-1", ...extra,
});
const bullAlert = (extra = {}) => ({
  secret: SECRET, sym: "NSE:NIFTY", tf: "15", dir: "LONG", grade: "SYNERGY_BULL",
  close: 25000, sl: 24935, cappedSl: 24935, rDist: 65, t1Dist: 65, t2Dist: 130, t: "2026-12-17T12:00", ...extra,
});
const bearAlert = (extra = {}) => ({ ...bullAlert(), dir: "SHORT", grade: "SYNERGY_BEAR", sl: 25065, cappedSl: 25065, ...extra });
// ΔPCR 1.4 + LONG_BUILDUP: a fresh SYNERGY_BULL entry passes every gate.
const snap = (deltaPCR = 1.4, quadrant = "LONG_BUILDUP") => ({
  snapshotAt: Date.now() - 20_000, snapshotSource: "poller",
  corridor: { deltaPCR, floorStrike: 24600, roofStrike: 25600 },
  futures: { quadrant },
  smartMoneyFusion: { primaryScenario: "MIXED_FLOW", actionTag: "NEUTRAL" },
});

let idSeq = 0;
function flipCase({ env = {}, trade = openShort(), snapshot = snap(), algo = null } = {}, fn) {
  return async () => {
    const prev = { TV_WEBHOOK_SECRET: process.env.TV_WEBHOOK_SECRET };
    process.env.TV_WEBHOOK_SECRET = SECRET;
    for (const [k, v] of Object.entries(env)) { prev[k] = process.env[k]; process.env[k] = v; }
    const initial = { "nifty:flow:latest": JSON.stringify(snapshot) };
    if (trade) initial[KEY] = JSON.stringify(trade);
    const redis = createFakeRedis(initial);
    const sent = [];
    const calls = [];
    webhook.setRedisClientForTesting(redis);
    webhook.setWebhookDepsForTesting({
      now: () => Date.now(),
      isLiveMarket: async () => false,
      refresh: async () => ({ ok: false, stage: "nse", error: "no refresh in tests" }),
      sendText: async (t) => { sent.push(t); return true; },
      bridgeFetch: async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return algo ? algo(url, init) : new Response(JSON.stringify({ status: "accepted", mode: "dry_run", orderRef: "R" }), { status: 200 });
      },
      newTradeId: () => `ft-new-${++idSeq}`,
    });
    try {
      await fn({ redis, sent, calls });
    } finally {
      webhook.setRedisClientForTesting(null);
      webhook.setWebhookDepsForTesting(null);
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  };
}

// ── Pure helpers ──

test("config: every switch is off by default", () => {
  const c = flip.getFlipConfig({});
  assert.equal(c.flipEnabled, false);
  assert.equal(c.negationExitEnabled, false);
  assert.equal(c.flowExitEnabled, false);
  assert.equal(c.longMinDeltaPcr, 0.95);
  assert.equal(c.shortMaxDeltaPcr, 1.05);
});

test("evaluateFlip: same side is blocked, opposite side needs EXECUTE and option-chain agreement", () => {
  const config = flip.getFlipConfig(FLIP_ON);
  const fused = (o = {}) => ({ grade: "SYNERGY_BULL", direction: "LONG", decision: "EXECUTE_HIGH_CONVICTION_SYNERGY", liveOptionChainMetrics: { connected: true, deltaPCR: 1.3, serverFutQuad: "LONG_BUILDUP" }, ...o });
  assert.equal(flip.evaluateFlip({ activeTrade: openShort(), fused: fused(), config: flip.getFlipConfig({}) }).action, "BLOCK");
  assert.equal(flip.evaluateFlip({ activeTrade: openShort({ direction: "LONG" }), fused: fused(), config }).action, "BLOCK");
  const ok = flip.evaluateFlip({ activeTrade: openShort(), fused: fused(), config });
  assert.equal(ok.action, "FLIP");
  assert.equal(ok.via, "PAPER");
  const veto = flip.evaluateFlip({ activeTrade: openShort(), fused: fused({ decision: "VETO_DIVERGENT_SYNERGY" }), config });
  assert.equal(veto.action, "REFUSE_FLIP");
  assert.match(veto.reason, /failed the entry checks \(VETO_DIVERGENT_SYNERGY\)/);
  const callWriting = flip.evaluateFlip({ activeTrade: openShort(), fused: fused({ liveOptionChainMetrics: { connected: true, deltaPCR: 0.53, serverFutQuad: "NEUTRAL_CHOP" } }), config });
  assert.equal(callWriting.action, "REFUSE_FLIP");
  assert.match(callWriting.reason, /option chain does not agree: ΔPCR 0\.53/);
  const shortBuild = flip.evaluateFlip({ activeTrade: openShort(), fused: fused({ liveOptionChainMetrics: { connected: true, deltaPCR: 1.2, serverFutQuad: "SHORT_BUILDUP" } }), config });
  assert.match(shortBuild.reason, /SHORT_BUILDUP/);
  const noChain = flip.evaluateFlip({ activeTrade: openShort(), fused: fused({ liveOptionChainMetrics: { connected: false, deltaPCR: null } }), config });
  assert.match(noChain.reason, /no live option-chain/);
});

test("evaluateFlip: a broker trade needs FLOW_EXIT, and PENDING/UNKNOWN orders are never flipped", () => {
  const fused = { grade: "SYNERGY_BULL", direction: "LONG", decision: "EXECUTE_HIGH_CONVICTION_SYNERGY", liveOptionChainMetrics: { connected: true, deltaPCR: 1.3, serverFutQuad: "LONG_BUILDUP" } };
  const accepted = openShort({ execution: { status: "ACCEPTED" } });
  assert.match(flip.evaluateFlip({ activeTrade: accepted, fused, config: flip.getFlipConfig(FLIP_ON) }).reason, /FLOW_EXIT off/);
  assert.equal(flip.evaluateFlip({ activeTrade: accepted, fused, config: flip.getFlipConfig({ ...FLIP_ON, FLOW_EXIT_ENABLED: "true" }) }).via, "FLOW_EXIT");
  for (const status of ["PENDING", "UNKNOWN"]) {
    const r = flip.evaluateFlip({ activeTrade: openShort({ execution: { status } }), fused, config: flip.getFlipConfig({ ...FLIP_ON, FLOW_EXIT_ENABLED: "true" }) });
    assert.equal(r.action, "REFUSE_FLIP");
    assert.match(r.reason, new RegExp(status));
  }
});

test("negationMatchesTrade: grade, direction and bar time must all match", () => {
  const t = openShort();
  assert.equal(flip.negationMatchesTrade(t, { negates: "SYNERGY_BEAR", dir: "SHORT", t: "2026-12-17T10:30" }).match, true);
  assert.equal(flip.negationMatchesTrade(t, { negates: "SYNERGY_BEAR", dir: "SHORT", t: "2026-12-17T10:45" }).match, false);
  assert.equal(flip.negationMatchesTrade(t, { negates: "SYNERGY_BULL", dir: "LONG", t: "2026-12-17T10:30" }).match, false);
  assert.equal(flip.negationMatchesTrade(null, { negates: "SYNERGY_BEAR" }).match, false);
});

test("paperExitPoints and buildFlowExit", () => {
  assert.equal(flip.paperExitPoints(openShort(), 25000), 96);
  assert.equal(flip.paperExitPoints(openShort({ direction: "LONG" }), 25000), -104);
  const { exit } = flip.buildFlowExit({ id: "fx-1", ts: 1, tradeId: "ft-old-1", reason: "FLIP", refPrice: 25000 });
  assert.deepEqual(exit, { v: 1, type: "FLOW_EXIT", id: "fx-1", ts: 1, tradeId: "ft-old-1", reason: "FLIP", refPrice: 25000 });
  assert.ok(flip.buildFlowExit({ id: "x", ts: 1, tradeId: null, reason: "FLIP" }).error);
  assert.ok(flip.buildFlowExit({ id: "x", ts: 1, tradeId: "a", reason: "OTHER" }).error);
});

// ── Webhook: flip ──

test("flip off (default): opposite signal is still BLOCKED, nothing about flips is added", flipCase({}, async ({ redis }) => {
  const res = await post(bullAlert());
  assert.equal(res.body.decision, "BLOCKED_BY_ACTIVE_TRADE");
  assert.equal(res.body.fusedVerdict.flip, undefined);
  assert.equal(stored(redis).id, "ft-old-1");
}));

test("flip on: opposite SYNERGY_BULL that passes every gate closes the short and opens the long", flipCase({ env: FLIP_ON }, async ({ redis }) => {
  const res = await post(bullAlert());
  assert.equal(res.body.decision, "EXECUTE_HIGH_CONVICTION_SYNERGY");
  assert.equal(res.body.fusedVerdict.flip.action, "FLIPPED");
  assert.equal(res.body.fusedVerdict.flip.closedTradeId, "ft-old-1");
  const now = stored(redis);
  assert.equal(now.direction, "LONG");
  assert.match(now.id, /^ft-new-/);
  const exit = archive(redis).find((r) => r.type === "TRADE_EXIT");
  assert.equal(exit.exitReason, "FLIP");
  assert.equal(exit.trade.id, "ft-old-1");
  assert.equal(exit.exitPrice, 25000);
  assert.equal(exit.netPnl, 96); // short 25100 → 25000, minus 4 charges
}));

test("flip on: same-side signal stays blocked (no pyramiding)", flipCase({ env: FLIP_ON, trade: openShort({ direction: "LONG", grade: "SYNERGY_BULL" }) }, async ({ redis }) => {
  const res = await post(bullAlert());
  assert.equal(res.body.decision, "BLOCKED_BY_ACTIVE_TRADE");
  assert.equal(res.body.fusedVerdict.flip, undefined);
  assert.equal(stored(redis).id, "ft-old-1");
}));

test("flip on: opposite signal that fails the entry checks keeps the trade and logs why", flipCase({ env: FLIP_ON, snapshot: snap(0.53, "SHORT_BUILDUP") }, async ({ redis }) => {
  const res = await post(bullAlert());
  assert.equal(res.body.decision, "BLOCKED_BY_ACTIVE_TRADE");
  assert.equal(res.body.fusedVerdict.flip.action, "FLIP_REFUSED");
  assert.match(res.body.fusedVerdict.flip.reason, /failed the entry checks \(VETO/);
  assert.match(res.body.fusedVerdict.reasoning, /Flip refused: the new signal failed the entry checks/);
  assert.equal(stored(redis).id, "ft-old-1");
  assert.equal(archive(redis).filter((r) => r.type === "TRADE_EXIT").length, 0);
}));

test("flip on: a broker-held trade is not flipped while FLOW_EXIT is off", flipCase({ env: { ...FLIP_ON, ...BRIDGE_ON }, trade: openShort({ execution: { status: "ACCEPTED" } }) }, async ({ redis, calls }) => {
  const res = await post(bullAlert());
  assert.equal(res.body.decision, "BLOCKED_BY_ACTIVE_TRADE");
  assert.match(res.body.fusedVerdict.flip.reason, /FLOW_EXIT off/);
  assert.equal(calls.length, 0);
  assert.equal(stored(redis).id, "ft-old-1");
}));

test("flip on + FLOW_EXIT on: the Algo is told to close first, then the new entry is sent", flipCase({ env: { ...FLIP_ON, ...BRIDGE_ON, FLOW_EXIT_ENABLED: "true" }, trade: openShort({ execution: { status: "ACCEPTED" } }) }, async ({ redis, calls }) => {
  const res = await post(bullAlert());
  assert.equal(res.body.fusedVerdict.flip.action, "FLIPPED");
  assert.equal(res.body.fusedVerdict.flip.via, "FLOW_EXIT");
  assert.deepEqual(calls.map((c) => c.body.type), ["FLOW_EXIT", "FLOW_ENTRY"]);
  assert.equal(calls[0].body.tradeId, "ft-old-1");
  assert.equal(calls[0].body.reason, "FLIP");
  assert.equal(stored(redis).direction, "LONG");
}));

test("flip on + FLOW_EXIT on: if the Algo does not accept the close, nothing flips", flipCase({
  env: { ...FLIP_ON, ...BRIDGE_ON, FLOW_EXIT_ENABLED: "true" },
  trade: openShort({ execution: { status: "ACCEPTED" } }),
  algo: async () => new Response(JSON.stringify({ status: "rejected", reason: "unknown type" }), { status: 200 }),
}, async ({ redis, calls }) => {
  const res = await post(bullAlert());
  assert.equal(res.body.decision, "BLOCKED_BY_ACTIVE_TRADE");
  assert.equal(res.body.fusedVerdict.flip.action, "FLIP_FAILED");
  assert.match(res.body.fusedVerdict.flip.reason, /REJECTED/);
  assert.equal(calls.length, 1, "no entry sent");
  assert.equal(stored(redis).id, "ft-old-1");
}));

// ── Webhook: SIGNAL_NEGATED ──

const negation = (extra = {}) => ({ secret: SECRET, grade: "SIGNAL_NEGATED", negates: "SYNERGY_BEAR", dir: "SHORT", close: 25090, t: "2026-12-17T10:30", basisLive: 70, basisFinal: 64, ...extra });

test("negation off (default): the matching trade stays open and Telegram says so", flipCase({}, async ({ redis, sent }) => {
  const res = await post(negation());
  assert.equal(res.body.record.action, "NOT_CLOSED_DISABLED");
  assert.equal(stored(redis).id, "ft-old-1");
  assert.match(sent[0], /SIGNAL NEGATED/);
}));

test("negation on: the trade opened by that signal is closed at the alert's close", flipCase({ env: { SIGNAL_NEGATION_EXIT_ENABLED: "true" } }, async ({ redis }) => {
  const res = await post(negation());
  assert.equal(res.body.record.action, "CLOSED_PAPER");
  assert.equal(stored(redis), null);
  const exit = archive(redis).find((r) => r.type === "TRADE_EXIT");
  assert.equal(exit.exitReason, "SIGNAL_NEGATED");
  assert.equal(exit.netPnl, 6); // 25100 → 25090 short, minus 4
}));

test("negation on: a negation for another bar never touches the open trade", flipCase({ env: { SIGNAL_NEGATION_EXIT_ENABLED: "true" } }, async ({ redis }) => {
  const res = await post(negation({ t: "2026-12-17T11:00" }));
  assert.equal(res.body.record.action, "LOG_ONLY");
  assert.equal(stored(redis).id, "ft-old-1");
}));

test("negation on: a broker trade without FLOW_EXIT asks for a manual close and stays open", flipCase({ env: { SIGNAL_NEGATION_EXIT_ENABLED: "true", ...BRIDGE_ON }, trade: openShort({ execution: { status: "FILLED" } }) }, async ({ redis, sent, calls }) => {
  const res = await post(negation());
  assert.equal(res.body.record.action, "CLOSE_FAILED");
  assert.equal(calls.length, 0);
  assert.equal(stored(redis).id, "ft-old-1");
  assert.match(sent.at(-1), /CLOSE MANUALLY/);
}));

test("SIGNAL_NEGATED never opens a trade", flipCase({ env: { SIGNAL_NEGATION_EXIT_ENABLED: "true" }, trade: null }, async ({ redis }) => {
  const res = await post(negation());
  assert.equal(res.body.record.action, "LOG_ONLY");
  assert.equal(stored(redis), null);
}));

test("same SIGNAL_NEGATED delivered twice closes once", flipCase({ env: { SIGNAL_NEGATION_EXIT_ENABLED: "true" } }, async ({ redis }) => {
  await post(negation());
  const again = await post(negation());
  assert.equal(again.body.record.action, "LOG_ONLY");
  assert.equal(archive(redis).filter((r) => r.type === "TRADE_EXIT").length, 1);
}));
