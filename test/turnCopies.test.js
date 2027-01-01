/**
 * Copies of the Turn Tracker's Telegram alerts for the people on TURN_ALERT_COPY_CHAT_IDS (src/turnCopies.js): LIKELY TURN and
 * CONFIRMED only, after the owner's own message, and nothing else ever. The real refresh runs against a fake Redis and Telegram.
 */
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

for (const k of [
  "UPSTASH_REDIS_REST_URL", "KV_REST_API_URL", "REDIS_REST_URL", "UPSTASH_REDIS_URL", "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_TOKEN",
  "REDIS_REST_TOKEN", "UPSTASH_REDIS_TOKEN", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "TURN_ALERT_COPY_CHAT_IDS", "TURN_LIKELY_COPY_CHAT_IDS", "TIMELINE_STORE",
]) delete process.env[k];
const REDIS = "https://fake-redis.invalid";
process.env.UPSTASH_REDIS_REST_URL = REDIS;
process.env.UPSTASH_REDIS_REST_TOKEN = "fake-token";

const { turnCopyChatIds, sendTurnCopies } = await import("../src/turnCopies.js");
const { convertUpstoxBundle, PUSH_SOURCE } = await import("../src/upstoxBundle.js");
const mod = await import("../api/nifty-oi.js");
const { sendTelegramText } = await import("../api/tv-webhook.js");

const FIX = JSON.parse(fs.readFileSync(new URL("./fixtures/upstox-bundle-2026-12-04.json", import.meta.url), "utf8"));
const NOW = FIX.nowMs; // 04-Dec-2026 10:38:10 IST
const MIN = 638;
const [OWNER, FRIEND, OTHER] = ["111111", "222222", "333333"];
const CTX = Symbol.for("@vercel/request-context");

/** In-memory Upstash (path and command form) and a Telegram that answers as `answer(chat, n)` says. */
function world(answer = () => 200) {
  const strings = new Map(), hashes = new Map(), telegram = [];
  const run = ([op, key, ...a]) => {
    const h = hashes.get(key);
    if (op === "GET") return strings.get(key) ?? null;
    if (op === "SET") { if (a.includes("NX") && strings.has(key)) return null; strings.set(key, a[0]); return "OK"; }
    if (op === "DEL") return strings.delete(key) || hashes.delete(key) ? 1 : 0;
    if (op === "HSET") { const m = h || new Map(); for (let i = 0; i < a.length; i += 2) m.set(a[i], a[i + 1]); hashes.set(key, m); return 1; }
    if (op === "HGETALL") return h ? [...h.entries()].flat() : [];
    if (op === "HKEYS") return h ? [...h.keys()] : [];
    if (op === "HMGET") return a.map((f) => h?.get(f) ?? null);
    return op === "HLEN" ? h?.size || 0 : null;
  };
  const fetch = async (url, init = {}) => {
    const u = String(url);
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
    if (u.startsWith("https://api.telegram.org/")) {
      const body = JSON.parse(init.body);
      telegram.push(body);
      const status = await answer(body.chat_id, telegram.length);
      return json({ ok: status === 200 }, status);
    }
    if (!u.startsWith(REDIS)) return new Response("blocked", { status: 403 });
    const set = u.match(/\/set\/([^?]+)/), get = u.match(/\/get\/([^?]+)/);
    if (set) { strings.set(decodeURIComponent(set[1]), init.body); return json({ result: "OK" }); }
    if (get) return json({ result: strings.get(decodeURIComponent(get[1])) ?? null });
    const cmd = JSON.parse(init.body || "null");
    return json({ result: Array.isArray(cmd) ? run(cmd) : null });
  };
  return { strings, hashes, telegram, fetch };
}

/** One push of the VM at 10:38 (or `later` minutes after it) on a morning whose low at 10:00 has turned up since: LIKELY TURN BULLISH. */
async function push(w, { env = {}, later = 0 } = {}) {
  const keep = { fetch: globalThis.fetch, env: { ...process.env } };
  Object.assign(process.env, { TELEGRAM_BOT_TOKEN: "0:fake", TELEGRAM_CHAT_ID: OWNER }, env);
  globalThis.fetch = w.fetch;
  mock.timers.enable({ apis: ["Date"], now: NOW + later * 60000 });
  mod.__resetSessionStateForTests();
  mod.__setSwingCaptureForTests(async () => ({ status: "SKIPPED_IN_TEST" }));
  mod.__setPrevCloseLoaderForTests(async () => null);
  try {
    const { bundle } = convertUpstoxBundle(FIX.upstox, { nowMs: NOW + later * 60000 });
    return await mod.refreshLiveSnapshot({ queryExpiry: "near", awaitPersist: true, deadlineMs: Date.now() + 12000, source: PUSH_SOURCE, nseBundle: bundle });
  } finally {
    mod.__setSwingCaptureForTests(null);
    mod.__setPrevCloseLoaderForTests(null);
    mock.timers.reset();
    globalThis.fetch = keep.fetch;
    for (const k of Object.keys(process.env)) if (!(k in keep.env)) delete process.env[k];
    Object.assign(process.env, keep.env);
    mod.__resetSessionStateForTests();
  }
}

