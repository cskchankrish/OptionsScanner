/**
 * Structured view of a calibrated plan-document session (src/planDocV2.js, format CALIBRATED_V2):
 * one block per half with the FINAL call as the headline, MARKET and ASTRO as chips, the FINAL
 * reasoning in one line and the full reasons behind a "Why" toggle; then the key levels as
 * support / resistance lists. Display only.
 */

import { explanationOf } from "./planDocV2.js";

export { explanationOf };

const CALL_STYLE = {
  BULLISH: { fg: "#16a34a", bgLight: "#dcfce7", bgDark: "#052e16", label: "BULLISH" },
  BEARISH: { fg: "#ef4444", bgLight: "#fee2e2", bgDark: "#2d0a0a", label: "BEARISH" },
  RANGE: { fg: "#d97706", bgLight: "#fef3c7", bgDark: "#2a1b0a", label: "RANGE" },
  NO_CALL: { fg: "#64748b", bgLight: "#f1f5f9", bgDark: "#1e293b", label: "NO CALL" },
  UNPARSED: { fg: "#94a3b8", bgLight: "#f8fafc", bgDark: "#0f172a", label: "UNREADABLE" },
};
const styleOf = (call) => CALL_STYLE[call] || CALL_STYLE.UNPARSED;
/** Secondary text: the theme's textMuted (#475569) is too faint on the dark card. */
const subColor = (isDark) => (isDark ? "#a3b3c7" : "#475569");
const hhmm = (m) => (Number.isFinite(Number(m)) ? `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}` : "?");

function callText(track) {
  if (!track) return "—";
  const s = styleOf(track.call);
  const band = track.band ? ` ${track.band.low.toLocaleString("en-IN")}–${track.band.high.toLocaleString("en-IN")}` : "";
  return `${s.label}${band}${track.prob != null ? ` ${track.prob}%` : ""}`;
}

function Badge({ track, isDark, big = false, prefix = null }) {
  const s = styleOf(track?.call);
  return (
    <span style={{
      display: "inline-flex", alignItems: "center", gap: 5,
      fontSize: big ? 13 : 11, fontWeight: big ? 900 : 700, letterSpacing: 0.2,
      color: s.fg, background: isDark ? s.bgDark : s.bgLight,
      border: `1px solid ${s.fg}44`, borderRadius: 6, padding: big ? "3px 9px" : "1px 7px", whiteSpace: "nowrap",
    }}>
      {prefix && <span style={{ fontWeight: 600, opacity: 0.8 }}>{prefix}</span>}
      {callText(track)}
    </span>
  );
}

