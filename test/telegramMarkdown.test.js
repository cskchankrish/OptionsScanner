/**
 * Signal Telegram must always be accepted by Telegram's legacy Markdown parser.
 * 18-Nov-2026: a BEAR_TRAP_BUY was BLOCKED_BY_ACTIVE_TRADE behind a SYNERGY_BEAR short; the reason
 * "(SYNERGY_BEAR SHORT @ 25256.25, …)" carried one unpaired "_", Telegram rejected the message
 * (400 can't parse entities) and sendTelegramAlert ignored the response, so it never arrived.
 * Also: the website's bridge strip showed that 0-lot blocked LONG as a green buy.
 */
import test from "node:test";
import assert from "node:assert/strict";

for (const k of [
  "UPSTASH_REDIS_REST_URL", "KV_REST_API_URL", "REDIS_REST_URL", "UPSTASH_REDIS_URL",
  "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_TOKEN", "REDIS_REST_TOKEN", "UPSTASH_REDIS_TOKEN",
  "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "FLOW_BRIDGE_ENABLED", "TV_ACK_DEADLINE_MS", "FLOW_ALGO_SQUAREOFF_TIME",
]) delete process.env[k];

const webhook = await import("../api/tv-webhook.js");
const { tvSignalTone } = await import("../src/tvSignalTone.js");

/**
 * A time limit of AbortSignal.timeout does not keep Node running. With a Telegram that never answers nothing else does either:
 * on Node 20 (GitHub's check) the process then ends in the middle of the test. → the function that lets it go again.
 */
const stayAwake = () => { const t = setInterval(() => {}, 1000); return () => clearInterval(t); };

/**
 * Telegram legacy-Markdown acceptance (parse_mode "Markdown"): `\` escapes _ * ` [ outside an
 * entity; *bold*, _italic_, `code`, ```pre``` and [text](url) must each be closed; entities do not
 * nest, so everything up to the closing marker is literal. Returns null when accepted, else why.
 */
function legacyMarkdownError(text) {
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && "_*`[".includes(s[i + 1])) { i++; continue; }
    if (c === "`" && s.startsWith("```", i)) {
      const end = s.indexOf("```", i + 3);
      if (end < 0) return `unclosed \`\`\` at ${i}`;
      i = end + 2; continue;
    }
    if (c === "*" || c === "_" || c === "`") {
      const end = s.indexOf(c, i + 1);
      if (end < 0) return `unclosed ${c} at ${i}: …${s.slice(Math.max(0, i - 20), i + 20)}…`;
      i = end; continue;
    }
    if (c === "[") {
      const m = /^\[[^\]]*\]\([^)]*\)/.exec(s.slice(i));
      if (!m) return `unclosed [ at ${i}`;
      i += m[0].length - 1;
    }
  }
  return null;
}

test("checker sanity: what Telegram rejects and accepts", () => {
  assert.match(legacyMarkdownError("BLOCKED: Active trade already open (SYNERGY_BEAR SHORT @ 25256.25)"), /unclosed _/);
  assert.equal(legacyMarkdownError("*EXECUTE_HIGH_CONVICTION_SYNERGY* · `SYNERGY_BULL`"), null, "underscores inside an entity are literal");
  assert.equal(legacyMarkdownError("SYNERGY\\_BEAR \\*x\\* \\`y \\[z"), null);
});

const SNAP = { snapshotAt: Date.now() - 20_000, snapshotSource: "poller", corridor: { deltaPCR: 1.4, floorStrike: 25200, roofStrike: 25400 }, futures: { quadrant: "LONG_BUILDUP" }, smartMoneyFusion: { primaryScenario: "MIXED_FLOW", actionTag: "NEUTRAL" } };
const TRAP = { sym: "NSE:NIFTY", tf: "15", dir: "LONG", grade: "BEAR_TRAP_BUY", close: 25237.05, sl: 25150.14, cappedSl: 25150.14, rDist: 86.91, t1Dist: 86.91, t2Dist: 173.82, futQuad: "SHORT_BUILDUP" };
const BLOCKED_REASON = "BLOCKED: Active trade already open (SYNERGY_BEAR SHORT @ 25256.25, id ft-1794978028634-5df13194). The tested system strictly enforces one position at a time.";

