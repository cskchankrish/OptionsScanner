/**
 * VM-pushed Upstox bundle (src/upstoxBundle.js) → NSE shape → the unchanged refresh core.
 * Fixture: real NSE responses for 04-Dec-2026 ~10:37 IST, plus the same data rewritten in Upstox's
 * shape (OI × 65 shares per lot). The converter must give back NSE's own numbers exactly, and a
 * refresh driven by the bundle must compute the same floors, roofs, PCR and futures reading as one
 * driven by NSE. No network: fetch and Redis are faked.
 */
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

for (const k of [
  "UPSTASH_REDIS_REST_URL", "KV_REST_API_URL", "REDIS_REST_URL", "UPSTASH_REDIS_URL",
  "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_TOKEN", "REDIS_REST_TOKEN", "UPSTASH_REDIS_TOKEN",
  "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "POLL_PUSH_FRESH_SEC", "POLL_MIN_INTERVAL_SEC",
]) delete process.env[k];
const FAKE_REDIS = "https://fake-redis.invalid";
process.env.UPSTASH_REDIS_REST_URL = FAKE_REDIS;
process.env.UPSTASH_REDIS_REST_TOKEN = "fake-token";

const {
  convertUpstoxBundle, isoToNseExpiry, detectOiUnit, detectIvScale, nseTimestamp,
  isFreshPushedSnapshot, getPushFreshSec, PUSH_SOURCE,
} = await import("../src/upstoxBundle.js");
const mod = await import("../api/nifty-oi.js");
const { createPollHandler } = await import("../api/poll.js");

const FIX = JSON.parse(fs.readFileSync(new URL("./fixtures/upstox-bundle-2026-12-04.json", import.meta.url), "utf8"));
const NOW = FIX.nowMs; // 04-Dec-2026 10:38:10 IST
const clone = (o) => JSON.parse(JSON.stringify(o));

// ── converter ──

test("isoToNseExpiry / nseTimestamp give NSE's exact formats", () => {
  assert.equal(isoToNseExpiry("2026-12-08"), "08-Dec-2026");
  assert.equal(isoToNseExpiry("2027-01-25"), "25-Jan-2027");
  assert.equal(isoToNseExpiry("2026-13-01"), null);
  assert.equal(isoToNseExpiry("08-Dec-2026"), null);
  assert.equal(nseTimestamp(Date.parse("2026-12-04T10:37:42+05:30")), "04-Dec-2026 10:37:42");
  assert.equal(nseTimestamp(Date.parse("2026-12-04T23:59:59+05:30")), "04-Dec-2026 23:59:59");
});

test("OI unit is detected from the data, not assumed", () => {
  const shares = Array.from({ length: 30 }, (_, i) => (i + 1) * 65 * 37);
  const contracts = Array.from({ length: 30 }, (_, i) => 1000 + i * 7);
  assert.equal(detectOiUnit(shares, 65), "shares");
  assert.equal(detectOiUnit(contracts, 65), "contracts");
  assert.equal(detectOiUnit(shares.slice(0, 5), 65), "unknown", "too few samples");
  assert.equal(detectOiUnit([...shares, ...contracts.slice(0, 10)], 65), "unknown", "mixed 75/25");
  assert.equal(detectOiUnit([...shares, 1001, 1002], 65), "shares", "a few old-lot positions do not hide the unit");
  assert.equal(detectIvScale([0.12, 0.15, 0.2]), 100);
  assert.equal(detectIvScale([12.1, 15.3, 20]), 1);
  assert.equal(detectIvScale([]), 1);
});

