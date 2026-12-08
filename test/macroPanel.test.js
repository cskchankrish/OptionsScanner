/**
 * Crude oil + USDINR header panel (src/macroPanel.js, 8-Dec-2026). Display only.
 * Covers the pure calculations, the bundle conversion, the timeline tick fields, the stored
 * payload and the light GET /api/nifty-oi?macro=1 read. No network: fetch and Redis are faked.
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

const { normalizeMacro, macroTickFields, macroRead, macroSeries, seriesMovePct, buildMacroView, macroFreshness, MACRO_QUIET_MS } = await import("../src/macroPanel.js");
const { convertUpstoxBundle, PUSH_SOURCE } = await import("../src/upstoxBundle.js");
const mod = await import("../api/nifty-oi.js");

const FIX = JSON.parse(fs.readFileSync(new URL("./fixtures/upstox-bundle-2026-12-04.json", import.meta.url), "utf8"));
const NOW = FIX.nowMs; // 04-Dec-2026 10:38:10 IST
const clone = (o) => JSON.parse(JSON.stringify(o));

// The real Upstox quotes read on 8-Dec-2026.
const CRUDE = { symbol: "CRUDEOIL FUT 18 DEC 26", expiry: "2026-12-18", instrument_key: "MCX_FO|576264", last_price: 7608, net_change: -33,
  oi: 8089, volume: 7188, last_trade_time: "1796718764000", ohlc: { open: 7548, high: 7645, low: 7514, close: 7608 } };
const USD = { symbol: "USDINR FUT 29 DEC 26", expiry: "2026-12-29", instrument_key: "NCD_FO|1255", last_price: 92.79, net_change: -0.2,
  oi: 944353, volume: 113651, last_trade_time: "1796718740168", ohlc: { open: 92.97, high: 92.97, low: 92.72, close: 92.79 } };

test("normalizeMacro: previous close is last minus net change, never ohlc.close", () => {
  const m = normalizeMacro({ crude: CRUDE, usdinr: USD });
  assert.deepEqual(m.crude, { symbol: "CRUDEOIL FUT 18 DEC 26", expiry: "2026-12-18", last: 7608, prevClose: 7641, change: -33, changePct: -0.43,
    open: 7548, high: 7645, low: 7514, sinceOpenPct: 0.79, tradedAt: 1796718764000 });
  assert.equal(m.usdinr.last, 92.79);
  assert.equal(m.usdinr.prevClose, 92.99);
  assert.equal(m.usdinr.change, -0.2);
  assert.equal(m.usdinr.changePct, -0.22);
  assert.equal(m.usdinr.sinceOpenPct, -0.19);
});

test("normalizeMacro: unusable input gives null or drops that name, and never throws", () => {
  for (const bad of [undefined, null, 5, "x", [], {}, { crude: null }, { crude: { last_price: 0 } }, { crude: { last_price: "abc" } },
    { crude: { last_price: 7 } }, { usdinr: { last_price: 9279 } }, { crude: { last_price: null, net_change: 1 } }]) {
    assert.equal(normalizeMacro(bad), null, JSON.stringify(bad));
  }
  const one = normalizeMacro({ crude: { last_price: 0 }, usdinr: USD });
  assert.deepEqual(Object.keys(one), ["usdinr"]);
  // No net change: the price still shows, the change is unknown (not zero).
  const bare = normalizeMacro({ crude: { last_price: "7608.5" } }).crude;
  assert.equal(bare.last, 7608.5);
  assert.equal(bare.prevClose, null);
  assert.equal(bare.change, null);
  assert.equal(bare.changePct, null);
  assert.equal(bare.open, null);
  assert.equal(bare.sinceOpenPct, null);
  assert.equal(bare.tradedAt, null);
  // A net change that implies an impossible previous close is ignored.
  assert.equal(normalizeMacro({ usdinr: { last_price: 92.79, net_change: -96.41 } }).usdinr.changePct, null);
});

test("macroTickFields: only in-range prices become tick fields", () => {
  const m = normalizeMacro({ crude: CRUDE, usdinr: USD });
  assert.deepEqual(macroTickFields(m), { crude: 7608, crudeExp: "2026-12-18", usdinr: 92.79, usdinrExp: "2026-12-29" });
  assert.deepEqual(macroTickFields({ crude: { ...m.crude, expiry: null } }), { crude: 7608 });
  assert.deepEqual(macroTickFields(null), {});
  assert.deepEqual(macroTickFields({ crude: { last: 0 }, usdinr: { last: "x" } }), {});
});

test("macroRead: textbook mapping of the two daily moves", () => {
  const mk = (c, u) => ({ ...(c === undefined ? {} : { crude: { changePct: c } }), ...(u === undefined ? {} : { usdinr: { changePct: u } }) });
  assert.deepEqual(macroRead(normalizeMacro({ crude: CRUDE, usdinr: USD })), { tone: "TAILWIND", crudeDir: "DOWN", usdinrDir: "DOWN", text: "crude falling · rupee firmer" });
  assert.equal(macroRead(mk(1.2, 0.3)).tone, "HEADWIND");
  assert.equal(macroRead(mk(1.2, 0.3)).text, "crude rising · rupee weaker");
  assert.equal(macroRead(mk(-1.2, 0.3)).tone, "MIXED");
  assert.equal(macroRead(mk(-1.2, 0.01)).tone, "MILD_TAILWIND");
  assert.equal(macroRead(mk(0.1, 0.2)).tone, "MILD_HEADWIND");
  assert.equal(macroRead(mk(0.24, -0.04)).tone, "FLAT");
  assert.equal(macroRead(mk(0.25, 0)).crudeDir, "UP"); // the threshold itself counts as a move
  assert.equal(macroRead(mk(undefined, -0.3)).tone, "MILD_TAILWIND"); // one name alone
  assert.equal(macroRead(mk(undefined, -0.3)).crudeDir, null);
  assert.equal(macroRead(mk(null, null)), null);
  assert.equal(macroRead({}), null);
  assert.equal(macroRead(null), null);
});

test("macroSeries / seriesMovePct / buildMacroView", () => {
  const tl = [
    { minutes: 555, spot: 26000 },                                  // before the first macro price
    { minutes: 556, spot: 26010, crude: 7650, usdinr: 92.9 },
    { minutes: 557, spot: 26020, crude: 0, usdinr: 92.85 },         // a bad crude print is skipped
    null,
    { minutes: 558, spot: 26140.05, crude: 7573.5, usdinr: 92.8071 },
  ];
  const s = macroSeries(tl);
  assert.deepEqual(s.crude, [[556, 7650], [558, 7573.5]]);
  assert.deepEqual(s.usdinr, [[556, 92.9], [557, 92.85], [558, 92.8071]]);
  assert.equal(s.nifty.length, 4);
  assert.equal(seriesMovePct(s.crude), -1);
  assert.equal(seriesMovePct([[1, 5]]), null);
  assert.deepEqual(macroSeries(null), { crude: [], usdinr: [], nifty: [] });

  const macro = { ...normalizeMacro({ crude: CRUDE, usdinr: USD }), at: 1796718770000 };
  const v = buildMacroView({ macro, intradayTimeline: tl, snapshotAt: 1 });
  assert.equal(v.asOf, 1796718770000);
  assert.equal(v.read.tone, "TAILWIND");
  assert.deepEqual(v.sessionPct, { crude: -1, usdinr: -0.1, nifty: 0.5 }); // Nifty from 556, not 555
  assert.equal(v.series.nifty[0][0], 556);
  assert.deepEqual(v.since, { crude: 556, usdinr: 556, nifty: 556 }); // what "since HH:MM" is built from
  assert.equal("at" in v.macro, false);
  assert.equal(buildMacroView({ intradayTimeline: tl }), null);
  assert.equal(buildMacroView({ macro: {} }), null);
  assert.equal(buildMacroView(null), null);
  // No ticks yet: the quotes still show.
  const early = buildMacroView({ macro, snapshotAt: 99 });
  assert.equal(early.macro.crude.last, 7608);
  assert.deepEqual(early.sessionPct, { crude: null, usdinr: null, nifty: null });
  assert.deepEqual(early.since, { crude: null, usdinr: null, nifty: null });
});

test("a path never runs across a change of contract, and the moves say where they start", () => {
  const tl = [
    { minutes: 555, spot: 26000, crude: 7650, crudeExp: "2026-12-18", usdinr: 92.9, usdinrExp: "2026-12-11" },
    { minutes: 700, spot: 26050, crude: 7640, crudeExp: "2026-12-18", usdinr: 92.85, usdinrExp: "2026-12-11" },
    { minutes: 760, spot: 26100, crude: 7630, crudeExp: "2026-12-18", usdinr: 93.1, usdinrExp: "2026-12-29" }, // next month, other level
    { minutes: 800, spot: 26230.5, crude: 7620, usdinr: 93.05 },                                              // no expiry: same contract
  ];
  const s = macroSeries(tl);
  assert.deepEqual(s.usdinr, [[760, 93.1], [800, 93.05]], "the 92.85 → 93.1 step is a contract change, not a move");
  assert.equal(s.crude.length, 4);
  const macro = { ...normalizeMacro({ crude: CRUDE, usdinr: USD }), at: 1796718770000 };
  const v = buildMacroView({ macro, intradayTimeline: tl });
  assert.deepEqual(v.since, { crude: 555, usdinr: 760, nifty: 760 });
  assert.deepEqual(v.sessionPct, { crude: -0.39, usdinr: -0.05, nifty: 0.5 });
  // Collector started late: nothing claims a 09:15 start.
  const late = buildMacroView({ macro, intradayTimeline: [{ minutes: 555, spot: 26000 }, { minutes: 780, spot: 26100, crude: 7600, usdinr: 92.8 }, { minutes: 790, spot: 26110, crude: 7610, usdinr: 92.8 }] });
  assert.deepEqual(late.since, { crude: 780, usdinr: 780, nifty: 780 });
});

test("a contract that is not trading is marked quiet and left out of the reading", () => {
  const at = 1796718770000;
  const m = normalizeMacro({ crude: CRUDE, usdinr: { ...USD, last_trade_time: String(at - MACRO_QUIET_MS - 1000) } });
  const v = buildMacroView({ macro: { ...m, at } });
  assert.equal(v.macro.usdinr.quiet, true);
  assert.equal("quiet" in v.macro.crude, false);
  assert.deepEqual(v.read, { tone: "MILD_TAILWIND", crudeDir: "DOWN", usdinrDir: null, text: "crude falling" });
  const edge = buildMacroView({ macro: { ...normalizeMacro({ crude: CRUDE, usdinr: { ...USD, last_trade_time: String(at - MACRO_QUIET_MS) } }), at } });
  assert.equal("quiet" in edge.macro.usdinr, false);
  // Both quiet: the prices show, there is no reading at all.
  const both = buildMacroView({ macro: { ...normalizeMacro({ crude: { ...CRUDE, last_trade_time: "1796000000000" }, usdinr: { ...USD, last_trade_time: "1796000000000" } }), at } });
  assert.equal(both.read, null);
  assert.equal(both.macro.crude.last, 7608);
  // Unknown trade time is not called quiet.
  const { last_trade_time: _t, ...noTime } = USD;
  assert.equal("quiet" in buildMacroView({ macro: { ...normalizeMacro({ usdinr: noTime }), at } }).macro.usdinr, false);
});

test("macroFreshness: live, earlier today, or an earlier session (IST days)", () => {
  const at = Date.parse("2026-12-08T15:44:20+05:30");
  assert.deepEqual(macroFreshness(at, at + 60_000), { state: "LIVE", ageMin: 1, day: "2026-12-08" });
  assert.equal(macroFreshness(at, at + 180_000).state, "LIVE");
  assert.equal(macroFreshness(at, at + 181_000).state, "TODAY");
  assert.equal(macroFreshness(at, Date.parse("2026-12-08T23:59:00+05:30")).state, "TODAY");
  assert.deepEqual(macroFreshness(at, Date.parse("2026-12-09T00:01:00+05:30")), { state: "OLD", ageMin: 497, day: "2026-12-08" });
  assert.equal(macroFreshness(at, Date.parse("2026-12-09T09:10:00+05:30")).state, "OLD"); // next morning, before the first push
  assert.equal(macroFreshness(at, at - 5000).state, "LIVE"); // small clock lead
  for (const bad of [[null, at], [at, null], [0, at], ["x", at], [undefined, undefined]]) {
    assert.deepEqual(macroFreshness(...bad), { state: "UNKNOWN", ageMin: null, day: null });
  }
});

test("converter: macro is optional, stamped with the fetch time, and can never reject a push", () => {
  const plain = convertUpstoxBundle(FIX.upstox, { nowMs: NOW });
  assert.equal(plain.ok, true);
  assert.equal("macro" in plain.bundle, false);
  assert.equal("macro" in plain.meta, false);

  const withMacro = convertUpstoxBundle({ ...clone(FIX.upstox), macro: { crude: CRUDE, usdinr: USD } }, { nowMs: NOW });
  assert.equal(withMacro.ok, true);
  assert.equal(withMacro.bundle.macro.crude.last, 7608);
  assert.equal(withMacro.bundle.macro.at, withMacro.bundle.fetchedAt);
  assert.deepEqual(withMacro.meta.macro, ["crude", "usdinr"]);
  const { macro: _m, ...restBundle } = withMacro.bundle;
  assert.deepEqual(restBundle, plain.bundle, "everything else is unchanged");

  for (const junk of ["x", 7, [], { crude: "?" }, { crude: { last_price: -1 } }]) {
    const c = convertUpstoxBundle({ ...clone(FIX.upstox), macro: junk }, { nowMs: NOW });
    assert.equal(c.ok, true);
    assert.equal("macro" in c.bundle, false);
  }
});

function makeFetch(redis = {}) {
  const writes = {};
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
    if (u.includes("nseindia")) return new Response("blocked", { status: 403 });
    return json({ result: null });
  };
  return { fn, writes };
}

async function pushRefresh(raw) {
  const realFetch = globalThis.fetch;
  const f = makeFetch();
  globalThis.fetch = f.fn;
  mock.timers.enable({ apis: ["Date"], now: NOW });
  mod.__resetSessionStateForTests();
  mod.__setSwingCaptureForTests(async () => ({ status: "SKIPPED_IN_TEST" }));
  mod.__setPrevCloseLoaderForTests(async () => null);
  try {
    const conv = convertUpstoxBundle(raw, { nowMs: NOW });
    assert.equal(conv.ok, true, conv.error);
    const r = await mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, deadlineMs: Date.now() + 12000, source: PUSH_SOURCE, nseBundle: conv.bundle });
    return { r, conv, ...f };
  } finally {
    mod.__setSwingCaptureForTests(null);
    mod.__setPrevCloseLoaderForTests(null);
    mock.timers.reset();
    globalThis.fetch = realFetch;
    mod.__resetSessionStateForTests();
  }
}

test("refresh: macro reaches the stored snapshot and the minute's tick, and changes nothing else", async () => {
  const base = await pushRefresh(clone(FIX.upstox));
  assert.equal(base.r.ok, true, base.r.error);
  assert.equal("macro" in base.r.payload, false);
  const baseTick = base.r.payload.intradayTimeline.at(-1);
  assert.equal("crude" in baseTick, false);
  assert.equal("usdinr" in baseTick, false);

  const withM = await pushRefresh({ ...clone(FIX.upstox), macro: { crude: CRUDE, usdinr: USD } });
  assert.equal(withM.r.ok, true, withM.r.error);
  const p = withM.r.payload;
  assert.equal(p.macro.crude.changePct, -0.43);
  assert.equal(p.macro.usdinr.last, 92.79);
  const tick = p.intradayTimeline.at(-1);
  assert.equal(tick.crude, 7608);
  assert.equal(tick.usdinr, 92.79);
  assert.equal(tick.crudeExp, "2026-12-18");
  assert.equal(tick.usdinrExp, "2026-12-29");
  const { crude: _c, usdinr: _u, crudeExp: _ce, usdinrExp: _ue, ...tickRest } = tick;
  assert.deepEqual(tickRest, baseTick, "the tick's own fields are untouched");
  for (const f of ["spotPrice", "floor", "roof", "pcr", "deltaPcr", "totalPutWriting", "totalCallWriting", "recommendation", "eodDecision", "fusion", "futures", "strikes"]) {
    assert.deepEqual(p[f], base.r.payload[f], f);
  }
  const stored = JSON.parse(withM.writes["nifty:flow:latest"]);
  assert.equal(stored.macro.crude.last, 7608);
  assert.ok(withM.conv.bundle.fetchedAt > 0);
  assert.equal(stored.macro.at, withM.conv.bundle.fetchedAt);
  assert.equal(p.macro.at, withM.conv.bundle.fetchedAt);
  assert.equal("crudeExp" in baseTick || "usdinrExp" in baseTick, false);
});

test("GET ?macro=1 answers from the stored snapshot without touching NSE", async () => {
  const realFetch = globalThis.fetch;
  const mkRes = () => ({ statusCode: 200, body: null, setHeader() { return this; }, status(c) { this.statusCode = c; return this; }, json(d) { this.body = d; return this; }, end() { return this; } });
  const macro = { ...normalizeMacro({ crude: CRUDE, usdinr: USD }), at: NOW - 20_000 };
  const snap = { snapshotAt: NOW - 15_000, snapshotSource: PUSH_SOURCE, spotPrice: 26140, macro,
    intradayTimeline: [{ minutes: 555, spot: 26000, crude: 7650, usdinr: 92.9 }, { minutes: 600, spot: 26130, crude: 7608, usdinr: 92.79 }] };
  mock.timers.enable({ apis: ["Date"], now: NOW });
  try {
    let nse = 0;
    const wrap = (f) => async (url, init) => { if (String(url).includes("nseindia")) nse += 1; return f.fn(url, init); };
    globalThis.fetch = wrap(makeFetch({ "nifty:flow:latest": snap }));
    mod.__resetSessionStateForTests();
    let res = mkRes();
    await mod.default({ method: "GET", query: { macro: "1" }, headers: { "user-agent": "Mozilla/5.0" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.macro.crude.last, 7608);
    assert.equal(res.body.read.tone, "TAILWIND");
    assert.equal(res.body.asOf, NOW - 20_000);
    assert.deepEqual(res.body.series.crude, [[555, 7650], [600, 7608]]);
    assert.deepEqual(res.body.sessionPct, { crude: -0.55, usdinr: -0.12, nifty: 0.5 });
    assert.deepEqual(res.body.since, { crude: 555, usdinr: 555, nifty: 555 });
    assert.equal("strikes" in res.body, false);
    assert.equal("intradayTimeline" in res.body, false);

    globalThis.fetch = wrap(makeFetch({ "nifty:flow:latest": { snapshotAt: NOW, spotPrice: 26140 } }));
    mod.__resetSessionStateForTests();
    res = mkRes();
    await mod.default({ method: "GET", query: { macro: "1" }, headers: { "user-agent": "Mozilla/5.0" } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: false, reason: "NO_MACRO_DATA" });
    assert.equal(nse, 0);
  } finally {
    mock.timers.reset();
    globalThis.fetch = realFetch;
    mod.__resetSessionStateForTests();
  }
});
