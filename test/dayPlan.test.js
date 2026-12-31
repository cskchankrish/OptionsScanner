// The day view (src/dayPlan.js): the 10:00 plan, the headline and the levels that change it.
import test from "node:test";
import assert from "node:assert/strict";
import { computeDayPlan, planRelation, planStatus, planTelegramLine, planText, readPlan, valueArea } from "../src/dayPlan.js";
import { computeDayType, trendOddsAt } from "../src/dayTypeModel.js";
import { stepFixedRange } from "../src/dayRangeFixed.js";
import { dispatchTurnAlert } from "../src/turnTracker.js";
import { buildDayViewRead } from "../src/dayViewRead.js";
import { normalizePivots, readPivots, pivotAtLevel, pivotOdds, pivotText } from "../src/pivots.js";

// Thursday 24-Dec-2026, NSE:NIFTY 15-minute candles from 09:15 (TradingView): [open, high, low, close].
const THU = [[25488.7, 25496.25, 25418.25, 25462.6], [25464.4, 25474.45, 25412.65, 25414.25], [25413.8, 25415.4, 25376.8, 25386.35], [25386.05, 25393, 25356.25, 25366.25], [25366.2, 25366.2, 25314.6, 25333.5], [25333.25, 25339.5, 25315, 25327.9], [25328.3, 25336.85, 25285.25, 25290.45], [25290.2, 25353, 25287.05, 25350.7], [25350.45, 25364, 25333.1, 25343.05], [25343.75, 25349.8, 25327.1, 25329.6], [25329.9, 25353.05, 25307.25, 25311.3], [25311.35, 25343.65, 25307.5, 25327.1], [25327.15, 25331.5, 25307.5, 25318.4], [25318.35, 25324.1, 25292.3, 25316], [25316.1, 25334.3, 25294.25, 25315.3], [25315.15, 25323, 25302.45, 25307.7], [25307.85, 25348.35, 25300.6, 25303.25], [25303.35, 25305, 25261.8, 25276.2], [25276, 25290.55, 25264.8, 25265.8], [25265.45, 25286.4, 25262.15, 25280.1], [25280.65, 25297.8, 25264.9, 25274.85], [25273.7, 25296.45, 25266.6, 25285.35], [25285.1, 25295.6, 25274.65, 25274.7], [25275.25, 25278.75, 25253.35, 25271.9], [25272.2, 25277.8, 25253, 25263.65]];
/** One reading a minute: open, high, low in the first three minutes, then the close. */
const ticksOf = (candles, upTo = 930) => candles.flatMap(([o, h, l, c], i) => Array.from({ length: 15 }, (_, k) => ({ minutes: 555 + i * 15 + k, spot: k === 0 ? o : k === 1 ? h : k === 2 ? l : c }))).filter((t) => t.minutes < upTo);
const OFFICIAL = { status: "OK", date: "2026-12-24", high: 25496.3, low: 25412.7 };
const thuFixed = stepFixedRange({ dayType: { ...computeDayType({ minutes: 600, price: 25386.35, open: 25488.7, high: 25496.25, low: 25376.8, vix: 13.14 }), date: "2026-12-24" }, date: "2026-12-24", minutes: 600, spot: 25386.35, high: 25496.25, low: 25376.8 });
const plan = (f, x = {}) => ({ ...f, band50: x.band50 || f.band50, band80: x.band80 || f.band80, trendP: x.p ?? f.trendP });

const run = (candles, nowMins, dayFixed, x = {}) => computeDayPlan({ timeline: ticksOf(candles, nowMins), nowMins, official: OFFICIAL, dayFixed, ...x });
const seq = (v) => v.changes.map((c) => `${c.at} ${c.label}`);
const levels = (v) => v.levels.map((x) => `${x.side} ${x.level} ${x.to}`);

