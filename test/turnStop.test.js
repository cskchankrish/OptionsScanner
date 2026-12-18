/**
 * Turn stops (owner 1-Dec-2026): LIKELY_TURN / CONFIRMED readings carry a stop just beyond the swing
 * extreme the turn is measured from (extreme ∓ 10 pts), flagged "wide" beyond 120 pts; the Telegram
 * alert, the panel and the scorecard show it, and the scorecard measures it (stop vs 2R, result in R).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

for (const k of ["TURN_NOISE_PCT", "TURN_OI_NOISE_PCT", "TURN_OPTIONS_MIN_NET", "REVERSAL_MIN_MOVE_PCT", "REVERSAL_MIN_OI_PCT", "REVERSAL_MIN_ELAPSED_MIN", "TURN_STOP_BUFFER_PTS", "TURN_STOP_WIDE_PTS"]) delete process.env[k];

const tt = await import("../src/turnTracker.js");
const sc = await import("../src/scorecard.js");

const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
/** Gap-free series through the given points (same shape as test/turnTracker12Nov.test.js). */
function walk(points) {
  let out = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const seg = [];
    for (let m = a.m; m <= b.m; m++) {
      const f = (m - a.m) / (b.m - a.m);
      const v = (k) => a[k] + (b[k] - a[k]) * f;
      const put = Math.round(v("put"));
      const call = Math.round(v("call"));
      seg.push({ time: hm(m), minutes: m, futPrice: Number(v("fut").toFixed(2)), spot: Number((v("fut") - 40).toFixed(2)), futCombinedOI: Math.round(v("oi")), putWriting: put, callWriting: call, netDiff: put - call, isLiveTick: true });
    }
    out = out.concat(i === 1 ? seg : seg.slice(1));
  }
  return out;
}
const P = (m, fut, oi, put, call) => ({ m, fut, oi, put, call });
// High at 10:00 (25000), call writing, price off the high: EARLY 10:15, LIKELY TURN 10:25, CONFIRMED 10:40.
const BEAR = walk([P(600, 25000, 200000, 300000, 300000), P(615, 24990, 200100, 300000, 330000), P(625, 24950, 200500, 300000, 345000), P(640, 24900, 201200, 300000, 380000)]);

// ─────────────────────────────────────────────────────────────────────────────
test("turnStopFor: extreme ∓ buffer, distance from the price, wide flag, basis text", () => {
  const b = tt.turnStopFor({ side: "BULLISH", extremePrice: 25155.4, extremeTime: "09:16", price: 25200 });
  assert.deepEqual(b, { level: 25145.4, bufferPts: 10, distancePts: 54.6, distancePct: 0.217, wide: false, widePts: 120, basis: "10 pts below the 09:16 low 25155.4" });
  const s = tt.turnStopFor({ side: "BEARISH", extremePrice: 25998, extremeTime: "09:16", price: 25851 });
  assert.deepEqual([s.level, s.distancePts, s.wide, s.basis], [26008, 157, true, "10 pts above the 09:16 high 25998"]);
  const zero = tt.turnStopFor({ side: "BULLISH", extremePrice: 25000, price: 25060, cfg: tt.getTurnConfig({ TURN_STOP_BUFFER_PTS: "0" }) });
  assert.deepEqual([zero.level, zero.basis], [25000, "at the low 25000"]);
  assert.equal(tt.turnStopFor({ side: "BULLISH", extremePrice: 25000, price: 25105, cfg: tt.getTurnConfig({ TURN_STOP_WIDE_PTS: "100" }) }).wide, true, "115 pts > 100");
  // Unusable inputs, or a price already beyond the stop: no stop.
  for (const bad of [{ side: "UP", extremePrice: 1, price: 2 }, { side: "BULLISH", extremePrice: 0, price: 25000 }, { side: "BULLISH", extremePrice: 25000, price: null }, { side: "BULLISH", extremePrice: 25000, price: 24985 }]) {
    assert.equal(tt.turnStopFor(bad), null, JSON.stringify(bad));
  }
  assert.equal(tt.stopLine(b), "Stop 25145.4 (10 pts below the 09:16 low 25155.4; 54.6 pts / 0.217% away)");
  assert.match(tt.stopLine(s), /⚠️ wide: more than 120 pts/);
  assert.equal(tt.stopLine(null), "");
});

