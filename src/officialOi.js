/**
 * Official end-of-day NIFTY futures data (NSE F&O bhavcopy) — the "final verdict" on a session's
 * futures flow.
 *
 * Why: the exchange's LIVE open interest (what the scanner sees during the session) is provisional.
 * NSE's final end-of-day OI, published in the F&O bhavcopy at about 18:00 IST, is the settled figure.
 * Checked on 26-Nov..4-Dec-2026, the live session-end OI ran +0.9% to +8.1% ABOVE the official one
 * (16,333 lots on 4-Dec) and its day-over-day direction disagreed on 3 of 6 days, so the live
 * whole-day reading said LONG BUILDUP on 4-Dec while the official data says SHORT COVERING.
 *
 * Flow: the VM (nifty-algo live/official_eod.py) downloads the bhavcopy after ~18:00 IST and POSTs the
 * NIFTY index-futures rows to /api/poll as `officialEod`. This module validates them, stores one
 * record per date (OFFICIAL_KEYS.day), and:
 *  - overlays the official closing OI on the stored day summaries (loadSwingHistory), so the weekly
 *    outlook, the carry check and the next session's "vs previous close" base use official OI; the
 *    live figure stays as fut.oiCloseLive;
 *  - builds the official verdict shown on screen: the day's quadrant, the multi-session window, and
 *    the live reading it confirms or revises, plus a running live-vs-official study.
 * Pure functions only (no I/O) except where a store is passed in.
 */
import { PRICE_DEADBAND_PCT, OI_DEADBAND_PCT } from "./smartMoneyFusion.js";

export const OFFICIAL_SOURCE = "NSE_BHAVCOPY";
export const OFFICIAL_VERSION = 1;
export const OFFICIAL_KEYS = {
  day: (d) => `nifty:official:fut:${d}`,
  alerted: (d) => `nifty:official:alerted:${d}`,
};
/** Sessions in the multi-session window (first close → last close), like the weekly outlook's. */
export const OFFICIAL_WINDOW_SESSIONS = 5;
/** Sessions in the live-vs-official study. */
export const OFFICIAL_STUDY_SESSIONS = 30;

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
const r2 = (x) => Math.round(x * 100) / 100;
const pct = (a, b) => ((a - b) / b) * 100;

export const QUADRANT_LABELS = {
  LONG_BUILDUP: "LONG BUILD-UP",
  SHORT_BUILDUP: "SHORT BUILD-UP",
  SHORT_COVERING: "SHORT COVERING",
  LONG_UNWINDING: "LONG UNWINDING",
  NEUTRAL: "NEUTRAL (inside the deadbands)",
};
const QUADRANT_MEANING = {
  LONG_BUILDUP: "price up with new positions: fresh buying",
  SHORT_BUILDUP: "price down with new positions: fresh selling",
  SHORT_COVERING: "price up while positions closed: shorts exiting, not fresh buying",
  LONG_UNWINDING: "price down while positions closed: longs exiting, not fresh selling",
  NEUTRAL: "price or OI change too small to read",
};

/** The same quadrant rule and deadbands as the live reading (smartMoneyFusion.classifyFuturesQuadrant). */
export function quadrantOf(pricePct, oiPct) {
  if (!Number.isFinite(pricePct) || !Number.isFinite(oiPct)) return null;
  if (Math.abs(pricePct) < PRICE_DEADBAND_PCT || Math.abs(oiPct) < OI_DEADBAND_PCT) return "NEUTRAL";
  if (pricePct > 0) return oiPct > 0 ? "LONG_BUILDUP" : "SHORT_COVERING";
  return oiPct > 0 ? "SHORT_BUILDUP" : "LONG_UNWINDING";
}

/**
 * Validate the VM payload and reduce it to the stored record.
 * Payload: { date, source, url?, publishedAt?, fetchedAt?, contracts: [{ expiry, oi, chgOi, close,
 * settle, prevClose, underlying, lot }] } — oi / chgOi in SHARES as in the bhavcopy.
 * Near / next = the two nearest expiries on or after the date (the scanner's live combined OI uses
 * the same two contracts). Changes are like-for-like (the same contracts' previous OI from chgOi),
 * so a day after a monthly expiry is not distorted by the expired contract.
 * @returns {{ ok: true, record } | { ok: false, error }}
 */