let last = null; // this minute's tick of the fixture, as the refresh builds it
async function turning(answer, { rise = 70, gap = [] } = {}) {
  if (!last) last = (await push(world())).payload.intradayTimeline.at(-1);
  const w = world(answer), ticks = new Map();
  for (let m = 555; m < MIN; m++) {
    if (gap.includes(m)) continue;
    const up = Math.max(0, m - 600) / (MIN - 600), away = m < 600 ? (600 - m) / 45 : 0; // down to the low at 10:00, then up
    const t = { ...last, minutes: m, time: `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`, backfilled: undefined,
      futPrice: +(last.futPrice - rise * (1 - up) + 60 * away).toFixed(2), futCombinedOI: Math.round(last.futCombinedOI * (0.99 + 0.01 * up)),
      putWriting: Math.round(last.putWriting - 90000 * (1 - up)), callWriting: Math.round(last.callWriting - 5000 * (1 - up)) };
    ticks.set(String(m), JSON.stringify({ ...t, netDiff: t.putWriting - t.callWriting }));
  }
  w.hashes.set("nifty:tl:2026-12-04", ticks);
  return w;
}
const turns = (w) => w.telegram.filter((m) => m.text.includes("TURN TRACKER"));

test("the list: numbers only, no doubles, never the owner again, five at most, empty by default", () => {
  assert.deepEqual(turnCopyChatIds("CONFIRMED", {}), []);
  assert.deepEqual(turnCopyChatIds("LIKELY_TURN", { TURN_ALERT_COPY_CHAT_IDS: "" }), []);
  assert.deepEqual(turnCopyChatIds("CONFIRMED", { TELEGRAM_CHAT_ID: OWNER, TURN_ALERT_COPY_CHAT_IDS: ` ${FRIEND}, ${OWNER};${OTHER} ${FRIEND} @name 12 1e9 -1001234567890 ` }), [FRIEND, OTHER, "-1001234567890"]);
  assert.equal(turnCopyChatIds("CONFIRMED", { TURN_ALERT_COPY_CHAT_IDS: Array.from({ length: 9 }, (_, i) => `44444${i}`).join(",") }).length, 5);
  const both = { TURN_ALERT_COPY_CHAT_IDS: FRIEND, TURN_LIKELY_COPY_CHAT_IDS: `${OTHER},${FRIEND}` };
  assert.deepEqual([turnCopyChatIds("LIKELY_TURN", both), turnCopyChatIds("CONFIRMED", both)], [[FRIEND, OTHER], [FRIEND]]);
});

test("LIKELY TURN: the owner first, then the same text to the friend, as text without buttons, once", async () => {
  const w = await turning();
  const r = await push(w, { env: { TURN_ALERT_COPY_CHAT_IDS: FRIEND } });
  assert.equal(r.payload.turnTracker.stage, "LIKELY_TURN", r.payload.turnTracker.message);
  const [a, b, ...more] = turns(w);
  assert.deepEqual([a.chat_id, b.chat_id, more.length], [OWNER, FRIEND, 0]);
  assert.match(a.text, /TURN TRACKER · LIKELY TURN BULLISH/);
  assert.equal(b.text, a.text);
  assert.deepEqual(Object.keys(b).sort(), ["chat_id", "parse_mode", "text"]);
  // Whatever else this refresh says goes to the owner alone.
  assert.ok(w.telegram.filter((m) => !m.text.includes("TURN TRACKER")).every((m) => m.chat_id === OWNER));
  await push(w, { env: { TURN_ALERT_COPY_CHAT_IDS: FRIEND }, later: 1 }); // the next minute shows the same turn
  assert.equal(turns(w).filter((m) => m.chat_id === FRIEND && m.text.includes("LIKELY TURN")).length, 1);
});

