import test from "node:test";
import assert from "node:assert/strict";
import { closeText, addVisitPcr, pcrOfVisit, applyOfficial, barsFromTicks, currentLevels, findSetups, mergeTrades, tallyTrades, readSwing, saveSwingDay, SWING_KEY, SWING_KEEP_DAYS, watchAt, watchLog, mergeWatch, tallyWatch, closeOf, officialCloses } from "../src/swingLevels.js";
import { createSwingHandler } from "../api/swing.js";

// One price per 125m candle, each a flat run of 5m bars with a 2-pt range (09:15-11:20, 11:20-13:25, 13:25-15:30).
const fives = (a, b) => { const o = []; for (let m = a; m <= b; m += 5) o.push(m); return o; };
const MINS = [fives(555, 675), fives(680, 800), fives(805, 925)];
const dates = (n) => { const out = []; for (let t = Date.UTC(2027, 0, 4); out.length < n; t += 86400000) { const d = new Date(t); if (d.getUTCDay() % 6) out.push(d.toISOString().slice(0, 10)); } return out; };
const make = (prices, oi = 200000) => {
  const days = {};
  const ds = dates(Math.ceil(prices.length / 3));
  prices.forEach((p, i) => { (days[ds[Math.floor(i / 3)]] ??= []).push(...MINS[i % 3].map((m) => [m, p, p + 1, p - 1, p, oi + i * 100])); });
  return days;
};
// low 950 at block 5, high 1200 at block 10, low 1000 at 15, high 1150 at 20, then a fall through 1000 to 900
const path = [1100, 1070, 1040, 1010, 980, 950, 1000, 1050, 1100, 1150, 1200, 1160, 1120, 1080, 1040, 1000, 1030, 1060, 1090, 1120, 1150, 1110, 1070, 1030, 900];
const run = (tail) => findSetups(make([...path, ...tail]), { warmUp: 0 }).filter((x) => x.side === "SHORT");
const mirror = (a) => a.map((p) => 2200 - p);

test("a break needs a finished block closing below a swing low that was already known", () => {
  const [s] = run([]);
  assert.equal(s.level, 999);
  assert.equal(s.top, 1151);
  assert.equal(s.low, 899);
  assert.equal(s.state, "WAITING");
  assert.equal(s.steps, true);
  assert.ok(s.oiPct > 0);
  const days = make(path); // the same, with the last block still running
  const last = Object.keys(days).pop();
  days[last] = days[last].slice(0, -1);
  assert.equal(findSetups(days, { warmUp: 0 }).filter((x) => x.side === "SHORT").length, 0);
});

test("entry only after a rejection; the stop sits 10 pts over the visit, the target at the low", () => {
  assert.equal(run([1050])[0].state, "IN_ZONE"); // 50% is 1025, 78.6% is 1097
  const [open] = run([1050, 1000]);
  assert.deepEqual([open.state, open.entry, open.stop, open.target], ["OPEN", 1000, 1061, 899]);
  const [win] = run([1050, 1000, 890]);
  assert.deepEqual([win.state, win.exit, win.pts], ["TARGET", 899, 95]);
  const [loss] = run([1050, 1000, 1080]);
  assert.deepEqual([loss.state, loss.exit, loss.pts], ["STOP", 1080, -86]); // gapped over the stop: the open
});

test("no trade when price runs through the zone, or never comes back", () => {
  assert.equal(run([1120])[0].state, "DROPPED");
  assert.equal(run(Array(9).fill(950))[0].state, "EXPIRED");
  assert.equal(run(Array(8).fill(950))[0].state, "WAITING");
});

test("the long side is the exact mirror", () => {
  const l = findSetups(make(mirror([...path, 1050, 1000, 890])), { warmUp: 0 }).filter((x) => x.side === "LONG");
  assert.deepEqual([l[0].state, l[0].entry, l[0].stop, l[0].target, l[0].pts], ["TARGET", 1200, 1139, 1301, 95]);
});

test("current levels: zone, stop, reward against risk, and whether the break is confirmed", () => {
  const a = currentLevels(make(path), "SHORT", 950);
  assert.deepEqual([a.top, a.low, a.zone[0], a.level, a.confirmed, a.where, a.toZone], [1151, 899, 1025, 999, true, "BEFORE", 75]);
  assert.equal(a.worstStop, Math.round((899 + 252 * 0.786 + 10) * 100) / 100);
  assert.equal(currentLevels(make(path), "SHORT", 1050).where, "IN");
  assert.equal(currentLevels(make(path), "SHORT", 1120).where, "PAST");
  assert.equal(currentLevels(make(path), "SHORT", 1160).status, "NO_LEG");
  const b = currentLevels(make(path.slice(0, -1).concat(1010)), "SHORT");
  assert.equal(b.confirmed, false);
  assert.equal(currentLevels({}, "SHORT").status, "WAIT");
});

