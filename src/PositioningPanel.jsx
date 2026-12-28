/**
 * Positioning since the open + day type / likely range, inside the Fusion section
 * (payload.positioning, src/optionPositioning.js; payload.dayType, src/dayTypeModel.js;
 * payload.dayFixed, src/dayRangeFixed.js).
 * Display only: nothing here drives fusion, vetoes, sizing, EOD, carry or an order.
 */
import React, { useLayoutEffect, useRef, useState } from "react";

const CALLS = { light: "#2a78d6", dark: "#3987e5" };
const PUTS = { light: "#eb6834", dark: "#d95926" };
const UP = "#16a34a";
const DOWN = "#dc2626";
const READ = { LONG_BUILD: "Bought", SHORT_BUILD: "Written", SHORT_COVER: "Covered", LONG_UNWIND: "Sold off" };

const n0 = (v) => (Number.isFinite(Number(v)) && v !== null ? Math.round(Number(v)).toLocaleString("en-IN") : "—");
const sgn = (v) => (Number.isFinite(Number(v)) && v !== null ? `${Number(v) > 0 ? "+" : Number(v) < 0 ? "−" : ""}${Math.abs(Math.round(Number(v))).toLocaleString("en-IN")}` : "—");
const rs = (v) => `₹${n0(v)} Cr`;
const lots = (v) => {
  const a = Math.abs(v);
  const s = v > 0 ? "+" : v < 0 ? "−" : "";
  return a >= 100000 ? `${s}${(a / 100000).toFixed(1)}L` : a >= 1000 ? `${s}${(a / 1000).toFixed(1)}k` : `${s}${Math.round(a)}`;
};
const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

function Card({ title, children, t, isDark, isMobile }) {
  return (
    <div style={{ flex: "1 1 260px", minWidth: 0, background: isDark ? "#0d1b2e" : "#ffffff", border: `1px solid ${t.border}`, borderRadius: 8, padding: isMobile ? "10px 12px" : "12px 14px" }}>
      <div style={{ fontSize: isMobile ? 11 : 11.5, fontWeight: 700, color: t.textSub, marginBottom: 4 }}>{title}</div>
      {children}
    </div>
  );
}

const Big = ({ children, t, isMobile }) => <div style={{ fontSize: isMobile ? 17 : 19, fontWeight: 800, color: t.text, lineHeight: 1.25 }}>{children}</div>;
const Sub = ({ children, t, isMobile }) => <div style={{ fontSize: isMobile ? 11 : 12, color: t.textSub, lineHeight: 1.45, marginTop: 4 }}>{children}</div>;

// The label is shown only for the last reading (14:45). Before that the card gives the odds alone: the day
// view above (src/dayPlan.js) is the one place that names the kind of day, so two labels never disagree.
const TYPE_TEXT = { TREND: "Trend day likely", RANGE: "Range day likely", UNDECIDED: "No clear day type" };

function DayType({ d, ...p }) {
  if (!d || d.status !== "OK") return <Card title="Trend or range?" {...p}><Sub {...p}>{d?.message || "Starts with the next live update."}</Sub></Card>;
  const dir = d.dir === "UP" ? "up" : "down";
  return (
    <Card title={d.frozen ? `Trend or range? Last reading, ${d.at}` : "Trend or range? Live odds"} {...p}>
      <Big {...p}>{d.frozen ? TYPE_TEXT[d.type] : d.trendPct !== null ? `Trend odds ${d.trendPct}%` : "From 10:15"}</Big>
      {d.trendPct !== null ? (
        <>
          <div role="img" aria-label={`Trend-day chance ${d.trendPct}%, normal day ${d.basePct}%`} style={{ position: "relative", height: 8, borderRadius: 4, background: p.isDark ? "#1e293b" : "#e2e8f0", margin: "8px 0 4px" }}>
            <div style={{ width: `${d.trendPct}%`, height: 8, borderRadius: 4, background: p.isDark ? "#94a3b8" : "#475569" }} />
            <div style={{ position: "absolute", left: `${d.basePct}%`, top: -3, width: 2, height: 14, background: p.t.text }} />
          </div>
          <Sub {...p}>{d.trendPct}% chance the whole day ends as a trend day. The mark is a normal day, {d.basePct}%. Later in the day this mostly sums up what has already happened.</Sub>
        </>
      ) : <Sub {...p}>Live odds start at 10:15. The 10:00 plan is in the day view above.</Sub>}
      <Sub {...p}>Nifty spot {d.frozen ? "was" : "is"} {sgn(d.movedPts)} pts from the open{d.frozen ? ` at ${d.at}` : ""}{d.strong ? `, a strong move. From there it went further ${dir} by the close about ${d.continuePct}% of the time, close to a coin flip` : ""}.</Sub>
      {d.frozen ? <Sub {...p}>The model stops at 14:45, so this is its last reading of the day.</Sub> : null}
    </Card>
  );
}

