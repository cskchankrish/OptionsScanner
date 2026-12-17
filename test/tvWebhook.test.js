import test from "node:test";
import assert from "node:assert/strict";
import { fuseChartWithOptionChain, getIstDateString, evaluateActiveTradeLifecycle } from "../api/tv-webhook.js";

test("getIstDateString returns YYYY-MM-DD format", () => {
  const d = getIstDateString();
  assert.match(d, /^\d{4}-\d{2}-\d{2}$/);
});

test("fuseChartWithOptionChain: BEAR_TRAP_BUY approved with 2 Lots when Put Blitz + near Floor", () => {
  const tv = {
    sym: "NSE:NIFTY",
    tf: "15",
    dir: "LONG",
    grade: "BEAR_TRAP_BUY",
    close: 25015,
    sl: 24965,
    actFloor: 25000,
    actRoof: 25200,
    futQuad: "LONG_UNWINDING",
    futOiPct: -1.2,
    futOiSrc: "REAL_1_2",
    score: 6,
  };

  const liveScanner = {
    deltaPcr: 1.45,
    floor: 25000,
    roof: 25200,
    futures: { quadrant: "LONG_UNWINDING" },
    smartMoneyFusion: { primaryScenario: "BEAR_TRAP" },
  };

  const res = fuseChartWithOptionChain(tv, liveScanner);
  assert.equal(res.decision, "EXECUTE_TIER1_SCOUT");
  assert.equal(res.recommendedLots, 2);
  assert.equal(res.tier, "TIER_1_SCOUT");
  assert.equal(res.entryPrice, 25015);
  assert.equal(res.stopLoss, 24965);
  assert.equal(res.riskPoints, 50);
});

test("fuseChartWithOptionChain: BEAR_TRAP_BUY VETOED (0 Lots) when real Option Chain shows Call Blitz + Short Buildup", () => {
  const tv = {
    sym: "NSE:NIFTY",
    tf: "15",
    dir: "LONG",
    grade: "BEAR_TRAP_BUY",
    close: 24980,
    sl: 24940,
    actFloor: 25000,
    futQuad: "SHORT_BUILDUP",
  };

  const liveScanner = {
    deltaPcr: 0.42, // Severe opposite Call Writing blitz
    floor: 25000,
    roof: 25200,
    futures: { quadrant: "SHORT_BUILDUP" },
  };

  const res = fuseChartWithOptionChain(tv, liveScanner);
  assert.equal(res.decision, "VETO_SIGNAL");
  assert.equal(res.recommendedLots, 0);
  assert.match(res.reasoning, /VETOED.*heavy Call Writing/);
});

test("fuseChartWithOptionChain: BULL_TRAP_SELL approved with 2 Lots when Call Blitz + near Roof", () => {
  const tv = {
    sym: "NSE:NIFTY",
    tf: "15",
    dir: "SHORT",
    grade: "BULL_TRAP_SELL",
    close: 25185,
    sl: 25225,
    actFloor: 25000,
    actRoof: 25200,
    futQuad: "SHORT_COVERING",
    futOiPct: -2.1,
    futOiSrc: "REAL_1_2",
  };

  const liveScanner = {
    corridor: {
      deltaPCR: 0.65,
      floorStrike: 25000,
      roofStrike: 25200,
    },
    futures: { quadrant: "SHORT_COVERING" },
    smartMoneyFusion: { primaryScenario: "BULL_TRAP" },
  };

  const res = fuseChartWithOptionChain(tv, liveScanner);
  assert.equal(res.decision, "EXECUTE_TIER1_SCOUT");
  assert.equal(res.recommendedLots, 2);
  assert.equal(res.tier, "TIER_1_SCOUT");
  assert.equal(res.entryPrice, 25185);
  assert.equal(res.stopLoss, 25225);
  assert.equal(res.riskPoints, 40);
});

test("fuseChartWithOptionChain: BULL_TRAP_SELL VETOED (0 Lots) when real Option Chain shows heavy Put Blitz + Long Buildup", () => {
  const tv = {
    sym: "NSE:NIFTY",
    tf: "15",
    dir: "SHORT",
    grade: "BULL_TRAP_SELL",
    close: 25210,
    sl: 25250,
  };

  const liveScanner = {
    deltaPcr: 1.75, // Severe Put Underwriting
    futures: { quadrant: "LONG_BUILDUP" },
  };

  const res = fuseChartWithOptionChain(tv, liveScanner);
  assert.equal(res.decision, "VETO_SIGNAL");
  assert.equal(res.recommendedLots, 0);
  assert.match(res.reasoning, /VETOED.*aggressive Put Writing/);
});

