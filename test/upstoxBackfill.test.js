/**
 * Backfill of missed minutes from Upstox 1-minute candles (4-Dec-2026): src/upstoxBackfill.js,
 * computeBackfillTicks / ingestUpstoxBackfill (api/nifty-oi.js), the lowest-priority merge in
 * syncRedisHistory, and the authenticated, side-effect-free /api/poll entry.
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
// These tests read and write the old whole-array keys; the hash path is covered by timelineStore.test.js.
process.env.TIMELINE_STORE = "both";

const { convertUpstoxBackfill } = await import("../src/upstoxBackfill.js");
const { convertUpstoxBundle, PUSH_SOURCE } = await import("../src/upstoxBundle.js");
const mod = await import("../api/nifty-oi.js");
const { createPollHandler } = await import("../api/poll.js");

const FIX = JSON.parse(fs.readFileSync(new URL("./fixtures/upstox-bundle-2026-12-04.json", import.meta.url), "utf8"));
const NOW = FIX.nowMs; // 04-Dec-2026 10:38:10 IST → minute 638
const NOW_MIN = 638;
const clone = (o) => JSON.parse(JSON.stringify(o));
const DATE_KEY = "4-12-2026";

/**
 * A backfill whose every series is flat from 09:15 at the fixture's 10:37 values, so any rebuilt
 * minute must reproduce NSE's own corridor figures for that snapshot.
 */
function flatBackfill({ from = 555, to = NOW_MIN - 1 } = {}) {
  const u = FIX.upstox;
  const mins = [];
  for (let m = from; m <= to; m++) mins.push(m);
  const strikes = u.chains["2026-12-08"].map((r) => ({
    strike: r.strike_price,
    ce: { prevOi: r.call_options.market_data.prev_oi, oi: mins.map((m) => [m, r.call_options.market_data.oi]) },
    pe: { prevOi: r.put_options.market_data.prev_oi, oi: mins.map((m) => [m, r.put_options.market_data.oi]) },
  }));
  return {
    v: 1,
    date: "2026-12-04",
    fetchedAt: "2026-12-04T10:38:00+05:30",
    lotSize: 65,
    expiry: "2026-12-08",
    fromMin: from,
    toMin: to,
    index: mins.map((m) => [m, u.index.last_price]),
    strikes,
    futures: u.futures.slice(0, 2).map((f) => ({
      expiry: f.expiry,
      lotSize: 65,
      prevClose: f.quote.last_price - f.quote.net_change,
      candles: mins.map((m) => [m, f.quote.last_price, f.quote.oi, 65 * 10]),
    })),
  };
}

// ── converter ──

test("backfill converter: NSE shapes per minute, unit detected, as-of = last CLOSED candle", () => {
  const raw = flatBackfill();
  // One strike's put OI jumps in the 10:00 candle (minute 600): minute 600 still reads the old value,
  // 601 the new one (the 10:00 candle has only closed by 10:01:00).
  const s = raw.strikes.find((x) => x.strike === 25700);
  const before = s.pe.oi[0][1];
  s.pe.oi = s.pe.oi.map(([m, v]) => [m, m >= 600 ? v + 650 * 65 : v]);
  const r = convertUpstoxBackfill(raw, { nowMs: NOW });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.meta.unit, "shares");
  assert.equal(r.minutes[0].minutes, 555);
  assert.equal(r.minutes.at(-1).minutes, NOW_MIN - 1);
  const pe = (m) => r.minutes.find((x) => x.minutes === m).records.find((x) => x.strikePrice === 25700).PE;
  assert.equal(pe(600).openInterest, before / 65);
  assert.equal(pe(601).openInterest, before / 65 + 650);
  // Futures rows: near + next, contracts, change vs previous close, cumulative volume.
  const f = r.minutes.find((x) => x.minutes === 600).futures.data;
  assert.equal(f.length, 2);
  assert.equal(f[0].expiryDate, "29-Dec-2026");
  assert.equal(f[0].openInterest, 190071);
  assert.equal(f[0].change, 45.7);
  assert.equal(f[0].totalTradedVolume, (600 - 555) * 10); // candles 09:15..09:59 closed, 10 lots each
});

