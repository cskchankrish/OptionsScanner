/**
 * Shared refresh core (refreshLiveSnapshot) against a fake NSE and a fake Upstash REST endpoint.
 * The clock and fetch are mocked; nothing leaves the process.
 */
import test, { mock } from "node:test";
import assert from "node:assert/strict";

for (const k of [
  "UPSTASH_REDIS_REST_URL", "KV_REST_API_URL", "REDIS_REST_URL", "UPSTASH_REDIS_URL",
  "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_TOKEN", "REDIS_REST_TOKEN", "UPSTASH_REDIS_TOKEN",
  "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID",
]) delete process.env[k];
const FAKE_REDIS = "https://fake-redis.invalid";
process.env.UPSTASH_REDIS_REST_URL = FAKE_REDIS;
process.env.UPSTASH_REDIS_REST_TOKEN = "fake-token";

const mod = await import("../api/nifty-oi.js");

// Wednesday 11-Nov-2026 10:00 IST (04:30 UTC) — live market hours, not an expiry day.
const LIVE_10AM = Date.UTC(2026, 10, 11, 4, 30, 0);

function chainRows(spot) {
  const rows = [];
  for (let k = spot - 500; k <= spot + 500; k += 50) {
    rows.push({
      strikePrice: k,
      PE: { changeinOpenInterest: k <= spot ? 4000 : 500, openInterest: 50000, impliedVolatility: 13.2, lastPrice: 180 },
      CE: { changeinOpenInterest: k >= spot ? 3000 : 400, openInterest: 50000, impliedVolatility: 11.4, lastPrice: 175 },
    });
  }
  return rows;
}

function makeFetch(opts = {}) {
  const { nseFails = false, flowWriteStatus = 200, futRows = [], stored = {}, nseTime = "11-Nov-2026 10:00:00", commands = [] } = opts;
  const writes = {};
  const fn = async (url, init = {}) => {
    const u = String(url);
    const json = (obj, status = 200, headers = {}) =>
      new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } });
    if (u.startsWith(FAKE_REDIS)) {
      const m = u.match(/\/set\/([^?]+)/);
      if (m) {
        const key = decodeURIComponent(m[1]);
        if (key === "nifty:flow:latest" && flowWriteStatus !== 200) return json({ error: "boom" }, flowWriteStatus);
        writes[key] = init.body;
        return json({ result: "OK" });
      }
      const g = u.match(/\/get\/([^?]+)/);
      if (g?.[1] === "nifty_eod_history_v3" && opts.recordRead) return opts.recordRead(json); // the track record's read fails
      if (g && stored[decodeURIComponent(g[1])]) return json({ result: JSON.stringify(stored[decodeURIComponent(g[1])]) });
      if (init.method === "POST" && init.body) {
        const c = JSON.parse(init.body);
        commands.push(c);
        if (c[0] === "GET" && stored[c[1]]) return json({ result: JSON.stringify(stored[c[1]]) });
      }
      return json({ result: null }); // every other GET / command: empty
    }
    if (u === "https://www.nseindia.in/option-chain") return new Response("ok", { status: 200, headers: { "set-cookie": "nsit=abc; Path=/" } });
    if (u.includes("option-chain-contract-info")) return json({ expiryDates: ["17-Nov-2026", "24-Nov-2026", "01-Dec-2026", "29-Dec-2026"] });
    if (u.includes("option-chain-v3")) {
      if (nseFails) return json({}, 403);
      const data = chainRows(25000);
      return json({ records: { underlyingValue: 25000, timestamp: nseTime, data }, filtered: { data } });
    }
    if (u.includes("liveEquity-derivatives")) return json({ data: futRows });
    return json({ result: null });
  };
  return { fn, writes };
}

function withEnv(opts, body) {
  return async () => {
    const realFetch = globalThis.fetch;
    const f = makeFetch(opts);
    globalThis.fetch = f.fn;
    mock.timers.enable({ apis: ["Date"], now: opts?.now || LIVE_10AM });
    mod.__resetSessionStateForTests();
    try {
      await body(f.writes);
    } finally {
      mock.timers.reset();
      globalThis.fetch = realFetch;
      mod.__resetSessionStateForTests();
    }
  };
}

test("refresh core: awaited persist writes nifty:flow:latest with snapshotAt + source", withEnv({}, async (writes) => {
  const r = await mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, source: "poller", deadlineMs: Date.now() + 12000 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.persisted, true);
  assert.equal(r.snapshotAt, LIVE_10AM);
  assert.equal(r.targetExpiry, r.nearExpiry);
  assert.ok(r.ticks >= 1);
  const flow = JSON.parse(writes["nifty:flow:latest"]);
  assert.equal(flow.snapshotAt, LIVE_10AM);
  assert.equal(flow.snapshotSource, "poller");
  assert.equal(flow.corridor.floorStrike, r.payload.floor);
}));