test("61.8% level and where the last day close and 2-hour close sit against 50% and 61.8%", () => {
  const a = currentLevels(make([...path, 960, 1040]), "SHORT"); // low 899, then a bounce
  assert.equal(a.fib618, Math.round((899 + 252 * 0.618) * 100) / 100); // 1054.74
  assert.deepEqual([a.dayClose.price, a.dayClose.past50, a.dayClose.past618, a.dayClose.time], [1040, true, false, "15:30"]);
  assert.equal(a.structure, "RANGE"); // the 899 low is not a known swing low yet (needs 4 blocks after it)
  assert.equal(currentLevels(make([...path, 960, 1040, 1000, 980]), "SHORT").structure, "LOWER_HIGHS_LOWS");
  const b = currentLevels(make([...path, 960, 1040, 1060]), "SHORT");
  assert.deepEqual([b.blockClose.price, b.blockClose.past50, b.blockClose.past618, b.blockClose.time], [1060, true, true, "11:20"]);
  assert.equal(b.dayClose.price, 1040);
  const l = currentLevels(make(mirror([...path, 960, 1040])), "LONG"); // mirror: a fall back into the rise
  assert.deepEqual([l.fib618, l.dayClose.price, l.dayClose.past50, l.dayClose.past618], [Math.round((2200 - (899 + 252 * 0.618)) * 100) / 100, 1160, true, false]);
  assert.equal(currentLevels(make(mirror([...path, 960, 1040, 1000, 980])), "LONG").structure, "HIGHER_HIGHS_LOWS");
  assert.equal(closeText(a.dayClose, true), "above 50%, below 61.8%");
  // steps: range 0 (a higher low), one lower high + lower low = 1, two in a row = 2 (only then the levels count)
  assert.deepEqual([currentLevels(make(path), "SHORT").steps, currentLevels(make(path), "SHORT").fibOn], [0, false]);
  const one = currentLevels(make([...path, 960, 1040, 1000, 980]), "SHORT");
  assert.deepEqual([one.steps, one.fibOn], [1, false]);
  const twoPath = [...path, 960, 1040, 1100, 1060, 1000, 960, 920, 850, 900, 950, 980, 1000]; // LH 1100 < 1150, LL 850 < 899
  const two = currentLevels(make(twoPath), "SHORT");
  assert.deepEqual([two.steps, two.fibOn, two.structure], [2, true, "LOWER_HIGHS_LOWS"]);
  const twoUp = currentLevels(make(mirror(twoPath)), "LONG");
  assert.deepEqual([twoUp.steps, twoUp.fibOn, twoUp.structure], [2, true, "HIGHER_HIGHS_LOWS"]);
  assert.equal(currentLevels(make(mirror(twoPath)), "SHORT").steps, 0); // a rise is no step for the short side
  // a close on the bar that made the leg's end is no pullback yet
  assert.equal(currentLevels(make(path), "SHORT").dayClose, null);
  assert.equal(closeText(l.dayClose, false), "below 50%, above 61.8%");
});

test("bars: finished only, cash hours only, one bad print ignored, made-up ticks ignored", () => {
  const ticks = []; for (let m = 555; m <= 590; m++) ticks.push({ minutes: m, spot: 25000 + (m - 555), futCombinedOI: 200000 + m });
  ticks[5].spot = 24000; ticks.push({ minutes: 560, spot: 30000, synthetic: true }, { minutes: 550, spot: 1 });
  const bars = barsFromTicks(ticks);
  assert.deepEqual(bars.map((b) => b[0]), [555, 560, 565, 570, 575, 580, 585]); // 09:50 is still running at 09:50
  assert.deepEqual(bars[0], [555, 25000, 25004, 25000, 25004, 200559]);
  assert.deepEqual(bars[1].slice(1, 5), [25006, 25009, 25006, 25009]); // the 24000 print at 09:20 is left out
  assert.deepEqual(barsFromTicks(null), []);
  assert.deepEqual(barsFromTicks([{ minutes: 935, spot: 25000 }]), []);
});

