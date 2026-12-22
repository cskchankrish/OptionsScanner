/**
 * Per-minute timeline storage (19-Dec-2026, Upstash plan): src/timelineStore.js, the hash path in
 * api/nifty-oi.js (write only changed minutes, read only missing ones, snapshots without the
 * timeline) and the readers that put it back.
 */
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

for (const k of [
  "UPSTASH_REDIS_REST_URL", "KV_REST_API_URL", "REDIS_REST_URL", "UPSTASH_REDIS_URL",
  "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_TOKEN", "REDIS_REST_TOKEN", "UPSTASH_REDIS_TOKEN",
  "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "POLL_PUSH_FRESH_SEC", "POLL_MIN_INTERVAL_SEC", "TIMELINE_STORE",
]) delete process.env[k];
const FAKE_REDIS = "https://fake-redis.invalid";
process.env.UPSTASH_REDIS_REST_URL = FAKE_REDIS;
process.env.UPSTASH_REDIS_REST_TOKEN = "fake-token";

const store = await import("../src/timelineStore.js");
const { convertUpstoxBackfill } = await import("../src/upstoxBackfill.js");
const { convertUpstoxBundle, PUSH_SOURCE } = await import("../src/upstoxBundle.js");
const mod = await import("../api/nifty-oi.js");
const { hasTickForMinute } = await import("../api/poll.js");

const FIX = JSON.parse(fs.readFileSync(new URL("./fixtures/upstox-bundle-2026-12-04.json", import.meta.url), "utf8"));
const NOW = FIX.nowMs; // 04-Dec-2026 10:38:10 IST → minute 638
const NOW_MIN = 638;
const DATE_KEY = "4-12-2026";
const ISO = "2026-12-04";
const HASH = `nifty:tl:${ISO}`;
const BF_HASH = `nifty:tl:bf:${ISO}`;
const BLOB = `nifty_timeline_v2_${DATE_KEY}`;

/** In-memory Upstash: strings, hashes, the REST path forms and the command form. */
function fakeRedis() {
  const strings = new Map();
  const hashes = new Map();
  const log = [];
  const run = (cmd) => {
    const [op, key, ...a] = cmd;
    log.push(cmd.slice(0, 2).concat(op === "HMGET" ? a : []));
    switch (op) {
      case "GET": return strings.has(key) ? strings.get(key) : null;
      case "SET": {
        if (a.includes("NX") && (strings.has(key) || hashes.has(key))) return null;
        strings.set(key, a[0]); return "OK";
      }
      case "DEL": { const had = strings.delete(key) || hashes.delete(key); return had ? 1 : 0; }
      case "HSET": {
        const h = hashes.get(key) || new Map(); let created = 0;
        for (let i = 0; i < a.length; i += 2) { if (!h.has(a[i])) created++; h.set(a[i], a[i + 1]); }
        hashes.set(key, h); return created;
      }
      case "HGETALL": { const h = hashes.get(key); return h ? [...h.entries()].flat() : []; }
      case "HKEYS": { const h = hashes.get(key); return h ? [...h.keys()] : []; }
      case "HMGET": { const h = hashes.get(key) || new Map(); return a.map((f) => (h.has(f) ? h.get(f) : null)); }
      case "HLEN": return hashes.get(key)?.size || 0;
      case "EXPIRE": return hashes.has(key) || strings.has(key) ? 1 : 0;
      default: return null;
    }
  };
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" } });
    if (u.startsWith(FAKE_REDIS)) {
      const set = u.match(/\/set\/([^?]+)/);
      if (set) { const k = decodeURIComponent(set[1]); log.push(["SET", k]); strings.set(k, init.body); return json({ result: "OK" }); }
      const get = u.match(/\/get\/([^?]+)/);
      if (get) { const k = decodeURIComponent(get[1]); log.push(["GET", k]); return json({ result: strings.has(k) ? strings.get(k) : null }); }
      let cmd = null;
      try { cmd = JSON.parse(init.body || "null"); } catch { cmd = null; }
      return json({ result: Array.isArray(cmd) ? run(cmd) : null });
    }
    return new Response("blocked", { status: 403 });
  };
  const command = async (cmd) => run(cmd);
  const hashTicks = (k) => [...(hashes.get(k) || new Map()).values()].map((v) => JSON.parse(v)).sort((x, y) => x.minutes - y.minutes);
  return { strings, hashes, log, fetchFn, command, hashTicks };
}

