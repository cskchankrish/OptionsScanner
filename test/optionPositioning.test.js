import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyLeg, comparePositions, optionDelta, snapshotStrikes, stepPositioning, yearsToExpiry } from "../src/optionPositioning.js";
import { computeDayType, DAY_TYPE_MODEL } from "../src/dayTypeModel.js";
import { buildPositioning } from "../api/nifty-oi.js";

const EXP = "15-Dec-2026";
const NOW = Date.UTC(2026, 11, 14, 5, 0); // 14-Dec-2026 10:30 IST
const chain = ({ ceOi = 1000, peOi = 1000, ceLtp = 100, peLtp = 100, from = 24000, to = 27000 } = {}) => {
  const rows = [];
  for (let k = from; k <= to; k += 50) rows.push({ strikePrice: k, CE: { openInterest: ceOi, lastPrice: ceLtp, impliedVolatility: 12 }, PE: { openInterest: peOi, lastPrice: peLtp, impliedVolatility: 13 } });
  return rows;
};
const cmp = (a, b, spot = 25700) => comparePositions({ base: snapshotStrikes(chain(a), 25700), rows: chain(b), spot, lotSize: 65, expiry: EXP, nowMs: NOW });
const step = (doc, minutes, rows, extra = {}) => stepPositioning({ doc, date: "2026-12-14", minutes, rows, spot: 25700, lotSize: 65, expiry: EXP, nowMs: NOW, ...extra });

test("delta: at the money is about a half, and put = call - 1 up to the yield", () => {
  const y = yearsToExpiry(EXP, NOW);
  assert.ok(Math.abs(y - 29 / (365 * 24)) < 1e-9); // 10:30 on the 14th to 15:30 on the 15th
  const c = optionDelta("CE", 25700, 25700, 12, y);
  const p = optionDelta("PE", 25700, 25700, 12, y);
  assert.ok(c > 0.48 && c < 0.55 && p < -0.45 && p > -0.52);
  assert.ok(optionDelta("CE", 25700, 24000, 12, y) > 0.99);
  assert.ok(Number.isNaN(optionDelta("CE", 25700, 25700, 0, y)));
  assert.ok(Number.isNaN(yearsToExpiry("2026-12-15", NOW)));
});

test("all eight reads carry the right side", () => {
  const s = (t, o, p) => classifyLeg(t, o, p).sign;
  assert.deepEqual([s("CE", 1, 1), s("CE", 1, -1), s("CE", -1, 1), s("CE", -1, -1)], [1, -1, 1, -1]);
  assert.deepEqual([s("PE", 1, 1), s("PE", 1, -1), s("PE", -1, 1), s("PE", -1, -1)], [-1, 1, -1, 1]);
  assert.deepEqual(classifyLeg("CE", 0, 5), { cls: null, sign: 0 });
});

test("crore arithmetic matches a hand calculation (the 25,700 put of the reference screenshot)", () => {
  // 11.49M shares added x about 0.49 delta x 25,700 = about Rs 14,500 Cr, put written = long
  const v = cmp({}, { peOi: 1000 + 11.49e6 / 65, peLtp: 60 });
  const row = v.table.find((r) => r.k === 25700);
  assert.equal(row.PE.cls, "SHORT_BUILD");
  assert.ok(row.PE.cr > 14000 && row.PE.cr < 15000, String(row.PE.cr));
  assert.equal(v.lean, "LONG");
  assert.equal(v.heavier, "PUTS");
  assert.equal(v.longPct, 100);
  assert.equal(v.strikes, 41); // +/- 1000 pts, fixed by the base
});

test("calls written + puts bought is short; equal and opposite is balanced", () => {
  const short = cmp({}, { ceOi: 5000, ceLtp: 80, peOi: 3000, peLtp: 130 });
  assert.equal(short.lean, "SHORT");
  assert.ok(short.net < 0 && short.calls.net < 0 && short.puts.net < 0);
  assert.equal(short.gross, -short.net);
  const even = cmp({}, { ceOi: 5000, ceLtp: 80, peOi: 5000, peLtp: 80 });
  assert.equal(even.lean, "BALANCED");
});

test("a move in spot never changes which strikes are counted", () => {
  assert.equal(cmp({}, { ceOi: 1200 }, 26300).strikes, cmp({}, { ceOi: 1200 }, 25700).strikes);
});