function fusedWith(over) {
  const f = webhook.fuseChartWithOptionChain(TRAP, SNAP, Date.now());
  return { ...f, ...over };
}

test("18-Nov BLOCKED message (the one that never arrived) is now valid legacy Markdown and keeps the text", () => {
  const txt = webhook.formatTelegramAlert(fusedWith({ decision: "BLOCKED_BY_ACTIVE_TRADE", recommendedLots: 0, reasoning: BLOCKED_REASON }));
  assert.equal(legacyMarkdownError(txt), null, txt);
  assert.ok(txt.includes("SYNERGY\\_BEAR SHORT @ 25256.25"), "escaped, so Telegram prints SYNERGY_BEAR literally");
  assert.ok(txt.startsWith("🚫 *BLOCKED_BY_ACTIVE_TRADE* · `BEAR_TRAP_BUY` (LONG)"));
});

test("every alert branch stays valid with underscores, asterisks, backticks and brackets in free text", () => {
  const nasty = "SYNERGY_BEAR vs BULL_TRAP_SELL *odd [bracket `tick";
  for (const decision of ["VETO_STALE_OPTION_CHAIN", "VETO_DIVERGENT_SYNERGY", "VETO_EXTREME_PCR", "VETO_SIGNAL", "LOG_ONLY", "BLOCKED_BY_ACTIVE_TRADE", "EXECUTE_TIER1_SCOUT", "EXECUTE_HIGH_CONVICTION_SYNERGY"]) {
    const txt = webhook.formatTelegramAlert(fusedWith({ decision, reasoning: nasty, symbol: "NSE:NIFTY_FUT", snapshotProvenance: "poller_v2 (age 18s)" }));
    assert.equal(legacyMarkdownError(txt), null, `${decision}:\n${txt}`);
  }
});

test("blocked message says what the scanner's own decision was, above the block reason", () => {
  const line = (decision, reasoning = "HIGH CONVICTION BEAR SYNERGY VERIFIED: ok (ΔPCR=0.73). Sized to 1 Lot. Last 30 min futures: NEUTRAL_CHOP.") => {
    const txt = webhook.formatTelegramAlert(fusedWith({ decision: "BLOCKED_BY_ACTIVE_TRADE", recommendedLots: 0, reasoning: BLOCKED_REASON, snapshotProvenance: "VM push (Upstox) · age 2s", wouldBe: { decision, tier: "X", reasoning } }));
    assert.equal(legacyMarkdownError(txt), null, txt);
    assert.ok(txt.indexOf("If no trade was open") < txt.indexOf("*Verdict:*"), "own decision first, block reason after");
    assert.ok(txt.includes("Strictly 1 position at a time"), "still a block");
    assert.doesNotMatch(txt, /Sized to|Recommended Size|Lot\(s\)/, "no size advice on a trade that cannot be taken");
    return txt;
  };
  assert.match(line("EXECUTE_HIGH_CONVICTION_SYNERGY"), /✅ Passed all scanner checks · HIGH CONVICTION Synergy/);
  assert.match(line("EXECUTE_MODERATE_SYNERGY"), /✅ Passed all scanner checks · MODERATE Synergy/);
  assert.match(line("EXECUTE_TIER1_SCOUT"), /✅ Passed all scanner checks · TIER-1 Trap Scout/);
  assert.match(line("VETO_EXTREME_PCR"), /❌ Would have been VETOED · PCR at an extreme/);
  assert.match(line("VETO_DIVERGENT_SYNERGY"), /❌ Would have been VETOED · option chain or futures disagree/);
  assert.match(line("VETO_SIGNAL"), /❌ Would have been VETOED · option chain and futures disagree/);
  assert.match(line("EXECUTE_HIGH_CONVICTION_SYNERGY"), /ΔPCR `1\.4` \| PCR `N\/A` \| Floor `25200` \| Roof `25400` \| Futures `LONG_BUILDUP`/);
  assert.equal(legacyMarkdownError(line("EXECUTE_SOMETHING_NEW", "odd_ *text [x `y")), null, "an unknown decision is shown as it is, escaped");
  assert.doesNotMatch(webhook.formatTelegramAlert(blocked()), /If no trade was open/, "a record saved before this change has no such line");
});