async function withEnv(r, mode, fn) {
  const realFetch = globalThis.fetch;
  const prevMode = process.env.TIMELINE_STORE;
  if (mode) process.env.TIMELINE_STORE = mode; else delete process.env.TIMELINE_STORE;
  globalThis.fetch = r.fetchFn;
  mock.timers.enable({ apis: ["Date"], now: NOW });
  mod.__resetSessionStateForTests();
  mod.__setSwingCaptureForTests(async () => ({ status: "SKIPPED_IN_TEST" }));
  mod.__setPrevCloseLoaderForTests(async () => null);
  try {
    return await fn();
  } finally {
    mod.__setSwingCaptureForTests(null);
    mod.__setPrevCloseLoaderForTests(null);
    mock.timers.reset();
    globalThis.fetch = realFetch;
    if (prevMode === undefined) delete process.env.TIMELINE_STORE; else process.env.TIMELINE_STORE = prevMode;
    mod.__resetSessionStateForTests();
  }
}

const bundle = () => convertUpstoxBundle(FIX.upstox, { nowMs: NOW }).bundle;
const refresh = () => mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, deadlineMs: Date.now() + 12000, source: PUSH_SOURCE, nseBundle: bundle() });
const tick = (m, extra = {}) => ({ time: `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`, minutes: m, putWriting: m, callWriting: 1, netDiff: m - 1, spot: 25000 + m, isLiveTick: true, ...extra });
const morning = (to = NOW_MIN - 1) => { const out = []; for (let m = 555; m <= to; m++) out.push(tick(m)); return out; };

// ── src/timelineStore.js ──

test("mode: blob | both | hash, anything else is hash", () => {
  assert.equal(store.timelineStoreMode({}), "hash");
  assert.equal(store.timelineStoreMode({ TIMELINE_STORE: "HASH" }), "hash");
  assert.equal(store.timelineStoreMode({ TIMELINE_STORE: "blob" }), "blob");
  assert.equal(store.timelineStoreMode({ TIMELINE_STORE: "nonsense" }), "hash");
});

test("date keys: d-m-yyyy, dd-mm-yyyy, slashes and ISO all map to one hash per day", () => {
  assert.equal(store.isoOfDateKey("4-12-2026"), "2026-12-04");
  assert.equal(store.isoOfDateKey("04-12-2026"), "2026-12-04");
  assert.equal(store.isoOfDateKey("4/12/2026"), "2026-12-04");
  assert.equal(store.isoOfDateKey("2026-12-04"), "2026-12-04");
  assert.equal(store.isoOfDateKey("Dec 4"), null);
});

test("write sends only the given minutes; read fetches only the missing ones", async () => {
  const r = fakeRedis();
  const day = morning(570);
  assert.deepEqual(await store.writeHashTicks(r.command, HASH, day), day.map((t) => t.minutes));
  assert.deepEqual(await store.readHashTicks(r.command, HASH), day);
  const have = new Set(day.slice(0, 10).map((t) => t.minutes));
  r.log.length = 0;
  const { ticks, minutes } = await store.readHashMissing(r.command, HASH, have);
  assert.deepEqual(ticks.map((t) => t.minutes), day.slice(10).map((t) => t.minutes));
  assert.equal(minutes.size, day.length);
  assert.deepEqual(r.log.map((c) => c[0]), ["HKEYS", "HMGET"]);
  r.log.length = 0;
  const none = await store.readHashMissing(r.command, HASH, new Set(day.map((t) => t.minutes)));
  assert.deepEqual(none.ticks, []);
  assert.deepEqual(r.log.map((c) => c[0]), ["HKEYS"], "nothing missing → no HMGET");
  // Rewriting a minute replaces it and creates no field (no EXPIRE call).
  r.log.length = 0;
  await store.writeHashTicks(r.command, HASH, [tick(560, { putWriting: 9 })]);
  assert.deepEqual(r.log.map((c) => c[0]), ["HSET"]);
  assert.equal((await store.readHashTicks(r.command, HASH)).find((t) => t.minutes === 560).putWriting, 9);
});

test("ticksToWrite: the changed tick plus anything the hash does not hold yet", () => {
  const tl = morning(560);
  const known = new Set(tl.slice(0, 4).map((t) => t.minutes));
  const changed = [{ ...tl[1], putWriting: 77 }];
  const out = store.ticksToWrite(tl, changed, known);
  assert.deepEqual(out.map((t) => t.minutes), [556, 559, 560]);
  assert.equal(out[0].putWriting, 77);
});

