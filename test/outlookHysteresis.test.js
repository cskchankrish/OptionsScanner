/**
 * Weekly outlook v3 (30-Nov-2026): bad spot ticks no longer reach the daily bar (capture-side spike
 * filter, field-wise NSE-quote reconcile, read-time repair of stored days) and the trend stance has
 * hysteresis (entry ±3, hold ±1; an opposite trend needs the previous invalidation broken).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { applyHysteresis, computeOutlookSeries, computeWeeklyOutlook, getOutlookConfig, repairSpotBar, OUTLOOK_VERSION } from "../src/weeklyOutlook.js";
import { buildDailySummary, reconcileSpotWithQuote, spotSpikeMinutes } from "../src/swingSummary.js";

const CFG = getOutlookConfig({});

// ── read-time repair of stored days ────────────────────────────────────────────────────────────
// The 30-Nov-2026 summary exactly as stored (spot from ticks; the quote only in the note).
const NOV30 = {
  date: "2026-11-30", source: "capture",
  spot: { open: 25785.7, high: 26150.55, low: 25030.35, close: 26150.55 },
  fut: { open: 25795.5, high: 26139, low: 25795.5, close: 26114.98, oiOpen: 2e5, oiClose: 208726 },
  notes: ["NSE index quote (H 25986.8 L 25729.65 last 25971.55) disagrees with the ticks (H 26150.55 L 25030.35 C 26150.55); ticks kept"],
};

test("repairSpotBar: 30-Nov's impossible 25,030 low is replaced from the NSE quote in the note; the official close stays", () => {
  const r = repairSpotBar(NOV30);
  assert.deepEqual([r.spot.low, r.spot.high, r.spot.close], [25729.65, 26150.55, 26150.55]);
  assert.deepEqual(r.spot.repaired, { from: { high: 26150.55, low: 25030.35 }, basis: "index-quote" });
  assert.match(r.notes.at(-1), /low 25030\.35 → 25729\.65.*impossible against futures 25795\.5–26139.*NSE index quote/);
  assert.equal(NOV30.spot.low, 25030.35, "the stored object is not mutated");
  assert.equal(repairSpotBar(r), r, "idempotent");
});

test("repairSpotBar: indexQuote field preferred; no usable quote → clamped to futures ± 1%; normal days untouched", () => {
  const withField = repairSpotBar({ ...NOV30, notes: [], indexQuote: { open: 25785.7, high: 25986.8, low: 25729.65, last: 25971.55 } });
  assert.equal(withField.spot.low, 25729.65);
  const clamped = repairSpotBar({ ...NOV30, notes: [] });
  assert.equal(clamped.spot.repaired.basis, "futures-range");
  assert.equal(clamped.spot.low, Math.round((25795.5 - 0.01 * 26150.55) * 100) / 100);
  // A quote that is itself impossible against futures is not trusted.
  const badQuote = repairSpotBar({ ...NOV30, notes: [], indexQuote: { high: 26000, low: 24000 } });
  assert.equal(badQuote.spot.repaired.basis, "futures-range");
  // A bad HIGH is repaired the same way.
  const hi = repairSpotBar({ date: "2026-11-25", spot: { open: 25658, high: 27900, low: 25619, close: 25819 }, fut: { high: 26110, low: 25776, close: 25938 } });
  assert.equal(hi.spot.high, Math.round((26110 + 0.01 * 25819) * 100) / 100);
  const ok = { date: "2026-11-27", spot: { open: 25839, high: 25909, low: 25566, close: 25607 }, fut: { high: 26000, low: 25691, close: 25698 } };
  assert.equal(repairSpotBar(ok), ok);
  const noFut = { date: "2026-11-27", spot: { ...ok.spot, low: 1 } };
  assert.equal(repairSpotBar(noFut), noFut, "no futures → unchanged (nothing to check against)");
  assert.equal(repairSpotBar(null), null);
});

// ── capture side ───────────────────────────────────────────────────────────────────────────────
/** One tick a minute 09:15–15:40: spot path s(m), futures = spot + 115, rising volume. */
function timeline(s, extra = {}) {
  const out = [];
  for (let m = 555; m <= 940; m++) {
    const spot = s(m);
    out.push({ minutes: m, spot, futPrice: Math.round((spot + 115) * 100) / 100, futCombinedOI: 2e5 + m, futVolume: 1e6 + m * 100, isLiveTick: true, ...(m >= 915 && m < 930 ? { spotFrozen: true } : {}), ...(extra[m] || {}) });
  }
  return out;
}
const path = (m) => (m < 930 ? 25750 + (m - 555) * 0.6 : 26150.55); // official close jumps after 15:30

