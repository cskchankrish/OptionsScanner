/**
 * PCR vs Nifty: intraday (per minute) and daily (positional), as two stacked panels on one time axis
 * (never a dual axis). Data and rules: src/pcrChart.js. Display only: no signal, no order.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { dayPoints, dailyRows, hhmmOf, niceRange, timelineSpots, SESSION_OPEN, SESSION_CLOSE } from "./pcrChart.js";
import { isoOfStamp } from "./SwingLevelsCard.jsx";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (iso) => (iso ? `${Number(iso.slice(8))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}` : "");
const n0 = (v) => (v === null || v === undefined ? "—" : Math.round(v).toLocaleString("en-IN"));
const p2 = (v) => (v === null || v === undefined ? "—" : Number(v).toFixed(2));
// Validated categorical slots 1 and 2 (dataviz default palette), light / dark.
const COLORS = { nifty: ["#257de0", "#338ced"], pcr: ["#f47230", "#e76624"] };
// PCR reference lines: 1.0, and the Synergy veto levels (owner rule 8-Dec / 17-Dec-2026).
const PCR_REFS = [{ v: 1, label: "1.00" }, { v: 0.65, label: "0.65 veto" }, { v: 1.63, label: "1.63 veto" }];

let cache = null; // { at, body }

const W = 720, PAD_L = 8, PAD_R = 62, GAP = 14;

/** A path through the points, broken where a value is missing or the x gap is wider than maxGap. */
function pathOf(pts, key, xOf, yOf, maxGap) {
  let d = "", prev = null;
  for (const p of pts) {
    if (p[key] === null || p[key] === undefined) { prev = null; continue; }
    const cmd = prev && p.x - prev.x <= maxGap ? "L" : "M";
    d += `${cmd}${xOf(p.x).toFixed(1)},${yOf(p[key]).toFixed(1)}`;
    prev = p;
  }
  return d;
}