test("refresh core: failed nifty:flow:latest write is reported (stage redis), not swallowed", withEnv({ flowWriteStatus: 500 }, async () => {
  const r = await mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, source: "poller" });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "redis");
  assert.match(r.error, /nifty:flow:latest failed: HTTP 500/);
}));

test("refresh core: NSE chain failure is stage nse", withEnv({ nseFails: true }, async () => {
  const r = await mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, source: "poller" });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "nse");
  assert.match(r.error, /v3 option chain failed: status 403/);
}));

test("refresh core: an already-passed deadline fails fast without calling NSE", withEnv({}, async () => {
  const r = await mod.refreshLiveSnapshot({ awaitPersist: true, deadlineMs: Date.now() - 1 });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "nse");
  assert.match(r.error, /deadline exceeded/);
}));

test("browser handler is unchanged: live payload returned even when the Redis write fails", withEnv({ flowWriteStatus: 500 }, async () => {
  const res = {
    statusCode: 200, body: null,
    setHeader() { return this; }, status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; return this; }, end() { return this; },
  };
  await mod.default({ method: "GET", query: {}, headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.isLive, true);
  assert.equal(res.body.success, true);
  assert.ok(Array.isArray(res.body.strikes) && res.body.strikes.length > 0);
}));

test("legacy ?cron=1 still answers 200 LIVE_POLL_SUCCESS / FALLBACK_CACHED as before", withEnv({ nseFails: true }, async () => {
  const res = {
    statusCode: 200, body: null,
    setHeader() { return this; }, status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; return this; }, end() { return this; },
  };
  await mod.default({ method: "GET", query: { cron: "1" }, headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, "FALLBACK_CACHED");
}));

test("refresh core: nifty:flow:latest carries the ATM IV shadow (ivAtm) from the chain", withEnv({}, async (writes) => {
  const r = await mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, source: "poller", deadlineMs: Date.now() + 12000 });
  assert.equal(r.ok, true, r.error);
  const flow = JSON.parse(writes["nifty:flow:latest"]);
  assert.deepEqual(
    { strike: flow.ivAtm.strike, ceIv: flow.ivAtm.ceIv, peIv: flow.ivAtm.peIv, atmIv: flow.ivAtm.atmIv, skew: flow.ivAtm.skew, ceLtp: flow.ivAtm.ceLtp, peLtp: flow.ivAtm.peLtp },
    { strike: 25000, ceIv: 11.4, peIv: 13.2, atmIv: 12.3, skew: 1.8, ceLtp: 175, peLtp: 180 },
  );
  assert.equal(flow.ivAtm.expiry, r.payload.expiryDate);
}));

// Close-to-close whole-day OI (src/prevCloseOi.js) through the real refresh: the futures reading
// that fusion, vetoes, sizing and the EOD score consume is re-based on the previous session's close.
const FUT_ROWS = [
  { underlying: "NIFTY", instrumentType: "FUTIDX", expiryDate: "29-Dec-2026", lastPrice: 25100, change: -150, pChange: -0.59, openInterest: 150000, underlyingValue: 25000, totalTradedVolume: 1000 },
  { underlying: "NIFTY", instrumentType: "FUTIDX", expiryDate: "26-Jan-2027", lastPrice: 25250, change: -150, pChange: -0.59, openInterest: 57512, underlyingValue: 25000 },
];
test("refresh core: whole-day OI is measured against the previous session's recorded close", withEnv({ futRows: FUT_ROWS }, async () => {
  const asked = [];
  mod.__setPrevCloseLoaderForTests(async (d) => { asked.push(d); return { date: "2026-11-09", fut: { close: 25250, oiClose: 211756, expiry: "29-Dec-2026" } }; });
  try {
    const r = await mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, source: "poller", deadlineMs: Date.now() + 12000 });
    assert.equal(r.ok, true, r.error);
    assert.ok(r.payload.futures, "no futures");
    assert.deepEqual(asked, ["2026-11-11"]);
    const fut = r.payload.futures;
    assert.equal(fut.combinedOI, 207512);
    assert.equal(fut.oiChangeBase, "PREV_CLOSE");
    assert.equal(fut.combinedOiChangePct, -2);
    assert.equal(fut.prevOiDate, "2026-11-09");
    assert.equal(fut.quadrantDay.quadrant, "LONG_UNWINDING");
    assert.equal(fut.quadrantDay.oiBase, "previous close");
    assert.equal(r.payload.fusion.quadrantInfo.quadrant, "LONG_UNWINDING");
  } finally {
    mod.__setPrevCloseLoaderForTests(null);
  }
}));