test("Thursday: a trend-down plan at 10:00, bearish all day, with the last hour's high as the next level", () => {
  assert.equal(thuFixed.status, "OK");
  assert.ok(thuFixed.trendP >= 0.42, `odds ${thuFixed.trendP}`);
  assert.equal(thuFixed.open, 25488.7);
  const noon = run(THU, 735, thuFixed); // 12:15 passed: the 12:00 candle is complete
  assert.equal(noon.headline.label, "LIKELY BEARISH");
  assert.equal(noon.headline.since, "10:00");
  assert.equal(noon.nextCheck, "12:30");
  // The 25,360 zone (high of the 11:15 to 12:00 candles), then the middle of the opening range.
  assert.deepEqual(levels(noon), [`above ${Math.round(25364 * 1.0005)} EARLY BULLISH`, "above 25455 RANGING, plan cancelled"]);
  assert.equal(planStatus(noon), "Valid until a 15-minute close above 25,455");
  // By 15:00 the resistance has moved down to the 25,300 zone (high of the 14:00 to 14:45 candles).
  assert.equal(run(THU, 900, thuFixed).levels[0].level, Math.round(25297.8 * 1.0005));
  const end = computeDayPlan({ timeline: ticksOf(THU), official: OFFICIAL, dayFixed: thuFixed });
  assert.deepEqual(seq(end), ["10:00 LIKELY BEARISH"]);
  assert.equal(end.over, true);
  assert.equal(end.nextCheck, null);
  assert.equal(planStatus(end), "Held to the close");
});

test("right after 10:00 the opening candle's high is past the cancel level, so only the cancel level is shown", () => {
  assert.deepEqual(levels(run(THU, 615, thuFixed)), ["above 25455 RANGING, plan cancelled"]);
});

test("a break of the last hour's high makes it early bullish; back below its low, likely bearish again", () => {
  const f = plan(thuFixed, { p: 0.55 });
  // 10:00-11:00 falls, then a candle closes above the last hour's high, then one closes below its low.
  const c = [...THU.slice(0, 7), [25290, 25415, 25288, 25410], [25410, 25412, 25385, 25395], [25395, 25396, 25260, 25265]];
  const early = run(c, 675, f);
  assert.equal(early.headline.label, "EARLY BULLISH");
  assert.equal(planStatus(early), "Under test; it fails on a 15-minute close above 25,455");
  assert.deepEqual(levels(early), ["above 25455 RANGING, plan cancelled", `below ${Math.round(25285.25 * 0.9995)} LIKELY BEARISH`]);
  assert.deepEqual(seq(run(c, 705, f)), ["10:00 LIKELY BEARISH", "11:15 EARLY BULLISH", "11:45 LIKELY BEARISH"]);
});

test("a close past the middle of the opening range cancels a trend plan: the 10:00 range rules take over", () => {
  const c = [...THU.slice(0, 7), [25290, 25470, 25288, 25465]];
  const wide = run(c, 675, plan(thuFixed, { p: 0.55, band50: [25250, 25520], band80: [25170, 25600] }));
  assert.equal(wide.headline.label, "RANGING");
  assert.equal(planStatus(wide), "Cancelled at 11:15");
  assert.deepEqual(levels(wide), ["above 25520 LIKELY BULLISH", "below 25250 LIKELY BEARISH"]);
  // A 10:00 range that ends below the middle: the headline turns bullish at the cancel level, and says so before.
  const f = plan(thuFixed, { p: 0.55, band50: [25330, 25440], band80: [25300, 25480] });
  assert.deepEqual(levels(run(THU, 735, f)).at(-1), "above 25455 LIKELY BULLISH, plan cancelled");
  assert.equal(run(c, 675, f).headline.label, "LIKELY BULLISH");
});

test("a range plan: ranging inside the 10:00 range, likely outside it, ranging again back inside", () => {
  const f = plan(thuFixed, { p: 0.2, band50: [25300, 25450], band80: [25200, 25550] });
  const flat = [25380, 25395, 25365, 25382];
  const c = [...THU.slice(0, 3), flat, flat, [25382, 25470, 25380, 25462], flat];
  const a = run(c, 630, f);
  assert.equal(a.headline.label, "RANGING");
  assert.equal(a.place, "inside value");
  assert.deepEqual(levels(a), ["above 25450 LIKELY BULLISH", "below 25300 LIKELY BEARISH"]);
  assert.equal(planText(a.plan), "RANGE DAY 25,300–25,450, trend odds 20% (usual: 33%)");
  assert.equal(planStatus(a), "Valid until a 15-minute close outside it");
  assert.match(planText({ ...a.plan, p: 0.38 }), /38% \(usual: 33%\), so watch the edges$/);
  const b = run(c, 645, f);
  assert.equal(b.headline.label, "LIKELY BULLISH");
  assert.equal(b.levels[0].to, "RANGING");
  assert.equal(planStatus(b), "Range broken at 10:45");
  const back = run(c, 660, f);
  assert.equal(back.headline.label, "RANGING");
  assert.equal(planStatus(back), "Range broken at 10:45, back inside since 11:00");
});

