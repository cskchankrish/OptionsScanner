/**
 * PCR vs Nifty chart data (display only; nothing here feeds a decision, an alert or an order).
 *
 * Intraday: the near expiry's whole-chain PCR recorded each minute in nifty:sc:flow:<date> (kept as
 * the day document's flowPath after the close; recording began 17-Dec-2026), with Nifty spot from the
 * day document's series (past days) or the live timeline (today). Served by GET /api/swing?pcr=1.
 *
 * Positional: the end-of-day record (eodHistory on /api/nifty-oi): PCR and Nifty close per session.
 * PCR is per expiry, so it jumps when the near expiry rolls over; weekly expiry days are marked.
 */
import { getSessionKindForDate, dowOfIsoDate } from "./marketCalendar.js";

export const PCR_FLOW_FROM = "2026-12-17";
export const PCR_CHART_DAYS = 10; // calendar days of intraday history served
export const SESSION_OPEN = 555; // 09:15
export const SESSION_CLOSE = 930; // 15:30

const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const pos = (v) => { const n = num(v); return n !== null && n > 0 ? n : null; };

/** Spot at minute m from a sorted [{m, s}] list: the last reading at or before m. */
function spotAt(list, m) {
  let lo = 0, hi = list.length - 1, best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].m <= m) { best = list[mid].s; lo = mid + 1; } else hi = mid - 1;
  }
  return best;
}

/**
 * One day's intraday points [{m, s, r}] (minute, spot, PCR) inside the session, sorted by minute.
 * flow: { m: [], r: [] } (compactFlowPath); spots: [{m, s}] in any order. A minute keeps the spot
 * last seen at or before it, so the two series line up on the PCR minutes; minutes with spot but no
 * PCR are kept too (s only), so the price line is whole even where PCR was not recorded.
 */
export function dayPoints(flow, spots) {
  const sp = (Array.isArray(spots) ? spots : [])
    .map((p) => ({ m: num(p?.m), s: pos(p?.s) }))
    .filter((p) => p.m !== null && p.s !== null && p.m >= SESSION_OPEN && p.m <= SESSION_CLOSE)
    .sort((a, b) => a.m - b.m);
  const by = new Map();
  for (const p of sp) by.set(p.m, { m: p.m, s: p.s, r: null });
  const fm = Array.isArray(flow?.m) ? flow.m : [];
  fm.forEach((m0, i) => {
    const m = num(m0);
    const r = pos(flow.r?.[i]);
    if (m === null || r === null || m < SESSION_OPEN || m > SESSION_CLOSE) return;
    const cur = by.get(m) || { m, s: spotAt(sp, m), r: null };
    cur.r = r;
    by.set(m, cur);
  });
  return [...by.values()].sort((a, b) => a.m - b.m);
}

/** Spot readings [{m, s}] from a day document's compact series { m, s }. */
export function seriesSpots(series) {
  const m = Array.isArray(series?.m) ? series.m : [];
  return m.map((x, i) => ({ m: x, s: series.s?.[i] }));
}

/** Spot readings [{m, s}] from live timeline ticks (synthetic placeholders skipped). */
export function timelineSpots(timeline) {
  return (Array.isArray(timeline) ? timeline : [])
    .filter((p) => p && p.synthetic !== true)
    .map((p) => ({ m: p.minutes, s: p.spot }));
}

/**
 * The served shape of one day: { m, s, r } columns on the PCR minutes, from a stored day document.
 * null when the document has no PCR path.
 */
export function pcrDayFromDoc(doc, date) {
  if (!doc || doc.date !== date || !doc.flowPath?.m?.length) return null;
  const pts = dayPoints(doc.flowPath, seriesSpots(doc.series)).filter((p) => p.r !== null);
  if (!pts.length) return null;
  return { m: pts.map((p) => p.m), s: pts.map((p) => p.s), r: pts.map((p) => p.r) };
}

