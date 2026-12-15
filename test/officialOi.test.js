// Official end-of-day futures data (NSE F&O bhavcopy) — src/officialOi.js. Numbers are the real
// NSE bhavcopy rows for NIFTY index futures, 26-Nov..4-Dec-2026 (oi / chgOi in shares, lot 65).
import test from "node:test";
import assert from "node:assert/strict";
import { buildOfficialRecord, overlayOfficialOnDay, officialWindow, buildOfficialVerdict, ingestOfficialEod, officialVerdictText, quadrantOf, oiPairLikeForLike, OFFICIAL_KEYS } from "../src/officialOi.js";
import { closeToCloseReading } from "../src/carryCheck.js";
import { loadSwingHistory } from "../src/swingSummary.js";

const RAW = {
  "2026-11-27": [["2026-12-29", 12294945, -205335, 25699.3, 26029.4], ["2027-01-25", 927550, -32760, 25853.3, 26188.5]],
  "2026-11-30": [["2026-12-29", 12280515, -14430, 26135.2, 25699.3], ["2027-01-25", 998075, 70525, 26287.9, 25853.3]],
  "2026-12-01": [["2026-12-29", 12112035, -168480, 26090.9, 26135.2], ["2027-01-25", 1066975, 68900, 26256.2, 26287.9]],
  "2026-12-02": [["2026-12-29", 12039365, -72670, 25736.6, 26090.9], ["2027-01-25", 1110720, 43745, 25903.5, 26256.2]],
  "2026-12-03": [["2026-12-29", 12099360, 59995, 25789.3, 25736.6], ["2027-01-25", 1109290, -1430, 25950.9, 25903.5]],
  "2026-12-04": [["2026-12-29", 12010310, -89050, 25843.6, 25789.3], ["2027-01-25", 1112020, 2730, 26014.8, 25950.9], ["2027-02-23", 211900, -3445, 26175.2, 26099.9]],
};
const payload = (date) => ({
  date, source: "NSE_BHAVCOPY", publishedAt: `${date}T18:00:06+05:30`,
  contracts: RAW[date].map(([expiry, oi, chgOi, close, prevClose]) => ({ expiry, oi, chgOi, close, settle: close, prevClose, underlying: 25698.9, lot: 65 })),
});
const LIVE = { "2026-11-26": 209949, "2026-11-27": 206305, "2026-11-30": 208726, "2026-12-01": 211756, "2026-12-02": 207608, "2026-12-03": 205110, "2026-12-04": 218215 };
const LIVE_PX = { "2026-11-26": 26026.43, "2026-11-27": 25698.28, "2026-11-30": 26114.98, "2026-12-01": 26093.85, "2026-12-02": 25728.59, "2026-12-03": 25787.39, "2026-12-04": 25844.73 };
const liveDay = (date) => ({ date, fut: { close: LIVE_PX[date], oiClose: LIVE[date], expiry: "2026-12-29" } });

test("4-Dec bhavcopy → official OI 201,882 lots, −0.65%, price +0.21%: SHORT COVERING", () => {
  const { ok, record: r } = buildOfficialRecord(payload("2026-12-04"));
  assert.equal(ok, true);
  assert.equal(r.oiLots, 201882);
  assert.equal(r.prevOiLots, 203210);
  assert.equal(r.oiPct, -0.65);
  assert.equal(r.pricePct, 0.21);
  assert.equal(r.quadrant, "SHORT_COVERING");
  assert.equal(r.near.expiry, "2026-12-29");
  assert.equal(r.next.expiry, "2027-01-25", "the far (Feb) contract is not part of near+next");
});

test("payload validation refuses bad input", () => {
  assert.equal(buildOfficialRecord(null).ok, false);
  assert.equal(buildOfficialRecord({ date: "4-12-2026", contracts: [] }).ok, false);
  // A lot revision reaching only the next contract: OI (shares) is converted with the near lot.
  const p = payload("2026-12-04");
  p.contracts[1].lot = 75;
  const pr = buildOfficialRecord(p);
  assert.equal(pr.ok, true);
  assert.equal(pr.record.lot, 65);
  assert.equal(pr.record.nextLot, 75);
  assert.equal(pr.record.oiLots, 201882);
  // A far contract with no price data does not reject the day.
  const far = payload("2026-12-04");
  far.contracts[2].close = null;
  far.contracts[2].prevClose = "";
  assert.equal(buildOfficialRecord(far).ok, true);
  // ...but the near contract must be complete.
  const nearBad = payload("2026-12-04");
  nearBad.contracts[0].close = null;
  assert.match(buildOfficialRecord(nearBad).error, /close and prevClose/);
  const q = payload("2026-12-04");
  q.contracts[0].chgOi = q.contracts[0].oi + 1;
  assert.match(buildOfficialRecord(q).error, /negative/);
  assert.equal(quadrantOf(0.05, 5), "NEUTRAL");
  assert.equal(quadrantOf(-1, 1), "SHORT_BUILDUP");
});

