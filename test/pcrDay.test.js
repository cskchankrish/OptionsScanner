/**
 * Price down, PCR not lower (src/pcrDay.js, 30-Dec-2026): the reading, and the owner's rule that such a
 * day carries no short overnight. The example is 29-Dec-2026: Nifty 168 points down, the page's daily PCR
 * 0.95 → 0.96, STBT sent at 15:33, Nifty 99 points higher at the next open.
 */
import test from "node:test";
import assert from "node:assert/strict";

for (const k of ["UPSTASH_REDIS_REST_URL", "KV_REST_API_URL", "REDIS_REST_URL", "UPSTASH_REDIS_URL", "STBT_PCR_VETO"]) delete process.env[k];

const { expiryPcrOf, previousCloseRow, readPcrDay, pcrPairText, stbtPcrVeto } = await import("../src/pcrDay.js");
const { calculateEODDecision } = await import("../api/nifty-oi.js");

const chain = (put, call, dPut, dCall) => [
  { strikePrice: 25200, PE: { openInterest: put - 10, changeinOpenInterest: dPut }, CE: { openInterest: call - 10, changeinOpenInterest: dCall } },
  { strikePrice: 25250, PE: { openInterest: 10, changeinOpenInterest: 0 }, CE: { openInterest: 10 } },
  { strikePrice: 25300 },
];
const YDAY = { isoDate: "2026-12-28", entrySpot: 25390.65, pcr: 0.95, provisional: false };
const DAY = { date: "2026-12-29", spot: 25223, pcr: 0.96, rows: chain(710, 1000, 355, 500), expiry: "05-Jan-2027", eodHistory: [YDAY] };

test("one expiry on both days: yesterday's open interest is today's minus the day's change", () => {
  assert.deepEqual(expiryPcrOf(chain(710, 1000, 355, 500)), { now: 0.71, prev: 0.71 });
  assert.deepEqual(expiryPcrOf(chain(800, 1000, 100, 0)), { now: 0.8, prev: 0.7 });
  assert.equal(expiryPcrOf(chain(800, 1000, 800, 0))?.prev, 0.01, "a leg opened today alone counts nothing for yesterday");
  for (const bad of [null, [], [{}], [{ PE: { openInterest: 5 } }]]) assert.equal(expiryPcrOf(bad), null);
});

test("yesterday's row: the newest settled one; an older row is not used for the day's reading", () => {
  const rows = [{ isoDate: "2026-12-29", entrySpot: 1, pcr: 1 }, { ...YDAY, provisional: true }, { isoDate: "2026-12-24", entrySpot: 26000, pcr: 0.9 }];
  assert.equal(previousCloseRow(rows, "2026-12-29").date, "2026-12-24");
  assert.deepEqual(readPcrDay({ ...DAY, eodHistory: rows }), { ok: false, reason: "no close reading for the previous session" });
  // Monday 28-Dec follows Thursday 24-Dec (25-Dec holiday, then a weekend).
  assert.equal(readPcrDay({ ...DAY, date: "2026-12-28", eodHistory: rows }).ok, true);
  assert.equal(readPcrDay({ ...DAY, spot: null }).reason, "no live price or PCR");
  assert.equal(readPcrDay({ ...DAY, pcr: 0 }).ok, false);
  assert.equal(readPcrDay({ ...DAY, eodHistory: null }).ok, false);
});

test("29-Dec: price down, on-screen PCR up by 0.01, the same expiry flat → the short is stopped", () => {
  const d = readPcrDay(DAY);
  assert.equal(d.ok, true);
  assert.deepEqual([d.priceDown, d.pcrUp, d.pcrNotLower, Math.round(d.movePts)], [true, true, true, -168]);
  assert.equal(pcrPairText(d), "PCR 0.96, was 0.95 (5-Jan expiry alone: 0.71, was 0.71)");
  assert.equal(stbtPcrVeto(d), "Stopped by your rule: Nifty is 168 points down but the PCR is not lower. PCR 0.96, was 0.95 (5-Jan expiry alone: 0.71, was 0.71).");
});

test("either reading may be the one that is not lower; both lower, or price up, stops nothing", () => {
  const v = (o) => stbtPcrVeto(readPcrDay({ ...DAY, ...o }));
  assert.ok(v({ pcr: 0.95, rows: null }), "equal counts as not lower");
  assert.equal(readPcrDay({ ...DAY, pcr: 0.95, rows: null }).pcrUp, false, "but it is no rise: no Telegram");
  assert.ok(v({ pcr: 0.8, rows: chain(720, 1000, 10, 0) }), "the expiry's own PCR rose 0.71 → 0.72");
  assert.equal(v({ pcr: 0.8, rows: chain(700, 1000, 0, 100) }), null, "both lower");
  assert.equal(v({ pcr: 0.8, rows: null }), null);
  assert.equal(v({ spot: 25391 }), null, "price up");
  assert.equal(stbtPcrVeto({ ok: false }), null);
  assert.equal(stbtPcrVeto(null), null);
  assert.equal(pcrPairText(readPcrDay({ ...DAY, rows: null })), "PCR 0.96, was 0.95");
});