const memory = (init = {}) => {
  const m = new Map(Object.entries(init));
  const log = [];
  return { m, log, get: async (k) => { log.push(`GET ${k}`); return m.get(k) ?? null; }, mget: async (ks) => { log.push(`MGET ${ks.length}`); return ks.map((k) => m.get(k) ?? null); }, set: async (k, v) => { log.push(`SET ${k}`); m.set(k, v); } };
};
const series = (price) => { const m = []; for (let x = 555; x <= 938; x++) m.push(x); return { m, s: m.map(() => price), o: m.map(() => 200000) }; };
const dayKey = (d) => `day:${d}`;
const officialKey = (d) => `sum:${d}`;

test("saved once a day, missing days are filled from the day documents, old results are kept for good", async () => {
  const old = { id: "S|2026-12-20|1", side: "SHORT", brokeOn: "2026-12-21", brokeAt: "13:15", state: "TARGET", pts: 40 };
  const s = memory({ [SWING_KEY]: { days: {}, trades: [old] }, "day:2027-01-04": { date: "2027-01-04", series: series(25000) } });
  const go = () => saveSwingDay({ store: s, date: "2027-01-05", series: series(25100), dayKey, officialKey, dates: ["2027-01-04", "2027-01-05"] });
  assert.equal((await go()).status, "SAVED");
  const doc = s.m.get(SWING_KEY);
  assert.deepEqual(Object.keys(doc.days), ["2027-01-04", "2027-01-05"]);
  assert.equal(doc.days["2027-01-05"].length, 75); // 5m bars, 09:15 to 15:25
  assert.deepEqual(doc.trades, [old]);
  s.log.length = 0;
  assert.equal((await go()).status, "ALREADY");
  assert.deepEqual(s.log, [`GET ${SWING_KEY}`]);
  const many = memory({ [SWING_KEY]: { days: Object.fromEntries(dates(80).map((d) => [d, [[555, 1, 1, 1, 1, 1]]])), trades: [] } });
  await saveSwingDay({ store: many, date: "2027-12-01", series: series(25000), dayKey, officialKey, dates: [] });
  assert.equal(Object.keys(many.m.get(SWING_KEY).days).length, SWING_KEEP_DAYS);
});

test("a failed read never overwrites the saved trades", async () => {
  const s = memory(); s.get = async () => { throw new Error("down"); };
  assert.equal((await saveSwingDay({ store: s, date: "2027-01-05", series: series(1), dayKey, officialKey, dates: [] })).status, "ERROR");
  assert.equal(s.m.size, 0);
});

test("a saved result wins over a replay; only real trades are counted", () => {
  const x = (id, state, pts, side = "SHORT") => ({ id, side, brokeOn: "2027-01-01", brokeAt: "11:15", state, pts });
  const all = mergeTrades([x("a", "TARGET", 50)], [x("a", "STOP", -9), x("b", "STOP", -20), x("c", "OPEN", 99), x("d", "EXPIRED", null)]);
  assert.deepEqual(tallyTrades(all).SHORT, { trades: 2, wins: 1, total: 30, avg: 15, tooFew: true });
  assert.equal(tallyTrades(all).LONG.avg, null);
});

test("API: ?levels=1 reads only, and says so when the store is down", async () => {
  const s = memory({ "nifty:sc:day:2027-01-04": { date: "2027-01-04", series: series(25000) } });
  const call = async (over) => { let body; const res = { setHeader() {}, status() { return this; }, json(b) { body = b; return this; }, end() {} }; await createSwingHandler({ now: () => Date.UTC(2027, 0, 5, 5), mget: s.mget, get: s.get, ...over })({ method: "GET", query: { levels: "1" } }, res); return body; };
  const ok = await call({});
  assert.equal(ok.ok, true);
  assert.equal(ok.days["2027-01-04"].length, 75);
  assert.deepEqual(ok.saved, { through: null, days: 0, trades: 0, watch: 0 }); // rebuilt, never saved
  assert.deepEqual(ok.watch, []);
  s.m.set(SWING_KEY, { days: { "2027-01-04": [], "2026-12-31": [] }, trades: [{ id: "a" }], watch: [{ date: "2027-01-04" }] });
  const again = await call({});
  assert.deepEqual(again.saved, { through: "2027-01-04", days: 2, trades: 1, watch: 1 });
  assert.equal(again.watch.length, 1);
  assert.ok(!s.log.some((l) => l.startsWith("SET")));
  assert.equal((await call({ get: async () => { throw new Error("down"); } })).ok, false);
});