test("snapshot strip: a ref with date and last minute; placeholders and blob mode stay inline", () => {
  const p = { a: 1, intradayTimeline: morning(560) };
  const s = store.stripTimelineForStore(p, DATE_KEY, "both");
  assert.equal(s.intradayTimeline, undefined);
  assert.deepEqual(s.timelineRef, { date: DATE_KEY, iso: ISO, ticks: 6, lastMinute: 560 });
  assert.equal(p.intradayTimeline.length, 6, "the caller's payload is not changed");
  assert.equal(store.stripTimelineForStore(p, DATE_KEY, "blob"), p);
  const synthetic = { intradayTimeline: [tick(555, { synthetic: true })] };
  assert.equal(store.stripTimelineForStore(synthetic, DATE_KEY, "hash"), synthetic);
  assert.equal(hasTickForMinute(s, 560), true);
  assert.equal(hasTickForMinute(s, 561), false);
});

test("day reader: hash first, old key as fallback; blob mode the other way round", async () => {
  const r = fakeRedis();
  r.strings.set(BLOB, JSON.stringify(morning(560)));
  assert.equal((await store.readDayTimeline(r.command, ISO, { legacyKeys: [BLOB] })).length, 6, "only the old key exists");
  await store.writeHashTicks(r.command, HASH, morning(557));
  assert.equal((await store.readDayTimeline(r.command, ISO, { legacyKeys: [BLOB] })).length, 3, "hash wins in both/hash");
  assert.equal((await store.readDayTimeline(r.command, ISO, { legacyKeys: [BLOB], mode: "blob" })).length, 6, "old key wins in blob");
  const failing = async () => { throw new Error("down"); };
  assert.deepEqual(await store.readDayTimeline(failing, ISO, { legacyKeys: [BLOB] }), []);
});

test("replay: a full day written minute by minute reads back tick for tick", async () => {
  const r = fakeRedis();
  const day = [];
  for (let m = 555; m <= 945; m++) day.push(tick(m, { futQuadrant: m % 2 ? "LONG_BUILDUP" : "SHORT_COVERING", floor: 25000, roof: 25200 }));
  const known = new Set();
  const held = [];
  for (const t of day) {
    held.push(t);
    const w = await store.writeHashTicks(r.command, HASH, store.ticksToWrite(held, [t], known));
    for (const m of w) known.add(m);
  }
  assert.deepEqual(await store.readHashTicks(r.command, HASH), day);
  const hsets = r.log.filter((c) => c[0] === "HSET").length;
  assert.equal(hsets, day.length, "one field per minute, nothing rewritten");
});

// ── api/nifty-oi.js ──

test("both mode: a refresh writes its minute to the hash and the old key; snapshots refer to the hash", async () => {
  const r = fakeRedis();
  await withEnv(r, "both", async () => {
    const res = await refresh();
    assert.equal(res.ok, true, res.error);
    const tl = res.payload.intradayTimeline;
    assert.equal(tl.at(-1).minutes, NOW_MIN);
    assert.deepEqual(r.hashTicks(HASH).map((t) => t.minutes), tl.map((t) => t.minutes));
    assert.ok(r.strings.has(BLOB), "both mode keeps the old key");
    const flow = JSON.parse(r.strings.get("nifty:flow:latest"));
    const sess = JSON.parse(r.strings.get("nifty_latest_session_payload_v2"));
    for (const snap of [flow, sess]) {
      assert.equal(snap.intradayTimeline, undefined, "no timeline in the stored snapshot");
      assert.equal(snap.timelineRef.date, DATE_KEY);
      assert.equal(snap.timelineRef.lastMinute, NOW_MIN);
    }
    const back = await mod.withStoredTimeline(flow);
    assert.deepEqual(back.intradayTimeline.map((t) => t.minutes), tl.map((t) => t.minutes));
    assert.equal(back.intradayTimeline.at(-1).putWriting, tl.at(-1).putWriting);
    assert.equal(hasTickForMinute(flow, NOW_MIN), true);
  });
});

test("hash mode: a cold instance reads the day from the hash, writes only its minute, no old key", async () => {
  const r = fakeRedis();
  await store.writeHashTicks(r.command, HASH, morning());
  r.log.length = 0;
  await withEnv(r, "hash", async () => {
    const res = await refresh();
    assert.equal(res.ok, true, res.error);
    const tl = res.payload.intradayTimeline;
    assert.equal(tl.length, NOW_MIN - 555 + 1, "the morning came from the hash");
    assert.equal(r.strings.has(BLOB), false, "hash mode never writes the old key");
    const hsets = r.log.filter((c) => c[0] === "HSET" && c[1] === HASH);
    assert.equal(hsets.length, 1);
    assert.equal(r.hashTicks(HASH).length, tl.length);
    // Warm: the next refresh asks for field names only (nothing is missing).
    r.log.length = 0;
    const res2 = await refresh();
    assert.equal(res2.ok, true, res2.error);
    const reads = r.log.filter((c) => c[1] === HASH && c[0] !== "HSET").map((c) => c[0]);
    assert.deepEqual(reads, ["HKEYS"], "a warm instance fetches no tick it already holds");
  });
});