test("converter reproduces NSE's own chain numbers exactly (all four expiries)", () => {
  const r = convertUpstoxBundle(FIX.upstox, { nowMs: NOW });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.meta.unit, "shares");
  assert.equal(r.meta.divisor, 65);
  assert.equal(r.meta.ivScale, 1);
  assert.deepEqual(r.bundle.expiryDates, FIX.nse.expiryDates.filter((e) => new Date(e) >= new Date("04-Dec-2026")));
  for (const [expiry, want] of Object.entries(FIX.nse.chains)) {
    const got = r.bundle.chains[expiry];
    assert.ok(got, `chain ${expiry}`);
    assert.equal(got.records.timestamp, "04-Dec-2026 10:37:42");
    assert.equal(got.records.data.length, want.rows.length, expiry);
    for (const w of want.rows) {
      const g = got.records.data.find((x) => x.strikePrice === w.strikePrice);
      for (const side of ["CE", "PE"]) {
        for (const f of ["openInterest", "changeinOpenInterest", "lastPrice"]) {
          const gv = g[side][f] ?? 0;
          const wv = w[side][f] ?? 0;
          assert.ok(Math.abs(gv - wv) < 1e-6, `${expiry} ${w.strikePrice} ${side}.${f}: ${gv} vs ${wv}`);
        }
        if (w[side].impliedVolatility > 0) assert.equal(g[side].impliedVolatility, w[side].impliedVolatility, `${expiry} ${w.strikePrice} ${side} IV`);
      }
    }
    const sum = (side) => want.rows.reduce((s, x) => s + (x[side].openInterest || 0), 0);
    assert.ok(Math.abs(got.filtered.CE.totOI - sum("CE")) < 1e-6);
    assert.ok(Math.abs(got.filtered.PE.totOI - sum("PE")) < 1e-6);
  }
  // The near chain's spot is the index price (what NSE's records.underlyingValue is).
  assert.equal(r.bundle.chains["08-Dec-2026"].records.underlyingValue, 25715.85);
});

test("converter futures and index rows match NSE's fields", () => {
  const r = convertUpstoxBundle(FIX.upstox, { nowMs: NOW });
  const fut = r.bundle.futures.data;
  assert.deepEqual(fut.map((f) => f.expiryDate), ["29-Dec-2026", "25-Jan-2027", "23-Feb-2027"]);
  for (const w of FIX.nse.futures) {
    const g = fut.find((f) => f.expiryDate === w.expiryDate);
    assert.equal(g.lastPrice, w.lastPrice);
    assert.equal(g.openInterest, w.openInterest);
    assert.equal(g.change, w.change);
    assert.equal(g.identifier, w.identifier);
    assert.equal(g.underlying, "NIFTY");
    assert.equal(g.instrumentType, "FUTIDX");
    assert.ok(Math.abs(g.pChange - w.pChange) < 0.011, `${w.expiryDate} pChange ${g.pChange} vs ${w.pChange}`);
  }
  const idx = r.bundle.allIndices.data[0];
  const n = FIX.nse.allIndices[0];
  assert.deepEqual(idx, { index: "NIFTY 50", open: n.open, high: n.high, low: n.low, last: n.last });
  assert.notEqual(idx.last, FIX.upstox.index.ohlc.close, "last is the live price, never the previous close");
});

test("converter accepts contract-unit OI and fractional IV as well", () => {
  const raw = clone(FIX.upstox);
  for (const rows of Object.values(raw.chains)) {
    for (const r of rows) {
      for (const leg of [r.call_options, r.put_options]) {
        if (leg.market_data.oi !== undefined) { leg.market_data.oi /= 65; leg.market_data.prev_oi /= 65; }
        if (leg.option_greeks.iv) leg.option_greeks.iv /= 100;
      }
    }
  }
  for (const f of raw.futures) f.quote.oi /= 65;
  const r = convertUpstoxBundle(raw, { nowMs: NOW });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.meta.unit, "contracts");
  assert.equal(r.meta.ivScale, 100);
  const row = r.bundle.chains["08-Dec-2026"].records.data.find((x) => x.strikePrice === 25700);
  assert.equal(row.CE.openInterest, 192346);
  assert.equal(row.CE.impliedVolatility, 16.45);
  assert.equal(r.bundle.futures.data[0].openInterest, 190071);
});

