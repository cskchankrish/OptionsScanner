/**
 * Synergy entries that wait for a dip and a 5-minute turn (src/waitForTurn.js), from the TradingView alert to the
 * order sent to the Algo. All I/O is injected: no network, no real orders.
 */
import test from "node:test";
import assert from "node:assert/strict";

for (const k of [
  "UPSTASH_REDIS_REST_URL", "KV_REST_API_URL", "REDIS_REST_URL", "UPSTASH_REDIS_URL",
  "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_TOKEN", "REDIS_REST_TOKEN", "UPSTASH_REDIS_TOKEN",
  "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "FLOW_MAX_AGE_SEC", "SYNERGY_WAIT_FOR_TURN",
  "FLOW_BRIDGE_ENABLED", "FLOW_BRIDGE_URL", "FLOW_BRIDGE_SECRET", "FLOW_BRIDGE_DECISIONS", "FLOW_BRIDGE_TIMEOUT_MS",
]) delete process.env[k];

const webhook = await import("../api/tv-webhook.js");
const { createPollHandler } = await import("../api/poll.js");
const { buildSignalEvent, aggregate } = await import("../src/scorecard.js");
const { tvSignalTone } = await import("../src/tvSignalTone.js");
const W = await import("../src/waitForTurn.js");

const DATE = "2026-12-28"; // a Monday
const at = (hhmm, sec = 0) => Date.parse(`${DATE}T${hhmm}:${String(sec).padStart(2, "0")}+05:30`);
const min = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
const RANGE = { status: "OK", date: DATE, band50: [24850, 25150], band80: [24780, 25220] };

// A buy at 25000 with the stop at 24950 (50 points), T1 25125, T2 25230: the dip is 10 points, 24990.
const BUY = { dir: "LONG", entry: 25000, stop: 24950, t1: 25125, from: min("11:30") };
/** Candles from 11:30 on, as [open, high, low, close]. */
const candles = (...rows) => rows.map((r, i) => [min("11:30") + 5 * i, ...r]);
const DIP = [25000, 25004, 24985, 24988];
const QUIET = [24988, 24995, 24980, 24986]; // no close above DIP's high
const TURN = [24986, 25001, 24984, 24999]; // closes above QUIET's high of 24995
const play = (rows, over = {}) => W.replayTurn({ ...BUY, bars: W.readCandles(candles(...rows)), ...over });

// ── the rule ──

test("a buy is entered at the close of the first candle that turns up after a dip; the stop stays", () => {
  assert.deepEqual(play([DIP, QUIET, TURN]), { state: "ENTER", at: min("11:45"), price: 24999, risk: 49, dipAt: min("11:35") });
  // the dip candle itself can never be the turn, however strongly it closes
  assert.equal(play([[25000, 25030, 24985, 25029]]).state, "WAIT");
  // without a dip a strong close is not a turn
  assert.equal(play([[25000, 25010, 24995, 25008], [25008, 25030, 25005, 25029]]).state, "WAIT");
});

test("a sell is the exact mirror image", () => {
  const flip = (r) => [50000 - r[0], 50000 - r[2], 50000 - r[1], 50000 - r[3]];
  const sell = { dir: "SHORT", entry: 25000, stop: 25050, t1: 24875 };
  assert.deepEqual(play([DIP, QUIET, TURN].map(flip), sell), { state: "ENTER", at: min("11:45"), price: 25001, risk: 49, dipAt: min("11:35") });
});

test("the dip counts from the exact level shown in the message, for a buy and for a sell", () => {
  const touch = (dir, entry, stop, level) => W.replayTurn({ dir, entry, stop, t1: dir === "LONG" ? entry + 130 : entry - 130, from: min("11:30"), bars: W.readCandles(candles([entry, Math.max(entry, level), Math.min(entry, level), entry])) }).dipAt;
  assert.equal(W.planWait({ fused: signal({ entryPrice: 24922.75, stopLoss: 24861.25, target1Price: 25050, target2Price: 25160 }), date: DATE, nowMin: min("11:30") }).wait.dip, 24910.45);
  assert.equal(touch("LONG", 24922.75, 24861.25, 24910.45), min("11:35"));
  assert.equal(touch("LONG", 24922.75, 24861.25, 24910.5), null);
  assert.equal(touch("SHORT", 24922.75, 24984.25, 24935.05), min("11:35"));
  assert.equal(touch("SHORT", 24922.75, 24984.25, 24935), null);
  // and exactly 1.5 stop distances of room are enough
  assert.equal(W.roomToRange({ dir: "LONG", entry: 24922.75, stop: 24861.25, date: DATE, dayFixed: { ...RANGE, band50: [24800, 25015] } }).room, 1.5);
});