export function buildOfficialRecord(payload, { nowMs = Date.now() } = {}) {
  const p = payload && typeof payload === "object" ? payload : null;
  if (!p) return { ok: false, error: "officialEod must be an object" };
  const date = String(p.date || "");
  if (!ISO.test(date)) return { ok: false, error: "date must be YYYY-MM-DD" };
  if (!Array.isArray(p.contracts) || p.contracts.length < 2) return { ok: false, error: "need at least two NIFTY futures contracts" };
  // Parse every row loosely (expiry / oi / chgOi / lot); only the two contracts used are fully validated,
  // so a far contract with a missing price cannot reject the day.
  const rows = [];
  for (const c of p.contracts) {
    const expiry = String(c?.expiry || "");
    const row = {
      expiry,
      oi: num(c?.oi),
      chgOi: num(c?.chgOi),
      close: num(c?.close),
      settle: num(c?.settle),
      prevClose: num(c?.prevClose),
      underlying: num(c?.underlying),
      lot: num(c?.lot),
    };
    if (!ISO.test(expiry) || !(row.oi >= 0) || !Number.isFinite(row.chgOi) || !(row.lot > 0)) continue;
    rows.push(row);
  }
  // Unexpired contracts with open interest. On an expiry day the expiring contract can be listed with
  // its OI already settled to zero; it is then skipped and the next two are used.
  const live = rows.filter((r) => r.expiry >= date && r.oi > 0).sort((a, b) => (a.expiry < b.expiry ? -1 : 1));
  if (live.length < 2) return { ok: false, error: "fewer than two unexpired contracts with open interest" };
  const [near, next] = live;
  for (const r of [near, next]) {
    if (!(r.close > 0) || !(r.prevClose > 0)) return { ok: false, error: `contract ${r.expiry}: close and prevClose are required` };
    if (r.oi - r.chgOi < 0) return { ok: false, error: `contract ${r.expiry}: previous OI would be negative` };
  }
  // OI is in shares; one reference lot (the near contract's) converts both, so a lot revision that
  // reaches only the next contract does not distort the combined figure.
  const lot = near.lot;
  const oiLots = (near.oi + next.oi) / lot;
  const prevOiLots = (near.oi - near.chgOi + next.oi - next.chgOi) / lot;
  if (!(prevOiLots > 0)) return { ok: false, error: "previous combined OI is zero" };
  const pricePct = pct(near.close, near.prevClose);
  const oiPct = pct(oiLots, prevOiLots);
  const record = {
    v: OFFICIAL_VERSION,
    date,
    source: OFFICIAL_SOURCE,
    url: typeof p.url === "string" ? p.url.slice(0, 300) : null,
    publishedAt: typeof p.publishedAt === "string" ? p.publishedAt.slice(0, 40) : null,
    fetchedAt: typeof p.fetchedAt === "string" ? p.fetchedAt.slice(0, 40) : null,
    storedAt: new Date(nowMs).toISOString(),
    lot,
    nextLot: next.lot,
    near: { expiry: near.expiry, close: near.close, settle: Number.isFinite(near.settle) ? near.settle : near.close, prevClose: near.prevClose, oiLots: near.oi / lot, chgOiLots: near.chgOi / lot },
    next: { expiry: next.expiry, close: next.close, oiLots: next.oi / lot, chgOiLots: next.chgOi / lot },
    spotClose: Number.isFinite(near.underlying) && near.underlying > 0 ? near.underlying : null,
    oiLots: r2(oiLots),
    prevOiLots: r2(prevOiLots),
    priceChange: r2(near.close - near.prevClose),
    pricePct: r2(pricePct),
    oiPct: r2(oiPct),
    quadrant: quadrantOf(pricePct, oiPct),
  };
  return { ok: true, record };
}

/**
 * Close-to-close OI for two day summaries, like for like. When one close carries the official
 * (bhavcopy) OI and the other only the live one, both fall back to the live value (live OI runs
 * ~1-8% above official, so mixing them fakes a build-up). Returns { from, to, source } where
 * source is "OFFICIAL", "LIVE" or "LIVE_LIKE_FOR_LIKE"; from/to may be NaN when not recorded.
 */
export function oiPairLikeForLike(a, b) {
  const fa = a?.fut || {}, fb = b?.fut || {};
  const offA = fa.oiSource === OFFICIAL_SOURCE, offB = fb.oiSource === OFFICIAL_SOURCE;
  if (offA === offB) return { from: Number(fa.oiClose), to: Number(fb.oiClose), source: offA ? "OFFICIAL" : "LIVE" };
  const liveOf = (f) => Number(f.oiSource === OFFICIAL_SOURCE ? f.oiCloseLive : f.oiClose);
  return { from: liveOf(fa), to: liveOf(fb), source: "LIVE_LIKE_FOR_LIKE" };
}