test("tracker: the stop appears at LIKELY TURN and CONFIRMED (same extreme), never at EARLY or NO TURN", () => {
  const at = (m) => tt.computeTurnTracker({ timeline: BEAR, nowMins: m });
  assert.equal(at(605).stop, null);
  assert.equal(at(615).stage, "EARLY");
  assert.equal(at(615).stop, null);
  const likely = at(625);
  assert.equal(likely.stage, "LIKELY_TURN");
  assert.deepEqual([likely.stop.level, likely.stop.distancePts, likely.stop.wide], [25010, 60, false]);
  assert.match(likely.message, /Stop 25010 \(10 pts above the 10:00 high 25000; 60 pts \/ 0\.24% away\)\. Information only/);
  const conf = at(640);
  assert.equal(conf.stage, "CONFIRMED");
  assert.deepEqual([conf.stop.level, conf.stop.distancePts], [25010, 110], "the invalidation level stays the extreme's");
});

test("Telegram: the alert carries the stop, and a wide stop is called out", async () => {
  const sent = [];
  const store = {};
  const deps = {
    get: async (k) => store[k] ?? null,
    set: async (k, v) => { store[k] = v; return true; },
    setNx: async (k, v) => (k in store ? false : ((store[k] = v), true)),
    del: async (k) => { delete store[k]; return 1; },
    send: async (t) => { sent.push(t); return true; },
  };
  const likely = tt.computeTurnTracker({ timeline: BEAR, nowMins: 625 });
  assert.equal((await tt.dispatchTurnAlert({ tracker: likely, istDateStr: "2026-12-02", deps })).sent, true);
  assert.match(sent[0], /• \*Stop \(turn invalidated\):\* `25010` \(NIFTY futures\) — 10 pts above the 10:00 high 25000 · 60 pts \(0\.24%\) from `24950`/);
  assert.doesNotMatch(sent[0], /Wide stop/);
  assert.match(sent[0], /Information only — not a trade signal/);
  // Same reading with a 50-pt wide threshold: flagged.
  const tight = tt.computeTurnTracker({ timeline: BEAR, nowMins: 625, config: tt.getTurnConfig({ TURN_STOP_WIDE_PTS: "50" }) });
  const sent2 = [];
  await tt.dispatchTurnAlert({ tracker: tight, istDateStr: "2026-12-03", deps: { ...deps, send: async (t) => { sent2.push(t); return true; } } });
  assert.match(sent2[0], /⚠️ \*Wide stop:\* more than 50 pts — the turn fired far from its extreme/);
});

test("scorecard: TURN events record the stop shown at that reading", () => {
  const likely = tt.computeTurnTracker({ timeline: BEAR, nowMins: 625 });
  const reading = { t: 0, minutes: 625, futPrice: 24950, spot: 24910, dq: { state: "OK", coveragePct: 100 }, turn: likely };
  const { events } = sc.captureEvents(null, reading);
  const ev = events.find((e) => e.section === "TURN");
  assert.equal(ev.type, "LIKELY_TURN");
  assert.deepEqual(ev.data.stop, { level: 25010, bufferPts: 10, distancePts: 60, wide: false });
  // EARLY carries none.
  const early = sc.captureEvents(null, { ...reading, minutes: 615, turn: tt.computeTurnTracker({ timeline: BEAR, nowMins: 615 }) }).events.find((e) => e.section === "TURN");
  assert.equal(early.data.stop, undefined);
});

// ── measurement ──
/** A minute series from 09:15 with futures f(m); OI/volume filled. */
const series = (f, to = 938) => {
  const m = [];
  for (let x = 555; x <= to; x++) m.push(x);
  return { m, f: m.map(f), o: m.map(() => 2e5), v: m.map((x) => 1e6 + x * 100), s: m.map((x) => f(x) - 100) };
};
const bullEvent = (extra = {}) => ({ id: "TURN:LIKELY_TURN:600:BULLISH:590", section: "TURN", type: "LIKELY_TURN", direction: "BULLISH", minutes: 600, time: "10:00", futPrice: 25100, data: { stop: { level: 25050, bufferPts: 10, distancePts: 50, wide: false } }, ...extra });

