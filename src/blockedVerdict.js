/**
 * What a blocked signal would have been (owner request 23-Dec-2026). BLOCKED_BY_ACTIVE_TRADE used to
 * overwrite the scanner's own decision, so the Telegram message could not say whether the signal had
 * passed the option-chain checks, or how strongly. Information only: nothing here opens, sizes or
 * dispatches a trade, and a blocked signal stays blocked at 0 lots.
 */

/** The decision already made by the scanner, taken just before the one-position rule replaces it. */
export function wouldBeOf(fused) {
  if (!fused?.decision) return null;
  return { decision: String(fused.decision), tier: fused.tier ?? null, reasoning: String(fused.reasoning || "") };
}

const PASSED = {
  EXECUTE_HIGH_CONVICTION_SYNERGY: "HIGH CONVICTION Synergy",
  EXECUTE_MODERATE_SYNERGY: "MODERATE Synergy",
  EXECUTE_TIER1_SCOUT: "TIER-1 Trap Scout",
};
const VETOED = {
  VETO_EXTREME_PCR: "PCR at an extreme",
  VETO_DIVERGENT_SYNERGY: "option chain or futures disagree",
  VETO_SIGNAL: "option chain and futures disagree",
};

/** { passed, text, why } in plain text (the caller escapes it), or null when there is nothing to say. */
export function describeWouldBe(w) {
  const d = String(w?.decision || "");
  if (!d) return null;
  const passed = d.startsWith("EXECUTE");
  if (!passed && !d.startsWith("VETO")) return null;
  const label = (passed ? PASSED[d] : VETOED[d]) || d;
  return {
    passed,
    text: passed ? `Passed all scanner checks · ${label}` : `Would have been VETOED · ${label}`,
    // The size advice belongs to a trade that can be taken; this one cannot.
    why: String(w.reasoning || "").replace(/\s*Sized to \d+ Lots?\./g, "").trim() || null,
  };
}