test("fuseChartWithOptionChain: Tier-2 SWING_BOTTOM adds 2 Lots when Bullish Synergy aligns", () => {
  const tv = {
    sym: "NSE:NIFTY",
    tf: "15",
    dir: "LONG",
    grade: "SWING_BOTTOM",
    close: 25050,
    sl: 24980,
    score: 7,
  };

  const liveScanner = {
    deltaPcr: 1.48,
    smartMoneyFusion: { primaryScenario: "BULLISH_SYNERGY" },
    futures: { quadrant: "LONG_BUILDUP" },
  };

  const res = fuseChartWithOptionChain(tv, liveScanner);
  assert.equal(res.decision, "EXECUTE_TIER2_ADD");
  assert.equal(res.recommendedLots, 2);
  assert.equal(res.tier, "TIER_2_CONFIRMED_ADD");
});

test("fuseChartWithOptionChain: Tier-2 SWING_BOTTOM downgraded to Scalp (1 Lot, no BTST) if VETO_BTST active", () => {
  const tv = {
    sym: "NSE:NIFTY",
    tf: "15",
    dir: "LONG",
    grade: "SWING_BOTTOM",
    close: 25050,
    sl: 24980,
  };

  const liveScanner = {
    deltaPcr: 0.52,
    smartMoneyFusion: {
      actionTag: "VETO_BTST",
      primaryScenario: "BULL_TRAP",
    },
  };

  const res = fuseChartWithOptionChain(tv, liveScanner);
  assert.equal(res.decision, "DOWNGRADE_TO_SCALP");
  assert.equal(res.recommendedLots, 1);
  assert.match(res.reasoning, /Cap at 1 intraday lot; do not hold BTST/);
});

test("fuseChartWithOptionChain: Standard Intraday SIGNAL awards 2 Lots on Score >= 7, 1 Lot on normal score", () => {
  const tvHigh = {
    dir: "LONG",
    grade: "SIGNAL",
    close: 25030,
    score: 8,
  };
  const tvMid = {
    dir: "LONG",
    grade: "SIGNAL",
    close: 25030,
    score: 5,
  };

  const normalScanner = { deltaPcr: 1.10 };

  const resHigh = fuseChartWithOptionChain(tvHigh, normalScanner);
  assert.equal(resHigh.decision, "EXECUTE_INTRADAY");
  assert.equal(resHigh.recommendedLots, 2);

  const resMid = fuseChartWithOptionChain(tvMid, normalScanner);
  assert.equal(resMid.decision, "EXECUTE_INTRADAY");
  assert.equal(resMid.recommendedLots, 1);
});

test("fuseChartWithOptionChain: Non-trap signal with null/0 SL produces null stopLoss and targets (no fake stops)", () => {
  const tv = {
    dir: "LONG",
    grade: "MEGA",
    close: 25050,
    sl: 0,
    cappedSl: null,
    rDist: null,
    t1Dist: null,
    t2Dist: null,
    t1: null,
    t2: null,
  };

  const res = fuseChartWithOptionChain(tv, null);
  assert.equal(res.stopLoss, null);
  assert.equal(res.riskPoints, null);
  assert.equal(res.target1Price, null);
  assert.equal(res.target2Price, null);
  assert.equal(res.target1Dist, null);
  assert.equal(res.target2Dist, null);
});

test("fuseChartWithOptionChain: BEAR_TRAP_BUY preserves exact cappedSl, rDist, and fill-relative targets", () => {
  const tv = {
    dir: "LONG",
    grade: "BEAR_TRAP_BUY",
    close: 25064,
    sl: 24980,
    cappedSl: 25000,
    rDist: 64,
    t1Dist: 64,
    t2Dist: 128,
    t1: 25128,
    t2: 25192,
  };

  const res = fuseChartWithOptionChain(tv, null);
  assert.equal(res.decision, "EXECUTE_TIER1_SCOUT");
  assert.equal(res.entryPrice, 25064);
  assert.equal(res.stopLoss, 25000);
  assert.equal(res.riskPoints, 64);
  assert.equal(res.target1Price, 25128);
  assert.equal(res.target2Price, 25192);
  assert.equal(res.target1Dist, 64);
  assert.equal(res.target2Dist, 128);
});