test("converter rejects stale, future, other-day, thin or incomplete bundles with a reason", () => {
  const bad = (mut, nowMs = NOW) => { const raw = clone(FIX.upstox); mut(raw); return convertUpstoxBundle(raw, { nowMs }); };
  assert.match(bad(() => {}, NOW + 200_000).error, /s old/);
  assert.match(bad((r) => { r.fetchedAt = "2026-12-04T10:40:42+05:30"; }).error, /future/);
  assert.match(bad(() => {}, Date.parse("2026-12-05T00:00:30+05:30")).error, /old|another IST day/);
  assert.match(bad((r) => { r.v = 2; }).error, /version/);
  assert.match(bad((r) => { r.chains["2026-12-08"] = r.chains["2026-12-08"].slice(0, 3); }).error, /rows/);
  assert.match(bad((r) => { r.futures = []; }).error, /futures/);
  assert.match(bad((r) => { r.lotSize = 0; }).error, /lotSize/);
  assert.match(bad((r) => { r.index = null; for (const x of r.chains["2026-12-08"]) x.underlying_spot_price = 0; }).error, /spot/);
  assert.match(bad((r) => { for (const x of r.chains["2026-12-08"]) { x.call_options.market_data.oi += 1; x.put_options.market_data.oi += 1; } }).error, /shares or contracts/);
  assert.equal(convertUpstoxBundle(null, { nowMs: NOW }).ok, false);
  // An expired expiry is dropped, so near is the first expiry from today on.
  const r = bad((x) => { x.expiries.unshift("2026-12-01"); });
  assert.equal(r.ok, true);
  assert.equal(r.bundle.expiryDates[0], "08-Dec-2026");
});

test("pushed-snapshot freshness: source must be vm-push and younger than POLL_PUSH_FRESH_SEC", () => {
  assert.equal(getPushFreshSec({}), 90);
  assert.equal(getPushFreshSec({ POLL_PUSH_FRESH_SEC: "120" }), 120);
  assert.equal(isFreshPushedSnapshot({ snapshotSource: PUSH_SOURCE, snapshotAt: NOW - 60_000 }, NOW, {}), true);
  assert.equal(isFreshPushedSnapshot({ snapshotSource: PUSH_SOURCE, snapshotAt: NOW - 95_000 }, NOW, {}), false);
  assert.equal(isFreshPushedSnapshot({ snapshotSource: "poller", snapshotAt: NOW - 5_000 }, NOW, {}), false);
  assert.equal(isFreshPushedSnapshot(null, NOW, {}), false);
});

// ── the refresh core, driven by NSE vs by the pushed bundle ──

function v3Of(chain) {
  const rows = chain.rows;
  const tot = (s) => rows.reduce((a, r) => a + (r[s].openInterest || 0), 0);
  return { records: { underlyingValue: chain.underlyingValue, timestamp: chain.timestamp, data: rows }, filtered: { data: rows, CE: { totOI: tot("CE") }, PE: { totOI: tot("PE") } } };
}

function makeFetch({ nse = true, redis = {} } = {}) {
  const writes = {};
  const nseCalls = [];
  const fn = async (url, init = {}) => {
    const u = String(url);
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
    if (u.startsWith(FAKE_REDIS)) {
      const m = u.match(/\/set\/([^?]+)/);
      if (m) { writes[decodeURIComponent(m[1])] = init.body; return json({ result: "OK" }); }
      let cmd = null;
      try { cmd = JSON.parse(init.body || "null"); } catch { cmd = null; }
      if (Array.isArray(cmd) && cmd[0] === "GET" && cmd[1] in redis) return json({ result: JSON.stringify(redis[cmd[1]]) });
      return json({ result: null });
    }
    if (u.includes("nseindia")) {
      nseCalls.push(u);
      if (!nse) return new Response("blocked", { status: 403 });
      if (u.endsWith("/option-chain")) return new Response("ok", { status: 200, headers: { "set-cookie": "nsit=abc; Path=/" } });
      if (u.includes("option-chain-contract-info")) return json({ expiryDates: FIX.nse.expiryDates });
      if (u.includes("option-chain-v3")) {
        const e = decodeURIComponent(u.match(/expiry=([^&]+)/)[1]);
        return FIX.nse.chains[e] ? json(v3Of(FIX.nse.chains[e])) : json({}, 404);
      }
      if (u.includes("liveEquity-derivatives")) return json({ data: FIX.nse.futures });
      if (u.includes("allIndices")) return json({ data: FIX.nse.allIndices });
    }
    return json({ result: null });
  };
  return { fn, writes, nseCalls };
}

