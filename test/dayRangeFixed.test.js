import test from "node:test";
import assert from "node:assert/strict";
import { stepFixedRange } from "../src/dayRangeFixed.js";
import { buildPositioning } from "../api/nifty-oi.js";

const D = "2026-12-18";
const dt = (over = {}) => ({ status: "OK", date: D, price: 25600, high: 25900, low: 25500, band50: [25500, 25700], band80: [25420, 25780], ...over });
const at = (minutes, over = {}) => stepFixedRange({ saved: null, dayType: dt(), date: D, minutes, spot: 25600, high: 25900, low: 25500, ...over });

test("set once from 10:00, up to 10:15 if the 10:00 update was missed", () => {
  assert.equal(at(599).status, "EARLY");
  assert.equal(at(600).at, "10:00");
  assert.equal(at(615).at, "10:15");
  assert.equal(at(616).status, "MISSED");
  assert.equal(at(605, { dayType: { status: "NO_DATA" } }).status, "EARLY");
  assert.equal(at(605, { dayType: dt({ date: "2026-12-17" }) }).status, "EARLY");
  assert.equal(stepFixedRange().status, "EARLY");
});

test("the band never changes; a high from before 10:00 is not a break", () => {
  let f = at(600); // the day's high, 25900, is already above the band
  for (const [m, spot] of [[601, 25650], [700, 25470], [900, 25700]]) f = at(m, { saved: f, spot, dayType: dt({ band80: [1, 2] }) });
  assert.deepEqual([f.band50, f.band80, f.at, f.broke], [[25500, 25700], [25420, 25780], "10:00", null]);
  assert.deepEqual([f.lo, f.hi], [25470, 25700]);
});

test("the first break is kept, from the price or from a new official extreme between updates", () => {
  let f = at(700, { saved: at(600), spot: 25781 });
  assert.deepEqual(f.broke, { side: "ABOVE", at: "11:40" });
  f = at(800, { saved: f, spot: 25300 });
  assert.equal(f.broke.side, "ABOVE");
  assert.deepEqual(at(650, { saved: at(600), low: 25410 }).broke, { side: "BELOW", at: "10:50" });
  for (const bad of [null, NaN, 0, 100, "x"]) assert.equal(at(650, { saved: at(600), spot: bad, low: bad, high: bad }).broke, null);
});

test("a range from another day is not used", () => {
  assert.equal(at(700, { saved: { ...at(600), date: "2026-12-17" } }).status, "MISSED");
});

const EXP = "22-Dec-2026";
const side = (oi) => ({ openInterest: oi, changeinOpenInterest: 100, lastPrice: 50, change: 1, totalTradedVolume: 1000, impliedVolatility: 12 });
const rows = Array.from({ length: 41 }, (_, i) => ({ strikePrice: 24600 + i * 50, expiryDate: EXP, CE: side(5000), PE: side(6000) }));
test("API: kept in the one document with no extra Redis calls, steady all day and after 14:45", async () => {
  const store = new Map();
  let n = 0;
  const command = async (c) => { n += 1; if (c[0] === "GET") return store.get(c[1]) ?? null; store.set(c[1], c[2]); return "OK"; };
  const run = (minutes, spot, r = rows) => buildPositioning({ nseBundle: { lotSize: 65, vix: 14, allIndices: { data: [{ open: 25580, high: 25640, low: 25550 }] } }, rows: r, spot, expiry: EXP, date: D, minutes, nowMs: 1797570000000 + minutes * 60000, command });
  assert.equal((await run(590, 25600)).dayFixed.status, "EARLY");
  n = 0;
  const a = await run(600, 25600);
  assert.equal(a.positioning.status, "OK");
  assert.equal(n, 2);
  const b = await run(780, 25630);
  assert.deepEqual(b.dayFixed.band80, a.dayFixed.band80);
  assert.notDeepEqual(b.dayType.band80, a.dayType.band80);
  assert.deepEqual((await run(920, 25620)).dayFixed.band80, a.dayFixed.band80);
  assert.deepEqual((await run(930, 25620, [])).dayFixed.band80, a.dayFixed.band80); // a minute without a usable chain
});