test("spot spike filter: a spot print that disagrees with futures is ignored for high/low (12:29 → 25,030)", () => {
  const tl = timeline(path, { 749: { spot: 25030.35 } });
  assert.deepEqual([...spotSpikeMinutes(tl)], [749]);
  const s = buildDailySummary({ date: "2026-11-30", timeline: tl });
  assert.ok(s.spot.low > 25700, `low ${s.spot.low}`);
  assert.equal(s.spot.close, 26150.55, "the official close is never filtered");
  assert.equal(s.spot.high, 26150.55);
  assert.ok(s.notes.some((n) => /1 spot tick ignored for high\/low: spot disagrees with futures at 12:29 \(25030\.35\)/.test(n)));
  assert.equal(s.spot.preClose, undefined, "internal fields are not stored");
  assert.equal(s.indexQuote, null);
  // Clean days: nothing flagged, nothing noted.
  const clean = buildDailySummary({ date: "2026-11-30", timeline: timeline(path) });
  assert.ok(!clean.notes.some((n) => /ignored for high\/low/.test(n)));
  // Too few paired ticks: nothing is judged.
  assert.equal(spotSpikeMinutes(timeline(path).slice(0, 5)).size, 0);
});

test("spot spike filter: opening carry-over futures quotes do not make the opening spot ticks look bad", () => {
  // 09:15–09:16 futures repeat Friday's close (25,699) with Friday's cumulative volume, then reset.
  const tl = timeline(path, { 555: { futPrice: 25699, futVolume: 9e9 }, 556: { futPrice: 25699, futVolume: 9e9 } });
  const s = buildDailySummary({ date: "2026-11-30", timeline: tl });
  assert.equal(s.spot.open, 25750);
  assert.ok(!s.notes.some((n) => /ignored for high\/low/.test(n)), JSON.stringify(s.notes));
});

test("reconcile: the quote's frozen pre-auction last is compared with the last tick before the close, not the official close", () => {
  const tl = timeline(path, { 749: { spot: 25030.35 } });
  const quote = { open: 25785.7, high: 25986.8, low: 25729.65, last: path(914) };
  const s = buildDailySummary({ date: "2026-11-30", timeline: tl, indexQuote: quote });
  assert.equal(s.spot.source, "nse-index-quote");
  assert.deepEqual([s.spot.open, s.spot.high, s.spot.low, s.spot.close], [25785.7, 26150.55, 25729.65, 26150.55], "high widened to include the official close");
  assert.ok(s.notes.some((n) => /widened to include the official close/.test(n)));
  assert.deepEqual(s.indexQuote, quote);
  // A quote from the wrong day (last far from the pre-close last) is still rejected.
  const stale = buildDailySummary({ date: "2026-11-30", timeline: tl, indexQuote: { open: 25000, high: 26200, low: 24900, last: 25100 } });
  assert.notEqual(stale.spot.source, "nse-index-quote");
  assert.ok(stale.notes.some((n) => /disagrees with the ticks \(H .* before the close; C 26150\.55\); ticks kept/.test(n)));
  // Without preClose (older callers) the full tick bar is used, as before.
  const t = { open: 25368, high: 25804.35, low: 25368, close: 25800.6 };
  assert.equal(reconcileSpotWithQuote(t, { open: 25368, high: 25808.8, low: 25345.2, last: 25800.6 }, []).low, 25345.2);
});

test("review: stale futures (cached snapshot during a feed outage) never make real spot ticks look bad", () => {
  // Spot dips 340 pts and back between 11:40 and 12:00; futures freeze (price AND volume) 11:45–12:20.
  const dip = (m) => (m >= 700 && m <= 720 ? 26000 - 340 * (1 - Math.abs(m - 710) / 10) : 26000);
  const tl = timeline(dip);
  let frozen = null;
  for (const p of tl) {
    if (p.minutes === 704) frozen = { futPrice: p.futPrice, futVolume: p.futVolume };
    if (p.minutes >= 705 && p.minutes <= 740) Object.assign(p, frozen);
  }
  assert.equal(spotSpikeMinutes(tl).size, 0);
  const s = buildDailySummary({ date: "2026-12-01", timeline: tl });
  assert.equal(s.spot.low, 25660, "the real low survives");
  // Without volume, three repeated prices mark the feed stale; an explicit stale flag is honoured.
  const noVol = timeline(dip).map((p) => ({ ...p, futVolume: null }));
  for (const p of noVol) if (p.minutes >= 705 && p.minutes <= 740) p.futPrice = noVol.find((x) => x.minutes === 704).futPrice;
  assert.equal(buildDailySummary({ date: "2026-12-01", timeline: noVol }).spot.low, 25660);
  const flagged = timeline(path, { 749: { spot: 25030.35, isStale: true } });
  assert.equal(spotSpikeMinutes(flagged).size, 0, "a stale-flagged minute is not judged");
  // A bad spot print while futures are live is still caught.
  assert.deepEqual([...spotSpikeMinutes(timeline(path, { 749: { spot: 25030.35 } }))], [749]);
});

