import test from "node:test";
import assert from "node:assert/strict";
import { rebaseOiOnPrevClose, liveDataSessionDate, prevCloseCandidateDates } from "../src/prevCloseOi.js";
import { classifyFuturesQuadrant, evaluateSmartMoneyFusion, selectFusionQuadrant } from "../src/smartMoneyFusion.js";

// Live 2-Dec-2026 15:29 reading: combined OI 207,512, +6,063 (+3.01%) since the session-open
// baseline; recorded 1-Dec close 211,756. Price −352.1 pts (−1.35%) vs previous close.
const LIVE_2DEC = {
  expiryDate: "29-Dec-2026",
  lastPrice: 25738.8,
  priceChange: -352.1,
  priceChangePct: -1.35,
  priceChangeBase: "PREV_CLOSE",
  nearOI: 150000,
  nearChgOI: 6063,
  nextOI: 57512,
  nextChgOI: 0,
  combinedOI: 207512,
  combinedChgOI: 6063,
  combinedOiChangePct: 3.01,
  rawBasis: 68.8,
  adjustedBasisSpread: -60.32,
  intradayBasisDelta: -33,
};
const D1DEC = { date: "2026-12-01", fut: { close: 26090.9, oiClose: 211756, expiry: "29-Dec-2026" } };
const OPT_2DEC = { pcr: 0.7, deltaPcr: 0.32, totalPutWriting: 207068, totalCallWriting: 646736 };

test("2-Dec: OI re-based on the 1-Dec close reads −2.0% → LONG UNWINDING, not SHORT BUILDUP", () => {
  const before = classifyFuturesQuadrant(LIVE_2DEC);
  assert.equal(before.quadrant, "SHORT_BUILDUP");
  const fm = rebaseOiOnPrevClose(LIVE_2DEC, D1DEC, { dataDate: "2026-12-02" });
  assert.equal(fm.oiChangeBase, "PREV_CLOSE");
  assert.equal(fm.oiChangeNote, null);
  assert.equal(fm.combinedOiChangePct, -2);
  assert.equal(fm.combinedChgOI, 207512 - 211756);
  assert.equal(fm.nearChgOI, fm.combinedChgOI);
  assert.equal(fm.sessionOiChangePct, 3.01);
  assert.equal(fm.sessionChgOI, 6063);
  assert.equal(fm.prevOiClose, 211756);
  assert.equal(fm.prevOiDate, "2026-12-01");
  assert.equal(classifyFuturesQuadrant(fm).quadrant, "LONG_UNWINDING");
  // The input object is not mutated.
  assert.equal(LIVE_2DEC.combinedOiChangePct, 3.01);
  assert.equal(LIVE_2DEC.oiChangeBase, undefined);
});

test("2-Dec: Bearish Synergy no longer fires once OI is close to close", () => {
  assert.equal(evaluateSmartMoneyFusion(LIVE_2DEC, OPT_2DEC, { mode: "day" }).scenarioId, "BEARISH_SYNERGY");
  const fm = rebaseOiOnPrevClose(LIVE_2DEC, D1DEC, { dataDate: "2026-12-02" });
  const f = evaluateSmartMoneyFusion(fm, OPT_2DEC, { mode: "day" });
  assert.notEqual(f.scenarioId, "BEARISH_SYNERGY");
  const sel = selectFusionQuadrant(fm, null, "day");
  assert.equal(sel.quadrantDay.oiBase, "previous close");
  assert.equal(sel.quadrantDay.oiChangePct, -2);
  assert.equal(sel.quadrantDay.sessionOiChangePct, 3.01);
});

test("idempotent: re-basing an already re-based snapshot gives the same numbers", () => {
  const once = rebaseOiOnPrevClose(LIVE_2DEC, D1DEC, { dataDate: "2026-12-02" });
  const twice = rebaseOiOnPrevClose(once, D1DEC, { dataDate: "2026-12-02" });
  assert.deepEqual(twice, once);
  // And falling back afterwards restores the since-open figures, not the re-based ones.
  const back = rebaseOiOnPrevClose(once, null, { dataDate: "2026-12-02" });
  assert.equal(back.oiChangeBase, "SESSION_OPEN");
  assert.equal(back.combinedOiChangePct, 3.01);
  assert.equal(back.combinedChgOI, 6063);
});

test("no previous close: keeps the since-open reading and says why", () => {
  const fm = rebaseOiOnPrevClose(LIVE_2DEC, null, { dataDate: "2026-12-02" });
  assert.equal(fm.oiChangeBase, "SESSION_OPEN");
  assert.match(fm.oiChangeNote, /not recorded/);
  assert.equal(fm.combinedOiChangePct, 3.01);
  const noOi = rebaseOiOnPrevClose(LIVE_2DEC, { date: "2026-12-01", fut: { close: 26090.9 } }, { dataDate: "2026-12-02" });
  assert.equal(noOi.oiChangeBase, "SESSION_OPEN");
  assert.match(noOi.oiChangeNote, /closing OI of 2026-12-01 not recorded/);
});