test("week 30-Nov → 4-Dec on official data is LONG UNWINDING (scanner's live data said short build-up)", () => {
  const recs = Object.keys(RAW).map((d) => buildOfficialRecord(payload(d)).record);
  const w = officialWindow(recs);
  assert.equal(w.from, "2026-11-30");
  assert.equal(w.to, "2026-12-04");
  assert.equal(w.changes, 4);
  assert.equal(w.oiPct, -1.18);
  assert.equal(w.pricePct, -1.12);
  assert.equal(w.quadrant, "LONG_UNWINDING");
});

test("verdict: 4-Dec live LONG BUILD-UP is REVISED; study shows live OI above official on every day", () => {
  const recs = Object.keys(RAW).map((d) => buildOfficialRecord(payload(d)).record);
  const days = Object.fromEntries(Object.keys(LIVE).map((d) => [d, liveDay(d)]));
  const v = buildOfficialVerdict(recs, days);
  assert.equal(v.date, "2026-12-04");
  assert.equal(v.day.quadrant, "SHORT_COVERING");
  assert.equal(v.live.quadrant, "LONG_BUILDUP");
  assert.equal(v.live.status, "REVISED");
  assert.equal(v.live.gapLots, 16333);
  assert.equal(v.live.gapPct, 8.09);
  assert.equal(v.study.sessions, 6);
  assert.equal(v.study.liveHigherCount, 6);
  // 27-Nov is the first record: its previous session (26-Nov) has no official record, so only its
  // gap is compared; the day-over-day live change is taken from the previous official session.
  assert.equal(v.study.directionAgree, 2);
  assert.equal(v.study.directionN, 5);
  assert.equal(v.window.quadrant, "LONG_UNWINDING");
  const txt = officialVerdictText(v);
  assert.match(txt, /SHORT COVERING/);
  assert.match(txt, /REVISED/);
  assert.match(txt, /LONG UNWINDING/);
});

test("overlay: stored day summaries read back with the official close; the live value is kept", async () => {
  const rec = buildOfficialRecord(payload("2026-12-04")).record;
  const store = new Map([[`nifty:swing:day:2026-12-04`, liveDay("2026-12-04")], [OFFICIAL_KEYS.day("2026-12-04"), rec], [`nifty:swing:day:2026-12-03`, liveDay("2026-12-03")]]);
  const mget = async (ks) => ks.map((k) => store.get(k) ?? null);
  const { days } = await loadSwingHistory({ mget, dates: ["2026-12-03", "2026-12-04"] });
  const d4 = days.find((d) => d.date === "2026-12-04");
  assert.equal(d4.fut.oiClose, 201882);
  assert.equal(d4.fut.oiCloseLive, 218215);
  assert.equal(d4.fut.oiSource, "NSE_BHAVCOPY");
  const d3 = days.find((d) => d.date === "2026-12-03");
  assert.equal(d3.fut.oiClose, 205110, "no official record → live value unchanged");
  assert.equal(d3.fut.oiSource, undefined);
  assert.equal(overlayOfficialOnDay(d4, rec), d4, "overlay is idempotent");
});