test("backfill converter: a strike with no trade yet keeps its previous-day OI (no change); rejects bad input", () => {
  const raw = flatBackfill();
  const s = raw.strikes.find((x) => x.strike === 25500);
  s.ce.oi = [];
  const r = convertUpstoxBackfill(raw, { nowMs: NOW });
  const ce = r.minutes[10].records.find((x) => x.strikePrice === 25500).CE;
  assert.equal(ce.changeinOpenInterest, 0);
  assert.equal(ce.openInterest, s.ce.prevOi / 65);

  const bad = (mut) => { const x = flatBackfill(); mut(x); return convertUpstoxBackfill(x, { nowMs: NOW }); };
  assert.match(bad((x) => { x.date = "2026-12-03"; }).error, /not today/);
  assert.match(bad((x) => { x.v = 2; }).error, /version/);
  assert.match(bad((x) => { x.strikes = x.strikes.slice(0, 3); }).error, /strikes/);
  assert.match(bad((x) => { x.futures = x.futures.slice(0, 1); }).error, /near and next/);
  assert.match(bad((x) => { x.index = []; }).error, /index/);
  assert.match(bad((x) => { for (const st of x.strikes) { st.ce.prevOi = 0; st.pe.prevOi = 0; st.ce.oi = []; st.pe.oi = []; } }).error, /shares or contracts/);
  // Never a minute at or after "now" (the live path owns it).
  const late = bad((x) => { x.toMin = 900; });
  assert.equal(late.minutes.at(-1).minutes, NOW_MIN - 1);
});

// ── tick computation ──

test("a rebuilt minute reproduces the live corridor figures and the futures fields", () => {
  const conv = convertUpstoxBackfill(flatBackfill(), { nowMs: NOW });
  const { ticks, anchor } = mod.computeBackfillTicks(conv.minutes, { mode: "day" });
  assert.equal(ticks.length, conv.minutes.length);
  // The live refresh of the same data (pushed bundle) — the reference figures.
  const live = convertUpstoxBundle(FIX.upstox, { nowMs: NOW }).bundle.chains["08-Dec-2026"].records.data;
  const ref = mod.extractOptionChainMetrics(live, FIX.upstox.index.last_price);
  const t = ticks.at(-1);
  assert.equal(t.putWriting, ref.totPutWriting);
  assert.equal(t.callWriting, ref.totCallWriting);
  assert.equal(t.netDiff, ref.totPutWriting - ref.totCallWriting);
  assert.equal(t.floor, ref.floorStrike);
  assert.equal(t.roof, ref.roofStrike);
  assert.equal(t.spot, 25715.85);
  assert.equal(t.futPrice, 25835);
  assert.equal(t.futCombinedOI, 190071 + 16925);
  assert.equal(t.isLiveTick, false);
  assert.equal(t.backfilled, true);
  assert.equal(t.time, "10:37");
  assert.ok(t.futQuadrant, "a quadrant is assigned");
  // Session anchor from the rebuilt minutes themselves (the 09:15 one).
  assert.equal(anchor.minutes, 555);
});

// ── storage, merge, poll entry ──

