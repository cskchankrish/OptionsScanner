/**
 * The stock names of the 14:45 list on the Top tab: what is accepted, what is kept, when it is over, and the way in and out.
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.UPSTASH_REDIS_REST_URL ||= "https://redis.test.invalid";
process.env.UPSTASH_REDIS_REST_TOKEN ||= "test-token";
const { picksFromPush, ingestStockPicks, picksState, newListExpected, STOCK_PICKS_KEY, STOCK_LIVE_KEY, liveFromPush, liveFor, ingestStockLive, pricesExpected, settling } = await import("../src/stockPicks.js");

const IST = (s) => Date.parse(`${s}:00+05:30`);
const NOW = IST("2026-12-30T15:16");
const call = { sym: "PNB", price: 142.76, level: 143.98, option: "25 Jan 143 CE", premium: 5.22, lot: 8000, why: ["Confluence", "Inside Day"],
  more: ["small green", "fresh MACD cross"], watched: "2026-12-23", against: "2026-12-02", negation: 141.6, until: "2027-01-04", dear: { side: "PE", pct: 1.6, rs: 2.3, since: "2026-12-30", level: 141.6 } };
const put = { sym: "M&M", price: 3000, level: 2970.5, option: "25 Jan 3000 PE", premium: 70, lot: 200, why: ["Inside Value"], more: ["small red"],
  watched: null, against: null, negation: 3021, until: "2027-01-04", dear: null };
const row = { day: "2026-12-29", side: "PE", sym: "TCS", option: "25 Jan 2500 PE", lot: 175, was: 50, now: 61.5, broke: "10:20", unread: [],
  price: 2501, negation: 2520, until: "2027-01-01", stay: "run", own: false, crossed: null, stock: 2490, traded: "15:10", broke_on: null, crossed_on: null };
const push = (change = {}) => ({
  v: 1, day: "2026-12-30", at: "15:15", next: "2026-12-31",
  nifty: { close: 25052.3, change: -0.9, word: "caution", against: ["125m MACD falling"] },
  CE: [call], PE: [put],
  last: { day: "2026-12-29", rows: [{ ...row, then: 55, level: 2490 }] },
  runs: [{ ...row, day: "2026-12-28", stay: "over", until: "2026-12-30", then: null }],
  result: { PE: [1, 1, 2013] },
  ...change,
});

test("a good push is kept with the fields the page shows, and no others", () => {
  const p = picksFromPush(push({ CE: [{ ...call, key: "NSE_FO|1", secret: "x" }] }), NOW);
  assert.deepEqual(p.CE, [call]);
  assert.deepEqual(p.PE, [put]);
  assert.deepEqual(p.nifty, { close: 25052.3, change: -0.9, word: "caution", against: ["125m MACD falling"] });
  assert.deepEqual(p.last.rows, [row]);
  assert.deepEqual(p.runs, [{ ...row, day: "2026-12-28", stay: "over", until: "2026-12-30" }]);
  assert.deepEqual(p.result, { PE: { n: 1, won: 1, rupees: 2013 } });
  const first = picksFromPush(push({ last: null, result: null, CE: [] }), NOW);
  assert.deepEqual([first.CE, first.last, first.result], [[], null, null], "the first list has nothing before it; a side may be empty");
});

test("which stocks have dearer calls or puts is an extra: a broken one is left out, the list stays", () => {
  const tcs = { sym: "TCS", pct: 1.8, rs: 44.9, since: null, level: 2480.5 }, idea = { sym: "IDEA", pct: 0.6, rs: 0.1, since: "2026-12-30", level: null };
  const dear = { at: "15:16", of: 212, CE: [idea], PE: [tcs], more: { CE: 0, PE: 3 } };
  assert.deepEqual(picksFromPush(push({ dear: { ...dear, bar: 1, PE: [{ ...tcs, key: "x" }] } }), NOW).dear, dear);
  assert.equal(picksFromPush(push(), NOW).dear, null, "lists without it");
  const { level, ...old } = tcs;
  assert.equal(picksFromPush(push({ dear: { ...dear, PE: [old] } }), NOW).dear.PE[0].level, null, "a push from before the level");
  for (const change of [{ at: "x" }, { of: 0 }, { CE: null }, { PE: [{ ...tcs, pct: -1 }] }, { PE: [{ ...tcs, sym: "<b>" }] }, { PE: [{ ...tcs, since: "today" }] }, { PE: [{ ...tcs, level: "low" }] }, { PE: Array(13).fill(tcs) }]) {
    const p = picksFromPush(push({ dear: { ...dear, ...change } }), NOW);
    assert.deepEqual([p.dear, p.CE], [null, [call]], JSON.stringify(change));
  }
  for (const flag of [{ ...call.dear, side: "XX" }, { ...call.dear, pct: "1" }, 5]) assert.equal(picksFromPush(push({ CE: [{ ...call, dear: flag }] }), NOW).CE[0].dear, null);
});

test("a list from before 31 Dec 2026, without the holding plan, is still taken", () => {
  const old = ({ negation, until, ...x }) => x;
  const { price, negation, until, stay, day, own, crossed, stock, traded, ...oldRow } = row;
  const p = picksFromPush(push({ CE: [old(call)], PE: [old(put)], last: { day: "2026-12-29", rows: [oldRow] }, runs: undefined }), NOW);
  assert.deepEqual([p.CE[0].negation, p.CE[0].until, p.last.rows[0].stay, p.runs], [null, null, null, []]);
});

test("anything that is not right refuses the whole list", () => {
  const bad = {
    "wrong version": { v: 2 }, "a day to come": { day: "2026-12-31", next: "2027-01-01" }, "an old day": { day: "2026-12-10" },
    "next before the day": { next: "2026-12-30" }, "no time": { at: "25:15" }, "no NIFTY": { nifty: null },
    "unknown word": { nifty: { ...push().nifty, word: "fine" } }, "no put side": { PE: undefined }, "four names": { CE: [call, call, call, call] },
    "a put level above the price": { PE: [{ ...put, level: 3030 }] }, "a call level below the price": { CE: [{ ...call, level: 141 }] },
    "a call among the puts": { PE: [{ ...put, option: "25 Jan 3000 CE" }] }, "no price": { CE: [{ ...call, premium: 0 }] },
    "price as text": { CE: [{ ...call, premium: "5.22" }] }, "half a lot": { CE: [{ ...call, lot: 0.5 }] },
    "markup as a name": { CE: [{ ...call, sym: "<b>PNB" }] }, "a very long reason": { CE: [{ ...call, more: ["x".repeat(81)] }] },
    "an unknown gap": { last: { day: "2026-12-29", rows: [{ ...push().last.rows[0], unread: ["all"] }] } },
    "a call's negation above the price": { CE: [{ ...call, negation: 143 }] }, "a put's negation below the price": { PE: [{ ...put, negation: 2990 }] },
    "a last day that is no date": { CE: [{ ...call, until: "Monday" }] }, "an unknown state": { runs: [{ ...row, stay: "maybe" }] },
    "a state without its price": { runs: [{ ...row, price: null }] }, "a run without its list": { runs: [{ ...row, day: null }] },
    "too many runs": { runs: Array(19).fill(row) }, "runs that are no list": { runs: "x" },
    "more winners than trades": { result: { CE: [1, 2, 5] } }, "a broken last row": { last: { day: "2026-12-29", rows: [{ side: "PE" }] } },
  };
  for (const [what, change] of Object.entries(bad)) assert.equal(picksFromPush(push(change), NOW), null, what);
  for (const raw of [null, undefined, 5, "x", [], {}]) assert.equal(picksFromPush(raw, NOW), null);
});

test("the newest list stays: the same day may be sent again, an earlier day changes nothing", async () => {
  const store = {};
  const io = { nowMs: NOW, get: async (k) => store[k] || null, set: async (k, v) => { store[k] = v; return true; } };
  assert.equal((await ingestStockPicks(push(), io)).status, "PICKS_STORED");
  assert.equal((await ingestStockPicks(push({ CE: [] }), io)).status, "PICKS_STORED");
  assert.deepEqual(store[STOCK_PICKS_KEY].picks.CE, []);
  assert.deepEqual(await ingestStockPicks(push({ day: "2026-12-29", next: "2026-12-30" }), io), { ok: true, status: "PICKS_NOT_NEWER" });
  assert.equal(store[STOCK_PICKS_KEY].picks.day, "2026-12-30");
  assert.equal((await ingestStockPicks({}, io)).status, "PICKS_REJECTED");
  assert.equal((await ingestStockPicks(push(), { ...io, set: async () => false })).status, "PICKS_FAILED");
});

test("the page knows when a list is current, late or over", () => {
  const p = picksFromPush(push(), NOW);
  for (const [when, state] of [["2026-12-30T15:16", "CURRENT"], ["2026-12-31T09:20", "CURRENT"], ["2026-12-31T14:49", "CURRENT"],
    ["2026-12-31T14:50", "WAITING"], ["2027-01-01T09:00", "OLD"]]) assert.equal(picksState(p, IST(when)), state, when);
  const friday = { ...p, day: "2027-01-01", next: "2027-01-04" };
  assert.equal(picksState(friday, IST("2027-01-03T12:00")), "CURRENT", "over the weekend it is still the list for Monday");
  for (const [when, due] of [["2026-12-31T14:44", false], ["2026-12-31T14:45", true], ["2026-12-31T15:44", true], ["2026-12-31T15:45", false],
    ["2027-01-02T15:20", false]]) assert.equal(newListExpected(p, IST(when)), due, when);
  assert.equal(newListExpected(p, NOW), false, "today's list is already here");
  assert.equal(newListExpected(null, NOW), true);
});

test("the prices of the session belong to the names of the list before, and only today", () => {
  const at = IST("2026-12-31T13:22");
  const pushed = { v: 1, day: "2026-12-31", at: "13:20", rows: [{ ...row, day: "2026-12-30", key: "x", own: true, stay: "wrong", crossed: "13:05" }] };
  const live = liveFromPush(pushed, at);
  assert.deepEqual(live.rows, [{ ...row, day: "2026-12-30", own: true, stay: "wrong", crossed: "13:05" }]);
  const bad = [{ v: 2 }, { day: "2026-12-30" }, { at: "1320" }, { rows: [] }, { rows: "x" }, { rows: Array(25).fill(pushed.rows[0]) }, { rows: [{ ...row, day: null }] },
    { rows: [{ ...pushed.rows[0], own: "yes" }] }, { rows: [{ ...pushed.rows[0], stock: 0 }] }, { rows: [{ ...pushed.rows[0], negation: null }] }];
  for (const change of bad) assert.equal(liveFromPush({ ...pushed, ...change }, at), null, JSON.stringify(change).slice(0, 60));
  const p = picksFromPush(push(), NOW);
  const shown = liveFor(p, live, at);
  assert.deepEqual([shown.at, shown.late, shown.of("2026-12-30", "PE", "TCS").crossed, shown.of("2026-12-30", "CE", "TCS")], ["13:20", false, "13:05", null]);
  assert.equal(liveFor(p, live, IST("2026-12-31T13:40")).late, true);
  assert.equal(liveFor(p, live, IST("2027-01-01T09:21")), null, "yesterday's prices are never shown as today's");
  const today = { ...p, day: "2026-12-31", at: "13:20" };
  assert.equal(liveFor(today, live, at), null, "the new list has its own lines");
  assert.equal(liveFor({ ...today, at: "13:15" }, live, at).at, "13:20", "until newer prices come");
  assert.equal(liveFor({ ...today, at: "13:15", settled: "13:20" }, live, at), null);
  assert.equal(liveFor(p, null, at), null);
  assert.deepEqual(["2026-12-31T09:19", "2026-12-31T09:20", "2026-12-31T15:29", "2026-12-31T15:30", "2027-01-02T11:00"].map((w) => pricesExpected(IST(w))),
    [false, true, true, false, false]);
});

test("the check of 15:15 is an extra about the names of this list", () => {
  const check = { at: "15:15", CE: [{ sym: call.sym, ok: true, why: "" }], PE: [{ sym: push().PE[0].sym, ok: false, why: "green candle" }] };
  const p = picksFromPush(push({ at: "14:45", check, settled: "15:15" }), NOW);
  assert.deepEqual([p.check, p.settled, settling(p, NOW)], [check, "15:15", "DONE"]);
  const early = picksFromPush(push({ at: "14:45" }), NOW);
  assert.deepEqual([early.check, early.settled, settling(picksFromPush(push(), NOW), NOW)], [null, null, "DONE"]);
  assert.deepEqual(["2026-12-30T14:47", "2026-12-30T15:29", "2026-12-30T15:30", "2026-12-31T08:00"].map((w) => settling(early, IST(w))), ["OPEN", "OPEN", "MISSED", "MISSED"]);
  for (const change of [{ at: "x" }, { CE: [] }, { CE: [{ sym: "OTHER", ok: true, why: "" }] }, { PE: [{ ...check.PE[0], ok: "no" }] }, { PE: [{ ...check.PE[0], why: 5 }] }]) {
    const q = picksFromPush(push({ at: "14:45", check: { ...check, ...change } }), NOW);
    assert.deepEqual([q.check, q.CE], [null, [call]], JSON.stringify(change));
  }
});

test("POST /api/poll takes the list with the header secret only and starts no refresh; GET /api/nifty-oi?stockPicks=1 gives it back", async () => {
  const { createPollHandler } = await import("../api/poll.js");
  const before = process.env.TV_WEBHOOK_SECRET;
  const realFetch = globalThis.fetch;
  process.env.TV_WEBHOOK_SECRET = "test-secret";
  const answer = () => ({ setHeader() {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });
  try {
    const store = {};
    let refreshes = 0;
    const h = createPollHandler({
      now: () => NOW, // in the live session: a bad list must not turn into a normal poll
      refresh: async () => { refreshes += 1; return { ok: false }; },
      ingestStockPicks: (raw, o) => ingestStockPicks(raw, { ...o, get: async (k) => store[k] || null, set: async (k, v) => { store[k] = v; return true; } }),
    });
    const send = async (body, headers = { "x-webhook-secret": "test-secret", "x-poll-source": "vm-stocks" }, query = {}) => {
      const r = answer();
      await h({ method: "POST", headers, query, body }, r);
      return r;
    };
    const first = await send({ stockPicks: push() });
    assert.equal(first.code, 200, JSON.stringify(first.body));
    assert.deepEqual([first.body.status, first.body.day], ["PICKS_STORED", "2026-12-30"]);
    assert.equal((await send({ stockPicks: null })).code, 422);
    assert.equal((await send({ stockPicks: push() }, {})).code, 401);
    assert.equal((await send({ stockPicks: push() }, {}, { key: "test-secret" })).code, 401, "header secret only");
    const prices = await (async () => {
      const r = answer();
      await createPollHandler({ now: () => NOW, refresh: async () => { refreshes += 1; return { ok: false }; },
        ingestStockLive: (raw, o) => ingestStockLive(raw, { ...o, set: async (k, v) => { store[k] = v; return true; } }) })(
        { method: "POST", headers: { "x-webhook-secret": "test-secret" }, query: {}, body: { stockLive: { v: 1, day: "2026-12-30", at: "15:10", rows: [row] } } }, r);
      return r;
    })();
    assert.deepEqual([prices.code, prices.body.status], [200, "PRICES_STORED"]);
    assert.equal(refreshes, 0);

    const { default: niftyOi } = await import("../api/nifty-oi.js");
    let asked = [];
    let stored = store[STOCK_PICKS_KEY];
    globalThis.fetch = async (url, { body }) => {
      asked.push(String(url));
      const of = JSON.parse(body)[1] === STOCK_LIVE_KEY ? store[STOCK_LIVE_KEY] : stored;
      return { ok: true, status: 200, json: async () => ({ result: of ? JSON.stringify(of) : null }), text: async () => "" };
    };
    const read = async () => { const r = answer(); await niftyOi({ method: "GET", headers: {}, query: { stockPicks: "1" } }, r); return r; };
    const got = await read();
    assert.equal(got.code, 200);
    assert.deepEqual(got.body, JSON.parse(JSON.stringify({ success: true, picks: stored.picks, live: store[STOCK_LIVE_KEY].live })));
    assert.ok(asked.length === 2 && asked.every((u) => u.startsWith("https://redis.test.invalid")), `two stored reads, nothing else: ${asked}`);
    stored = null;
    assert.deepEqual((await read()).body, { success: false, reason: "NO_PICKS" });
  } finally {
    globalThis.fetch = realFetch;
    if (before === undefined) delete process.env.TV_WEBHOOK_SECRET; else process.env.TV_WEBHOOK_SECRET = before;
  }
});