test("ingest stores, rebuilds the verdict and alerts once for a recent date; a backfill of old dates stays silent", async () => {
  const kv = new Map();
  const sent = [];
  for (const d of Object.keys(LIVE)) kv.set(`nifty:swing:day:${d}`, liveDay(d));
  const deps = (todayIso) => ({
    nowMs: Date.parse(`${todayIso}T13:00:00Z`),
    todayIso,
    set: async (k, v) => { kv.set(k, v); },
    mget: async (ks) => ks.map((k) => kv.get(k) ?? null),
    setNx: async (k, v) => (kv.has(k) ? false : (kv.set(k, v), true)),
    sendText: async (t) => { sent.push(t); },
    loadDays: async (dates) => (await loadSwingHistory({ mget: async (ks) => ks.map((k) => kv.get(k) ?? null), dates })).days,
  });
  for (const d of ["2026-11-27", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03"]) {
    const r = await ingestOfficialEod({ ...payload(d), alert: false }, deps("2026-12-04"));
    assert.equal(r.ok, true, d);
  }
  assert.equal(sent.length, 0, "backfill with alert:false sends nothing");
  const r = await ingestOfficialEod(payload("2026-12-04"), deps("2026-12-04"));
  assert.equal(r.ok, true);
  assert.equal(r.quadrant, "SHORT_COVERING");
  assert.equal(r.liveStatus, "REVISED");
  assert.equal(r.alerted, true);
  assert.equal(sent.length, 1);
  const again = await ingestOfficialEod(payload("2026-12-04"), deps("2026-12-04"));
  assert.equal(again.alerted, false, "one alert per date");
  const v = kv.get(OFFICIAL_KEYS.verdict);
  assert.equal(v.date, "2026-12-04");
  assert.equal(v.live.oiPct, 6.39, "live change from the LIVE closes even after the overlay");
  const future = await ingestOfficialEod(payload("2026-12-04"), deps("2026-12-03"));
  assert.equal(future.ok, false);
});

test("expiry day: an expiring contract listed with zero OI is skipped; near+next are the next two", () => {
  const p = payload("2026-12-04");
  p.contracts.unshift({ expiry: "2026-12-04", oi: 0, chgOi: -5000000, close: 25840, settle: 25840, prevClose: 25790, underlying: 25698.9, lot: 65 });
  const r = buildOfficialRecord(p).record;
  assert.equal(r.near.expiry, "2026-12-29");
  assert.equal(r.next.expiry, "2027-01-25");
});

test("verdict: the live change uses the previous OFFICIAL session; a missing live day leaves only the gap", () => {
  const recs = ["2026-12-02", "2026-12-04"].map((d) => buildOfficialRecord(payload(d)).record);
  // 3-Dec has a live day but no official record; it must not be used as 4-Dec's previous close.
  const days = { "2026-12-02": liveDay("2026-12-02"), "2026-12-03": liveDay("2026-12-03"), "2026-12-04": liveDay("2026-12-04") };
  const v = buildOfficialVerdict(recs, days);
  assert.equal(v.live.oiPct, 5.11, "218215 vs 2-Dec live 207608");
  const noPrev = buildOfficialVerdict(recs, { "2026-12-04": liveDay("2026-12-04") });
  assert.equal(noPrev.live.status, "NOT_COMPARABLE");
  assert.equal(noPrev.live.gapLots, 16333);
});

test("ingest: a Telegram send that fails releases the claim so the next push can alert", async () => {
  const kv = new Map();
  let ok = false;
  const deps = {
    nowMs: Date.parse("2026-12-04T13:00:00Z"), todayIso: "2026-12-04",
    set: async (k, v) => { kv.set(k, v); },
    mget: async (ks) => ks.map((k) => kv.get(k) ?? null),
    setNx: async (k, v) => (kv.has(k) ? false : (kv.set(k, v), true)),
    del: async (k) => { kv.delete(k); },
    sendText: async () => ok,
    loadDays: async () => [],
  };
  const first = await ingestOfficialEod(payload("2026-12-04"), deps);
  assert.equal(first.alerted, false);
  assert.equal(kv.has(OFFICIAL_KEYS.alerted("2026-12-04")), false, "claim released");
  ok = true;
  const second = await ingestOfficialEod(payload("2026-12-04"), deps);
  assert.equal(second.alerted, true);
});

test("like for like: official OI on one close and live on the other compares live with live", () => {
  const rec = buildOfficialRecord(payload("2026-12-04")).record;
  const d3 = liveDay("2026-12-03");
  const d4 = overlayOfficialOnDay(liveDay("2026-12-04"), rec);
  assert.deepEqual(oiPairLikeForLike(d3, d4), { from: 205110, to: 218215, source: "LIVE_LIKE_FOR_LIKE" });
  const both = oiPairLikeForLike(overlayOfficialOnDay(liveDay("2026-12-03"), buildOfficialRecord(payload("2026-12-03")).record), d4);
  assert.equal(both.source, "OFFICIAL");
  assert.deepEqual([both.from, both.to], [203210, 201882]);
  const c = closeToCloseReading(d4, d3);
  assert.equal(c.oiSource, "LIVE_LIKE_FOR_LIKE");
  assert.equal(c.oiPct, 6.39, "not 205110 -> 201882 (-1.57%), which mixes live and official");
});

test("a live contract roll between the two closes is not compared day over day (gap still is)", () => {
  const recs = ["2026-12-03", "2026-12-04"].map((d) => buildOfficialRecord(payload(d)).record);
  const days = { "2026-12-03": { ...liveDay("2026-12-03"), fut: { ...liveDay("2026-12-03").fut, expiry: "2026-11-23" } }, "2026-12-04": liveDay("2026-12-04") };
  const v = buildOfficialVerdict(recs, days);
  assert.equal(v.live.status, "NOT_COMPARABLE");
  assert.equal(v.live.gapLots, 16333);
  assert.equal(v.history[0].liveRolled, true);
});

test("catch-up: an alert that never went out is sent once; later reads send nothing", async () => {
  const { catchUpOfficialAlert } = await import("../src/officialOi.js");
  const rec = buildOfficialRecord(payload("2026-12-04")).record;
  const verdict = buildOfficialVerdict([rec], {});
  const kv = new Map([[OFFICIAL_KEYS.day("2026-12-04"), rec]]);
  const sent = [];
  let ok = false;
  const deps = (todayIso) => ({
    todayIso, nowMs: Date.parse(`${todayIso}T14:00:00Z`),
    setNx: async (k, v) => (kv.has(k) ? false : (kv.set(k, v), true)),
    del: async (k) => { kv.delete(k); },
    mget: async (ks) => ks.map((k) => kv.get(k) ?? null),
    sendText: async (t) => { sent.push(t); return ok; },
  });
  const failed = await catchUpOfficialAlert(verdict, deps("2026-12-04"));
  assert.equal(failed.status, "SEND_FAILED");
  assert.equal(kv.has(OFFICIAL_KEYS.alerted("2026-12-04")), false, "claim released after a failed send");
  ok = true;
  assert.equal((await catchUpOfficialAlert(verdict, deps("2026-12-04"))).status, "SENT");
  assert.equal((await catchUpOfficialAlert(verdict, deps("2026-12-04"))).status, "ALREADY_SENT");
  assert.equal((await catchUpOfficialAlert(verdict, deps("2026-12-05"))).status, "ALREADY_SENT");
  assert.equal(sent.length, 2, "one failed try, then exactly one delivered alert");
  assert.ok(sent[1].includes("OFFICIAL CLOSE"));
});

test("catch-up: skips old verdicts, silent backfills and dates whose push-time alert went out", async () => {
  const { catchUpOfficialAlert } = await import("../src/officialOi.js");
  const rec = buildOfficialRecord(payload("2026-12-04")).record;
  const verdict = buildOfficialVerdict([rec], {});
  const sent = [];
  const mk = (kv, todayIso) => ({
    todayIso, nowMs: Date.parse(`${todayIso}T14:00:00Z`),
    setNx: async (k, v) => (kv.has(k) ? false : (kv.set(k, v), true)),
    del: async (k) => { kv.delete(k); },
    mget: async (ks) => ks.map((k) => kv.get(k) ?? null),
    sendText: async (t) => { sent.push(t); return true; },
  });
  assert.equal((await catchUpOfficialAlert(verdict, mk(new Map(), "2026-12-07"))).status, "NOT_DUE", "older than a day");
  assert.equal((await catchUpOfficialAlert(verdict, mk(new Map(), "2026-12-03"))).status, "NOT_DUE", "future date");
  assert.equal((await catchUpOfficialAlert(null, mk(new Map(), "2026-12-04"))).status, "NOT_DUE");
  const silentKv = new Map([[OFFICIAL_KEYS.day("2026-12-04"), { ...rec, silent: true }]]);
  assert.equal((await catchUpOfficialAlert(verdict, mk(silentKv, "2026-12-04"))).status, "SILENT");
  assert.equal((await catchUpOfficialAlert(verdict, mk(silentKv, "2026-12-04"))).status, "ALREADY_SENT", "silent claim kept");
  assert.equal(sent.length, 0);
  // Push-time alert sent → catch-up finds the claim and sends nothing.
  const kv = new Map();
  const ingestDeps = {
    nowMs: Date.parse("2026-12-04T13:00:00Z"), todayIso: "2026-12-04",
    set: async (k, v) => { kv.set(k, v); },
    mget: async (ks) => ks.map((k) => kv.get(k) ?? null),
    setNx: async (k, v) => (kv.has(k) ? false : (kv.set(k, v), true)),
    del: async (k) => { kv.delete(k); },
    sendText: async (t) => { sent.push(t); return true; },
    loadDays: async () => [],
  };
  assert.equal((await ingestOfficialEod(payload("2026-12-04"), ingestDeps)).alerted, true);
  assert.equal((await catchUpOfficialAlert(kv.get(OFFICIAL_KEYS.verdict), mk(kv, "2026-12-04"))).status, "ALREADY_SENT");
  assert.equal(sent.length, 1);
  // A silent ingest marks the stored record.
  const kv2 = new Map();
  await ingestOfficialEod({ ...payload("2026-12-04"), alert: false }, { ...ingestDeps, set: async (k, v) => { kv2.set(k, v); }, mget: async (ks) => ks.map((k) => kv2.get(k) ?? null), setNx: async () => true });
  assert.equal(kv2.get(OFFICIAL_KEYS.day("2026-12-04")).silent, true);
});