test("measureTurnStop: 2R before the stop, then held to 15:25 (R and points)", () => {
  // up to 25210 (+2.2R) by 11:00, then back to 25150 at 15:25.
  const s = series((x) => (x <= 600 ? 25100 : x <= 660 ? 25100 + ((x - 600) * 110) / 60 : 25210 - ((x - 660) * 60) / 265));
  const r = sc.measureTurnStop(bullEvent(), s);
  assert.equal(r.status, "OK");
  assert.deepEqual([r.stopped, r.exitHow, r.exitAt, r.firstTouch1R, r.firstTouch2R, r.riskPts], [false, "TIME", "15:25", "TARGET", "TARGET", 50]);
  assert.equal(r.exitPts, 50);
  assert.equal(r.exitR, 1);
  assert.equal(r.mfeR, 2.2);
});

test("measureTurnStop: the stop is hit (filled at the tick, gaps cost the gap); bearish mirror; open; no stop", () => {
  // Gaps from 25070 straight to 25040 (10 pts through the 25050 stop) at 10:30.
  const s = series((x) => (x < 630 ? 25070 : 25040));
  const r = sc.measureTurnStop(bullEvent(), s);
  assert.deepEqual([r.stopped, r.exitHow, r.exitAt, r.exitPts, r.exitR, r.firstTouch2R], [true, "STOP", "10:30", -60, -1.2, "STOP"]);
  // Bearish mirror: stop above, price rises through it.
  const bear = { ...bullEvent(), direction: "BEARISH", data: { stop: { level: 25150, bufferPts: 10, distancePts: 50, wide: false } } };
  const rb = sc.measureTurnStop(bear, series((x) => (x < 620 ? 25080 : 25160)));
  assert.deepEqual([rb.stopped, rb.exitPts, rb.exitR], [true, -60, -1.2]);
  // Session not over yet (series ends 12:00): OPEN, not judged. Also at 15:21 on a live day (review:
  // it used to be closed early as "held to 15:21").
  assert.equal(sc.measureTurnStop(bullEvent(), series(() => 25120, 720)).status, "OPEN");
  assert.equal(sc.measureTurnStop(bullEvent(), series(() => 25120, 921)).status, "OPEN");
  const at1525 = sc.measureTurnStop(bullEvent(), series(() => 25120, 925));
  assert.deepEqual([at1525.status, at1525.exitAt], ["OK", "15:25"]);
  // Near-miss: 0.996R is not 1R (exact comparison; the displayed mfeR rounds to 1).
  const near = sc.measureTurnStop(bullEvent(), series((x) => (x <= 600 ? 25100 : x === 601 ? 25149.8 : 25040)));
  assert.deepEqual([near.firstTouch1R, near.mfeR, near.stopped], ["STOP", 1, true]);
  // Stop on the wrong side, no price, late event, no stop.
  assert.equal(sc.measureTurnStop({ ...bullEvent(), data: { stop: { level: 25150 } } }, s).status, "UNMEASURABLE");
  assert.equal(sc.measureTurnStop({ ...bullEvent(), futPrice: null }, s).status, "UNMEASURABLE");
  assert.equal(sc.measureTurnStop({ ...bullEvent(), minutes: 926 }, s).status, "UNMEASURABLE");
  assert.equal(sc.measureTurnStop({ ...bullEvent(), data: {} }, s).status, "NO_STOP");
  // A data gap inside the window is UNMEASURABLE (never judged on missing minutes).
  const gappy = series(() => 25120);
  const keep = gappy.m.map((x) => x < 640 || x > 700);
  for (const k of Object.keys(gappy)) gappy[k] = gappy[k].filter((_, i) => keep[i]);
  assert.equal(sc.measureTurnStop(bullEvent(), gappy).status, "UNMEASURABLE");
});

test("measureEvent: the stop is measured alongside the directional hit; TURN events without a stop are unchanged", () => {
  const s = series((x) => (x <= 600 ? 25100 : 25100 + Math.min(120, x - 600)));
  const withStop = sc.measureEvent(bullEvent(), s);
  assert.equal(withStop.stop.status, "OK");
  const noStop = sc.measureEvent(bullEvent({ data: {} }), s);
  assert.equal(noStop.stop, undefined, "stored outcomes of pre-stop events stay byte-identical");
  const { stop, ...rest } = withStop;
  assert.deepEqual(rest, noStop, "the directional measurement itself does not change");
});

