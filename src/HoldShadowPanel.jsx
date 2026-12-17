import React from "react";

/** Paper test of holding a signal (src/holdShadow.js) for the Scorecard tab. Measurement only. */
const OUTCOME = {
  RELEASED: "entered late", STOP_FIRST: "dropped: stop touched first",
  TARGET_FIRST: "missed: target reached first", NOT_RELEASED: "never released",
};
const signed = (v) => (v == null ? "—" : `${v > 0 ? "+" : ""}${v}`);

export function HoldShadowPanel({ t, rolling }) {
  const cell = { padding: "6px 8px", borderBottom: `1px solid ${t.border}`, fontSize: 12, verticalAlign: "top" };
  const head = { ...cell, fontWeight: 800, color: t.textMuted, textTransform: "uppercase", fontSize: 10.5 };
  const colour = (v) => (v > 0 ? "#16a34a" : v < 0 ? "#ef4444" : t.textSub);
  const rules = Object.entries(rolling?.rules || {});
  const rows = (rolling?.rows || []).slice().sort((a, b) => `${b.date}${b.time}`.localeCompare(`${a.date}${a.time}`)).slice(0, 30);
  return (
    <div style={{ margin: "16px 0" }}>
      <div style={{ fontWeight: 800, marginBottom: 4 }}>Hold the signal (paper test) — wait for PCR or the longs to ease, then enter</div>
      <div style={{ fontSize: 11, color: t.textMuted, marginBottom: 6 }}>
        No order is ever held or sent. Finished days only, futures index points, not rupees. Waits up to {rolling?.maxWaitMins ?? 60} minutes and drops the
        idea if the stop or first target is touched first. A plain block is 0 points. Signals on the same day are not independent.
      </div>
      <div style={{ overflowX: "auto" }}>
        <table style={{ borderCollapse: "collapse", width: "100%", background: t.surface }}>
          <thead><tr>{["Idea", "Signals", "Enter at once", "Hold", "Hold better / worse", "Entered late / stop first / target first / never", "Verdict"].map((h) => <th key={h} style={head}>{h}</th>)}</tr></thead>
          <tbody>
            {rules.length === 0 && <tr><td style={cell} colSpan={7}>No data yet.</td></tr>}
            {rules.map(([k, r]) => (
              <tr key={k}>
                <td style={cell}>{r.label}</td>
                <td style={cell}>{r.measurable} over {r.sessions} day(s){r.unmeasurable ? `, ${r.unmeasurable} not measured` : ""}</td>
                <td style={{ ...cell, fontWeight: 800, color: colour(r.immediatePts) }}>{signed(r.immediatePts)}</td>
                <td style={{ ...cell, fontWeight: 800, color: colour(r.holdPts) }}>{signed(r.holdPts)}</td>
                <td style={cell}>{r.holdBetter} / {r.holdWorse}</td>
                <td style={cell}>{r.released} / {r.stopFirst} / {r.targetFirst} / {r.notReleased}</td>
                <td style={cell}>{r.tooFewToJudge ? `Too few to judge (needs ${r.minSample})` : "Enough signals to review"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > 0 && (
        <div style={{ overflowX: "auto", marginTop: 8 }}>
          <table style={{ borderCollapse: "collapse", width: "100%", background: t.surface }}>
            <thead><tr>{["Signal", "Reading", "Enter at once", "Hold"].map((h) => <th key={h} style={head}>{h}</th>)}</tr></thead>
            <tbody>
              {rows.map((x) => {
                const r = x.result;
                return (
                  <tr key={`${x.date}${x.id}`}>
                    <td style={cell}>{x.date} {x.time} {String(x.grade || "").replace(/_/g, " ")}</td>
                    <td style={cell}>{x.rule === "PCR_HOLD" ? `PCR ${x.at} (limit ${x.level})` : `longs ${x.at}% (limit ${x.level}%)`}</td>
                    {r.status === "MEASURED" ? (
                      <>
                        <td style={cell}><strong style={{ color: colour(r.immediate.pts) }}>{signed(r.immediate.pts)}</strong></td>
                        <td style={cell}><strong style={{ color: colour(r.hold.pts) }}>{signed(r.hold.pts)}</strong> · {OUTCOME[r.hold.outcome]} {r.hold.at}</td>
                      </>
                    ) : <td style={{ ...cell, color: t.textMuted }} colSpan={2}>not measured: {r.reason}</td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
