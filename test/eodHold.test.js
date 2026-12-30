/**
 * Hold the official 15:38 EOD verdict on screen (22-Dec-2026): the card showed STBT (−4, a 15:45
 * recompute) while the 15:38 verdict and the carry automation were NO CARRY (−1). src/eodHold.js.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { isPastEodFinal, holdEodAfterWindow, holdSentDecision, heldEodView, eodHoldKey } from "../src/eodHold.js";
import { formatEodCardLines } from "../src/eodCard.js";

const DATE = "2026-12-22";
const card = (headline, automation) => ({ headline, scoreLine: "Score", rows: [], stop: null, automation: { text: automation }, dataLine: "old data" });
const noCarry = { verdict: "EXIT TO CASH / DO NOT CARRY", bias: "NEUTRAL", score: -1, card: card("NO CARRY", "Watching 15:31–15:37: EOD verdict is NO_CARRY") };
const stbt = { verdict: "CARRY NIFTY PE (STBT)", bias: "BEARISH", score: -4, card: { ...card("STBT · BUY PE", "Not sent: EOD verdict is NO_CARRY"), dataLine: "NSE data 15:45:19" } };

function memStore() {
  const m = new Map();
  return { m, get: async (k) => (m.has(k) ? m.get(k) : null), set: async (k, v) => { m.set(k, v); return "OK"; }, setNx: async (k, v) => (m.has(k) ? false : (m.set(k, v), true)) };
}

test("final minute: 15:38 on a weekday with the held-verdict regime; not before, not on closed days or before 7-Dec", () => {
  assert.equal(isPastEodFinal(DATE, 937), false);
  assert.equal(isPastEodFinal(DATE, 938), true);
  assert.equal(isPastEodFinal(DATE, 945), true);
  assert.equal(isPastEodFinal("2026-12-19", 940), false, "Saturday");
  assert.equal(isPastEodFinal("2026-12-03", 940), false, "15:40-close regime: verdict not held");
});

test("22-Dec replay: the 15:38 NO CARRY stays on the card; the 15:45 STBT is shown as after the window", async () => {
  const s = memStore();
  const first = await holdEodAfterWindow({ store: s, date: DATE, nowMins: 938, decision: noCarry });
  assert.equal(first.verdict, noCarry.verdict);
  assert.equal(first.afterWindow, null, "same reading → nothing after the window");
  assert.equal(first.card.heldNote, "Official verdict as at 15:38 IST, held after the decision window");
  assert.deepEqual(s.m.get(eodHoldKey(DATE)).at, "15:38");

  const later = await holdEodAfterWindow({ store: s, date: DATE, nowMins: 945, decision: stbt });
  assert.equal(later.verdict, "EXIT TO CASH / DO NOT CARRY");
  assert.equal(later.bias, "NEUTRAL");
  assert.equal(later.score, -1);
  assert.equal(later.card.headline, "NO CARRY");
  assert.equal(later.card.afterWindow, "After the window, not acted on (15:45): STBT, score -4");
  assert.equal(later.afterWindow.category, "STBT");
  assert.equal(later.card.automation.text, "Not sent: EOD verdict is NO_CARRY", "carry status and data line stay live");
  assert.equal(later.card.dataLine, "NSE data 15:45:19");
  assert.equal(later.heldAt, "15:38");
  // The stored copy is never replaced.
  assert.equal(s.m.get(eodHoldKey(DATE)).decision.score, -1);
});

test("before 15:38, without a store, or on a store error: the live decision as it is", async () => {
  const s = memStore();
  assert.equal(await holdEodAfterWindow({ store: s, date: DATE, nowMins: 937, decision: stbt }), stbt);
  assert.equal(s.m.size, 0);
  assert.equal(await holdEodAfterWindow({ store: null, date: DATE, nowMins: 940, decision: stbt }), stbt);
  const broken = { get: async () => { throw new Error("down"); }, setNx: async () => true };
  assert.equal(await holdEodAfterWindow({ store: broken, date: DATE, nowMins: 940, decision: stbt }), stbt);
});

test("a second instance that loses the claim shows the stored copy, not its own", async () => {
  const s = memStore();
  s.m.set(eodHoldKey(DATE), { at: "15:38", decision: noCarry });
  const v = await holdEodAfterWindow({ store: s, date: DATE, nowMins: 939, decision: stbt });
  assert.equal(v.score, -1);
  assert.match(v.card.afterWindow, /^After the window, not acted on \(15:39\): STBT, score -4$/);
});

test("Telegram card lines carry the held note and the after-window line", () => {
  const v = heldEodView({ at: "15:38", decision: noCarry }, stbt, { nowMins: 945 });
  const lines = formatEodCardLines(v.card);
  assert.equal(lines[1], "_Official verdict as at 15:38 IST, held after the decision window_");
  assert.ok(lines.includes("• After the window, not acted on (15:45): STBT, score -4"));
});

test("29-Dec replay: the call sent at 15:33 stays on the card although the reading is NO CARRY from 15:34", async () => {
  const s = memStore();
  assert.equal(await holdSentDecision({ store: s, date: "2026-12-29", nowMins: 933, decision: stbt }), true);
  assert.equal(await holdEodAfterWindow({ store: s, date: "2026-12-29", nowMins: 936, decision: noCarry }), noCarry, "live until 15:38");
  const v = await holdEodAfterWindow({ store: s, date: "2026-12-29", nowMins: 938, decision: noCarry });
  assert.equal(v.verdict, "CARRY NIFTY PE (STBT)");
  assert.equal(v.card.heldNote, "The call sent to the Algo at 15:33 IST");
  assert.equal(v.card.afterWindow, "After the window, not acted on (15:38): No carry, score -1");
  // Never throws.
  assert.equal(await holdSentDecision({ store: { set: async () => { throw new Error("down"); } }, date: "2026-12-29", nowMins: 933, decision: stbt }), false);
  assert.equal(await holdSentDecision({ store: null, date: "2026-12-29", nowMins: 933, decision: stbt }), false);
});

test("an order sent at 15:37 while another refresh already held the 15:38 reading: the sent call wins", async () => {
  const s = memStore();
  await holdEodAfterWindow({ store: s, date: "2026-12-29", nowMins: 938, decision: noCarry });
  assert.equal(await holdSentDecision({ store: s, date: "2026-12-29", nowMins: 937, decision: stbt }), true);
  const v = await holdEodAfterWindow({ store: s, date: "2026-12-29", nowMins: 939, decision: noCarry });
  assert.equal(v.card.heldNote, "The call sent to the Algo at 15:37 IST");
});
