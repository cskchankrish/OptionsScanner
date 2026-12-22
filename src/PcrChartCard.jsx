/**
 * PCR vs Nifty: intraday (per minute) and daily (positional). Default one chart with two scales (Nifty
 * left, PCR right; owner request 21-Dec-2026), or two stacked panels on one time axis. The chart is drawn
 * at the container's real width so text keeps its size on a phone. Data and rules: src/pcrChart.js.
 * Display only: no signal, no order.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { dayPoints, dailyRows, historyRows, mergeDaily, hhmmOf, niceRange, timelineSpots, SESSION_OPEN, SESSION_CLOSE } from "./pcrChart.js";
import { isoOfStamp } from "./SwingLevelsCard.jsx";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (iso) => (iso ? `${Number(iso.slice(8))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}` : "");
const n0 = (v) => (v === null || v === undefined ? "—" : Math.round(v).toLocaleString("en-IN"));
const p2 = (v) => (v === null || v === undefined ? "—" : Number(v).toFixed(2));
// Validated categorical slots 1 and 2 (dataviz default palette), light / dark.
const COLORS = { nifty: ["#257de0", "#338ced"], pcr: ["#f47230", "#e76624"] };
// PCR reference lines: 1.0, the Synergy veto levels (owner rule 8-Dec / 17-Dec-2026), and the app's
// "5Y" extremes (capitulation floor ≤ 0.52, peak overbought ≥ 1.65; owner asked for both, 22-Dec-2026).
const PCR_REFS = [
  { v: 0.52, label: "0.52 5Y floor", dash: "6 3" }, { v: 0.65, label: "0.65 veto" }, { v: 1, label: "1.00" },
  { v: 1.63, label: "1.63 veto" }, { v: 1.65, label: "1.65 5Y peak", dash: "6 3" },
];
const RANGES = [{ k: "1M", n: 22 }, { k: "3M", n: 65 }, { k: "1Y", n: 250 }, { k: "2Y", n: 520 }];
let history = null; // the NSE bhavcopy daily history, loaded once on first Daily view

let cache = null; // { at, body }

const GAP = 14;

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

/** Round tick values (steps of 1, 2, 2.5 or 5 × 10^k) inside the range, about `n` of them. */
export function ticksOf(r, n = 4) {
  if (!r) return [];
  const raw = (r[1] - r[0]) / n, k = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((x) => x * k).find((x) => x >= raw) || raw;
  const out = [];
  for (let v = Math.ceil(r[0] / step) * step; v < r[1]; v += step) out.push(Number(v.toFixed(6)));
  return out;
}

/** The container's width in CSS pixels, so the SVG draws 1:1 and text keeps its size on a phone. */
function useWidth(ref, fallback) {
  const [w, setW] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const set = () => { const v = Math.round(el.getBoundingClientRect().width); if (v > 0) setW(v); };
    set();
    if (typeof ResizeObserver === "undefined") { window.addEventListener("resize", set); return () => window.removeEventListener("resize", set); }
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return w;
}

/**
 * Nifty and PCR on one time axis. combined: one plot, Nifty on the left scale and PCR on the right scale
 * (owner asked for a single chart, 21-Dec-2026). Otherwise two stacked panels.
 */