test("dropped when the stop or T1 is touched first, the turn is too far from the stop, or the hour is over", () => {
  assert.deepEqual(play([DIP, [24988, 24990, 24950, 24985]]), { state: "CANCEL", why: "STOP", at: min("11:40"), dipAt: min("11:35") });
  assert.equal(play([[25000, 25125, 24999, 25100]]).why, "TARGET");
  assert.equal(play([[25000, 25001, 24980, 24985], [24985, 25130, 24984, 25126]]).why, "TARGET", "a turn that closes beyond T1");
  assert.equal(play([[25000, 25001, 24980, 24985], [24985, 25126, 24984, 25060]]).why, "TARGET", "T1 was touched before the turn was complete");
  assert.equal(play([[25000, 25004, 24960, 24988], [24988, 25030, 24984, 25021]], { stop: 24900 }).why, "RISK");
  assert.deepEqual(play(Array(12).fill([25000, 25004, 24995, 25000])), { state: "CANCEL", why: "TIME", at: min("12:30"), dipAt: null });
  assert.equal(play(Array(9).fill([25000, 25004, 24995, 25000]), { from: min("14:30"), bars: Array.from({ length: 9 }, (_, i) => ({ m: min("14:30") + 5 * i, o: 25000, h: 25004, l: 24995, c: 25000 })) }).at, min("15:15"), "never past 15:15");
});

test("a missing candle stops the judging instead of being skipped; a broken one counts as missing", () => {
  const bars = W.readCandles([...candles(DIP), [min("11:40"), ...TURN]]);
  assert.deepEqual(W.replayTurn({ ...BUY, bars }), { state: "WAIT", dipAt: min("11:35"), missing: min("11:35") });
  assert.deepEqual(W.readCandles([[690, 1, 2, 3, 1], [691, 5, 6, 4, 5], [695, 5, 4, 3, 5], "x", null, [700, 5, 6, 4, null]]), []);
  assert.deepEqual(W.readCandles(undefined), []);
});

const signal = (over = {}) => ({ grade: "SYNERGY_BULL", direction: "LONG", timeframe: "15", entryPrice: 25000, stopLoss: 24950, target1Price: 25125, target2Price: 25230, istTime: `${DATE}T11:30`, ...over });
const plan = (over = {}, x = {}) => W.planWait({ fused: signal(over), dayFixed: RANGE, date: DATE, nowMin: min("11:30"), ...x });