test("mdEscape escapes exactly _ * ` [", () => {
  assert.equal(webhook.mdEscape("a_b*c`d[e]f"), "a\\_b\\*c\\`d\\[e]f");
  assert.equal(webhook.mdEscape(null), "");
});

// ── sendTelegramAlert: response checked, one plain-text fallback on 400 ──

async function withFetch(responses, fn) {
  const calls = [];
  const orig = globalThis.fetch;
  const prev = { a: process.env.TELEGRAM_BOT_TOKEN, b: process.env.TELEGRAM_CHAT_ID };
  process.env.TELEGRAM_BOT_TOKEN = "test-bot";
  process.env.TELEGRAM_CHAT_ID = "1";
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body));
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (r === "throw") throw new Error("network down");
    if (r === "silent") throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); // no answer in time
    return new Response(JSON.stringify({ ok: r === 200, description: r === 400 ? "Bad Request: can't parse entities" : "" }), { status: r });
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = orig;
    if (prev.a === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = prev.a;
    if (prev.b === undefined) delete process.env.TELEGRAM_CHAT_ID; else process.env.TELEGRAM_CHAT_ID = prev.b;
  }
}

const blocked = () => fusedWith({ decision: "BLOCKED_BY_ACTIVE_TRADE", recommendedLots: 0, reasoning: BLOCKED_REASON });

test("sendTelegramAlert: accepted first time → one Markdown call, true", async () => {
  await withFetch([200], async (calls) => {
    assert.equal(await webhook.sendTelegramAlert(blocked()), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].parse_mode, "Markdown");
  });
});

test("sendTelegramAlert: Markdown rejected (400) → exactly one plain-text resend without escapes", async () => {
  await withFetch([400, 200], async (calls) => {
    assert.equal(await webhook.sendTelegramAlert(blocked()), true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].parse_mode, undefined);
    assert.ok(calls[1].text.includes("SYNERGY_BEAR SHORT @ 25256.25"), "plain text shows the grade as written");
  });
  await withFetch([400, 400], async (calls) => {
    assert.equal(await webhook.sendTelegramAlert(blocked()), false);
    assert.equal(calls.length, 2, "never more than one retry");
  });
});

test("sendTelegramAlert: other HTTP errors and network errors → false, no retry, never throws", async () => {
  await withFetch([500], async (calls) => {
    assert.equal(await webhook.sendTelegramAlert(blocked()), false);
    assert.equal(calls.length, 1);
  });
  await withFetch(["throw"], async (calls) => {
    assert.equal(await webhook.sendTelegramAlert(blocked()), false);
    assert.equal(calls.length, 1);
  });
});

test("sendTelegramAlert: no bot configured → false, no call", async () => {
  delete process.env.TELEGRAM_BOT_TOKEN;
  assert.equal(await webhook.sendTelegramAlert(blocked()), false);
});

// ── Website bridge strip tone ──