function makeFetch(redis = {}) {
  const writes = {};
  const nseCalls = [];
  const fn = async (url, init = {}) => {
    const u = String(url);
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
    if (u.startsWith(FAKE_REDIS)) {
      const set = u.match(/\/set\/([^?]+)/);
      if (set) { writes[decodeURIComponent(set[1])] = init.body; return json({ result: "OK" }); }
      const get = u.match(/\/get\/([^?]+)/);
      if (get) { const k = decodeURIComponent(get[1]); return json({ result: k in redis ? JSON.stringify(redis[k]) : null }); }
      let cmd = null;
      try { cmd = JSON.parse(init.body || "null"); } catch { cmd = null; }
      if (Array.isArray(cmd) && cmd[0] === "SET") { writes[cmd[1]] = cmd[2]; return json({ result: "OK" }); }
      if (Array.isArray(cmd) && cmd[0] === "GET" && cmd[1] in redis) return json({ result: JSON.stringify(redis[cmd[1]]) });
      return json({ result: null });
    }
    if (u.includes("nseindia")) nseCalls.push(u);
    return new Response("blocked", { status: 403 });
  };
  return { fn, writes, nseCalls };
}

async function withEnv(redis, fn) {
  const realFetch = globalThis.fetch;
  const f = makeFetch(redis);
  globalThis.fetch = f.fn;
  mock.timers.enable({ apis: ["Date"], now: NOW });
  mod.__resetSessionStateForTests();
  mod.__setSwingCaptureForTests(async () => ({ status: "SKIPPED_IN_TEST" }));
  mod.__setPrevCloseLoaderForTests(async () => null);
  try {
    return await fn(f);
  } finally {
    mod.__setSwingCaptureForTests(null);
    mod.__setPrevCloseLoaderForTests(null);
    mock.timers.reset();
    globalThis.fetch = realFetch;
    mod.__resetSessionStateForTests();
  }
}

test("ingest stores the ticks in their own key and makes no NSE call", async () => {
  await withEnv({}, async (f) => {
    const out = await mod.ingestUpstoxBackfill(flatBackfill(), { nowMs: NOW });
    assert.equal(out.ok, true, out.error);
    assert.equal(out.status, "BACKFILL_STORED");
    assert.equal(out.from, "09:15");
    assert.equal(out.to, "10:37");
    assert.deepEqual(f.nseCalls, []);
    const stored = JSON.parse(f.writes[`nifty_timeline_backfill_${DATE_KEY}`]);
    assert.equal(stored.length, NOW_MIN - 555);
    assert.ok(stored.every((t) => t.backfilled === true && t.isLiveTick === false));
    assert.equal(Object.keys(f.writes).filter((k) => k.startsWith("nifty_timeline_v2_")).length, 0, "the live timeline key is not written");
  });
});

test("live refresh merges the backfill at the lowest priority: a real tick for the same minute wins", async () => {
  const conv = convertUpstoxBackfill(flatBackfill(), { nowMs: NOW });
  // Build the ticks on the fixture clock (4-Dec-2026), not the real one: date-dependent branches
  // (session kind, frozen spot) otherwise differ on weekends.
  mock.timers.enable({ apis: ["Date"], now: NOW });
  let ticks;
  try {
    ({ ticks } = mod.computeBackfillTicks(conv.minutes, { mode: "day" }));
  } finally {
    mock.timers.reset();
  }
  const liveTick = { ...ticks.find((t) => t.minutes === 600), backfilled: undefined, isLiveTick: true, putWriting: 123, spot: 25000 };
  delete liveTick.backfilled;
  const redis = {
    [`nifty_timeline_backfill_${DATE_KEY}`]: ticks,
    [`nifty_timeline_v2_${DATE_KEY}`]: [liveTick],
  };
  await withEnv(redis, async (f) => {
    const bundle = convertUpstoxBundle(FIX.upstox, { nowMs: NOW }).bundle;
    const r = await mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, deadlineMs: Date.now() + 12000, source: PUSH_SOURCE, nseBundle: bundle });
    assert.equal(r.ok, true, r.error);
    const tl = r.payload.intradayTimeline;
    assert.equal(tl[0].minutes, 555, "the morning is filled from 09:15");
    assert.equal(tl.find((t) => t.minutes === 600).putWriting, 123, "the real 10:00 tick wins");
    assert.equal(tl.find((t) => t.minutes === 600).backfilled, undefined);
    assert.equal(tl.find((t) => t.minutes === 601).backfilled, true);
    const last = tl.at(-1);
    assert.equal(last.minutes, NOW_MIN);
    assert.equal(last.isLiveTick, true);
    assert.equal(last.backfilled, undefined);
    assert.equal(tl.length, NOW_MIN - 555 + 1, "one tick per minute, no duplicates");
    // Parity: the live 10:38 tick and the rebuilt 10:37 tick read identical data with the same
    // session anchor, so every computed field must agree.
    const rebuilt = tl.find((t) => t.minutes === NOW_MIN - 1);
    for (const k of ["putWriting", "callWriting", "netDiff", "spot", "floor", "roof", "futPrice", "futCombinedOI", "futChgOI", "futBasis", "futQuadrant", "futQuadrantSource"]) {
      assert.deepEqual(rebuilt[k], last[k], k);
    }
  });
});