test("at the signal: room to the edge of the 10:00 range decides between waiting and skipping", () => {
  const ok = plan();
  assert.equal(ok.decision, "WAIT_FOR_TURN");
  assert.deepEqual([ok.wait.dip, ok.wait.until, ok.wait.room], [24990, min("12:30"), { edge: 25150, room: 3 }]);
  // 25080 leaves 70 points to 25150 with a stop of 50: 1.4 stop distances
  const near = { entryPrice: 25080, stopLoss: 25030, target1Price: 25205, target2Price: 25310 };
  assert.equal(plan(near).decision, "SKIP_NO_ROOM");
  assert.match(plan(near).reasoning, /top of today's likely range \(25150\): only 1\.4x the stop distance is left, 1\.5x is needed/);
  assert.match(plan({ ...near, entryPrice: 25160, stopLoss: 25110, target1Price: 25285, target2Price: 25390 }).reasoning, /price is already past it/);
  // a sell looks at the bottom
  const low = { direction: "SHORT", entryPrice: 24900, stopLoss: 24950, target1Price: 24775, target2Price: 24620 };
  assert.match(plan(low).reasoning, /bottom of today's likely range \(24850\): only 1\.0x/);
  // before 10:00, or without today's range, there is nothing to compare with
  assert.equal(plan({ ...near, istTime: `${DATE}T09:45` }, { nowMin: min("09:45") }).decision, "WAIT_FOR_TURN");
  for (const dayFixed of [null, { status: "MISSED" }, { ...RANGE, date: "2026-12-24" }]) assert.equal(plan(near, { dayFixed }).decision, "WAIT_FOR_TURN");
});

test("at the signal: skipped when no turn can finish by 15:15, the stop is over 120 points, or a level is missing", () => {
  assert.equal(plan({ istTime: `${DATE}T15:00` }, { nowMin: min("15:00") }).decision, "WAIT_FOR_TURN");
  assert.equal(plan({ istTime: `${DATE}T15:15` }, { nowMin: min("15:15") }).decision, "SKIP_NO_TIME");
  assert.match(plan({ istTime: `${DATE}T11:15` }, { nowMin: min("13:00") }).reasoning, /came too late: the wait for this signal ended at 12:15/);
  assert.equal(plan({ stopLoss: 24879 }).decision, "SKIP_STOP_TOO_WIDE");
  for (const over of [{ stopLoss: null }, { target1Price: null }, { target2Price: null }, { stopLoss: 25010 }, { target1Price: 24990 }]) {
    assert.equal(plan(over).decision, "SKIP_BAD_LEVELS", JSON.stringify(over));
  }
});

test("the wait starts at the signal candle's close, also for a late alert or a clock a second behind", () => {
  assert.equal(W.signalMinute(`${DATE}T11:30`, DATE, min("11:30")), min("11:30"));
  assert.equal(W.signalMinute(`${DATE}T11:30`, DATE, min("11:29")), min("11:30"));
  assert.equal(W.signalMinute(`${DATE}T11:30`, DATE, min("11:47")), min("11:30"));
  for (const bad of [undefined, "11:30:01 am", "2026-12-24T11:30", `${DATE}T12:30`]) assert.equal(W.signalMinute(bad, DATE, min("11:32")), min("11:30"));
});

test("every minute: the 10:00 signal gets its room check once the range is saved; late or missing candles never trade", () => {
  const wait = { ...plan({ istTime: `${DATE}T10:00`, entryPrice: 25100, stopLoss: 25050, target1Price: 25225, target2Price: 25330 }, { dayFixed: { status: "EARLY" }, nowMin: min("10:00") }).wait };
  const look = (dayFixed) => W.stepWait({ wait, bars: [], dayFixed, nowMin: min("10:01"), nowSec: min("10:01") * 60 + 24 });
  assert.equal(look(undefined).state, "WAIT");
  assert.equal(look(RANGE).why, "ROOM");
  const w = plan().wait;
  const bars = W.readCandles(candles(DIP, QUIET, TURN));
  const step = (sec, x = {}) => W.stepWait({ wait: w, bars, nowMin: Math.floor(sec / 60), nowSec: sec, ...x });
  assert.equal(step(min("11:45") * 60 + 24).state, "ENTER");
  assert.equal(step(min("11:47") * 60 + 24).state, "ENTER", "one or two lost pushes are fine");
  assert.equal(step(min("11:48") * 60 + 24).why, "LATE");
  assert.match(step(min("11:48") * 60 + 24).reasoning, /The turn came at 11:45, but it could only be acted on 204 seconds later/);
  assert.equal(step(min("12:32") * 60, { bars: [] }).state, "WAIT");
  assert.equal(step(min("12:33") * 60, { bars: [] }).why, "NO_DATA");
  assert.match(step(min("12:33") * 60, { bars: [] }).reasoning, /The 5-minute candles stopped arriving/);
  assert.match(step(min("12:33") * 60, { bars: W.readCandles(candles(DIP, QUIET)) }).reasoning, /The 5-minute candle of 11:40 never arrived/);
});

// ── from the alert to the order ──

const SECRET = "wait-test-secret";
const ON = { SYNERGY_WAIT_FOR_TURN: "true", FLOW_BRIDGE_ENABLED: "true", FLOW_BRIDGE_URL: "https://algo.example.test/flow", FLOW_BRIDGE_SECRET: "k", TV_WEBHOOK_SECRET: SECRET };
const alert = (over = {}) => ({ secret: SECRET, sym: "NSE:NIFTY", tf: "15", dir: "LONG", grade: "SYNERGY_BULL", close: 25000, sl: 24950, cappedSl: 24950, rDist: 50, t1Dist: 125, t2Dist: 230, t: `${DATE}T11:30`, ...over });
const chain = (ms, over = {}) => JSON.stringify({ snapshotAt: ms - 3000, snapshotSource: "vm-push", pcr: 1.1, corridor: { deltaPCR: 1.4, floorStrike: 24800, roofStrike: 25300 }, futures: { quadrant: "LONG_BUILDUP" }, dayFixed: RANGE, ...over });

/** A run with its own clock, store and Algo. `push(hhmm, rows)` is one minute's push from the VM. */
function run(env, fn) {
  return async () => {
    const prev = Object.fromEntries(Object.keys({ ...ON, ...env }).map((k) => [k, process.env[k]]));
    Object.assign(process.env, { TV_WEBHOOK_SECRET: SECRET, ...env });
    const store = {};
    const lists = {};
    const redis = {
      async get(k) { return store[k] ?? null; },
      async set(k, v, o = {}) { if (o.nx && k in store) return null; store[k] = v; return "OK"; },
      async del(k) { delete store[k]; return 1; },
      async lpush(k, v) { (lists[k] ||= []).unshift(v); return lists[k].length; },
      async ltrim() { return "OK"; },
      async lrange(k) { return lists[k] || []; },
    };
    const x = { store, lists, sent: [], orders: [], now: at("11:30", 2), snap: {} };
    webhook.setRedisClientForTesting(redis);
    webhook.setWebhookDepsForTesting({
      now: () => x.now,
      isLiveMarket: async () => false,
      refresh: async () => ({ ok: false, error: "none in tests" }),
      sendText: async (t) => { x.sent.push(t); return true; },
      bridgeFetch: async (url, init) => { x.orders.push(JSON.parse(init.body)); return new Response(JSON.stringify({ status: "accepted", mode: "live", orderRef: "1" }), { status: 200 }); },
      newTradeId: () => `ft-${x.orders.length + 1}`,
    });
    const fresh = () => { store["nifty:flow:latest"] = chain(x.now, x.snap); };
    x.alert = async (over, hhmm = "11:30") => {
      x.now = at(hhmm, 2); fresh();
      const res = { statusCode: 200, setHeader() { return this; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
      await webhook.default({ method: "POST", body: JSON.stringify(alert({ t: `${DATE}T${hhmm}`, ...over })), query: {}, headers: {} }, res);
      return res.body;
    };
    x.push = async (hhmm, rows, { date = DATE, spentMs = 0 } = {}) => {
      x.now = at(hhmm, 24); fresh();
      return webhook.stepWaitingEntry({ candles: rows && { date, bars: candles(...rows) }, requestStartMs: Date.now() - spentMs });
    };
    x.status = async () => {
      const res = { setHeader() { return this; }, status() { return this; }, json(b) { this.body = b; return this; } };
      await webhook.default({ method: "GET", query: { status: "1" }, headers: {} }, res);
      return res.body.waitForTurn;
    };
    try { await fn(x); } finally {
      webhook.setRedisClientForTesting(null);
      webhook.setWebhookDepsForTesting(null);
      for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
}

test("off by default: the order goes out at the signal, exactly as before", run({ ...ON, SYNERGY_WAIT_FOR_TURN: "" }, async (x) => {
  const r = await x.alert();
  assert.equal(r.decision, "EXECUTE_HIGH_CONVICTION_SYNERGY");
  assert.equal(x.orders.length, 1);
  assert.equal(x.store[W.WAIT_KEY], undefined);
  assert.deepEqual(await x.push("11:45", [DIP, QUIET, TURN]), { status: "OFF" });
  assert.deepEqual(await x.status(), { enabled: false, waiting: null });
}));

test("on: no order at the signal; at the turn one order with the turn's price and the signal's stop and targets", run(ON, async (x) => {
  const r = await x.alert();
  assert.equal(r.decision, "WAIT_FOR_TURN");
  assert.equal(r.recommendedLots, 0);
  assert.equal(r.fusedVerdict.wouldBe.decision, "EXECUTE_HIGH_CONVICTION_SYNERGY");
  assert.equal(x.orders.length, 0);
  assert.equal(x.store["nifty:tv:active_trade"], undefined, "no position is claimed while waiting");
  assert.ok(!JSON.stringify(x.store).includes(SECRET), "the secret is never stored");
  const s = await x.status();
  assert.deepEqual([s.enabled, s.waiting.from, s.waiting.until, s.waiting.dip], [true, "11:30", "12:30", 24990]);

  assert.deepEqual(await x.push("11:31", []), { status: "WAITING", dipAt: null });
  assert.deepEqual(await x.push("11:40", [DIP, QUIET]), { status: "WAITING", dipAt: "11:35" });
  assert.equal(x.orders.length, 0);
  assert.deepEqual(await x.push("11:45", [DIP, QUIET, TURN]), { status: "TURN", decision: "EXECUTE_HIGH_CONVICTION_SYNERGY" });
  assert.equal(x.orders.length, 1);
  const o = x.orders[0];
  assert.deepEqual([o.dir, o.entry, o.sl, o.t1, o.t2, o.lots, o.ts], ["LONG", 24999, 24950, 25125, 25230, 1, at("11:45", 24)]);
  const t = JSON.parse(x.store["nifty:tv:active_trade"]);
  assert.deepEqual([t.entryPrice, t.riskPoints, t.target1Dist, t.execution.status], [24999, 49, 126, "ACCEPTED"]);

  // the same candles again, and the same alert sent again, never make a second order
  assert.deepEqual(await x.push("11:46", [DIP, QUIET, TURN]), { status: "NONE" });
  delete x.store["nifty:tv:active_trade"];
  assert.equal((await x.alert()).decision, "SKIP_REPEATED");
  assert.deepEqual(await x.push("11:46", [DIP, QUIET, TURN]), { status: "NONE" });
  assert.equal(x.orders.length, 1);
}));

test("a turn found with too little of the request left is ordered on the next minute's push", run(ON, async (x) => {
  await x.alert();
  assert.deepEqual(await x.push("11:45", [DIP, QUIET, TURN], { spentMs: 8000 }), { status: "NEXT_PUSH" });
  assert.equal(x.orders.length, 0);
  assert.equal((await x.push("11:46", [DIP, QUIET, TURN])).status, "TURN");
  assert.equal(x.orders.length, 1);
}));

test("a store error after the decision never loses the order; a signal replaced meanwhile is not ordered", async (t) => {
  const patch = (x, over) => { const real = webhook.getRedisClient(); webhook.setRedisClientForTesting({ ...real, ...over(real) }); };
  await t.test("delete fails", run(ON, async (x) => {
    await x.alert();
    patch(x, () => ({ del: async () => { throw new Error("reset"); } }));
    assert.equal((await x.push("11:45", [DIP, QUIET, TURN])).status, "TURN");
    assert.equal((await x.push("11:46", [DIP, QUIET, TURN])).status, "DONE");
    assert.equal(x.orders.length, 1);
  }));
  await t.test("replaced during the look", run(ON, async (x) => {
    await x.alert();
    const newer = JSON.stringify({ id: "newer", tv: {}, wait: { date: DATE } });
    patch(x, (real) => ({ get: async (k) => { if (k === "nifty:flow:latest") x.store[W.WAIT_KEY] = newer; return real.get(k); } }));
    assert.equal((await x.push("11:45", [DIP, QUIET, TURN])).status, "DONE");
    assert.equal(x.orders.length, 0);
    assert.equal(x.store[W.WAIT_KEY], newer);
  }));
});

test("a waiting signal that no longer holds on the final data (SIGNAL_NEGATED) is dropped", run(ON, async (x) => {
  await x.alert();
  const other = await x.alert({ grade: "SIGNAL_NEGATED", negates: "SYNERGY_BULL", t: `${DATE}T11:15` });
  assert.equal(other.record.action, "LOG_ONLY", "another signal's alert changes nothing");
  assert.ok(x.store[W.WAIT_KEY]);
  const r = await x.alert({ grade: "SIGNAL_NEGATED", negates: "SYNERGY_BULL" });
  assert.equal(r.record.action, "WAIT_DROPPED");
  assert.match(x.sent.at(-1), /DROPPED, NO ORDER WAS SENT[\s\S]*no longer holds/);
  assert.deepEqual(await x.push("11:45", [DIP, QUIET, TURN]), { status: "NONE" });
  assert.equal(x.orders.length, 0);
}));

test("the end of a wait: a late or lost answer from the store never loses the order, and never makes two", async (t) => {
  /** `answer(applied, write)` stands for what the store answers to the marker's write. */
  const onMarker = (answer) => { const real = webhook.getRedisClient(); webhook.setRedisClientForTesting({ ...real, set: async (k, ...a) => k.startsWith(W.WAIT_DONE_PREFIX) ? answer(() => real.set(k, ...a)) : real.set(k, ...a) }); };
  const turn = [DIP, QUIET, TURN];
  await t.test("the winner of two pushes hears late that it won", run(ON, async (x) => {
    await x.alert();
    let n = 0;
    onMarker(async (write) => { const r = await write(); if (n++ === 0) await new Promise((ok) => setTimeout(ok, 40)); return r; });
    const both = await Promise.all([x.push("11:45", turn), x.push("11:45", turn)]);
    assert.deepEqual(both.map((b) => b.status).sort(), ["DONE", "TURN"]);
    assert.equal(x.orders.length, 1);
  }));
  await t.test("written, but the retried request answers that it exists already", run(ON, async (x) => {
    await x.alert();
    onMarker(async (write) => { await write(); return null; });
    assert.equal((await x.push("11:45", turn)).status, "TURN");
    assert.equal((await x.push("11:46", turn)).status, "NONE");
    assert.equal(x.orders.length, 1);
  }));
  await t.test("written, but the answer is an error", run(ON, async (x) => {
    await x.alert();
    onMarker(async (write) => { await write(); throw new Error("reset"); });
    assert.equal((await x.push("11:45", turn)).status, "TURN");
    assert.equal(x.orders.length, 1);
  }));
  await t.test("not written at all: nothing is lost, the next push orders", run(ON, async (x) => {
    await x.alert();
    let n = 0;
    onMarker(async (write) => { if (n++ === 0) throw new Error("down"); return write(); });
    await assert.rejects(x.push("11:45", turn));
    assert.equal(x.orders.length, 0);
    assert.equal((await x.push("11:46", turn)).status, "TURN");
    assert.equal(x.orders.length, 1);
  }));
});

test("SIGNAL_NEGATED counts also when it is handled before its signal, or when the store cannot be read", async (t) => {
  const negated = (x, over = {}) => x.alert({ grade: "SIGNAL_NEGATED", negates: "SYNERGY_BULL", ...over });
  await t.test("before the signal", run(ON, async (x) => {
    assert.equal((await negated(x)).record.action, "LOG_ONLY");
    const r = await x.alert();
    assert.equal(r.decision, "SKIP_NEGATED");
    assert.match(webhook.formatTelegramAlert(r.fusedVerdict), /SYNERGY BUY · SKIPPED, NO ORDER[\s\S]*no longer holds/);
    assert.deepEqual(await x.push("11:45", [DIP, QUIET, TURN]), { status: "NONE" });
    assert.equal(x.orders.length, 0);
  }));
  await t.test("the waiting signal could not be read: dropped with its message when it is looked at next", run(ON, async (x) => {
    await x.alert();
    const real = webhook.getRedisClient();
    webhook.setRedisClientForTesting({ ...real, get: async (k) => { if (k === W.WAIT_KEY) throw new Error("reset"); return real.get(k); } });
    assert.equal((await negated(x)).record.action, "LOG_ONLY");
    webhook.setRedisClientForTesting(real);
    assert.deepEqual(await x.push("11:45", [DIP, QUIET, TURN]), { status: "CANCELLED", why: "NEGATED" });
    assert.match(x.sent.at(-1), /DROPPED, NO ORDER WAS SENT[\s\S]*no longer holds/);
    assert.equal(x.orders.length, 0);
  }));
  await t.test("the other direction, another day or an unreadable time: the signal keeps waiting", run(ON, async (x) => {
    await x.alert();
    for (const over of [{ negates: "SYNERGY_BEAR" }, { t: "2026-12-24T11:30" }, { t: `${DATE}T11:31` }, { t: null }, { negates: "BEAR_TRAP_BUY" }]) {
      assert.equal((await negated(x, over)).record.action, "LOG_ONLY", JSON.stringify(over));
    }
    assert.equal((await x.push("11:45", [DIP, QUIET, TURN])).status, "TURN");
  }));
});

test("two pushes at the same moment make one order", run(ON, async (x) => {
  await x.alert();
  const both = await Promise.all([x.push("11:45", [DIP, QUIET, TURN]), x.push("11:45", [DIP, QUIET, TURN])]);
  assert.deepEqual(both.map((b) => b.status).sort(), ["DONE", "TURN"]);
  assert.equal(x.orders.length, 1);
}));

test("on: too close to the range edge, no order and nothing waits", run(ON, async (x) => {
  const r = await x.alert({ close: 25100, sl: 25050, cappedSl: 25050 });
  assert.equal(r.decision, "SKIP_NO_ROOM");
  assert.equal(x.store[W.WAIT_KEY], undefined);
  assert.equal(x.orders.length, 0);
  assert.match(webhook.formatTelegramAlert(r.fusedVerdict), /SYNERGY BUY · SKIPPED, NO ORDER[\s\S]*Too close to the top of today's likely range/);
}));

test("dropped: the stop level is touched before a turn; one message, no order", run(ON, async (x) => {
  await x.alert();
  assert.deepEqual(await x.push("11:40", [DIP, [24988, 24990, 24948, 24960]]), { status: "CANCELLED", why: "STOP" });
  assert.equal(x.orders.length, 0);
  assert.equal(x.sent.length, 1);
  assert.match(x.sent[0], /DROPPED, NO ORDER WAS SENT[\s\S]*Price touched the stop level 24950 by 11:40, before any turn/);
  assert.equal(JSON.parse(x.lists[`nifty:tv:signals:${DATE}`][0]).decision, "WAIT_CANCELLED");
  assert.deepEqual(await x.push("11:41", [DIP]), { status: "NONE" });
}));

test("at the turn every check runs again: option chain against it, or another trade open, means no order", async (t) => {
  await t.test("option chain", run(ON, async (x) => {
    await x.alert();
    x.snap = { corridor: { deltaPCR: 0.6, floorStrike: 24800, roofStrike: 25300 } };
    assert.deepEqual(await x.push("11:45", [DIP, QUIET, TURN]), { status: "TURN", decision: "VETO_DIVERGENT_SYNERGY" });
    assert.equal(x.orders.length, 0);
  }));
  await t.test("PCR limit", run(ON, async (x) => {
    await x.alert();
    x.snap = { pcr: 1.7 };
    assert.equal((await x.push("11:45", [DIP, QUIET, TURN])).decision, "VETO_EXTREME_PCR");
    assert.equal(x.orders.length, 0);
  }));
  await t.test("another trade", run(ON, async (x) => {
    await x.alert();
    x.store["nifty:tv:active_trade"] = JSON.stringify({ active: true, id: "ft-9", grade: "BEAR_TRAP_BUY", direction: "LONG", entryPrice: 24990 });
    assert.equal((await x.push("11:45", [DIP, QUIET, TURN])).decision, "BLOCKED_BY_ACTIVE_TRADE");
    assert.equal(x.orders.length, 0);
  }));
});

test("an open trade is never closed for a synergy that only waits, also with close-and-flip on", run({ ...ON, SIGNAL_FLIP_ENABLED: "true" }, async (x) => {
  const open = JSON.stringify({ active: true, id: "ft-9", grade: "BULL_TRAP_SELL", direction: "SHORT", entryPrice: 25020, stopLoss: 25070, target1Price: 24900 });
  x.store["nifty:tv:active_trade"] = open;
  assert.equal((await x.alert()).decision, "BLOCKED_BY_ACTIVE_TRADE");
  assert.equal(x.store[W.WAIT_KEY], undefined);
  delete x.store["nifty:tv:active_trade"];
  await x.alert();
  x.store["nifty:tv:active_trade"] = open; // opened while the synergy waited
  assert.equal((await x.push("11:45", [DIP, QUIET, TURN])).decision, "BLOCKED_BY_ACTIVE_TRADE");
  assert.equal(x.store["nifty:tv:active_trade"], open);
  assert.equal(x.orders.length, 0);
}));

test("a newer signal replaces the waiting one; candles of another day or none at all never trade", run(ON, async (x) => {
  await x.alert();
  const r = await x.alert({ close: 25010, sl: 24960, cappedSl: 24960 }, "11:45");
  assert.equal(r.fusedVerdict.replaces, "11:30 buy");
  assert.equal(JSON.parse(x.store[W.WAIT_KEY]).wait.from, min("11:45"));
  assert.equal((await x.push("11:50", [DIP, QUIET, TURN], { date: "2026-12-24" })).status, "WAITING");
  assert.equal((await x.push("11:51", null)).status, "WAITING");
  assert.deepEqual(await x.push("12:48", null), { status: "CANCELLED", why: "NO_DATA" });
  assert.equal(x.orders.length, 0);
}));

test("a replaced signal is over for good, also when its alert comes again after the newer one has ended", run(ON, async (x) => {
  await x.alert();
  await x.alert({ close: 25010, sl: 24986, cappedSl: 24986 }, "11:45");
  assert.equal((await x.push("11:50", [DIP, QUIET, QUIET, [24986, 24990, 24980, 24986]])).why, "STOP");
  assert.equal((await x.alert({ t: `${DATE}T11:30` }, "11:52")).decision, "SKIP_REPEATED");
  assert.deepEqual(await x.push("11:55", [DIP, QUIET, QUIET, QUIET, TURN]), { status: "NONE" });
  assert.equal(x.orders.length, 0);
}));

test("switched off while a signal waits: it is not ordered. A trap is never held", run(ON, async (x) => {
  await x.alert();
  process.env.SYNERGY_WAIT_FOR_TURN = "false";
  assert.deepEqual(await x.push("11:45", [DIP, QUIET, TURN]), { status: "OFF" });
  assert.equal(x.orders.length, 0);
  process.env.SYNERGY_WAIT_FOR_TURN = "true";
  assert.equal((await x.alert({ grade: "BEAR_TRAP_BUY" })).decision, "EXECUTE_TIER1_SCOUT");
  assert.equal(x.orders.length, 1);
}));

test("when the signal cannot be stored there is no order, not even if it was stored and only the answer got lost", async (t) => {
  /** The first write of a waiting signal is applied and then fails; `also` can make another write fail. */
  const breakStore = (also = () => false) => {
    const real = webhook.getRedisClient();
    let n = 0;
    webhook.setRedisClientForTesting({ ...real, set: async (k, ...a) => {
      if (also(k)) throw new Error("down");
      const r = await real.set(k, ...a);
      if (k === W.WAIT_KEY && n++ === 0) throw new Error("reset");
      return r;
    } });
  };
  await t.test("one lost answer", run(ON, async (x) => {
    breakStore();
    assert.equal((await x.alert()).decision, "SKIP_NOT_STORED");
    assert.equal((await x.alert()).decision, "SKIP_REPEATED");
    assert.deepEqual(await x.push("11:45", [DIP, QUIET, TURN]), { status: "NONE" });
    assert.equal(x.orders.length, 0);
  }));
  await t.test("the marker cannot be written either", run(ON, async (x) => {
    breakStore((k) => k.startsWith(W.WAIT_DONE_PREFIX));
    assert.equal((await x.alert()).decision, "SKIP_NOT_STORED");
    assert.deepEqual(await x.push("11:45", [DIP, QUIET, TURN]), { status: "NONE" });
    assert.equal(x.orders.length, 0);
  }));
  await t.test("the older signal goes on waiting", run(ON, async (x) => {
    await x.alert();
    breakStore();
    assert.equal((await x.alert({ close: 25010, sl: 24960, cappedSl: 24960 }, "11:45")).decision, "SKIP_NOT_STORED");
    assert.equal((await x.push("11:50", [DIP, QUIET, QUIET, TURN])).status, "TURN");
    assert.deepEqual([x.orders.length, x.orders[0].sl], [1, 24950]);
  }));
  await t.test("no store at all", run(ON, async (x) => {
    webhook.setRedisClientForTesting(null);
    const { fusedVerdict: f } = await x.alert();
    assert.ok(!String(f.decision).startsWith("EXECUTE"), f.decision);
    assert.equal(x.orders.length, 0);
  }));
});

test("an alert that comes after a newer one is already waiting does not replace it", run(ON, async (x) => {
  await x.alert({}, "11:45");
  assert.equal((await x.alert({ t: `${DATE}T11:30` }, "11:46")).decision, "SKIP_OLDER");
  assert.equal(JSON.parse(x.store[W.WAIT_KEY]).wait.from, min("11:45"));
}));

// ── messages, dashboard, scorecard, poll ──

test("the messages say plainly that nothing was ordered yet, and where the order came from", run(ON, async (x) => {
  const r = await x.alert();
  const wait = webhook.formatTelegramAlert(r.fusedVerdict);
  assert.match(wait, /SYNERGY BUY · WAIT, NO ORDER YET/);
  assert.match(wait, /a dip to `24990` or lower, then a 5-minute candle that closes above the high of the candle before it/);
  assert.match(wait, /\*Until:\* 12:30/);
  await x.push("11:45", [DIP, QUIET, TURN]);
  const done = webhook.formatTelegramAlert(JSON.parse(x.lists[`nifty:tv:signals:${DATE}`][0]));
  assert.match(done.split("\n")[1], /11:30 signal at `25000`, dip by 11:35, 5-minute turn at 11:45/);
  assert.match(done, /\*Turn Close \(spot\):\* `24999`/);
  assert.deepEqual(tvSignalTone(r.fusedVerdict), { kind: "INFO", icon: "⏳", note: "waiting for a dip and a turn — no order yet" });
  for (const decision of ["SKIP_NO_ROOM", "WAIT_CANCELLED"]) assert.equal(tvSignalTone({ decision, direction: "LONG" }).kind, "BLOCKED");
}));

test("scorecard: waiting and skipped signals have their own rows, shown only once there are any", () => {
  const cat = (decision) => buildSignalEvent({ ...signal(), decision }, at("11:30")).data.category;
  assert.deepEqual(["WAIT_FOR_TURN", "SKIP_NO_ROOM", "EXECUTE_MODERATE_SYNERGY"].map(cat), ["WAITING", "SKIPPED", "APPROVED"]);
  const rows = (decisions) => Object.keys(aggregate([{ date: DATE, events: decisions.map((d) => buildSignalEvent({ ...signal(), decision: d }, at("11:30"))), outcomes: {} }]).sections.SIGNAL.byDecision);
  assert.ok(!rows(["EXECUTE_MODERATE_SYNERGY"]).includes("WAITING"));
  assert.ok(rows(["WAIT_FOR_TURN"]).includes("WAITING"));
});

test("poll: a VM push hands its candles to the step; a failing step never costs the minute", async () => {
  const seen = [];
  const deps = (stepWaiting) => ({
    now: () => at("11:45", 22), getMarketSessionInfo: () => ({ isLiveMarket: true }),
    convertBundle: () => ({ ok: true, bundle: {}, meta: { unit: "shares" } }),
    refresh: async (o) => ({ ok: true, snapshotAt: o.now, payload: {} }), getFlowSnapshot: async () => null, setHeartbeat: async () => true,
    setNx: async () => true, del: async () => 0, sendText: async () => true, qstashKeys: () => [], pushEvent: async () => {}, setSourceStatus: async () => {}, env: {}, stepWaiting,
  });
  const call = async (step, body) => {
    process.env.TV_WEBHOOK_SECRET = SECRET;
    const res = { setHeader() { return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await createPollHandler(deps(step))({ method: "POST", headers: { "x-webhook-secret": SECRET, "x-poll-source": "vm-push" }, body, query: {} }, res);
    delete process.env.TV_WEBHOOK_SECRET;
    return res;
  };
  const candles5 = { date: DATE, bars: candles(DIP) };
  const ok = await call(async (a) => { seen.push(a); return { status: "WAITING" }; }, { upstox: { candles5 } });
  assert.deepEqual([ok.code, ok.body.waitForTurn, seen[0].candles], [200, { status: "WAITING" }, candles5]);
  const bad = await call(async () => { throw new Error("boom"); }, { upstox: {} });
  assert.deepEqual([bad.code, bad.body.status, bad.body.waitForTurn.status], [200, "LIVE_POLL_SUCCESS", "ERROR"]);
  await call(async (a) => { seen.push(a); return {}; }, {});
  assert.equal(seen[1].candles, undefined, "a poll without a VM push has no candles: it can only end an overdue wait");
  assert.equal((await call(webhook.stepWaitingEntry, { upstox: {} })).body.waitForTurn, undefined, "switched off: nothing in the answer");
});