test("bridge strip: blocked / vetoed / log-only never get the green-red direction badge; the rest unchanged", () => {
  assert.deepEqual(tvSignalTone({ decision: "BLOCKED_BY_ACTIVE_TRADE", direction: "LONG" }), { kind: "BLOCKED", icon: "⛔", note: "blocked — not traded" });
  for (const d of ["VETO_SIGNAL", "VETO_DIVERGENT_SYNERGY", "VETO_STALE_OPTION_CHAIN"]) assert.equal(tvSignalTone({ decision: d, direction: "LONG" }).kind, "VETO");
  assert.equal(tvSignalTone({ decision: "LOG_ONLY", direction: "LONG" }).kind, "INFO");
  assert.deepEqual(tvSignalTone({ decision: "EXECUTE_TIER1_SCOUT", direction: "LONG" }), { kind: "LONG", icon: "🟢", note: null });
  assert.deepEqual(tvSignalTone({ decision: "EXECUTE_HIGH_CONVICTION_SYNERGY", direction: "SHORT" }), { kind: "SHORT", icon: "🔴", note: null });
  assert.equal(tvSignalTone({ decision: "DOWNGRADE_TO_SCALP", direction: "LONG" }).kind, "LONG", "1-lot scalp is traded");
  assert.equal(tvSignalTone({ decision: "TARGET_1_HIT", direction: "SHORT" }).kind, "SHORT", "exits keep today's look");
});

test("sendTelegramText: Markdown 400 → one plain-text resend; ok first time → one call", async () => {
  await withFetch([200], async (calls) => {
    assert.equal(await webhook.sendTelegramText("*hi*"), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].parse_mode, "Markdown");
  });
  await withFetch([400, 200], async (calls) => {
    assert.equal(await webhook.sendTelegramText("*hi* a\\_b"), true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].parse_mode, undefined);
    assert.equal(calls[1].text, "*hi* a_b");
  });
});

test("sendTelegramText: network error or 5xx retries once only with { retry: true }", async () => {
  await withFetch(["throw"], async (calls) => {
    assert.equal(await webhook.sendTelegramText("x"), false);
    assert.equal(calls.length, 1, "no retry by default");
  });
  await withFetch(["throw", 200], async (calls) => {
    assert.equal(await webhook.sendTelegramText("x", { retry: true }), true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].parse_mode, "Markdown");
  });
  await withFetch([502, 502], async (calls) => {
    assert.equal(await webhook.sendTelegramText("x", { retry: true }), false);
    assert.equal(calls.length, 2, "never more than two requests");
  });
  await withFetch([403], async (calls) => {
    assert.equal(await webhook.sendTelegramText("x", { retry: true }), false);
    assert.equal(calls.length, 1, "a 403 is not retried");
  });
});

const AGAIN = "🔁 Same message again: Telegram did not confirm the first one.\n";

test("sendTelegramText: a second copy says so when the first may have arrived, and only then", async () => {
  const again = { retry: true, markRepeat: true };
  for (const first of ["throw", "silent", 502]) {
    await withFetch([first, 200], async (calls) => {
      assert.equal(await webhook.sendTelegramText("*x*", again), true);
      assert.deepEqual(calls.map((c) => c.text), ["*x*", `${AGAIN}*x*`]);
      assert.equal(calls[1].parse_mode, "Markdown");
      assert.equal(legacyMarkdownError(calls[1].text), null);
    });
  }
  await withFetch(["silent", 200], async (calls) => {
    assert.equal(await webhook.sendTelegramText("*x*", { retry: true }), true);
    assert.deepEqual(calls.map((c) => c.text), ["*x*", "*x*"], "no mark unless it is asked for");
  });
  await withFetch([429, 200], async (calls) => {
    assert.equal(await webhook.sendTelegramText("*x*", again), true);
    assert.deepEqual(calls.map((c) => c.text), ["*x*", "*x*"], "refused: the first copy did not arrive");
  });
  await withFetch([400, 200], async (calls) => {
    assert.equal(await webhook.sendTelegramText("*x*", again), true);
    assert.deepEqual(calls.map((c) => c.text), ["*x*", "*x*"], "the plain-text copy is not a repeat");
  });
  await withFetch([200], async (calls) => {
    assert.equal(await webhook.sendTelegramText("*x*", again), true);
    assert.equal(calls.length, 1);
  });
});