test("fuseChartWithOptionChain: Guards against inverted Stop Loss for SHORT trades (SL must be above entry)", () => {
  const tv = {
    dir: "SHORT",
    grade: "SYNERGY_BEAR",
    close: 24932.6,
    sl: 24875.04, // Inverted: below entry price!
    cappedSl: 24875.04,
    rDist: 57.56,
    t1Dist: 57.56,
    t2Dist: 115.12,
  };

  const res = fuseChartWithOptionChain(tv, null);
  // Stop loss must be above entry for a short trade!
  assert.ok(res.stopLoss > res.entryPrice, `Expected stopLoss (${res.stopLoss}) > entryPrice (${res.entryPrice})`);
  assert.equal(res.stopLoss, 24990.16); // 24932.6 + 57.56
  assert.equal(res.target1Price, 24875.04); // 24932.6 - 57.56
  assert.equal(res.target2Price, 24817.48); // 24932.6 - 115.12
});

test("fuseChartWithOptionChain: SYNERGY_BEAR verified with High Conviction (2 Lots) when Call Blitz aligns", () => {
  const tv = {
    dir: "SHORT",
    grade: "SYNERGY_BEAR",
    close: 25150,
    sl: 25215,
    cappedSl: 25215,
    rDist: 65,
    actRoof: 25200,
    actFloor: 25000,
  };

  const liveScanner = {
    corridor: {
      deltaPCR: 0.62,
      floorStrike: 25000,
      roofStrike: 25200,
    },
    smartMoneyFusion: { primaryScenario: "HIGH_CONVICTION_BEARISH_SYNERGY" },
    futures: { quadrant: "SHORT_BUILDUP" },
  };

  const res = fuseChartWithOptionChain(tv, liveScanner);
  assert.equal(res.decision, "EXECUTE_HIGH_CONVICTION_SYNERGY");
  assert.equal(res.recommendedLots, 2);
  assert.equal(res.tier, "HIGH_CONVICTION_SYNERGY");
  assert.match(res.reasoning, /HIGH CONVICTION BEAR SYNERGY VERIFIED/);
});

test("fuseChartWithOptionChain: SYNERGY_BEAR VETOED (0 Lots) when real Option Chain shows Put Writing / Floor Defense (Nov 9 Scenario)", () => {
  const tv = {
    dir: "SHORT",
    grade: "SYNERGY_BEAR",
    close: 25035, // Near floor 25000
    sl: 25100,
    cappedSl: 25100,
    rDist: 65,
    actFloor: 25000,
  };

  // Exactly Nov 9 market state: ΔPCR=1.07, defending 25000 floor
  const liveScanner = {
    corridor: {
      deltaPCR: 1.07,
      floorStrike: 25000,
      roofStrike: 25200,
    },
    futures: { quadrant: "LONG_UNWINDING" },
  };

  const res = fuseChartWithOptionChain(tv, liveScanner);
  assert.equal(res.decision, "VETO_DIVERGENT_SYNERGY");
  assert.equal(res.recommendedLots, 0);
  assert.match(res.reasoning, /VETOED.*Floor defense near 25000/);
});

// 27-Nov-2026: both bear synergies sat within 50 pts of the 25800 Put Floor and were DOWNGRADE_TO_SCALP,
// which the Algo never receives. The near-wall downgrade is removed; the defended-wall veto stays.
for (const [label, close, dpcr, want] of [
  ["09:45 bar, 41 pts above the floor, ΔPCR 0.81 → MODERATE", 25841.15, 0.81, "EXECUTE_MODERATE_SYNERGY"],
  ["10:15 bar, on the floor, ΔPCR 0.74 → HIGH CONVICTION", 25801.3, 0.74, "EXECUTE_HIGH_CONVICTION_SYNERGY"],
]) {
  test(`fuseChartWithOptionChain: SYNERGY_BEAR near the Put Floor is not downgraded to scalp (${label})`, () => {
    const tv = { dir: "SHORT", grade: "SYNERGY_BEAR", close, sl: close + 75, cappedSl: close + 75, rDist: 75, actFloor: 25700 };
    const liveScanner = {
      corridor: { deltaPCR: dpcr, floorStrike: 25800, roofStrike: 25900 },
      smartMoneyFusion: { primaryScenario: "MIXED_FLOW" },
      futures: { quadrant: "SHORT_BUILDUP" },
    };
    const res = fuseChartWithOptionChain(tv, liveScanner);
    assert.equal(res.decision, want);
    assert.doesNotMatch(res.reasoning, /approaching Put Floor/);
  });
}