function HalfBlock({ h, t, isDark, isMobile }) {
  const sub = subColor(isDark);
  const fin = h.final || {};
  const s = styleOf(fin.call);
  const title = h.half === "FIRST" ? "1st Half" : "2nd Half";
  const win = h.window ? `${hhmm(h.window.startMins)}–${hhmm(h.window.endMins)} IST` : "window not stated";
  const finalWhy = explanationOf(fin.text);
  const agree = h.market?.call && h.astro?.call && h.market.call === h.astro.call;
  return (
    <div style={{
      borderRadius: 8, padding: isMobile ? "9px 10px" : "10px 12px", marginBottom: 10,
      background: isDark ? "rgba(255,255,255,0.03)" : "#ffffff",
      borderTop: `1px solid ${t.border}`, borderRight: `1px solid ${t.border}`, borderBottom: `1px solid ${t.border}`, borderLeft: `4px solid ${s.fg}`,
    }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
        <span style={{ fontSize: isMobile ? 13 : 14.5, fontWeight: 900, color: t.text }}>{title}</span>
        <span style={{ fontSize: isMobile ? 11 : 12, color: sub, fontWeight: 600 }}>{win}</span>
        <span style={{ marginLeft: "auto" }}><Badge track={fin} isDark={isDark} big prefix="FINAL" /></span>
      </div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
        <Badge track={h.market} isDark={isDark} prefix="MARKET" />
        <Badge track={h.astro} isDark={isDark} prefix="ASTRO" />
        {h.astroLock?.status === "LOCKED" && (
          <span title={`Matches the Locked Astro Grid${h.astroLock.writtenOn ? ` written ${h.astroLock.writtenOn}` : ""}`} style={{ fontSize: 11, fontWeight: 700, color: sub }}>🔒 locked{h.astroLock.writtenOn ? ` ${h.astroLock.writtenOn.slice(8, 10)}-${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(h.astroLock.writtenOn.slice(5, 7)) - 1]}` : ""}</span>
        )}
        {h.astroLock?.status === "CHANGED" && (
          <span style={{ fontSize: 11, fontWeight: 700, color: "#ef4444" }}>⚠ differs from locked grid ({callText(h.astroLock)})</span>
        )}
        {h.market?.call && h.astro?.call && (
          <span style={{ fontSize: 11, fontWeight: 700, color: agree ? "#16a34a" : "#d97706" }}>{agree ? "✓ agree" : "⚠ disagree"}</span>
        )}
      </div>
      {finalWhy && (
        <div style={{ fontSize: isMobile ? 11.5 : 12.5, lineHeight: 1.55, color: t.text }}>{finalWhy}</div>
      )}
      {h.note && <div style={{ fontSize: 11, color: "#d97706", marginTop: 4 }}>⚠ {h.note}</div>}
      {(h.market?.text || h.astro?.text) && (
        <details style={{ marginTop: 6 }}>
          <summary style={{ cursor: "pointer", fontSize: 11.5, fontWeight: 700, color: t.accentSub }}>Why (market &amp; astro reasons)</summary>
          {h.market?.text && (
            <div style={{ fontSize: 11.5, lineHeight: 1.55, color: sub, marginTop: 5 }}>
              <strong style={{ color: t.text }}>Market:</strong> {explanationOf(h.market.text)}
            </div>
          )}
          {h.astro?.text && (
            <div style={{ fontSize: 11.5, lineHeight: 1.55, color: sub, marginTop: 4 }}>
              <strong style={{ color: t.text }}>Astro:</strong> {explanationOf(h.astro.text)}
            </div>
          )}
        </details>
      )}
    </div>
  );
}

function LevelList({ title, items, color, t, isDark, isMobile }) {
  const sub = subColor(isDark);
  if (!items?.length) return null;
  return (
    <div style={{ flex: 1, minWidth: isMobile ? "100%" : 220 }}>
      <div style={{ fontSize: 11.5, fontWeight: 900, color, textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 4 }}>{title}</div>
      {items.map((x, i) => (
        <div key={i} style={{ display: "flex", gap: 8, alignItems: "baseline", marginBottom: 4 }}>
          <span style={{ fontSize: isMobile ? 12.5 : 13.5, fontWeight: 900, color: t.text, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{x.value}</span>
          <span style={{ fontSize: 11, lineHeight: 1.45, color: sub }}>{x.label}</span>
        </div>
      ))}
    </div>
  );
}

/** True when a session can be shown in the structured layout. */
export function isStructuredPlan(session) {
  return Boolean(session && session.format === "CALIBRATED_V2" && Array.isArray(session.halves) && session.halves.length);
}

export function PlanDocHalves({ session, t, isDark, isMobile }) {
  const sub = subColor(isDark);
  if (!isStructuredPlan(session)) return null;
  const lv = session.levels;
  const hasLevels = lv && (lv.supports?.length || lv.resistances?.length);
  // Older cached sessions carry no parsed levels: fall back to the key-levels line of the forecast.
  const levelsLine = !hasLevels ? String(session.forecast || "").split("\n").find((l) => /^Key levels:/i.test(l)) : null;
  return (
    <div style={{ marginBottom: 12 }}>
      {session.halves.map((h) => <HalfBlock key={h.half} h={h} t={t} isDark={isDark} isMobile={isMobile} />)}
      {hasLevels ? (
        <div style={{ borderRadius: 8, border: `1px solid ${t.border}`, padding: isMobile ? "9px 10px" : "10px 12px" }}>
          <div style={{ fontSize: isMobile ? 12.5 : 13.5, fontWeight: 900, color: t.accentSub, marginBottom: 6 }}>Key Levels</div>
          <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
            <LevelList title="Resistance" items={lv.resistances} color="#ef4444" t={t} isDark={isDark} isMobile={isMobile} />
            <LevelList title="Support" items={lv.supports} color="#16a34a" t={t} isDark={isDark} isMobile={isMobile} />
          </div>
        </div>
      ) : levelsLine ? (
        <div style={{ fontSize: isMobile ? 11.5 : 12.5, lineHeight: 1.6, color: sub }}>{levelsLine}</div>
      ) : null}
    </div>
  );
}