function Stacked({ pts, xDomain, xTicks, markers = [], maxGap, dots, t, isDark, isMobile, tip }) {
  const ref = useRef(null);
  const [hover, setHover] = useState(null);
  const H1 = isMobile ? 150 : 180, H2 = isMobile ? 110 : 130, AX = 18, LB = 20; // LB: panel-name strip above each plot
  const H = H1 + GAP + H2 + AX;
  const sR = niceRange(pts.map((p) => p.s), 40);
  const rR = niceRange(pts.map((p) => p.r), 0.1);
  const [x0, x1] = xDomain;
  const xOf = (x) => PAD_L + ((x - x0) / Math.max(1e-9, x1 - x0)) * (W - PAD_L - PAD_R);
  const ySOf = (v) => (sR ? LB + 4 + (1 - (v - sR[0]) / (sR[1] - sR[0])) * (H1 - LB - 8) : H1 / 2);
  const yROf = (v) => (rR ? H1 + GAP + LB + 4 + (1 - (v - rR[0]) / (rR[1] - rR[0])) * (H2 - LB - 8) : H1 + GAP + H2 / 2);
  const cN = COLORS.nifty[isDark ? 1 : 0], cP = COLORS.pcr[isDark ? 1 : 0];
  const grid = t.border, muted = t.textMuted || t.textSub;
  // Round tick values (steps of 1, 2, 2.5 or 5 × 10^k) inside the range, about three per panel.
  const ticksOf = (r) => {
    if (!r) return [];
    const raw = (r[1] - r[0]) / 4, k = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((x) => x * k).find((x) => x >= raw) || raw;
    const out = [];
    for (let v = Math.ceil(r[0] / step) * step; v < r[1]; v += step) out.push(Number(v.toFixed(6)));
    return out;
  };

  const onMove = (e) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box || !pts.length) return;
    const x = ((e.clientX - box.left) / box.width) * W;
    let best = null, bd = Infinity;
    for (const p of pts) { const d = Math.abs(xOf(p.x) - x); if (d < bd) { bd = d; best = p; } }
    setHover(best);
  };

  const fs = isMobile ? 10 : 11;
  return (
    <div style={{ position: "relative" }}>
      <svg ref={ref} viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="Nifty and PCR over time, two panels"
        onMouseMove={onMove} onMouseLeave={() => setHover(null)} onTouchStart={(e) => onMove(e.touches[0])} onTouchMove={(e) => onMove(e.touches[0])}
        style={{ display: "block", touchAction: "pan-y" }}>
        {/* panel frames and value ticks (recessive) */}
        {[[0, H1, sR, ySOf, (v) => n0(v)], [H1 + GAP, H2, rR, yROf, (v) => p2(v)]].map(([top, h, r, yOf, fmt], k) => (
          <g key={k}>
            <line x1={PAD_L} x2={W - PAD_R} y1={top + h} y2={top + h} stroke={grid} strokeWidth="1" />
            {ticksOf(r).map((v) => (
              <g key={v}>
                <line x1={PAD_L} x2={W - PAD_R} y1={yOf(v)} y2={yOf(v)} stroke={grid} strokeWidth="1" strokeOpacity="0.5" />
                <text x={W - PAD_R + 6} y={yOf(v) + 4} fontSize={fs} fill={muted}>{fmt(v)}</text>
              </g>
            ))}
          </g>
        ))}
        {/* PCR reference lines inside the PCR range */}
        {rR ? PCR_REFS.filter((x) => x.v > rR[0] && x.v < rR[1]).map((x) => (
          <g key={x.v}>
            <line x1={PAD_L} x2={W - PAD_R} y1={yROf(x.v)} y2={yROf(x.v)} stroke={muted} strokeWidth="1" strokeDasharray="2 3" />
            <text x={PAD_L + 2} y={yROf(x.v) - 3} fontSize={fs - 1} fill={muted}>{x.label}</text>
          </g>
        )) : null}
        {/* expiry markers */}
        {markers.map((m) => (
          <g key={m.x}>
            <line x1={xOf(m.x)} x2={xOf(m.x)} y1={0} y2={H1 + GAP + H2} stroke={muted} strokeWidth="1" strokeDasharray="3 3" strokeOpacity="0.7" />
            <text x={xOf(m.x) + 3} y={H1 + GAP + H2 - 4} fontSize={fs - 1} fill={muted}>{m.label}</text>
          </g>
        ))}
        {/* series */}
        <path d={pathOf(pts, "s", xOf, ySOf, maxGap)} fill="none" stroke={cN} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        <path d={pathOf(pts, "r", xOf, yROf, maxGap)} fill="none" stroke={cP} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        {dots ? pts.map((p) => (
          <g key={p.x}>
            {p.s !== null ? <circle cx={xOf(p.x)} cy={ySOf(p.s)} r="4" fill={p.live ? t.surface : cN} stroke={p.live ? cN : t.surface} strokeWidth="2" /> : null}
            {p.r !== null ? <circle cx={xOf(p.x)} cy={yROf(p.r)} r="4" fill={p.live ? t.surface : cP} stroke={p.live ? cP : t.surface} strokeWidth="2" /> : null}
          </g>
        )) : null}
        {/* panel names (text ink; the line beside carries the colour) */}
        <g fontSize={fs + 1} fontWeight="700" fill={t.text}>
          <line x1={PAD_L + 2} x2={PAD_L + 16} y1={9} y2={9} stroke={cN} strokeWidth="3" />
          <text x={PAD_L + 20} y={13}>Nifty spot</text>
          <line x1={PAD_L + 2} x2={PAD_L + 16} y1={H1 + GAP + 9} y2={H1 + GAP + 9} stroke={cP} strokeWidth="3" />
          <text x={PAD_L + 20} y={H1 + GAP + 13}>PCR</text>
        </g>
        {/* time axis */}
        {xTicks.map((k) => {
          const x = xOf(k.x);
          const anchor = x < PAD_L + 24 ? "start" : x > W - PAD_R - 24 ? "end" : "middle";
          return <text key={k.x} x={anchor === "start" ? Math.max(PAD_L, x - 4) : x} y={H - 4} fontSize={fs} fill={muted} textAnchor={anchor}>{k.label}</text>;
        })}
        {/* crosshair */}
        {hover ? (
          <g pointerEvents="none">
            <line x1={xOf(hover.x)} x2={xOf(hover.x)} y1={0} y2={H1 + GAP + H2} stroke={t.text} strokeWidth="1" strokeOpacity="0.5" />
            {hover.s !== null ? <circle cx={xOf(hover.x)} cy={ySOf(hover.s)} r="4.5" fill={cN} stroke={t.surface} strokeWidth="2" /> : null}
            {hover.r !== null ? <circle cx={xOf(hover.x)} cy={yROf(hover.r)} r="4.5" fill={cP} stroke={t.surface} strokeWidth="2" /> : null}
          </g>
        ) : null}
      </svg>
      {hover ? (
        <div style={{
          position: "absolute", top: 4, pointerEvents: "none",
          ...(xOf(hover.x) > W / 2 ? { right: `${(1 - xOf(hover.x) / W) * 100 + 2}%` } : { left: `${(xOf(hover.x) / W) * 100 + 2}%` }),
          background: t.surface, border: `1px solid ${t.border}`, borderRadius: 6, padding: "5px 8px",
          fontSize: 11.5, color: t.text, boxShadow: "0 2px 8px rgba(0,0,0,0.15)", whiteSpace: "nowrap",
        }}>
          <div style={{ fontWeight: 700 }}>{tip(hover)}</div>
          <div>Nifty {n0(hover.s)}</div>
          <div>PCR {p2(hover.r)}</div>
        </div>
      ) : null}
    </div>
  );
}