test("official high and low replace the minute extremes; an unchecked quote does not", async () => {
  const bars = [[555, 100, 110, 95, 105, 1], [570, 105, 108, 80, 90, 1], [585, 90, 99, 85, 98, 1]];
  const spot = { high: 112, low: 78, source: "nse-index-quote" };
  const fixed = applyOfficial(bars, spot);
  assert.deepEqual([fixed[0][2], fixed[1][3], fixed[2][3]], [112, 78, 85]);
  assert.deepEqual(applyOfficial(fixed, spot), fixed); // safe to repeat
  assert.equal(applyOfficial(bars, { ...spot, low: 88 })[1][3], 88); // a false low is pulled in
  assert.equal(applyOfficial(bars, { high: 112, low: 78 }), bars);
  assert.equal(applyOfficial(bars, null), bars);
  assert.equal(applyOfficial(bars, { ...spot, high: 150, close: 150 })[0][2], 110); // closing-session print
  const s = memory({ "day:2027-01-04": { date: "2027-01-04", series: series(25000) }, "sum:2027-01-04": { date: "2027-01-04", spot: { high: 25020, low: 24980, source: "nse-index-quote" } } });
  const { days } = await readSwing({ get: s.get, mget: s.mget, dayKey, officialKey, dates: ["2027-01-04"] });
  assert.deepEqual([Math.max(...days["2027-01-04"].map((b) => b[2])), Math.min(...days["2027-01-04"].map((b) => b[3]))], [25020, 24980]);
});

test("zone visits: when price touched 50% and how the visit ended", () => {
  const v = (tail) => run(tail)[0].visit;
  assert.equal(run([]).at(0).visit, null);
  const rej = v([1050, 1000]);
  assert.equal(rej.how, "REJECTED");
  assert.deepEqual([rej.from.m, rej.to.m], [680, 805]); // first bar at 50%, first 15m close back below it (13:15-13:30)
  assert.equal(v([1120]).how, "RAN_THROUGH");
  assert.equal(v([1050, 1050, 1050, 1050, 1050, 1050, 1050, 1050, 1050]).how, "STAYED");
  assert.equal(v(Array(9).fill(950)), null); // never reached the zone
});

test("PCR over a visit: touch, highest, lowest, end; minutes outside the visit ignored", async () => {
  const visit = { how: "REJECTED", from: { date: "2027-01-04", m: 900 }, to: { date: "2027-01-05", m: 580 } }; // the 5m bar 09:55-10:00
  const flow = { "2027-01-04": { m: [899, 900, 915], r: [2, 0.8, 0.95] }, "2027-01-05": { m: [560, 584, 585], r: [null, 0.7, 3] } };
  assert.deepEqual(pcrOfVisit(visit, flow), { touch: 0.8, high: 0.95, low: 0.7, end: 0.7, n: 3 });
  assert.equal(pcrOfVisit(visit, {}), null);
  assert.equal(pcrOfVisit(null, flow), null);
  const s = memory({ "day:2027-01-04": { date: "2027-01-04", flowPath: flow["2027-01-04"] }, "day:2027-01-05": { date: "2027-01-05", flowPath: flow["2027-01-05"] } });
  const list = [{ id: "a", visit }, { id: "b", visit: null }, { id: "c", visit, pcr: { touch: 9 } }];
  await addVisitPcr(list, { mget: s.mget, dayKey });
  assert.deepEqual([list[0].pcr.high, list[1].pcr, list[2].pcr.touch], [0.95, undefined, 9]);
});

test("next-day watch: close in the short zone plus a 5-session short build-up", () => {
  const days = make([...path, 960, 1040]); // bounce from 900; the session closes 1040, high 1041
  const ds = Object.keys(days).sort();
  const last = ds[ds.length - 1];
  const w = watchAt(days, last);
  assert.equal(w.inZone, true); // zone 1025-1097 of the fall 1151 -> 899
  assert.equal(w.buildUp, true); // spot 1080 -> 1040, OI rising
  assert.equal(watchAt(days, last, "LONG").on, false); // falling spot is no long build-up
  assert.equal(w.on, true);
  assert.equal(w.from, ds[ds.length - 6]);
  assert.equal(watchAt(days, ds[ds.length - 2]).on, false); // closed at 900, below the zone
  const flat = structuredClone(days);
  flat[last] = flat[last].map((b) => [...b.slice(0, 5), 100000]); // OI fell: no build-up
  assert.equal(watchAt(flat, last).on, false);
  const high = make([...path, 1110, 1040]); // high 1111 past 78.6%
  assert.equal(watchAt(high, Object.keys(high).sort().pop()).inZone, false);
  const running = structuredClone(days);
  running[last] = running[last].slice(0, -1); // session not finished
  assert.equal(watchAt(running, last), null);
});

