/**
 * Close-and-flip on an opposite signal, and exit when a live signal is negated (17-Dec-2026, test
 * branch; nothing here is enabled unless its env flag is "true").
 *
 * FLIP: while a trade is open, a new actionable signal on the OPPOSITE side may close it and open
 * the new one, but only when the new signal passed every gate a fresh entry passes (the fused
 * decision is EXECUTE_*) AND the live option chain agrees with the new side. A same-side signal is
 * still blocked (no pyramiding). A refused flip keeps the open trade and logs why.
 *
 * SIGNAL_NEGATED: the TradingView "SD Negation Watcher (test)" re-checks a synergy on final data at
 * the next bar's first tick and sends SIGNAL_NEGATED when it no longer holds. The trade opened by
 * that exact signal (same grade, direction and bar time) is closed.
 *
 * A trade the Algo executes (bridge-owned) can only be closed by telling the Algo, which needs a
 * FLOW_EXIT message the Algo does not handle yet (docs/FLOW_EXIT_CONTRACT.md). Until
 * FLOW_EXIT_ENABLED is "true", a bridge-owned trade is never flipped, and a negation only sends a
 * Telegram asking for a manual close.
 */
import { isBridgeOwned } from "./flowBridge.js";

export const NEGATION_GRADE = "SIGNAL_NEGATED";
export const FLIP_GRADES = ["BEAR_TRAP_BUY", "BULL_TRAP_SELL", "SYNERGY_BULL", "SYNERGY_BEAR"];
export const DEFAULT_FLIP_AGREEMENT = { longMinDeltaPcr: 0.95, shortMaxDeltaPcr: 1.05 };

const flag = (v) => String(v ?? "").trim().toLowerCase() === "true";
const numOr = (v, d) => {
  const n = Number(v);
  return v !== undefined && v !== null && v !== "" && Number.isFinite(n) ? n : d;
};

/** Reads the flags on every call, so an env change takes effect on the next request. */
export function getFlipConfig(env = process.env) {
  return {
    flipEnabled: flag(env.SIGNAL_FLIP_ENABLED),
    negationExitEnabled: flag(env.SIGNAL_NEGATION_EXIT_ENABLED),
    flowExitEnabled: flag(env.FLOW_EXIT_ENABLED),
    flowExitUrl: typeof env.FLOW_EXIT_URL === "string" && env.FLOW_EXIT_URL.trim() ? env.FLOW_EXIT_URL.trim() : null,
    longMinDeltaPcr: numOr(env.FLIP_LONG_MIN_DELTA_PCR, DEFAULT_FLIP_AGREEMENT.longMinDeltaPcr),
    shortMaxDeltaPcr: numOr(env.FLIP_SHORT_MAX_DELTA_PCR, DEFAULT_FLIP_AGREEMENT.shortMaxDeltaPcr),
  };
}

const side = (d) => {
  const s = String(d || "").toUpperCase();
  return s === "LONG" || s === "SHORT" ? s : null;
};

export function isOppositeSide(a, b) {
  const x = side(a);
  const y = side(b);
  return Boolean(x && y && x !== y);
}

/**
 * Does the live option chain agree with a new position on `dir`?
 * LONG: ΔPCR >= longMinDeltaPcr (puts being written, not heavy call writing) and the server's
 * futures quadrant is not SHORT_BUILDUP. SHORT is the mirror. ΔPCR must be present.
 * @returns {{ agrees: boolean, reason: string }}
 */
export function optionChainAgrees(fused, dir, config = getFlipConfig()) {
  const m = fused?.liveOptionChainMetrics || {};
  const dPcr = Number(m.deltaPCR);
  const quad = String(m.serverFutQuad || m.liveFutQuad || "UNAVAILABLE");
  if (!m.connected || m.deltaPCR === null || m.deltaPCR === undefined || !Number.isFinite(dPcr)) {
    return { agrees: false, reason: "no live option-chain ΔPCR to confirm the new side" };
  }
  if (side(dir) === "LONG") {
    if (dPcr < config.longMinDeltaPcr) return { agrees: false, reason: `ΔPCR ${dPcr.toFixed(2)} is below ${config.longMinDeltaPcr} (calls being written, not puts)` };
    if (quad === "SHORT_BUILDUP") return { agrees: false, reason: "server futures quadrant is SHORT_BUILDUP" };
    return { agrees: true, reason: `ΔPCR ${dPcr.toFixed(2)}, futures ${quad}` };
  }
  if (side(dir) === "SHORT") {
    if (dPcr > config.shortMaxDeltaPcr) return { agrees: false, reason: `ΔPCR ${dPcr.toFixed(2)} is above ${config.shortMaxDeltaPcr} (puts being written, not calls)` };
    if (quad === "LONG_BUILDUP") return { agrees: false, reason: "server futures quadrant is LONG_BUILDUP" };
    return { agrees: true, reason: `ΔPCR ${dPcr.toFixed(2)}, futures ${quad}` };
  }
  return { agrees: false, reason: "unknown direction" };
}

