/**
 * Day view — the first reading of the Smart Money Futures + Options Fusion section (src/dayPlan.js,
 * owner 28-Dec-2026): one headline (RANGING, LIKELY or EARLY), the 10:00 plan with the level where it
 * fails, and the levels that change the headline on a 15-minute close. Display only.
 */
import React from "react";
import { PLAN_TESTED, planText, planStatus, labelIcon } from "./dayPlan.js";
import { pivotText, pivotOdds, pivotAtLevel } from "./pivots.js";

const n = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)).toLocaleString("en-IN") : "—");
const POS_WORD = { AGREES: "agrees", DISAGREES: "does not agree", MIXED: "is mixed", NEUTRAL: "is neutral", UNKNOWN: "is not available" };
const dayName = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

function colorOf({ k, d }, isDark) {
  if (k === "RANGING") return isDark ? "#60a5fa" : "#2563eb";
  if (k === "EARLY") return isDark ? "#fbbf24" : "#b45309";
  return d > 0 ? "#16a34a" : "#dc2626";
}

/** view: computeDayPlan's answer. session: the session's date when it is not today's, else null. */
export function DayBiasPanel({ view, session = null, t, isDark, isMobile }) {
  if (!view) return null;
  const box = (color) => ({ padding: isMobile ? "9px 11px" : "10px 14px", borderRadius: 8, marginBottom: 8, border: color ? `1.5px solid ${color}66` : `1px solid ${t.border}`, background: isDark ? "#0d1b2e" : "#ffffff" });
  const small = { fontSize: isMobile ? 11 : 12, color: t.textSub, marginTop: 4, lineHeight: 1.45 };
  const body = { fontSize: isMobile ? 11.5 : 12.5, color: t.text, lineHeight: 1.45 };
  const title = (
    <div style={{ fontSize: isMobile ? 10 : 11, fontWeight: 800, color: t.textMuted, textTransform: "uppercase", letterSpacing: 0.3 }}>
      Day view · {session ? `last session, ${dayName(session)}` : "today"}
    </div>
  );
  const head = (color, text, extra, since) => (
    <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap", marginTop: 2 }}>
      <span style={{ fontSize: isMobile ? 18 : 22, fontWeight: 900, color, letterSpacing: 0.3 }}>
        {text}{extra ? <span style={{ fontSize: isMobile ? 13 : 15, fontWeight: 800 }}> · {extra}</span> : null}
      </span>
      {since && <span style={{ fontSize: isMobile ? 11.5 : 13, fontWeight: 700, color: t.textSub }}>{since}</span>}
    </div>
  );
  const warn = isDark ? "#fbbf24" : "#b45309";
  // Weekly and monthly pivot: a line when one is close and not tested yet, and both in small print.
  const pivots = view.pivots || [];
  const nearPivots = view.over ? null : pivots.filter((x) => x.near).map((x) => (
    <div key={x.k} data-testid="near-pivot" style={{ ...body, marginTop: 3, color: x.ahead ? warn : t.text }}>
      <strong>{x.ahead ? "⚠️ " : ""}{pivotText(x)}</strong> <span style={{ color: t.textSub }}>{pivotOdds(x)}</span>
    </div>
  ));
  const allPivots = pivots.length ? (
    <div style={small}>Pivots: {pivots.map((x) => `${x.name.split(" ")[0]} ${n(x.p)} (${x.today ? "first tested today" : `${x.tested ? "already tested" : "not tested"} this ${x.k}`})`).join(" · ")}</div>
  ) : null;
  const newPlan = session ? <div style={small}>A new plan is set at 10:00 on each trading day.</div> : null;

  if (view.status !== "OK") {
    const r = view.morning?.status === "FORMING" ? view.morning.range : null;
    return (
      <div data-testid="day-view" style={box(null)}>
        {title}
        <div style={{ ...body, fontWeight: 700, marginTop: 2 }}>
          {view.message}{r ? ` So far ${n(r.low)}–${n(r.high)}. The 10:00 plan decides what kind of day to expect.` : ""}
        </div>
        {newPlan}
      </div>
    );
  }

  if (view.phase !== "PLAN") {
    const b = view.morning.bias;
    const color = b ? colorOf({ k: "LIKELY", d: b === "BULLISH" ? 1 : -1 }, isDark) : null;
    return (
      <div data-testid="day-view" style={box(color)}>
        {title}
        {head(color || t.textSub, b ? `${b === "BEARISH" ? "▼" : "▲"} MORNING READ: ${b}` : "◆ NO CLEAR READ YET", null, b ? `since ${view.morning.since}` : null)}
        <div style={{ ...body, marginTop: 4 }}>{view.message}</div>
        {nearPivots}
        {allPivots}
        {newPlan}
      </div>
    );
  }

  const { headline: h, plan, positioning: pos, value, odds } = view;
  const color = colorOf(h, isDark);
  // A close pivot is part of the verdict's text when the headline points at it, and on a ranging day.
  const tag = view.over ? null : pivots.find((x) => x.ahead || (x.near && h.k === "RANGING"));
  const posColor = pos.verdict === "AGREES" ? color : pos.verdict === "DISAGREES" ? warn : t.textSub;
  return (
    <div data-testid="day-view" style={box(color)}>
      {title}
      {head(color, `${h.icon} ${h.label}`, [view.place, tag && `${tag.name} just ${tag.where}`].filter(Boolean).join(", "), view.over ? `from ${h.since} to the close` : `since ${h.since}`)}
      <div style={{ ...body, marginTop: 4 }}>
        <strong>{plan.at} plan:</strong> {planText(plan)}.{" "}
        <strong style={{ color: plan.state === "VALID" ? t.text : warn }}>{planStatus(view)}.</strong>
      </div>
      {odds && (
        <div style={{ ...body, marginTop: 3, color: odds.against ? warn : t.textSub, fontWeight: odds.against ? 700 : 400 }}>
          Trend odds {odds.at ? `at ${odds.at}` : "now"}: {odds.pct}%.
          {odds.against ? (h.k === "RANGING" ? " The range may not hold: about 6 in 10 days like this ended as trend days." : " The move may not last: only about 1 in 10 days like this ended as trend days.") : ""}
        </div>
      )}

      {nearPivots}

      {!view.over && (
        <>
          <div style={{ ...body, fontWeight: 700, marginTop: 6 }}>
            What changes the headline, on a 15-minute close{view.nextCheck ? ` (next at ${view.nextCheck})` : ""}:
          </div>
          {view.levels.map((x) => {
            const c = colorOf(x, isDark), pivot = pivotAtLevel(pivots, x.level);
            return (
              <div key={`${x.side}-${x.to}`} style={{ ...body, marginTop: 3 }}>
                {x.side} <strong style={{ fontFamily: "monospace", fontSize: isMobile ? 13 : 14.5, color: c }}>{n(x.level)}</strong>
                {" → "}<strong style={{ color: c }}>{labelIcon(x)} {x.to}</strong>
                <span style={{ color: t.textSub }}> · {x.why}{x.testing ? "; price is past it now, but only the close counts" : `, ${n(x.away)} pts away`}{pivot ? ` · ${pivot}` : ""}</span>
              </div>
            );
          })}
        </>
      )}

      <div style={{ ...small, marginTop: 6 }}>
        {value ? <>Value area (70% of the day): <strong style={{ color: t.text }}>{n(value.low)}–{n(value.high)}</strong> · </> : null}
        Nifty {n(view.price)} at {view.time}
      </div>
      {allPivots}
      <div style={small}>
        Positioning{pos.verdict ? <> <strong style={{ color: posColor }}>{POS_WORD[pos.verdict] || POS_WORD.UNKNOWN}</strong></> : ""}: {pos.text}. It grades the view; it never sets it.
      </div>
      {view.changes.length > 1 && <div style={small}>Changes: {view.changes.map((c) => `${c.at} ${c.label.toLowerCase()}`).join(" → ")}</div>}
      {plan.reconstructed && <div style={small}>This session's plan was worked out afterwards from its saved 10:00 range.</div>}
      {newPlan}
      <div style={{ fontSize: isMobile ? 9.5 : 10.5, color: t.textMuted, marginTop: 6, lineHeight: 1.4 }}>
        ℹ️ Tested on {n(PLAN_TESTED.sessions)} sessions (2023–26). A range plan ended as a trend day {PLAN_TESTED.rangeTrendPct}% of the time, a trend
        plan {PLAN_TESTED.trendTrendPct}%, against about 1 in 3 for any day. Once a trend plan was cancelled, {PLAN_TESTED.cancelledPct}% still became trend
        days its way. After LIKELY the rest of the day went that way {PLAN_TESTED.likelyRestPct}% of the time, after EARLY {PLAN_TESTED.earlyRestPct}%: use the
        levels, not the label. Not a trade signal.
      </div>
    </div>
  );
}