test("CONFIRMED is copied as well; the scanner's own warning in the same refresh goes to the owner alone", async () => {
  const w = await turning(undefined, { rise: 130, gap: [561, 562, 563, 564, 565, 566, 567] });
  const r = await push(w, { env: { TURN_ALERT_COPY_CHAT_IDS: FRIEND, TURN_LIKELY_COPY_CHAT_IDS: OTHER } });
  assert.ok(w.telegram.every((m) => m.chat_id !== OTHER), "CONFIRMED is not for the LIKELY list");
  assert.equal(r.payload.turnTracker.stage, "CONFIRMED", r.payload.turnTracker.message);
  const forFriend = w.telegram.filter((m) => m.chat_id === FRIEND).map((m) => m.text);
  assert.equal(forFriend.length, 1);
  assert.match(forFriend[0], /TURN TRACKER · CONFIRMED BULLISH/);
  const warning = w.telegram.filter((m) => /Scanner missed ticks 09:2/.test(m.text));
  assert.deepEqual(warning.map((m) => m.chat_id), [OWNER]);
});

test("no list, or the owner's own message not accepted: no copy", async () => {
  const none = await turning();
  await push(none);
  assert.deepEqual(turns(none).map((m) => m.chat_id), [OWNER]);
  const down = await turning(() => 502);
  await push(down, { env: { TURN_ALERT_COPY_CHAT_IDS: FRIEND } });
  assert.ok(turns(down).length >= 1 && turns(down).every((m) => m.chat_id === OWNER));
  assert.ok(![...down.strings.keys()].some((k) => k.startsWith("nifty:turn:claim:")), "the alert stays due for the next minute");
});

test("a friend who never pressed Start costs nothing: the owner's alert and the reading are as before", async () => {
  const w = await turning((chat) => (chat === FRIEND ? 403 : 200));
  const r = await push(w, { env: { TURN_ALERT_COPY_CHAT_IDS: `${FRIEND},${OTHER}` } });
  assert.equal(r.ok, true);
  assert.deepEqual(turns(w).map((m) => m.chat_id).sort(), [OWNER, FRIEND, OTHER].sort());
  assert.ok([...w.strings.keys()].some((k) => k.startsWith("nifty:turn:claim:2026-12-04:BULLISH:600:LIKELY_TURN")));
});

test("the VM's answer does not wait for the copy: it runs on in the background", async () => {
  let release;
  const slow = new Promise((ok) => { release = ok; });
  const w = await turning(async (chat) => { if (chat === FRIEND) await slow; return 200; });
  const background = [];
  globalThis[CTX] = { get: () => ({ waitUntil: (p) => background.push(p) }) };
  let timer;
  try {
    const answer = push(w, { env: { TURN_ALERT_COPY_CHAT_IDS: FRIEND } }); // comes back although the friend's message hangs
    const r = await Promise.race([answer, new Promise((ok) => { timer = setTimeout(ok, 5000, null); })]);
    assert.ok(r?.ok, "the answer waited for the friend's message");
    assert.equal(background.length, 1);
    release();
    assert.equal(await background[0], 1);
  } finally {
    clearTimeout(timer);
    release();
    delete globalThis[CTX];
  }
});

test("sending never throws, and a chat can be named", async () => {
  assert.equal(await sendTurnCopies({ text: "x", ids: [FRIEND, OTHER], send: async (t, { chatId }) => { if (chatId === FRIEND) throw new Error("network"); return true; } }), 1);
  assert.equal(await sendTurnCopies({ text: "x", ids: [], send: () => assert.fail() }), 0);
  const w = world(), keep = globalThis.fetch;
  Object.assign(process.env, { TELEGRAM_BOT_TOKEN: "0:fake", TELEGRAM_CHAT_ID: OWNER });
  globalThis.fetch = w.fetch;
  try {
    await sendTelegramText("a");
    await sendTelegramText("b", { chatId: FRIEND });
    await sendTelegramText("c", { chatId: "" }); // an empty name is nobody, not the owner
    assert.deepEqual(w.telegram.map((m) => [m.chat_id, m.text]), [[OWNER, "a"], [FRIEND, "b"]]);
  } finally {
    globalThis.fetch = keep;
    delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_CHAT_ID;
  }
});

test("only the Turn Tracker's alert knows the list", () => {
  const files = ["api", "src"].flatMap((d) => fs.readdirSync(new URL(`../${d}/`, import.meta.url)).filter((f) => /\.jsx?$/.test(f)).map((f) => `${d}/${f}`));
  const uses = (re) => files.flatMap((f) => (fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8").match(re) || []).map(() => f));
  assert.deepEqual([...new Set(uses(/TURN_ALERT_COPY_CHAT_IDS/g))], ["src/turnCopies.js"]);
  assert.deepEqual(uses(/turnCopies\.js"/g), ["api/nifty-oi.js"]); // one file asks for it ...
  assert.deepEqual(uses(/ sendTurnCopies\(\{/g).filter((f) => f !== "src/turnCopies.js"), ["api/nifty-oi.js"]); // ... in one place
});