const SECRET = "backfill-test-secret";
async function callPoll(deps, { headers = {}, body, query = {} } = {}) {
  const prev = process.env.TV_WEBHOOK_SECRET;
  process.env.TV_WEBHOOK_SECRET = SECRET;
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, setHeader() { return this; }, json(d) { this.body = d; return this; } };
  try {
    const handler = createPollHandler({
      now: () => NOW,
      getMarketSessionInfo: () => ({ isLiveMarket: false, nextOpenDescription: "Monday" }),
      refresh: async () => { throw new Error("a backfill must never refresh"); },
      pushEvent: async () => {}, setSourceStatus: async () => {}, setNx: async () => true, del: async () => 0, sendText: async () => { throw new Error("no Telegram"); },
      qstashKeys: () => [], env: {},
      ...deps,
    });
    await handler({ method: "POST", headers, body, query }, res);
  } finally {
    if (prev === undefined) delete process.env.TV_WEBHOOK_SECRET; else process.env.TV_WEBHOOK_SECRET = prev;
  }
  return res;
}

test("poll: a backfill is stored without a refresh (also after the close) and needs the header secret", async () => {
  const seen = [];
  const ingestBackfill = async (raw, opts) => { seen.push({ raw, opts }); return { ok: true, status: "BACKFILL_STORED", ticks: 83 }; };
  let res = await callPoll({ ingestBackfill }, { headers: { "x-webhook-secret": SECRET, "x-poll-source": "vm-backfill" }, body: { upstoxBackfill: { v: 1 } } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, "BACKFILL_STORED");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].opts.nowMs, NOW);
  // Secret only in the query string: refused.
  res = await callPoll({ ingestBackfill }, { query: { key: SECRET }, body: { upstoxBackfill: { v: 1 } } });
  assert.equal(res.statusCode, 401);
  // No secret at all: refused before anything runs.
  res = await callPoll({ ingestBackfill }, { body: { upstoxBackfill: { v: 1 } } });
  assert.ok(res.statusCode === 401 || res.statusCode === 503);
  assert.equal(seen.length, 1);
  // A rejected backfill → 422 with the reason.
  res = await callPoll({ ingestBackfill: async () => ({ ok: false, status: "BACKFILL_REJECTED", error: "no index candles" }) },
    { headers: { "x-webhook-secret": SECRET }, body: { upstoxBackfill: { v: 1 } } });
  assert.equal(res.statusCode, 422);
  assert.equal(res.body.error, "no index candles");
});

// ── review 4-Dec (backfill) fixes ──