test("review: the futures-range clamp is idempotent (no repeated repair notes)", () => {
  const once = repairSpotBar({ ...NOV30, notes: [] });
  const twice = repairSpotBar(once);
  assert.equal(twice, once);
  assert.equal(twice.notes.length, 1);
});

// ── hysteresis ─────────────────────────────────────────────────────────────────────────────────
const g = (score) => ({ available: true, score });
const prevUp = (asOf, inv = 25500) => ({ regime: "TREND_UP", asOf, levels: { invalidation: { value: inv, side: "below" } } });
const ds2 = [{ date: "2026-11-25" }, { date: "2026-11-26" }];
const args = (o) => ({ raw: "RANGE", score: 2, directional: [g(1), g(1), g(0)], previous: prevUp("2026-11-25"), ds: ds2, last: ds2[1], reference: { spotClose: 25800 }, cfg: CFG, ...o });

test("hysteresis: an uptrend is held while the score stays ≥ +1, ≤ 1 group is against it and the invalidation holds", () => {
  const h = applyHysteresis(args());
  assert.equal(h.regime, "TREND_UP");
  assert.equal(h.info.action, "HELD");
  assert.match(h.info.reason, /held from 2026-11-25: score \+2 is below the ±3 entry but beyond the ±1 exit/);
  assert.equal(applyHysteresis(args({ score: 1, directional: [g(2), g(-1), g(0)] })).regime, "TREND_UP", "one group against is allowed");
});

test("hysteresis: released when the score falls inside the exit, two groups are against it, or the invalidation breaks", () => {
  assert.equal(applyHysteresis(args({ score: 0 })).regime, "RANGE");
  assert.equal(applyHysteresis(args({ score: 0 })).info.action, "RELEASED");
  assert.equal(applyHysteresis(args({ score: 1, directional: [g(2), g(-1), g(0)].map((x, i) => (i === 2 ? g(-1) : x)) })).regime, "RANGE");
  const broken = applyHysteresis(args({ reference: { spotClose: 25490 } }));
  assert.equal(broken.regime, "RANGE");
  assert.match(broken.info.reason, /broke the previous invalidation 25500/);
});

test("hysteresis: an opposite trend right after a trend is shown as RANGE until the invalidation breaks", () => {
  const down = args({ raw: "TREND_DOWN", score: -4, directional: [g(-2), g(-2), g(0)] });
  const h = applyHysteresis(down);
  assert.equal(h.regime, "RANGE");
  assert.equal(h.info.action, "STEPPED_DOWN");
  const h2 = applyHysteresis({ ...down, reference: { spotClose: 25400 } });
  assert.equal(h2.regime, "TREND_DOWN");
  assert.equal(h2.info.action, "RELEASED");
  // Mirror: a downtrend held, an uptrend stepped down.
  const prevDown = { regime: "TREND_DOWN", asOf: "2026-11-25", levels: { invalidation: { value: 26000, side: "above" } } };
  assert.equal(applyHysteresis(args({ previous: prevDown, score: -1, directional: [g(-1), g(0), g(0)] })).regime, "TREND_DOWN");
  assert.equal(applyHysteresis(args({ previous: prevDown, raw: "TREND_UP", score: 4, directional: [g(2), g(2), g(0)] })).regime, "RANGE");
});