function PcrPlot({ pts, xDomain, xTicks, markers = [], maxGap, dots, combined, t, isDark, isMobile, tip }) {
  const box = useRef(null);
  const W = Math.max(280, useWidth(box, isMobile ? 340 : 720));
  const [hover, setHover] = useState(null);
  const fs = isMobile ? 10.5 : 11;
  const LB = 22; // legend / panel-name strip
  const AX = 18;
  const PAD_L = combined ? (isMobile ? 46 : 52) : 6;
  const PAD_R = isMobile ? 40 : 48;
  const H1 = combined ? (isMobile ? 240 : 300) : (isMobile ? 150 : 180);
  const H2 = combined ? 0 : (isMobile ? 110 : 130);
  const plotBottom = combined ? H1 : H1 + GAP + H2;
  const H = plotBottom + AX;
  const sR = niceRange(pts.map((p) => p.s), 40);
  const rR = niceRange(pts.map((p) => p.r), 0.1);
  const [x0, x1] = xDomain;
  const xOf = (x) => PAD_L + ((x - x0) / Math.max(1e-9, x1 - x0)) * (W - PAD_L - PAD_R);
  const map = (v, r, top, bottom) => (r ? top + 4 + (1 - (v - r[0]) / (r[1] - r[0])) * (bottom - top - 8) : (top + bottom) / 2);
  const ySOf = (v) => map(v, sR, LB, H1);
  const yROf = combined ? (v) => map(v, rR, LB, H1) : (v) => map(v, rR, H1 + GAP + LB, H1 + GAP + H2);
  const cN = COLORS.nifty[isDark ? 1 : 0], cP = COLORS.pcr[isDark ? 1 : 0];
  const grid = t.border, muted = t.textMuted || t.textSub;
  const nTicks = 4;
  const refs = rR ? PCR_REFS.filter((x) => x.v > rR[0] && x.v < rR[1]) : [];

  const onMove = (e) => {
    const b = box.current?.getBoundingClientRect();
    if (!b || !pts.length || !e) return;
    const x = ((e.clientX - b.left) / b.width) * W;
    let best = null, bd = Infinity;
    for (const p of pts) { const d = Math.abs(xOf(p.x) - x); if (d < bd) { bd = d; best = p; } }
    setHover(best);
  };

  const legend = (x, y, color, label) => (
    <g>
      <line x1={x} x2={x + 14} y1={y - 4} y2={y - 4} stroke={color} strokeWidth="3" />
      <text x={x + 18} y={y}>{label}</text>
    </g>
  );

  return (
    <div ref={box} style={{ position: "relative", width: "100%" }}>
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img"
        aria-label={combined ? "Nifty and PCR over time on one chart, Nifty on the left scale, PCR on the right" : "Nifty and PCR over time, two panels"}
        onMouseMove={onMove} onClick={onMove} onMouseLeave={() => setHover(null)} onTouchStart={(e) => onMove(e.touches[0])} onTouchMove={(e) => onMove(e.touches[0])}
        style={{ display: "block", touchAction: "pan-y", maxWidth: "100%" }}>
        {/* frames, grid (from the Nifty scale) and value ticks */}
        <line x1={PAD_L} x2={W - PAD_R} y1={H1} y2={H1} stroke={grid} strokeWidth="1" />
        {ticksOf(sR, nTicks).map((v) => (
          <g key={`s${v}`}>
            <line x1={PAD_L} x2={W - PAD_R} y1={ySOf(v)} y2={ySOf(v)} stroke={grid} strokeWidth="1" strokeOpacity="0.5" />
            <text x={combined ? PAD_L - 5 : W - PAD_R + 5} y={ySOf(v) + 4} fontSize={fs} fill={muted} textAnchor={combined ? "end" : "start"}>{n0(v)}</text>
          </g>
        ))}
        {!combined ? <line x1={PAD_L} x2={W - PAD_R} y1={plotBottom} y2={plotBottom} stroke={grid} strokeWidth="1" /> : null}
        {ticksOf(rR, nTicks).map((v) => (
          <g key={`r${v}`}>
            {!combined ? <line x1={PAD_L} x2={W - PAD_R} y1={yROf(v)} y2={yROf(v)} stroke={grid} strokeWidth="1" strokeOpacity="0.5" /> : null}
            <text x={W - PAD_R + 5} y={yROf(v) + 4} fontSize={fs} fill={muted}>{p2(v)}</text>
          </g>
        ))}
        {/* PCR reference lines inside the PCR range */}
        {refs.map((x) => (
          <line key={x.v} x1={PAD_L} x2={W - PAD_R} y1={yROf(x.v)} y2={yROf(x.v)} stroke={cP} strokeOpacity="0.55" strokeWidth="1" strokeDasharray={x.dash || "2 3"} />
        ))}
        {/* the 5Y lines outside the PCR scale: a small pointer at the edge, so they are never silently missing */}
        {rR ? (() => {
          const lo = PCR_REFS.filter((x) => x.dash && x.v <= rR[0]), hi = PCR_REFS.filter((x) => x.dash && x.v >= rR[1]);
          const bottom = combined ? H1 : H1 + GAP + H2;
          const top = combined ? LB : H1 + GAP + LB;
          return (
            <g fontSize={fs - 1} fill={muted} textAnchor="end">
              {hi.length ? <text x={W - PAD_R - 3} y={top + fs}>{`↑ PCR ${hi.map((x) => x.label).join(", ")} (above)`}</text> : null}
              {lo.length ? <text x={W - PAD_R - 3} y={bottom - 4}>{`↓ PCR ${lo.map((x) => x.label).join(", ")} (below)`}</text> : null}
            </g>
          );
        })() : null}
        {/* expiry markers */}
        {markers.map((m) => (
          <g key={m.x}>
            <line x1={xOf(m.x)} x2={xOf(m.x)} y1={LB} y2={plotBottom} stroke={muted} strokeWidth="1" strokeDasharray="3 3" strokeOpacity="0.7" />
            {W >= 480 ? <text x={xOf(m.x) + 3} y={plotBottom - 4} fontSize={fs - 1} fill={muted}>{m.label}</text> : null}
          </g>
        ))}
        {/* series */}
        <path d={pathOf(pts, "s", xOf, ySOf, maxGap)} fill="none" stroke={cN} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        <path d={pathOf(pts, "r", xOf, yROf, maxGap)} fill="none" stroke={cP} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        {dots ? pts.map((p) => (
          <g key={p.x}>
            {p.s !== null ? <circle cx={xOf(p.x)} cy={ySOf(p.s)} r="3.5" fill={p.live ? t.surface : cN} stroke={p.live ? cN : t.surface} strokeWidth="1.5" /> : null}
            {p.r !== null ? <circle cx={xOf(p.x)} cy={yROf(p.r)} r="3.5" fill={p.live ? t.surface : cP} stroke={p.live ? cP : t.surface} strokeWidth="1.5" /> : null}
          </g>
        )) : null}
        {/* reference-line labels over the series, with a surface halo so a dense line does not hide them;
            a line just under another (1.63 under 1.65) puts its label below the line */}
        <g fontSize={fs - 1} fill={muted} textAnchor="end" stroke={t.surface} strokeWidth="3" paintOrder="stroke" strokeLinejoin="round">
          {refs.map((x, i) => {
            const y = yROf(x.v), above = refs[i + 1];
            const below = above && y - yROf(above.v) < fs + 2;
            return <text key={x.v} x={W - PAD_R - 3} y={below ? y + fs : y - 3}>PCR {x.label}</text>;
          })}
        </g>
        {/* legend / panel names (text ink; the line beside carries the colour) */}
        <g fontSize={fs + 1} fontWeight="700" fill={t.text}>
          {combined ? (
            <>
              {legend(PAD_L, 14, cN, W < 480 ? "Nifty (left)" : "Nifty spot (left scale)")}
              {legend(W < 480 ? PAD_L + 115 : Math.max(PAD_L + 190, W - PAD_R - 140), 14, cP, W < 480 ? "PCR (right)" : "PCR (right scale)")}
            </>
          ) : (
            <>
              {legend(PAD_L + 2, 14, cN, "Nifty spot")}
              {legend(PAD_L + 2, H1 + GAP + 14, cP, "PCR")}
            </>
          )}
        </g>
        {/* time axis */}
        {xTicks.map((k) => {
          const x = xOf(k.x);
          const anchor = x < PAD_L + 24 ? "start" : x > W - PAD_R - 24 ? "end" : "middle";
          return <text key={k.x} x={anchor === "start" ? Math.max(0, x - 4) : x} y={H - 4} fontSize={fs} fill={muted} textAnchor={anchor}>{k.label}</text>;
        })}
        {/* crosshair */}
        {hover ? (
          <g pointerEvents="none">
            <line x1={xOf(hover.x)} x2={xOf(hover.x)} y1={LB} y2={plotBottom} stroke={t.text} strokeWidth="1" strokeOpacity="0.5" />
            {hover.s !== null ? <circle cx={xOf(hover.x)} cy={ySOf(hover.s)} r="4.5" fill={cN} stroke={t.surface} strokeWidth="2" /> : null}
            {hover.r !== null ? <circle cx={xOf(hover.x)} cy={yROf(hover.r)} r="4.5" fill={cP} stroke={t.surface} strokeWidth="2" /> : null}
          </g>
        ) : null}
      </svg>
      {hover ? (
        <div style={{
          position: "absolute", top: LB + 2, pointerEvents: "none",
          ...(xOf(hover.x) > W / 2 ? { right: W - xOf(hover.x) + 8 } : { left: xOf(hover.x) + 8 }),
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
  const [layout, setLayout] = useState("one"); // "one": single chart, two scales; "two": stacked panels
  const [body, setBody] = useState(cache?.body || null);
  const [failed, setFailed] = useState(false);
  const [pick, setPick] = useState(null);
  const [range, setRange] = useState("2Y");
  const [hist, setHist] = useState(history);
  const today = isoOfStamp(oiData?.timestamp);

  // The 2-year history is a separate chunk, loaded the first time the Daily view opens.
  useEffect(() => {
    if (mode !== "daily" || hist) return undefined;
    let on = true;
    import("./data/pcrHistory.json").then((m) => { history = historyRows(m.default || m); if (on) setHist(history); }).catch(() => { if (on) setHist([]); });
    return () => { on = false; };
  }, [mode, hist]);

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
  const recorded = useMemo(() => dailyRows(oiData?.eodHistory), [oiData?.eodHistory]);
  const allDaily = useMemo(() => mergeDaily(hist, recorded), [hist, recorded]);
  const daily = allDaily.slice(-(RANGES.find((x) => x.k === range)?.n || 520));

  const small = { fontSize: isMobile ? 11.5 : 12, color: t.textSub, lineHeight: 1.5 };
  const btn = (on) => ({
    fontSize: 12, fontWeight: 700, padding: "3px 10px", borderRadius: 6, cursor: "pointer",
    border: `1px solid ${on ? t.text : t.border}`, background: on ? t.text : "transparent", color: on ? t.surface : t.textSub,
  });

  let chart = null, note = null;
  if (mode === "intraday") {
    const pts = (intraday[sel] || []).map((p) => ({ x: p.m, s: p.s, r: p.r }));
    const ticks = (isMobile ? [555, 660, 780, 900] : [555, 600, 660, 720, 780, 840, 900, 930]).map((m) => ({ x: m, label: hhmmOf(m) }));
    const hasPcr = pts.some((p) => p.r !== null);
    chart = pts.length ? (
      <PcrPlot combined={layout === "one"} pts={pts} xDomain={[SESSION_OPEN, SESSION_CLOSE]} xTicks={ticks} maxGap={10} t={t} isDark={isDark} isMobile={isMobile}
        tip={(p) => `${day(sel)} ${hhmmOf(p.x)}`} />
    ) : <div style={small}>{failed ? "Could not load the PCR history. It tries again in two minutes." : "Loading…"}</div>;
    note = (
      <>
        {pts.length && !hasPcr ? <div style={small}>No PCR recorded for this day yet.</div> : null}
        <div style={small}>PCR is the near expiry's whole-chain put OI ÷ call OI, recorded each minute since 17 Dec. On expiry day it swings as the expiring chain settles.</div>
      </>
    );
  } else {
    const pts = daily.map((r, i) => ({ x: i, s: r.close, r: r.pcr, live: r.live, date: r.date, src: r.src }));
    const last = pts.length - 1;
    const maxTicks = isMobile ? 4 : 8;
    let ticks;
    if (pts.length > 90) {
      // Long ranges: label month starts ("Mar 25"), every k-th month so the labels do not crowd.
      const starts = pts.filter((p, i) => i > 0 && p.date.slice(0, 7) !== pts[i - 1].date.slice(0, 7));
      const k = Math.max(1, Math.ceil(starts.length / maxTicks));
      ticks = starts.filter((_, i) => i % k === 0).map((p) => ({ x: p.x, label: `${MONTHS[Number(p.date.slice(5, 7)) - 1]} ${p.date.slice(2, 4)}` }));
    } else {
      const step = Math.max(1, Math.ceil(pts.length / (isMobile ? 5 : 8)));
      // Every `step` sessions, plus the last one when it is not crowding the one before it.
      ticks = pts.filter((_, i) => (i % step === 0 && last - i >= step) || i === last).map((p) => ({ x: p.x, label: day(p.date) }));
    }
    // Weekly expiry lines and per-point dots only where they can be read (about 3 months or less).
    const markers = pts.length <= 70 ? daily.map((r, i) => (r.expiry ? { x: i, label: "exp" } : null)).filter(Boolean) : [];
    chart = pts.length >= 2 ? (
      <PcrPlot combined={layout === "one"} pts={pts} xDomain={[-0.5, pts.length - 0.5]} xTicks={ticks} markers={markers} maxGap={1} dots={pts.length <= 70} t={t} isDark={isDark} isMobile={isMobile}
        tip={(p) => `${day(p.date)} ${p.date.slice(0, 4)}${p.live ? " (live, not final)" : p.src === "live" ? " (dashboard)" : ""}`} />
    ) : <div style={small}>{hist ? "Not enough end-of-day rows yet." : "Loading…"}</div>;
    const firstLive = allDaily.find((r) => r.src === "live");
    note = (
      <>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
          {RANGES.map((x) => <button key={x.k} type="button" style={btn(range === x.k)} onClick={() => setRange(x.k)}>{x.k}</button>)}
        </div>
        <div style={small}>One point per session: the PCR and the Nifty close. History is from NSE's end-of-day F&O file (official close, near-expiry put OI ÷ call OI after that day's expiry rolls off){firstLive ? `; from ${day(firstLive.date)} it is the dashboard's own reading at the close` : ""}. A hollow point is today, still live. PCR is per expiry, so it jumps at each weekly expiry; compare points within a week, not across the jumps.</div>
        <div style={small}>5Y lines (0.52 floor, 1.65 peak) are the app's existing labels. From Dec 2024 to Dec 2026 the near-expiry PCR closed at or below 0.52 on 13 of 507 days and at or above 1.65 on 6. Neither showed the move its label suggests: after ≤ 0.52 Nifty was up 5 days later 6 times of 13 (average −0.45%, about the same as any day), and after ≥ 1.65 it was up 4 times of 6 (average +1.1%), not down. Too few cases to prove anything either way.</div>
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
        <span style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button type="button" style={btn(mode === "intraday")} onClick={() => setMode("intraday")}>Intraday</button>
          <button type="button" style={btn(mode === "daily")} onClick={() => setMode("daily")}>Daily</button>
          <span style={{ width: 4 }} />
          <button type="button" style={btn(layout === "one")} onClick={() => setLayout("one")}>One chart</button>
          <button type="button" style={btn(layout === "two")} onClick={() => setLayout("two")}>Two panels</button>
        </span>
      </div>
      {mode === "intraday" && dates.length > 1 ? (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
          {dates.map((d) => <button key={d} type="button" style={btn(d === sel)} onClick={() => setPick(d)}>{d === today ? "Today" : day(d)}</button>)}
        </div>
      ) : null}
      {chart}
      {layout === "one" ? <div style={{ ...small, marginTop: 4 }}>Two scales on one chart: where the lines cross or how far apart they sit depends on the scales, not on the market. Read each line against its own scale.</div> : null}
      <div style={{ marginTop: 6 }}>{note}</div>
      <div style={{ ...small, marginTop: 4 }}>For viewing only, not a signal. Earlier tests found PCR adds little beyond price for calling moves in either direction.</div>
    </div>
  );
}