test("session gap: a summary older than the previous session is not used", () => {
  const old = { date: "2026-11-30", fut: { oiClose: 205000, expiry: "29-Dec-2026" } };
  const fm = rebaseOiOnPrevClose(LIVE_2DEC, old, { dataDate: "2026-12-02" });
  assert.equal(fm.oiChangeBase, "SESSION_OPEN");
  assert.match(fm.oiChangeNote, /previous session \(2026-12-01\) not recorded; the last close on file is 2026-11-30/);
});

test("contract roll (recorded expiries differ): OI not compared close to close", () => {
  const live = { ...LIVE_2DEC, expiryDate: "29-Dec-2026" };
  const prev = { date: "2026-12-01", fut: { oiClose: 260000, expiry: "24-Nov-2026" } };
  const fm = rebaseOiOnPrevClose(live, prev, { dataDate: "2026-12-02" });
  assert.equal(fm.oiChangeBase, "SESSION_OPEN");
  assert.match(fm.oiChangeNote, /contract rolled \(24-Nov-2026 → 29-Dec-2026\)/);
  // Same expiry spelt differently is not a roll.
  const same = rebaseOiOnPrevClose(live, { ...D1DEC, fut: { ...D1DEC.fut, expiry: "2026-12-29" } }, { dataDate: "2026-12-02" });
  assert.equal(same.oiChangeBase, "PREV_CLOSE");
});

test("expiry not recorded: an OI fall of 10% or more is treated as a probable roll", () => {
  const prev = { date: "2026-12-01", fut: { oiClose: 260000 } }; // −20.2%
  const fm = rebaseOiOnPrevClose(LIVE_2DEC, prev, { dataDate: "2026-12-02" });
  assert.equal(fm.oiChangeBase, "SESSION_OPEN");
  assert.match(fm.oiChangeNote, /probable roll/);
  const small = rebaseOiOnPrevClose(LIVE_2DEC, { date: "2026-12-01", fut: { oiClose: 211756 } }, { dataDate: "2026-12-02" });
  assert.equal(small.oiChangeBase, "PREV_CLOSE");
  assert.equal(small.combinedOiChangePct, -2);
});

test("live combined OI missing or null metrics are handled", () => {
  assert.equal(rebaseOiOnPrevClose(null, D1DEC), null);
  const fm = rebaseOiOnPrevClose({ ...LIVE_2DEC, combinedOI: 0 }, D1DEC, { dataDate: "2026-12-02" });
  assert.equal(fm.oiChangeBase, "SESSION_OPEN");
  assert.match(fm.oiChangeNote, /live combined OI unavailable/);
});

test("data session date and previous-close candidates", () => {
  assert.equal(liveDataSessionDate("2026-12-02"), "2026-12-02");
  // Saturday 5-Dec: the snapshot is Friday's session.
  assert.equal(liveDataSessionDate("2026-12-05"), "2026-12-04");
  assert.deepEqual(prevCloseCandidateDates("2026-12-02"), ["2026-12-01"]);
  // Monday 7-Dec: the previous session is Friday 4-Dec.
  assert.deepEqual(prevCloseCandidateDates("2026-12-07"), ["2026-12-04"]);
  assert.equal(liveDataSessionDate("bad"), null);
});

test("price follows the OI base: a since-open price is re-based on the recorded futures close", () => {
  // Gap down 100, rally 120 off the open: the parser reports +120 since open.
  const live = { ...LIVE_2DEC, lastPrice: 26110.9, priceChange: 120, priceChangePct: 0.46, priceChangeBase: "SESSION_OPEN" };
  const fm = rebaseOiOnPrevClose(live, D1DEC, { dataDate: "2026-12-02" });
  assert.equal(fm.oiChangeBase, "PREV_CLOSE");
  assert.equal(fm.priceChangeBase, "PREV_CLOSE");
  assert.equal(fm.priceChange, 20);
  assert.equal(fm.priceChangePct, 0.08);
  assert.equal(fm.sessionPriceChange, 120);
  // Idempotent, and a later fallback restores the since-open price.
  assert.deepEqual(rebaseOiOnPrevClose(fm, D1DEC, { dataDate: "2026-12-02" }), fm);
  const back = rebaseOiOnPrevClose(fm, null, { dataDate: "2026-12-02" });
  assert.equal(back.priceChangeBase, "SESSION_OPEN");
  assert.equal(back.priceChange, 120);
  assert.equal(back.sessionPriceChange, undefined);
  // NSE's own change vs previous close is left alone.
  assert.equal(rebaseOiOnPrevClose(LIVE_2DEC, D1DEC, { dataDate: "2026-12-02" }).priceChange, -352.1);
});

test("a cached (stale) snapshot is never re-based", () => {
  const fm = rebaseOiOnPrevClose({ ...LIVE_2DEC, isStale: true }, D1DEC, { dataDate: "2026-12-02" });
  assert.equal(fm.oiChangeBase, "SESSION_OPEN");
  assert.match(fm.oiChangeNote, /cached snapshot/);
  assert.equal(fm.combinedOiChangePct, 3.01);
});

test("before 09:15 on a session day the feed is the previous session's", () => {
  assert.equal(liveDataSessionDate("2026-12-02", 8 * 60 + 30), "2026-12-01");
  assert.equal(liveDataSessionDate("2026-12-02", 9 * 60 + 15), "2026-12-02");
  assert.equal(liveDataSessionDate("2026-12-07", 9 * 60), "2026-12-04");
});