test("refresh core: no previous close on file keeps the since-open OI, labelled", withEnv({ futRows: FUT_ROWS }, async () => {
  mod.__setPrevCloseLoaderForTests(async () => null);
  try {
    const r = await mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, source: "poller", deadlineMs: Date.now() + 12000 });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.payload.futures.oiChangeBase, "SESSION_OPEN");
    assert.match(r.payload.futures.oiChangeNote, /not recorded/);
  } finally {
    mod.__setPrevCloseLoaderForTests(null);
  }
}));

test("refresh core: a failing or slow previous-close load is named as such, and backs off after an error", withEnv({ futRows: FUT_ROWS }, async () => {
  let calls = 0;
  mod.__setPrevCloseLoaderForTests(async () => { calls++; throw new Error("redis down"); });
  try {
    const r1 = await mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, source: "poller", deadlineMs: Date.now() + 12000 });
    assert.equal(r1.payload.futures.oiChangeBase, "SESSION_OPEN");
    assert.match(r1.payload.futures.oiChangeNote, /Redis error/);
    const r2 = await mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, source: "poller", deadlineMs: Date.now() + 12000 });
    assert.match(r2.payload.futures.oiChangeNote, /Redis error/);
    assert.equal(calls, 1, "backed off: no second load within the retry window");
  } finally {
    mod.__setPrevCloseLoaderForTests(null);
  }
  mod.__setPrevCloseLoaderForTests(() => new Promise((res) => setTimeout(() => res(null), 3000)));
  try {
    const r = await mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, source: "poller", deadlineMs: Date.now() + 12000 });
    assert.match(r.payload.futures.oiChangeNote, /not loaded in time/);
  } finally {
    mod.__setPrevCloseLoaderForTests(null);
  }
}));

// The owner's PCR rule and the 15:35 Telegram through the real refresh (src/pcrDay.js). The fake chain has a
// PCR of 1.00 and Nifty at 25,000; the previous session (9-Nov) closed at 25,100 with a PCR of 0.98.
const PREV_ROW = { id: "eod_2026-11-09", isoDate: "2026-11-09", source: "recorded", provisional: false, verdict: "EXIT TO CASH / DO NOT CARRY", bias: "NEUTRAL", entrySpot: 25100, pcr: 0.98, outcome: "PRESERVED_CASH", nextDayOpen: 25050 };
const near = () => mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, source: "poller", deadlineMs: Date.now() + 12000 });
const alertKeys = (commands) => commands.filter((c) => c[0] === "SET" && String(c[1]).startsWith("nifty:alert:pcr")).map((c) => c[1]);

for (const [name, now, checked, keys] of [
  ["10:00: not checked yet", LIVE_10AM, false, []],
  ["14:15: checked before the first BTST/STBT message", Date.UTC(2026, 10, 11, 8, 45), true, []],
  ["15:35: checked, and the price-down message is due", Date.UTC(2026, 10, 11, 10, 5), true, ["nifty:alert:pcr-up-price-down:2026-11-11"]],
]) {
  const commands = [];
  test(`refresh core, PCR rule ${name}`, withEnv({ now, stored: { nifty_eod_history_v3: [PREV_ROW] }, commands }, async () => {
    const r = await near();
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.payload.eodDecision.pcrRule, { on: true, checked, reason: checked ? null : "checked from 14:15" });
    assert.deepEqual(alertKeys(commands), keys);
  }));
}

test("refresh core, PCR rule without yesterday's row: not checked, with the reason", withEnv({ now: Date.UTC(2026, 10, 11, 9, 15) }, async () => {
  const r = await near();
  assert.deepEqual(r.payload.eodDecision.pcrRule, { on: true, checked: false, reason: "no close reading for the previous session" });
}));

test("refresh core, PCR rule on an expiry-day afternoon: read from the next expiry's chain", withEnv({ now: Date.UTC(2026, 10, 17, 9, 15), nseTime: "17-Nov-2026 14:45:00", stored: { nifty_eod_history_v3: [{ ...PREV_ROW, id: "eod_2026-11-16", isoDate: "2026-11-16" }] } }, async () => {
  const r = await near();
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.payload.eodDecision.pcrRule, { on: true, checked: true, reason: null });
}));