function Range({ d, now, ...p }) {
  if (!d || d.status !== "OK") return <Card title="Likely range from now to the close (Nifty spot)" {...p}><Sub {...p}>{d?.message || "Starts with the next live update."}</Sub></Card>;
  const later = d.frozen && Number(now) > 0 ? Number(now) : null; // Nifty after the last reading
  const lo = Math.min(d.low, d.band80[0], later ?? Infinity);
  const hi = Math.max(d.high, d.band80[1], later ?? -Infinity);
  const x = (v) => `${((v - lo) / (hi - lo)) * 100}%`;
  const w = (a, b) => `${((b - a) / (hi - lo)) * 100}%`;
  const blue = p.isDark ? CALLS.dark : CALLS.light;
  return (
    <Card title={d.frozen ? `Likely range from ${d.at} to the close (Nifty spot)` : "Likely range from now to the close (Nifty spot)"} {...p}>
      <Big {...p}>{n0(d.band80[0])} – {n0(d.band80[1])}</Big>
      <div role="img" aria-label={`80% range ${d.band80[0]} to ${d.band80[1]}, 50% range ${d.band50[0]} to ${d.band50[1]}, day so far ${d.low} to ${d.high}, now ${d.price}, Nifty spot`} style={{ position: "relative", height: 26, margin: "8px 0 2px" }}>
        <div title={`80%: ${n0(d.band80[0])} – ${n0(d.band80[1])}`} style={{ position: "absolute", top: 2, height: 12, left: x(d.band80[0]), width: w(...d.band80), background: `${blue}44`, borderRadius: 4 }} />
        <div title={`50%: ${n0(d.band50[0])} – ${n0(d.band50[1])}`} style={{ position: "absolute", top: 2, height: 12, left: x(d.band50[0]), width: w(...d.band50), background: blue, borderRadius: 4 }} />
        <div title={`${d.frozen ? d.at : "Now"} ${n0(d.price)}`} style={{ position: "absolute", top: -1, height: 18, left: x(d.price), width: 2, background: p.t.text }} />
        {later ? <div title={`Latest ${n0(later)}`} style={{ position: "absolute", top: -1, height: 18, left: x(later), width: 2, background: blue }} /> : null}
        <div title={`Day so far: ${n0(d.low)} – ${n0(d.high)}`} style={{ position: "absolute", top: 21, height: 3, left: x(d.low), width: w(d.low, d.high), background: p.t.textMuted, borderRadius: 2 }} />
      </div>
      <Sub {...p}>Price stayed inside a band like this 8 days in 10, a little less often on expiry days. Half the days it stayed inside {n0(d.band50[0])} – {n0(d.band50[1])}.</Sub>
      <Sub {...p}>Day {d.frozen ? `up to ${d.at}` : "so far"} (thin line): {n0(d.low)} – {n0(d.high)}, {n0(d.rangePts)} pts. India VIX {d.vix}.</Sub>
      {later ? <Sub {...p}>Latest Nifty spot {n0(later)} (blue mark): {later >= d.band80[0] && later <= d.band80[1] ? "inside" : "outside"} this band. The model stops at 14:45, so this range is its last reading.</Sub> : d.frozen ? <Sub {...p}>The model stops at 14:45, so this range is its last reading.</Sub> : null}
    </Card>
  );
}