test("aggregate: the TURN section summarises stops per stage; CSV carries it", () => {
  const s = series((x) => (x <= 600 ? 25100 : x <= 660 ? 25100 + ((x - 600) * 110) / 60 : 25210 - ((x - 660) * 60) / 265));
  const evA = bullEvent();
  const evB = { ...bullEvent(), id: "TURN:LIKELY_TURN:700:BULLISH:690", minutes: 700, time: "11:40", futPrice: 25180, data: { stop: { level: 25160, bufferPts: 10, distancePts: 20, wide: false } } };
  const evC = { ...bullEvent(), id: "TURN:EARLY:600:BULLISH:590", type: "EARLY", data: {} };
  const day = { date: "2026-12-02", events: [evA, evB, evC], outcomes: Object.fromEntries([evA, evB, evC].map((e) => [e.id, sc.measureEvent(e, s)])), series: s };
  const agg = sc.aggregate([day]).sections.TURN;
  const st = agg.stopSummary.LIKELY_TURN;
  // evB (entry 25180, stop 25160, R = 20): its first tick (~25200.6) is already +1R, then the slide to
  // 25150 by 15:25 takes the stop — so 1R came before the stop for both, 2R only for evA.
  assert.deepEqual([st.events, st.measured, st.stopped, st.twoRBeforeStop, st.oneRBeforeStop, st.wide, st.open], [2, 2, 1, 1, 2, 0, 0]);
  assert.equal(day.outcomes[evB.id].stop.stopped, true);
  assert.equal(st.meanExitR, Math.round(((1 + day.outcomes[evB.id].stop.exitR) / 2) * 100) / 100);
  assert.equal(st.tooFewToJudge, true);
  assert.deepEqual(agg.stopSummary.CONFIRMED, { events: 0, measured: 0, open: 0, stopped: 0, twoRBeforeStop: 0, oneRBeforeStop: 0, wide: 0, meanExitR: null, meanExitPts: null, meanRiskPts: null, tooFewToJudge: true });
  // CSV: a separate block with its own header (never under the stats columns); absent without stops.
  const csv = sc.aggregateToCsv(sc.aggregate([day]));
  const lines = csv.split("\n");
  const hdr = lines.indexOf("section,stage_with_stop,events,measured,open,stopped,twoR_before_stop,oneR_before_stop,wide,mean_exit_R,mean_exit_pts,mean_risk_pts,tooFewToJudge");
  assert.ok(hdr > 0 && lines[hdr - 1] === "", "blank line then the stop header");
  assert.match(lines[hdr + 1], /^TURN,LIKELY_TURN,2,2,0,1,1,2,0,/);
  assert.equal(lines.length, hdr + 2, "CONFIRMED has no stop events: no row");
  assert.doesNotMatch(lines.slice(0, hdr).join("\n"), /stop:/);
  const noStops = sc.aggregateToCsv(sc.aggregate([{ ...day, events: [evC], outcomes: { [evC.id]: day.outcomes[evC.id] } }]));
  assert.doesNotMatch(noStops, /stage_with_stop/);
});

test("19-Nov-2026 (real data): the 09:21 turn is stopped at 09:25 (−1.04R); the 09:39 re-entry from the new low runs to +4.45R", () => {
  const fx = JSON.parse(fs.readFileSync(new URL("./fixtures/turn-likely-2026-11-19.json", import.meta.url), "utf8"));
  const cfg = tt.getTurnConfig({});
  const out = fx.events.map((e) => {
    const stop = tt.turnStopFor({ side: e.direction, extremePrice: e.data.extreme.price, extremeTime: e.data.extreme.time, price: e.futPrice, cfg });
    const ev = { ...e, data: { ...e.data, stop: { level: stop.level, bufferPts: stop.bufferPts, distancePts: stop.distancePts, wide: stop.wide } } };
    return [e.time, stop.level, sc.measureTurnStop(ev, fx.series)];
  });
  const [a, b, c] = out;
  assert.deepEqual([a[0], a[1], a[2].exitHow, a[2].exitAt, a[2].exitR, a[2].firstTouch2R], ["09:21", 25145.4, "STOP", "09:25", -1.04, "STOP"]);
  assert.deepEqual([b[0], b[1], b[2].exitHow, b[2].exitR, b[2].firstTouch2R], ["09:39", 25090.1, "TIME", 4.45, "TARGET"]);
  assert.deepEqual([c[0], c[1], c[2].exitHow, c[2].exitR], ["09:42", 25095, "TIME", 3.02]);
});