test("fuseChartWithOptionChain: SYNERGY_BEAR at the Put Floor with ΔPCR ≥ 0.85 is still VETOED (defended floor)", () => {
  const tv = { dir: "SHORT", grade: "SYNERGY_BEAR", close: 25820, sl: 25895, cappedSl: 25895, rDist: 75, actFloor: 25700 };
  const liveScanner = { corridor: { deltaPCR: 0.9, floorStrike: 25800, roofStrike: 25900 }, futures: { quadrant: "SHORT_BUILDUP" } };
  assert.equal(fuseChartWithOptionChain(tv, liveScanner).decision, "VETO_DIVERGENT_SYNERGY");
});

test("fuseChartWithOptionChain: SYNERGY_BULL just under the Call Roof is not downgraded to scalp", () => {
  const tv = { dir: "LONG", grade: "SYNERGY_BULL", close: 25170, sl: 25100, cappedSl: 25100, rDist: 70, actRoof: 25400 };
  const liveScanner = { corridor: { deltaPCR: 1.6, floorStrike: 25000, roofStrike: 25200 }, futures: { quadrant: "LONG_BUILDUP" } };
  assert.equal(fuseChartWithOptionChain(tv, liveScanner).decision, "EXECUTE_HIGH_CONVICTION_SYNERGY");
});

test("fuseChartWithOptionChain: SYNERGY_BULL verified with High Conviction (2 Lots) when Put Blitz aligns", () => {
  const tv = {
    dir: "LONG",
    grade: "SYNERGY_BULL",
    close: 25060,
    sl: 24995,
    cappedSl: 24995,
    rDist: 65,
    actRoof: 25300,
    actFloor: 25000,
  };

  const liveScanner = {
    corridor: {
      deltaPCR: 1.42,
      floorStrike: 25000,
      roofStrike: 25300,
    },
    smartMoneyFusion: { primaryScenario: "HIGH_CONVICTION_BULLISH_SYNERGY" },
    futures: { quadrant: "LONG_BUILDUP" },
  };

  const res = fuseChartWithOptionChain(tv, liveScanner);
  assert.equal(res.decision, "EXECUTE_HIGH_CONVICTION_SYNERGY");
  assert.equal(res.recommendedLots, 2);
  assert.equal(res.tier, "HIGH_CONVICTION_SYNERGY");
  assert.match(res.reasoning, /HIGH CONVICTION BULL SYNERGY VERIFIED/);
});

test("fuseChartWithOptionChain: SYNERGY_BULL VETOED (0 Lots) when real Option Chain shows Call Writing resistance", () => {
  const tv = {
    dir: "LONG",
    grade: "SYNERGY_BULL",
    close: 25120,
    sl: 25055,
    cappedSl: 25055,
    rDist: 65,
  };

  const liveScanner = {
    corridor: {
      deltaPCR: 0.65, // Real Call Blitz, not Put Blitz!
      floorStrike: 25000,
      roofStrike: 25200,
    },
    futures: { quadrant: "SHORT_BUILDUP" },
  };

  const res = fuseChartWithOptionChain(tv, liveScanner);
  assert.equal(res.decision, "VETO_DIVERGENT_SYNERGY");
  assert.equal(res.recommendedLots, 0);
  assert.match(res.reasoning, /VETOED.*Call Writing resistance/);
});

test("evaluateActiveTradeLifecycle: Long trade triggers T1, moves SL to cost", async () => {
  const trade = {
    active: true,
    grade: "BEAR_TRAP_BUY",
    direction: "LONG",
    entryPrice: 24908,
    target1Price: 25045,
    target2Price: 25182,
    stopLoss: 24771,
    riskPoints: 137,
    target1Dist: 137,
    target2Dist: 274,
    hitT1: false,
  };

  let store = { "nifty:tv:active_trade": JSON.stringify(trade) };
  let list = [];
  const mockRedis = {
    async get(k) { return store[k] || null; },
    async set(k, v) { store[k] = v; return "OK"; },
    async del(k) { delete store[k]; return 1; },
    async lpush(k, v) { list.unshift(v); return list.length; },
  };

  const res = await evaluateActiveTradeLifecycle(25050, 25055, 24908, mockRedis);
  assert.equal(res?.event, "TARGET_1_HIT");
  assert.equal(res?.activeTrade.hitT1, true);
  assert.equal(res?.activeTrade.stopLoss, 24908); // SL moved to cost!
  assert.equal(res?.activeTrade.slAtCost, true);
  assert.equal(list.length, 1);
});