const claimedStbt = { id: "ct-1", at: "2026-11-11T10:03:00.000Z", call: { verdict: "CARRY NIFTY PE (STBT)", bias: "BEARISH", score: -3, time: "15:33" } };
for (const [name, queryExpiry, writes] of [["the poller's chain", "near", true], ["another expiry opened on the website", "monthly", false]]) {
  const commands = [];
  const env = { now: Date.UTC(2026, 10, 11, 10, 2), nseTime: "11-Nov-2026 15:32:00", stored: { nifty_eod_history_v3: [PREV_ROW] }, commands };
  test(`refresh core, 15:32: ${name} ${writes ? "writes" : "leaves"} the day's row, the BTST/STBT messages and the order check${writes ? "" : " alone"}`, withEnv(env, async () => {
    const on = { CARRY_BRIDGE_ENABLED: "true", FLOW_BRIDGE_URL: "https://algo.invalid/x", FLOW_BRIDGE_SECRET: "s" };
    Object.assign(process.env, on);
    try {
      const r = await mod.refreshLiveSnapshot({ queryExpiry, awaitPersist: true, source: "browser", deadlineMs: Date.now() + 12000 });
      assert.equal(r.ok, true, r.error);
      assert.equal(r.payload.eodHistory.some((x) => x.isoDate === "2026-11-11"), writes);
      assert.equal(r.payload.eodHistory.some((x) => x.isoDate === "2026-11-09"), true, "the record is still shown");
      const touched = (p) => commands.some((c) => c.some((x) => String(x).startsWith(p)));
      assert.deepEqual([touched("nifty:carry:polls:"), touched("nifty:eod_slot_dispatched:")], [writes, writes]);
    } finally {
      for (const k of Object.keys(on)) delete process.env[k];
    }
  }));
}

for (const [name, recordRead] of [
  ["HTTP 500", (json) => json({ error: "boom" }, 500)],
  ["an error in a 200 answer", (json) => json({ error: "boom" })],
  ["a timeout", () => { throw new Error("The operation was aborted due to timeout"); }],
]) {
  const env = { now: Date.UTC(2026, 10, 11, 8, 45), nseTime: "11-Nov-2026 14:15:00", stored: { nifty_eod_history_v3: [PREV_ROW] } };
  test(`refresh core: the track record is never saved over when its read fails (${name})`, withEnv(env, async (writes) => {
    const KEY = "nifty_eod_history_v3";
    const days = (r) => r.payload.eodHistory.map((x) => x.isoDate);
    // First refresh of an instance: nothing read before, so the built-in rows are shown, not saved.
    env.recordRead = recordRead;
    const first = await near();
    assert.equal(first.ok, true, first.error);
    assert.equal(days(first).includes("2026-11-09"), false);
    assert.equal(writes[KEY], undefined);
    // A good read: the stored row is shown and saved with today's.
    env.recordRead = null;
    assert.deepEqual(days(await near()), ["2026-11-11", "2026-11-09"]);
    assert.deepEqual(JSON.parse(writes[KEY]).map((x) => x.isoDate), ["2026-11-11", "2026-11-09"]);
    // It fails again: the rows read last are shown, nothing is saved.
    delete writes[KEY];
    env.recordRead = recordRead;
    assert.deepEqual(days(await near()), ["2026-11-11", "2026-11-09"]);
    assert.equal(writes[KEY], undefined);
  }));
}

const at1538 = { now: Date.UTC(2026, 11, 23, 10, 8), nseTime: "23-Dec-2026 15:38:00", stored: { nifty_eod_history_v3: [{ ...PREV_ROW, id: "eod_2026-12-22", isoDate: "2026-12-22" }] } };
test("refresh core: after a failed read the rows shown are the ones saved last (the 15:38 verdict stays)", withEnv(at1538, async (writes) => {
  const lock = (rows) => rows.find((x) => x.isoDate === "2026-12-23").verdictLock.at;
  await near();
  const saved = lock(JSON.parse(writes.nifty_eod_history_v3));
  mock.timers.setTime(Date.UTC(2026, 11, 23, 10, 12));
  at1538.recordRead = (json) => json({ error: "boom" }, 500);
  assert.equal(lock((await near()).payload.eodHistory), saved);
}));

test("refresh core: an empty track record starts from the built-in rows and is saved", withEnv({}, async (writes) => {
  await near();
  assert.ok(JSON.parse(writes.nifty_eod_history_v3).length > 5);
}));

test("refresh core: today's track-record row takes the call from the day's claim", withEnv({ now: Date.UTC(2026, 10, 11, 10, 4), nseTime: "11-Nov-2026 15:34:00", stored: { nifty_eod_history_v3: [PREV_ROW], "nifty:carry:claim:2026-11-11": claimedStbt } }, async () => {
  const r = await near();
  const row = r.payload.eodHistory.find((x) => x.isoDate === "2026-11-11");
  assert.deepEqual([row.verdict, row.score, row.provisional, row.verdictLock.sentId, row.verdictLock.at], ["CARRY NIFTY PE (STBT)", -3, true, "ct-1", "15:33 IST"]);
  assert.notEqual(r.payload.eodDecision.bias, "BEARISH", "the live reading itself is not changed");
  assert.equal(r.payload.eodHistory.some((x) => x.isoDate === "2026-11-10"), false);
}));
