// The weekday session clock by date (NSE closing-session change of 7-Dec-2026).
import test from "node:test";
import assert from "node:assert/strict";
import { sessionRegime, weekdayClock, fnoCloseMinsFor, fnoCloseTimeStrFor, expectedWeekdayTicks, istIsoDate, REGIME, CAS_1545_FROM } from "../src/sessionClock.js";
import { isSessionLiveNow } from "../src/marketCalendar.js";
import { computeDataQuality } from "../src/dataQuality.js";
import { buildTodayEodRow, sessionClosingPrint, eodFreshDataMins, eodSessionTimes } from "../src/eodTrackRecord.js";
import { currentTickMinute } from "../api/poll.js";
import { getMarketSessionInfo } from "../api/nifty-oi.js";
import { isLiveAt } from "../api/collector-status.js";

const at = (iso, hhmm) => Date.parse(`${iso}T${hhmm}:00+05:30`);

test("regime by date: 15:40 close until Fri 4-Dec-2026, 15:45 from Mon 7-Dec-2026", () => {
  assert.equal(CAS_1545_FROM, "2026-12-07");
  assert.equal(sessionRegime("2026-11-12"), REGIME.CAS_1540);
  assert.equal(sessionRegime("2026-12-04"), REGIME.CAS_1540);
  assert.equal(sessionRegime("2026-12-07"), REGIME.CAS_1545);
  assert.equal(fnoCloseMinsFor("2026-12-04"), 940);
  assert.equal(fnoCloseMinsFor("2026-12-07"), 945);
  assert.equal(fnoCloseTimeStrFor("2026-12-08"), "15:45");
  assert.equal(expectedWeekdayTicks("2026-12-04"), 386);
  assert.equal(expectedWeekdayTicks("2026-12-07"), 391);
  // No date → today's regime (live callers that pass none get the clock in force now).
  assert.equal(sessionRegime(null, at("2026-12-07", "10:00")), REGIME.CAS_1545);
  assert.equal(sessionRegime(undefined, at("2026-12-04", "10:00")), REGIME.CAS_1540);
  assert.equal(istIsoDate(Date.parse("2026-12-06T20:00:00Z")), "2026-12-07", "01:30 IST on 7-Dec");
  const c = weekdayClock("2026-12-07");
  assert.deepEqual([c.spotLastLiveMins, c.spotFreezeStartMins, c.spotFreezeEndMins, c.officialCloseMins, c.futVwapStartMins, c.expiringIndexCloseMins], [930, 931, 941, 940, 915, 930]);
});

test("live gates run to 15:45 from 7-Dec-2026 and stay at 15:40 for older dates", () => {
  assert.equal(isSessionLiveNow(at("2026-12-07", "15:45")), true);
  assert.equal(isSessionLiveNow(at("2026-12-07", "15:46")), false);
  assert.equal(isSessionLiveNow(at("2026-12-04", "15:41")), false);
  const live = getMarketSessionInfo(at("2026-12-07", "15:43"));
  assert.equal(live.isLiveMarket, true);
  assert.equal(live.tradingWindow, "09:15 - 15:45 IST");
  assert.equal(getMarketSessionInfo(at("2026-12-07", "15:46")).isPostMarketSettled, true);
  assert.equal(getMarketSessionInfo(at("2026-12-04", "15:43")).isLiveMarket, false);
  assert.equal(getMarketSessionInfo(at("2026-12-04", "10:00")).tradingWindow, "09:15 - 15:40 IST");
  assert.equal(currentTickMinute(at("2026-12-07", "15:44"), {}), 944, "15:41–15:45 are their own minutes, not clamped to 15:40");
  assert.equal(currentTickMinute(at("2026-12-07", "15:59"), {}), 945);
  assert.equal(currentTickMinute(at("2026-12-04", "15:44"), {}), 940);
  assert.equal(isLiveAt({ date: "2026-12-07", minutes: 944 }), true);
  assert.equal(isLiveAt({ date: "2026-12-04", minutes: 944 }), false);
});