// ── The rule inside the decision ─────────────────────────────────────────────

/** One live tick a minute 14:15-15:15; the side that is written grows by 700 lots a minute. */
const ticks = (side) => Array.from({ length: 61 }, (_, i) => {
  const minutes = 855 + i, put = 100000 + (side > 0 ? 700 * i : 0), call = 100000 + (side < 0 ? 700 * i : 0);
  return { minutes, time: `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`, putWriting: put, callWriting: call, netDiff: put - call, spot: 24180, isLiveTick: true };
});
const SHORT_DAY = {
  spot: 24180, floorStrike: 24100, roofStrike: 24300, totPutWriting: 80000, totCallWriting: 220000, pcr: 0.82, deltaPcr: 0.55,
  timeline: ticks(-1), dayOfWeek: 4, nowMins: 915, futuresQuadrant: { quadrant: "NEUTRAL_CHOP" }, futuresMetrics: { rawBasis: 20 },
};
const veto = stbtPcrVeto(readPcrDay(DAY));

test("decision: a short is stopped, says which rule stopped it, and keeps the group points visible", () => {
  const free = calculateEODDecision(SHORT_DAY);
  assert.equal(free.bias, "BEARISH");
  assert.equal(free.pcrVeto, null);
  assert.equal(free.pcrRule, null);
  const r = calculateEODDecision({ ...SHORT_DAY, pcrRule: { on: true, checked: true, reason: null, veto } });
  assert.equal(r.verdict, "EXIT TO CASH / DO NOT CARRY");
  assert.equal(r.bias, "NEUTRAL");
  assert.equal(r.score, -1);
  assert.equal(r.action, `The score says short (${free.score}). ${veto}`);
  assert.equal(r.pcrVeto, r.action);
  assert.deepEqual(r.pcrRule, { on: true, checked: true, reason: null });
  assert.equal(r.groups.A.contribution, free.groups.A.contribution);
  assert.equal(r.audit.find((a) => a.impact === "VETO STBT").group, "GUARD");
  assert.match(r.card.caveat, /^The score says short/);
  assert.equal(r.card.headline, "NO CARRY");
});

test("decision: after a short was sent the text says so, and a rule without a reading says that no short is sent", () => {
  const late = calculateEODDecision({ ...SHORT_DAY, pcrRule: { on: true, tried: true, checked: true, reason: null, veto: stbtPcrVeto(readPcrDay(DAY), { sentAt: "15:33 IST" }) } });
  assert.match(late.action, /^The score says short \(-\d\)\. The short call was already sent at 15:33 IST; your rule would stop it now: Nifty is 168 points down but the PCR is not lower\./);
  assert.doesNotMatch(late.action, /Stopped by/);
  const blind = calculateEODDecision({ ...SHORT_DAY, pcrRule: { on: true, tried: true, checked: false, reason: "no close reading for the previous session", veto: null } });
  assert.equal(blind.bias, "BEARISH", "the reading itself is unchanged");
  const text = "No short is sent: your PCR rule could not be checked (no close reading for the previous session).";
  assert.ok(blind.action.includes(text) && blind.card.caveat.includes(text));
});

test("decision: the rule touches nothing when it is off, when it does not object, for a long, or below the threshold", () => {
  const same = (extra, base = SHORT_DAY) => {
    const a = calculateEODDecision(base), b = calculateEODDecision({ ...base, ...extra });
    assert.deepEqual([b.verdict, b.score, b.action, b.pcrVeto], [a.verdict, a.score, a.action, null]);
  };
  same({ pcrRule: { on: false, checked: true, veto } });
  same({ pcrRule: { on: true, checked: true, veto: null } });
  same({ pcrRule: { on: true, checked: false, reason: "no reading", veto: null } });
  const LONG_DAY = { ...SHORT_DAY, spot: 24220, totPutWriting: 220000, totCallWriting: 80000, pcr: 1.1, deltaPcr: 1.6, timeline: ticks(1) };
  assert.equal(calculateEODDecision(LONG_DAY).bias, "BULLISH");
  same({ pcrRule: { on: true, checked: true, veto } }, LONG_DAY);
  const flat = { ...SHORT_DAY, totPutWriting: 100000, totCallWriting: 100000, pcr: 1, deltaPcr: 1, timeline: ticks(0) };
  same({ pcrRule: { on: true, checked: true, veto } }, flat);
});
