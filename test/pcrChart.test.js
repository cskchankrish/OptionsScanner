import test from "node:test";
import assert from "node:assert/strict";
import { dayPoints, dailyRows, pcrChartDates, pcrDayFromDoc, weeklyExpiryOf, isExpiryDay, niceRange, timelineSpots } from "../src/pcrChart.js";
import { createSwingHandler } from "../api/swing.js";

test("dayPoints lines PCR up with the last spot at or before each minute, keeps spot-only minutes", () => {
  const pts = dayPoints({ m: [556, 558, 940], r: [0.9, 0.95, 1.2] }, [{ m: 555, s: 25000 }, { m: 557, s: 25010 }, { m: 500, s: 1 }]);
  assert.deepEqual(pts, [
    { m: 555, s: 25000, r: null },
    { m: 556, s: 25000, r: 0.9 },
    { m: 557, s: 25010, r: null },
    { m: 558, s: 25010, r: 0.95 },
  ]);
  assert.deepEqual(dayPoints(null, []), []);
  assert.deepEqual(dayPoints({ m: [560], r: [null] }, []), [], "a minute with no PCR and no spot is dropped");
});

test("timelineSpots skips synthetic ticks", () => {
  assert.deepEqual(timelineSpots([{ minutes: 555, spot: 1 }, { minutes: 556, spot: 2, synthetic: true }]), [{ m: 555, s: 1 }]);
});

test("pcrDayFromDoc serves PCR minutes with spot from the day series", () => {
  const doc = { date: "2026-12-18", flowPath: { m: [555, 556], r: [0.9, null], l: [1, 2] }, series: { m: [555, 556], s: [25700, 25710] } };
  assert.deepEqual(pcrDayFromDoc(doc, "2026-12-18"), { m: [555], s: [25700], r: [0.9] });
  assert.equal(pcrDayFromDoc(doc, "2026-12-17"), null, "a document of another date is ignored");
  assert.equal(pcrDayFromDoc({ date: "2026-12-18" }, "2026-12-18"), null);
});

test("pcrChartDates: sessions only, newest first, not before 17 Dec 2026", () => {
  assert.deepEqual(pcrChartDates("2026-12-21"), ["2026-12-21", "2026-12-18", "2026-12-17"]);
  assert.deepEqual(pcrChartDates("2026-12-28", 4), ["2026-12-28"], "25 Dec holiday and the weekend are skipped");
});

test("weekly expiry is Tuesday, or the trading day before a Tuesday holiday", () => {
  assert.equal(weeklyExpiryOf("2026-12-18"), "2026-12-15");
  assert.equal(weeklyExpiryOf("2026-12-21"), "2026-12-22");
  assert.equal(weeklyExpiryOf("2026-11-25"), "2026-11-23", "24 Nov 2026 was a holiday");
  assert.equal(isExpiryDay("2026-12-15"), true);
  assert.equal(isExpiryDay("2026-12-16"), false);
});

test("dailyRows: oldest first, one row a date, bad rows skipped, expiry and live flagged", () => {
  const rows = dailyRows([
    { isoDate: "2026-12-21", entrySpot: 25542, pcr: 0.56, provisional: true },
    { isoDate: "2026-12-18", entrySpot: 25728.55, pcr: 0.95 },
    { isoDate: "2026-12-18", entrySpot: 1, pcr: 9 },
    { isoDate: "2026-12-16", entrySpot: 0, pcr: 0.6 },
    { isoDate: "2026-12-15", entrySpot: 25900.6, pcr: 1.09 },
  ]);
  assert.deepEqual(rows.map((r) => r.date), ["2026-12-15", "2026-12-18", "2026-12-21"]);
  assert.equal(rows[0].expiry, true);
  assert.equal(rows[2].live, true);
  assert.equal(rows[1].close, 25728.55);
});

test("niceRange widens a flat series and pads", () => {
  const [lo, hi] = niceRange([1, 1, null], 0.1);
  assert.ok(lo < 0.95 && hi > 1.05);
  assert.equal(niceRange([null], 1), null);
});

test("GET /api/swing?pcr=1 serves past days from documents and today from the flow list", async () => {
  const store = {
    "nifty:sc:day:2026-12-18": { date: "2026-12-18", flowPath: { m: [555, 556], r: [0.9, 0.91] }, series: { m: [555], s: [25700] } },
  };
  const lists = { "nifty:sc:flow:2026-12-21": [[555, 0.5, 40], [555, null, 41], [556, 0.52, 40], [557, null, 39]] };
  const call = async (over = {}) => {
    let body;
    const res = { setHeader() {}, status() { return this; }, json(b) { body = b; return this; }, end() {} };
    await createSwingHandler({
      now: () => Date.parse("2026-12-21T10:00:00+05:30"),
      mget: async (ks) => ks.map((k) => store[k] ?? null),
      get: async () => null,
      lrange: async (k) => lists[k] || [],
      ...over,
    })({ method: "GET", query: { pcr: "1" } }, res);
    return body;
  };
  const b = await call();
  assert.equal(b.ok, true);
  assert.deepEqual(b.days["2026-12-18"], { m: [555, 556], s: [25700, 25700], r: [0.9, 0.91] });
  assert.deepEqual(b.days["2026-12-21"], { m: [555, 556], s: null, r: [0.5, 0.52] });
  assert.equal(b.days["2026-12-17"], undefined);
  const bad = await call({ mget: async () => { throw new Error("down"); } });
  assert.equal(bad.ok, false);
});
