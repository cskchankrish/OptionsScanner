/**
 * The week's Locked Astro Grid (src/planDocV2.js parseAstroGrid → session.astroGrid) as a compact
 * day-by-day table under the plan card's Sectors Guidance: one row per trading day with the 1st and
 * 2nd half astro calls, today highlighted, past days dimmed, and the reasons behind a toggle.
 * Display only — the astro track is one input; the FINAL call in the plan above already blends it.
 */

import { weeklyAstroDays } from "./planDocV2.js";

const CALL_STYLE = {
  BULLISH: { fg: "#16a34a", bgLight: "#dcfce7", bgDark: "#052e16", label: "BULLISH" },
  BEARISH: { fg: "#ef4444", bgLight: "#fee2e2", bgDark: "#2d0a0a", label: "BEARISH" },
  RANGE: { fg: "#d97706", bgLight: "#fef3c7", bgDark: "#2a1b0a", label: "RANGE" },
  NO_CALL: { fg: "#64748b", bgLight: "#f1f5f9", bgDark: "#1e293b", label: "NO CALL" },
};
const UNREADABLE = { fg: "#94a3b8", bgLight: "#f8fafc", bgDark: "#0f172a", label: "UNREADABLE" };
const subColor = (isDark) => (isDark ? "#a3b3c7" : "#475569");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const shortDate = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(String(iso)) ? `${Number(iso.slice(8, 10))}-${MONTHS[Number(iso.slice(5, 7)) - 1]}` : null);
const istToday = (nowMs) => new Date(Number(nowMs) + 330 * 60000).toISOString().slice(0, 10);

function Cell({ entry, half, isDark, isMobile, sub }) {
  if (!entry) {
    return <span style={{ fontSize: 11, color: sub }}>{half}: —</span>;
  }
  const s = CALL_STYLE[entry.call] || UNREADABLE;
  const band = entry.band ? ` ${entry.band.low.toLocaleString("en-IN")}–${entry.band.high.toLocaleString("en-IN")}` : "";
  return (
    <span style={{
      display: "inline-flex", alignItems: "center", gap: 5,
      fontSize: isMobile ? 11 : 11.5, fontWeight: 800, letterSpacing: 0.2,
      color: s.fg, background: isDark ? s.bgDark : s.bgLight,
      border: `1px solid ${s.fg}44`, borderRadius: 6, padding: "2px 8px", whiteSpace: "nowrap",
    }}>
      <span style={{ fontWeight: 600, opacity: 0.8 }}>{half}</span>
      {s.label}{band}{entry.prob != null ? ` ${entry.prob}%` : ""}
    </span>
  );
}

export function WeeklyAstroGrid({ session, t, isDark, isMobile, nowMs = Date.now() }) {
  const days = weeklyAstroDays(session?.astroGrid, istToday(nowMs));
  if (!days.length) return null;
  const sub = subColor(isDark);
  const written = (session.astroGrid.writtenOn || []).map(shortDate).filter(Boolean);
  const conflicts = Array.isArray(session.astroGrid.conflicts) ? session.astroGrid.conflicts : [];
  return (
    <div data-testid="weekly-astro" style={{ marginTop: 12, borderRadius: 8, border: `1px solid ${t.border}`, padding: isMobile ? "9px 10px" : "10px 12px" }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap", marginBottom: 4 }}>
        <span style={{ fontSize: isMobile ? 12.5 : 13.5, fontWeight: 900, color: t.accentSub }}>🪐 Weekly Astro Forecast</span>
        {written.length > 0 && <span style={{ fontSize: 11, fontWeight: 700, color: sub }}>🔒 locked {written.join(", ")}</span>}
      </div>
      <div style={{ fontSize: 11, lineHeight: 1.5, color: sub, marginBottom: 8 }}>
        Astro track only, written before the week's market data. The FINAL call above already weighs it against the market; astro calls have no proven edge yet.
      </div>
      {days.map((d) => {
        const today = d.status === "TODAY";
        const reasons = [["1st", d.FIRST], ["2nd", d.SECOND]].filter(([, e]) => e?.reason);
        return (
          <div key={d.date} style={{
            borderRadius: 6, padding: isMobile ? "6px 8px" : "6px 10px", marginBottom: 6,
            opacity: d.status === "PAST" ? 0.55 : 1,
            background: today ? (isDark ? "rgba(56,189,248,0.08)" : "#eff6ff") : "transparent",
            border: today ? `1px solid ${isDark ? "#1e3a5f" : "#bfdbfe"}` : `1px solid transparent`,
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: isMobile ? 12 : 13, fontWeight: 900, color: t.text }}>{d.label}</span>
              {today && <span style={{ fontSize: 10, fontWeight: 900, color: isDark ? "#38bdf8" : "#1d4ed8", letterSpacing: 0.4 }}>TODAY</span>}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginTop: 4 }}>
              <Cell entry={d.FIRST} half="1st" isDark={isDark} isMobile={isMobile} sub={sub} />
              <Cell entry={d.SECOND} half="2nd" isDark={isDark} isMobile={isMobile} sub={sub} />
            </div>
            {reasons.length > 0 && (
              <details style={{ marginTop: 4 }} open={today && !isMobile}>
                <summary style={{ cursor: "pointer", fontSize: 11, fontWeight: 700, color: t.accentSub }}>Why</summary>
                {reasons.map(([h, e]) => (
                  <div key={h} style={{ fontSize: 11.5, lineHeight: 1.5, color: sub, marginTop: 3 }}>
                    <strong style={{ color: t.text }}>{h} half:</strong> {e.reason}
                  </div>
                ))}
              </details>
            )}
          </div>
        );
      })}
      {conflicts.length > 0 && (
        <div style={{ fontSize: 11, color: "#d97706", marginTop: 4 }}>
          ⚠ The grid lists {conflicts.length} day-half{conflicts.length > 1 ? "s" : ""} twice with different calls; the first one is shown.
        </div>
      )}
    </div>
  );
}