test("next-day watch, long mirror: close in the dip-buy zone plus a 5-session long build-up", () => {
  const days = make(mirror([...path, 960, 1040])); // rise to 1301, dip back to 1160 (low 1159)
  const last = Object.keys(days).sort().pop();
  const w = watchAt(days, last, "LONG");
  assert.deepEqual([w.inZone, w.buildUp, w.on, w.side], [true, true, true, "LONG"]);
  assert.ok(w.close <= w.zone[0] && w.close > w.zone[1] && w.extreme > w.zone[1]);
  assert.equal(watchAt(days, last, "SHORT").on, false);
  const deep = make(mirror([...path, 1110, 1040])); // low 1089 past 78.6%
  assert.equal(watchAt(deep, Object.keys(deep).sort().pop(), "LONG").inZone, false);
});

test("next-day watch log: outcome after 1 and 3 sessions, saved flags kept once complete", () => {
  const days = make([...path, 960, 1040, 1000, 1000, 1000, 990, 990, 990, 1050, 1050, 1050]);
  const ds = Object.keys(days).sort();
  const log = watchLog(days, ds[0]).filter((x) => x.date === ds[8] && x.side === "SHORT");
  assert.equal(log.length, 1);
  assert.equal(log[0].next1, -40);
  assert.equal(log[0].next3, 10);
  assert.equal(log[0].complete, true);
  assert.deepEqual(tallyWatch(log).SHORT, { flags: 1, judged1: 1, with1: 1, judged3: 1, with3: 0 });
  const m = make(mirror([...path, 960, 1040, 1000, 1000, 1000, 990, 990, 990, 1050, 1050, 1050]));
  const up = watchLog(m, ds[0]).filter((x) => x.date === ds[8] && x.side === "LONG");
  assert.deepEqual([up.length, up[0].next1, up[0].next3], [1, 40, -10]);
  assert.deepEqual(tallyWatch(up).LONG, { flags: 1, judged1: 1, with1: 1, judged3: 1, with3: 0 });
  assert.equal(mergeWatch(log, up).length, 2); // same date, two sides
  const kept = { ...log[0], next3: 999 };
  assert.equal(mergeWatch([kept], log)[0].next3, 999);
  assert.equal(mergeWatch([{ ...kept, complete: false }], log)[0].next3, 10);
  assert.equal(watchLog(days, "2028-01-01").length, 0); // only closes from the start date on
});

test("next-day watch uses the official close when known, else the last trade", async () => {
  const days = make([...path, 960, 1040]); // last 5m bar closes 1040, inside the zone 1025-1097
  const ds = Object.keys(days).sort();
  const last = ds[ds.length - 1];
  assert.equal(watchAt(days, last).closeSource, "LAST_TRADE");
  const below = watchAt(days, last, "SHORT", { [last]: 1010 }); // the auction closed below the zone
  assert.deepEqual([below.close, below.closeSource, below.inZone, below.on], [1010, "OFFICIAL", false, false]);
  const ago = ds[ds.length - 6];
  assert.equal(watchAt(days, last, "SHORT", { [ago]: 1000 }).buildUp, false); // 1000 -> 1040 is no fall
  assert.equal(closeOf(days, last, { [last]: 0 }), 1040); // a bad official value is ignored
  const long = make([...path, 960, 1040, 1000, 1000, 1000, 990, 990, 990, 1050, 1050, 1050]);
  const lds = Object.keys(long).sort();
  const log = watchLog(long, lds[0], { [lds[9]]: 985 }).filter((x) => x.date === lds[8] && x.side === "SHORT");
  assert.equal(log[0].next1, -55); // 985 official against the 1040 close
  assert.deepEqual(officialCloses(["a", "b", "c"], [{ date: "a", spot: { close: 5, source: "nse-index-quote" } }, { date: "b", spot: { close: 6 } }, { date: "x", spot: { close: 7, source: "q" } }]), { a: 5 });
  const s = memory({ "day:2027-01-04": { date: "2027-01-04", series: series(25000) }, "sum:2027-01-04": { date: "2027-01-04", spot: { high: 25020, low: 24980, close: 24990, source: "nse-index-quote" } } });
  const r = await readSwing({ get: s.get, mget: s.mget, dayKey, officialKey, dates: ["2027-01-04"] });
  assert.deepEqual(r.closes, { "2027-01-04": 24990 });
});