/** The 10:00 range: the band never moves, only the price mark does. */
function FixedRange({ f, now, old, ...p }) {
  if (f.status !== "OK") return <Card title="Day range, set at 10:00 (Nifty spot)" {...p}><Sub {...p}>{f.status === "MISSED" ? "Not set today: there was no update between 10:00 and 10:15." : "Set at 10:00, then it stays put for the day."}</Sub></Card>;
  const [a, b] = f.band80;
  const price = Number(now) > 0 ? Number(now) : null;
  const pad = (b - a) * 0.08; // room each side, so the band keeps its place while price is inside
  const lo = Math.min(a - pad, f.lo, price ?? Infinity);
  const hi = Math.max(b + pad, f.hi, price ?? -Infinity);
  const x = (v) => `${((v - lo) / (hi - lo)) * 100}%`;
  const w = (c, d) => `${((d - c) / (hi - lo)) * 100}%`;
  const blue = p.isDark ? CALLS.dark : CALLS.light;
  const where = price === null ? null : price > b ? `${n0(price - b)} pts above it` : price < a ? `${n0(a - price)} pts below it` : `inside, ${n0(b - price)} pts from the top and ${n0(price - a)} from the bottom`;
  return (
    <Card title={`Day range, set at ${f.at} (Nifty spot)`} {...p}>
      <Big {...p}>{n0(a)} – {n0(b)}</Big>
      <div role="img" aria-label={`80% range ${a} to ${b}, 50% range ${f.band50[0]} to ${f.band50[1]}, since ${f.at} ${f.lo} to ${f.hi}${price === null ? "" : `, Nifty spot ${price}`}`} style={{ position: "relative", height: 26, margin: "8px 0 2px" }}>
        <div title={`80%: ${n0(a)} – ${n0(b)}`} style={{ position: "absolute", top: 2, height: 12, left: x(a), width: w(a, b), background: `${blue}44`, borderRadius: 4 }} />
        <div title={`50%: ${n0(f.band50[0])} – ${n0(f.band50[1])}`} style={{ position: "absolute", top: 2, height: 12, left: x(f.band50[0]), width: w(...f.band50), background: blue, borderRadius: 4 }} />
        {price !== null ? <div title={`Nifty spot ${n0(price)}`} style={{ position: "absolute", top: -1, height: 18, left: x(price), width: 2, background: p.t.text }} /> : null}
        <div title={`Since ${f.at}: ${n0(f.lo)} – ${n0(f.hi)}`} style={{ position: "absolute", top: 21, height: 3, left: x(f.lo), width: w(f.lo, f.hi), background: p.t.textMuted, borderRadius: 2 }} />
      </div>
      {where ? <Sub {...p}>Nifty spot {old ? "ended" : "is"} {where}.</Sub> : null}
      {f.broke ? <Sub {...p}><strong style={{ color: p.t.text }}>Went {f.broke.side === "ABOVE" ? "above" : "below"} this range at {f.broke.at}.</strong> That happens about 2 days in 10, and it does not tell you where price goes next.</Sub>
        : <Sub {...p}>This does not move. It held to the close about 8 days in 10. Thin line: {n0(f.lo)} – {n0(f.hi)} since {f.at}.</Sub>}
    </Card>
  );
}

function SideBar({ label, side, max, color, t, isMobile }) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "38px 1fr auto", gap: 8, alignItems: "center", marginTop: 6, fontSize: isMobile ? 11 : 12 }} title={`${label}: long ${rs(side.long)}, short ${rs(side.short)}`}>
      <span style={{ color: t.textSub }}>{label}</span>
      <div style={{ height: 10 }}><div style={{ width: `${max > 0 ? Math.max(1, (side.gross / max) * 100) : 0}%`, height: 10, background: color, borderRadius: "0 4px 4px 0" }} /></div>
      <strong style={{ color: t.text, fontVariantNumeric: "tabular-nums" }}>{rs(side.gross)}</strong>
    </div>
  );
}