test("a warm instance holding a backfilled copy never overwrites a live tick another instance stored", async () => {
  const conv = convertUpstoxBackfill(flatBackfill(), { nowMs: NOW });
  const { ticks } = mod.computeBackfillTicks(conv.minutes, { mode: "day" });
  // The main key already holds the backfilled copies (persisted by an earlier refresh) …
  const redis = { [`nifty_timeline_v2_${DATE_KEY}`]: ticks, [`nifty_timeline_backfill_${DATE_KEY}`]: ticks };
  await withEnv(redis, async (f) => {
    const bundle = convertUpstoxBundle(FIX.upstox, { nowMs: NOW }).bundle;
    const run = () => mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, deadlineMs: Date.now() + 12000, source: PUSH_SOURCE, nseBundle: bundle });
    let r = await run(); // warm: memory now holds backfilled copies
    assert.equal(r.ok, true, r.error);
    // … then another instance stores a live 10:00 tick in the main key.
    const live = { ...ticks.find((t) => t.minutes === 600), isLiveTick: true, putWriting: 4242 };
    delete live.backfilled;
    redis[`nifty_timeline_v2_${DATE_KEY}`] = [...ticks.filter((t) => t.minutes !== 600), live];
    r = await run();
    const t600 = r.payload.intradayTimeline.find((t) => t.minutes === 600);
    assert.equal(t600.putWriting, 4242, "the live tick wins over the in-memory backfilled copy");
    assert.equal(t600.backfilled, undefined);
  });
});

test("backfill guards: expiry-day afternoon is not rebuilt, missing previous-day OI and oversize input are refused", () => {
  // Expiry day (near expiry = today): rebuilt only up to 13:59.
  const exp = flatBackfill({ to: 900 });
  exp.expiry = "2026-12-04";
  const late = Date.parse("2026-12-04T15:00:30+05:30");
  const r = convertUpstoxBackfill(exp, { nowMs: late });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.minutes.at(-1).minutes, 839);
  assert.match(r.meta.note, /expiry day/);
  // Previous-day OI missing on many legs near spot: refused.
  const np = flatBackfill();
  for (const s of np.strikes) if (Math.abs(s.strike - 25715) < 300) { s.ce.prevOi = null; s.pe.prevOi = null; }
  assert.match(convertUpstoxBackfill(np, { nowMs: NOW }).error, /previous-day OI/);
  // A null OI point is dropped (the leg keeps its last real value), never read as 0.
  const nul = flatBackfill();
  const leg = nul.strikes.find((s) => s.strike === 25700).pe;
  leg.oi = leg.oi.map(([m, v]) => [m, m === 620 ? null : v]);
  const rn = convertUpstoxBackfill(nul, { nowMs: NOW });
  const pe621 = rn.minutes.find((x) => x.minutes === 621).records.find((x) => x.strikePrice === 25700).PE;
  assert.equal(pe621.openInterest, leg.oi[0][1] / 65);
  // Oversize payloads.
  const big = flatBackfill();
  big.strikes = Array.from({ length: 200 }, (_, i) => ({ ...big.strikes[0], strike: 20000 + 50 * i }));
  assert.match(convertUpstoxBackfill(big, { nowMs: NOW }).error, /limit/);
});

test("ingest refuses a non-trading day", async () => {
  await withEnv({}, async () => {
    const sat = Date.parse("2026-12-05T11:00:00+05:30");
    const raw = flatBackfill();
    raw.date = "2026-12-05";
    const out = await mod.ingestUpstoxBackfill(raw, { nowMs: sat });
    assert.equal(out.ok, false);
    assert.match(out.error, /not a trading session/);
  });
});

test("a partial window (--from 10:00) is stored from 10:00 but anchored on the 09:15 open, like the live path", async () => {
  await withEnv({}, async (f) => {
    const raw = flatBackfill();
    raw.fromMin = 600;
    const out = await mod.ingestUpstoxBackfill(raw, { nowMs: NOW });
    assert.equal(out.ok, true, out.error);
    assert.equal(out.from, "10:00");
    assert.equal(out.anchor.time, "09:15");
    const stored = JSON.parse(f.writes[`nifty_timeline_backfill_${DATE_KEY}`]);
    assert.equal(stored[0].minutes, 600);
  });
});