export function PcrChartCard({ oiData, t, isDark, isMobile }) {
  const [mode, setMode] = useState("intraday");
  const [body, setBody] = useState(cache?.body || null);
  const [failed, setFailed] = useState(false);
  const [pick, setPick] = useState(null);
  const today = isoOfStamp(oiData?.timestamp);

  useEffect(() => {
    let on = true;
    const load = async () => {
      if (cache && Date.now() - cache.at < 90000) { if (on) setBody(cache.body); return; }
      try {
        const r = await fetch("/api/swing?pcr=1");
        const j = await r.json();
        if (!j?.ok || !j.days) throw new Error("no data");
        cache = { at: Date.now(), body: j };
        if (on) { setBody(j); setFailed(false); }
      } catch (e) { if (on) setFailed(true); }
    };
    load();
    const id = setInterval(load, 2 * 60000);
    return () => { on = false; clearInterval(id); };
  }, []);

  const intraday = useMemo(() => {
    const out = {};
    for (const [d, v] of Object.entries(body?.days || {})) {
      const flow = { m: v.m, r: v.r };
      const spots = Array.isArray(v.s) ? v.m.map((m, i) => ({ m, s: v.s[i] })) : [];
      out[d] = dayPoints(flow, d === today && !spots.length ? timelineSpots(oiData?.intradayTimeline) : spots);
    }
    if (today && !out[today]) {
      const pts = dayPoints(null, timelineSpots(oiData?.intradayTimeline));
      if (pts.length) out[today] = pts;
    }
    return out;
  }, [body, today, oiData?.timestamp]);

  const dates = Object.keys(intraday).sort().reverse();
  const sel = pick && intraday[pick] ? pick : dates[0];
  const daily = useMemo(() => dailyRows(oiData?.eodHistory), [oiData?.eodHistory]);

  const small = { fontSize: isMobile ? 11.5 : 12, color: t.textSub, lineHeight: 1.5 };
  const btn = (on) => ({
    fontSize: 12, fontWeight: 700, padding: "3px 10px", borderRadius: 6, cursor: "pointer",
    border: `1px solid ${on ? t.text : t.border}`, background: on ? t.text : "transparent", color: on ? t.surface : t.textSub,
  });

  let chart = null, note = null;
  if (mode === "intraday") {
    const pts = (intraday[sel] || []).map((p) => ({ x: p.m, s: p.s, r: p.r }));
    const ticks = [555, 600, 660, 720, 780, 840, 900, 930].filter((m) => !isMobile || m % 120 === 0 || m === 555 || m === 930).map((m) => ({ x: m, label: hhmmOf(m) }));
    const hasPcr = pts.some((p) => p.r !== null);
    chart = pts.length ? (
      <Stacked pts={pts} xDomain={[SESSION_OPEN, SESSION_CLOSE]} xTicks={ticks} maxGap={10} t={t} isDark={isDark} isMobile={isMobile}
        tip={(p) => `${day(sel)} ${hhmmOf(p.x)}`} />
    ) : <div style={small}>{failed ? "Could not load the PCR history. It tries again in two minutes." : "Loading…"}</div>;
    note = (
      <>
        {pts.length && !hasPcr ? <div style={small}>No PCR recorded for this day yet.</div> : null}
        <div style={small}>PCR is the near expiry's whole-chain put OI ÷ call OI, recorded each minute since 17 Dec. On expiry day it swings as the expiring chain settles.</div>
      </>
    );
  } else {
    const pts = daily.map((r, i) => ({ x: i, s: r.close, r: r.pcr, live: r.live, date: r.date }));
    const step = Math.max(1, Math.ceil(pts.length / (isMobile ? 5 : 8)));
    const ticks = pts.filter((_, i) => i % step === 0 || i === pts.length - 1).map((p) => ({ x: p.x, label: day(p.date) }));
    const markers = daily.map((r, i) => (r.expiry ? { x: i, label: "exp" } : null)).filter(Boolean);
    chart = pts.length >= 2 ? (
      <Stacked pts={pts} xDomain={[-0.5, pts.length - 0.5]} xTicks={ticks} markers={markers} maxGap={1} dots t={t} isDark={isDark} isMobile={isMobile}
        tip={(p) => `${day(p.date)}${p.live ? " (live, not final)" : ""}`} />
    ) : <div style={small}>Not enough end-of-day rows yet.</div>;
    note = (
      <>
        <div style={small}>One point per session: the closing PCR and the Nifty close. A hollow point is today, still live. PCR is per expiry, so it jumps when the near expiry rolls over after each weekly expiry (dashed lines); compare points within a week, not across the lines.</div>
        {daily.length ? (
          <details style={{ marginTop: 4 }}>
            <summary style={{ ...small, cursor: "pointer" }}>Table</summary>
            <div style={{ overflowX: "auto" }}>
              <table style={{ borderCollapse: "collapse", fontSize: 12, color: t.text, marginTop: 4 }}>
                <thead><tr>{["Date", "Nifty close", "PCR", ""].map((h) => <th key={h} style={{ textAlign: "left", padding: "3px 12px 3px 0", color: t.textMuted, fontSize: 11 }}>{h}</th>)}</tr></thead>
                <tbody>{daily.slice().reverse().map((r) => (
                  <tr key={r.date}>
                    <td style={{ padding: "2px 12px 2px 0" }}>{day(r.date)}</td>
                    <td style={{ padding: "2px 12px 2px 0" }}>{n0(r.close)}</td>
                    <td style={{ padding: "2px 12px 2px 0" }}>{p2(r.pcr)}</td>
                    <td style={{ padding: "2px 0", color: t.textMuted }}>{[r.expiry ? "expiry" : "", r.live ? "live" : ""].filter(Boolean).join(", ")}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          </details>
        ) : null}
      </>
    );
  }

  return (
    <div data-testid="pcr-chart" style={{ background: t.surface, border: `1px solid ${t.border}`, borderRadius: 10, padding: isMobile ? 12 : 14, marginBottom: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
        <span style={{ fontSize: isMobile ? 13 : 14, fontWeight: 800, color: t.text }}>PCR and Nifty</span>
        <span style={{ display: "flex", gap: 6 }}>
          <button type="button" style={btn(mode === "intraday")} onClick={() => setMode("intraday")}>Intraday</button>
          <button type="button" style={btn(mode === "daily")} onClick={() => setMode("daily")}>Daily</button>
        </span>
      </div>
      {mode === "intraday" && dates.length > 1 ? (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
          {dates.map((d) => <button key={d} type="button" style={btn(d === sel)} onClick={() => setPick(d)}>{d === today ? "Today" : day(d)}</button>)}
        </div>
      ) : null}
      {chart}
      <div style={{ marginTop: 6 }}>{note}</div>
      <div style={{ ...small, marginTop: 4 }}>For viewing only, not a signal. Earlier tests found PCR adds little beyond price for calling moves in either direction.</div>
    </div>
  );
}