test("data quality expects 391 ticks for a full day from 7-Dec-2026, 386 before", () => {
  const full = (to) => Array.from({ length: to - 555 + 1 }, (_, i) => ({ minutes: 555 + i, spot: 25000, futPrice: 25100 }));
  const n = computeDataQuality({ timeline: full(945), nowMins: 945, isLive: false, isoDate: "2026-12-07" });
  assert.equal(n.expectedTicks, 391);
  assert.equal(n.coveragePct, 100);
  const o = computeDataQuality({ timeline: full(940), nowMins: 945, isLive: false, isoDate: "2026-11-12" });
  assert.equal(o.expectedTicks, 386);
  assert.equal(o.coveragePct, 100);
  const short = computeDataQuality({ timeline: full(940), nowMins: 945, isLive: false, isoDate: "2026-12-07" });
  assert.equal(short.expectedTicks, 391);
  assert.ok(short.coveragePct < 100, "a 7-Dec day that stops at 15:40 is missing 15:41–15:45");
});

const D = "2026-12-07";
const decision = (bias, verdict) => ({ verdict, bias, score: bias === "NEUTRAL" ? 0 : 3, conviction: 60, sizing: "1x", pcr: 1.1, deltaPcr: 1.2, action: verdict, audit: [], isClosingDataValid: true });
const step = (nowMins, dec, spot, dataMins, existing) => buildTodayEodRow({
  todayIso: D, nowMins, timeStr: `${Math.floor(nowMins / 60)}:${String(nowMins % 60).padStart(2, "0")}`, dayName: "Monday",
  spot, floorStrike: 24900, roofStrike: 25200, eodDecision: dec, existing, spotIsReal: true, nseDataMins: dataMins,
});

test("EOD from 7-Dec-2026: the 15:38 verdict is held and the official close (data time ≥ 15:40) becomes the entry", () => {
  assert.equal(eodFreshDataMins(D), 940);
  assert.equal(eodFreshDataMins("2026-11-12"), 930);
  assert.equal(eodSessionTimes(D).closeMins, 945);
  assert.equal(eodSessionTimes(D).finalMins, 938, "the verdict is still final at 15:38, after the 15:31–15:37 carry window");
  let row = step(937, decision("BULLISH", "CARRY NIFTY CE (BTST)"), 25000, 930, null);
  assert.equal(row.outcome, "IN_PROGRESS");
  assert.equal(row.verdictLock, undefined);
  row = step(938, decision("BULLISH", "CARRY NIFTY CE (BTST)"), 25000, 930, row);
  assert.equal(row.outcome, "IN_PROGRESS", "15:30 data is the last continuous print, not the official close");
  assert.equal(row.verdictLock.bias, "BULLISH");
  assert.equal(row.verdictLock.at, "15:38");
  row = step(940, decision("NEUTRAL", "EXIT TO CASH / DO NOT CARRY"), 25000, 935, row);
  assert.equal(row.outcome, "IN_PROGRESS");
  assert.equal(row.bias, "BULLISH", "a later flip does not replace the verdict that was acted on");
  row = step(942, decision("NEUTRAL", "EXIT TO CASH / DO NOT CARRY"), 25050.5, 941, row);
  assert.equal(row.provisional, false);
  assert.equal(row.outcome, "PENDING", "carry row from the held BULLISH verdict");
  assert.equal(row.verdict, "CARRY NIFTY CE (BTST)");
  assert.equal(row.entrySpot, 25050.5, "the official close");
  assert.equal(row.entryUnverified, undefined);
  assert.match(row.notes, /verdict as at 15:38 IST/);
  const later = step(944, decision("BEARISH", "CARRY NIFTY PE (STBT)"), 25060, 944, row);
  assert.equal(later.entrySpot, 25050.5, "a final row is never moved");
  assert.equal(later.bias, "BULLISH");
});

test("EOD from 7-Dec-2026: no official-close data by the 15:45 close → finalised there, entry unverified", () => {
  let row = step(938, decision("NEUTRAL", "EXIT TO CASH / DO NOT CARRY"), 25000, 930, null);
  row = step(944, decision("NEUTRAL", "EXIT TO CASH / DO NOT CARRY"), 25020, 930, row);
  assert.equal(row.outcome, "IN_PROGRESS");
  row = step(945, decision("NEUTRAL", "EXIT TO CASH / DO NOT CARRY"), 25020, 930, row);
  assert.equal(row.provisional, false);
  assert.equal(row.outcome, "PRESERVED_CASH");
  assert.equal(row.entrySpot, 25020);
  assert.equal(row.entryUnverified, true);
  assert.match(row.notes, /15:38 to 15:45 IST/);
});