test("evaluateActiveTradeLifecycle: Long trade after T1 triggers Breakeven exit at cost", async () => {
  const trade = {
    active: true,
    grade: "BEAR_TRAP_BUY",
    direction: "LONG",
    entryPrice: 24908,
    target1Price: 25045,
    target2Price: 25182,
    stopLoss: 24908, // At cost
    riskPoints: 137,
    target1Dist: 137,
    target2Dist: 274,
    hitT1: true,
    slAtCost: true,
  };

  let store = { "nifty:tv:active_trade": JSON.stringify(trade) };
  let list = [];
  const mockRedis = {
    async get(k) { return store[k] || null; },
    async set(k, v) { store[k] = v; return "OK"; },
    async del(k) { delete store[k]; return 1; },
    async lpush(k, v) { list.unshift(v); return list.length; },
  };

  const res = await evaluateActiveTradeLifecycle(24890, 25050, 24889, mockRedis);
  assert.equal(res?.event, "BREAKEVEN_STOP");
  assert.equal(res?.exitRecord.exitReason, "BREAKEVEN_STOP");
  assert.equal(res?.exitRecord.exitPrice, 24908);
  assert.ok(res?.exitRecord.netPnl > 70); // 137 * 0.6 - 4 = ~78.2 pts profit
  assert.equal(store["nifty:tv:active_trade"], undefined); // Position closed & deleted!
  assert.equal(list.length, 1);
});

test("evaluateActiveTradeLifecycle: Long trade triggers Target 2 full profit exit", async () => {
  const trade = {
    active: true,
    grade: "BEAR_TRAP_BUY",
    direction: "LONG",
    entryPrice: 24908,
    target1Price: 25045,
    target2Price: 25182,
    stopLoss: 24908,
    riskPoints: 137,
    target1Dist: 137,
    target2Dist: 274,
    hitT1: true,
  };

  let store = { "nifty:tv:active_trade": JSON.stringify(trade) };
  let list = [];
  const mockRedis = {
    async get(k) { return store[k] || null; },
    async set(k, v) { store[k] = v; return "OK"; },
    async del(k) { delete store[k]; return 1; },
    async lpush(k, v) { list.unshift(v); return list.length; },
  };

  const res = await evaluateActiveTradeLifecycle(25190, 25195, 25000, mockRedis);
  assert.equal(res?.event, "TARGET_2_HIT");
  assert.equal(res?.exitRecord.exitReason, "TARGET_2_HIT");
  assert.equal(store["nifty:tv:active_trade"], undefined); // Trade closed!
});

test("evaluateActiveTradeLifecycle: Long trade hits initial SL before T1", async () => {
  const trade = {
    active: true,
    grade: "BEAR_TRAP_BUY",
    direction: "LONG",
    entryPrice: 24908,
    target1Price: 25045,
    target2Price: 25182,
    stopLoss: 24771,
    riskPoints: 137,
    target1Dist: 137,
    target2Dist: 274,
    hitT1: false,
  };

  let store = { "nifty:tv:active_trade": JSON.stringify(trade) };
  let list = [];
  const mockRedis = {
    async get(k) { return store[k] || null; },
    async set(k, v) { store[k] = v; return "OK"; },
    async del(k) { delete store[k]; return 1; },
    async lpush(k, v) { list.unshift(v); return list.length; },
  };

  const res = await evaluateActiveTradeLifecycle(24760, 24908, 24750, mockRedis);
  assert.equal(res?.event, "STOP_LOSS_HIT");
  assert.equal(res?.exitRecord.exitReason, "STOP_LOSS_HIT");
  assert.equal(store["nifty:tv:active_trade"], undefined);
});

// ── Extreme-PCR veto for Synergy (owner 8-Dec-2026) ──
// The 11:30 SYNERGY_BULL of 8-Dec-2026 (ΔPCR 2.01 → "high conviction") stopped out; the owner read the
// whole-expiry PCR at 1.65. `pcr` is put OI / call OI for the expiry, not ΔPCR.
import { getSynergyPcrVetoConfig, formatTelegramAlert } from "../api/tv-webhook.js";
import { buildSignalEvent } from "../src/scorecard.js";
import { getFlowBridgeConfig, shouldDispatch } from "../src/flowBridge.js";