test("day document: opens once, windows appear when old enough, size stays bounded", () => {
  assert.equal(step(null, 555, chain()).view.status, "WAIT");
  let doc = null;
  let view;
  for (let m = 556; m <= 945; m += 1) ({ doc, view } = step(doc, m, chain({ peOi: 1000 + (m - 556) * 10, peLtp: 100 - (m - 556) / 10 })));
  assert.equal(doc.base.m, 556);
  assert.equal(view.from, "09:16");
  assert.equal(view.lateStart, false);
  assert.equal(view.windows[15].from, "15:31"); // 945 - 15 = 15:30, nearest 5-minute snapshot
  assert.ok(doc.ring.length <= 8);
  assert.equal(view.hist[view.hist.length - 1][0], 945);
  assert.ok(view.windows[15].puts.dOi < view.windows[30].puts.dOi && view.windows[30].puts.dOi < view.open.puts.dOi);
  assert.ok(JSON.stringify(doc).length < 40000, `doc ${JSON.stringify(doc).length}`);
  assert.ok(JSON.stringify(view).length < 25000, `view ${JSON.stringify(view).length}`);
});

test("late first snapshot is labelled; another day or expiry starts afresh", () => {
  const a = step(null, 640, chain());
  assert.equal(a.view.lateStart, true);
  assert.equal(step(a.doc, 641, chain(), { date: "2026-12-15" }).doc.base.m, 641);
  assert.equal(step(a.doc, 641, chain(), { expiry: "22-Dec-2026" }).doc.base.m, 641);
  assert.equal(step(a.doc, 641, chain()).doc.base.m, 640);
});

test("a window is missing, not mislabelled, when minutes were lost", () => {
  const a = step(null, 556, chain());
  const b = step(a.doc, 600, chain()); // 44 minutes later: nothing 15 or 30 minutes old
  assert.deepEqual(b.view.windows, {});
});

test("broken input waits instead of throwing or storing", () => {
  for (const bad of [step(null, 600, []), step(null, 600, null), step(null, 600, chain(), { lotSize: undefined }), step(null, 600, chain(), { spot: NaN }), step(null, 600, chain(), { expiry: "x" })]) {
    assert.equal(bad.doc, null);
    assert.equal(bad.view.status, "WAIT");
  }
});

const DAY = { minutes: 630, price: 25800, open: 25700, high: 25820, low: 25690, vix: 14 };
test("day type: band contains price, 80% is wider than 50%, shrinks through the day", () => {
  const d = computeDayType(DAY);
  assert.equal(d.status, "OK");
  assert.ok(d.band80[0] < d.band50[0] && d.band50[0] < 25800 && d.band50[1] > 25800 && d.band80[1] > d.band50[1]);
  const late = computeDayType({ ...DAY, minutes: 840 });
  assert.ok(late.band80[1] < d.band80[1]);
  // between tested times the answer lies between its neighbours
  const mid = computeDayType({ ...DAY, minutes: 645 }).band80[1];
  const next = computeDayType({ ...DAY, minutes: 660 }).band80[1];
  assert.ok(mid <= Math.max(d.band80[1], next) && mid >= Math.min(d.band80[1], next));
});

test("day type: strong one-way afternoon reads TREND, a day back at its open reads RANGE", () => {
  assert.equal(computeDayType({ minutes: 780, price: 26050, open: 25700, high: 26060, low: 25690, vix: 14 }).type, "TREND");
  assert.equal(computeDayType({ minutes: 780, price: 25705, open: 25700, high: 25800, low: 25600, vix: 14 }).type, "RANGE");
});

test("day type: says why when it cannot read", () => {
  assert.equal(computeDayType({ ...DAY, minutes: 580 }).status, "EARLY");
  assert.equal(computeDayType({ ...DAY, minutes: 600 }).trendPct, null); // range only until 10:15
  assert.equal(computeDayType({ ...DAY, minutes: 890 }).status, "LATE");
  assert.match(computeDayType({ ...DAY, vix: undefined }).message, /VIX/);
  assert.equal(computeDayType({ ...DAY, open: undefined }).status, "NO_DATA");
  assert.equal(computeDayType().status, "NO_DATA");
  assert.equal(DAY_TYPE_MODEL.length, 11);
});