/**
 * Decides what a new signal does to an open trade.
 * @returns {{ action: "BLOCK"|"FLIP"|"REFUSE_FLIP", reason: string, via?: "PAPER"|"FLOW_EXIT" }}
 *   BLOCK: unchanged behaviour (flip disabled, or same side). REFUSE_FLIP: opposite side, but a
 *   check failed; the open trade stays and `reason` says why. FLIP: close it and open the new one.
 */
export function evaluateFlip({ activeTrade, fused, config = getFlipConfig() }) {
  if (!config.flipEnabled) return { action: "BLOCK", reason: "flip disabled" };
  if (!activeTrade || !activeTrade.active) return { action: "BLOCK", reason: "no open trade" };
  if (!isOppositeSide(activeTrade.direction, fused?.direction)) {
    return { action: "BLOCK", reason: "same side as the open trade (no pyramiding)" };
  }
  if (!FLIP_GRADES.includes(String(fused?.grade))) return { action: "REFUSE_FLIP", reason: `${fused?.grade} is not an entry signal` };
  const decision = String(fused?.decision || "");
  if (!decision.startsWith("EXECUTE")) {
    return { action: "REFUSE_FLIP", reason: `the new signal failed the entry checks (${decision || "no decision"})` };
  }
  const agree = optionChainAgrees(fused, fused.direction, config);
  if (!agree.agrees) return { action: "REFUSE_FLIP", reason: `option chain does not agree: ${agree.reason}` };
  const st = activeTrade.execution?.status;
  if (st === "PENDING" || st === "UNKNOWN") {
    return { action: "REFUSE_FLIP", reason: `the open trade's order state is ${st}, so it cannot be closed safely` };
  }
  if (isBridgeOwned(activeTrade)) {
    if (!config.flowExitEnabled) return { action: "REFUSE_FLIP", reason: "the open trade is at the broker and the Algo cannot be told to close it yet (FLOW_EXIT off)" };
    return { action: "FLIP", reason: agree.reason, via: "FLOW_EXIT" };
  }
  return { action: "FLIP", reason: agree.reason, via: "PAPER" };
}

/**
 * Is this SIGNAL_NEGATED alert about the open trade? It must name the trade's grade and direction,
 * and its bar time `t` must equal the trade's istTime (both are the Pine bar's close time in IST).
 */
export function negationMatchesTrade(activeTrade, payload) {
  if (!activeTrade || !activeTrade.active) return { match: false, reason: "no open trade" };
  if (String(payload?.negates || "") !== String(activeTrade.grade || "")) return { match: false, reason: `open trade is ${activeTrade.grade}, alert negates ${payload?.negates}` };
  if (side(payload?.dir) !== side(activeTrade.direction)) return { match: false, reason: "direction differs" };
  if (!payload?.t || String(payload.t) !== String(activeTrade.istTime || "")) {
    return { match: false, reason: `bar time ${payload?.t ?? "missing"} is not the open trade's ${activeTrade.istTime ?? "unknown"}` };
  }
  return { match: true, reason: "same signal" };
}

/** Paper result in index points for closing `trade` at `exitPrice` (same −4 charges as other exits). */
export function paperExitPoints(trade, exitPrice) {
  const entry = Number(trade?.entryPrice);
  const exitP = Number(exitPrice);
  if (!Number.isFinite(entry) || !Number.isFinite(exitP)) return null;
  const diff = side(trade.direction) === "LONG" ? exitP - entry : entry - exitP;
  const t1Dist = Number(trade.target1Dist || trade.riskPoints || 0);
  return Number(((trade.hitT1 ? t1Dist * 0.6 + diff * 0.4 : diff) - 4.0).toFixed(2));
}

/** FLOW_EXIT body for the Algo (contract: docs/FLOW_EXIT_CONTRACT.md). */
export function buildFlowExit({ id, ts, tradeId, reason, refPrice = null }) {
  if (!tradeId) return { error: "missing tradeId" };
  if (!["FLIP", "SIGNAL_NEGATED"].includes(reason)) return { error: `bad reason ${reason}` };
  const p = Number(refPrice);
  return {
    exit: {
      v: 1,
      type: "FLOW_EXIT",
      id: String(id),
      ts: Number(ts),
      tradeId: String(tradeId),
      reason,
      refPrice: Number.isFinite(p) && p > 0 ? p : null,
    },
  };
}