test("sendTelegramText: totalMs caps both requests; without useful time the second is not started", async () => {
  const prev = { fetch: globalThis.fetch, token: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID };
  process.env.TELEGRAM_BOT_TOKEN = "t"; process.env.TELEGRAM_CHAT_ID = "1";
  const waits = [], sleep = stayAwake();
  // Telegram never answers: each request ends when its own time is over.
  globalThis.fetch = (u, init) => new Promise((_, no) => {
    const from = Date.now();
    init.signal.addEventListener("abort", () => { waits.push(Date.now() - from); no(init.signal.reason); });
  });
  try {
    let from = Date.now();
    assert.equal(await webhook.sendTelegramText("x", { retry: true, timeoutMs: 100, totalMs: 1000 }), false);
    assert.equal(waits.length, 1, "0.4 s would be left after the pause: too short for a second try");
    assert.ok(Date.now() - from < 400, `and no pause for nothing: ${Date.now() - from}`);
    waits.length = 0;
    from = Date.now();
    assert.equal(await webhook.sendTelegramText("x", { retry: true, timeoutMs: 2500, totalMs: 4800 }), false); // wide limits: a busy machine is late
    assert.equal(waits.length, 2);
    assert.ok(waits[0] >= 2450, `first ${waits[0]}`);
    assert.ok(waits[1] < 2100, `second only gets what is left: ${waits[1]}`);
    assert.ok(Date.now() - from < 5350, `both together ${Date.now() - from}`);
  } finally {
    sleep();
    globalThis.fetch = prev.fetch;
    for (const [k, v] of [["TELEGRAM_BOT_TOKEN", prev.token], ["TELEGRAM_CHAT_ID", prev.chat]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("the BTST/STBT radar message: a second try that says it is a repeat, and never a third copy of a message that may have arrived", async () => {
  const eod = { verdict: "EXIT TO CASH / DO NOT CARRY", bias: "NEUTRAL", score: 2, sizing: "0%", action: "Stay in cash" };
  const send = () => webhook.sendTelegramEODAlert(eod, 25570.6, 25500, 25600, "15:35");
  const run = (answers, want, copies, marked) => withFetch(answers, async (calls) => {
    assert.equal(await send(), want, answers.join());
    assert.equal(calls.length, copies, answers.join());
    if (copies === 2) assert.equal(calls[1].text, (marked ? AGAIN : "") + calls[0].text, answers.join());
  });
  await run([200], true, 1);
  await run(["silent", 200], true, 2, true);
  // true = the slot counts as sent (dispatchEodRadarAlert); false = it is free again for the next poll.
  await run(["silent", "silent"], true, 2, true);
  await run([502, "silent"], true, 2, true);
  await run(["silent", 502], true, 2, true);
  await run([502, 502], false, 2, true);
  await run(["throw", "throw"], false, 2, true);
  await run([429, 429], false, 2, false);
  await run([403], false, 1);
});

test("the BTST/STBT radar message: a Telegram that never answers holds the poll 5 s at most", async () => {
  const prev = { fetch: globalThis.fetch, timeout: AbortSignal.timeout, token: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID };
  process.env.TELEGRAM_BOT_TOKEN = "t"; process.env.TELEGRAM_CHAT_ID = "1";
  const limits = [], sleep = stayAwake();
  AbortSignal.timeout = (ms) => { limits.push(ms); return prev.timeout.call(AbortSignal, 1); }; // the limit asked for, without waiting for it
  globalThis.fetch = (u, init) => new Promise((_, no) => init.signal.addEventListener("abort", () => no(init.signal.reason)));
  try {
    assert.equal(await webhook.sendTelegramEODAlert({ verdict: "X", bias: "NEUTRAL", score: 0 }, 25570, 25500, 25600, "15:35"), true);
    assert.equal(limits.length, 2);
    assert.equal(limits[0], 3000);
    assert.ok(limits[1] <= 3000 && limits[1] > 800, `second ${limits[1]}`);
  } finally {
    sleep(); globalThis.fetch = prev.fetch; AbortSignal.timeout = prev.timeout;
    for (const [k, v] of [["TELEGRAM_BOT_TOKEN", prev.token], ["TELEGRAM_CHAT_ID", prev.chat]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("the BTST/STBT radar message: after a slow refusal the second try only gets the rest of the 5 s", async (t) => {
  const prev = { fetch: globalThis.fetch, token: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID };
  process.env.TELEGRAM_BOT_TOKEN = "t"; process.env.TELEGRAM_CHAT_ID = "1";
  const limits = [], texts = [], timeout = AbortSignal.timeout.bind(AbortSignal);
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  t.mock.method(AbortSignal, "timeout", (ms) => { limits.push(ms); return timeout(60_000); });
  const answer = (first) => async (u, init) => {
    texts.push(JSON.parse(init.body).text);
    if (texts.length > 1) return new Response("{}", { status: 200 });
    clock += 3500;
    return new Response("{}", { status: first });
  };
  const send = () => webhook.sendTelegramEODAlert({ verdict: "X", bias: "NEUTRAL", score: 0 }, 25570, 25500, 25600, "15:35");
  try {
    globalThis.fetch = answer(502);
    assert.equal(await send(), true);
    assert.ok(limits.length === 2 && limits[1] <= 1500, `second ${limits[1]}`);
    texts.length = 0;
    globalThis.fetch = answer(400);
    assert.equal(await send(), true);
    assert.doesNotMatch(texts[1], /[*`]/, "the plain copy shows no markers");
  } finally {
    globalThis.fetch = prev.fetch;
    for (const [k, v] of [["TELEGRAM_BOT_TOKEN", prev.token], ["TELEGRAM_CHAT_ID", prev.chat]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("EOD carry radar: free text with _ * [ (22-Dec 15:35 'NO_CARRY') is escaped and accepted", async () => {
  const eod = {
    verdict: "CARRY NIFTY PE (STBT)", bias: "BEARISH", score: -4, conviction: 75, sizing: "1 lot",
    agreement: { groupsAgreeing: ["A", "C"] },
    action: "Short STBT_PE carry [PCR_WARNING: tighten stop] *now*",
    targetContract: "29-Dec-2026", target: 25400, stopLoss: 25700,
    audit: [{ isGroupSummary: true, group: "A", label: "Options_positioning", status: "BEAR_ISH", impact: "-2 (call_writing)", detail: "net -5.9k" },
      { isGroupSummary: true, group: "B", label: "Closing flow", status: "0", impact: "0", detail: "no_flow [quiet]" }],
    card: {
      headline: "STBT · BUY PE", scoreLine: "Score −4 · needs ≤ −3 for STBT", agreementLine: "Agreement 75/100",
      rows: [{ group: "A", label: "Options positioning", contributionText: "−2", reason: "Call_writing dominates; *PCR* bearish" }],
      stop: 25700, contract: "29-Dec-2026 (expiry-day rollover)",
      automation: { text: "Not sent: EOD verdict is NO_CARRY" }, dataLine: "NSE data 22-Dec-2026 15:45:19", caveat: null,
    },
  };
  await withFetch([200], async (calls) => {
    await webhook.sendTelegramEODAlert(eod, 25570.6, 25500, 25600, "15:35", { isLastScheduled: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].parse_mode, "Markdown");
    assert.equal(legacyMarkdownError(calls[0].text), null, calls[0].text);
    assert.ok(calls[0].text.includes("NO\\_CARRY"));
  });
  await withFetch([400, 200], async (calls) => {
    await webhook.sendTelegramEODAlert(eod, 25570.6, 25500, 25600, "15:35", { isLastScheduled: true });
    assert.equal(calls.length, 2);
    assert.ok(calls[1].text.includes("EOD verdict is NO_CARRY"), "plain fallback keeps the underscore");
    assert.ok(!calls[1].text.includes("\\_"), "no stray backslashes in plain text");
  });
});
