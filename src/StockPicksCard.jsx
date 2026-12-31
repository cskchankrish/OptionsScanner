/**
 * The first stock names of the 14:45 list, on top of the Top tab (owner, 30-Dec-2026): two for calls and two for puts, with a
 * third in reserve on each side, and how the last list did. Data and checks: src/stockPicks.js. Display only.
 */
import { useEffect, useState } from "react";
import { liveFor, minutesOf, newListExpected, picksState, pricesExpected, settling } from "./stockPicks.js";

const SIDES = {
  CE: { icon: "📈", plan: "if it breaks out", level: "Buy Above", color: "#16a34a", daily: "down", fits: "good", ours: "above", wrong: "below" },
  PE: { icon: "📉", plan: "if it breaks down", level: "Sell Below", color: "#ef4444", daily: "up", fits: "caution", ours: "below", wrong: "above" },
};
const NIFTY_WORD = { good: "strong", mixed: "mixed", caution: "weak" };
const RESERVE = 2; // names from this place on are the reserve

const day = (iso, opts) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC", ...opts }).replace(",", "");
const dayMonth = (iso) => day(iso, { day: "numeric", month: "short" });
const weekday = (iso) => day(iso, { weekday: "short", day: "numeric", month: "short" });
const price = (v) => v.toLocaleString("en-IN", v >= 1000 ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const exact = (v) => v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); // levels to act on
const premium = (v) => v.toLocaleString("en-IN", { maximumFractionDigits: 2 });
const rupees = (v) => `₹${Math.round(Math.abs(v)).toLocaleString("en-IN")}`;
const gain = (v) => `${v < 0 ? "−" : v > 0 ? "+" : ""}${rupees(v)}`;

/** How long to hold, and where the idea is wrong. Lists from before 31-Dec-2026 have neither. */
function Plan({ x: listed, now, side, next, t }) {
  const x = { ...listed, negation: now?.negation ?? listed.negation, until: listed.until ?? now?.until };
  if (!x.until || !x.negation) return null;
  const s = SIDES[side];
  return (
    <div style={{ fontSize: 12, color: t.text, marginTop: 4, lineHeight: 1.5 }}>
      <div>⛔ Negation: stock {s.wrong} <b>{exact(x.negation)}</b>{now?.own ? " (your level)" : ""}</div>
      {now?.stay === "wrong" ? null : now?.own ? <div>⏳ Hold until it closes {s.wrong} that</div> : <div>⏳ Hold until <b>{weekday(next)}, 15:15</b>. If the stock is {s.ours} {exact(x.price)} then, it can stay, at most until {weekday(x.until)}</div>}
    </div>
  );
}

const GOOD = "#16a34a", BAD = "#ef4444", CARE = "#d97706";
const made = (x) => (x.now === null ? null : (x.now - x.was) * x.lot);
const tone = (v) => (v > 0 ? GOOD : v < 0 ? BAD : undefined);

const on = (iso) => (iso ? ` on ${dayMonth(iso)}` : ""); // only when it was not that day

/** How a name stands during the session: the same rules as at 15:15, said for now. */
export function nowWords(x) {
  const s = SIDES[x.side];
  const own = x.own ? "your level" : "negation";
  if (x.stay === "wrong") return { text: `${own} ${exact(x.negation)} crossed${x.crossed ? ` at ${x.crossed}${on(x.crossed_on)}` : ""}: out`, color: BAD };
  if (x.stay === "out") return { text: `against you: out at 15:15 unless the stock is ${s.ours} ${exact(x.price)}`, color: CARE };
  if (x.own && x.stay === "over") return { text: "the option ends today: out", color: CARE };
  if (x.own && x.stay) return { text: `hold: the stock has not closed ${s.wrong} ${exact(x.negation)} (your level)`, color: GOOD };
  if (x.stay === "over") return { text: "on your side, last day: out at 15:15", color: GOOD };
  if (x.stay === "run") return { text: `on your side: can stay if it is ${s.ours} ${exact(x.price)} at 15:15`, color: GOOD };
  return { text: "price not read", color: CARE };
}

function Now({ x, at, late, t }) {
  const words = nowWords(x);
  const rs = made(x);
  return (
    <div style={{ margin: "6px 0 2px", padding: "6px 9px", borderLeft: `3px solid ${words.color}`, borderRadius: 6, background: t.surface, fontSize: 12, color: t.text, lineHeight: 1.5 }}>
      <div>
        <b>{at}</b>{late ? <span style={{ color: CARE }}> (late)</span> : null}
        {x.stock !== null && <> · stock <b>{exact(x.stock)}</b></>}
        {" · "}{x.side} {x.now === null ? ((x.unread || []).includes("option") ? "not read" : "no trade yet") : <b>{premium(x.now)}</b>}
        {x.traded && minutesOf(at) - minutesOf(x.traded) > 15 ? <span style={{ color: CARE }}> (last traded {x.traded})</span> : null}
        {rs !== null && <b style={{ color: tone(rs) }}> {gain(rs)} a lot</b>}
      </div>
      <b style={{ color: words.color }}>{words.text}</b>
    </div>
  );
}