/** A stored record is usable when it carries what the verdict needs. */
export function isOfficialRecord(r) {
  return Boolean(r && typeof r === "object" && r.source === OFFICIAL_SOURCE && ISO.test(String(r.date)) && r.oiLots > 0 && Number.isFinite(r.oiPct) && Number.isFinite(r.pricePct));
}

/**
 * The stored day summary with the official close applied: fut.oiClose becomes the official
 * near+next OI (lots, the unit the scanner uses), the live value is kept as fut.oiCloseLive.
 * A summary without futures data is returned unchanged.
 */
export function overlayOfficialOnDay(day, rec) {
  if (!day || !day.fut || !isOfficialRecord(rec) || rec.date !== day.date) return day;
  if (day.fut.oiSource === OFFICIAL_SOURCE) return day;
  return {
    ...day,
    fut: {
      ...day.fut,
      oiCloseLive: day.fut.oiClose ?? null,
      oiClose: rec.oiLots,
      oiSource: OFFICIAL_SOURCE,
      officialClose: rec.near.close,
    },
  };
}

/**
 * The multi-session window (first record's previous close → last record's close), chained from the
 * like-for-like daily changes so a contract roll inside the window does not distort it.
 */
export function officialWindow(records, sessions = OFFICIAL_WINDOW_SESSIONS) {
  const rs = (records || []).filter(isOfficialRecord).sort((a, b) => (a.date < b.date ? -1 : 1));
  // `sessions` closes → sessions − 1 daily changes (same span as the weekly outlook's window).
  const changes = rs.slice(-(Math.max(2, sessions) - 1));
  if (changes.length < 2) return null;
  // Exact ratios (the stored percentages are rounded): close / previous close, OI / previous OI.
  const pf = changes.reduce((m, r) => m * (r.near.close / r.near.prevClose), 1);
  const of = changes.reduce((m, r) => m * (r.oiLots / r.prevOiLots), 1);
  const pricePct = (pf - 1) * 100;
  const oiPct = (of - 1) * 100;
  const fromDate = rs[rs.length - changes.length - 1]?.date || null;
  return {
    from: fromDate,
    to: changes[changes.length - 1].date,
    changes: changes.length,
    pricePct: r2(pricePct),
    oiPct: r2(oiPct),
    quadrant: quadrantOf(pricePct, oiPct),
    days: changes.map((r) => ({ date: r.date, pricePct: r.pricePct, oiPct: r.oiPct, quadrant: r.quadrant })),
  };
}

/**
 * Live-vs-official comparison for one date. `liveDay` / `livePrevDay` are the stored day summaries
 * BEFORE the overlay (fut.oiClose = the live session-end OI); after the overlay fut.oiCloseLive holds it.
 */
export function compareLiveToOfficial(rec, liveDay, livePrevDay) {
  if (!isOfficialRecord(rec)) return null;
  const liveOf = (d) => {
    const f = d?.fut;
    if (!f) return NaN;
    const v = f.oiSource === OFFICIAL_SOURCE ? f.oiCloseLive : f.oiClose;
    return num(v);
  };
  const liveClose = liveOf(liveDay);
  const livePrev = liveOf(livePrevDay);
  const out = { date: rec.date, officialQuadrant: rec.quadrant, officialOiPct: rec.oiPct, liveOiClose: Number.isFinite(liveClose) && liveClose > 0 ? liveClose : null };
  if (out.liveOiClose) {
    out.gapLots = r2(out.liveOiClose - rec.oiLots);
    out.gapPct = r2(pct(out.liveOiClose, rec.oiLots));
  }
  // The live near+next pair changes on a contract roll (e.g. 23-Nov Nov+Dec → 25-Nov Dec+Jan), so its
  // close-to-close change is not comparable; the official change is like for like via chgOi.
  const ea = liveDay?.fut?.expiry, eb = livePrevDay?.fut?.expiry;
  const rolled = Boolean(ea && eb && String(ea) !== String(eb));
  if (rolled) out.liveRolled = true;
  if (out.liveOiClose && livePrev > 0 && !rolled) {
    const liveOiPct = pct(out.liveOiClose, livePrev);
    const livePx = num(liveDay?.fut?.close);
    const livePrevPx = num(livePrevDay?.fut?.close);
    const livePricePct = livePx > 0 && livePrevPx > 0 ? pct(livePx, livePrevPx) : rec.pricePct;
    out.liveOiPct = r2(liveOiPct);
    out.liveQuadrant = quadrantOf(livePricePct, liveOiPct);
    out.directionAgrees = Math.sign(r2(liveOiPct)) === Math.sign(rec.oiPct);
    out.quadrantAgrees = out.liveQuadrant === rec.quadrant;
  }
  return out;
}

