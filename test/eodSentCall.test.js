/**
 * The track record keeps the call that was sent (30-Dec-2026). On 29-Dec-2026 STBT went to the Algo at
 * 15:33 and lost, the reading said "do not carry" at 15:38, and the day was stored as "no-carry correct".
 * Also: four recorded calls the page had left out of the count (EOD_ROW_CORRECTIONS).
 */
import test from "node:test";
import assert from "node:assert/strict";

for (const k of ["UPSTASH_REDIS_REST_URL", "KV_REST_API_URL", "REDIS_REST_URL", "UPSTASH_REDIS_URL"]) delete process.env[k];

const {
  buildTodayEodRow, reconcileEodHistory, sentCallFromClaim, eodVerdictFields, correctKnownRows,
  EOD_ROW_CORRECTIONS, computeEodTrackStats, formatEodWinRate, mergeEodHistory,
} = await import("../src/eodTrackRecord.js");

const DATE = "2026-12-29";
const CASH = { verdict: "EXIT TO CASH / DO NOT CARRY", bias: "NEUTRAL", score: -1, conviction: null, sizing: "0% (Cash Only)", action: "cash", audit: [] };
const STBT = { verdict: "CARRY NIFTY PE (STBT)", bias: "BEARISH", score: -3, conviction: 66, sizing: "75% Normal Size", action: "short", audit: [{ label: "A", impact: "-2 pts" }] };
const claim = { id: "ct-1", at: "2026-12-29T10:03:20.000Z", call: { ...eodVerdictFields(STBT, { floor: 25200, roof: 25400 }), time: "15:33" } };
const SENT = sentCallFromClaim(claim);
/** A row for a minute of the day; from 15:31 NSE's data time is the minute itself. */
const at = (nowMins, o = {}) => buildTodayEodRow({
  todayIso: DATE, nowMins, timeStr: `${Math.floor(nowMins / 60)}:${String(nowMins % 60).padStart(2, "0")} IST`, dayName: "Tuesday",
  spot: 25274.85, floorStrike: 25150, roofStrike: 25250, eodDecision: CASH, spotIsReal: true, nseDataMins: nowMins,
  closingPrint: { spot: 25274.85, minutes: 940, time: "15:40" }, ...o,
});

test("the claim gives the call only when it was really sent", () => {
  assert.equal(SENT.id, "ct-1");
  assert.equal(SENT.at, "15:33 IST");
  assert.deepEqual([SENT.verdict, SENT.score, SENT.floor, SENT.roof, SENT.keyReasons], [STBT.verdict, -3, 25200, 25400, "A (-2 pts)"]);
  for (const c of [null, {}, { id: "x" }, { ...claim, notSent: true }, { ...claim, call: undefined }, { ...claim, call: { ...claim.call, bias: "NEUTRAL", verdict: CASH.verdict } }]) {
    assert.equal(sentCallFromClaim(c), null);
  }
});

test("29-Dec: the row keeps the 15:33 short whatever the reading says at 15:38 and at the close", () => {
  const during = at(935, { sentCall: SENT });
  assert.equal(during.provisional, true);
  const waiting = at(938, { sentCall: SENT, existing: during, closingPrint: null, spotIsReal: false });
  const row = at(945, { sentCall: SENT, existing: waiting });
  assert.deepEqual([row.verdict, row.score, row.outcome, row.provisional], [STBT.verdict, -3, "PENDING", false]);
  assert.equal(row.entrySpot, 25274.85, "entry = the official close, like every other row");
  assert.equal(row.notes, "The call sent to the Algo at 15:33 IST; entry = the official close.");
  assert.deepEqual([row.verdictLock.sentId, row.verdictLock.at], ["ct-1", "15:33 IST"]);
  // A later refresh that cannot read the claim changes nothing.
  assert.equal(at(944, { existing: row }).verdict, STBT.verdict);
  // The next morning's open scores the short.
  const next = reconcileEodHistory({
    history: [row], todayIso: "2026-12-30", nowMins: 556, timeStr: "09:16 IST", dayName: "Wednesday", spot: 25330, eodDecision: CASH,
    todayTimeline: [{ time: "09:15", minutes: 555, spot: 25322.3, isLiveTick: true }],
  }).find((r) => r.isoDate === DATE);
  assert.deepEqual([next.outcome, next.gapPts, next.nextDayOpen], ["LOSS", -47.45, 25322.3]);
});

test("a row that was finalised as cash before the claim could be read takes the call afterwards", () => {
  const cash = at(945);
  assert.deepEqual([cash.bias, cash.outcome, cash.provisional], ["NEUTRAL", "PRESERVED_CASH", false]);
  const row = at(946, { existing: cash, sentCall: SENT });
  assert.deepEqual([row.verdict, row.outcome, row.entrySpot, row.provisional], [STBT.verdict, "PENDING", 25274.85, false]);
  assert.equal(at(947, { existing: row, sentCall: SENT }).outcome, "PENDING");
});

test("a day without an order is recorded as before: the 15:38 reading", () => {
  const w = at(938, { eodDecision: STBT, closingPrint: null, spotIsReal: false });
  const row = at(945, { existing: w });
  assert.equal(row.verdict, STBT.verdict, "held from 15:38");
  assert.equal(row.verdictLock.sentId, undefined);
});