/** Session dates (newest first) the intraday chart serves, from PCR_FLOW_FROM on. */
export function pcrChartDates(today, days = PCR_CHART_DAYS) {
  const t0 = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(t0)) return [];
  const out = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(t0 - i * 86400000).toISOString().slice(0, 10);
    if (d < PCR_FLOW_FROM) break;
    if (getSessionKindForDate(d) !== "CLOSED") out.push(d);
  }
  return out;
}

/**
 * The weekly Nifty expiry of the week holding isoDate: Tuesday, or the trading day before it when
 * Tuesday is an exchange holiday (24-Nov-2026 → 23-Nov). Display marker only.
 */
export function weeklyExpiryOf(isoDate) {
  const dow = dowOfIsoDate(isoDate);
  if (dow === null) return null;
  const t0 = Date.parse(`${isoDate}T00:00:00Z`) + (2 - dow) * 86400000;
  for (let i = 0; i < 5; i++) {
    const d = new Date(t0 - i * 86400000).toISOString().slice(0, 10);
    if (getSessionKindForDate(d) === "WEEKDAY") return d;
  }
  return null;
}

export const isExpiryDay = (isoDate) => Boolean(isoDate) && weeklyExpiryOf(isoDate) === isoDate;

/**
 * Daily rows [{date, close, pcr, live, expiry}] oldest first from eodHistory rows (isoDate, entrySpot,
 * pcr, provisional). One row per date (the first seen wins: the list is newest first and already
 * deduped by the server); rows without a positive close or PCR are skipped.
 */
export function dailyRows(eodHistory) {
  const seen = new Set();
  const out = [];
  for (const r of Array.isArray(eodHistory) ? eodHistory : []) {
    const date = typeof r?.isoDate === "string" ? r.isoDate : null;
    const close = pos(r?.entrySpot);
    const pcr = pos(r?.pcr);
    if (!date || seen.has(date) || close === null || pcr === null) continue;
    seen.add(date);
    out.push({ date, close, pcr, live: Boolean(r.provisional), expiry: isExpiryDay(date) });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

/**
 * Daily rows from the NSE bhavcopy history file (src/data/pcrHistory.json: { fields, rows }), oldest first.
 * A session is an expiry day when it is the near expiry of an earlier row (history has the real
 * expiry dates, Thursday before Sep 2025 and Tuesday after), so no weekday rule is needed.
 */
export function historyRows(file) {
  const f = Array.isArray(file?.fields) ? file.fields : [];
  const iD = f.indexOf("date"), iC = f.indexOf("close"), iP = f.indexOf("pcr"), iE = f.indexOf("exp");
  if (iD < 0 || iC < 0 || iP < 0) return [];
  const rows = (Array.isArray(file.rows) ? file.rows : []).filter((r) => Array.isArray(r) && typeof r[iD] === "string");
  const exps = new Set(iE >= 0 ? rows.map((r) => r[iE]) : []);
  const out = [];
  for (const r of rows) {
    const close = pos(r[iC]), pcr = pos(r[iP]);
    if (close === null || pcr === null) continue;
    out.push({ date: r[iD], close, pcr, live: false, expiry: exps.has(r[iD]), src: "nse" });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** History rows, then the dashboard's own rows for sessions after the history ends (today included). */
export function mergeDaily(hist, recorded) {
  const h = Array.isArray(hist) ? hist : [];
  const lastH = h.length ? h[h.length - 1].date : "";
  return [...h, ...(Array.isArray(recorded) ? recorded : []).filter((r) => r.date > lastH).map((r) => ({ ...r, src: "live" }))];
}

/** A padded [lo, hi] range over the values, with `minSpan` so a flat line is not blown up. */
export function niceRange(values, minSpan) {
  const v = values.filter((x) => x !== null && Number.isFinite(x));
  if (!v.length) return null;
  let lo = Math.min(...v), hi = Math.max(...v);
  if (hi - lo < minSpan) { const c = (hi + lo) / 2; lo = c - minSpan / 2; hi = c + minSpan / 2; }
  const pad = (hi - lo) * 0.08;
  return [lo - pad, hi + pad];
}

/** "09:15" from minutes. */
export const hhmmOf = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
