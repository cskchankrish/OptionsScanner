import { useState, useMemo, useCallback, useEffect } from "react";
import Papa from "papaparse";
import { hasConvictionMetrics, readConvictionMetrics } from "./convictionMetrics.js";
import { isTradableSourceRow } from "./sourceHealth.js";
import { compareStocks } from "./stockSort.js";
import { macroFreshness } from "./macroPanel.js";
import { NiftyFlowView } from "./NiftyFlowView.jsx";
import { ScorecardView } from "./ScorecardView.jsx";
import { LIGHT_INKS_CSS } from "./lightInks.js";
import { StockPicksCard } from "./StockPicksCard.jsx";

// ─── LIVE GOOGLE SHEETS LINK ──────────────────────────────────────────────────
const CSV_URL    = (typeof import.meta !== "undefined" && import.meta.env?.VITE_GOOGLE_SHEETS_CSV_URL) || "https://docs.google.com/spreadsheets/d/e/2PACX-1vQ7ytHIka0TPfS3uN4rVXKf0uGAKXLAp4q0vtHI6aPX4J0qDsz1jKHhRKs_jmlTKfkY85I-npDSihrU/pub?output=csv";
const REFRESH_MS = 15 * 60 * 1000;
const PAGE_SIZE  = 40;

// ─── THEMES ───────────────────────────────────────────────────────────────────
const THEMES = {
  dark: {
    bg:          "#060d18",
    surface:     "#0a1628",
    surface2:    "#0d1b2a",
    border:      "#1e3a5f",
    borderBright:"#2563eb44",
    text:        "#e2e8f0",
    textSub:     "#94a3b8",
    textMuted:   "#475569",
    textFaint:   "#334155",
    accent:      "#3b82f6",
    accentSub:   "#60a5fa",
    accentBg:    "#1e3a5f",
    inputBg:     "#0a1628",
    pillOff:     "#0a1628",
    pillOffText: "#64748b",
    statBg:      "#0a1628",
    liveColor:   "#22c55e",
  },
  light: {
    bg:          "#f0f4f8",
    surface:     "#ffffff",
    surface2:    "#f8fafc",
    border:      "#cbd5e1",
    borderBright:"#3b82f633",
    text:        "#0f172a",
    textSub:     "#374151",
    textMuted:   "#64748b",
    textFaint:   "#94a3b8",
    accent:      "#2563eb",
    accentSub:   "#1d4ed8",
    accentBg:    "#dbeafe",
    inputBg:     "#ffffff",
    pillOff:     "#ffffff",
    pillOffText: "#64748b",
    statBg:      "#ffffff",
    liveColor:   "#16a34a",
  },
};

// ─── SIGNAL & COMBO DEFS ──────────────────────────────────────────────────────
const SIGNAL_DEF = {
  insideDay:  { label:"Inside Day",        pts:25, color:"#f97316" },
  insideVal:  { label:"Inside Value",      pts:20, color:"#a78bfa" },
  confluence: { label:"Confluence Pivots", pts:25, color:"#22c55e" },
  tightDCR:   { label:"Daily CR ≤ 1.5",   pts:10, color:"#06b6d4" },
  tightWCR:   { label:"Weekly CR ≤ 1.5",  pts:10, color:"#06b6d4" },
  tightMCR:   { label:"Monthly CR ≤ 1.5", pts:10, color:"#06b6d4" },
};

const COMBOS = [
  { id:"jackpot",      label:"🎯 JACKPOT — All 6 Signals",     bonus:40, color:"#fbbf24", requires:["insideDay","insideVal","confluence","tightDCR","tightWCR","tightMCR"] },
  { id:"prime",        label:"⭐ Prime — ID + IV + Confluence", bonus:20, color:"#22c55e", requires:["insideDay","insideVal","confluence"] },
  { id:"id_squeeze",   label:"💥 Inside Day + All CR Tight",   bonus:15, color:"#f97316", requires:["insideDay","tightDCR","tightWCR","tightMCR"] },
  { id:"conf_squeeze", label:"🔲 Confluence + All CR Tight",   bonus:15, color:"#a78bfa", requires:["confluence","tightDCR","tightWCR","tightMCR"] },
  { id:"double_in",    label:"🔁 Inside Day + Inside Value",   bonus:8,  color:"#fb923c", requires:["insideDay","insideVal"] },
];

// ─── SCORING ──────────────────────────────────────────────────────────────────
function scoreStock(row) {
  const sigs = {
    insideDay:  row.insideDay  === true,
    insideVal:  row.insideVal  === true,
    confluence: row.confluence === true,
    tightDCR:   typeof row.dcr === "number" && row.dcr <= 1.5,
    tightWCR:   typeof row.wcr === "number" && row.wcr <= 1.5,
    tightMCR:   typeof row.mcr === "number" && row.mcr <= 1.5,
  };
  let score = 0;
  Object.entries(SIGNAL_DEF).forEach(([k,d]) => { if (sigs[k]) score += d.pts; });
  const appliedCombos = COMBOS.filter(c => c.requires.every(r => sigs[r]));
  appliedCombos.forEach(c => { score += c.bonus; });
  return { score, signals: sigs, appliedCombos };
}

function getTier(score) {
  if (score >= 115) return { label:"JACKPOT 🎯", color:"#fbbf24", bg:"#2d1f00", bgLight:"#fef9c3" };
  if (score >=  80) return { label:"A+ Setup",   color:"#16a34a", bg:"#052e16", bgLight:"#dcfce7" };
  if (score >=  55) return { label:"A Setup",    color:"#65a30d", bg:"#1a2e05", bgLight:"#f7fee7" };
  if (score >=  30) return { label:"B Setup",    color:"#d97706", bg:"#2d1b00", bgLight:"#fef3c7" };
  return                   { label:"C Setup",    color:"#64748b", bg:"#1e293b", bgLight:"#f1f5f9" };
}

// ─── CSV PARSER ───────────────────────────────────────────────────────────────
function parseData(rows) {
  const g = (r, k) => { const v = r[k]; return (v !== null && v !== undefined) ? String(v).trim() : ""; };
  const candidates = rows.filter(r => r["NSE Symbol"]);
  const sourceErrors = candidates.filter(r => !isTradableSourceRow(r)).length;
  const stocks = candidates
    .filter(isTradableSourceRow)
    .map(r => {
      const raw = {
        sym:       g(r,"NSE Symbol").replace(/%5E/g,"").replace("NSEI","NIFTY").replace("NSEBANK","BANKNIFTY"),
        name:      g(r,"Scrip Name"),
        dcr:       typeof r["Daily Compression Ratio"]   === "number" ? r["Daily Compression Ratio"]   : null,
        wcr:       typeof r["Weekly Compression Ratio"]  === "number" ? r["Weekly Compression Ratio"]  : null,
        mcr:       typeof r["Monthly Compression Ratio"] === "number" ? r["Monthly Compression Ratio"] : null,
        buyAbove:  Number(r["Buy Above"])   || 0,
        sellBelow: Number(r["Sell Below"])  || 0,
        vol:       Number(r["Volume"])      || 0,
        insideDay: g(r,"Inside Day").toUpperCase()    === "YES",
        insideVal: g(r,"Inside Value").toUpperCase()  === "YES",
        confluence:g(r,"Confluence").includes("Confluence Detected"),
        near200:   g(r,"Near 200EMA D").toUpperCase() === "YES",
        emaDist:   r["EMA Distance%"] ? parseFloat(String(r["EMA Distance%"]).replace("%","")) : null,
        ema200:    Number(r["200 EMA"]) || null,
        conviction:readConvictionMetrics(r),
      };
      const { score, signals, appliedCombos } = scoreStock(raw);
      return { ...raw, score, signals, appliedCombos };
    })
    .sort((a,b) => b.score - a.score);

  if (!stocks.length) throw new Error("No valid rows found. Ensure the sheet is published as CSV.");
  return { stocks, sourceErrors };
}

// ─── HELPERS ──────────────────────────────────────────────────────────────────
const fmt = n => typeof n === "number" ? n.toLocaleString("en-IN") : "—";

function getStrikes(stock) {
  const isIdx = ["NIFTY","BANKNIFTY"].includes(stock.sym);
  const step  = isIdx ? 50 : stock.buyAbove > 5000 ? 100 : stock.buyAbove > 1000 ? 50 : stock.buyAbove > 200 ? 10 : 5;
  return {
    atmCall: Math.ceil(stock.buyAbove   / step) * step,
    otmCall: Math.ceil(stock.buyAbove   / step) * step + step,
    atmPut:  Math.floor(stock.sellBelow / step) * step,
    otmPut:  Math.floor(stock.sellBelow / step) * step - step,
  };
}

