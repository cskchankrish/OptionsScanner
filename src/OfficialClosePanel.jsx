// Official close panel: NSE's final end-of-day futures figures (F&O bhavcopy, ~18:00 IST) next to the
// live reading the scanner showed at the close. Data: GET /api/swing?official=1 (src/officialOi.js).
// Display only: nothing here drives fusion, vetoes, sizing, EOD or carry.
import React, { useEffect, useState } from "react";

const QCOLOR = {
  LONG_BUILDUP: "#16a34a",
  SHORT_COVERING: "#0ea5e9",
  SHORT_BUILDUP: "#dc2626",
  LONG_UNWINDING: "#d97706",
  NEUTRAL: "#94a3b8",
};
const LABEL = {
  LONG_BUILDUP: "LONG BUILD-UP",
  SHORT_BUILDUP: "SHORT BUILD-UP",
  SHORT_COVERING: "SHORT COVERING",
  LONG_UNWINDING: "LONG UNWINDING",
  NEUTRAL: "NEUTRAL",
};
const pct = (x) => (Number.isFinite(Number(x)) ? `${Number(x) >= 0 ? "+" : ""}${Number(x).toFixed(2)}%` : "—");
const lots = (x) => (Number.isFinite(Number(x)) ? Math.round(Number(x)).toLocaleString("en-IN") : "—");
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dd = (iso) => {
  const [y, m, d] = String(iso || "").split("-").map(Number);
  return y ? `${d}-${MON[m - 1]}` : "—";
};
const istToday = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
const istMins = () => {
  const d = new Date(Date.now() + 5.5 * 3600000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};

function Quad({ q, label }) {
  return <strong style={{ color: QCOLOR[q] || "#94a3b8" }}>{label || LABEL[q] || q || "—"}</strong>;
}

export function OfficialClosePanel({ t, isDark, isMobile }) {
  const [v, setV] = useState(null);
  const [err, setErr] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch("/api/swing?official=1")
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          if (!alive) return;
          if (j && j.ok) { setV(j.official || null); setErr(false); } else setErr(true);
        })
        .catch(() => alive && setErr(true));
    load();
    const id = setInterval(load, 10 * 60 * 1000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  const fs = isMobile ? 10.5 : 11.5;
  const box = {
    marginTop: 8,
    padding: isMobile ? "8px 10px" : "10px 12px",
    borderRadius: 8,
    background: isDark ? "#0d1b2e" : "#f8fafc",
    border: `1px solid ${isDark ? "#1e3a5f" : "#cbd5e1"}`,
    fontSize: fs,
    color: t.text,
    lineHeight: 1.5,
  };
  const head = (
    <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 6, marginBottom: 4 }}>
      <span style={{ fontWeight: 900, fontSize: isMobile ? 11 : 12, textTransform: "uppercase", color: t.textMuted }}>
        📋 Official close · NSE final figures
      </span>
      <span style={{ fontSize: isMobile ? 9.5 : 10, color: t.textMuted }}>F&O bhavcopy, published ~18:00 IST</span>
    </div>
  );

  if (!v) {
    return (
      <div style={box}>
        {head}
        <div style={{ color: t.textSub }}>{err ? "Official figures unavailable right now." : "No official figures stored yet. The VM fetches them every weekday after ~18:00 IST."}</div>
      </div>
    );
  }

  const today = istToday();
  // A weekday whose session has started and whose official figures are not in yet (~18:00 IST).
  // Exchange holidays are not known here; the banner then just reads "arrive after ~18:00".
  const istDow = new Date(`${today}T00:00:00Z`).getUTCDay();
  const pendingToday = v.date < today && istDow >= 1 && istDow <= 5 && istMins() >= 555;
  const d = v.day || {};
  const live = v.live;
  const w = v.window;
  const s = v.study || {};
  const statusTag = live?.status === "REVISED"
    ? { text: "REVISED", bg: "#ef444422", fg: "#ef4444" }
    : live?.status === "CONFIRMED"
      ? { text: "CONFIRMED", bg: "#16a34a22", fg: "#16a34a" }
      : null;

  return (
    <div style={box}>
      {head}
      <div>
        <strong style={{ color: t.textMuted }}>{dd(v.date)} close:</strong>{" "}
        futures ₹{Number(d.futClose).toLocaleString("en-IN", { maximumFractionDigits: 2 })} ({pct(d.pricePct)}) · OI {lots(d.oiLots)} lots ({pct(d.oiPct)}) →{" "}
        <Quad q={d.quadrant} label={d.label} />
        <div style={{ color: t.textSub, fontSize: fs - 1 }}>{d.meaning}</div>
      </div>
      {live && (
        <div style={{ marginTop: 4 }}>
          <strong style={{ color: t.textMuted }}>Live reading at that close:</strong>{" "}
          <Quad q={live.quadrant} label={live.label} /> (OI {pct(live.oiPct)}){" "}
          {statusTag && (
            <span style={{ fontSize: fs - 1.5, fontWeight: 800, padding: "1px 6px", borderRadius: 4, background: statusTag.bg, color: statusTag.fg }}>{statusTag.text}</span>
          )}
          <span style={{ color: t.textSub }}> · live OI was {pct(live.gapPct)} vs official ({live.gapLots >= 0 ? "+" : ""}{lots(live.gapLots)} lots)</span>
        </div>
      )}
      {w && (
        <div style={{ marginTop: 4 }}>
          <strong style={{ color: t.textMuted }}>{dd(w.from)} → {dd(w.to)} ({w.changes} sessions):</strong>{" "}
          price {pct(w.pricePct)}, OI {pct(w.oiPct)} → <Quad q={w.quadrant} label={w.label} />
          <span style={{ color: t.textSub }}> · {w.meaning}</span>
        </div>
      )}
      {s.sessions > 0 && (
        <div style={{ marginTop: 4, color: t.textSub, fontSize: fs - 1 }}>
          Live vs official, last {s.sessions} sessions: live OI above official on {s.liveHigherCount}/{s.sessions} (median {pct(s.medianGapPct)}, range {pct(s.minGapPct)} to {pct(s.maxGapPct)})
          {s.directionN ? `; day's OI direction matched ${s.directionAgree}/${s.directionN}` : ""}
          {s.quadrantN ? `; reading matched ${s.quadrantAgree}/${s.quadrantN}` : ""}.{" "}
          {Array.isArray(v.history) && v.history.length > 0 && (
            <button onClick={() => setOpen(!open)} style={{ fontSize: fs - 1.5, padding: "0 6px", borderRadius: 4, border: `1px solid ${t.border}`, background: "transparent", color: t.textSub, cursor: "pointer" }}>
              {open ? "hide days" : "show days"}
            </button>
          )}
        </div>
      )}
      {open && Array.isArray(v.history) && (
        <div style={{ marginTop: 4, overflowX: "auto" }}>
          <table style={{ fontSize: fs - 1.5, borderCollapse: "collapse", minWidth: 300 }}>
            <thead>
              <tr style={{ color: t.textMuted }}>
                <th style={{ textAlign: "left", paddingRight: 10 }}>Date</th>
                <th style={{ textAlign: "left", paddingRight: 10 }}>Official</th>
                <th style={{ textAlign: "left", paddingRight: 10 }}>Live said</th>
                <th style={{ textAlign: "right", paddingRight: 10 }}>Live OI vs official</th>
              </tr>
            </thead>
            <tbody>
              {v.history.map((h) => (
                <tr key={h.date}>
                  <td style={{ paddingRight: 10 }}>{dd(h.date)}</td>
                  <td style={{ paddingRight: 10 }}><Quad q={h.officialQuadrant} /> ({pct(h.officialOiPct)})</td>
                  <td style={{ paddingRight: 10 }}>{h.liveQuadrant ? <Quad q={h.liveQuadrant} /> : h.liveRolled ? "contract roll" : "—"}{h.quadrantAgrees === false ? " ✗" : h.quadrantAgrees ? " ✓" : ""}</td>
                  <td style={{ textAlign: "right", paddingRight: 10 }}>{pct(h.gapPct)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div style={{ marginTop: 4, color: t.textMuted, fontSize: fs - 1.5 }}>
        {pendingToday
          ? `Today's official figures arrive after ~18:00 IST. Until then the live OI above is provisional: the exchange's live OI is not its final figure.`
          : "These are the exchange's final figures. The live OI during a session is provisional."}
      </div>
    </div>
  );
}