const DEARER = { CE: "calls", PE: "puts" };
const share = (v) => `${v.toFixed(1)}%`;

/** On a pick: the calls or the puts of this stock are clearly dearer. */
export function dearWords(dear, side) {
  if (!dear) return null;
  const what = `${DEARER[dear.side]} ${share(dear.pct)} dearer (₹${premium(dear.rs)} a share)${dear.since ? ` since ${dayMonth(dear.since)}` : ""}`;
  return dear.side === side ? { text: `⚖️ ${what}: on its side`, color: GOOD } : { text: `⚖️ ${what}: against it`, color: CARE };
}

/** Which of all F&O stocks had clearly dearer calls or puts when the list was made, since when, and the level to watch; new ones first. */
function Dearer({ dear, day: listed, t }) {
  if (!dear) return null;
  return (
    <div style={{ marginTop: 10, fontSize: 12, color: t.textSub, lineHeight: 1.6 }}>
      <b style={{ color: t.text }}>⚖️ Calls or puts dearer</b> ({dear.of} F&O stocks, {dayMonth(listed)}, {dear.at})
      {["PE", "CE"].map((side) => (
        <div key={side}>
          <b style={{ color: SIDES[side].color }}>{SIDES[side].icon} {side === "PE" ? "Puts" : "Calls"}</b>{dear[side].length ? "" : " none"}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(min(290px,100%),1fr))", gap: "0 14px" }}>
            {dear[side].map((x) => (
              <span key={x.sym} title={`₹${premium(x.rs)} a share`}>
                {x.since === listed ? "🆕 " : ""}<b style={{ color: t.text }}>{x.sym}</b> {share(x.pct)}
                {x.since && x.since !== listed ? `, since ${dayMonth(x.since)}` : ""}
                {x.level ? <> · {side === "PE" ? "breakdown below" : "breakout above"} <b style={{ color: t.text }}>{exact(x.level)}</b></> : null}
              </span>
            ))}
            {dear.more[side] ? <span>and {dear.more[side]} more</span> : null}
          </div>
        </div>
      ))}
      <div style={{ fontSize: 11 }}>In % of the share price. 🆕 not there the day before. Level: lowest or highest price of 20 days. A coming dividend also makes puts dearer.</div>
    </div>
  );
}

/** Does a name of today's list still pass at 15:15? */
export function checkWords(check, side, sym) {
  const x = check?.[side].find((y) => y.sym === sym);
  if (!x) return null;
  if (x.ok === null) return { text: `🔎 ${check.at}: could not be checked`, color: CARE };
  return x.ok ? { text: `🔎 ${check.at}: still passes`, color: GOOD } : { text: `🔎 ${check.at}: no longer passes (${x.why})`, color: BAD };
}