test("a broken range uses the last hour's level too, so the next level never stays far behind", () => {
  const f = plan(thuFixed, { p: 0.2, band50: [25340, 25440], band80: [25300, 25500] });
  const fall = [[25386, 25390, 25320, 25325], [25325, 25330, 25270, 25275], [25275, 25280, 25230, 25235], [25235, 25240, 25190, 25195], [25195, 25200, 25150, 25155]];
  const down = run([...THU.slice(0, 3), ...fall], 675, f);
  assert.equal(down.headline.label, "LIKELY BEARISH");
  assert.deepEqual(levels(down), [`above ${Math.round(25330 * 1.0005)} EARLY BULLISH`, `above ${Math.round(25340 * 1.0005)} RANGING`]);
  const turn = run([...THU.slice(0, 3), ...fall, [25155, 25160, 25100, 25105], [25105, 25110, 25060, 25065], [25065, 25262, 25060, 25260]], 720, f);
  assert.deepEqual(seq(turn), ["10:00 RANGING", "10:15 LIKELY BEARISH", "12:00 EARLY BULLISH"]);
});

test("before 10:00 the morning read; after 10:15 without a plan it says so", () => {
  const m = run(THU, 595, { status: "EARLY" });
  assert.equal(m.phase, "MORNING");
  assert.equal(m.morning.bias, "BEARISH");
  assert.match(m.message, /10:00 plan decides/);
  assert.match(run(THU, 602, { status: "EARLY" }).message, /10:00 plan is being set/);
  const np = run(THU, 700, { status: "MISSED" });
  assert.equal(np.phase, "NO_PLAN");
  assert.match(np.message, /There is no 10:00 plan/);
  assert.equal(computeDayPlan({ timeline: [] }).status, "NO_DATA");
});

test("without a recorded opening range the plan still works, and the day's open cancels it", () => {
  const late = ticksOf(THU, 735).filter((t) => t.minutes >= 580);
  const v = computeDayPlan({ timeline: late, nowMins: 735, official: null, dayFixed: thuFixed });
  assert.equal(v.morning.status, "INSUFFICIENT_DATA");
  assert.equal(v.headline.label, "LIKELY BEARISH");
  assert.deepEqual([v.levels[1].level, v.levels[1].why], [25489, "the day's open"]);
  assert.equal(computeDayPlan({ timeline: late, nowMins: 735, official: null, dayFixed: null }).status, "INSUFFICIENT_DATA");
});

test("live trend odds are shown next to the plan, with a warning when they disagree with the headline", () => {
  const range = plan(thuFixed, { p: 0.2, band50: [25200, 25500], band80: [25100, 25600] });
  const odds = (dayFixed, dayType, x) => run(THU, 735, dayFixed, { dayType: { status: "OK", ...dayType }, ...x }).odds;
  assert.deepEqual(odds(range, { type: "TREND", trendPct: 62 }), { pct: 62, at: null, against: true });
  assert.equal(odds(range, { type: "RANGE", trendPct: 12 }).against, false);
  assert.equal(odds(thuFixed, { type: "RANGE", trendPct: 12 }).against, true);
  assert.equal(odds(thuFixed, { type: "TREND", trendPct: 70, frozen: true, at: "14:45" }).at, "14:45");
  assert.equal(odds(thuFixed, { type: "EARLY", trendPct: null }), null);
  assert.equal(odds(thuFixed, { type: "TREND", trendPct: 70, date: "2026-12-23" }, { date: "2026-12-24" }), null);
});