function median(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Running study over the compared sessions (newest last). */
export function liveVsOfficialStudy(comparisons) {
  const cs = (comparisons || []).filter(Boolean);
  const gaps = cs.map((c) => c.gapPct).filter(Number.isFinite);
  const dir = cs.filter((c) => typeof c.directionAgrees === "boolean");
  const quad = cs.filter((c) => typeof c.quadrantAgrees === "boolean");
  return {
    sessions: gaps.length,
    medianGapPct: gaps.length ? r2(median(gaps)) : null,
    minGapPct: gaps.length ? r2(Math.min(...gaps)) : null,
    maxGapPct: gaps.length ? r2(Math.max(...gaps)) : null,
    liveHigherCount: gaps.filter((g) => g > 0).length,
    directionAgree: dir.filter((c) => c.directionAgrees).length,
    directionN: dir.length,
    quadrantAgree: quad.filter((c) => c.quadrantAgrees).length,
    quadrantN: quad.length,
  };
}

/**
 * The verdict shown on screen and sent to Telegram.
 * @param records   official records (any order; the latest is the verdict's date)
 * @param liveDays  stored day summaries by date (live OI, before or after the overlay)
 */
export function buildOfficialVerdict(records, liveDays = {}) {
  const rs = (records || []).filter(isOfficialRecord).sort((a, b) => (a.date < b.date ? -1 : 1));
  if (!rs.length) return null;
  const latest = rs[rs.length - 1];
  // The live day-over-day change needs the PREVIOUS SESSION's live close: the previous official
  // record's date. If that session has no record or no stored live day, only the gap is compared.
  const prevLiveOf = (i) => (i > 0 ? liveDays[rs[i - 1].date] || null : null);
  const start = Math.max(0, rs.length - OFFICIAL_STUDY_SESSIONS);
  const comparisons = rs.slice(start).map((r, j) => compareLiveToOfficial(r, liveDays[r.date], prevLiveOf(start + j)));
  const today = comparisons[comparisons.length - 1];
  const window = officialWindow(rs);
  return {
    v: OFFICIAL_VERSION,
    date: latest.date,
    source: OFFICIAL_SOURCE,
    publishedAt: latest.publishedAt,
    day: {
      futClose: latest.near.close,
      expiry: latest.near.expiry,
      spotClose: latest.spotClose,
      priceChange: latest.priceChange,
      pricePct: latest.pricePct,
      oiLots: latest.oiLots,
      prevOiLots: latest.prevOiLots,
      oiPct: latest.oiPct,
      quadrant: latest.quadrant,
      label: QUADRANT_LABELS[latest.quadrant] || latest.quadrant,
      meaning: QUADRANT_MEANING[latest.quadrant] || "",
    },
    window: window ? { ...window, label: QUADRANT_LABELS[window.quadrant] || window.quadrant, meaning: QUADRANT_MEANING[window.quadrant] || "" } : null,
    live: today && today.liveOiClose ? {
      oiClose: today.liveOiClose,
      oiPct: today.liveOiPct ?? null,
      quadrant: today.liveQuadrant ?? null,
      label: today.liveQuadrant ? QUADRANT_LABELS[today.liveQuadrant] : null,
      gapLots: today.gapLots,
      gapPct: today.gapPct,
      status: today.quadrantAgrees === true ? "CONFIRMED" : today.quadrantAgrees === false ? "REVISED" : "NOT_COMPARABLE",
    } : null,
    study: liveVsOfficialStudy(comparisons),
    history: comparisons.slice(-10).reverse(),
  };
}

const fmtPct = (x) => (Number.isFinite(x) ? `${x >= 0 ? "+" : ""}${x.toFixed(2)}%` : "n/a");
const fmtLots = (x) => (Number.isFinite(x) ? Math.round(x).toLocaleString("en-IN") : "n/a");
const fmtDate = (iso) => {
  const [y, m, d] = String(iso || "").split("-");
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m) - 1];
  return mon ? `${Number(d)}-${mon}-${y}` : String(iso || "");
};