function Money({ v, label, ...p }) {
  const c = p.isDark ? "dark" : "light";
  const max = Math.max(v.calls.gross, v.puts.gross);
  const even = v.ratio !== null && v.ratio < 1.1;
  const head = !v.heavier ? "Nothing to compare yet" : even ? "Puts and calls about even" : `${v.heavier === "PUTS" ? "Puts outweigh calls" : "Calls outweigh puts"}${v.ratio ? ` ${v.ratio}×` : ""}`;
  return (
    <Card title={`Puts against calls, ${label}`} {...p}>
      <Big {...p}>{head}</Big>
      <SideBar label="Puts" side={v.puts} max={max} color={PUTS[c]} t={p.t} isMobile={p.isMobile} />
      <SideBar label="Calls" side={v.calls} max={max} color={CALLS[c]} t={p.t} isMobile={p.isMobile} />
      <Sub {...p}>
        Net: <strong style={{ color: p.t.text }}>{v.lean === "BALANCED" ? "balanced" : v.lean === "LONG" ? "long" : "short"} {rs(Math.abs(v.net))}</strong>{v.longPct !== null ? ` (${v.longPct}% of it long)` : ""}.
      </Sub>
      <Sub {...p}>Premium in open positions: puts {rs(v.puts.premium)}, calls {rs(v.calls.premium)}.</Sub>
    </Card>
  );
}

function LegCells({ leg, flip, max, color, t, isMobile }) {
  if (!leg) return <><td /><td /><td /></>;
  const num = { textAlign: "right", fontVariantNumeric: "tabular-nums", padding: "4px 6px", whiteSpace: "nowrap" };
  const bar = (
    <td key="b" style={isMobile ? num : { ...num, width: "24%" }}>
      <div style={{ display: "flex", justifyContent: "flex-start", alignItems: "center", gap: 5, flexDirection: flip ? "row" : "row-reverse" }}>
        <div style={{ width: `${Math.max(leg.cr ? 2 : 0, (Math.abs(leg.cr) / max) * 45)}%`, height: 8, background: color, borderRadius: flip ? "0 4px 4px 0" : "4px 0 0 4px" }} />
        <span style={{ color: t.text }}>{leg.cr ? <span aria-hidden style={{ color: leg.cr > 0 ? UP : DOWN }}>{leg.cr > 0 ? "▲" : "▼"} </span> : null}{sgn(leg.cr)}</span>
      </div>
    </td>
  );
  const oi = <td key="o" style={num} title={`Open interest ${n0(leg.oi)} lots`}>{lots(leg.dOi)}</td>;
  const read = <td key="r" style={{ ...num, textAlign: flip ? "left" : "right", color: t.textSub }} title={`Premium ${leg.ltp ?? "—"} (${leg.dPrem > 0 ? "+" : ""}${leg.dPrem})`}>{READ[leg.cls] || (leg.dOi ? "Unclear" : "No change")}</td>;
  return flip ? <>{bar}{oi}{read}</> : <>{read}{oi}{bar}</>;
}

// Share of one side's width. Delta + OI fill the side at rest and OI + Read fill it at full swipe, so no
// half-cut number is ever left beside the strike at either end.
const PHONE_COLS = { read: 64, oi: 36, delta: 64 };
const PHONE_TOTAL = PHONE_COLS.read + PHONE_COLS.oi + PHONE_COLS.delta;
const PHONE_ROW = 28;

/**
 * Phone layout: the strike stays in the middle and the two sides are separate scrollers that mirror each
 * other, so one swipe brings the Read column of calls and puts into view together.
 */
