/**
 * Daily information alerts (src/dailyAlerts.js): the 14:45 Trend/Range final reading and the 15:35
 * "price up, PCR down" and "price down, PCR up" checks. Windows, the comparison rules, one send a day, release on a failed send,
 * and Telegram legacy-Markdown safety. All I/O injected.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  dailyAlertMinute, inDayTypeWindow, inPcrWindow, isoOfExpiry, dayLabel, buildDayTypeFinalText,
  previousCloseRow, evaluatePcrDivergence, buildPcrDivergenceText, dispatchDailyAlerts, dailyAlertSwitches,
  dayTypeClaimKey, pcrClaimKey, pcrUpClaimKey, buildPcrUpText,
} from "../src/dailyAlerts.js";
import { readPcrDay } from "../src/pcrDay.js";

// Telegram legacy Markdown: *, _ and ` must be paired (same checker idea as telegramMarkdown.test.js).
function markdownError(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && "_*`[".includes(s[i + 1])) { i++; continue; }
    if (c === "*" || c === "_" || c === "`") {
      const end = s.indexOf(c, i + 1);
      if (end < 0) return `unclosed ${c} at ${i}`;
      i = end;
    }
  }
  return null;
}

// The dashboard's own 24-Dec-2026 reading (frozen at 14:45).
const DAY_24 = { status: "OK", type: "TREND", trendPct: 86, basePct: 33, dir: "DOWN", strong: true, continuePct: 49, price: 25284.2, open: 25490.5, high: 25496.3, low: 25261.8, vix: 13.13, band50: [25225, 25343], band80: [25189, 25379], movedPts: -206.2, rangePts: 234.5, vixDayPts: 209, date: "2026-12-24", at: "14:45", frozen: true };
// eodHistory is newest first, as served.
const HIST = [
  { isoDate: "2026-12-22", entrySpot: 25465.2, pcr: 0.99, provisional: false },
  { isoDate: "2026-12-21", entrySpot: 25562.55, pcr: 0.56, provisional: false },
];

test("windows: 14:45-14:59 and 15:35-15:44 only", () => {
  for (const [m, want] of [[884, false], [885, true], [899, true], [900, false], [934, false], [935, true], [944, true], [945, false], [NaN, false]]) {
    assert.equal(dailyAlertMinute(m), want, `minute ${m}`);
  }
  assert.equal(inDayTypeWindow(935), false);
  assert.equal(inPcrWindow(885), false);
});

test("date helpers", () => {
  assert.equal(isoOfExpiry("29-Dec-2026"), "2026-12-29");
  assert.equal(isoOfExpiry("5-jan-2027"), "2027-01-05");
  assert.equal(isoOfExpiry("2026-12-29"), null);
  assert.equal(dayLabel("2026-12-28"), "Mon 28-Dec");
});

test("Trend/Range final text: the 24-Dec reading", () => {
  const t = buildDayTypeFinalText(DAY_24, "2026-12-24");
  assert.match(t, /Final reading 14:45\* — Thu 24-Dec/);
  assert.match(t, /Trend day likely \(down\)\* — trend-day odds 86% \(any day: 33%\)/);
  assert.match(t, /−206 pts from the open 25,491, range 235 pts/);
  assert.match(t, /25,225–25,343 \(50%\) · 25,189–25,379 \(80%\)/);
  assert.match(t, /77% of the time, a reading of Range 7%/);
  assert.doesNotMatch(t, /not a trade signal|not advice/i, "owner: no disclaimer lines");
  assert.equal(markdownError(t), null);
  // Range and undecided readings have no direction; no reading → no message.
  assert.match(buildDayTypeFinalText({ ...DAY_24, type: "RANGE", trendPct: 12 }, "2026-12-24"), /Range day likely\* — trend-day odds 12%/);
  assert.equal(buildDayTypeFinalText({ status: "LATE", message: "x" }, "2026-12-24"), null);
  assert.equal(buildDayTypeFinalText({ ...DAY_24, type: "EARLY", trendPct: null }, "2026-12-24"), null);
});

test("previous close row: newest settled row before the date", () => {
  const rows = [{ isoDate: "2026-12-23", entrySpot: 25526, pcr: 0.84, provisional: true }, ...HIST];
  assert.deepEqual(previousCloseRow(rows, "2026-12-23"), { date: "2026-12-22", close: 25465.2, pcr: 0.99 });
  assert.deepEqual(previousCloseRow(rows, "2026-12-24"), { date: "2026-12-22", close: 25465.2, pcr: 0.99 }, "provisional rows are skipped");
  assert.equal(previousCloseRow([{ isoDate: "2026-12-22", entrySpot: 0, pcr: 0.9 }], "2026-12-23"), null);
  assert.equal(previousCloseRow(null, "2026-12-23"), null);
});

test("price up, PCR down: the owner's 23-Dec example matches (large drop)", () => {
  const e = evaluatePcrDivergence({ date: "2026-12-23", spot: 25526, pcr: 0.84, expiry: "29-Dec-2026", eodHistory: HIST });
  assert.equal(e.status, "MATCH");
  assert.equal(e.large, true);
  assert.equal(Math.round(e.movePts * 10) / 10, 60.8);
  assert.equal(Math.round(e.pcrChangePct), -15);
  const t = buildPcrDivergenceText(e, "15:35");
  assert.match(t, /Price up, PCR down\* — your 15:35 check, Wed 23-Dec/);
  assert.match(t, /Nifty \*25,526\* at 15:35: \+61 pts \(\+0\.24%\) vs the Tue 22-Dec close 25,465/);
  assert.match(t, /PCR \*0\.84\*: -15% vs the Tue 22-Dec close reading 0\.99 \(expiry 29-Dec\)/);
  assert.match(t, /25 days like this \(price up, PCR down 10% or more\)\. The next day Nifty fell 11 times and rose 14; it fell 1% or more once/);
  assert.doesNotMatch(t, /not a trade signal|not advice/i, "owner: no disclaimer lines");
  assert.equal(markdownError(t), null);
});

test("price up, PCR down: the other cases", () => {
  const base = { date: "2026-12-23", expiry: "29-Dec-2026", eodHistory: HIST };
  const small = evaluatePcrDivergence({ ...base, spot: 25500, pcr: 0.95 });
  assert.equal(small.status, "MATCH");
  assert.equal(small.large, false);
  assert.match(buildPcrDivergenceText(small), /12 days like this \(price up, PCR down 2–10%\)\. The next day Nifty fell 4 times and rose 8; it never fell 1% or more/);
  assert.equal(evaluatePcrDivergence({ ...base, spot: 25400, pcr: 0.84 }).status, "NO_MATCH", "price down");
  assert.equal(evaluatePcrDivergence({ ...base, spot: 25465.2, pcr: 0.84 }).status, "NO_MATCH", "price unchanged");
  assert.equal(evaluatePcrDivergence({ ...base, spot: 25526, pcr: 0.98 }).status, "NO_MATCH", "a 1% fall is noise");
  assert.equal(evaluatePcrDivergence({ ...base, spot: 25526, pcr: 1.1 }).status, "NO_MATCH", "PCR up");
  assert.equal(evaluatePcrDivergence({ ...base, date: "2026-12-29", expiry: "29-Dec-2026", spot: 25526, pcr: 0.5 }).status, "SKIP", "expiry day");
  // After 15:30 on an expiry day the pushed chain may already be next week's: the calendar still skips.
  assert.equal(evaluatePcrDivergence({ ...base, date: "2026-12-29", expiry: "05-Jan-2027", spot: 25526, pcr: 0.5 }).status, "SKIP", "expiry day, chain rolled");
  // Monday 23-Nov-2026: the trading day before the Tuesday holiday (24-Nov) was that week's expiry.
  assert.equal(evaluatePcrDivergence({ ...base, date: "2026-11-23", expiry: "01-Dec-2026", spot: 25526, pcr: 0.5 }).status, "SKIP", "holiday-shifted expiry");
  assert.equal(evaluatePcrDivergence({ ...base, eodHistory: [], spot: 25526, pcr: 0.5 }).status, "SKIP");
  assert.equal(evaluatePcrDivergence({ ...base, date: "2026-12-30", expiry: "05-Jan-2027", spot: 25526, pcr: 0.5 }).status, "SKIP", "yesterday's row is missing: never an older close");
  assert.equal(evaluatePcrDivergence({ ...base, spot: null, pcr: 0.5 }).status, "SKIP");
  assert.equal(evaluatePcrDivergence({ ...base, spot: 25526, pcr: null }).status, "SKIP");
});

function fakeDeps({ failSends = 0 } = {}) {
  const kv = new Map();
  const sent = [];
  let fails = failSends;
  const calls = { setNx: 0, del: 0, send: 0 };
  return {
    kv, sent, calls,
    deps: {
      setNx: async (k, v) => { calls.setNx++; if (kv.has(k)) return false; kv.set(k, v); return true; },
      del: async (k) => { calls.del++; return kv.delete(k) ? 1 : 0; },
      send: async (t) => { calls.send++; if (fails > 0) { fails--; return false; } sent.push(t); return true; },
    },
  };
}

test("dispatch: once a day, retried after a failed send, quiet outside the windows", async () => {
  const f = fakeDeps({ failSends: 1 });
  const at = (minutes) => dispatchDailyAlerts({ date: "2026-12-23", minutes, timeStr: "x", dayType: DAY_24, spot: 25526, pcr: 0.84, expiry: "29-Dec-2026", eodHistory: HIST, deps: f.deps });
  assert.deepEqual(await at(800), { dayType: { status: "NOT_DUE" }, pcr: { status: "NOT_DUE" }, pcrUp: { status: "NOT_DUE" } });
  assert.equal(f.calls.setNx, 0);
  assert.equal((await at(885)).dayType.status, "SEND_FAILED_RELEASED");
  assert.equal(f.kv.has(dayTypeClaimKey("2026-12-23")), false, "claim released after the failed send");
  assert.equal((await at(886)).dayType.status, "SENT");
  assert.equal((await at(887)).dayType.status, "ALREADY_SENT");
  assert.equal(f.sent.length, 1);
  assert.equal((await at(935)).pcr.status, "SENT");
  assert.equal((await at(936)).pcr.status, "ALREADY_SENT");
  assert.equal(f.kv.has(pcrClaimKey("2026-12-23")), true);
  assert.equal(f.sent.length, 2);
});

test("dispatch: switches, missing readings and failing stores never throw", async () => {
  const f = fakeDeps();
  const r = await dispatchDailyAlerts({ date: "2026-12-24", minutes: 935, spot: 25526, pcr: 0.84, expiry: "29-Dec-2026", eodHistory: HIST, enabled: { pcr: false }, deps: f.deps });
  assert.equal(r.pcr.status, "NOT_DUE");
  assert.equal((await dispatchDailyAlerts({ date: "2026-12-24", minutes: 890, dayType: { status: "LATE" }, deps: f.deps })).dayType.status, "NO_READING");
  const boom = { setNx: async () => { throw new Error("redis down"); }, del: async () => 0, send: async () => true };
  assert.equal((await dispatchDailyAlerts({ date: "2026-12-24", minutes: 885, dayType: DAY_24, deps: boom })).dayType.status, "CLAIM_ERROR");
  assert.equal(f.sent.length, 0);
  assert.deepEqual(dailyAlertSwitches({}), { dayType: true, pcr: true });
  assert.deepEqual(dailyAlertSwitches({ DAYTYPE_FINAL_ALERT: "off", PCR_DIVERGENCE_ALERT: "false" }), { dayType: false, pcr: false });
});

// 29-Dec-2026, the day the owner asked about: an expiry day, Nifty 168 points down, the page's PCR 0.95 → 0.96
// (the second from the 5-Jan expiry), that expiry alone 0.71 on both days.
const chainOf = (put, call, dPut, dCall) => [{ strikePrice: 25200, PE: { openInterest: put, changeinOpenInterest: dPut }, CE: { openInterest: call, changeinOpenInterest: dCall } }];
const DAY_29 = readPcrDay({ date: "2026-12-29", spot: 25223, pcr: 0.96, rows: chainOf(710, 1000, 355, 500), expiry: "05-Jan-2027", eodHistory: [{ isoDate: "2026-12-28", entrySpot: 25390.65, pcr: 0.95, provisional: false }] });

test("price down, PCR up: the 29-Dec text, three short lines, no disclaimer", () => {
  const t = buildPcrUpText(DAY_29, { timeStr: "15:35" });
  assert.equal(t.split("\n").length, 3);
  assert.match(t, /^📈 \*Price down, PCR up\* — Tue 29-Dec, 15:35\n/);
  assert.match(t, /Nifty \*25,223\*, 168 below the Mon 28-Dec close\. \*PCR 0\.96, was 0\.95 \(5-Jan expiry alone: 0\.71, was 0\.71\)\*\./);
  assert.match(t, /34 times out of 59 \(58%; after other down days 52%\)\.$/);
  assert.doesNotMatch(t, /advice|signal/i);
  assert.equal(markdownError(t), null);
  assert.match(buildPcrUpText(DAY_29, { shortStopped: true }), /The score wanted a short tonight; your rule stopped it\.$/);
  assert.match(buildPcrUpText(DAY_29, { shortStopped: true, shortSentAt: "15:33 IST" }), /52%\)\. The short call was already sent at 15:33 IST\.$/);
});

test("price down, PCR up: any rise counts; price up, a flat or a lower PCR and a missing reading do not", () => {
  const eodHistory = [{ isoDate: "2026-12-28", entrySpot: 25390.65, pcr: 0.95, provisional: false }];
  const at = (o) => buildPcrUpText(readPcrDay({ date: "2026-12-29", spot: 25300, pcr: 0.96, rows: null, expiry: "05-Jan-2027", eodHistory, ...o }));
  assert.match(at({}), /PCR 0\.96, was 0\.95\*/);
  assert.equal(at({ spot: 25400 }), null, "price up");
  assert.equal(at({ pcr: 0.95 }), null, "PCR flat");
  assert.equal(at({ pcr: 0.9 }), null, "PCR down");
  assert.match(at({ pcr: 0.9, rows: chainOf(800, 1000, 100, 0) }), /5-Jan expiry alone: 0\.80, was 0\.70/, "the same expiry rose");
  assert.equal(at({ spot: null }), null);
  assert.equal(at({ eodHistory: [] }), null);
  assert.equal(buildPcrUpText(null), null);
});

test("dispatch: price down, PCR up goes out once at 15:35, on an expiry day too", async () => {
  const f = fakeDeps({ failSends: 1 });
  const at = (minutes) => dispatchDailyAlerts({ date: "2026-12-29", minutes, timeStr: "15:35", spot: 25223, pcr: 0.6, expiry: "29-Dec-2026", eodHistory: HIST, pcrDay: DAY_29, deps: f.deps });
  assert.equal((await at(934)).pcrUp.status, "NOT_DUE");
  assert.equal((await at(935)).pcrUp.status, "SEND_FAILED_RELEASED");
  const r = await at(936);
  assert.equal(r.pcrUp.status, "SENT");
  assert.equal(r.pcr.status, "SKIP", "the other check still skips expiry days");
  assert.equal((await at(937)).pcrUp.status, "ALREADY_SENT");
  assert.equal(f.kv.has(pcrUpClaimKey("2026-12-29")), true);
  assert.equal(f.sent.length, 1);
  assert.equal((await dispatchDailyAlerts({ date: "2026-12-30", minutes: 935, eodHistory: HIST, pcrDay: { ok: false, reason: "x" }, deps: f.deps })).pcrUp.status, "SKIP");
});
