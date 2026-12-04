/**
 * NSE session handling: whole Set-Cookie values (Expires dates contain commas)
 * and one fresh-session retry when the v3 chain answers 403.
 * Clock and NSE are mocked; Redis is disabled.
 */
import test, { mock } from "node:test";
import assert from "node:assert/strict";

for (const k of [
  "UPSTASH_REDIS_REST_URL", "KV_REST_API_URL", "REDIS_REST_URL", "UPSTASH_REDIS_URL",
  "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_TOKEN", "REDIS_REST_TOKEN", "UPSTASH_REDIS_TOKEN",
  "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID",
]) delete process.env[k];

const mod = await import("../api/nifty-oi.js");
const LIVE_10AM = Date.UTC(2026, 10, 11, 4, 30, 0);

const COOKIES = [
  "nsit=abc; Path=/; Expires=Thu, 11 Nov 2026 10:00:00 GMT; HttpOnly",
  "nseappid=xyz; Path=/; Expires=Thu, 11 Nov 2026 10:00:00 GMT",
  "ak_bmsc=k1; Domain=.nseindia.com; Path=/",
];

function warmupResponse() {
  const h = new Headers();
  for (const c of COOKIES) h.append("set-cookie", c);
  return new Response("ok", { status: 200, headers: h });
}

test("parseSetCookies keeps cookies whole despite commas in Expires", () => {
  const { cookieHeader, cookieNames } = mod.parseSetCookies(warmupResponse());
  assert.equal(cookieHeader, "nsit=abc; nseappid=xyz; ak_bmsc=k1");
  assert.deepEqual(cookieNames, ["nsit", "nseappid", "ak_bmsc"]);
});

test("parseSetCookies fallback splits a joined header only at cookie boundaries", () => {
  const fake = { headers: { get: () => COOKIES.join(", ") } };
  assert.equal(mod.parseSetCookies(fake).cookieHeader, "nsit=abc; nseappid=xyz; ak_bmsc=k1");
});

function chain(spot) {
  const data = [];
  for (let k = spot - 500; k <= spot + 500; k += 50) {
    data.push({ strikePrice: k, PE: { changeinOpenInterest: 1000, openInterest: 50000 }, CE: { changeinOpenInterest: 800, openInterest: 50000 } });
  }
  return { records: { underlyingValue: spot, timestamp: "11-Nov-2026 10:00:00", data }, filtered: { data } };
}

function fakeFetch(state) {
  return async (url, opts = {}) => {
    const u = String(url);
    const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
    if (u === "https://www.nseindia.com/option-chain") { state.warmups++; return warmupResponse(); }
    if (u.includes("option-chain-contract-info")) return json({ expiryDates: ["17-Nov-2026", "24-Nov-2026", "29-Dec-2026"] });
    if (u.includes("option-chain-v3")) {
      state.v3Cookies.push(opts.headers?.Cookie);
      state.v3++;
      if (state.v3 <= state.forbidCount) return new Response("Forbidden", { status: 403 });
      return json(chain(25000));
    }
    if (u.includes("liveEquity-derivatives")) return json({ data: [] });
    throw new Error(`Unexpected fetch: ${u}`);
  };
}

async function run(forbidCount) {
  const realFetch = globalThis.fetch;
  const state = { warmups: 0, v3: 0, forbidCount, v3Cookies: [] };
  globalThis.fetch = fakeFetch(state);
  mock.timers.enable({ apis: ["Date"], now: LIVE_10AM });
  mod.__resetSessionStateForTests();
  try {
    let result, error;
    try { result = await mod.refreshLiveSnapshot({ source: "poll" }); } catch (e) { error = e; }
    return { state, result, error };
  } finally {
    mock.timers.reset();
    globalThis.fetch = realFetch;
    mod.__resetSessionStateForTests();
  }
}

test("a 403 on the v3 chain reopens the NSE session and retries once", async () => {
  const { state, result, error } = await run(1);
  assert.equal(error, undefined, error?.message);
  assert.equal(state.warmups, 2);
  assert.equal(state.v3, 2);
  assert.equal(state.v3Cookies[0], "nsit=abc; nseappid=xyz; ak_bmsc=k1");
  assert.ok(result?.ok, JSON.stringify(result)?.slice(0, 200));
});

test("a persistent 403 fails with warmup status and cookie names in the error", async () => {
  const { state, result, error } = await run(99);
  assert.equal(state.v3, 2, "only one retry");
  const msg = error?.message || result?.error || JSON.stringify(result);
  assert.match(msg, /status 403 \(warmup 200, cookies \[nsit,nseappid,ak_bmsc\]\)/);
});