function PhoneStrikes({ table, atm, max, t, isDark }) {
  const c = isDark ? "dark" : "light";
  const calls = useRef(null);
  const puts = useRef(null);
  const driver = useRef(null); // the side being touched; the other side's own scroll events are ignored
  const shift = useRef(0); // px moved out from the strike, the same on both sides
  const place = (side) => {
    const el = side === "calls" ? calls.current : puts.current;
    if (el) el.scrollLeft = side === "calls" ? el.scrollWidth - el.clientWidth - shift.current : shift.current;
  };
  useLayoutEffect(() => {
    const both = () => { place("calls"); place("puts"); };
    both(); // calls start scrolled to the strike
    if (typeof ResizeObserver === "undefined") return undefined;
    const seen = new ResizeObserver(both); // also the first real size, when the tab was hidden at mount
    seen.observe(calls.current);
    return () => seen.disconnect();
  }, []);
  const onScroll = (side) => (e) => {
    if (driver.current !== side) return;
    const el = e.currentTarget;
    shift.current = Math.max(0, side === "calls" ? el.scrollWidth - el.clientWidth - el.scrollLeft : el.scrollLeft);
    place(side === "calls" ? "puts" : "calls");
  };
  const th = { padding: "4px 6px", fontWeight: 600, color: t.textSub, textAlign: "right", whiteSpace: "nowrap" };
  const row = (r) => ({ height: PHONE_ROW, borderBottom: `1px solid ${t.border}`, background: r.k === atm ? (isDark ? "#1e293b" : "#f1f5f9") : "transparent" });
  const tbl = { borderCollapse: "collapse", tableLayout: "fixed", fontSize: 11, color: t.text, width: "100%" };
  const heads = [["Read", "read"], ["OI ±", "oi"], ["Delta, ₹ Cr", "delta"]];
  const side = (name, leg, flip, color) => {
    const cols = flip ? [...heads].reverse() : heads;
    const take = () => { driver.current = name; };
    return (
      <div ref={flip ? puts : calls} role="region" aria-label={`${flip ? "Puts" : "Calls"} by strike, scrolls sideways`} tabIndex={0}
        onScroll={onScroll(name)} onTouchStart={take} onPointerDown={take} onWheel={take} onKeyDown={take}
        style={{ overflowX: "auto", overflowY: "hidden", overscrollBehaviorX: "contain", scrollbarWidth: "none", minWidth: 0 }}>
        <table style={{ ...tbl, width: `${PHONE_TOTAL}%` }}>
          <colgroup>{cols.map(([, k]) => <col key={k} style={{ width: `${(PHONE_COLS[k] / PHONE_TOTAL) * 100}%` }} />)}</colgroup>
          <thead><tr style={{ height: PHONE_ROW, borderBottom: `1px solid ${t.border}` }}>{cols.map(([l, k]) => <th key={k} style={{ ...th, textAlign: flip && k !== "oi" ? "left" : "right" }}>{l}</th>)}</tr></thead>
          <tbody>{table.map((r) => <tr key={r.k} style={row(r)}><LegCells leg={r[leg]} flip={flip} max={max} color={color} t={t} isMobile /></tr>)}</tbody>
        </table>
      </div>
    );
  };
  return (
    <div>
      <div style={{ fontSize: 11, color: t.textSub, marginBottom: 4 }}>Swipe either side to see how each strike reads. Both sides move together.</div>
      <div data-testid="phone-strikes" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 50px minmax(0, 1fr)" }}>
        <div style={{ ...th, fontSize: 11, textAlign: "center" }}><span style={{ color: CALLS[c] }}>■</span> Calls</div>
        <div />
        <div style={{ ...th, fontSize: 11, textAlign: "center" }}><span style={{ color: PUTS[c] }}>■</span> Puts</div>
        {side("calls", "CE", false, CALLS[c])}
        <table style={tbl}>
          <thead><tr style={{ height: PHONE_ROW, borderBottom: `1px solid ${t.border}` }}><th style={{ ...th, textAlign: "center", padding: "4px 0" }}>Strike</th></tr></thead>
          <tbody>{table.map((r) => <tr key={r.k} style={row(r)}><td style={{ textAlign: "center", fontWeight: 700, padding: "4px 0" }}>{r.k}</td></tr>)}</tbody>
        </table>
        {side("puts", "PE", true, PUTS[c])}
      </div>
    </div>
  );
}