function timeAgo(ts) {
  if (!ts) return "never";
  const m = Math.floor((Date.now()-ts)/60000);
  if (m < 1)  return "just now";
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m/60)}h ${m%60}m ago`;
}

// ─── HOOKS ────────────────────────────────────────────────────────────────────
function useIsMobile() {
  const [mobile, setMobile] = useState(() => window.innerWidth < 768);
  useEffect(() => {
    const fn = () => setMobile(window.innerWidth < 768);
    window.addEventListener("resize", fn);
    return () => window.removeEventListener("resize", fn);
  }, []);
  return mobile;
}

// ─── PRIMITIVES ───────────────────────────────────────────────────────────────
function ScoreBar({ score, t }) {
  const pct = Math.min((score/165)*100, 100);
  const { color } = getTier(score);
  return (
    <div style={{ height:5, background:t.border, borderRadius:3, overflow:"hidden" }}>
      <div style={{ height:"100%", width:`${pct}%`, background:color, borderRadius:3, transition:"width .4s" }} />
    </div>
  );
}

function Chip({ label, color }) {
  return (
    <span style={{ fontSize:10, fontWeight:700, padding:"2px 7px", borderRadius:4,
      whiteSpace:"nowrap", background:`${color}22`, border:`1px solid ${color}55`, color }}>
      {label}
    </span>
  );
}

function StatBox({ label, val, color, t }) {
  return (
    <div style={{ background:t.statBg, border:`1px solid ${t.border}`, borderRadius:8,
      padding:"6px 12px", textAlign:"center", flexShrink:0 }}>
      <div style={{ fontSize:9, color:t.textMuted, textTransform:"uppercase", letterSpacing:1 }}>{label}</div>
      <div style={{ fontSize:18, fontWeight:900, color, fontFamily:"monospace" }}>{val}</div>
    </div>
  );
}

// ── Brent + USDINR in the header (display only; numbers from /api/nifty-oi?macro=1) ──
const MACRO_TONES = {
  TAILWIND:      { label:"Tailwind",      color:"#16a34a" },
  MILD_TAILWIND: { label:"Mild tailwind", color:"#65a30d" },
  HEADWIND:      { label:"Headwind",      color:"#dc2626" },
  MILD_HEADWIND: { label:"Mild headwind", color:"#ea580c" },
  MIXED:         { label:"Mixed",         color:"#d97706" },
  FLAT:          { label:"Flat",          color:"#64748b" },
};
const fmtPct = v => (Number.isFinite(v) ? `${v > 0 ? "+" : ""}${v.toFixed(2)}%` : "—");
const moveColor = v => (!Number.isFinite(v) || v === 0 ? "#64748b" : v > 0 ? "#16a34a" : "#dc2626");
const minsToClock = m => (Number.isFinite(m) ? `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}` : null);
const istClock = ms => new Date(ms).toLocaleTimeString("en-IN", { timeZone:"Asia/Kolkata", hour:"2-digit", minute:"2-digit", hour12:false });
const istDayMonth = ms => new Date(ms).toLocaleDateString("en-IN", { timeZone:"Asia/Kolkata", day:"numeric", month:"short" });
// Brent and USDINR numbers use one neutral colour: a rise is not "good" here, so green/red would
// contradict the reading beside them. Only the reading tile and the Nifty move carry colour.
const MACRO_NEUTRAL = "#60a5fa";

function Sparkline({ points, color, width = 64, height = 22 }) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const sx = x => (x1 === x0 ? 0 : ((x - x0) / (x1 - x0)) * (width - 2)) + 1;
  const sy = y => (y1 === y0 ? height / 2 : height - 1 - ((y - y0) / (y1 - y0)) * (height - 2));
  const d = points.map((p, i) => `${i ? "L" : "M"}${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)}`).join(" ");
  return (
    <svg width={width} height={height} style={{ display:"block", flexShrink:0 }} aria-hidden="true">
      <path d={d} fill="none" stroke={color} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

function MacroBox({ label, q, digits, note, series, sessionPct, sinceMin, old, t }) {
  if (!q || !Number.isFinite(q.last)) return null;
  const arrow = !Number.isFinite(q.changePct) || q.changePct === 0 ? "•" : q.changePct > 0 ? "▲" : "▼";
  const since = minsToClock(sinceMin);
  const quietNote = q.quiet ? `no trade since ${q.tradedAt > 0 ? istClock(q.tradedAt) : "earlier"}` : null;
  const tip = [q.symbol, Number.isFinite(q.prevClose) ? `prev close ${q.prevClose}` : null,
    Number.isFinite(sessionPct) && since ? `since ${since}: ${fmtPct(sessionPct)}` : null, quietNote].filter(Boolean).join(" · ");
  return (
    <div title={tip} style={{ background:t.statBg, border:`1px solid ${t.border}`, borderRadius:8,
      padding:"6px 12px", flexShrink:0, display:"flex", alignItems:"center", gap:10, opacity: old || q.quiet ? 0.55 : 1 }}>
      <div style={{ textAlign:"center" }}>
        <div style={{ fontSize:9, color:t.textMuted, textTransform:"uppercase", letterSpacing:1 }}>{label}</div>
        <div style={{ fontSize:18, fontWeight:900, color:t.text, fontFamily:"monospace", lineHeight:1.15 }}>
          {q.last.toLocaleString("en-IN", { minimumFractionDigits:digits, maximumFractionDigits:digits })}
        </div>
        <div style={{ fontSize:10, fontWeight:800, color:MACRO_NEUTRAL, fontFamily:"monospace", whiteSpace:"nowrap" }}>
          {arrow} {fmtPct(q.changePct)}
          {(quietNote || note) ? <span style={{ color:t.textMuted, fontWeight:600, fontFamily:"inherit" }}> · {quietNote || note}</span> : null}
        </div>
      </div>
      <Sparkline points={series} color={MACRO_NEUTRAL} />
    </div>
  );
}

// Brent in dollars. It trades nearly round the clock, so it is dated by its own last trade and is
// never greyed just because the Nifty session is over.
function BrentBox({ q, t }) {
  if (!q || !Number.isFinite(q.last)) return null;
  const arrow = !Number.isFinite(q.changePct) || q.changePct === 0 ? "•" : q.changePct > 0 ? "▲" : "▼";
  const path = (q.path || []).map((v, i) => [i, v]); // by position, so a weekend does not stretch the line
  const from = q.pathFrom > 0 ? istDayMonth(q.pathFrom) : null;
  const tip = ["Brent crude, front-month future, US dollars a barrel",
    Number.isFinite(q.prevClose) ? `previous close $${q.prevClose.toFixed(2)}` : null,
    Number.isFinite(q.low) && Number.isFinite(q.high) ? `day $${q.low.toFixed(2)} to $${q.high.toFixed(2)}` : null,
    `last trade ${istDayMonth(q.tradedAt)} ${istClock(q.tradedAt)} IST`,
    from ? `the line runs from ${from}` : null].filter(Boolean).join(" · ");
  return (
    <div title={tip} style={{ background:t.statBg, border:`1px solid ${t.border}`, borderRadius:8,
      padding:"6px 12px", flexShrink:0, display:"flex", alignItems:"center", gap:10, opacity: q.quiet ? 0.7 : 1 }}>
      <div style={{ textAlign:"center" }}>
        <div style={{ fontSize:9, color:t.textMuted, textTransform:"uppercase", letterSpacing:1, whiteSpace:"nowrap" }}>
          Brent $/bbl{q.quiet ? ` · last ${istDayMonth(q.tradedAt)} ${istClock(q.tradedAt)}` : ""}
        </div>
        <div style={{ fontSize:18, fontWeight:900, color:t.text, fontFamily:"monospace", lineHeight:1.15 }}>{q.last.toFixed(2)}</div>
        <div style={{ fontSize:10, fontWeight:800, color:MACRO_NEUTRAL, fontFamily:"monospace", whiteSpace:"nowrap" }}>
          {q.newContract ? "new contract month" : <>{arrow} {fmtPct(q.changePct)}</>}
          {!q.newContract && Number.isFinite(q.pathPct) && from ? <span style={{ color:t.textMuted, fontWeight:600, fontFamily:"inherit" }}> · {fmtPct(q.pathPct)} since {from}</span> : null}
        </div>
      </div>
      <Sparkline points={path} color={MACRO_NEUTRAL} />
    </div>
  );
}

function MacroRead({ view, fresh, t }) {
  const old = fresh?.state === "OLD";
  const tone = MACRO_TONES[view?.read?.tone];
  if (!tone && !old) return null;
  const sp = view.sessionPct || {};
  const since = minsToClock(view.since?.nifty);
  const when = !(Number(view.asOf) > 0) ? ""
    : old ? ` · last session ${istDayMonth(view.asOf)} ${istClock(view.asOf)}`
    : fresh?.state === "LIVE" ? ` · live ${istClock(view.asOf)}`
    : ` · as of ${istClock(view.asOf)}`;
  const color = old || !tone ? "#64748b" : tone.color;
  return (
    <div title="Textbook reading of today's Brent and rupee moves versus the previous close (cheaper crude and a firmer rupee are usually counted as helpful for Indian shares). Context only: it has not been tested against Nifty here and feeds no signal."
      style={{ background:t.statBg, border:`1px solid ${t.border}`, borderLeft:`3px solid ${color}`, borderRadius:8,
        padding:"6px 12px", flexShrink:0, opacity: old ? 0.6 : 1 }}>
      <div style={{ fontSize:9, color:t.textMuted, textTransform:"uppercase", letterSpacing:1, whiteSpace:"nowrap" }}>{!view.read || (view.read.crudeDir && view.read.usdinrDir) ? "Brent + Rupee" : view.read.crudeDir ? "Brent" : "Rupee"}{when}</div>
      <div style={{ fontSize:15, fontWeight:900, color, lineHeight:1.3, whiteSpace:"nowrap" }}>
        {tone ? tone.label : "—"} <span style={{ fontSize:9, fontWeight:600, color:t.textMuted }}>context, not a signal</span>
      </div>
      <div style={{ fontSize:10, color:t.textMuted, whiteSpace:"nowrap" }}>
        {view.read?.text || "no reading"}
        {Number.isFinite(sp.nifty) && since ? <> · Nifty since {since} <b style={{ color:moveColor(sp.nifty) }}>{fmtPct(sp.nifty)}</b></> : null}
      </div>
    </div>
  );
}

const CONVICTION_DISPLAY = [
  { key:"rank",   label:"Rank",  max:null, title:"Conviction rank" },
  { key:"tier",   label:"Tier",  max:null, title:"Conviction tier" },
  { key:"flow",   label:"Flow",  max:null, title:"Institutional Spurt Flow" },
  { key:"rs",     label:"RS",    max:10,   title:"Relative strength score" },
  { key:"volume", label:"Volume", max:15,  title:"Conviction volume score" },
  { key:"trend",  label:"Trend", max:25,   title:"Trend score" },
  { key:"base",   label:"Base",   max:100, title:"Potential base score" },
];

function convictionMetricColor(key, value, t) {
  if (key === "tier") return { A:"#16a34a", B:"#22c55e", C:"#d97706", D:t.textSub }[value] || t.textFaint;
  if (key === "flow") {
    if (value === "ACCUMULATION") return "#16a34a";
    if (value === "DISTRIBUTION") return "#ef4444";
    return t.textFaint;
  }
  if (!Number.isFinite(value)) return t.textFaint;
  if (key === "rank") return value <= 100 ? "#16a34a" : value <= 300 ? "#d97706" : t.textSub;
  const strong = { rs:8, volume:12, trend:20, base:50 }[key];
  const watch  = { rs:6, volume:8,  trend:15, base:40 }[key];
  return value >= strong ? "#16a34a" : value >= watch ? "#d97706" : t.textSub;
}

function ConvictionStrip({ metrics, t }) {
  if (!hasConvictionMetrics(metrics)) return null;
  return (
    <div style={{ display:"grid", gridTemplateColumns:"repeat(7,minmax(0,1fr))",
      borderTop:`1px solid ${t.border}`, marginTop:9, paddingTop:8, minHeight:34 }}>
      {CONVICTION_DISPLAY.map(({ key, label, max, title }) => {
        const value = metrics[key];
        let shown = "—";
        let available = false;
        if (key === "tier") {
          available = /^[ABCD]$/.test(value || "");
          shown = available ? value : "—";
        } else if (key === "flow") {
          available = Boolean(value);
          shown = value === "ACCUMULATION" ? "Acc" : value === "DISTRIBUTION" ? "Dist" : "—";
        } else {
          available = Number.isFinite(value);
          shown = available ? (Number.isInteger(value) ? value : value.toFixed(1)) : "—";
        }
        return (
          <div key={key} title={title} style={{ textAlign:"center", minWidth:0, padding:"0 2px" }}>
            <div style={{ color:t.textMuted, fontSize:8, fontWeight:700, textTransform:"uppercase",
              whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis", letterSpacing:0 }}>{label}</div>
            <div style={{ color:convictionMetricColor(key, value, t), fontFamily:"monospace",
              fontSize:11, fontWeight:900, lineHeight:1.4, whiteSpace:"nowrap" }}>
              {key === "rank" && available ? "#" : ""}{shown}{max && available ? `/${max}` : ""}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ─── THEME TOGGLE BUTTON ──────────────────────────────────────────────────────
function ThemeToggle({ isDark, onToggle, t }) {
  return (
    <button onClick={onToggle}
      style={{ background:t.accentBg, border:`1px solid ${t.border}`, color:t.textSub,
        borderRadius:8, padding:"8px 12px", cursor:"pointer", fontFamily:"inherit",
        fontSize:16, lineHeight:1, WebkitTapHighlightColor:"transparent",
        display:"flex", alignItems:"center", justifyContent:"center" }}>
      {isDark ? "☀️" : "🌙"}
    </button>
  );
}

// ─── MODAL ────────────────────────────────────────────────────────────────────
function Modal({ onClose, t, children }) {
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, []);
  return (
    <div style={{ position:"fixed", inset:0, zIndex:300, display:"flex", alignItems:"flex-end", justifyContent:"center" }}>
      <div onClick={onClose} style={{ position:"absolute", inset:0, background:"#000000bb" }} />
      <div style={{ position:"relative", zIndex:1, background:t.surface, border:`1px solid ${t.border}`,
        borderRadius:"16px 16px 0 0", width:"100%", maxWidth:520, maxHeight:"88vh",
        display:"flex", flexDirection:"column", overflow:"hidden",
        boxShadow:"0 -8px 40px #0006" }}>
        <div style={{ padding:"12px 0 6px", textAlign:"center", flexShrink:0 }}>
          <div style={{ width:36, height:4, background:t.border, borderRadius:2, display:"inline-block" }} />
        </div>
        <div style={{ flex:1, overflowY:"auto", WebkitOverflowScrolling:"touch", padding:"0 16px 32px" }}>
          {children}
        </div>
      </div>
    </div>
  );
}

// ─── DETAIL PANEL ─────────────────────────────────────────────────────────────
function DetailContent({ stock, onClose, t, isDark }) {
  const tier   = getTier(stock.score);
  const str    = getStrikes(stock);
  const callSL  = +(stock.buyAbove  * 0.97).toFixed(2);
  const putSL   = +(stock.sellBelow * 1.03).toFixed(2);
  const callTgt = +(stock.buyAbove  * 1.03).toFixed(2);
  const putTgt  = +(stock.sellBelow * 0.97).toFixed(2);
  const tierBg  = isDark ? tier.bg : tier.bgLight;

  const Row = ({ l, v, c }) => (
    <div style={{ display:"flex", justifyContent:"space-between", padding:"7px 0", borderBottom:`1px solid ${t.border}` }}>
      <span style={{ fontSize:12, color:t.textMuted }}>{l}</span>
      <span style={{ fontSize:12, fontWeight:700, color:c||t.text, fontFamily:"monospace" }}>{v}</span>
    </div>
  );

  return (
    <>
      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", marginBottom:16 }}>
        <div>
          <div style={{ display:"flex", alignItems:"center", gap:8, flexWrap:"wrap" }}>
            <span style={{ fontFamily:"monospace", fontWeight:900, fontSize:22, color:t.text }}>{stock.sym}</span>
            <span style={{ fontSize:11, padding:"3px 9px", background:tierBg, color:tier.color,
              borderRadius:5, fontWeight:800, border:`1px solid ${tier.color}44` }}>{tier.label}</span>
          </div>
          <div style={{ fontSize:11, color:t.textMuted, marginTop:3 }}>{stock.name}</div>
        </div>
        <button onClick={onClose} style={{ background:t.surface2, border:`1px solid ${t.border}`,
          color:t.textSub, borderRadius:8, padding:"8px 14px", cursor:"pointer", fontSize:18,
          flexShrink:0, WebkitTapHighlightColor:"transparent" }}>✕</button>
      </div>

      <div style={{ background:t.surface2, borderRadius:12, padding:16, marginBottom:14, textAlign:"center" }}>
        <div style={{ fontSize:52, fontWeight:900, color:tier.color, fontFamily:"monospace", lineHeight:1 }}>{stock.score}</div>
        <div style={{ fontSize:10, color:t.textMuted, marginTop:4, textTransform:"uppercase", letterSpacing:1 }}>Setup Score — max 165</div>
        <div style={{ marginTop:10 }}><ScoreBar score={stock.score} t={t} /></div>
      </div>

      {stock.appliedCombos?.length > 0 && (
        <div style={{ marginBottom:14 }}>
          <div style={{ fontSize:10, color:t.textMuted, textTransform:"uppercase", letterSpacing:1.5, marginBottom:8, fontWeight:700 }}>🎁 Combo Bonuses</div>
          {stock.appliedCombos.map(c => (
            <div key={c.id} style={{ display:"flex", justifyContent:"space-between", alignItems:"center",
              background:`${c.color}18`, border:`1px solid ${c.color}44`, borderRadius:7,
              padding:"8px 12px", marginBottom:4 }}>
              <span style={{ fontSize:12, color:c.color, fontWeight:700 }}>{c.label}</span>
              <span style={{ fontSize:12, fontFamily:"monospace", color:c.color, fontWeight:900 }}>+{c.bonus}</span>
            </div>
          ))}
        </div>
      )}

      <div style={{ marginBottom:14 }}>
        <div style={{ fontSize:10, color:t.textMuted, textTransform:"uppercase", letterSpacing:1.5, marginBottom:8, fontWeight:700 }}>📡 Signal Breakdown</div>
        {Object.entries(SIGNAL_DEF).map(([key,def]) => (
          <div key={key} style={{ display:"flex", justifyContent:"space-between", padding:"7px 10px", marginBottom:3,
            borderRadius:6, background:stock.signals[key]?`${def.color}18`:"transparent",
            border:`1px solid ${stock.signals[key]?def.color+"44":t.border+"00"}` }}>
            <span style={{ fontSize:12, color:stock.signals[key]?def.color:t.textFaint,
              fontWeight:stock.signals[key]?700:400 }}>
              {stock.signals[key]?"✓":"✗"} {def.label}
            </span>
            <span style={{ fontSize:12, fontFamily:"monospace", color:stock.signals[key]?def.color:t.textFaint }}>
              {stock.signals[key]?`+${def.pts}`:"—"}
            </span>
          </div>
        ))}
      </div>

      <div style={{ marginBottom:14 }}>
        <div style={{ fontSize:10, color:t.textMuted, textTransform:"uppercase", letterSpacing:1.5, marginBottom:8, fontWeight:700 }}>🔄 Compression Ratios</div>
        <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr 1fr", gap:8 }}>
          {[["Daily",stock.dcr],["Weekly",stock.wcr],["Monthly",stock.mcr]].map(([tf,cr]) => {
            const tight = cr!=null && cr<=1.5;
            return (
              <div key={tf} style={{ background: tight?(isDark?"#052e16":"#dcfce7"):t.surface2,
                border:`1px solid ${tight?(isDark?"#166534":"#86efac"):t.border}`,
                borderRadius:8, padding:"10px 8px", textAlign:"center" }}>
                <div style={{ fontSize:9, color:t.textMuted, textTransform:"uppercase", letterSpacing:1 }}>{tf}</div>
                <div style={{ fontSize:22, fontWeight:900, fontFamily:"monospace", marginTop:4,
                  color:cr==null?t.textMuted:cr<=1.5?"#16a34a":cr>=2.5?"#ef4444":"#d97706" }}>
                  {cr!=null?cr.toFixed(2):"—"}
                </div>
                {cr!=null && <div style={{ fontSize:9, marginTop:3, color:cr<=1.5?"#16a34a":t.textMuted }}>{cr<=1.5?"✓ Tight":"Wide"}</div>}
              </div>
            );
          })}
        </div>
      </div>

      {(stock.near200||stock.emaDist!=null) && (
        <div style={{ marginBottom:14, background:t.surface2, border:`1px solid ${t.border}`, borderRadius:8, padding:12 }}>
          <div style={{ fontSize:10, color:t.accent, fontWeight:700, marginBottom:8 }}>📐 200 EMA — Reference Only (not scored)</div>
          <Row l="200 EMA Level" v={stock.ema200?`₹${fmt(stock.ema200)}`:"—"} />
          <Row l="EMA Distance"  v={stock.emaDist!=null?`${stock.emaDist}%`:"—"}
            c={stock.emaDist!=null?(stock.emaDist<3?"#16a34a":stock.emaDist>15?"#ef4444":"#d97706"):undefined} />
          <Row l="Near 200 EMA" v={stock.near200?"Yes ✓":"No"} c={stock.near200?"#16a34a":t.textMuted} />
        </div>
      )}

      <div style={{ background:isDark?"#052e16":"#f0fdf4", border:isDark?"1px solid #166534":"1px solid #86efac",
        borderRadius:10, padding:14, marginBottom:10 }}>
        <div style={{ fontWeight:800, fontSize:13, color:"#16a34a", marginBottom:10 }}>📈 BULLISH CALL SETUP · T+1–T+3</div>
        <Row l="Entry Trigger"   v={`₹${fmt(stock.buyAbove)}`}  c="#16a34a" />
        <Row l="ATM Call Strike" v={`₹${fmt(str.atmCall)}`}     c="#15803d" />
        <Row l="1-OTM Strike"   v={`₹${fmt(str.otmCall)}`} />
        <Row l="Underlying SL"  v={`₹${fmt(callSL)} (−3%)`}    c="#ef4444" />
        <Row l="Target"         v={`₹${fmt(callTgt)} (+3%)`}   c="#16a34a" />
        <div style={{ marginTop:10, background:isDark?"#0d2818":"#dcfce7", borderRadius:6,
          padding:"8px 10px", fontSize:11, color:isDark?"#86efac":"#15803d", lineHeight:1.7 }}>
          <strong>Options SL:</strong> Exit if premium ↓ 35–40% · <strong>Target:</strong> 70–100% gain
        </div>
      </div>

      <div style={{ background:isDark?"#2d0a0a":"#fef2f2", border:isDark?"1px solid #7f1d1d":"1px solid #fca5a5",
        borderRadius:10, padding:14 }}>
        <div style={{ fontWeight:800, fontSize:13, color:"#ef4444", marginBottom:10 }}>📉 BEARISH PUT SETUP · T+1–T+3</div>
        <Row l="Entry Trigger"  v={`₹${fmt(stock.sellBelow)}`} c="#ef4444" />
        <Row l="ATM Put Strike" v={`₹${fmt(str.atmPut)}`}      c="#dc2626" />
        <Row l="1-OTM Strike"  v={`₹${fmt(str.otmPut)}`} />
        <Row l="Underlying SL" v={`₹${fmt(putSL)} (+3%)`}      c="#ef4444" />
        <Row l="Target"        v={`₹${fmt(putTgt)} (−3%)`}     c="#ef4444" />
        <div style={{ marginTop:10, background:isDark?"#2d0808":"#fee2e2", borderRadius:6,
          padding:"8px 10px", fontSize:11, color:isDark?"#fca5a5":"#dc2626", lineHeight:1.7 }}>
          <strong>Options SL:</strong> Exit if premium ↓ 35–40% · <strong>Target:</strong> 70–100% gain
        </div>
      </div>
    </>
  );
}

// ─── STOCK CARD ───────────────────────────────────────────────────────────────
function StockCard({ stock, onClick, t, isDark }) {
  const tier     = getTier(stock.score);
  const str      = getStrikes(stock);
  const topCombo = stock.appliedCombos?.[0];
  const tierBg   = isDark ? tier.bg : tier.bgLight;
  const isAcc    = stock.conviction?.flow === "ACCUMULATION";
  const isDist   = stock.conviction?.flow === "DISTRIBUTION";

  return (
    <div onClick={onClick} style={{ background:t.surface, border:`1.5px solid ${t.border}`,
      borderRadius:12, padding:"14px 16px", cursor:"pointer", position:"relative",
      overflow:"hidden", WebkitTapHighlightColor:"transparent" }}>
      <div style={{ position:"absolute", top:0, left:0, bottom:0, width:3,
        background:tier.color, borderRadius:"12px 0 0 12px" }} />

      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", marginBottom:6 }}>
        <div>
          <div style={{ display:"flex", alignItems:"center", gap:6, flexWrap:"wrap" }}>
            <span style={{ fontFamily:"monospace", fontWeight:900, fontSize:15, color:t.text }}>{stock.sym}</span>
            <span style={{ fontSize:10, padding:"2px 7px", background:tierBg, color:tier.color,
              borderRadius:4, fontWeight:800, border:`1px solid ${tier.color}44` }}>{tier.label}</span>
          </div>
          <div style={{ fontSize:10, color:t.textMuted, marginTop:2 }}>{stock.name}</div>
        </div>
        <div style={{ textAlign:"right", flexShrink:0 }}>
          <div style={{ fontFamily:"monospace", fontSize:22, fontWeight:900, color:tier.color, lineHeight:1 }}>{stock.score}</div>
          <div style={{ fontSize:9, color:t.textMuted }}>/ 165</div>
        </div>
      </div>

      <ScoreBar score={stock.score} t={t} />

      {topCombo && (
        <div style={{ marginTop:8, fontSize:10, fontWeight:700, color:topCombo.color,
          background:`${topCombo.color}18`, border:`1px solid ${topCombo.color}44`,
          borderRadius:5, padding:"3px 10px", display:"inline-block" }}>
          {topCombo.label} <span style={{ opacity:.7 }}>+{topCombo.bonus}pts</span>
        </div>
      )}

      <div style={{ display:"flex", gap:4, marginTop:8, flexWrap:"wrap" }}>
        {stock.signals.insideDay  && <Chip label="Inside Day"   color="#f97316" />}
        {stock.signals.insideVal  && <Chip label="Inside Value" color="#a78bfa" />}
        {stock.signals.confluence && <Chip label="Confluence"   color="#22c55e" />}
        {stock.signals.tightDCR   && <Chip label={`D ${stock.dcr?.toFixed(2)}`} color="#06b6d4" />}
        {stock.signals.tightWCR   && <Chip label={`W ${stock.wcr?.toFixed(2)}`} color="#06b6d4" />}
        {stock.signals.tightMCR   && <Chip label={`M ${stock.mcr?.toFixed(2)}`} color="#06b6d4" />}
      </div>

      {stock.conviction?.flow && (
        <div style={{
          display: "flex", alignItems: "center", justifyContent: "space-between",
          background: isAcc
            ? (isDark ? "rgba(34,197,94,0.12)" : "#f0fdf4")
            : (isDark ? "rgba(239,68,68,0.12)" : "#fef2f2"),
          border: isAcc
            ? (isDark ? "1px solid rgba(34,197,94,0.3)" : "1px solid #86efac")
            : (isDark ? "1px solid rgba(239,68,68,0.3)" : "1px solid #fca5a5"),
          borderRadius: 6, padding: "5px 9px", marginTop: 8, fontSize: 11
        }}>
          <span style={{
            fontWeight: 800,
            color: isAcc ? "#16a34a" : "#ef4444",
            display: "flex", alignItems: "center", gap: 5
          }}>
            {isAcc ? "🟢 ACCUMULATION (Long Bias)" : "🔴 DISTRIBUTION (Short Bias)"}
          </span>
          <span style={{ fontFamily: "monospace", fontSize: 10, color: t.textSub }}>
            {stock.conviction.spurtRvol ? `⚡${stock.conviction.spurtRvol}x RVOL` : ""}
            {stock.conviction.spurtValCr ? ` • ₹${stock.conviction.spurtValCr}Cr` : ""}
          </span>
        </div>
      )}

      <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:6, marginTop:10 }}>
        <div style={{
          background: isDark ? "#052e16" : "#f0fdf4",
          borderRadius: 6, padding: "7px 10px",
          border: isAcc
            ? (isDark ? "2px solid #22c55e" : "2px solid #16a34a")
            : (isDark ? "none" : "1px solid #86efac"),
          boxShadow: isAcc ? (isDark ? "0 0 10px rgba(34,197,94,0.3)" : "0 0 8px rgba(22,163,74,0.25)") : "none"
        }}>
          <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between" }}>
            <span style={{ fontSize:9, color:"#16a34a", fontWeight:700, textTransform:"uppercase" }}>Buy Above</span>
            {isAcc && <span style={{ background:"#16a34a", color:"#fff", fontSize:8, fontWeight:800, padding:"1px 4px", borderRadius:3 }}>FLOW BIAS</span>}
          </div>
          <div style={{ fontFamily:"monospace", fontSize:14, fontWeight:800, color:t.text }}>₹{fmt(stock.buyAbove)}</div>
          <div style={{ fontSize:9, color:t.textMuted }}>ATM Call ₹{fmt(str.atmCall)}</div>
        </div>
        <div style={{
          background: isDark ? "#2d0a0a" : "#fef2f2",
          borderRadius: 6, padding: "7px 10px",
          border: isDist
            ? (isDark ? "2px solid #ef4444" : "2px solid #dc2626")
            : (isDark ? "none" : "1px solid #fca5a5"),
          boxShadow: isDist ? (isDark ? "0 0 10px rgba(239,68,68,0.3)" : "0 0 8px rgba(220,38,38,0.25)") : "none"
        }}>
          <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between" }}>
            <span style={{ fontSize:9, color:"#ef4444", fontWeight:700, textTransform:"uppercase" }}>Sell Below</span>
            {isDist && <span style={{ background:"#ef4444", color:"#fff", fontSize:8, fontWeight:800, padding:"1px 4px", borderRadius:3 }}>FLOW BIAS</span>}
          </div>
          <div style={{ fontFamily:"monospace", fontSize:14, fontWeight:800, color:t.text }}>₹{fmt(stock.sellBelow)}</div>
          <div style={{ fontSize:9, color:t.textMuted }}>ATM Put ₹{fmt(str.atmPut)}</div>
        </div>
      </div>

      <div style={{ display:"flex", gap:12, marginTop:8, fontSize:10, color:t.textMuted, flexWrap:"wrap" }}>
        <span>Vol: <span style={{ color:t.textSub }}>
          {stock.vol>=1e7?`${(stock.vol/1e7).toFixed(1)}Cr`:`${(stock.vol/1e5).toFixed(1)}L`}
        </span></span>
        {stock.near200 && <span style={{ color:"#16a34a" }}>📍 Near 200 EMA</span>}
        {stock.emaDist!=null && (
          <span>EMA: <span style={{ color:stock.emaDist<3?"#16a34a":stock.emaDist>15?"#ef4444":"#d97706" }}>{stock.emaDist}%</span></span>
        )}
      </div>
      <ConvictionStrip metrics={stock.conviction} t={t} />
    </div>
  );
}

// ─── STOCK LIST VIEW ──────────────────────────────────────────────────────────
const SIG_FILTERS = ["All","🟢 Accumulation","🔴 Distribution","Inside Day","Inside Value","Confluence","Tight CR","Tier A","Tier B","Tier C","Tier D"];
const SORT_OPTIONS = [
  ["smart", "Smart Priority"],
  ["setup", "Setup Score"],
  ["rank", "Conviction Rank"],
  ["trend", "Trend Strength"],
];

function StockListView({ stocks, t, isDark }) {
  const [search,    setSearch]    = useState("");
  const [sigFilter, setSigFilter] = useState("All");
  const [minScore,  setMinScore]  = useState(0);
  const [sortMode,  setSortMode]  = useState("smart");
  const [selected,  setSelected]  = useState(null);
  const [page,      setPage]      = useState(1);

  useEffect(() => { setPage(1); }, [search, sigFilter, minScore, sortMode]);

  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    const tierFilter = sigFilter.startsWith("Tier ") ? sigFilter.slice(-1) : null;
    return stocks.filter(s => {
      if (q && !s.sym.toLowerCase().includes(q) && !s.name.toLowerCase().includes(q)) return false;
      if (sigFilter==="🟢 Accumulation" && s.conviction?.flow !== "ACCUMULATION") return false;
      if (sigFilter==="🔴 Distribution" && s.conviction?.flow !== "DISTRIBUTION") return false;
      if (sigFilter==="Inside Day"  && !s.signals?.insideDay)  return false;
      if (sigFilter==="Inside Value"&& !s.signals?.insideVal)  return false;
      if (sigFilter==="Confluence"  && !s.signals?.confluence) return false;
      if (sigFilter==="Tight CR"    && !(s.signals?.tightDCR||s.signals?.tightWCR||s.signals?.tightMCR)) return false;
      if (tierFilter && s.conviction?.tier !== tierFilter) return false;
      return s.score >= minScore;
    }).sort((a,b) => compareStocks(a, b, sortMode));
  }, [stocks, search, sigFilter, minScore, sortMode]);

  const visible = filtered.slice(0, page * PAGE_SIZE);
  const hasMore = visible.length < filtered.length;

  return (
    <div style={{ padding:"12px 14px" }}>
      <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="🔍 Search symbol or name…"
        style={{ width:"100%", boxSizing:"border-box", background:t.inputBg,
          border:`1px solid ${t.border}`, borderRadius:8, padding:"11px 14px",
          color:t.text, fontFamily:"inherit", fontSize:14, outline:"none", marginBottom:10 }} />

      <div style={{ display:"flex", gap:6, overflowX:"auto", WebkitOverflowScrolling:"touch",
        paddingBottom:6, marginBottom:10 }}>
        {SIG_FILTERS.map(f => (
          <button key={f} onClick={()=>setSigFilter(f)}
            style={{ padding:"8px 15px", borderRadius:20, fontSize:12, fontWeight:700,
              cursor:"pointer", fontFamily:"inherit", flexShrink:0, border:"none",
              background: sigFilter===f ? t.accent    : t.pillOff,
              color:      sigFilter===f ? "#ffffff"   : t.pillOffText,
              outline:    sigFilter===f ? "none"      : `1px solid ${t.border}`,
              WebkitTapHighlightColor:"transparent" }}>
            {f}
          </button>
        ))}
      </div>

      <div style={{ display:"flex", alignItems:"center", gap:10, marginBottom:14, flexWrap:"wrap" }}>
        <div style={{ display:"flex", alignItems:"center", gap:10, flex:"1 1 210px", minWidth:190 }}>
          <span style={{ fontSize:11, color:t.textMuted, whiteSpace:"nowrap" }}>Min score:</span>
          <input type="range" min={0} max={100} step={5} value={minScore}
            onChange={e=>setMinScore(+e.target.value)} style={{ flex:1, accentColor:t.accent, minWidth:80 }} />
          <span style={{ fontSize:12, color:t.accent, fontFamily:"monospace", fontWeight:700, minWidth:26 }}>{minScore}</span>
        </div>
        <select aria-label="Sort stocks" value={sortMode} onChange={e=>setSortMode(e.target.value)}
          style={{ width:150, height:34, boxSizing:"border-box", background:t.inputBg,
            border:`1px solid ${t.border}`, borderRadius:7, color:t.textSub,
            fontFamily:"inherit", fontSize:11, fontWeight:700, padding:"0 8px", outline:"none" }}>
          {SORT_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <span style={{ fontSize:11, color:t.textMuted, whiteSpace:"nowrap" }}>· {filtered.length} stocks</span>
      </div>

      <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(300px,1fr))", gap:10 }}>
        {visible.map(s => <StockCard key={s.sym} stock={s} onClick={()=>setSelected(s)} t={t} isDark={isDark} />)}
        {!filtered.length && (
          <div style={{ textAlign:"center", padding:60, color:t.textMuted, gridColumn:"1/-1" }}>
            No stocks match your filters.
          </div>
        )}
      </div>

      {hasMore && (
        <div style={{ textAlign:"center", marginTop:16 }}>
          <button onClick={()=>setPage(p=>p+1)}
            style={{ background:t.surface, border:`1px solid ${t.border}`, color:t.accent,
              borderRadius:8, padding:"11px 28px", cursor:"pointer", fontFamily:"inherit",
              fontSize:13, fontWeight:700, WebkitTapHighlightColor:"transparent" }}>
            Load more ({filtered.length-visible.length} remaining)
          </button>
        </div>
      )}

      {selected && (
        <Modal onClose={()=>setSelected(null)} t={t}>
          <DetailContent stock={selected} onClose={()=>setSelected(null)} t={t} isDark={isDark} />
        </Modal>
      )}
    </div>
  );
}

// ─── SCORING GUIDE ────────────────────────────────────────────────────────────
function ScoringGuide({ t, isDark }) {
  return (
    <div style={{ padding:"16px 14px", maxWidth:680, margin:"0 auto", display:"flex", flexDirection:"column", gap:14 }}>
      <div style={{ background:t.surface, border:`1px solid ${t.border}`, borderRadius:12, padding:18 }}>
        <div style={{ fontWeight:800, fontSize:14, color:t.text, marginBottom:4 }}>📐 Base Signals — Max 100 pts</div>
        <div style={{ fontSize:11, color:t.textMuted, marginBottom:12 }}>200 EMA is reference only — not scored.</div>
        {Object.entries(SIGNAL_DEF).map(([k,d]) => (
          <div key={k} style={{ display:"flex", justifyContent:"space-between", alignItems:"center",
            padding:"10px 12px", marginBottom:5, background:`${d.color}12`, border:`1px solid ${d.color}33`, borderRadius:7 }}>
            <div>
              <span style={{ fontSize:13, fontWeight:700, color:d.color }}>{d.label}</span>
              <div style={{ fontSize:11, color:t.textMuted, marginTop:2 }}>
                {k==="insideDay"  && "Yesterday's range fully inside prior candle — coiling signal"}
                {k==="insideVal"  && "Price compressed within Value Area — institutional squeeze"}
                {k==="confluence" && "Daily/Weekly/Monthly pivots converging — magnetic zone"}
                {k==="tightDCR"   && "Daily CR ≤ 1.5 — daily range tightening"}
                {k==="tightWCR"   && "Weekly CR ≤ 1.5 — weekly squeeze building"}
                {k==="tightMCR"   && "Monthly CR ≤ 1.5 — multi-week compression"}
              </div>
            </div>
            <span style={{ fontFamily:"monospace", fontWeight:900, fontSize:16, color:d.color, flexShrink:0 }}>+{d.pts}</span>
          </div>
        ))}
      </div>

      <div style={{ background:t.surface, border:`1px solid #fbbf2444`, borderRadius:12, padding:18 }}>
        <div style={{ fontWeight:800, fontSize:14, color:"#d97706", marginBottom:12 }}>🎁 Combo Bonuses</div>
        {COMBOS.map(c => (
          <div key={c.id} style={{ display:"flex", justifyContent:"space-between", alignItems:"center",
            padding:"10px 12px", marginBottom:5, background:`${c.color}12`, border:`1px solid ${c.color}33`, borderRadius:7 }}>
            <div>
              <span style={{ fontSize:13, fontWeight:700, color:c.color }}>{c.label}</span>
              <div style={{ fontSize:11, color:t.textMuted, marginTop:2 }}>
                Needs: {c.requires.map(r=>SIGNAL_DEF[r]?.label).join(" + ")}
              </div>
            </div>
            <span style={{ fontFamily:"monospace", fontWeight:900, fontSize:16, color:c.color, flexShrink:0 }}>+{c.bonus}</span>
          </div>
        ))}
      </div>

      <div style={{ background:t.surface, border:`1px solid ${t.border}`, borderRadius:12, padding:18 }}>
        <div style={{ fontWeight:800, fontSize:14, color:t.text, marginBottom:12 }}>🏆 Tier Reference</div>
        {[
          ["JACKPOT 🎯","≥ 115","#d97706","All signals firing. Rare. Highest priority."],
          ["A+ Setup",  "≥ 80", "#16a34a","Multiple signals + combo. High conviction."],
          ["A Setup",   "≥ 55", "#65a30d","2–3 signals with partial combo. Good candidate."],
          ["B Setup",   "≥ 30", "#d97706","1–2 signals. Watchlist — wait for confluence."],
          ["C Setup",   "< 30", "#64748b","Minimal signals. No edge — skip."],
        ].map(([tier,range,color,desc]) => (
          <div key={tier} style={{ display:"flex", gap:10, padding:"8px 12px", marginBottom:5,
            background:`${color}10`, border:`1px solid ${color}33`, borderRadius:7, alignItems:"center" }}>
            <span style={{ fontSize:12, fontWeight:800, color, minWidth:110, flexShrink:0 }}>{tier}</span>
            <span style={{ fontSize:12, fontFamily:"monospace", color, minWidth:40, flexShrink:0 }}>{range}</span>
            <span style={{ fontSize:11, color:t.textMuted }}>{desc}</span>
          </div>
        ))}
      </div>

      {/* ── 🧠 SMART MONEY & INSTITUTIONAL RADAR GUIDE ── */}
      <div style={{ background:t.surface, border:`1.5px solid ${t.border}`, borderRadius:12, padding:18 }}>
        <div style={{ display:"flex", alignItems:"center", gap:8, marginBottom:8 }}>
          <span style={{ fontWeight:900, fontSize:15, color:t.text }}>🧠 Smart Money &amp; Institutional Radar Guide</span>
          <span style={{ fontSize:10.5, fontWeight:800, padding:"2px 7px", borderRadius:4, background:t.accentBg, color:t.accentSub }}>
            OI Flow
          </span>
        </div>
        <div style={{ fontSize:11.5, color:t.textMuted, lineHeight:1.6, marginBottom:14 }}>
          How institutional positioning, conviction percentages, strike migrations, and trap divergences are derived in the Nifty Flow dashboard.
        </div>

        {/* 1. Institutional Corridor */}
        <div style={{ background:t.surface2, border:`1px solid ${t.border}`, borderRadius:8, padding:12, marginBottom:10 }}>
          <div style={{ fontSize:12.5, fontWeight:800, color:t.text, marginBottom:4 }}>
            🎯 1. The Institutional Corridor (ATM ± 200 pts)
          </div>
          <div style={{ fontSize:11, color:t.textSub, lineHeight:1.6 }}>
            Unlike retail traders who buy far Out-of-the-Money (OTM) options, smart money (Proprietary Desks &amp; FIIs) deploys over <strong>80% of their risk capital</strong> strictly within ATM ± 200 points. The radar isolates this near-the-money zone to eliminate retail noise and measure true institutional underwriting.
          </div>
        </div>

        {/* 2. Conviction Percentage */}
        <div style={{ background:t.surface2, border:`1px solid ${t.border}`, borderRadius:8, padding:12, marginBottom:10 }}>
          <div style={{ fontSize:12.5, fontWeight:800, color:t.text, marginBottom:4 }}>
            📊 2. Conviction % Derivation &amp; High-Conviction (80–90%)
          </div>
          <div style={{ fontSize:11, color:t.textSub, lineHeight:1.6, marginBottom:8 }}>
            Conviction is derived mathematically from the writing dominance ratio inside the Institutional Corridor:
          </div>
          <div style={{ display:"flex", flexDirection:"column", gap:6, fontSize:11 }}>
            <div style={{ padding:"6px 10px", background:isDark ? "#052e1622" : "#f0fdf4", border:"1px solid #16a34a33", borderRadius:6 }}>
              <strong style={{ color:"#16a34a" }}>🟢 Accumulation (Bullish):</strong> Put writing &gt; 1.35x Call writing. Conviction = Put Dominance % (e.g. 85% Put writing = <strong>85% Conviction</strong>).
            </div>
            <div style={{ padding:"6px 10px", background:isDark ? "#2d0a0a22" : "#fef2f2", border:"1px solid #ef444433", borderRadius:6 }}>
              <strong style={{ color:"#ef4444" }}>🔴 Capping / Distribution (Bearish):</strong> Call writing &gt; 1.35x Put writing. Conviction = Call Dominance % (e.g. 88% Call writing = <strong>88% Conviction</strong>).
            </div>
            <div style={{ padding:"6px 10px", background:isDark ? "#1e1b4b22" : "#eef2ff", border:"1px solid #6366f133", borderRadius:6 }}>
              <strong style={{ color:"#6366f1" }}>🚀 Short Covering Squeeze:</strong> Trapped Call writers closing &gt;25k lots under pressure. Conviction scales from <strong>75% to 95%</strong>.
            </div>
            <div style={{ padding:"6px 10px", background:isDark ? "#18181b22" : "#f4f4f5", border:`1px solid ${t.border}`, borderRadius:6 }}>
              <strong style={{ color:"#d97706" }}>⚪ Range-Bound (Delta Neutral):</strong> Writing is balanced on both wings. Conviction stays at <strong>60%–65%</strong> because institutions are writing straddles to harvest theta decay rather than taking a directional bet.
            </div>
          </div>
          <div style={{ fontSize:10.5, color:t.textMuted, marginTop:8, fontStyle:"italic" }}>
            💡 <strong>When will conviction reach 80%–90%?</strong> Typically between 10:15 AM and 1:30 PM once morning cross-currents settle and institutions establish a one-sided trend (e.g. a 4:1 writing ratio or active defense of a key Floor/Roof).
          </div>
        </div>

        {/* 3. 30-Min Macro Reversal Engine (2x 15m Candles) */}
        <div style={{ background:t.surface2, border:`1px solid ${t.border}`, borderRadius:8, padding:12, marginBottom:10 }}>
          <div style={{ fontSize:12.5, fontWeight:800, color:t.text, marginBottom:4 }}>
            🎯 3. 30-Minute Macro Reversal Engine (Capturing 50–100 Pt Turns)
          </div>
          <div style={{ fontSize:11, color:t.textSub, lineHeight:1.6, marginBottom:8 }}>
            To filter out 1-minute micro-noise and capture high-probability <strong>50–100 point index turns</strong>, the radar continuously audits two consecutive clock-aligned 15-minute candles (e.g. 13:00–13:15, 13:15–13:30) strictly matching NSE exchange candlestick intervals:
            <br />• <strong>Candle 1 (Buildup):</strong> Smart money initiates heavy contra-writing against retail momentum.
            <br />• <strong>Candle 2 (Confirmation):</strong> Price attempts another push, but writing delta fails completely and accelerates in opposite direction.
          </div>

          <div style={{ display:"flex", flexDirection:"column", gap:8, fontSize:11 }}>
            <div style={{ padding:"8px 10px", background:isDark ? "#2d0a0a33" : "#fee2e2", border:"1px solid #ef444444", borderRadius:6 }}>
              <div style={{ fontWeight:800, color:"#ef4444", marginBottom:3 }}>
                🚨 Macro Bull Trap Reversal (Spot +22+ pts over 30m &amp; Net Writing Delta Plunges &gt;26k lots)
              </div>
              <div style={{ color:t.textSub, lineHeight:1.5 }}>
                • <strong>What is happening:</strong> Nifty rallies for 30 minutes, but institutional Call writers dump massive supply into the rally. When Candle 2 fails to expand writing, a sharp distribution top is formed.<br />
                • <strong>Actionable Setup:</strong> Favorable for entering Nifty PEs / shorting Index Futures.<br />
                • <strong>Reversal Target:</strong> <strong>50–80+ pts drop</strong> toward Floor support or Max Pain.<br />
                • <strong>Invalidation:</strong> 15 points above the 30m high.
              </div>
            </div>

            <div style={{ padding:"8px 10px", background:isDark ? "#052e1633" : "#dcfce7", border:"1px solid #16a34a44", borderRadius:6 }}>
              <div style={{ fontWeight:800, color:"#16a34a", marginBottom:3 }}>
                🟢 Macro Bear Trap / Absorption (Spot Dips -22+ pts over 30m &amp; Net Put Writing Surges &gt;26k lots)
              </div>
              <div style={{ color:t.textSub, lineHeight:1.5 }}>
                • <strong>What is happening:</strong> Nifty dips for 30 minutes, but institutional Put writers aggressively absorb selling volume across both candles.<br />
                • <strong>Actionable Setup:</strong> Favorable for buying Nifty CEs on dips to support.<br />
                • <strong>Reversal Target:</strong> <strong>50–80+ pts bounce</strong> toward Roof resistance or Max Pain.<br />
                • <strong>Invalidation:</strong> 15 points below the 30m low.
              </div>
            </div>
          </div>

          <div style={{ fontSize:10.5, color:t.textMuted, marginTop:8 }}>
            ⏱️ <strong>High Concrete Accuracy:</strong> By requiring two full 15-minute candles of sustained divergence, premature 1-minute false alarms are eliminated, giving you the confidence to trade genuine 50–100 point swings.
          </div>
        </div>

        {/* 4. Strike Migration & Max Pain */}
        <div style={{ background:t.surface2, border:`1px solid ${t.border}`, borderRadius:8, padding:12 }}>
          <div style={{ fontSize:12.5, fontWeight:800, color:t.text, marginBottom:4 }}>
            📌 4. Strike Migration &amp; Max Pain Pinning
          </div>
          <div style={{ fontSize:11, color:t.textSub, lineHeight:1.6 }}>
            • <strong>Floor / Ceiling Migration:</strong> When heavy Put writing moves up (e.g. 22,500 → 22,600), big players are raising support (bullish). When Call writing steps down (e.g. 22,900 → 22,800), big players are actively compressing the ceiling (bearish).<br />
            • <strong>Max Pain:</strong> The mathematically calculated strike price where option buyers experience maximum cumulative financial loss (and option writers keep the maximum premium). It acts as a gravitational anchor near expiry.
          </div>
        </div>

        {/* 5. End-of-Day (EOD) Overnight Carry Framework */}
        <div style={{ background:t.surface2, border:`1px solid ${t.border}`, borderRadius:8, padding:12, marginTop:10 }}>
          <div style={{ fontSize:12.5, fontWeight:800, color:t.text, marginBottom:4 }}>
            🌙 5. End-of-Day (EOD) Overnight Carry Framework (BTST / STBT)
          </div>
          <div style={{ fontSize:11, color:t.textSub, lineHeight:1.6, marginBottom:8 }}>
            Whether you should hold a Nifty CE (BTST) or PE (STBT) overnight into the next morning open is decided by an institutional 4-pillar audit calculated directly from full-day OI accumulation and late-session closing flow:
          </div>

          <div style={{ display:"flex", flexDirection:"column", gap:6, fontSize:11 }}>
            <div style={{ padding:"6px 10px", background:isDark ? "#18181b22" : "#f4f4f5", border:`1px solid ${t.border}`, borderRadius:6 }}>
              <strong>1. Full-Day Writing Dominance (±2 pts):</strong> Put writing &gt; 1.35× Call writing (+2) signals institutional downside underwriting. Call writing &gt; 1.35× Put writing (-2) signals capping overhead supply.
            </div>
            <div style={{ padding:"6px 10px", background:isDark ? "#18181b22" : "#f4f4f5", border:`1px solid ${t.border}`, borderRadius:6 }}>
              <strong>2. Closing Hour Flow 14:15–15:25 IST (±3 pts + Veto Guardrail):</strong> Proprietary desks execute institutional overnight positioning after 14:15. Net Put writing delta surge &gt;+20k lots (+3 pts) indicates BTST accumulation; Call writing surge &gt;+20k lots (-3 pts) indicates STBT distribution. If smart money initiates a sudden late blitz of &gt;50k opposing lots into close, the model fires a strict directional VETO (e.g. Late Call Blitz blocks BTST unconditionally).
            </div>
            <div style={{ padding:"6px 10px", background:isDark ? "#18181b22" : "#f4f4f5", border:`1px solid ${t.border}`, borderRadius:6 }}>
              <strong>3. PCR &amp; ΔPCR Confluence (±1 pt) + 2-Tier 5-Year Historical Guardrails:</strong> Bullish expansion (+1 pt) triggers when intraday ΔPCR ≥ 1.25 with PCR ≥ 0.98. Bearish compression (-1 pt) triggers when ΔPCR ≤ 0.80 with PCR ≤ 1.02.
              <div style={{ marginTop:4, color:isDark ? "#fdba74" : "#c2410c", fontWeight:600 }}>
                ⚠️ <strong>Tier 1 Extension Warning (0 pts):</strong> PCR ≥ 1.40 (Overbought Extension) or PCR ≤ 0.65 (Oversold Extension). Bullish/bearish points frozen to 0 to prevent chasing extended moves.
              </div>
              <div style={{ marginTop:4, color:isDark ? "#ef4444" : "#b91c1c", fontWeight:700 }}>
                🚨 <strong>Tier 2 Historical Extremes (5-Year Calibrated):</strong> PCR ≥ 1.65 (98th percentile blow-off top — applies <strong>-1 pt contrarian penalty</strong> for imminent 24–48h mean-reversion). PCR ≤ 0.52 (&lt;2nd percentile panic capitulation floor — applies <strong>+1 pt contrarian bonus</strong> for violent short-covering squeeze).
              </div>
            </div>
            <div style={{ padding:"6px 10px", background:isDark ? "#18181b22" : "#f4f4f5", border:`1px solid ${t.border}`, borderRadius:6 }}>
              <strong>4. Spot Price vs Floor / Roof (±1 pt):</strong> Spot holding comfortably above the Floor (+1) protects longs. Spot pinned under Roof (-1) or testing breakdown (-1) penalizes longs.
            </div>
          </div>

          <div style={{ marginTop:8, padding:"8px 10px", background:isDark ? "#2a1e05" : "#fefce8", border:"1px solid #eab30855", borderRadius:6, fontSize:10.5, color:isDark ? "#fde047" : "#854d0e", lineHeight:1.5 }}>
            ⚠️ <strong>Strict Friday / Weekend Risk Rule:</strong> Friday overnight positions face 48 hours of theta decay and 2 days of weekend global event risk. Therefore, Friday requires a higher score threshold (≥ +4 or ≤ -4) and position sizing is capped at <strong>50% max</strong>. If flow is mixed, the model strictly advises <strong>EXIT TO CASH</strong>.
          </div>

          <div style={{ fontSize:10.5, color:t.textMuted, marginTop:8 }}>
            ⏱️ <strong>Execution Window:</strong> Check the EOD card between <strong>15:10 and 15:25 IST</strong> when closing auction flows solidify. If conditions are met, enter ATM/slight ITM option with overnight risk strictly defined by the institutional Floor/Roof stop.
          </div>
        </div>

        {/* 6. 5-Year Historical PCR Study & Exhaustion Reversals */}
        <div style={{ background:t.surface2, border:`1px solid ${t.border}`, borderRadius:8, padding:12, marginTop:10 }}>
          <div style={{ fontSize:12.5, fontWeight:800, color:t.text, marginBottom:4 }}>
            📊 6. 5-Year Historical PCR Study &amp; Exhaustion Reversals (2021–2026)
          </div>
          <div style={{ fontSize:11, color:t.textSub, lineHeight:1.6, marginBottom:10 }}>
            Analysis of 5 years of daily Nifty Cumulative Put-Call Ratio (PCR) data reveals where runaway rallies peak and panic sell-offs bottom out. Rallies can safely ride PCR 1.30–1.45 for multiple days, but <strong>PCR ≥ 1.65 has statistically failed to hold for more than 24 to 48 hours</strong> before triggering a violent mean-reversion drop:
          </div>

          {/* Statistical Distribution Table */}
          <div style={{ display:"flex", flexDirection:"column", gap:6, fontSize:11, marginBottom:10 }}>
            <div style={{ padding:"8px 10px", background:isDark ? "#2d0a0a33" : "#fef2f2", border:"1px solid #ef444444", borderRadius:6 }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", flexWrap:"wrap", gap:4 }}>
                <strong style={{ color:"#ef4444" }}>🚨 Tier 2: 5-Year Peak Overbought (PCR ≥ 1.65 — 98th Percentile)</strong>
                <span style={{ fontSize:9.5, fontWeight:700, padding:"1px 6px", borderRadius:4, background:"#ef444422", color:"#ef4444" }}>Contrarian Penalty (-1 pt)</span>
              </div>
              <div style={{ color:t.textSub, marginTop:4, lineHeight:1.5 }}>
                • <strong>Crowding:</strong> More than 165 Puts written for every 100 Calls. Extreme gamma saturation where put underwriters have zero safety cushion left.<br />
                • <strong>Statistical Precedent:</strong> Oct 2021 ATH (18,604, PCR 1.68 → -1,700 pt correction), Dec 2022 Peak (18,887, PCR 1.64 → -1,000 pt drop), July 2024 (~25,000, PCR 1.71 → -300 pt air-pocket drop in 36h).<br />
                • <strong>Scanner Rule:</strong> BTST strictly penalized. Chasing longs here has a 90%+ probability of walking into a gap-down trap.
              </div>
            </div>

            <div style={{ padding:"8px 10px", background:isDark ? "#2a150822" : "#fff7ed", border:"1px solid #f9731633", borderRadius:6 }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", flexWrap:"wrap", gap:4 }}>
                <strong style={{ color:"#f97316" }}>⚠️ Tier 1: Overbought Extension (PCR ≥ 1.40 — 85th Percentile)</strong>
                <span style={{ fontSize:9.5, fontWeight:700, padding:"1px 6px", borderRadius:4, background:"#f9731622", color:"#f97316" }}>Warning (0 pts)</span>
              </div>
              <div style={{ color:t.textSub, marginTop:4, lineHeight:1.5 }}>
                • <strong>Crowding:</strong> Heavy put writing dominance. Strong momentum can grind higher for 2–4 sessions, but risk-reward for fresh longs deteriorates.<br />
                • <strong>Scanner Rule:</strong> Freezes bullish PCR points to 0 to prevent adding leverage near swing tops.
              </div>
            </div>

            <div style={{ padding:"8px 10px", background:isDark ? "#18181b22" : "#f4f4f5", border:`1px solid ${t.border}`, borderRadius:6 }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", flexWrap:"wrap", gap:4 }}>
                <strong style={{ color:t.text }}>⚪ Normal Trading Band (PCR 0.90 — 1.30 — Median ~1.10)</strong>
                <span style={{ fontSize:9.5, fontWeight:700, padding:"1px 6px", borderRadius:4, background:isDark ? "#3f3f46" : "#e4e4e7", color:t.text }}>Standard Trend (+1 / -1 pt)</span>
              </div>
              <div style={{ color:t.textSub, marginTop:4, lineHeight:1.5 }}>
                • Balanced options writing without crowding. Healthy expansion (ΔPCR ≥ 1.25) awards +1 pt; compression (ΔPCR ≤ 0.80) awards -1 pt.
              </div>
            </div>

            <div style={{ padding:"8px 10px", background:isDark ? "#1e1b4b22" : "#eff6ff", border:"1px solid #3b82f633", borderRadius:6 }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", flexWrap:"wrap", gap:4 }}>
                <strong style={{ color:"#3b82f6" }}>⚠️ Tier 1: Oversold Extension (PCR ≤ 0.65 — 15th Percentile)</strong>
                <span style={{ fontSize:9.5, fontWeight:700, padding:"1px 6px", borderRadius:4, background:"#3b82f622", color:"#3b82f6" }}>Warning (0 pts)</span>
              </div>
              <div style={{ color:t.textSub, marginTop:4, lineHeight:1.5 }}>
                • Call writers heavily dominant. Downside momentum is extended. Freezes bearish points (0 pts) to prevent shorting into support.
              </div>
            </div>

            <div style={{ padding:"8px 10px", background:isDark ? "#052e1633" : "#f0fdf4", border:"1px solid #16a34a44", borderRadius:6 }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", flexWrap:"wrap", gap:4 }}>
                <strong style={{ color:"#16a34a" }}>🚀 Tier 2: 5-Year Capitulation Floor (PCR ≤ 0.52 — &lt;2nd Percentile)</strong>
                <span style={{ fontSize:9.5, fontWeight:700, padding:"1px 6px", borderRadius:4, background:"#16a34a22", color:"#16a34a" }}>Contrarian Bonus (+1 pt)</span>
              </div>
              <div style={{ color:t.textSub, marginTop:4, lineHeight:1.5 }}>
                • <strong>Crowding:</strong> More than 190 Calls written for every 100 Puts. Panic hedging reaches saturation.<br />
                • <strong>Statistical Precedent:</strong> March 2023 panic bottom (16,850, PCR 0.52 → +1,500 pt rally), June 4, 2024 election crash (PCR 0.48–0.52 → +1,200 pt squeeze over 48 hours).<br />
                • <strong>Scanner Rule:</strong> STBT forbidden; awards +1 pt contrarian bonus for aggressive short-covering squeeze potential.
              </div>
            </div>
          </div>

          <div style={{ padding:"8px 10px", background:isDark ? "#18181b44" : "#f8fafc", border:`1px solid ${t.border}`, borderRadius:6, fontSize:10.5, color:t.textMuted, lineHeight:1.6 }}>
            ⏱️ <strong>The 24–48 Hour Mean-Reversion Rule:</strong> In strong bull markets, Nifty can comfortably stay at PCR 1.30–1.45 for weeks. But when PCR spikes into the <strong>≥ 1.65 extreme zone</strong>, call buying dries up completely while put writers are leveraged to the hilt. Over the last 5 years, every single instance of PCR ≥ 1.65 was followed by a <strong>sharp 150 to 350 point mean-reversion drop within 1 to 2 sessions</strong>.
          </div>
        </div>
      </div>

      <div style={{ background:t.surface2, border:`1px solid ${t.border}`, borderRadius:10,
        padding:14, fontSize:11, color:t.textMuted, lineHeight:1.8 }}>
        ⚠️ <strong style={{ color:t.textSub }}>Disclaimer:</strong> Decision-support tool only.
        Not buy/sell advice. Options trading carries substantial risk.
        Always validate with your own analysis before entry.
      </div>
    </div>
  );
}

// ─── MAIN APP ─────────────────────────────────────────────────────────────────
export default function App() {
  const mobile       = useIsMobile();
  const [isDark,     setIsDark]     = useState(false); // light by default (owner, 28-Dec-2026)
  const [stocks,     setStocks]     = useState(null);
  const [sourceErrors,setSourceErrors]= useState(0);
  const [lastUpdated,setLastUpdated]= useState(null);
  const [error,      setError]      = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [activeTab,  setActiveTab]  = useState("setups");

  const t = THEMES[isDark ? "dark" : "light"];

  // What shows behind the app (overscroll, the phone's browser bar) follows the theme; index.html starts light.
  useEffect(() => {
    document.body.style.background = t.bg;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t.bg);
  }, [t.bg]);

  const fetchLive = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      const res = await fetch(`${CSV_URL}&t=${Date.now()}`);
      if (!res.ok) throw new Error(`Network error ${res.status}`);
      const text = await res.text();
      Papa.parse(text, {
        header: true, dynamicTyping: true, skipEmptyLines: true,
        complete: results => {
          try {
            const parsed = parseData(results.data);
            setStocks(parsed.stocks);
            setSourceErrors(parsed.sourceErrors);
            setLastUpdated(Date.now());
          }
          catch(e) { setError(e.message); }
          setRefreshing(false);
        },
        error: e => { setError(`Parse error: ${e.message}`); setRefreshing(false); }
      });
    } catch(e) {
      setError(e.message);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchLive();
    const id = setInterval(() => {
      const nowIst = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
      const day = nowIst.getDay();
      const mins = nowIst.getHours() * 60 + nowIst.getMinutes();
      // Auto-refresh only during trading days between 09:00 AM and 04:00 PM IST
      if (day !== 0 && day !== 6 && mins >= 540 && mins < 960) {
        fetchLive();
      }
    }, REFRESH_MS);
    return () => clearInterval(id);
  }, [fetchLive]);

  // Brent + USDINR for the header row. A failed or empty read keeps the last good values.
  const [macroView, setMacroView] = useState(null);
  const [macroNow, setMacroNow] = useState(() => Date.now());
  useEffect(() => {
    let alive = true;
    const load = async () => {
      if (alive) setMacroNow(Date.now()); // re-rate how current the shown values are, even if the read fails
      try {
        const res = await fetch("/api/nifty-oi?macro=1");
        if (!res.ok) return;
        const j = await res.json();
        if (alive && j?.success && (j.macro || j.brent)) setMacroView(j);
      } catch (e) { /* header extra only */ }
    };
    load();
    const id = setInterval(() => { if (document.visibilityState !== "hidden") load(); }, 60000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  // ── Conditional renders AFTER all hooks ──────────────────────────────────
  if (error) {
    return (
      <div style={{ minHeight:"100vh", display:"flex", flexDirection:"column", alignItems:"center",
        justifyContent:"center", background:t.bg, padding:24, textAlign:"center", gap:16 }}>
        <div style={{ fontSize:40 }}>⚠️</div>
        <div style={{ fontWeight:800, fontSize:16, color:t.text }}>Failed to load live data</div>
        <div style={{ fontSize:12, color:"#ef4444", maxWidth:340, lineHeight:1.7 }}>{error}</div>
        <button onClick={fetchLive}
          style={{ marginTop:8, padding:"12px 28px", background:t.accent, color:"#fff",
            border:"none", borderRadius:8, cursor:"pointer", fontSize:14, fontWeight:800, fontFamily:"inherit" }}>
          ↻ Try Again
        </button>
      </div>
    );
  }

  if (stocks === null) {
    return (
      <div style={{ minHeight:"100vh", display:"flex", flexDirection:"column", alignItems:"center",
        justifyContent:"center", background:t.bg, gap:16 }}>
        <div style={{ width:40, height:40, border:`3px solid ${t.border}`, borderTopColor:t.accent,
          borderRadius:"50%", animation:"spin .8s linear infinite" }} />
        <div style={{ fontSize:13, color:t.textMuted }}>Fetching live data from Google Sheets…</div>
        <style>{`@keyframes spin { to { transform:rotate(360deg); } }`}</style>
      </div>
    );
  }

  const jackpots  = stocks.filter(s => s.score >= 115).length;
  const aPlus     = stocks.filter(s => s.score >= 80 && s.score < 115).length;
  const aSetups   = stocks.filter(s => s.score >= 55 && s.score < 80).length;
  const idCount   = stocks.filter(s => s.signals?.insideDay).length;
  const confCount = stocks.filter(s => s.signals?.confluence).length;
  const topPicks  = stocks.filter(s => s.score >= 80);

  const TABS = [
    { id:"setups", label:`🎯 All (${stocks.length})` },
    { id:"top",    label:`⭐ Top (${topPicks.length})` },
    { id:"nifty",  label:"📊 Nifty Flow Data" },
    { id:"scorecard", label:"🧮 Scorecard" },
    { id:"guide",  label:"📐 Scoring" },
  ];

  return (
    <div style={{ minHeight:"100vh", background:t.bg, color:t.text,
      fontFamily:"system-ui,sans-serif", fontSize:13,
      paddingBottom: mobile ? "84px" : "16px",
      transition:"background .25s, color .25s" }}>
      {!isDark && <style>{LIGHT_INKS_CSS}</style>}

      {/* Background fetch warning banner if previous data is retained */}
      {error && (
        <div style={{ background:"#ef444415", borderBottom:"1px solid #ef444440", padding:"8px 14px",
          display:"flex", alignItems:"center", justifyContent:"space-between", fontSize:11, color:"#ef4444" }}>
          <span>⚠️ Live update failed: {error}. Serving cached snapshot.</span>
          <button onClick={fetchLive} style={{ background:"transparent", border:"1px solid #ef444460",
            color:"#ef4444", borderRadius:4, padding:"2px 8px", cursor:"pointer", fontSize:10, fontWeight:700 }}>
            Retry
          </button>
        </div>
      )}

      {/* HEADER */}
      <div style={{ background:t.surface, borderBottom:`1px solid ${t.border}`, padding:"12px 14px" }}>
        <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:10 }}>
          <div>
            <div style={{ fontSize:mobile?18:22, fontWeight:900, color:t.text }}>
              ⚡ <span style={{ color:t.accent }}>OPTIONS</span>SCANNER
            </div>
            <div style={{ fontSize:10, color:t.textMuted, marginTop:3, display:"flex", gap:6, alignItems:"center", flexWrap:"wrap" }}>
              <span style={{ color:t.liveColor }}>● LIVE</span>
              <span>· {stocks.length} stocks</span>
              {sourceErrors > 0 && <span style={{ color:"#d97706" }}>· {sourceErrors} data issues hidden</span>}
              {lastUpdated && <span>· {timeAgo(lastUpdated)}</span>}
              {refreshing  && <span style={{ color:t.accentSub }}>· Refreshing…</span>}
            </div>
          </div>
          {/* Action buttons */}
          <div style={{ display:"flex", gap:8, alignItems:"center" }}>
            <ThemeToggle isDark={isDark} onToggle={()=>setIsDark(d=>!d)} t={t} />
            <button onClick={fetchLive} disabled={refreshing}
              style={{ background:t.accentBg, border:`1px solid ${t.accent}`, color:refreshing?t.textFaint:t.accentSub,
                borderRadius:8, padding:"9px 14px", cursor:refreshing?"default":"pointer",
                fontFamily:"inherit", fontSize:13, fontWeight:800,
                WebkitTapHighlightColor:"transparent" }}>
              {refreshing ? "⏳" : "🔄"}
            </button>
          </div>
        </div>

        <div style={{ display:"flex", gap:6, overflowX:"auto", WebkitOverflowScrolling:"touch", paddingBottom:2 }}>
          <StatBox label="Jackpot"    val={jackpots}  color="#d97706" t={t} />
          <StatBox label="A+ Setup"   val={aPlus}     color="#16a34a" t={t} />
          <StatBox label="A Setup"    val={aSetups}   color="#65a30d" t={t} />
          <StatBox label="Inside Day" val={idCount}   color="#f97316" t={t} />
          <StatBox label="Confluence" val={confCount} color="#0891b2" t={t} />
          {macroView && (() => {
            const fresh = macroFreshness(macroView.asOf, macroNow);
            const old = fresh.state === "OLD";
            return (
              <>
                <BrentBox q={macroView.brent} t={t} />
                <MacroBox label="USD/INR" q={macroView.macro?.usdinr} digits={2} t={t} old={old}
                  note={{ DOWN:"₹ firmer", UP:"₹ weaker" }[macroView.read?.usdinrDir]}
                  series={macroView.series?.usdinr} sessionPct={macroView.sessionPct?.usdinr} sinceMin={macroView.since?.usdinr} />
                <MacroRead view={macroView} fresh={fresh} t={t} />
              </>
            );
          })()}
        </div>
      </div>

      {/* TOP TABS (Desktop / Tablet view) */}
      <div style={{ background:t.surface, borderBottom:`1px solid ${t.border}`, display:"flex",
        overflowX:"auto", WebkitOverflowScrolling:"touch", paddingLeft:8 }}>
        {TABS.map(tab => (
          <button key={tab.id} onClick={()=>setActiveTab(tab.id)}
            style={{ background:"none", border:"none", cursor:"pointer", padding:"13px 16px",
              fontFamily:"inherit", fontSize:13, fontWeight:700,
              color:     activeTab===tab.id ? t.text    : t.textMuted,
              borderBottom: activeTab===tab.id ? `2px solid ${t.accent}` : "2px solid transparent",
              whiteSpace:"nowrap", flexShrink:0, WebkitTapHighlightColor:"transparent" }}>
            {tab.label}
          </button>
        ))}
      </div>

      {/* CONTENT: Keep views alive in DOM with display toggle so tab switching is 0ms without freezing or remounting */}
      <div style={{ display: activeTab==="setups" ? "block" : "none" }}>
        <StockListView stocks={stocks} t={t} isDark={isDark} />
      </div>
      <div style={{ display: activeTab==="top" ? "block" : "none" }}>
        <StockPicksCard active={activeTab==="top"} t={t} />
        <StockListView stocks={topPicks} t={t} isDark={isDark} />
      </div>
      <div style={{ display: activeTab==="nifty" ? "block" : "none" }}>
        <NiftyFlowView t={t} isDark={isDark} />
      </div>
      <div style={{ display: activeTab==="scorecard" ? "block" : "none" }}>
        {activeTab==="scorecard" && <ScorecardView t={t} isDark={isDark} />}
      </div>
      <div style={{ display: activeTab==="guide" ? "block" : "none" }}>
        <ScoringGuide t={t} isDark={isDark} />
      </div>

      {/* MOBILE BOTTOM NAVIGATION BAR (Thumb-friendly native app navigation) */}
      {mobile && (
        <div style={{
          position: "fixed",
          bottom: 0,
          left: 0,
          right: 0,
          height: 60,
          background: isDark ? "rgba(10, 22, 40, 0.96)" : "rgba(255, 255, 255, 0.96)",
          backdropFilter: "blur(12px)",
          WebkitBackdropFilter: "blur(12px)",
          borderTop: `1.5px solid ${t.border}`,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-around",
          zIndex: 9999,
          paddingBottom: "max(env(safe-area-inset-bottom), 6px)",
          boxShadow: isDark ? "0 -4px 20px rgba(0,0,0,0.5)" : "0 -4px 16px rgba(0,0,0,0.08)",
        }}>
          {TABS.map(tab => {
            const isActive = activeTab === tab.id;
            const icon = tab.id === "setups" ? "🎯" : tab.id === "top" ? "⭐" : tab.id === "nifty" ? "📊" : tab.id === "scorecard" ? "🧮" : "📐";
            const shortLabel = tab.id === "setups" ? `All (${stocks.length})` : tab.id === "top" ? `Top (${topPicks.length})` : tab.id === "nifty" ? "Nifty Flow Data" : tab.id === "scorecard" ? "Scorecard" : "Scoring";
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                style={{
                  flex: 1,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  background: isActive ? (isDark ? "rgba(59, 130, 246, 0.16)" : "rgba(37, 99, 235, 0.1)") : "transparent",
                  border: "none",
                  borderRadius: 10,
                  margin: "2px 4px",
                  cursor: "pointer",
                  padding: "6px 2px",
                  color: isActive ? t.accent : t.textMuted,
                  fontWeight: isActive ? 850 : 600,
                  fontSize: 10,
                  gap: 3,
                  WebkitTapHighlightColor: "transparent"
                }}
              >
                <span style={{ fontSize: 18, transform: isActive ? "scale(1.15)" : "scale(1)", transition: "transform .15s" }}>{icon}</span>
                <span style={{ whiteSpace: "nowrap" }}>{shortLabel}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