/** Telegram Markdown text for the verdict (one per date). */
export function officialVerdictText(v) {
  if (!v) return null;
  const d = v.day;
  const lines = [
    `📋 *OFFICIAL CLOSE · NSE bhavcopy · ${fmtDate(v.date)}*`,
    `• *Day:* futures ${d.futClose} (${fmtPct(d.pricePct)}) · OI ${fmtLots(d.oiLots)} lots (${fmtPct(d.oiPct)}) → *${d.label}*`,
    `   _${d.meaning}_`,
  ];
  if (v.live) {
    const tag = v.live.status === "REVISED" ? "❗ *REVISED*" : v.live.status === "CONFIRMED" ? "✅ confirmed" : "not comparable";
    lines.push(`• *Live reading at the close:* OI ${fmtPct(v.live.oiPct)} → ${v.live.label || "n/a"} — ${tag} (live OI was ${fmtPct(v.live.gapPct)} vs official)`);
  }
  if (v.window) {
    lines.push(`• *${fmtDate(v.window.from)} → ${fmtDate(v.window.to)}:* price ${fmtPct(v.window.pricePct)}, OI ${fmtPct(v.window.oiPct)} → *${v.window.label}*`);
  }
  const s = v.study;
  if (s && s.sessions) {
    lines.push(`• *Live vs official (last ${s.sessions}):* live OI above official on ${s.liveHigherCount}/${s.sessions} days, median ${fmtPct(s.medianGapPct)}${s.directionN ? `; OI direction matched ${s.directionAgree}/${s.directionN}` : ""}`);
  }
  lines.push("_The live OI during the session is provisional; these are the exchange's final figures._");
  return lines.join("\n");
}

/**
 * Read the official records for `dates` (any order) with one MGET. Errors → [] (display only).
 */
export async function loadOfficialRecords(mget, dates) {
  const ds = [...new Set((dates || []).filter((d) => ISO.test(String(d))))].sort();
  if (!ds.length || typeof mget !== "function") return [];
  let vals = [];
  try {
    vals = (await mget(ds.map(OFFICIAL_KEYS.day))) || [];
  } catch (e) {
    return [];
  }
  return ds.map((d, i) => vals[i]).filter((v, i) => isOfficialRecord(v) && v.date === ds[i]);
}

OFFICIAL_KEYS.verdict = "nifty:official:verdict";
/** Calendar days read back when the verdict is rebuilt (covers the 30-session study). */
export const OFFICIAL_LOOKBACK_DAYS = 50;
/** A verdict is sent to Telegram only for a date this recent (a backfill of old dates stays silent). */
export const OFFICIAL_ALERT_MAX_AGE_DAYS = 3;
/** Telegram options for the official close alert: longer wait and one retry (two requests at most, ~10.5 s worst case). */
export const OFFICIAL_SEND_OPTS = { timeoutMs: 5000, retry: true };

function isoDaysBack(iso, n) {
  const t = Date.parse(`${iso}T00:00:00Z`);
  return Array.from({ length: n + 1 }, (_, i) => new Date(t - i * 86400000).toISOString().slice(0, 10));
}

/**
 * Ingest one VM push. deps: { set(key, value), get(key), mget(keys), setNx(key, value, ttlSec), del(key),
 * sendText(text) → false when not delivered, loadDays(dates) → day summaries, todayIso, nowMs }.
 * Stores the record, rebuilds the verdict over the stored records (the latest date wins) and sends it
 * to Telegram once per date when the pushed date is the latest and recent. Never throws.
 * @returns {{ ok, status, date?, verdict?, alerted?, error? }}
 */