function Strikes({ v, spot, t, isDark, isMobile }) {
  const c = isDark ? "dark" : "light";
  const max = Math.max(1, ...v.table.flatMap((r) => [Math.abs(r.CE?.cr || 0), Math.abs(r.PE?.cr || 0)]));
  const atm = v.table.reduce((a, r) => (Math.abs(r.k - spot) < Math.abs(a - spot) ? r.k : a), v.table[0]?.k);
  if (isMobile) return <PhoneStrikes table={v.table} atm={atm} max={max} t={t} isDark={isDark} />;
  const th = { padding: "4px 6px", fontWeight: 600, color: t.textSub, textAlign: "right", whiteSpace: "nowrap" };
  return (
    <div style={{ overflowX: "auto" }}>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12, color: t.text }}>
        <thead>
          <tr>
            <th colSpan={3} style={{ ...th, textAlign: "center" }}><span style={{ color: CALLS[c] }}>■</span> Calls</th>
            <th />
            <th colSpan={3} style={{ ...th, textAlign: "center" }}><span style={{ color: PUTS[c] }}>■</span> Puts</th>
          </tr>
          <tr style={{ borderBottom: `1px solid ${t.border}` }}>
            <th style={th}>Read</th><th style={th}>OI change (lots)</th><th style={th}>Delta, ₹ Cr</th>
            <th style={{ ...th, textAlign: "center" }}>Strike</th>
            <th style={{ ...th, textAlign: "left" }}>Delta, ₹ Cr</th><th style={th}>OI change (lots)</th><th style={{ ...th, textAlign: "left" }}>Read</th>
          </tr>
        </thead>
        <tbody>
          {v.table.map((r) => (
            <tr key={r.k} style={{ borderBottom: `1px solid ${t.border}`, background: r.k === atm ? (isDark ? "#1e293b" : "#f1f5f9") : "transparent" }}>
              <LegCells leg={r.CE} max={max} color={CALLS[c]} t={t} />
              <td style={{ textAlign: "center", fontWeight: 700, padding: "4px 6px", whiteSpace: "nowrap" }}>{r.k}{r.k === atm ? " · now" : ""}</td>
              <LegCells leg={r.PE} flip max={max} color={PUTS[c]} t={t} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const niceTicks = (lo, hi) => {
  const raw = (hi - lo) / 3 || 1;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(v === 0 ? 0 : v); // no "-0"
  return out;
};

function Lines({ title, series, hist, hover, setHover, height, t, fmt, zero }) {
  const W = 720;
  const L = 62;
  const R = 12;
  const vals = series.flatMap((s) => hist.map((h) => h[s.i])).concat(zero ? [0] : []);
  let lo = Math.min(...vals);
  let hi = Math.max(...vals);
  if (hi === lo) { hi += 1; lo -= 1; }
  const pad = (hi - lo) * 0.08;
  lo -= pad; hi += pad;
  const m0 = hist[0][0];
  const m1 = Math.max(hist[hist.length - 1][0], m0 + 30);
  const x = (m) => L + ((m - m0) / (m1 - m0)) * (W - L - R);
  const y = (v) => 8 + ((hi - v) / (hi - lo)) * (height - 30);
  const move = (e) => {
    const b = e.currentTarget.getBoundingClientRect();
    const m = m0 + (((e.clientX - b.left) / b.width) * W - L) / (W - L - R) * (m1 - m0);
    let at = 0;
    hist.forEach((h, i) => { if (Math.abs(h[0] - m) < Math.abs(hist[at][0] - m)) at = i; });
    setHover(at);
  };
  const h = hover !== null ? hist[Math.min(hover, hist.length - 1)] : hist[hist.length - 1];
  const hours = [];
  for (let m = Math.ceil(m0 / 60) * 60; m <= m1; m += 60) hours.push(m);
  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", fontSize: 12, color: t.textSub }}>
        <strong style={{ color: t.text }}>{title}</strong>
        {series.map((s) => <span key={s.name}><span style={{ color: s.color }}>■</span> {s.name} <strong style={{ color: t.text, fontVariantNumeric: "tabular-nums" }}>{fmt(h[s.i])}</strong></span>)}
        <span>at {clock(h[0])}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${height}`} style={{ width: "100%", display: "block", touchAction: "pan-y" }} role="img" aria-label={`${title}, ${clock(m0)} to ${clock(hist[hist.length - 1][0])}`} onPointerMove={move} onPointerLeave={() => setHover(null)}>
        {niceTicks(lo, hi).map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke={t.border} strokeWidth={v === 0 ? 1.5 : 0.7} />
            <text x={L - 6} y={y(v) + 4} textAnchor="end" fontSize="11" fill={t.textSub}>{n0(v)}</text>
          </g>
        ))}
        {hours.map((m) => <text key={m} x={x(m)} y={height - 6} textAnchor="middle" fontSize="11" fill={t.textSub}>{clock(m)}</text>)}
        {series.map((s) => <polyline key={s.name} fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" points={hist.map((p) => `${x(p[0])},${y(p[s.i])}`).join(" ")} />)}
        {hover !== null && <line x1={x(h[0])} x2={x(h[0])} y1={8} y2={height - 22} stroke={t.textMuted} strokeWidth="1" />}
        {series.map((s) => <circle key={s.name} cx={x(h[0])} cy={y(h[s.i])} r="4" fill={s.color} stroke={t.surface} strokeWidth="2" />)}
      </svg>
    </div>
  );
}

function History({ hist, t, isDark }) {
  const [hover, setHover] = useState(null);
  const c = isDark ? "dark" : "light";
  if (!hist || hist.length < 2) return <div style={{ fontSize: 12, color: t.textSub, padding: "10px 0" }}>The chart starts after a few minutes of data.</div>;
  return (
    <>
      <Lines title="Net delta since the open, ₹ Cr" hist={hist} hover={hover} setHover={setHover} height={190} t={t} fmt={sgn} zero
        series={[{ name: "Calls", i: 3, color: CALLS[c] }, { name: "Puts", i: 4, color: PUTS[c] }]} />
      <Lines title="Nifty" hist={hist} hover={hover} setHover={setHover} height={130} t={t} fmt={n0}
        series={[{ name: "Spot", i: 1, color: isDark ? "#cbd5e1" : "#475569" }]} />
    </>
  );
}

function Help({ t }) {
  const li = { marginTop: 4 };
  return (
    <div style={{ fontSize: 12, color: t.textSub, lineHeight: 1.5, padding: "8px 0" }}>
      <div><strong style={{ color: t.text }}>What the crore figure is.</strong> Lots added or closed, times the option's delta, times Nifty. It shows how much index exposure changed hands. It is not cash paid.</div>
      <div style={li}><strong style={{ color: t.text }}>Long or short.</strong> Calls bought and puts written count as long. Calls written and puts bought count as short. The exchange does not say who started a trade; it is read from OI and premium moving together.</div>
      <div style={li}><strong style={{ color: t.text }}>It follows price.</strong> When Nifty rises, call premiums rise and put premiums fall, so most new positions read as long. On 2019–2026 daily data this reading did not predict the next move.</div>
      <div style={li}><strong style={{ color: t.text }}>No "big move" number yet.</strong> How many crore comes before a large move is unknown. Every minute is being recorded from 14 December so it can be tested.</div>
      <div style={li}><strong style={{ color: t.text }}>Trend odds and range.</strong> Tested on 1,219 sessions since 2022. A trend day closes far from its open, near one end of its range.</div>
    </div>
  );
}

export function PositioningPanel({ positioning, dayType, dayFixed, spot, t, isDark, isMobile }) {
  const [win, setWin] = useState("open");
  const [tab, setTab] = useState("strikes");
  if (!positioning && !dayType) return null;
  const p = { t, isDark, isMobile };
  const ist = new Date(Date.now() + 330 * 60000);
  const today = ist.toISOString().slice(0, 10);
  const date = positioning?.date || dayType?.date || today;
  const old = date !== today; // the stored snapshot of an earlier session (evenings, weekends, pre-open)
  const nowMin = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const atMin = positioning?.at ? Number(positioning.at.slice(0, 2)) * 60 + Number(positioning.at.slice(3)) : null;
  const behind = !old && atMin !== null && nowMin <= 945 && nowMin - atMin > 4 ? nowMin - atMin : 0;
  const ok = positioning?.status === "OK";
  const chosen = ok ? (win === "open" ? positioning.open : positioning.windows?.[win]) : null;
  const v = chosen || (ok ? positioning.open : null);
  const active = chosen ? win : "open";
  const since = !ok ? "" : active === "open" ? (positioning.lateStart ? `since ${positioning.from} (the open was missed)` : `since the open (${positioning.from})`) : `last ${active} min`;
  const btn = (on, disabled) => ({ font: "inherit", fontSize: 12, fontWeight: 600, padding: isMobile ? "8px 10px" : "5px 10px", borderRadius: 6, cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.45 : 1, border: `1px solid ${on ? t.textMuted : t.border}`, background: on ? (isDark ? "#1e293b" : "#e2e8f0") : "transparent", color: t.text });
  return (
    <div data-testid="positioning-panel" style={{ marginBottom: 10, paddingTop: 8, borderTop: `1px dashed ${t.border}` }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
        <span style={{ fontSize: isMobile ? 13 : 14, fontWeight: 800, color: t.text }}>Positioning and day range</span>
        <span style={{ fontSize: isMobile ? 11 : 11.5, color: t.textSub }}>{old ? <strong style={{ color: t.text }}>Last session, {new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}. </strong> : null}{ok ? `${positioning.expiry} expiry, ${positioning.frozen ? "last good reading at" : "at"} ${positioning.at}${behind ? ` (${behind} min old)` : ""}. ` : ""}For information, not a signal</span>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {old && dayType?.status !== "OK" ? <Card title="Trend or range?" {...p}><Sub {...p}>That session is over. Today's range starts at 09:45 and trend odds at 10:15.</Sub></Card> : <><DayType d={dayType} {...p} />{dayFixed && (!old || dayFixed.status === "OK") ? <FixedRange f={dayFixed} now={spot} old={old} {...p} /> : null}<Range d={dayType} now={spot} {...p} /></>}
        {v ? <Money v={v} label={since} {...p} /> : <Card title="Puts against calls" {...p}><Sub {...p}>{positioning?.message || "Starts with the next live update."}</Sub></Card>}
      </div>
      {v && (
        // Folded by default (27-Dec-2026, owner: less on screen): the strike table and chart restate price
        // (Hedgewall evaluation 12-Dec); they are kept one tap away.
        <details data-testid="positioning-detail" style={{ marginTop: 8 }}>
          <summary style={{ cursor: "pointer", fontSize: isMobile ? 11.5 : 12, fontWeight: 700, color: t.textSub, padding: "2px 0", marginBottom: 6 }}>Strike detail, chart and how to read</summary>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
            <div style={{ display: "flex", gap: 6 }}>
              {[["open", "Since open"], ["30", "30 min"], ["15", "15 min"]].map(([k, l]) => {
                const off = k !== "open" && !positioning.windows?.[k];
                return <button key={k} type="button" disabled={off} aria-pressed={active === k} title={off ? "Not enough minutes recorded yet" : undefined} onClick={() => setWin(k)} style={btn(active === k, off)}>{l}</button>;
              })}
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              {[["strikes", "Strikes"], ["chart", "Chart"], ["help", "How to read"]].map(([k, l]) => <button key={k} type="button" aria-pressed={tab === k} onClick={() => setTab(k)} style={btn(tab === k)}>{l}</button>)}
            </div>
          </div>
          {tab === "strikes" ? <Strikes v={v} spot={positioning.spot} {...p} /> : tab === "chart" ? <History hist={positioning.hist} {...p} /> : <Help t={t} />}
        </details>
      )}
    </div>
  );
}
