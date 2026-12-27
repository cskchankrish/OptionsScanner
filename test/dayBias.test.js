/**
 * Prevailing trend (src/dayBias.js): opening range 09:15-09:30, set and flipped only by a 5-minute
 * close beyond a side (plus 0.05%), never by a return inside the range; positioning only grades it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { computeDayBias, gradePositioning, turnRelation, stepOpeningRange } from "../src/dayBias.js";

// One reading a minute from 09:15; path(m) gives the spot at minute m.
const ticks = (to, path, from = 555) => Array.from({ length: to - from + 1 }, (_, i) => ({ minutes: from + i, spot: path(from + i) }));
// Opening range 25,400-25,450 (buffer ≈ 12.7 pts): flat inside it until 09:30.
const OPEN = (m) => (m < 570 ? (m % 2 ? 25400 : 25450) : null);

test("before 09:30 the opening range is forming", () => {
  const b = computeDayBias({ timeline: ticks(565, (m) => OPEN(m)), nowMins: 565 });
  assert.equal(b.status, "FORMING");
  assert.deepEqual([b.range.low, b.range.high], [25400, 25450]);
});

test("a missing opening range sets nothing", () => {
  const late = computeDayBias({ timeline: ticks(700, () => 25300, 600) });
  assert.equal(late.status, "INSUFFICIENT_DATA");
  assert.equal(computeDayBias({ timeline: [] }).status, "NO_DATA");
  const synthetic = ticks(700, (m) => OPEN(m) ?? 25300).map((t) => ({ ...t, synthetic: t.minutes < 570 }));
  assert.equal(computeDayBias({ timeline: synthetic }).status, "INSUFFICIENT_DATA", "placeholder ticks do not count");
});

test("bearish on a 5-minute close below the range; back inside does not flip it", () => {
  // 09:30-09:39 inside, 09:40-10:59 at 25,370 (below 25,400 - 12.7), 11:00-12:59 back inside at 25,430.
  const path = (m) => OPEN(m) ?? (m < 580 ? 25420 : m < 660 ? 25370 : 25430);
  const b = computeDayBias({ timeline: ticks(779, path), quadrant: "SHORT_BUILDUP", lean: "SHORT" });
  assert.equal(b.status, "OK");
  assert.equal(b.bias, "BEARISH");
  assert.equal(b.since, "09:45", "the 09:40-09:45 bar closed below");
  assert.equal(b.inside, true);
  assert.equal(b.flipLevel, Math.round(25450 + 25430 * 0.0005));
  assert.equal(b.changes.length, 1);
  assert.equal(b.positioning.verdict, "AGREES");
  assert.match(b.message, /^Likely bearish since 09:45: a 5-minute close below the opening range 25,400–25,450\. Price is back inside the opening range, but the trend holds\. It holds until a 5-minute close above 25,463\.$/);
});

test("it flips only beyond the other side, and a close inside the buffer does nothing", () => {
  // Below at 09:40, then 25,455 (above the high but inside the buffer), then 25,480 from 11:00.
  const path = (m) => OPEN(m) ?? (m < 580 ? 25420 : m < 600 ? 25370 : m < 660 ? 25455 : 25480);
  const b = computeDayBias({ timeline: ticks(700, path), quadrant: "SHORT_COVERING", lean: "SHORT" });
  assert.equal(b.bias, "BULLISH");
  assert.equal(b.since, "11:05");
  assert.deepEqual(b.changes.map((c) => `${c.at} ${c.to}`), ["09:45 BEARISH", "11:05 BULLISH"]);
  assert.equal(b.positioning.verdict, "MIXED", "futures agree, option flow does not");
});

test("live: an unfinished 5-minute bar is not used", () => {
  const path = (m) => OPEN(m) ?? 25370;
  assert.equal(computeDayBias({ timeline: ticks(572, path), nowMins: 572 }).bias, null, "09:30 bar still open at 09:32");
  assert.equal(computeDayBias({ timeline: ticks(574, path), nowMins: 575 }).bias, "BEARISH", "closed at 09:35");
  const none = computeDayBias({ timeline: ticks(600, (m) => OPEN(m) ?? 25425) });
  assert.equal(none.bias, null);
  assert.match(none.message, /^No clear trend yet: .* above 25,463 sets it bullish, below 25,387 bearish\.$/);
});

test("readings after 15:30 (closing auction) are ignored", () => {
  const path = (m) => OPEN(m) ?? (m <= 930 ? 25425 : 25300);
  assert.equal(computeDayBias({ timeline: ticks(945, path) }).bias, null);
});

test("NSE's official 09:30 high and low replace the minute readings (the opening spike counts)", () => {
  // Readings 25,400-25,450, but the open printed 25,496 (24-Dec-like): the flip level moves up with it.
  const path = (m) => OPEN(m) ?? (m < 580 ? 25420 : 25370);
  const official = { status: "OK", date: "2026-12-24", high: 25496.3, low: 25398, open: 25490.5 };
  const b = computeDayBias({ timeline: ticks(700, path), official });
  assert.equal(b.bias, "BEARISH");
  assert.equal(b.range.source, "official");
  assert.deepEqual([b.range.low, b.range.high], [25398, 25496.3]);
  assert.equal(b.flipLevel, Math.round(25496.3 + 25370 * 0.0005));
  // The official range rescues a day whose early readings are missing.
  assert.equal(computeDayBias({ timeline: ticks(700, () => 25300, 600), official }).status, "OK");
  // A range the readings fall outside of (a stale quote) is not used.
  const stale = { status: "OK", high: 25440, low: 25410 };
  assert.equal(computeDayBias({ timeline: ticks(700, path), official: stale }).range.source, "readings");
  assert.equal(computeDayBias({ timeline: ticks(700, path), official: { status: "MISSED" } }).range.source, "readings");
});

test("the server saves the official range once, between 09:30 and 09:32, and only a sane one", () => {
  const base = { date: "2026-12-24", spot: 25440, high: 25496.3, low: 25398, open: 25490.5 };
  assert.equal(stepOpeningRange({ ...base, minutes: 569 }).status, "EARLY");
  const ok = stepOpeningRange({ ...base, minutes: 570 });
  assert.deepEqual(ok, { status: "OK", date: "2026-12-24", at: "09:30", high: 25496.3, low: 25398, open: 25490.5 });
  assert.equal(stepOpeningRange({ ...base, minutes: 573 }).status, "MISSED", "a later high/low includes prices after 09:30");
  assert.equal(stepOpeningRange({ ...base, saved: ok, minutes: 700 }), ok, "kept all day");
  assert.equal(stepOpeningRange({ ...base, saved: { ...ok, date: "2026-12-23" }, minutes: 700 }).status, "MISSED", "yesterday's is not reused");
  assert.equal(stepOpeningRange({ ...base, minutes: 570, spot: 25700 }).status, "EARLY", "spot outside the range: stale quote");
  assert.equal(stepOpeningRange({ ...base, minutes: 570, high: 0 }).status, "EARLY");
});

test("positioning grade and the turn relation", () => {
  assert.equal(gradePositioning("BULLISH", "LONG_BUILDUP", "LONG").verdict, "AGREES");
  assert.equal(gradePositioning("BULLISH", "SHORT_BUILDUP", "SHORT").verdict, "DISAGREES");
  assert.equal(gradePositioning("BULLISH", "NEUTRAL_CHOP", "BALANCED").verdict, "NEUTRAL");
  assert.equal(gradePositioning("BULLISH", "LONG_UNWINDING", "LONG").verdict, "MIXED");
  assert.equal(gradePositioning("BEARISH", null, null).verdict, "UNKNOWN");
  assert.equal(gradePositioning(null, "LONG_BUILDUP", "LONG").verdict, "UNKNOWN");
  const bias = { bias: "BEARISH", flipLevel: 25463 };
  assert.equal(turnRelation(bias, { status: "OK", stage: "EARLY", direction: "BULLISH" }), "a counter-move against the bearish trend; the trend holds unless 25,463 breaks");
  assert.equal(turnRelation(bias, { status: "OK", stage: "CONFIRMED", direction: "BEARISH" }), "in the direction of the prevailing trend");
  assert.equal(turnRelation(bias, { status: "OK", stage: "NO_TURN" }), null);
  assert.equal(turnRelation({ bias: null }, { status: "OK", stage: "EARLY", direction: "BULLISH" }), null);
});