test("dates: an earlier session is over, and its plan is never used for another day", () => {
  const thu = computeDayPlan({ timeline: ticksOf(THU, 700), date: "2026-12-24", today: "2026-12-28", official: OFFICIAL, dayFixed: thuFixed });
  assert.equal(thu.over, true);
  assert.equal(thu.nextCheck, null);
  const mon = run(THU, 700, thuFixed, { date: "2026-12-28", today: "2026-12-28" });
  assert.equal(mon.phase, "NO_PLAN");
  assert.equal(mon.morning.range.source, "readings", "Thursday's official range is not used either");
});

test("only real readings count, and a candle without one near its end has no close", () => {
  const real = ticksOf(THU, 735);
  const drawn = [...real, { minutes: 700, spot: 25900, isLiveTick: false }, { minutes: 710, spot: 25900, synthetic: true }, { minutes: 760, spot: 25900 }];
  const at = (timeline) => computeDayPlan({ timeline, nowMins: 735, official: OFFICIAL, dayFixed: thuFixed });
  assert.deepEqual(at(drawn), at(real));
  // A spike above the cancel level in the last reading before a gap is not a 15-minute close.
  const gap = [...real.filter((t) => t.minutes < 700), { minutes: 700, spot: 25600 }, ...real.filter((t) => t.minutes >= 706)];
  assert.deepEqual(seq(at(gap)), ["10:00 LIKELY BEARISH"]);
});

test("a session saved before the plan existed: the odds are worked out from its 10:00 range", () => {
  const { trendP, open, vix, ...old } = thuFixed;
  const p = readPlan(old, { open: 25490.5, vix: 13.13 });
  assert.equal(p.reconstructed, true);
  assert.equal(p.mode, "TREND");
  assert.equal(p.dir, -1);
  assert.equal(readPlan(old, null), null, "no open price: no plan");
  assert.equal(readPlan({ status: "MISSED" }, null), null);
});

test("trend odds without the 10:15 start agree with the day-type reading from 10:15", () => {
  const i = { price: 25386.35, open: 25488.7, high: 25496.25, low: 25356.25, vix: 13.14 };
  assert.equal(Math.round(trendOddsAt(615, i) * 100), computeDayType({ minutes: 615, ...i }).trendPct);
  assert.ok(trendOddsAt(600, i) > 0 && trendOddsAt(600, i) < 1);
  assert.equal(trendOddsAt(500, i), null);
  assert.equal(trendOddsAt(600, { ...i, vix: 0 }), null);
});

test("value area: the 70% of readings around the busiest price", () => {
  const v = valueArea([...Array(35).fill({ s: 25300 }), ...Array(10).fill({ s: 25500 }), ...Array(5).fill({ s: 25100 })]);
  assert.equal(v.low, 25300);
  assert.ok(v.high <= 25310);
  assert.equal(valueArea([{ s: 25300 }]), null);
});

test("Turn Tracker Telegram: the day view and 10:00 plan are added, and a failure leaves the alert as it was", async () => {
  const view = computeDayPlan({ timeline: ticksOf(THU, 735), nowMins: 735, official: OFFICIAL, dayFixed: thuFixed });
  const tracker = { status: "OK", stage: "LIKELY_TURN", stageLabel: "LIKELY TURN", direction: "BULLISH", reason: "r",
    reference: { time: "10:45", kind: "low", price: 25300, minutes: 645 }, current: { price: 25350, time: "11:15" },
    futuresLeg: { movePts: 50, movePct: 0.2, oiPct: 1, oiFrom: 1, oiTo: 2, quadrant: "LONG_BUILDUP" },
    optionsLeg: { callLegDelta: 1, callFrom: 1, callTo: 2, putLegDelta: 1, putFrom: 1, putTo: 2, driver: "BOTH" } };
  assert.equal(planRelation(view, tracker), "runs against the day view");
  const line = planTelegramLine(view, tracker);
  assert.equal(line, [
    "• *Day view:* ▼ LIKELY BEARISH since 10:00. This turn runs against it.",
    `• *10:00 plan:* TREND-DOWN DAY, trend odds ${Math.round(thuFixed.trendP * 100)}% (usual: 33%). Valid until a 15-minute close above 25,455.`,
    "• *Next level:* EARLY BULLISH on a 15-minute close above `25,377`.",
  ].join("\n"));
  const early = planTelegramLine(run(THU, 595, { status: "EARLY" }), tracker);
  assert.match(early, /^• \*Day view:\* ▼ morning read bearish since \d\d:\d\d; the plan comes at 10:00\. This turn runs against it\.$/);
  assert.equal(planTelegramLine({ status: "NO_DATA" }, tracker), null);
  assert.ok(!line.includes("_"), "no underscore: it would break Telegram's Markdown");
  const sent = [];
  const deps = { get: async () => null, set: async () => {}, setNx: async () => true, del: async () => 1, send: async (t) => { sent.push(t); return true; } };
  const ok = await dispatchTurnAlert({ tracker, istDateStr: "2026-12-24", deps, dayView: async () => line });
  assert.equal(ok.status, "SENT");
  assert.ok(sent[0].includes(line));
  assert.ok(sent[0].startsWith("🟢▲ *TURN TRACKER"));
  const failed = await dispatchTurnAlert({ tracker: { ...tracker, reference: { ...tracker.reference, minutes: 646 } }, istDateStr: "2026-12-24", deps, dayView: async () => { throw new Error("redis"); } });
  assert.equal(failed.status, "SENT");
  assert.ok(!sent[1].includes("Day view"));
  assert.ok(sent[1].includes("Since:"));
});

