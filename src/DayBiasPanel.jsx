/**
 * Prevailing trend — the first reading of the Smart Money Futures + Options Fusion section
 * (src/dayBias.js). It holds until the opposite side of the opening range breaks on a 5-minute close,
 * so it does not flip with every new high or low the way the Turn Tracker does. Display only.
 */
import React from "react";
import { BIAS_TESTED } from "./dayBias.js";

const n = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)).toLocaleString("en-IN") : "—");
const POS_WORD = { AGREES: "agrees", DISAGREES: "does not agree", MIXED: "is mixed", NEUTRAL: "is neutral", UNKNOWN: "is not available" };

export function DayBiasPanel({ bias, t, isDark, isMobile }) {
  if (!bias) return null;
  const box = {
    padding: isMobile ? "9px 11px" : "10px 14px", borderRadius: 8, marginBottom: 8,
    border: `1px solid ${t.border}`, background: isDark ? "#0d1b2e" : "#ffffff",
  };
  const title = (
    <div style={{ fontSize: isMobile ? 10 : 11, fontWeight: 800, color: t.textMuted, textTransform: "uppercase", letterSpacing: 0.3 }}>
      Prevailing trend · today
    </div>
  );
  if (bias.status !== "OK") {
    const soFar = bias.status === "FORMING" && bias.range ? ` So far ${n(bias.range.low)}–${n(bias.range.high)}; the trend is set after 09:30 when a 5-minute close breaks it.` : "";
    return (
      <div data-testid="day-bias" style={box}>
        {title}
        <div style={{ fontSize: isMobile ? 12 : 13, fontWeight: 700, color: t.textSub, marginTop: 2 }}>{bias.message}{soFar}</div>
      </div>
    );
  }
  const color = bias.bias === "BEARISH" ? "#dc2626" : bias.bias === "BULLISH" ? "#16a34a" : t.textSub;
  const head = bias.bias ? `${bias.bias === "BEARISH" ? "▼" : "▲"} LIKELY ${bias.bias}` : "● NO CLEAR TREND YET";
  const pos = bias.positioning || {};
  const posColor = pos.verdict === "AGREES" ? color : pos.verdict === "DISAGREES" ? (isDark ? "#fbbf24" : "#b45309") : t.textSub;
  const away = bias.bias && Number.isFinite(bias.flipLevel) ? Math.abs(bias.flipLevel - bias.price) : null;
  const small = { fontSize: isMobile ? 11 : 12, color: t.textSub, marginTop: 3, lineHeight: 1.45 };
  return (
    <div data-testid="day-bias" style={{ ...box, border: `1.5px solid ${bias.bias ? `${color}66` : t.border}` }}>
      {title}
      <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap", marginTop: 2 }}>
        <span style={{ fontSize: isMobile ? 18 : 22, fontWeight: 900, color, letterSpacing: 0.3 }}>{head}</span>
        {bias.since && <span style={{ fontSize: isMobile ? 11.5 : 13, fontWeight: 700, color: t.textSub }}>since {bias.since}</span>}
        {bias.bias && (
          <span style={{ fontSize: isMobile ? 11.5 : 13, fontWeight: 700, color: t.text }}>
            holds until a 5-min close {bias.bias === "BEARISH" ? "above" : "below"}{" "}
            <strong style={{ fontFamily: "monospace", fontSize: isMobile ? 13 : 15, color }}>{n(bias.flipLevel)}</strong>
          </span>
        )}
      </div>
      <div style={{ fontSize: isMobile ? 11.5 : 12.5, color: t.text, marginTop: 4, lineHeight: 1.45 }}>{bias.message}</div>
      <div style={small}>
        Nifty {n(bias.price)} at {bias.time} · opening range {n(bias.range?.low)}–{n(bias.range?.high)}
        {bias.range?.source === "readings" ? " (09:15–09:30, from minute readings; NSE's 09:30 high and low were not saved for this session)" : " (NSE's high and low, 09:15–09:30)"}
        {away !== null ? ` · ${n(away)} pts from the flip level` : ""}
      </div>
      {bias.bias && (
        <div style={small}>
          Positioning <strong style={{ color: posColor }}>{POS_WORD[pos.verdict] || POS_WORD.UNKNOWN}</strong>{pos.text ? `: ${pos.text}.` : "."}
          {" "}It grades the trend; it never sets or flips it.
        </div>
      )}
      {bias.changes?.length > 1 && (
        <div style={small}>Changes today: {bias.changes.map((c) => `${c.at} ${c.to.toLowerCase()}`).join(" → ")}</div>
      )}
      <div style={{ fontSize: isMobile ? 9.5 : 10.5, color: t.textMuted, marginTop: 6, lineHeight: 1.4 }}>
        ℹ️ Describes the day so far; not a forecast or a trade signal. Tested on {n(BIAS_TESTED.sessions)} sessions (2022–26):
        set on {BIAS_TESTED.setPct}% of days, about one change every 3–4 days; at 12:00 the rest of the day went its way
        {" "}{BIAS_TESTED.restAgreePct}% of the time (a coin flip).
      </div>
    </div>
  );
}