async function runRefresh(fetchOpts, opts) {
  const realFetch = globalThis.fetch;
  const f = makeFetch(fetchOpts);
  globalThis.fetch = f.fn;
  mock.timers.enable({ apis: ["Date"], now: NOW });
  mod.__resetSessionStateForTests();
  mod.__setSwingCaptureForTests(async () => ({ status: "SKIPPED_IN_TEST" }));
  mod.__setPrevCloseLoaderForTests(async () => null);
  try {
    const r = await mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, deadlineMs: Date.now() + 12000, ...opts });
    return { r, ...f };
  } finally {
    mod.__setSwingCaptureForTests(null);
    mod.__setPrevCloseLoaderForTests(null);
    mock.timers.reset();
    globalThis.fetch = realFetch;
    mod.__resetSessionStateForTests();
  }
}

test("refresh from the pushed bundle makes no NSE call and matches the NSE-driven refresh", async () => {
  const viaNse = await runRefresh({ nse: true }, { source: "poller" });
  assert.equal(viaNse.r.ok, true, viaNse.r.error);
  const conv = convertUpstoxBundle(FIX.upstox, { nowMs: NOW });
  const viaPush = await runRefresh({ nse: false }, { source: PUSH_SOURCE, nseBundle: conv.bundle });
  assert.equal(viaPush.r.ok, true, viaPush.r.error);
  assert.deepEqual(viaPush.nseCalls, [], "no NSE request when a bundle is pushed");

  const a = viaNse.r.payload;
  const b = viaPush.r.payload;
  for (const f of ["spotPrice", "expiryDate", "floor", "roof", "pcr", "deltaPcr", "totalPutWriting", "totalCallWriting"]) {
    assert.deepEqual(b[f], a[f], f);
  }
  assert.deepEqual(b.strikes, a.strikes, "per-strike table");
  for (const f of ["lastPrice", "nearOI", "nextOI", "combinedOI", "expiryDate", "contract", "quadrant"]) {
    assert.deepEqual(b.futures?.[f], a.futures?.[f], `futures.${f}`);
  }
  // Basis: the NSE futures row carried a spot from a slightly different moment (25724.05); the push
  // uses the one index spot for everything, so basis = futures - that spot.
  assert.ok(Math.abs(b.futures.rawBasis - (25835 - 25715.85)) < 0.01, `rawBasis ${b.futures.rawBasis}`);
  assert.equal(b.spotPrice, 25715.85);
  assert.equal(b.expiryDate, "08-Dec-2026");
  assert.equal(b.futures.combinedOI, 190071 + 16925);

  const flow = JSON.parse(viaPush.writes["nifty:flow:latest"]);
  assert.equal(flow.snapshotSource, PUSH_SOURCE);
  assert.equal(flow.snapshotAt, NOW);
});

test("refresh from a bundle missing the target chain fails with a clear error (no NSE fallback inside)", async () => {
  const conv = convertUpstoxBundle(FIX.upstox, { nowMs: NOW });
  const bundle = { ...conv.bundle, chains: { ...conv.bundle.chains } };
  delete bundle.chains["08-Dec-2026"];
  const { r, nseCalls } = await runRefresh({ nse: false }, { source: PUSH_SOURCE, nseBundle: bundle });
  assert.equal(r.ok, false);
  assert.match(r.error, /pushed bundle has no chain for 08-Dec-2026/);
  assert.deepEqual(nseCalls, []);
});

// ── /api/poll ──