const PCR_ENV = ["SYNERGY_PCR_VETO", "SYNERGY_PCR_VETO_HIGH", "SYNERGY_PCR_VETO_LOW"];
function withPcrEnv(vals, fn) {
  const prev = Object.fromEntries(PCR_ENV.map((k) => [k, process.env[k]]));
  for (const k of PCR_ENV) delete process.env[k];
  Object.assign(process.env, vals);
  try { return fn(); } finally {
    for (const k of PCR_ENV) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
  }
}
const bullTv = { dir: "LONG", grade: "SYNERGY_BULL", close: 26129.65, sl: 26045.33, cappedSl: 26045.33, rDist: 84.32, actRoof: 26400 };
const bearTv = { dir: "SHORT", grade: "SYNERGY_BEAR", close: 25663.2, sl: 25758.9, cappedSl: 25758.9, rDist: 95.7, actFloor: 25300 };
const bullSnap = (pcr, extra = {}) => ({ pcr, nearPcr: 1.4, corridor: { deltaPCR: 2.01, floorStrike: 26000, roofStrike: 26400 }, futures: { quadrant: "LONG_BUILDUP" }, ...extra });
const bearSnap = (pcr, extra = {}) => ({ pcr, corridor: { deltaPCR: 0.37, floorStrike: 25300, roofStrike: 25800 }, futures: { quadrant: "SHORT_BUILDUP" }, ...extra });

test("extreme-PCR veto: the 8-Dec SYNERGY_BULL is vetoed at PCR 1.63 and executes below it", () => withPcrEnv({}, () => {
  const veto = fuseChartWithOptionChain(bullTv, bullSnap(1.63));
  assert.equal(veto.decision, "VETO_EXTREME_PCR");
  assert.equal(veto.recommendedLots, 0);
  assert.equal(veto.tier, "VETOED_EXTREME_PCR");
  assert.match(veto.reasoning, /PCR=1\.63 ≥ 1\.63/);
  assert.equal(veto.liveOptionChainMetrics.pcr, 1.63);
  assert.equal(fuseChartWithOptionChain(bullTv, bullSnap(1.65)).decision, "VETO_EXTREME_PCR"); // the 8-Dec reading
  assert.equal(veto.liveOptionChainMetrics.nearPcr, 1.4);
  assert.equal(fuseChartWithOptionChain(bullTv, bullSnap(2.3)).decision, "VETO_EXTREME_PCR");
  const ok = fuseChartWithOptionChain(bullTv, bullSnap(1.62));
  assert.equal(ok.decision, "EXECUTE_HIGH_CONVICTION_SYNERGY");
  assert.equal(ok.liveOptionChainMetrics.pcr, 1.62);
}));

test("extreme-PCR veto: SYNERGY_BEAR is vetoed at PCR ≤ 0.65 and executes above it", () => withPcrEnv({}, () => {
  const veto = fuseChartWithOptionChain(bearTv, bearSnap(0.65));
  assert.equal(veto.decision, "VETO_EXTREME_PCR");
  assert.equal(veto.recommendedLots, 0);
  assert.match(veto.reasoning, /PCR=0\.65 ≤ 0\.65/);
  assert.equal(fuseChartWithOptionChain(bearTv, bearSnap(0.6)).decision, "VETO_EXTREME_PCR"); // the 17-Dec reading
  assert.equal(fuseChartWithOptionChain(bearTv, bearSnap(0.66)).decision, "EXECUTE_HIGH_CONVICTION_SYNERGY");
}));

test("extreme-PCR veto is one-sided: a high PCR does not veto a bear, a low PCR does not veto a bull", () => withPcrEnv({}, () => {
  assert.equal(fuseChartWithOptionChain(bearTv, bearSnap(1.9)).decision, "EXECUTE_HIGH_CONVICTION_SYNERGY");
  assert.equal(fuseChartWithOptionChain(bullTv, bullSnap(0.4)).decision, "EXECUTE_HIGH_CONVICTION_SYNERGY");
}));