test("the day view for the VM's Zen guard: the dashboard's headline, and never one from an old or another day's reading", () => {
  const at = (m, day = "2026-12-24") => Date.parse(`${day}T00:00:00Z`) + (m - 330) * 60000; // IST minute -> epoch
  const snap = (m, x = {}) => ({ snapshotAt: at(m), intradayTimeline: ticksOf(THU, m), ...x });
  const doc = { openRange: OFFICIAL, dayFixed: thuFixed };
  const ok = buildDayViewRead({ snapshot: snap(735), doc, nowMs: at(735) + 38000 });
  assert.deepEqual([ok.status, ok.side, ok.label, ok.since, ok.time, ok.nextCheck, ok.date], ["OK", -1, "LIKELY BEARISH", "10:00", "12:14", "12:30", "2026-12-24"]);
  assert.equal(ok.label, run(THU, 735, thuFixed).headline.label); // the same reading as the panel
  assert.equal(buildDayViewRead({ snapshot: snap(735, { dayFixed: thuFixed, openRange: OFFICIAL }), nowMs: at(735) }).side, -1); // no document: the snapshot's own copy
  // The 10:15 close counts for an entry at 10:15:38, as in the study.
  const c = [...THU.slice(0, 3), [25386, 25560, 25380, 25550]];
  const range = { ...thuFixed, trendP: 0.2 };
  const broke = buildDayViewRead({ snapshot: { snapshotAt: at(615), intradayTimeline: ticksOf(c, 615) }, doc: { ...doc, dayFixed: range }, nowMs: at(615) + 38000 });
  assert.deepEqual([broke.label, broke.side, broke.since], ["LIKELY BULLISH", 1, "10:15"]);
  const ranging = buildDayViewRead({ snapshot: snap(615), doc: { ...doc, dayFixed: range }, nowMs: at(615) });
  assert.deepEqual([ranging.status, ranging.side, ranging.label], ["OK", 0, "RANGING"]);
  for (const [name, x, want] of [
    ["before 10:00", { snapshot: snap(590), doc: { openRange: OFFICIAL }, nowMs: at(590) }, "WAIT"],
    ["no plan saved", { snapshot: snap(735), doc: { openRange: OFFICIAL }, nowMs: at(735) }, "WAIT"],
    ["a plan from another day", { snapshot: snap(735), doc: { ...doc, dayFixed: { ...thuFixed, date: "2026-12-23" } }, nowMs: at(735) }, "WAIT"],
    ["snapshot 4 minutes old", { snapshot: snap(735), doc, nowMs: at(739) }, "STALE"],
    ["prices stopped 5 minutes ago", { snapshot: { ...snap(730), snapshotAt: at(735) }, doc, nowMs: at(735) }, "STALE"],
    ["yesterday's snapshot", { snapshot: snap(735), doc, nowMs: at(735, "2026-12-25") }, "STALE"],
    ["no snapshot", { snapshot: null, doc: null, nowMs: at(735) }, "STALE"],
  ]) {
    const v = buildDayViewRead(x);
    assert.deepEqual([v.status, v.side], [want, 0], name);
    assert.ok(v.message, name);
  }
});