const SECRET = "push-test-secret";
function pollCase(overrides, fn) {
  return async () => {
    const prev = process.env.TV_WEBHOOK_SECRET;
    process.env.TV_WEBHOOK_SECRET = SECRET;
    const state = { refreshCalls: [], records: [], heartbeats: [], flowSnapshot: null };
    const deps = {
      now: () => NOW,
      getMarketSessionInfo: () => ({ isLiveMarket: true }),
      refresh: async (opts) => { state.refreshCalls.push(opts); return { ok: true, snapshotAt: opts.now, ticks: 84, payload: { spotPrice: 25715.85 } }; },
      getFlowSnapshot: async () => state.flowSnapshot,
      setHeartbeat: async (v) => { state.heartbeats.push(v); return true; },
      setNx: async () => true, del: async () => 0, sendText: async () => true, qstashKeys: () => [],
      pushEvent: async (key, v) => { state.records.push(v); },
      setSourceStatus: async () => {},
      env: {},
      ...overrides,
    };
    try { await fn(createPollHandler(deps), state); } finally {
      if (prev === undefined) delete process.env.TV_WEBHOOK_SECRET; else process.env.TV_WEBHOOK_SECRET = prev;
    }
  };
}
async function callPoll(handler, { headers = {}, body } = {}) {
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, setHeader() { return this; }, json(d) { this.body = d; return this; } };
  await handler({ method: "POST", headers, body, query: {} }, res);
  return res;
}
const PUSH_HEADERS = { "x-webhook-secret": SECRET, "x-poll-source": "vm-push", "content-type": "application/json" };
const istMin = (ms) => Math.floor(((ms + 330 * 60000) % 86400000) / 60000);
const tick = (m) => ({ minutes: m, time: `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}` });