test("extreme-PCR veto: a missing or unusable PCR never vetoes, and is stored as null", () => withPcrEnv({}, () => {
  for (const pcr of [undefined, null, "", "abc", 0, -1, NaN]) {
    const r = fuseChartWithOptionChain(bullTv, bullSnap(pcr));
    assert.equal(r.decision, "EXECUTE_HIGH_CONVICTION_SYNERGY", String(pcr));
    assert.equal(r.liveOptionChainMetrics.pcr, null, String(pcr));
  }
  assert.equal(fuseChartWithOptionChain(bullTv, bullSnap("1.70")).decision, "VETO_EXTREME_PCR"); // numeric string
  assert.equal(fuseChartWithOptionChain(bullTv, null).liveOptionChainMetrics.pcr, null);
}));

test("extreme-PCR veto: the existing divergence veto still wins", () => withPcrEnv({}, () => {
  const div = fuseChartWithOptionChain(bullTv, bullSnap(1.8, { futures: { quadrant: "SHORT_BUILDUP" } }));
  assert.equal(div.decision, "VETO_DIVERGENT_SYNERGY");
}));

test("extreme-PCR veto: BULL_TRAP_SELL uses the bear level and is never dispatched (owner 17-Dec-2026)", () => withPcrEnv({}, () => {
  const tv = { dir: "SHORT", grade: "BULL_TRAP_SELL", close: 25790, sl: 25850, actRoof: 25800 };
  const bridge = { enabled: true, decisions: getFlowBridgeConfig({}).decisions };
  for (const pcr of [0.4, 0.6, 0.65]) {
    const veto = fuseChartWithOptionChain(tv, bearSnap(pcr));
    assert.equal(veto.decision, "VETO_EXTREME_PCR", String(pcr));
    assert.equal(veto.recommendedLots, 0);
    assert.equal(veto.tier, "VETOED_EXTREME_PCR");
    assert.equal(shouldDispatch(bridge, veto), false);
  }
  assert.match(fuseChartWithOptionChain(tv, bearSnap(0.65)).reasoning, /Bull Trap Sell.*PCR=0\.65 ≤ 0\.65/);
  const ok = fuseChartWithOptionChain(tv, bearSnap(0.66));
  assert.equal(ok.decision, "EXECUTE_TIER1_SCOUT");
  assert.equal(shouldDispatch(bridge, ok), true);
  assert.equal(fuseChartWithOptionChain(tv, bearSnap(1.9)).decision, "EXECUTE_TIER1_SCOUT"); // one-sided
  assert.equal(fuseChartWithOptionChain(tv, bearSnap(null)).decision, "EXECUTE_TIER1_SCOUT"); // missing PCR never vetoes
  // The older put-writing veto still comes first.
  const div = fuseChartWithOptionChain(tv, bearSnap(0.4, { corridor: { deltaPCR: 1.8, floorStrike: 25300, roofStrike: 25800 }, futures: { quadrant: "LONG_BUILDUP" } }));
  assert.equal(div.decision, "VETO_SIGNAL");
  withPcrEnv({ SYNERGY_PCR_VETO: "false" }, () => assert.equal(fuseChartWithOptionChain(tv, bearSnap(0.4)).decision, "EXECUTE_TIER1_SCOUT"));
}));

test("extreme-PCR veto: BEAR_TRAP_BUY uses the bull level and is never dispatched (owner 17-Dec-2026)", () => withPcrEnv({}, () => {
  const tv = { dir: "LONG", grade: "BEAR_TRAP_BUY", close: 26015, sl: 25965, actFloor: 26000 };
  const bridge = { enabled: true, decisions: getFlowBridgeConfig({}).decisions };
  for (const pcr of [1.63, 1.9]) {
    const veto = fuseChartWithOptionChain(tv, bullSnap(pcr));
    assert.equal(veto.decision, "VETO_EXTREME_PCR", String(pcr));
    assert.equal(veto.recommendedLots, 0);
    assert.equal(shouldDispatch(bridge, veto), false);
  }
  assert.match(fuseChartWithOptionChain(tv, bullSnap(1.63)).reasoning, /Bear Trap Buy.*PCR=1\.63 ≥ 1\.63/);
  const ok = fuseChartWithOptionChain(tv, bullSnap(1.62));
  assert.equal(ok.decision, "EXECUTE_TIER1_SCOUT");
  assert.equal(shouldDispatch(bridge, ok), true);
  assert.equal(fuseChartWithOptionChain(tv, bullSnap(0.4)).decision, "EXECUTE_TIER1_SCOUT"); // one-sided
  assert.equal(fuseChartWithOptionChain(tv, bullSnap(null)).decision, "EXECUTE_TIER1_SCOUT"); // missing PCR never vetoes
  const div = fuseChartWithOptionChain(tv, bullSnap(1.9, { corridor: { deltaPCR: 0.4, floorStrike: 26000, roofStrike: 26400 }, futures: { quadrant: "SHORT_BUILDUP" } }));
  assert.equal(div.decision, "VETO_SIGNAL"); // the older call-writing veto still comes first
  withPcrEnv({ SYNERGY_PCR_VETO: "false" }, () => assert.equal(fuseChartWithOptionChain(tv, bullSnap(1.9)).decision, "EXECUTE_TIER1_SCOUT"));
}));