export async function ingestOfficialEod(payload, deps) {
  const built = buildOfficialRecord(payload, { nowMs: deps.nowMs });
  if (!built.ok) return { ok: false, status: "OFFICIAL_REJECTED", error: built.error };
  const rec = built.record;
  if (deps.todayIso && rec.date > deps.todayIso) return { ok: false, status: "OFFICIAL_REJECTED", error: `date ${rec.date} is in the future` };
  // A silent push (backfill, alert:false) is marked so the catch-up below never alerts it later.
  const stored = payload.alert === false ? { ...rec, silent: true } : rec;
  try {
    await deps.set(OFFICIAL_KEYS.day(rec.date), stored);
  } catch (e) {
    return { ok: false, status: "OFFICIAL_STORE_FAILED", error: String(e?.message || e).slice(0, 200) };
  }
  const anchor = deps.todayIso && deps.todayIso > rec.date ? deps.todayIso : rec.date;
  const dates = isoDaysBack(anchor, OFFICIAL_LOOKBACK_DAYS);
  const records = await loadOfficialRecords(deps.mget, dates);
  if (!records.some((r) => r.date === rec.date)) records.push(rec);
  let liveDays = {};
  try {
    const days = (await deps.loadDays(dates)) || [];
    for (const d of days) if (d && d.date) liveDays[d.date] = d;
  } catch (e) {
    liveDays = {};
  }
  const verdict = buildOfficialVerdict(records, liveDays);
  try {
    await deps.set(OFFICIAL_KEYS.verdict, verdict);
  } catch (e) { /* the record is stored; the verdict is rebuilt on the next push */ }
  let alerted = false;
  const ageDays = deps.todayIso ? (Date.parse(`${deps.todayIso}T00:00:00Z`) - Date.parse(`${rec.date}T00:00:00Z`)) / 86400000 : 0;
  if (payload.alert !== false && verdict && verdict.date === rec.date && ageDays <= OFFICIAL_ALERT_MAX_AGE_DAYS && typeof deps.sendText === "function") {
    try {
      if (await deps.setNx(OFFICIAL_KEYS.alerted(rec.date), { at: new Date(deps.nowMs).toISOString() }, 7 * 86400)) {
        let sent = false;
        try {
          sent = (await deps.sendText(officialVerdictText(verdict))) !== false;
        } catch (e) {
          sent = false;
        }
        if (sent) alerted = true;
        else if (typeof deps.del === "function") {
          // Release the claim so catchUpOfficialAlert (run on the dashboard's official read) can send it.
          // The VM does not retry: it marks the day done once the record is stored.
          try { await deps.del(OFFICIAL_KEYS.alerted(rec.date)); } catch (e) { /* best-effort */ }
        }
      }
    } catch (e) { /* alert is best-effort */ }
  }
  return { ok: true, status: "OFFICIAL_STORED", date: rec.date, quadrant: rec.quadrant, oiPct: rec.oiPct, pricePct: rec.pricePct, verdictDate: verdict?.date || null, liveStatus: verdict?.date === rec.date ? verdict?.live?.status || null : null, alerted };
}

/** The catch-up sends a saved verdict whose alert never went out only for today or yesterday (IST). */
export const OFFICIAL_CATCHUP_MAX_AGE_DAYS = 1;

/**
 * Sends the stored verdict to Telegram when its date's alert never went out (the push-time send
 * failed and released its claim). Exactly once per date: the same NX claim as ingestOfficialEod,
 * kept for 7 days once sent. A verdict whose day record was pushed silently (alert:false) is
 * claimed and never sent. deps: { todayIso, nowMs, setNx, del, mget, sendText }. Never throws.
 * @returns {{ status: "SENT"|"ALREADY_SENT"|"NOT_DUE"|"SILENT"|"SEND_FAILED"|"UNAVAILABLE", date? }}
 */
export async function catchUpOfficialAlert(verdict, deps) {
  if (!verdict || !ISO.test(String(verdict.date || "")) || !deps || !deps.todayIso) return { status: "NOT_DUE" };
  if (typeof deps.setNx !== "function" || typeof deps.sendText !== "function") return { status: "UNAVAILABLE" };
  const date = verdict.date;
  const ageDays = (Date.parse(`${deps.todayIso}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86400000;
  if (!(ageDays >= 0 && ageDays <= OFFICIAL_CATCHUP_MAX_AGE_DAYS)) return { status: "NOT_DUE", date };
  const key = OFFICIAL_KEYS.alerted(date);
  try {
    const claimed = await deps.setNx(key, { at: new Date(deps.nowMs ?? Date.now()).toISOString(), via: "catch-up" }, 7 * 86400);
    if (!claimed) return { status: "ALREADY_SENT", date };
    let rec = null;
    try {
      rec = typeof deps.mget === "function" ? ((await deps.mget([OFFICIAL_KEYS.day(date)])) || [])[0] || null : null;
    } catch (e) { rec = null; }
    if (rec && rec.silent === true) return { status: "SILENT", date };
    let sent = false;
    try {
      sent = (await deps.sendText(officialVerdictText(verdict))) !== false;
    } catch (e) {
      sent = false;
    }
    if (sent) return { status: "SENT", date };
    if (typeof deps.del === "function") {
      try { await deps.del(key); } catch (e) { /* best-effort */ }
    }
    return { status: "SEND_FAILED", date };
  } catch (e) {
    return { status: "UNAVAILABLE", date };
  }
}
