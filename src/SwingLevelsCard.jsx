/**
 * Swing levels: short-on-rise and buy-on-dip zones with stop and target, plus the paper test
 * (src/swingLevels.js). Past sessions come once from GET /api/swing?levels=1; today's bars are built
 * here from the live timeline. Display only: nothing here feeds a decision, an alert or an order.
 */
import React, { useEffect, useMemo, useState } from "react";
import { barsFromTicks, closeOf, closeText, currentLevels, findSetups, mergeTrades, mergeWatch, tallyTrades, tallyWatch, watchAt, watchLog, PAPER_FROM, PAPER_MIN_SAMPLE, WATCH_FROM, WATCH_LOOKBACK } from "./swingLevels.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const n0 = (v) => (v === null || v === undefined ? "—" : Math.round(v).toLocaleString("en-IN"));
const day = (iso) => (iso ? `${Number(iso.slice(8))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}` : "");
const p2 = (v) => (v === null || v === undefined ? "—" : Number(v).toFixed(2));
const HOW = { REJECTED: "rejected", RAN_THROUGH: "ran through 78.6%", STAYED: "stayed in the zone" };
/** PCR over a zone visit: touch, the extreme in the rally's direction (high for a short, low for a long), end. */
const pcrText = (x) => (x.pcr ? `${p2(x.pcr.touch)} → ${p2(x.side === "SHORT" ? x.pcr.high : x.pcr.low)} → ${p2(x.pcr.end)}` : "—");

/** "Short, rejected: peak PCR 0.82 – 0.95 (3)" lines from the saved visits. */
export function pcrSummary(trades) {
  const out = [];
  for (const side of ["SHORT", "LONG"]) {
    for (const how of Object.keys(HOW)) {
      const v = trades.filter((x) => x.side === side && x.visit?.how === how && x.pcr).map((x) => (side === "SHORT" ? x.pcr.high : x.pcr.low));
      if (v.length) out.push({ side, how, n: v.length, min: Math.min(...v), max: Math.max(...v) });
    }
  }
  return out;
}