test("hash mode: a warm instance picks up another instance's live tick over its backfilled copy", async () => {
  const r = fakeRedis();
  await withEnv(r, "hash", async () => {
    const conv = convertUpstoxBackfill(flatBackfillFrom(), { nowMs: NOW });
    const { ticks } = mod.computeBackfillTicks(conv.minutes, { mode: "day" });
    await store.writeHashTicks(r.command, BF_HASH, ticks);
    let res = await refresh();
    assert.equal(res.ok, true, res.error);
    assert.equal(res.payload.intradayTimeline.find((t) => t.minutes === 600).backfilled, true);
    const live = { ...ticks.find((t) => t.minutes === 600), isLiveTick: true, putWriting: 4242 };
    delete live.backfilled;
    await store.writeHashTicks(r.command, HASH, [live]);
    res = await refresh();
    const t600 = res.payload.intradayTimeline.find((t) => t.minutes === 600);
    assert.equal(t600.putWriting, 4242);
    assert.equal(t600.backfilled, undefined);
  });
});

test("hash mode: a backfill push goes to the backfill hash and its count is reported", async () => {
  const r = fakeRedis();
  await withEnv(r, "hash", async () => {
    const out = await mod.ingestUpstoxBackfill(flatBackfillFrom(), { nowMs: NOW });
    assert.equal(out.ok, true, out.error);
    assert.equal(out.stored, NOW_MIN - 555);
    assert.equal(r.hashTicks(BF_HASH).length, NOW_MIN - 555);
    assert.equal(r.strings.has(`nifty_timeline_backfill_${DATE_KEY}`), false);
  });
});

test("default (unset) is hash-only: no old key written", async () => {
  const r = fakeRedis();
  await withEnv(r, undefined, async () => {
    const res = await refresh();
    assert.equal(res.ok, true, res.error);
    assert.equal(r.strings.has(BLOB), false);
    assert.equal(r.hashTicks(HASH).at(-1).minutes, NOW_MIN);
  });
});

test("blob mode: exactly the old behaviour (whole key, timeline inside the snapshot, no hash)", async () => {
  const r = fakeRedis();
  await withEnv(r, "blob", async () => {
    const res = await refresh();
    assert.equal(res.ok, true, res.error);
    assert.equal(r.hashes.size, 0);
    assert.ok(r.strings.has(BLOB));
    const flow = JSON.parse(r.strings.get("nifty:flow:latest"));
    assert.ok(Array.isArray(flow.intradayTimeline));
    assert.equal(flow.timelineRef, undefined);
  });
});

test("both mode, day stored before the switch: the old key fills the timeline and seeds the hash", async () => {
  const r = fakeRedis();
  r.strings.set(BLOB, JSON.stringify(morning()));
  await withEnv(r, "both", async () => {
    const res = await refresh();
    assert.equal(res.ok, true, res.error);
    assert.equal(res.payload.intradayTimeline.length, NOW_MIN - 555 + 1);
    assert.equal(r.hashTicks(HASH).length, NOW_MIN - 555 + 1, "every held minute was written to the hash once");
  });
});

function flatBackfillFrom() {
  const u = FIX.upstox;
  const mins = [];
  for (let m = 555; m <= NOW_MIN - 1; m++) mins.push(m);
  return {
    v: 1, date: ISO, fetchedAt: "2026-12-04T10:38:00+05:30", lotSize: 65, expiry: "2026-12-08", fromMin: 555, toMin: NOW_MIN - 1,
    index: mins.map((m) => [m, u.index.last_price]),
    strikes: u.chains["2026-12-08"].map((row) => ({
      strike: row.strike_price,
      ce: { prevOi: row.call_options.market_data.prev_oi, oi: mins.map((m) => [m, row.call_options.market_data.oi]) },
      pe: { prevOi: row.put_options.market_data.prev_oi, oi: mins.map((m) => [m, row.put_options.market_data.oi]) },
    })),
    futures: u.futures.slice(0, 2).map((f) => ({
      expiry: f.expiry, lotSize: 65, prevClose: f.quote.last_price - f.quote.net_change,
      candles: mins.map((m) => [m, f.quote.last_price, f.quote.oi, 65 * 10]),
    })),
  };
}