// ── The four calls left out ──────────────────────────────────────────────────

/** The recorded calls as production served them on 30-Dec-2026 at 09:55 (date, side, entry, next open, outcome). */
const LIVE = [
  ["2026-12-29", 0, 25274.85, 25322.3, "PRESERVED_CASH"], ["2026-12-28", 1, 25390.65, 25401.3, "WIN"], ["2026-12-15", 1, 25900.6, 25825.1, "LOSS"],
  ["2026-12-07", 1, 25921.2, 25885.15, "LOSS"], ["2026-12-03", 1, 25648.5, null, "UNRESOLVED"], ["2026-12-02", -1, 25670, 25779.85, "LOSS"],
  ["2026-12-01", 1, 25893.25, 25800.7, "LOSS"], ["2026-11-26", 1, 25884.5, 25839.25, "LOSS"], ["2026-11-25", 1, 25819.25, 25873.2, "WIN"],
  ["2026-11-12", 1, 25299.35, 25209.85, "LOSS"], ["2026-11-11", -1, 25255.05, 25213.5, "WIN"], ["2026-11-10", 0, 25044.65, 25345.55, "PRESERVED_CASH"],
  ["2026-11-09", 1, 25044.65, null, "UNRESOLVED"], ["2026-11-08", -1, 24986.4, null, "UNRESOLVED"],
].map(([isoDate, side, entrySpot, nextDayOpen, outcome]) => ({
  id: `eod_${isoDate}`, isoDate, source: "recorded", provisional: false, entrySpot, nextDayOpen, outcome, notes: "n", score: 0,
  verdict: side > 0 ? "CARRY NIFTY CE (BTST)" : side < 0 ? STBT.verdict : CASH.verdict, bias: side > 0 ? "BULLISH" : side < 0 ? "BEARISH" : "NEUTRAL",
  gapPts: side && nextDayOpen ? Math.round(side * (nextDayOpen - entrySpot) * 100) / 100 : null,
  ...(isoDate === DATE ? { verdictLock: { at: "15:38 IST", verdict: CASH.verdict, bias: "NEUTRAL", score: -1 }, cashCheck: "CORRECT", openGapPts: 47.45, openGapPct: 0.19 } : {}),
  ...(isoDate === "2026-11-08" || isoDate === "2026-11-09" ? { repaired: true } : {}),
}));
const refresh = (history, o = {}) => reconcileEodHistory({ history, todayIso: "2026-12-30", nowMins: 620, timeStr: "10:20 IST", dayName: "Wednesday", spot: 25480, eodDecision: CASH, todayTimeline: [{ time: "09:15", minutes: 555, spot: 25322.3, isLiveTick: true }], ...o });

test("the record was stuck at 3 of 9; with the missing calls it is 5 of 13, and no longer 'too few'", () => {
  assert.equal(formatEodWinRate(computeEodTrackStats(LIVE).live), "3/9 (33.3%) — too few to judge");
  const rows = refresh(LIVE);
  const { live } = computeEodTrackStats(rows);
  assert.equal(formatEodWinRate(live), "5/13 (38.5%)");
  assert.equal(live.netPts, -157.7);
  assert.equal(live.unresolved, 0);
  const by = Object.fromEntries(rows.map((r) => [r.isoDate, r]));
  assert.equal(by["2026-11-10"], undefined, "a market holiday is no session");
  assert.deepEqual(["2026-11-08", "2026-11-09", "2026-12-03", DATE].map((d) => [by[d].outcome, by[d].gapPts]), [["LOSS", -90], ["WIN", 293.15], ["WIN", 29.15], ["LOSS", -47.45]]);
  assert.deepEqual([by[DATE].verdict, by[DATE].score, by[DATE].cashCheck, by[DATE].verdictLock, by[DATE].openGapPts], [STBT.verdict, -3, undefined, undefined, undefined]);
  assert.match(by[DATE].notes, /the call sent at 15:33 IST, scored on 30-Dec-2026 from the official open of 30-Dec-2026/);
});

test("corrections: applied once, only to the rows as they were stored, and never before the next session", () => {
  const once = correctKnownRows(LIVE, "2026-12-30");
  assert.deepEqual(correctKnownRows(once, "2026-12-31"), once);
  assert.deepEqual(refresh(refresh(LIVE)), refresh(LIVE), "saving and reading back changes nothing");
  assert.equal(correctKnownRows(LIVE, DATE)[0].bias, "NEUTRAL", "on the day itself its open is not known");
  const scored = LIVE.map((r) => (r.isoDate === "2026-12-03" ? { ...r, outcome: "LOSS", nextDayOpen: 1 } : r));
  assert.equal(correctKnownRows(scored, "2026-12-30").find((r) => r.isoDate === "2026-12-03").nextDayOpen, 1, "a scored row is left alone");
  assert.equal(EOD_ROW_CORRECTIONS.length, 4);
  // This browser's stored copy never wins over the server's corrected row.
  assert.equal(mergeEodHistory(LIVE, refresh(LIVE)).find((r) => r.isoDate === DATE).outcome, "LOSS");
});