const signed = (v) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(Math.round(v)).toLocaleString("en-IN")}`;

/** "17-Dec-2026 15:45:20" -> "2026-12-17" */
export function isoOfStamp(s) {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})/.exec(String(s || ""));
  const mon = m ? MONTHS.findIndex((x) => x.toLowerCase() === m[2].toLowerCase()) : -1;
  return mon < 0 ? null : `${m[3]}-${String(mon + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

const STRUCTURE = { LOWER_HIGHS_LOWS: "lower highs and lower lows", HIGHER_HIGHS_LOWS: "higher highs and higher lows", RANGE: "ranging (no clear steps)" };

const STATE = {
  WAITING: "waiting for price to reach the zone", IN_ZONE: "in the zone, waiting for a rejection", ENTRY_NEXT: "rejected, entry at the next 15m candle",
  OPEN: "open", TARGET: "target hit", STOP: "stopped", TIME: "closed after 5 days", DROPPED: "dropped, no trade", EXPIRED: "never triggered, no trade",
};

function Side({ lv, t, isDark, isMobile }) {
  const short = lv.side === "SHORT";
  const tint = short ? (isDark ? "#f87171" : "#dc2626") : (isDark ? "#4ade80" : "#15803d");
  const sub = { fontSize: isMobile ? 11.5 : 12, color: t.textSub, lineHeight: 1.5, marginTop: 4 };
  const ok = lv.status === "OK";
  const [a, b] = ok ? lv.zone : [];
  const rows = !ok ? [] : [
    ["Zone", `${n0(a)} – ${n0(b)}`],
    ["50% · 61.8%", `${n0(a)} · ${n0(lv.fib618)}`],
    ["Entry", `A 15m candle enters the zone, then closes back ${short ? "below" : "above"} ${n0(a)}`],
    ["Stop", `10 pts ${short ? "above the high" : "below the low"} of that visit, ${n0(lv.worstStop)} at worst`],
    ["Target", `${n0(lv.target)} (${short ? "the low" : "the high"}${lv.lowOn ? ` of ${day(lv.lowOn)}` : ""})`],
    ["R:R", `${lv.worstRr} with the widest stop, better with a tighter one`],
  ];
  return (
    <div style={{ flex: "1 1 280px", minWidth: 0, border: `1px solid ${t.border}`, borderRadius: 8, padding: isMobile ? "10px 12px" : "12px 14px" }}>
      <div style={{ fontSize: isMobile ? 12.5 : 13.5, fontWeight: 800, color: tint }}>{short ? "Short on rise" : "Buy on dip"}</div>
      {!ok ? <div style={sub}>{lv.status === "WAIT" ? "Not enough sessions recorded yet." : `No clear ${short ? "fall" : "rise"} to measure right now.`}</div> : (
        <>
          <div style={sub}>{short ? "Fall" : "Rise"} from {n0(lv.top)} ({day(lv.topOn)}) to {n0(lv.low)}{lv.lowOn ? ` (${day(lv.lowOn)})` : ""}.</div>
          <table style={{ width: "100%", borderCollapse: "collapse", marginTop: 6 }}>
            <tbody>
              {rows.map(([k, v]) => (
                <tr key={k}>
                  <th scope="row" style={{ textAlign: "left", fontSize: 11.5, fontWeight: 700, color: t.textMuted, padding: "4px 10px 4px 0", verticalAlign: "top", whiteSpace: "nowrap" }}>{k}</th>
                  <td style={{ fontSize: k === "Zone" ? 15 : 12, fontWeight: k === "Zone" ? 800 : 500, color: t.text, padding: "4px 0", lineHeight: 1.4 }}>{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={sub}>125m structure: {STRUCTURE[lv.structure] || "—"}.</div>
          <div style={sub}>
            <strong style={{ color: t.text }}>Fibonacci 50% / 61.8%: {lv.fibOn ? "in use" : "ignored"}.</strong>{" "}
            {lv.fibOn ? `Two ${short ? "lower highs and lower lows" : "higher highs and higher lows"} in a row.` : `${lv.steps === 1 ? "Only one step" : "No steps"} of ${short ? "lower high and lower low" : "higher high and higher low"}; needs two in a row.`}
          </div>
          {lv.fibOn && [["Last day close", lv.dayClose], ["Last 125m close", lv.blockClose]].map(([k, c]) => (c ? (
            <div key={k} style={sub}>{k} {n0(c.price)} ({day(c.date)}{k === "Last day close" ? "" : ` ${c.time}`}): {closeText(c, short)}.</div>
          ) : null))}
          <div style={sub}>Nifty {n0(lv.price)} is {lv.where === "BEFORE" ? `${n0(lv.toZone)} pts away from the zone` : lv.where === "IN" ? "inside the zone" : "past the zone, so this idea is over"}.</div>
          {lv.level !== null ? (
            <div style={sub}>
              <strong style={{ color: t.text }}>{short ? "Breakdown" : "Breakout"} {lv.confirmed ? `confirmed on ${day(lv.confirmedOn)}` : "not confirmed"}.</strong>{" "}
              {lv.confirmed ? `A 125m candle closed ${short ? "below" : "above"} ${n0(lv.level)}.` : `It needs a 125m candle to close ${short ? "below" : "above"} ${n0(lv.level)} (${day(lv.levelOn)} ${short ? "low" : "high"})${lv.dipped ? "; price went past it but did not close there" : ""}.`}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

/** Each side's watch from the latest finished close, how the session after it is going, and the paper log. */
export function latestWatch(days, savedWatch, livePrice = null, side = "SHORT", closes = null) {
  const dates = Object.keys(days).sort();
  let w = null;
  for (let i = dates.length - 1; i >= 0 && !w; i--) w = watchAt(days, dates[i], side, closes);
  if (!w) return null;
  const after = dates.filter((d) => d > w.date);
  const nextPrice = after.length === 1 && Number(livePrice) > 0 ? Number(livePrice) : after.length ? closeOf(days, after[0], closes) : null;
  const log = mergeWatch(savedWatch, watchLog(days, WATCH_FROM, closes));
  return { ...w, nextOn: after[0] || null, nextMove: nextPrice === null ? null : nextPrice - w.close, tally: tallyWatch(log)[side] };
}

// Test result per side, 2023-26 (src/swingLevels.js, watchAt).
const WATCH_TEST = {
  SHORT: "On 2023–26 the next day closed lower 58–61% of 19–26 times, against 47% on any day and 36–41% when the zone had no build-up. Three days later it was a coin flip (50–54%).",
  LONG: "On 2023–26 the next day closed higher only 50–54% of 13–14 times, about the same as any day (53%), so it gives no next-day lean. Three days later it was higher 69–71%, against 59–63% when the zone had no build-up: a 3-day lean on very few cases.",
};

function Watch({ w, t, isMobile }) {
  const short = w.side === "SHORT";
  const sub = { fontSize: isMobile ? 11.5 : 12, color: t.textSub, lineHeight: 1.5, marginTop: 4 };
  const tint = short ? "#d97706" : "#0891b2";
  const pct = (v) => `${v > 0 ? "+" : ""}${v}%`;
  const kind = short ? "short build-up" : "long build-up";
  const move = `spot ${n0(w.closeFrom)} → ${n0(w.close)}, futures OI ${w.oiPct === null ? "—" : pct(w.oiPct)}`;
  const bu = w.buildUp === null ? "futures OI missing" : `${w.buildUp ? "" : "no "}${kind} (${move})`;
  const zoneName = short ? "short zone" : "dip-buy zone";
  const extremeText = short ? "high below 78.6%" : "low above 78.6%";
  const k = w.tally;
  const way = short ? "lower" : "higher";
  return (
    <div style={{ flex: "1 1 280px", minWidth: 0, border: `1px solid ${w.on ? tint : t.border}`, borderRadius: 8, padding: isMobile ? "10px 12px" : "12px 14px" }}>
      <div style={{ fontSize: isMobile ? 12.5 : 13.5, fontWeight: 800, color: w.on ? tint : t.text }}>{short ? "Down" : "Up"} watch from the {day(w.date)} close: {w.on ? `ON, leans ${short ? "down" : "up"}` : "off"}</div>
      <div style={sub}>{w.closeSource === "OFFICIAL" ? "Official close" : "Close (last trade, official not in yet)"} {n0(w.close)}, {short ? "high" : "low"} {n0(w.extreme)}: {w.zone ? `${w.inZone ? "inside" : "not inside"} the ${zoneName} ${n0(w.zone[0])} – ${n0(w.zone[1])}${w.inZone ? `, ${extremeText}` : ` with the ${extremeText}`}` : `no ${zoneName}`}. Last {WATCH_LOOKBACK} sessions ({day(w.from)} → {day(w.date)}): {bu}.</div>
      {w.on && w.nextOn ? <div style={sub}>{day(w.nextOn)} so far: {signed(w.nextMove)} pts from that close.</div> : null}
      <div style={sub}><strong style={{ color: t.text }}>Not proven.</strong> ON needs both: a close inside the zone and a {WATCH_LOOKBACK}-session {kind}. {WATCH_TEST[w.side]}</div>
      <div style={sub}>Paper log since {day(WATCH_FROM)}: {k.flags ? `${k.flags} flag${k.flags === 1 ? "" : "s"}; next day ${way} ${k.with1} of ${k.judged1}, 3 days later ${way} ${k.with3} of ${k.judged3}` : "no flags yet"}.</div>
    </div>
  );
}
let cache = null; // { at, body } shared across remounts

export function SwingLevelsCard({ oiData, t, isDark, isMobile }) {
  const [past, setPast] = useState(cache?.body || null);
  const [failed, setFailed] = useState(false);
  const today = isoOfStamp(oiData?.timestamp);
  useEffect(() => {
    let on = true;
    const load = async () => {
      if (cache && Date.now() - cache.at < 30 * 60000) return;
      try {
        const r = await fetch("/api/swing?levels=1");
        const j = await r.json();
        if (!j?.ok || !j.days) throw new Error("no data");
        cache = { at: Date.now(), body: j };
        if (on) { setPast(j); setFailed(false); }
      } catch (e) { if (on) setFailed(true); }
    };
    load();
    const id = setInterval(load, 5 * 60000);
    return () => { on = false; clearInterval(id); };
  }, []);

  const view = useMemo(() => {
    if (!past) return null;
    try {
      const days = { ...past.days };
      if (today && !days[today]) {
        const bars = barsFromTicks(oiData?.intradayTimeline);
        if (bars.length) days[today] = bars;
      }
      const trades = mergeTrades(past.trades, findSetups(days, { from: PAPER_FROM }));
      const watch = ["SHORT", "LONG"].map((s) => { try { return latestWatch(days, past.watch, oiData?.spotPrice, s, past.closes || null); } catch (e) { return null; } }).filter(Boolean);
      return { short: currentLevels(days, "SHORT", oiData?.spotPrice), long: currentLevels(days, "LONG", oiData?.spotPrice), trades, tally: tallyTrades(trades), watch };
    } catch (e) { return null; }
  }, [past, today, oiData?.timestamp]);

  const p = { t, isDark, isMobile };
  const small = { fontSize: isMobile ? 11.5 : 12, color: t.textSub, lineHeight: 1.5 };
  return (
    <div data-testid="swing-levels" style={{ background: t.surface, border: `1px solid ${t.border}`, borderRadius: 10, padding: isMobile ? 12 : 14, marginBottom: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
        <span style={{ fontSize: isMobile ? 13 : 14, fontWeight: 800, color: t.text }}>Swing levels · Nifty spot</span>
        <span style={small}>For information, not a signal. No orders.</span>
      </div>
      {!view ? <div style={small}>{failed ? "Could not load past sessions. It tries again in a few minutes." : "Loading past sessions…"}</div> : (
        <>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}><Side lv={view.short} {...p} /><Side lv={view.long} {...p} /></div>
          {view.watch.length ? (
            <>
              <div style={{ fontSize: 12.5, fontWeight: 800, color: t.text, margin: "10px 0 4px" }}>Next-day watch (both directions)</div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>{view.watch.map((w) => <Watch key={w.side} w={w} {...p} />)}</div>
              <div style={{ ...small, marginTop: 4 }}>The two sides tested differently: the down watch leaned for the next day only, the up watch over 3 days only. Neither is proven; both are paper-logged. Built after 18 Dec, which fitted the down watch. Live closes are the official NSE close. The test used the last trade before the close; from 9 to 18 Dec the two differed by 2–81 pts. On the official 18 Dec close (25,729) the close was below the zone, so the down watch would have been off that day.</div>
            </>
          ) : null}
          <div style={{ ...small, marginTop: 10 }}>
            <strong style={{ color: t.text }}>Not proven.</strong> On 2023–26 data, the short made about +38 pts a trade over only 26 trades, and about 3 in 4 hit the stop. The dip buy lost about 34 pts a trade. The tests below used 2-hour blocks (09:15–11:15, 11:15–13:15, 13:15–15:30), because 5-minute history only starts in Dec 2025. Over that last year, the blocks and 125m candles gave the same swing points bar one.
          </div>
          <div style={{ ...small, marginTop: 6 }}>
            <strong style={{ color: t.text }}>Closes past 50% / 61.8%: not proven either.</strong> Tested on 2023–26, after a breakdown. A day close above 50% broke the fall's top first 75% of the time, but a random walk from the same spot gives 65%, and in 2025–26 it was 57%. So a close above 50% does not confirm a bigger up move. When price touched 50% and no day closed above it, the top broke first only 10% of the time against 46% by chance, so the fall more often went on. That is only 13 cases. A close above 61.8% did no better than chance. After a breakout (the dip-buy side) nothing beat chance either way. With only one step, or in a range, a pullback to 50% more often ran on through the start of the move than chance would give. After two steps in a row, the move went on past its earlier extreme first in 80% of falls and 60% of rises against 50% by chance. That is only 5 cases each, about one or two a year, so it is a lead, not proof. That is why the levels show as ignored without two steps.
          </div>
          <div style={{ fontSize: 12.5, fontWeight: 800, color: t.text, margin: "10px 0 2px" }}>Paper test since {day(PAPER_FROM)}</div>
          <div style={small}>
            {[["SHORT", "Short on rise"], ["LONG", "Buy on dip"]].map(([k, l]) => {
              const s = view.tally[k];
              return <div key={k}>{l}: {s.trades ? `${s.trades} finished, ${s.wins} won, ${signed(s.total)} pts in total (${signed(s.avg)} each)${s.tooFew ? `. Too few to judge, needs ${PAPER_MIN_SAMPLE}` : ""}.` : "no finished trades yet."}</div>;
            })}
            <div>Only breaks confirmed by a 125m close count. Nifty points after 6 pts of cost, not option rupees.</div>
          </div>
          {pcrSummary(view.trades).length ? (
            <div style={{ ...small, marginTop: 6 }}>
              <div style={{ fontWeight: 700, color: t.text }}>PCR during zone visits (highest for shorts, lowest for longs)</div>
              {pcrSummary(view.trades).map((r) => <div key={r.side + r.how}>{r.side === "SHORT" ? "Short" : "Long"}, {HOW[r.how]}: {p2(r.min)}{r.max !== r.min ? ` – ${p2(r.max)}` : ""} ({r.n})</div>)}
              <div>Recorded, not a rule. Needs many visits before any range means something.</div>
            </div>
          ) : null}
          {view.trades.length ? (
            <div style={{ overflowX: "auto", marginTop: 6 }}>
              <table style={{ width: "100%", minWidth: 720, borderCollapse: "collapse", fontSize: 12, color: t.text }}>
                <thead><tr>{["Break", "Status", "Entry", "Stop", "Target", "Futures OI", "PCR touch → peak → end", "Points"].map((h) => <th key={h} style={{ textAlign: "left", padding: "5px 10px 5px 0", color: t.textMuted, fontSize: 11, whiteSpace: "nowrap" }}>{h}</th>)}</tr></thead>
                <tbody>
                  {view.trades.slice(-10).reverse().map((x) => (
                    <tr key={x.id} style={{ borderTop: `1px solid ${t.border}` }}>
                      {[`${day(x.brokeOn)} ${x.side === "SHORT" ? "below" : "above"} ${n0(x.level)}`, STATE[x.state] || x.state, n0(x.entry), n0(x.stop), n0(x.target),
                        x.oiPct === null ? "—" : `${x.oiPct > 0 ? "+" : ""}${x.oiPct}%`, pcrText(x), x.pts === null ? "—" : signed(x.pts)].map((v, i) => <td key={i} style={{ padding: "6px 10px 6px 0", verticalAlign: "top" }}>{v}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