test("poll: a pushed bundle is converted and refreshed as vm-push, never skipped as fresh", pollCase({}, async (handler, state) => {
  // Even with a 2 s old snapshot holding this minute's tick, a push always computes.
  state.flowSnapshot = { snapshotAt: NOW - 2000, snapshotSource: "poller", intradayTimeline: [tick(istMin(NOW))] };
  const res = await callPoll(handler, { headers: PUSH_HEADERS, body: { upstox: FIX.upstox } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, "LIVE_POLL_SUCCESS");
  assert.equal(res.body.pushed.unit, "shares");
  assert.equal(state.refreshCalls.length, 1);
  assert.equal(state.refreshCalls[0].source, PUSH_SOURCE);
  assert.ok(state.refreshCalls[0].nseBundle.chains["08-Dec-2026"]);
  assert.equal(state.records[0].source, "vm-push", "bookkept under its own source");
  assert.equal(state.heartbeats.length, 1);
}));

test("poll: a push that asks for the live-stream payload gets the slim snapshot back", pollCase({
  refresh: async (opts) => ({ ok: true, snapshotAt: opts.now, ticks: 2, payload: { spotPrice: 25715.85, intradayTimeline: [{ minutes: 600 }, { minutes: 601 }] } }),
}, async (handler) => {
  const res = await callPoll(handler, { headers: { ...PUSH_HEADERS, "x-stream-payload": "1" }, body: { upstox: FIX.upstox } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, "LIVE_POLL_SUCCESS");
  assert.deepEqual(res.body.stream.snapshot, { spotPrice: 25715.85 });
  assert.deepEqual(res.body.stream.ticks.map((t) => t.minutes), [600, 601]);
}));

test("poll: a push gets the Turn Tracker's reading of that push back (`turn`), nobody else does", pollCase({
  refresh: async (opts) => ({ ok: true, snapshotAt: opts.now, ticks: 2, payload: {
    spotPrice: 25715.85, futures: { expiryDate: "29-Dec-2026" },
    turnTracker: { status: "OK", stage: "LIKELY_TURN", direction: "BEARISH", current: { time: "10:00", minutes: 600, price: 25338.4 }, reference: { kind: "high", time: "09:52", minutes: 592, price: 25414 }, stop: { level: 25424 } },
  } }),
}, async (handler) => {
  const res = await callPoll(handler, { headers: PUSH_HEADERS, body: { upstox: FIX.upstox } });
  assert.equal(res.body.status, "LIVE_POLL_SUCCESS", JSON.stringify(res.body));
  assert.deepEqual([res.body.turn.stage, res.body.turn.direction, res.body.turn.now.price, res.body.turn.extreme.minutes, res.body.turn.stop, res.body.turn.futuresExpiry],
    ["LIKELY_TURN", "BEARISH", 25338.4, 592, 25424, "29-Dec-2026"]);
  assert.equal(res.body.turn.at, new Date(NOW).toISOString());
  const poll = await callPoll(handler, { headers: { ...PUSH_HEADERS } });
  assert.equal(poll.body.status, "LIVE_POLL_SUCCESS");
  assert.equal("turn" in poll.body, false, "a poll without a push gets no turn field");
}));

test("poll: without the stream header a push answers exactly as before (no stream field)", pollCase({}, async (handler) => {
  const res = await callPoll(handler, { headers: PUSH_HEADERS, body: { upstox: FIX.upstox } });
  assert.equal(res.body.status, "LIVE_POLL_SUCCESS");
  assert.equal("stream" in res.body, false);
}));

test("poll: a bad push is rejected with 422 and a reason, without a refresh", pollCase({}, async (handler, state) => {
  const raw = clone(FIX.upstox);
  raw.futures = [];
  const res = await callPoll(handler, { headers: PUSH_HEADERS, body: { upstox: raw } });
  assert.equal(res.statusCode, 422);
  assert.equal(res.body.status, "PUSH_REJECTED");
  assert.match(res.body.error, /futures/);
  assert.equal(state.refreshCalls.length, 0);
  assert.equal(state.records[0].status, "PUSH_REJECTED");
}));

test("poll: a push needs the secret (a QStash-style or anonymous body push is not accepted)", pollCase({}, async (handler, state) => {
  const res = await callPoll(handler, { headers: { "x-poll-source": "vm-push" }, body: { upstox: FIX.upstox } });
  assert.ok(res.statusCode === 401 || res.statusCode === 503);
  assert.equal(state.refreshCalls.length, 0);
}));

test("poll: an empty poll is quiet while the VM push is fresh, and falls back to NSE once it is stale", pollCase({}, async (handler, state) => {
  const m = istMin(NOW);
  // Push 50 s ago holding the previous minute's tick: covered, no NSE call.
  state.flowSnapshot = { snapshotAt: NOW - 50_000, snapshotSource: PUSH_SOURCE, intradayTimeline: [tick(m - 1)] };
  let res = await callPoll(handler, { headers: { "x-webhook-secret": SECRET, "x-poll-source": "vm" } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, "FRESH_ENOUGH");
  assert.equal(res.body.coveredByPush, true);
  assert.equal(state.refreshCalls.length, 0);
  // Push 100 s old: stale (default 90 s), so the poller tries NSE as before.
  state.flowSnapshot = { snapshotAt: NOW - 100_000, snapshotSource: PUSH_SOURCE, intradayTimeline: [tick(m - 2)] };
  res = await callPoll(handler, { headers: { "x-webhook-secret": SECRET, "x-poll-source": "vm" } });
  assert.equal(res.body.status, "LIVE_POLL_SUCCESS");
  assert.equal(state.refreshCalls.length, 1);
  assert.equal(state.refreshCalls[0].source, "poller");
  assert.equal(state.refreshCalls[0].nseBundle, undefined);
  // A snapshot from another writer never counts as a push.
  state.flowSnapshot = { snapshotAt: NOW - 50_000, snapshotSource: "poller", intradayTimeline: [tick(m - 1)] };
  res = await callPoll(handler, { headers: { "x-webhook-secret": SECRET, "x-poll-source": "vm" } });
  assert.equal(res.body.status, "LIVE_POLL_SUCCESS");
}));

test("poll: a failed push refresh is reported as PUSH_FAILED, not NSE_FETCH_FAILED", pollCase({
  refresh: async () => ({ ok: false, stage: "nse", error: "pushed bundle has no chain for 08-Dec-2026" }),
}, async (handler, state) => {
  const res = await callPoll(handler, { headers: PUSH_HEADERS, body: { upstox: FIX.upstox } });
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.status, "PUSH_FAILED");
  assert.equal(state.records[0].status, "PUSH_FAILED");
}));

// ── browser view ──

test("browser view serves a fresh VM-pushed snapshot without calling NSE; a stale one still tries NSE", async () => {
  const realFetch = globalThis.fetch;
  const mkRes = () => ({ statusCode: 200, body: null, setHeader() { return this; }, status(c) { this.statusCode = c; return this; }, json(d) { this.body = d; return this; }, end() { return this; } });
  mock.timers.enable({ apis: ["Date"], now: NOW });
  try {
    const fresh = { snapshotAt: NOW - 30_000, snapshotSource: PUSH_SOURCE, isLive: true, spotPrice: 25715.85, floor: 25500, roof: 26000, timestamp: "04-Dec-2026 10:37:42" };
    let f = makeFetch({ nse: false, redis: { "nifty:flow:latest": fresh } });
    globalThis.fetch = f.fn;
    mod.__resetSessionStateForTests();
    let res = mkRes();
    await mod.default({ method: "GET", query: {}, headers: { "user-agent": "Mozilla/5.0" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.snapshotSource, PUSH_SOURCE);
    assert.equal(res.body.spotPrice, 25715.85);
    assert.deepEqual(f.nseCalls, []);

    f = makeFetch({ nse: false, redis: { "nifty:flow:latest": { ...fresh, snapshotAt: NOW - 200_000 } } });
    globalThis.fetch = f.fn;
    mod.__resetSessionStateForTests();
    res = mkRes();
    await mod.default({ method: "GET", query: {}, headers: { "user-agent": "Mozilla/5.0" } }, res);
    assert.ok(f.nseCalls.length > 0, "stale push: NSE is tried as before");
  } finally {
    mock.timers.reset();
    globalThis.fetch = realFetch;
    mod.__resetSessionStateForTests();
  }
});

// ── review 4-Dec fixes ──

test("missing (null) OI fields are never read as 0: one gap drops that leg's change, a broad gap rejects", () => {
  const conv = (mut, nowMs = NOW) => { const raw = clone(FIX.upstox); mut(raw); return convertUpstoxBundle(raw, { nowMs }); };
  // One strike near spot without prev_oi: accepted, and that leg carries no OI change (not "all OI written today").
  const one = conv((r) => { const row = r.chains["2026-12-08"].find((x) => x.strike_price === 25700); row.put_options.market_data.prev_oi = null; });
  assert.equal(one.ok, true, one.error);
  const leg = one.bundle.chains["08-Dec-2026"].records.data.find((x) => x.strikePrice === 25700).PE;
  assert.equal(leg.changeinOpenInterest, undefined);
  assert.ok(leg.openInterest > 0);
  // Every prev_oi missing: rejected.
  assert.match(conv((r) => { for (const x of r.chains["2026-12-08"]) { x.call_options.market_data.prev_oi = null; x.put_options.market_data.prev_oi = null; } }).error, /previous-day OI/);
  // Every OI missing: rejected.
  assert.match(conv((r) => { for (const x of r.chains["2026-12-08"]) { x.call_options.market_data.oi = null; x.put_options.market_data.oi = null; } }).error, /no OI|shares or contracts/);
  // Near or next future without OI: rejected (combined OI would collapse). A far one is just dropped.
  assert.match(conv((r) => { r.futures[0].quote.oi = null; }).error, /2026-12-29 quote has no OI/);
  assert.match(conv((r) => { r.futures[1].quote.oi = null; }).error, /2027-01-25 quote has no OI/);
  const far = conv((r) => { r.futures[2].quote.oi = null; });
  assert.equal(far.ok, true);
  assert.equal(far.bundle.futures.data.length, 2);
  // A missing net_change leaves change / pChange out, never a 0 (flat-day) reading.
  const noChg = conv((r) => { r.futures[0].quote.net_change = null; });
  assert.equal(noChg.bundle.futures.data[0].change, undefined);
  assert.equal(noChg.bundle.futures.data[0].pChange, undefined);
});

test("records.timestamp is the index quote's exchange time, and unknown near the close without one", () => {
  const conv = (mut, nowMs = NOW) => { const raw = clone(FIX.upstox); mut(raw); return convertUpstoxBundle(raw, { nowMs }); };
  const t = Date.parse("2026-12-04T10:37:30+05:30");
  const withTime = conv((r) => { r.index.last_trade_time = String(t); });
  assert.equal(withTime.bundle.chains["08-Dec-2026"].records.timestamp, "04-Dec-2026 10:37:30");
  // Never later than the fetch.
  const ahead = conv((r) => { r.index.last_trade_time = String(Date.parse("2026-12-04T10:39:00+05:30")); });
  assert.equal(ahead.bundle.chains["08-Dec-2026"].records.timestamp, "04-Dec-2026 10:37:42");
  // No quote time mid-session: the fetch time, as before.
  assert.equal(conv(() => {}).bundle.chains["08-Dec-2026"].records.timestamp, "04-Dec-2026 10:37:42");
  // No quote time at 15:35: null, so the EOD row cannot be finalised on VM wall clock.
  const lateNow = Date.parse("2026-12-04T15:35:20+05:30");
  const late = conv((r) => { r.fetchedAt = "2026-12-04T15:35:05+05:30"; }, lateNow);
  assert.equal(late.ok, true, late.error);
  assert.equal(late.bundle.chains["08-Dec-2026"].records.timestamp, null);
  // With a quote time at the close print, it is that time.
  const closePrint = conv((r) => { r.fetchedAt = "2026-12-04T15:35:05+05:30"; r.index.last_trade_time = String(Date.parse("2026-12-04T15:30:59+05:30")); }, lateNow);
  assert.equal(closePrint.bundle.chains["08-Dec-2026"].records.timestamp, "04-Dec-2026 15:30:59");
});

test("poll: the session's first minute waits for the VM push instead of a doomed NSE call", pollCase({
  now: () => Date.parse("2026-12-04T09:15:05+05:30"),
}, async (handler, state) => {
  const yesterday = Date.parse("2026-12-03T15:40:20+05:30");
  state.flowSnapshot = { snapshotAt: yesterday, snapshotSource: PUSH_SOURCE, intradayTimeline: [tick(940)] };
  let res = await callPoll(handler, { headers: { "x-webhook-secret": SECRET, "x-poll-source": "vm" } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, "AWAITING_PUSH");
  assert.equal(state.refreshCalls.length, 0);
  // Not a push-fed scanner (yesterday's snapshot came from NSE): try NSE as before.
  state.flowSnapshot = { snapshotAt: yesterday, snapshotSource: "poller", intradayTimeline: [tick(940)] };
  res = await callPoll(handler, { headers: { "x-webhook-secret": SECRET, "x-poll-source": "vm" } });
  assert.equal(res.body.status, "LIVE_POLL_SUCCESS");
  assert.equal(state.refreshCalls.length, 1);
}));

test("browser default view serves the fresh push on an expiry-day afternoon too (no stale expiry list)", async () => {
  const realFetch = globalThis.fetch;
  const mkRes = () => ({ statusCode: 200, body: null, setHeader() { return this; }, status(c) { this.statusCode = c; return this; }, json(d) { this.body = d; return this; }, end() { return this; } });
  const thuAfternoon = Date.parse("2026-12-10T14:30:00+05:30"); // a Thursday, not an expiry
  mock.timers.enable({ apis: ["Date"], now: thuAfternoon });
  try {
    const fresh = { snapshotAt: thuAfternoon - 30_000, snapshotSource: PUSH_SOURCE, isLive: true, spotPrice: 25800, timestamp: "10-Dec-2026 14:29:42" };
    const f = makeFetch({ nse: false, redis: { "nifty:flow:latest": fresh } });
    globalThis.fetch = f.fn;
    mod.__resetSessionStateForTests();
    const res = mkRes();
    await mod.default({ method: "GET", query: {}, headers: { "user-agent": "Mozilla/5.0" } }, res);
    assert.equal(res.body.snapshotSource, PUSH_SOURCE);
    assert.deepEqual(f.nseCalls, []);
  } finally {
    mock.timers.reset();
    globalThis.fetch = realFetch;
    mod.__resetSessionStateForTests();
  }
});

test("weekly and monthly pivots pass through for the day view; a bad block never costs the push", () => {
  const conv = (pivots) => { const raw = clone(FIX.upstox); if (pivots !== undefined) raw.pivots = pivots; return convertUpstoxBundle(raw, { nowMs: NOW }); };
  const { high, low, last } = conv().bundle.allIndices.data[0];
  assert.equal("pivots" in conv().bundle, false);
  const got = conv({ date: "2026-12-04", week: { p: last }, month: { p: high * 1.01, hi: high * 1.005, lo: low } }).bundle.pivots;
  assert.deepEqual([got.date, got.week.tested, got.month.tested], ["2026-12-04", true, false]);
  for (const bad of [null, 5, "x", [], { date: "2026-12-04" }, { date: "2026-12-04", week: null, month: { p: {} } }]) {
    const r = conv(bad);
    assert.equal(r.ok, true);
    assert.equal("pivots" in r.bundle, false);
  }
});