test("EOD before 7-Dec-2026 is unchanged: final at 15:38 once the data time is past 15:30", () => {
  const row = buildTodayEodRow({ todayIso: "2026-12-04", nowMins: 938, timeStr: "15:38", dayName: "Friday", spot: 25698.9, floorStrike: 25500, roofStrike: 26200,
    eodDecision: decision("NEUTRAL", "EXIT TO CASH / DO NOT CARRY"), existing: null, spotIsReal: true, nseDataMins: 935 });
  assert.equal(row.provisional, false);
  assert.equal(row.entrySpot, 25698.9);
  assert.equal(row.verdictLock, undefined);
});

test("closing print from 7-Dec-2026: the 15:41–15:45 value that differs from the stale 15:31–15:40 print", () => {
  const tk = (m, spot, extra = {}) => ({ minutes: m, time: `15:${String(m - 900).padStart(2, "0")}`, spot, isLiveTick: true, ...extra });
  const stale = Array.from({ length: 10 }, (_, i) => tk(931 + i, 25010));
  assert.equal(sessionClosingPrint([tk(929, 25005), tk(930, 25010), ...stale, tk(941, 25010), tk(943, 25033.4), tk(945, 25033.4)], D).spot, 25033.4);
  assert.equal(sessionClosingPrint([tk(930, 25010), ...stale], D), null, "no published close yet");
  assert.equal(sessionClosingPrint([tk(930, 25010), ...stale, tk(946, 25040)], D), null, "after the 15:45 close");
});

test("EOD from 7-Dec-2026: a spot equal to the stale 15:30 print is not the official close; the timeline's closing print is", () => {
  let row = step(938, decision("BULLISH", "CARRY NIFTY CE (BTST)"), 25000, 930, null);
  const stale = buildTodayEodRow({ todayIso: D, nowMins: 941, timeStr: "15:41", dayName: "Monday", spot: 25000, floorStrike: 24900, roofStrike: 25200,
    eodDecision: decision("BULLISH", "CARRY NIFTY CE (BTST)"), existing: row, spotIsReal: true, nseDataMins: 941, staleSpot: 25000 });
  assert.equal(stale.outcome, "IN_PROGRESS", "fresh time but the stale print: not verified");
  const viaPrint = buildTodayEodRow({ todayIso: D, nowMins: 942, timeStr: "15:42", dayName: "Monday", spot: 25000, floorStrike: 24900, roofStrike: 25200,
    eodDecision: decision("NEUTRAL", "EXIT TO CASH / DO NOT CARRY"), existing: stale, spotIsReal: true, nseDataMins: null, staleSpot: 25000,
    closingPrint: { spot: 25041.2, minutes: 941, time: "15:41" } });
  assert.equal(viaPrint.provisional, false);
  assert.equal(viaPrint.outcome, "PENDING");
  assert.equal(viaPrint.entrySpot, 25041.2);
  assert.equal(viaPrint.entryUnverified, undefined);
  assert.equal(viaPrint.bias, "BULLISH");
});

test("EOD from 7-Dec-2026: a held-verdict row left IN_PROGRESS is finalised the next session from its lock", async () => {
  const { settleStaleProvisionalRows } = await import("../src/eodTrackRecord.js");
  let row = step(938, decision("BEARISH", "CARRY NIFTY PE (STBT)"), 25000, 930, null);
  row = step(944, decision("NEUTRAL", "EXIT TO CASH / DO NOT CARRY"), 25000, 930, row);
  assert.equal(row.outcome, "IN_PROGRESS");
  const tk = (m, spot) => ({ minutes: m, time: `15:${String(m - 900).padStart(2, "0")}`, spot, isLiveTick: true });
  const tl = [tk(930, 25000), ...Array.from({ length: 10 }, (_, i) => tk(931 + i, 25000)), tk(941, 24980.5)];
  const [withTl] = settleStaleProvisionalRows([row], "2026-12-08", { [D]: tl });
  assert.equal(withTl.outcome, "PENDING");
  assert.equal(withTl.bias, "BEARISH");
  assert.equal(withTl.entrySpot, 24980.5);
  assert.equal(withTl.entryUnverified, undefined);
  const [noTl] = settleStaleProvisionalRows([row], "2026-12-08");
  assert.equal(noTl.outcome, "PENDING");
  assert.equal(noTl.entrySpot, 25000);
  assert.equal(noTl.entryUnverified, true);
  const old = { ...row, isoDate: "2026-12-04", id: "eod_2026-12-04", verdictLock: undefined };
  assert.equal(settleStaleProvisionalRows([old], "2026-12-07")[0].outcome, "UNRESOLVED", "older dates keep the old rule");
});