test("extreme-PCR veto: env switch and levels", () => {
  assert.deepEqual(getSynergyPcrVetoConfig({}), { enabled: true, high: 1.63, low: 0.65 });
  assert.equal(getSynergyPcrVetoConfig({ SYNERGY_PCR_VETO: " False " }).enabled, false);
  assert.equal(getSynergyPcrVetoConfig({ SYNERGY_PCR_VETO: "0" }).enabled, true); // only "false" turns it off
  assert.deepEqual(getSynergyPcrVetoConfig({ SYNERGY_PCR_VETO_HIGH: "1.5", SYNERGY_PCR_VETO_LOW: "0.6" }), { enabled: true, high: 1.5, low: 0.6 });
  for (const bad of [{ SYNERGY_PCR_VETO_HIGH: "abc" }, { SYNERGY_PCR_VETO_HIGH: "-2" }, { SYNERGY_PCR_VETO_HIGH: "" }, { SYNERGY_PCR_VETO_LOW: "0" }, { SYNERGY_PCR_VETO_HIGH: "0.4" }, { SYNERGY_PCR_VETO_LOW: "1.65" }, { SYNERGY_PCR_VETO_HIGH: "0.5", SYNERGY_PCR_VETO_LOW: "0.9" }]) {
    const c = getSynergyPcrVetoConfig(bad);
    assert.deepEqual({ high: c.high, low: c.low }, { high: 1.63, low: 0.65 }, JSON.stringify(bad));
  }
  withPcrEnv({ SYNERGY_PCR_VETO: "false" }, () => {
    const r = fuseChartWithOptionChain(bullTv, bullSnap(1.9));
    assert.equal(r.decision, "EXECUTE_HIGH_CONVICTION_SYNERGY");
    assert.equal(r.liveOptionChainMetrics.pcr, 1.9); // still recorded when the rule is off
  });
  withPcrEnv({ SYNERGY_PCR_VETO_HIGH: "1.5" }, () => {
    assert.equal(fuseChartWithOptionChain(bullTv, bullSnap(1.5)).decision, "VETO_EXTREME_PCR");
    assert.equal(fuseChartWithOptionChain(bullTv, bullSnap(1.49)).decision, "EXECUTE_HIGH_CONVICTION_SYNERGY");
  });
});

test("extreme-PCR veto: never dispatched to the Algo, shown as a veto, measured in the scorecard", () => withPcrEnv({}, () => {
  const veto = fuseChartWithOptionChain(bullTv, bullSnap(1.65));
  const cfg = { ...getFlowBridgeConfig(), enabled: true };
  assert.equal(shouldDispatch(cfg, veto), false);
  assert.equal(shouldDispatch(cfg, { grade: "SYNERGY_BULL", decision: "EXECUTE_HIGH_CONVICTION_SYNERGY" }), true); // the check is live
  const txt = formatTelegramAlert(veto);
  assert.ok(txt.startsWith("🚫 *VETOED · PCR AT AN EXTREME*"), txt);
  assert.match(txt, /PCR `1\.65` \| ΔPCR `2\.01`/);
  assert.match(txt, /DO NOT TRADE \(0 Lots\)/);
  const ev = buildSignalEvent(veto, Date.UTC(2026, 11, 8, 6, 0, 0));
  assert.equal(ev.data.category, "VETOED");
  assert.equal(ev.data.pcr, 1.65);
  assert.equal(ev.data.deltaPcr, 2.01);
  assert.equal(ev.data.entry, 26129.65);
  assert.equal(ev.data.t1 > ev.data.entry && ev.data.sl < ev.data.entry, true); // levels kept, so the outcome is measurable
  const okTxt = formatTelegramAlert(fuseChartWithOptionChain(bullTv, bullSnap(1.2)));
  assert.match(okTxt, /Roof `26400` \| PCR `1\.2`/);
}));