test("review: the stepped-down gate persists across sessions until the invalidation breaks or the evidence fades", () => {
  const ds3 = [{ date: "2026-11-25" }, { date: "2026-11-26" }, { date: "2026-11-27" }];
  const down = { raw: "TREND_DOWN", score: -4, directional: [g(-2), g(-2), g(0)], cfg: CFG };
  // Day 1: TREND_UP (inv 25000) → raw TREND_DOWN at 25500 → RANGE, gated.
  const d1 = applyHysteresis({ ...down, previous: prevUp("2026-11-25", 25000), ds: ds3.slice(0, 2), last: ds3[1], reference: { spotClose: 25500 } });
  assert.deepEqual([d1.regime, d1.info.action, d1.info.gatedSince], ["RANGE", "STEPPED_DOWN", "2026-11-26"]);
  const o1 = { regime: "RANGE", asOf: "2026-11-26", hysteresis: d1.info };
  // Day 2: same evidence, close still above 25000 → still RANGE (was TREND_DOWN before the fix).
  const d2 = applyHysteresis({ ...down, previous: o1, ds: ds3, last: ds3[2], reference: { spotClose: 25500 } });
  assert.deepEqual([d2.regime, d2.info.action, d2.info.gatedSince, d2.info.previousAsOf], ["RANGE", "STEPPED_DOWN", "2026-11-26", "2026-11-25"]);
  assert.match(d2.info.reason, /still gated since 2026-11-26.*breaks 25000/);
  // Day 2': the close breaks 25000 → TREND_DOWN released.
  const d2b = applyHysteresis({ ...down, previous: o1, ds: ds3, last: ds3[2], reference: { spotClose: 24990 } });
  assert.deepEqual([d2b.regime, d2b.info.action], ["TREND_DOWN", "RELEASED"]);
  // Day 2'': the downtrend evidence fades → the gate expires, nothing applied.
  assert.equal(applyHysteresis({ ...down, raw: "RANGE", score: -1, previous: o1, ds: ds3, last: ds3[2], reference: { spotClose: 25500 } }).info, null);
  // A trend with no invalidation level cannot gate: the opposite trend is allowed.
  const noInv = applyHysteresis({ ...down, previous: { regime: "TREND_UP", asOf: "2026-11-25", levels: { invalidation: { value: null } } }, ds: ds3.slice(0, 2), last: ds3[1], reference: { spotClose: 25500 } });
  assert.equal(noInv.regime, "TREND_DOWN");
});

test("hysteresis: ignored for a gap in the chain, non-trend previous, the same regime, insufficient data, or when disabled", () => {
  const none = (o) => applyHysteresis(args(o)).info;
  assert.equal(none({ previous: prevUp("2026-11-20") }), null, "previous is not the immediately preceding session");
  assert.equal(none({ previous: { regime: "RANGE", asOf: "2026-11-25" } }), null);
  assert.equal(none({ raw: "TREND_UP" }), null);
  assert.equal(none({ raw: "INSUFFICIENT_DATA" }), null);
  assert.equal(none({ previous: null }), null);
  assert.equal(none({ cfg: getOutlookConfig({ SWING_HYSTERESIS: "false" }) }), null);
  assert.equal(getOutlookConfig({ SWING_TREND_HOLD_SCORE: "2" }).trendHoldScore, 2);
});

// ── end to end ─────────────────────────────────────────────────────────────────────────────────
/** A day with a spot bar, futures and a chain whose walls sit around the close. */
const day = (date, close, oi, { pw = close - 300, cw = close + 300 } = {}) => ({
  date, source: "capture",
  spot: { open: close, high: close + 60, low: close - 60, close },
  fut: { open: close + 100, high: close + 160, low: close + 40, close: close + 100, oiOpen: oi, oiClose: oi },
  chains: { near: { expiry: "29-Dec-2026", dte: 20, spot: close, straddle: 400, putWall: pw, callWall: cw, pcr: 1.0 }, nextWeekly: null, monthly: null },
});

test("computeOutlookSeries: chains each session to the previous one; v3 outlooks carry the hysteresis record", () => {
  const days = [
    day("2026-11-16", 25000, 2e5), day("2026-11-17", 25100, 2.04e5), day("2026-11-18", 25200, 2.08e5),
    day("2026-11-19", 25300, 2.12e5), day("2026-11-20", 25400, 2.16e5),
    day("2026-11-23", 25390, 2.15e5), // small dip: raw RANGE, held as TREND_UP
  ];
  const s = computeOutlookSeries({ days, config: CFG, lookbackDays: 21 });
  assert.deepEqual(s.map((x) => x.date), days.map((d) => d.date));
  const last = s.at(-1).outlook;
  const prior = s.at(-2).outlook;
  assert.equal(OUTLOOK_VERSION, 3);
  assert.equal(last.v, 3);
  // 20-Nov: TREND_UP +5. 23-Nov: score +3 but the options group turns against it (−1), so the raw
  // regime is RANGE; hysteresis holds the uptrend.
  assert.deepEqual([prior.regime, prior.score], ["TREND_UP", 5]);
  assert.deepEqual([last.rawRegime, last.regime, last.score], ["RANGE", "TREND_UP", 3]);
  assert.equal(last.hysteresis.action, "HELD");
  assert.equal(last.confidence, "LOW");
  assert.match(last.headline, /still favoured .*held from 2026-11-20/);
  assert.ok(last.notes.some((n) => /held from 2026-11-20/.test(n)));
  // Without the chain (no previous) the same day is the raw regime.
  assert.equal(computeWeeklyOutlook({ days, config: CFG }).regime, last.rawRegime);
  assert.deepEqual(computeOutlookSeries({ days: [], config: CFG }), []);
});