const args = (command) => ({ nseBundle: { lotSize: 65, vix: 14, allIndices: { data: [{ open: 25700, high: 25820, low: 25690 }] } }, rows: chain(), spot: 25700, expiry: EXP, date: "2026-12-14", minutes: 630, nowMs: NOW, command });
test("API: stores the day document under its own key and returns both views", async () => {
  const calls = [];
  const out = await buildPositioning(args(async (c) => { calls.push(c); return null; }));
  assert.equal(out.positioning.status, "OK");
  assert.equal(out.dayType.status, "OK");
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [["GET", "nifty:pos:2026-12-14:15-Dec-2026"], ["SET", "nifty:pos:2026-12-14:15-Dec-2026"]]);
});

test("API: an unreadable stored document starts again instead of failing all day", async () => {
  const out = await buildPositioning(args(async (c) => (c[0] === "GET" ? "{broken" : "OK")));
  assert.equal(out.positioning.status, "OK");
  assert.equal(out.positioning.lateStart, true);
  assert.equal(out.positioning.date, "2026-12-14");
  assert.equal(out.dayType.date, "2026-12-14");
});

test("continuation figure is offered only after a strong move", () => {
  assert.equal(computeDayType({ ...DAY, price: 25710 }).strong, false);
  assert.equal(computeDayType({ ...DAY, price: 25900, high: 25910 }).strong, true);
});

test("API: a failed or slow Redis read never overwrites the opening snapshot and never throws", async () => {
  const calls = [];
  const bad = await buildPositioning(args(async (c) => { calls.push(c[0]); throw new Error("down"); }));
  assert.equal(bad.positioning.status, "WAIT");
  assert.deepEqual(calls, ["GET"]);
  const t0 = Date.now();
  const slow = await buildPositioning({ ...args(() => new Promise(() => {})), budgetMs: 450 });
  assert.equal(slow.positioning.status, "WAIT");
  assert.ok(Date.now() - t0 < 1500);
  assert.equal((await buildPositioning({ ...args(null) })).positioning, undefined);
});

// ── after 14:45 and after the close: the day's last good readings stay visible (15-Dec-2026) ──
const fakeRedis = () => {
  const store = new Map();
  const calls = [];
  const command = async (c) => {
    calls.push(c.slice(0, 2));
    if (c[0] === "GET") return store.get(c[1]) ?? null;
    if (c[0] === "SET") { store.set(c[1], c[2]); return "OK"; }
    return null;
  };
  return { store, calls, command };
};

test("API: before 14:30 nothing extra is read or written", async () => {
  const r = fakeRedis();
  await buildPositioning(args(r.command));
  assert.deepEqual(r.calls.map((c) => c[1]), ["nifty:pos:2026-12-14:15-Dec-2026", "nifty:pos:2026-12-14:15-Dec-2026"]);
});

test("API: day type is saved from 14:30 and shown frozen after 14:45", async () => {
  const r = fakeRedis();
  const at1445 = await buildPositioning({ ...args(r.command), minutes: 885 });
  assert.equal(at1445.dayType.status, "OK");
  assert.equal(at1445.dayType.frozen, undefined);
  assert.ok(r.store.has("nifty:poslast:2026-12-14:day"));
  const later = await buildPositioning({ ...args(r.command), minutes: 920 });
  assert.equal(later.dayType.status, "OK");
  assert.equal(later.dayType.frozen, true);
  assert.equal(later.dayType.at, "14:45");
  assert.match(later.dayType.frozenReason, /14:45/);
  assert.deepEqual(later.dayType.band80, at1445.dayType.band80);
});

test("API: puts against calls is saved from 15:00 and its last good reading replaces a WAIT", async () => {
  const r = fakeRedis();
  const good = await buildPositioning({ ...args(r.command), minutes: 925 });
  assert.equal(good.positioning.status, "OK");
  assert.ok(r.store.has("nifty:poslast:2026-12-14:pos"));
  const after = await buildPositioning({ ...args(r.command), minutes: 935, rows: [] });
  assert.equal(after.positioning.status, "OK");
  assert.equal(after.positioning.frozen, true);
  assert.equal(after.positioning.at, good.positioning.at);
  assert.equal(after.positioning.frozenReason, "Waiting for the option chain.");
});

test("API: with nothing saved, or a failed read, the waiting message stays as before", async () => {
  const r = fakeRedis();
  const out = await buildPositioning({ ...args(r.command), minutes: 935, rows: [] });
  assert.equal(out.positioning.status, "WAIT");
  assert.equal(out.dayType.status, "LATE");
  let n = 0;
  const flaky = async (c) => { n += 1; if (n > 1) throw new Error("down"); return null; };
  const out2 = await buildPositioning({ ...args(flaky), minutes: 935, rows: [] });
  assert.equal(out2.dayType.status, "LATE");
});
