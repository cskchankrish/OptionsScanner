import test from "node:test";
import assert from "node:assert/strict";
import { dayRangeNote, dayRangeLine } from "../src/dayRangeNote.js";
import { fuseChartWithOptionChain, formatTelegramAlert } from "../api/tv-webhook.js";
import { buildSignalEvent } from "../src/scorecard.js";
import { buildFlowEntry } from "../src/flowBridge.js";

const D = "2026-12-17";
const day = (over = {}) => ({ status: "OK", date: D, band50: [25450, 25650], band80: [25380, 25720], ...over });

test("zones, both directions, edges count as inside", () => {
  const z = (t1) => dayRangeNote(day(), t1, D)?.zone;
  assert.equal(z(25500), "INSIDE_50");
  assert.equal(z(25450), "INSIDE_50");
  assert.equal(z(25449.9), "INSIDE_80");
  assert.equal(z(25720), "INSIDE_80");
  assert.equal(z(25720.1), "OUTSIDE_80");
  assert.equal(z(25379), "OUTSIDE_80");
});

test("no note without a live range for today", () => {
  for (const d of [null, undefined, {}, day({ status: "LATE" }), day({ frozen: true }), day({ date: "2026-12-16" }), day({ band80: null }), day({ band50: ["a", 2] })]) {
    assert.equal(dayRangeNote(d, 25500, D), null);
  }
  for (const t1 of [null, undefined, "", 0, "x"]) assert.equal(dayRangeNote(day(), t1, D), null);
  assert.equal(dayRangeLine(null), null);
});

const tv = { dir: "SHORT", grade: "SYNERGY_BEAR", close: 25560, sl: 25657, cappedSl: 25657, rDist: 97, t1: 25463, t2: 25366, t1Dist: 97, t2Dist: 194 };
const snap = (pcr) => ({ pcr, corridor: { deltaPCR: 0.4, floorStrike: 25200, roofStrike: 25800 }, futures: { quadrant: "SHORT_BUILDUP" } });

test("the line sits before the verdict in executed, vetoed and blocked messages, and is plain Markdown", () => {
  const ok = fuseChartWithOptionChain(tv, snap(0.9));
  const veto = fuseChartWithOptionChain(tv, snap(0.6));
  for (const f of [ok, { ...ok, execution: { status: "ACCEPTED", mode: "live" } }, veto, { ...ok, decision: "BLOCKED_BY_ACTIVE_TRADE" }]) {
    const note = dayRangeNote(day(), 25300, D);
    const lines = formatTelegramAlert({ ...f, dayRange: note }).split("\n");
    const i = lines.findIndex((l) => l.startsWith("• *Day Range:*"));
    assert.ok(i > 0, f.decision);
    assert.match(lines[i], /T1 `25300` is outside today's likely spot range `25380 – 25720`/);
    assert.match(lines[i + 1], /Verdict:\*/);
    assert.equal((lines[i].match(/`/g) || []).length % 2, 0);
    assert.ok(!lines[i].includes("_"));
    // Without a note the message is exactly what it was.
    assert.equal(lines.filter((_, k) => k !== i).join("\n"), formatTelegramAlert(f));
  }
});

test("not shown on a stale-chain or log-only message", () => {
  const f = { ...fuseChartWithOptionChain(tv, snap(0.9)), dayRange: dayRangeNote(day(), 25300, D) };
  for (const decision of ["VETO_STALE_OPTION_CHAIN", "LOG_ONLY"]) assert.ok(!formatTelegramAlert({ ...f, decision }).includes("Day Range"));
});

test("a day range in the snapshot changes no decision and never reaches the Algo; it is stored with the signal", () => {
  for (const pcr of [0.6, 0.9]) {
    const now = Date.UTC(2026, 11, 17, 5, 0);
    const run = (sn) => { const { timestamp, istTime, ...rest } = fuseChartWithOptionChain(tv, sn, now); return rest; }; // wall-clock stamps
    assert.deepEqual(run({ ...snap(pcr), dayType: day() }), run(snap(pcr)));
  }
  const f = fuseChartWithOptionChain(tv, snap(0.9));
  const withNote = { ...f, dayRange: dayRangeNote(day(), 25300, D) };
  assert.deepEqual(buildFlowEntry({ id: "a", ts: 1, fused: withNote }), buildFlowEntry({ id: "a", ts: 1, fused: f }));
  assert.equal(buildSignalEvent(withNote, 1797480000000).data.dayRange.zone, "OUTSIDE_80");
  assert.equal(buildSignalEvent(f, 1797480000000).data.dayRange, null);
});