function Name({ x, side, place, next, now, live, check, t }) {
  const s = SIDES[side];
  const reserve = place >= RESERVE;
  const [expiryDay, expiryMonth, strike] = x.option.split(" ");
  const dear = dearWords(x.dear, side);
  const again = checkWords(check, side, x.sym);
  const why = [...x.more, x.watched ? `on watch ${dayMonth(x.watched)}` : null].filter(Boolean).join(", ");
  return (
    <div style={{ borderTop: `1px solid ${t.border}`, padding: reserve ? "7px 0 2px" : "9px 0", opacity: reserve ? 0.8 : 1 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
        <span>
          <span style={{ color: t.textSub, fontSize: 11, fontWeight: 700 }}>{reserve ? "Reserve" : `${place + 1}.`} </span>
          <b style={{ fontFamily: "monospace", fontSize: reserve ? 13 : 16, color: t.text }}>{x.sym}</b>
          <span style={{ color: t.textSub, fontSize: 12 }}> {price(x.price)}</span>
        </span>
        <b style={{ color: s.color, fontSize: reserve ? 12 : 14, whiteSpace: "nowrap" }}>{s.level} {price(x.level)}</b>
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap", marginTop: 2, fontSize: reserve ? 12 : 13, color: t.text }}>
        <span><b>{strike} {side}</b> <span style={{ color: t.textSub }}>{Number(expiryDay)} {expiryMonth}</span> at <b>{premium(x.premium)}</b></span>
        <span style={{ whiteSpace: "nowrap" }}>a lot <b>{rupees(x.premium * x.lot)}</b></span>
      </div>
      {again && <div style={{ fontSize: 12, fontWeight: 700, color: again.color, marginTop: 3 }}>{again.text}</div>}
      {dear && <div style={{ fontSize: 12, fontWeight: 700, color: dear.color, marginTop: 3 }}>{dear.text}</div>}
      {now && <Now x={now} at={live.at} late={live.late} t={t} />}
      <Plan x={x} now={now} side={side} next={next} t={t} />
      {!reserve && (
        <div style={{ fontSize: 11, color: t.textSub, marginTop: 3, lineHeight: 1.45 }}>
          <b>{x.why.join(" + ")}</b>{why ? `: ${why}` : ""}
        </div>
      )}
      {x.against && (
        <div style={{ fontSize: 11, color: "#d97706", marginTop: 2 }}>⚠️ daily MACD {s.daily} since {dayMonth(x.against)}: be quick</div>
      )}
    </div>
  );
}

function Side({ side, names, word, day: listed, next, live, check, t }) {
  const s = SIDES[side];
  return (
    <div style={{ border: `1px solid ${t.border}`, borderTop: `3px solid ${s.color}`, borderRadius: 10, padding: "9px 12px 6px", background: t.surface2, minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginBottom: 7 }}>
        <b style={{ color: s.color, fontSize: 14 }}>{s.icon} {side}</b>
        <span style={{ color: t.textSub, fontSize: 11 }}>{s.plan}</span>
        {word === s.fits && <span style={{ marginLeft: "auto", fontSize: 11, fontWeight: 700, color: t.textSub }}>with NIFTY</span>}
      </div>
      {names.length ? names.map((x, i) => <Name key={x.sym} x={x} side={side} place={i} next={next} live={live} check={check} now={live?.of(listed, side, x.sym)} t={t} />)
        : <div style={{ borderTop: `1px solid ${t.border}`, padding: "10px 0", fontSize: 12, color: t.textSub }}>No stock passed for {side}.</div>}
    </div>
  );
}

/** What to do with a name of an earlier list now. */
function stayWords(x) {
  if (!x.stay) return null;
  const s = SIDES[x.side];
  if (x.stay === "out") return { text: `out: stock not ${s.ours} ${exact(x.price)}`, color: "#ef4444" };
  if (x.stay === "wrong") return { text: `out: went ${s.wrong} its negation ${exact(x.negation)}`, color: "#ef4444" };
  if (x.own && x.stay === "run") return { text: `hold until the stock closes ${s.wrong} ${exact(x.negation)} (your level)`, color: "#16a34a" };
  if (x.stay === "over") return { text: "out: its time is up", color: "#d97706" };
  return { text: `can stay until ${weekday(x.until)} while the stock is ${s.ours} ${exact(x.price)}${x.negation ? `, negation ${exact(x.negation)}` : ""}`, color: "#16a34a" };
}

function Followed({ x: kept, withDay, live, settled, t }) {
  const now = live?.of(kept.day, kept.side, kept.sym);
  const x = now || kept;
  const rs = made(x);
  const unread = x.unread || []; // what the server could not read: say so, not "no trade" or "no break"
  const stay = now ? nowWords(now) : settled !== "OPEN" || !x.stay ? stayWords(x) : nowWords(x);
  return (
    <div style={{ display: "flex", gap: "0 8px", flexWrap: "wrap" }}>
      <span style={{ color: SIDES[x.side].color, fontWeight: 700 }}>{x.sym} {x.option.split(" ").slice(2).join(" ")}</span>
      {withDay && <span>of {dayMonth(x.day)}</span>}
      <span>{premium(x.was)} → {rs !== null ? premium(x.now) : unread.includes("option") ? "not read" : "no trade"}</span>
      {rs !== null && <b style={{ color: tone(rs) || t.textSub }}>{gain(rs)}</b>}
      {now && <span>{live.at}{now.stock !== null ? `, stock ${exact(now.stock)}` : ""}</span>}
      {!withDay && !now && <span style={{ color: t.textSub }}>{x.broke ? `broke at ${x.broke}${on(x.broke_on)}` : unread.includes("stock") ? "" : "no break"}</span>}
      {stay && <b style={{ color: stay.color }}>{stay.text}</b>}
    </div>
  );
}

function LastList({ last, runs, result, live, settled, at, t }) {
  const totals = ["CE", "PE"].filter((side) => result?.[side]?.n)
    .map((side) => `${side} ${result[side].won} of ${result[side].n} gained, ${gain(result[side].rupees)}`).join(" · ");
  if (!last?.rows.length && !runs?.length && !totals) return null;
  return (
    <div style={{ marginTop: 10, fontSize: 12, color: t.textSub, lineHeight: 1.6 }}>
      {settled === "MISSED" && <div style={{ color: CARE, fontWeight: 700 }}>The prices of 15:15 did not come. These are of {at}.</div>}
      {last?.rows.length ? (
        <>
          <b style={{ color: t.text }}>The list of {dayMonth(last.day)}, a day later</b>
          {last.rows.map((x) => <Followed key={`${x.side}${x.sym}`} x={x} live={live} settled={settled} t={t} />)}
        </>
      ) : null}
      {runs?.length ? (
        <>
          <b style={{ color: t.text }}>Older names that were still running</b>
          {runs.map((x) => <Followed key={`${x.day}${x.side}${x.sym}`} x={x} withDay live={live} settled={settled} t={t} />)}
        </>
      ) : null}
      {totals ? <div><b style={{ color: t.text }}>First two of every list so far:</b> {totals} <span style={{ color: t.textSub }}>(one lot each from the list to 15:15 the next day, before charges{settled === "DONE" ? "" : `; the last list with prices of ${at}`})</span></div> : null}
    </div>
  );
}

export function StockPicksView({ picks, live: prices = null, nowMs, t }) {
  const live = liveFor(picks, prices, nowMs);
  const state = picksState(picks, nowMs);
  const { nifty } = picks;
  const order = nifty.word === "caution" ? ["PE", "CE"] : ["CE", "PE"];
  return (
    <section aria-label="Stock picks of the day" style={{ margin: "12px 14px 0", background: t.surface, border: `1.5px solid ${t.border}`, borderRadius: 12, padding: "12px 14px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
        <b style={{ fontSize: 16, color: t.text }}>🎯 Stock picks for {weekday(picks.next)}</b>
        <span style={{ fontSize: 11, color: t.textSub }}>list of {dayMonth(picks.day)}, {picks.at}</span>
      </div>
      {state !== "CURRENT" && (
        <div style={{ fontSize: 12, fontWeight: 700, color: "#d97706", marginTop: 4 }}>
          {state === "WAITING" ? "Today's list is not here yet. This is the last one." : `This list is over: it was for ${weekday(picks.next)}.`}
        </div>
      )}
      <div style={{ fontSize: 12, color: t.textSub, margin: "4px 0 10px", lineHeight: 1.5 }}>
        NIFTY {price(nifty.close)} ({nifty.change < 0 ? "−" : "+"}{Math.abs(nifty.change).toFixed(1)}%) looked <b style={{ color: t.text }}>{NIFTY_WORD[nifty.word]}</b>
        {nifty.against.length ? `: ${nifty.against.join(" · ")}` : ""}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(300px,100%),1fr))", gap: 10, alignItems: "start" }}>
        {order.map((side) => <Side key={side} side={side} names={picks[side]} word={nifty.word} day={picks.day} next={picks.next} live={live} check={picks.check} t={t} />)}
      </div>
      <Dearer dear={picks.dear} day={picks.day} t={t} />
      <LastList last={picks.last} runs={picks.runs} result={picks.result} live={live} settled={settling(picks, nowMs)} at={picks.at} t={t} />
    </section>
  );
}

/** Reads the list while the tab is open: once a minute when there is none yet, a new one is due or its prices change, otherwise every
 *  quarter of an hour. */
export function StockPicksCard({ active, t }) {
  const [picks, setPicks] = useState(null);
  const [live, setLive] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    let alive = true;
    let latest = null;
    let askedAt = 0;
    const load = async () => {
      askedAt = Date.now();
      try {
        const res = await fetch("/api/nifty-oi?stockPicks=1");
        const body = await res.json();
        if (alive && body?.success && body.picks) { latest = body.picks; setPicks(body.picks); setLive(body.live || null); }
      } catch (e) { /* the list shown stays */ }
    };
    setNowMs(Date.now());
    load();
    const id = setInterval(() => {
      const at = Date.now();
      setNowMs(at);
      if (document.visibilityState !== "hidden" && at - askedAt >= (!latest || newListExpected(latest, at) || pricesExpected(at) ? 55000 : 900000)) load();
    }, 20000);
    return () => { alive = false; clearInterval(id); };
  }, [active]);
  return picks ? <StockPicksView picks={picks} live={live} nowMs={nowMs} t={t} /> : null;
}