test("weekly and monthly pivot: tested or not, near or not, and never part of the headline", () => {
  // Monday 28-Dec-2026: last week's and November's pivot; December traded 25,247.85 to 26,142.05 before today.
  const raw = { date: "2026-12-28", week: { p: 25429.8 }, month: { p: 25169.38, hi: 26142.05, lo: 25247.85 } };
  const early = normalizePivots(raw, { high: 25300, low: 25177, last: 25200 });
  assert.deepEqual(early, { date: "2026-12-28", week: { p: 25429.8, tested: false, today: false }, month: { p: 25169.38, tested: false, today: false } });
  // The real morning: a low of 25,169.6, 0.2 points short of the monthly pivot, is its first test.
  const touched = normalizePivots(raw, { high: 25299.9, low: 25169.6, last: 25182 });
  assert.deepEqual(touched.month, { p: 25169.38, tested: true, today: true });
  assert.deepEqual(normalizePivots({ ...raw, month: { ...raw.month, lo: 25100 } }, { high: 25299.9, low: 25169.6, last: 25182 }).month, { p: 25169.38, tested: true, today: false });
  const [now] = readPivots(touched, { price: 25182, side: -1, date: "2026-12-28" });
  assert.deepEqual([now.near, now.ahead, pivotText(now)], [true, false, "Monthly pivot 25,169 is 13 points below. Today is its first test this month."]);
  assert.equal(normalizePivots(raw, { last: 25200 }).month.tested, false); // no official range yet
  for (const bad of [null, {}, { date: "28/12", week: { p: 25000 } }, { date: "2026-12-28", week: { p: "x" }, month: { p: 900 } }]) assert.equal(normalizePivots(bad, { last: 25200 }), null);

  const [m, w] = readPivots(early, { price: 25200, side: -1, date: "2026-12-28" });
  assert.deepEqual([m.k, m.where, m.away, m.near, m.ahead], ["month", "below", 31, true, true]);
  assert.deepEqual([w.k, w.where, w.away, w.near, w.ahead], ["week", "above", 230, false, false]);
  assert.equal(pivotText(m), "Monthly pivot 25,169 is 31 points below and has not been tested this month.");
  assert.match(pivotOdds(m), /53% of the time \(39 cases\)\. With one this close ahead the day view worked out 45%/);
  assert.equal(readPivots(early, { price: 25200, side: 1, date: "2026-12-28" })[0].ahead, false);
  assert.deepEqual(readPivots(early, { price: 25200, side: 1, date: "2026-12-29" }), []); // another day's
  assert.equal(pivotAtLevel([m, w], 25180), "monthly pivot 25,169 is here, not tested yet");
  assert.equal(pivotAtLevel([m, w], 25250), "");

  // In the day view: the same headline and levels with and without it, and one more Telegram line when it is close.
  const pivots = { date: "2026-12-24", week: { p: 25290, tested: false }, month: { p: 25100, tested: true } };
  const x = { date: "2026-12-24", today: "2026-12-24" };
  const plain = run(THU, 735, thuFixed, x), shown = run(THU, 735, thuFixed, { ...x, pivots });
  assert.deepEqual({ ...shown, pivots: 0 }, { ...plain, pivots: 0 });
  assert.deepEqual(plain.pivots, []);
  assert.equal(shown.pivots[0].ahead, true);
  assert.ok(planTelegramLine(shown, null).startsWith(planTelegramLine(plain, null)));
  assert.match(planTelegramLine(shown, null), /\n• \*Pivot:\* Weekly pivot 25,290 is \d+ points below and has not been tested this week\.$/);
});

test("the VM's day view read says the readings are missing, never that there is no plan", () => {
  const at = Date.UTC(2026, 11, 24, 5, 30); // 11:00 IST
  const got = buildDayViewRead({ snapshot: { snapshotAt: at - 5000, intradayTimeline: [] }, doc: { dayFixed: thuFixed, openRange: OFFICIAL }, nowMs: at });
  assert.equal(got.status, "STALE");
  assert.match(got.message, /could not be read/);
});
