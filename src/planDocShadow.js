/**
 * Plan document (Google Doc: Claude Duet's evening plan and weekly astro grid since 22-Dec-2026, Gemini's
 * before) — SHADOW MEASUREMENT ONLY.
 *
 * Before the open, the poller stores a verbatim snapshot of today's entry of the plan document
 * (api/argon.js parses the document). At the first live poll of the day the snapshot's half-day
 * calls are appended to the scorecard as PLAN_DOC events, and the scorecard measures each window on
 * NIFTY futures (the plan's stated ± range on Nifty spot). Later edits to the document are deliberately ignored: only the snapshot is scored.
 *
 * Nothing here feeds a decision, order, veto, EOD score or Telegram message.
 * See docs/plan-doc-shadow.md.
 *
 * Pure functions plus two small DI'd orchestration helpers (store adapter: get, setNx, del).
 */
import { hhmm } from "./dataQuality.js";
import { istParts, getSessionKindForDate, dowOfIsoDate } from "./marketCalendar.js";
import { firstLiveIndex } from "./sessionOpen.js";
import { astroLockStatus } from "./planDocV2.js";

export const PLAN_DOC_BAND_PCT = 0.15;
export const PLAN_DOC_OPEN_MINS = 555; // 09:15
export const PLAN_DOC_CLOSE_MINS = 930; // 15:30
export const PLAN_DOC_LAST_PREOPEN_MINS = 554; // 09:14
export const PLAN_DOC_EDGE_TOLERANCE_MIN = 5;
/** When carry-over quotes are skipped at the open, the first live tick may be at most this late after the window start. */
export const PLAN_DOC_LIVE_REF_MAX_MIN = 10;
export const PLAN_DOC_DEFAULT_WINDOWS = Object.freeze({
  FIRST: Object.freeze({ startMins: 555, endMins: 720 }), // 09:15–12:00
  SECOND: Object.freeze({ startMins: 750, endMins: 930 }), // 12:30–15:30
  FULL: Object.freeze({ startMins: 555, endMins: 930 }), // 09:15–15:30
});
export const PLAN_DOC_LOCK_TTL_SEC = 20 * 3600;
export const PLAN_DOC_SNAP_TTL_SEC = 400 * 86400;
export const PLAN_DOC_FETCH_TIMEOUT_MS = 8000;
export const PLAN_DOC_ENV_KEYS = ["PLAN_DOC_SHADOW_ENABLED", "PLAN_DOC_BAND_PCT", "PLAN_DOC_SNAPSHOT_START"];

export const planKeys = {
  // First-seen Locked Astro Grid row for a date and half (never overwritten; see recordAstroLocks).
  astroLock: (d, half) => `nifty:plan:astro_lock:${d}:${half}`,
  snap: (d) => `nifty:plan:snap:${d}`,
  snapLock: (d) => `nifty:plan:snap_lock:${d}`,
  eventsLock: (d) => `nifty:plan:events_lock:${d}`,
};

// ─────────────────────────────────────────────────────────────────────────────
//  Config
// ─────────────────────────────────────────────────────────────────────────────
function parseHhmm(s) {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(String(s ?? ""));
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  return h <= 23 && mi <= 59 ? h * 60 + mi : null;
}

/** PLAN_DOC_SHADOW_ENABLED (default on), PLAN_DOC_BAND_PCT (0.15), PLAN_DOC_SNAPSHOT_START ("08:45"). */
export function getPlanDocConfig(env = process.env) {
  const e = env || {};
  const enabledRaw = String(e.PLAN_DOC_SHADOW_ENABLED ?? "true").trim().toLowerCase();
  const band = Number(e.PLAN_DOC_BAND_PCT);
  const start = parseHhmm(e.PLAN_DOC_SNAPSHOT_START);
  const startMins = start !== null && start <= PLAN_DOC_LAST_PREOPEN_MINS ? start : parseHhmm("08:45");
  return {
    enabled: enabledRaw !== "false" && enabledRaw !== "0" && enabledRaw !== "off",
    bandPct: Number.isFinite(band) && band > 0 ? band : PLAN_DOC_BAND_PCT,
    snapshotStart: hhmm(startMins),
    snapshotStartMins: startMins,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Parsing (pure). Keyword entries are case-insensitive regex fragments matched at the START of a
//  word (so "BOUNCE" also matches "BOUNCES", "FALL" also matches "FALLBACK").
// ─────────────────────────────────────────────────────────────────────────────
export const PLAN_BULLISH_KEYWORDS = Object.freeze([
  "BOUNCE", "RALLY", "RALLIES", "RECOVER", "STABILI", "TURN SETUP", "BREAKOUT", "BUY", "UPSIDE", "REVERSAL UP", "UPTREND",
]);
export const PLAN_BEARISH_KEYWORDS = Object.freeze([
  "REJECT", "SELL-OFF", "SELLOFF", "SELL", "FLUSH", "BREAKDOWN", "DOWNSIDE", "STRESS", "FALL", "TEST OF S\\d", "CRASH", "DOWNTREND",
]);
export const PLAN_RANGE_KEYWORDS = Object.freeze([
  "PINNING", "PINNED", "TWO-WAY", "TWO WAY", "RANGE", "CHOP", "WHIPSAW", "SIDEWAYS", "CONSOLIDAT",
]);
/** A phrase containing any of these is never scored (direction ambiguous by construction). */
export const PLAN_AMBIGUOUS_KEYWORDS = Object.freeze(["TRAP"]);

const kwRe = (k) => new RegExp(`(?<![A-Z0-9])${k}`, "i");
const matching = (text, list) => list.filter((k) => kwRe(k).test(text));

const FIRST_TAG_RE = /(?<![A-Z0-9])(?:1ST|FIRST)[\s-]*HALF\b/i;
const SECOND_TAG_RE = /(?<![A-Z0-9])(?:2ND|SECOND)[\s-]*HALF\b/i;

/** Classifies one phrase: { call: BULLISH|BEARISH|RANGE|UNPARSED, reason }. Never guesses. */
export function classifyPlanPhrase(phrase) {
  const text = String(phrase || "").replace(FIRST_TAG_RE, " ").replace(SECOND_TAG_RE, " ").replace(/\s+/g, " ").trim();
  if (!text) return { call: "UNPARSED", reason: "empty phrase" };
  const amb = matching(text, PLAN_AMBIGUOUS_KEYWORDS);
  if (amb.length) return { call: "UNPARSED", reason: `contains ${amb.join(", ")} (direction ambiguous)` };
  const fam = {
    BULLISH: matching(text, PLAN_BULLISH_KEYWORDS),
    BEARISH: matching(text, PLAN_BEARISH_KEYWORDS),
    RANGE: matching(text, PLAN_RANGE_KEYWORDS),
  };
  const hit = Object.entries(fam).filter(([, v]) => v.length);
  if (!hit.length) return { call: "UNPARSED", reason: "no known keyword" };
  const show = (v) => v.map((k) => k.replace("\\d", "<digit>")).join(", ");
  if (hit.length > 1) return { call: "UNPARSED", reason: `mixed keyword families: ${hit.map(([f, v]) => `${f} (${show(v)})`).join(" + ")}` };
  return { call: hit[0][0], reason: `matched ${show(hit[0][1])}` };
}

/** Conviction from "(Conviction: HIGH)" etc., or null. */
export function parseConviction(stance) {
  const m = /\(\s*Conviction\s*:\s*(HIGHEST|HIGH|MEDIUM|LOW)\b/i.exec(String(stance || ""));
  return m ? m[1].toUpperCase() : null;
}

const clampMins = (v) => Math.min(PLAN_DOC_CLOSE_MINS, Math.max(PLAN_DOC_OPEN_MINS, v));

/** Window of one half from the forecast ("1st Half (09:15–12:00 IST)"), clamped, else the default. */
export function parseHalfWindow(forecast, half) {
  const def = PLAN_DOC_DEFAULT_WINDOWS[half] || PLAN_DOC_DEFAULT_WINDOWS.FULL;
  if (half === "FULL") return { ...def, fromForecast: false };
  const tag = half === "FIRST" ? "(?:1st|first)" : "(?:2nd|second)";
  const re = new RegExp(`${tag}[\\s-]*half\\s*\\(\\s*(\\d{1,2}):(\\d{2})\\s*[–\\-—]\\s*(\\d{1,2}):(\\d{2})`, "i");
  const m = re.exec(String(forecast || ""));
  if (!m) return { ...def, fromForecast: false };
  const a = Number(m[1]) * 60 + Number(m[2]);
  const b = Number(m[3]) * 60 + Number(m[4]);
  if (!(Number(m[2]) < 60 && Number(m[4]) < 60)) return { ...def, fromForecast: false };
  const startMins = clampMins(a);
  const endMins = clampMins(b);
  if (!(endMins > startMins)) return { ...def, fromForecast: false };
  return { startMins, endMins, fromForecast: true };
}

const V2_CALLS = new Set(["BULLISH", "BEARISH", "RANGE", "NO_CALL", "UNPARSED"]);
const v2Call = (c) => (V2_CALLS.has(c) ? c : "UNPARSED");
const v2Prob = (p) => (Number.isFinite(Number(p)) && p !== null ? Number(p) : null);
const v2Band = (b) => (b && Number.isFinite(Number(b.low)) && Number.isFinite(Number(b.high)) && Number(b.high) > Number(b.low) ? { low: Number(b.low), high: Number(b.high) } : null);
const v2Track = (t) => ({ call: v2Call(t?.call), prob: v2Prob(t?.prob), band: v2Band(t?.band) });
const v2Range = (r) => (Number(r?.pct) > 0 ? { pct: Number(r.pct), claimedPct: v2Prob(r.claimedPct) } : null);

/**
 * Calls of a calibrated-format session (src/planDocV2.js): one per half, the FINAL call scored as
 * the event, with the MARKET and ASTRO calls carried in `tracks` so each is scored on the same window.
 */
function parseCalibratedCalls(session) {
  const calls = [];
  for (const half of ["FIRST", "SECOND"]) {
    const h = (session.halves || []).find((x) => x && x.half === half);
    const def = PLAN_DOC_DEFAULT_WINDOWS[half];
    const ws = Number(h?.window?.startMins);
    const we = Number(h?.window?.endMins);
    let startMins = def.startMins;
    let endMins = def.endMins;
    if (Number.isFinite(ws) && Number.isFinite(we) && clampMins(we) > clampMins(ws)) {
      startMins = clampMins(ws);
      endMins = clampMins(we);
    }
    const final = v2Track(h?.final);
    const finalText = String(h?.final?.text || "");
    const statedRange = v2Range(h?.statedRange);
    calls.push({
      half,
      phrase: finalText.length > 200 ? `${finalText.slice(0, 199)}…` : finalText,
      call: final.call,
      reason: h ? String(h.final?.reason || "") + (h.note ? ` (${h.note})` : "") : "half row not found in the document",
      startMins,
      endMins,
      prob: final.prob,
      band: final.band,
      tracks: { MARKET: v2Track(h?.market), ASTRO: v2Track(h?.astro) },
      ...(statedRange ? { statedRange } : {}),
    });
  }
  return { format: "CALIBRATED_V2", conviction: null, calls };
}

/**
 * Half-day calls of one plan-document session.
 * @returns {{ conviction, calls: [{ half, phrase, call, reason, startMins, endMins }] }}
 *   Calibrated sessions also carry `format` and, per call, `prob`, `band`, `tracks` and, when the plan
 *   states one, `statedRange` { pct, claimedPct }.
 */
export function parsePlanCalls(session) {
  if (session?.format === "CALIBRATED_V2" && Array.isArray(session.halves)) return parseCalibratedCalls(session);
  const stance = String(session?.stance || "");
  const conviction = parseConviction(stance);
  const head = stance.split(/\(\s*Conviction\s*:/i)[0];
  const phrases = head.split("·").map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
  const tagOf = (p) => (FIRST_TAG_RE.test(p) ? "FIRST" : SECOND_TAG_RE.test(p) ? "SECOND" : null);
  const anyTagged = phrases.some((p) => tagOf(p));

  // [{ half, phrase }] — at most one entry per half.
  let parts = [];
  if (!phrases.length) {
    parts = [];
  } else if (anyTagged) {
    // An untagged phrase continues the preceding one (or the next one when it comes first); two
    // phrases with the same tag are joined. A joined phrase is classified as a whole (conservative).
    const byHalf = { FIRST: [], SECOND: [] };
    let current = null;
    const pending = [];
    for (const p of phrases) {
      const t = tagOf(p);
      if (FIRST_TAG_RE.test(p) && SECOND_TAG_RE.test(p)) { current = null; pending.push(p); continue; }
      if (t) {
        current = t;
        byHalf[t].push(...pending.splice(0), p);
      } else if (current) {
        byHalf[current].push(p);
      } else {
        pending.push(p);
      }
    }
    if (pending.length) {
      // Phrases that could not be attached (e.g. a phrase tagged with both halves): never guessed.
      parts.push({ half: "FULL", phrase: pending.join(" · "), forceUnparsed: "phrase could not be attached to one half" });
    }
    for (const h of ["FIRST", "SECOND"]) if (byHalf[h].length) parts.push({ half: h, phrase: byHalf[h].join(" · ") });
  } else if (phrases.length === 2) {
    parts = [{ half: "FIRST", phrase: phrases[0] }, { half: "SECOND", phrase: phrases[1] }];
  } else {
    parts = [{ half: "FULL", phrase: phrases.join(" · ") }];
  }

  const forecast = session?.forecast || "";
  const calls = parts.map(({ half, phrase, forceUnparsed }) => {
    const c = forceUnparsed ? { call: "UNPARSED", reason: forceUnparsed } : classifyPlanPhrase(phrase);
    const w = parseHalfWindow(forecast, half);
    return { half, phrase, call: c.call, reason: c.reason, startMins: w.startMins, endMins: w.endMins };
  });
  return { conviction, calls };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Session for a date (pure)
// ─────────────────────────────────────────────────────────────────────────────
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/**
 * The session whose `date` ("16 Nov") AND weekday match the IST ISO date; null when the document
 * does not cover that date (or covers it ambiguously). Never falls back to the closest day.
 */
export function findSessionForDate(sessions, isoDate) {
  if (!Array.isArray(sessions)) return null;
  const dow = dowOfIsoDate(isoDate);
  if (dow === null) return null;
  const [, mm, dd] = isoDate.split("-").map(Number);
  const matches = sessions.filter((s) => {
    const m = /^\s*(\d{1,2})\s+([A-Za-z]{3})/.exec(String(s?.date || ""));
    if (!m) return false;
    if (Number(m[1]) !== dd || MONTHS.indexOf(m[2].toLowerCase()) + 1 !== mm) return false;
    return String(s?.day || "").trim().toLowerCase() === DAY_NAMES[dow];
  });
  return matches.length === 1 ? matches[0] : null;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Snapshot (pure)
// ─────────────────────────────────────────────────────────────────────────────
export function buildPlanSnapshot({ isoDate, session, fetchedAtMs, source, late = false, cacheUpdatedAt = null }) {
  const s = session || {};
  return {
    v: 1,
    date: isoDate,
    fetchedAt: new Date(Number(fetchedAtMs) || 0).toISOString(),
    source: source === "redis_cache" ? "redis_cache" : "google_doc_live",
    late: Boolean(late),
    ...(cacheUpdatedAt ? { cacheUpdatedAt } : {}),
    raw: {
      stance: s.stance ?? null,
      forecast: s.forecast ?? null,
      action: s.action ?? null,
      sectors: s.sectors ?? null,
      sessionTitle: s.session ?? s.label ?? null,
      day: s.day ?? null,
      docDate: s.date ?? null,
      // Calibrated format: the structured halves are the source of the calls (re-parseable from raw).
      ...(s.format === "CALIBRATED_V2" ? { format: s.format, year: s.year ?? null, halves: s.halves ?? [] } : {}),
    },
    parsed: parsePlanCalls(s),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Measurement (pure). series = scorecard compact series { m: minutes[], f: futures[] }.
// ─────────────────────────────────────────────────────────────────────────────
const HIT_OUTCOME = { BULLISH: "UP", BEARISH: "DOWN", RANGE: "FLAT" };

const isScoredCall = (c) => Object.prototype.hasOwnProperty.call(HIT_OUTCOME, c);

/**
 * Informational only (never the hit): for a RANGE call that stated a band in spot points, whether the
 * spot at the window's last futures tick sat inside it. The hit stays the ±band FLAT rule on futures.
 */
function bandCheckOf(band, endSpot) {
  if (!band || !(Number(band.high) > Number(band.low))) return null;
  const s = Number(endSpot);
  if (!(s > 0)) return { low: band.low, high: band.high, endSpot: null, inside: null };
  return { low: band.low, high: band.high, endSpot: s, inside: s >= band.low && s <= band.high };
}

/**
 * Calibrated format: the MARKET and ASTRO calls of the same half, scored on the same window and the
 * same outcome as the FINAL call. A NO CALL / UNPARSED track is NOT_SCORED; when the window itself
 * could not be measured every scored track is UNMEASURABLE with the same reason.
 */
function withTracks(result, call, outcome, problem, endSpot) {
  if (!call || !call.tracks || typeof call.tracks !== "object") return result;
  const tracks = {};
  for (const k of ["MARKET", "ASTRO"]) {
    const t = call.tracks[k] || {};
    const base = { call: t.call || "UNPARSED", prob: t.prob ?? null };
    // Weekly Astro Lock: an ASTRO call the lock check does not count (changed, late row, missing row,
    // store failure — see recordAstroLocks) is measured for information but its status is UNLOCKED,
    // so it never counts (statsFor counts MEASURED only). Calls from before the lock carry no astroLock.
    const al = k === "ASTRO" && call.astroLock && typeof call.astroLock === "object" ? call.astroLock : null;
    const lock = al ? al.status || "UNKNOWN" : null;
    const uncounted = al ? al.counted === false || (al.counted === undefined && lock !== "LOCKED" && lock !== "NO_GRID") : false;
    const lockOut = lock ? { lock } : {};
    if (!isScoredCall(t.call)) tracks[k] = { ...base, status: "NOT_SCORED", hit: null, ...lockOut };
    else if (!outcome) tracks[k] = { ...base, status: "UNMEASURABLE", reason: problem || "window not measured", ...lockOut };
    else {
      const bc = t.call === "RANGE" ? bandCheckOf(t.band, endSpot) : null;
      const hit = outcome === HIT_OUTCOME[t.call];
      const why = { CHANGED: "astro call differs from the first-seen locked grid row", LATE_ROW: "the grid row was first seen on its own day (possibly added after earlier prices)", NOT_IN_GRID: "the locked grid has no row for this half", NO_GRID: "no locked grid (after the lock start)", UNKNOWN: "the lock could not be checked" }[lock] || "astro lock not satisfied";
      tracks[k] = uncounted
        ? { ...base, status: "UNLOCKED", hit, reason: `${why}; not counted`, ...lockOut, ...(bc ? { bandCheck: bc } : {}) }
        : { ...base, status: "MEASURED", hit, ...lockOut, ...(bc ? { bandCheck: bc } : {}) };
    }
  }
  return { ...result, tracks };
}

/**
 * Did the half end inside the ± range the plan stated for it? Its own question, asked whatever the call
 * was (also for NO CALL); it never changes the call's hit. The plan words the range on Nifty spot ("of the
 * open", "of the 12:30 price"), so unlike the call it is measured on spot: from the official open for a half
 * that starts with the session (cfg.spotOpen; the first spot tick when the day has none), else from the spot
 * price at the start, to the spot price at the end of the half. `held` is null when a price is missing.
 */
function withStatedRange(result, call, series, cfg) {
  const range = v2Range(call?.statedRange);
  if (!range) return result;
  const start = Number(call.startMins);
  const end = Number(call.endMins);
  const tol = PLAN_DOC_EDGE_TOLERANCE_MIN;
  let ref = null;
  let fin = null;
  (series?.m || []).forEach((raw, i) => {
    const t = { minutes: Number(raw), price: Number(series.s?.[i]) };
    if (!(t.price > 0) || !Number.isFinite(t.minutes)) return;
    if (t.minutes >= start && t.minutes <= start + tol && (!ref || t.minutes < ref.minutes)) ref = t;
    if (t.minutes <= end && t.minutes >= end - tol && (!fin || t.minutes >= fin.minutes)) fin = t;
  });
  const open = Number(cfg?.spotOpen);
  // More than 10% away from the end of the half is not today's open.
  const useOpen = start === PLAN_DOC_OPEN_MINS && open > 0 && fin !== null && Math.abs(open / fin.price - 1) < 0.1;
  if (!fin || !(useOpen || (ref && fin.minutes > ref.minutes))) return { ...result, statedRange: { ...range, held: null } };
  const from = useOpen ? open : ref.price;
  const spotMovePct = Math.round(((fin.price - from) / from) * 100 * 10000) / 10000;
  return { ...result, statedRange: { ...range, held: Math.abs(spotMovePct) <= range.pct, spotMovePct, from: useOpen ? "OPEN" : hhmm(ref.minutes), to: hhmm(fin.minutes) } };
}

/** cfg = { bandPct, spotOpen }: the flat band of the call, and the day's official Nifty open for the stated range. */
export function measurePlanCall(call, series, cfg = {}) {
  return withStatedRange(measureCallWindow(call, series, cfg), call, series, cfg);
}

function measureCallWindow(call, series, cfg) {
  const bandPct = Number(cfg?.bandPct) > 0 ? Number(cfg.bandPct) : PLAN_DOC_BAND_PCT;
  const start = Number(call?.startMins);
  const end = Number(call?.endMins);
  const scored = isScoredCall(call?.call);
  const unscored = (extra) => ({ status: "NOT_SCORED", reason: `call ${call?.call || "missing"}: not scored`, hit: null, ...extra });
  if (!(Number.isFinite(start) && Number.isFinite(end) && end > start)) {
    return withTracks(scored ? { status: "UNMEASURABLE", reason: "invalid window" } : unscored({}), call, null, "invalid window");
  }
  const ticks = [];
  const m = series?.m || [];
  for (let i = 0; i < m.length; i++) {
    const p = Number(series.f?.[i]);
    if (p > 0 && Number.isFinite(Number(m[i]))) ticks.push({ minutes: Number(m[i]), price: p, spot: Number(series.s?.[i]) || null });
  }
  ticks.sort((a, b) => a.minutes - b.minutes);
  const tol = PLAN_DOC_EDGE_TOLERANCE_MIN;
  // Carry-over quotes at the open (the previous session's price) are never a reference.
  const live = firstLiveIndex(series);
  const liveMin = live.skipped > 0 && Number.isFinite(Number(live.minutes)) ? Number(live.minutes) : null;
  const shifted = liveMin !== null && start < liveMin;
  let ref;
  let problem = null;
  if (shifted) {
    ref = ticks.find((t) => t.minutes >= liveMin);
    if (ref && ref.minutes > start + PLAN_DOC_LIVE_REF_MAX_MIN) {
      problem = `first live futures tick ${hhmm(ref.minutes)} is more than ${PLAN_DOC_LIVE_REF_MAX_MIN} min after the window start ${hhmm(start)}`;
      ref = null;
    }
  } else {
    ref = ticks.find((t) => t.minutes >= start && t.minutes <= start + tol);
  }
  let fin = null;
  for (const t of ticks) if (t.minutes <= end && t.minutes >= end - tol) fin = t;
  if (problem) ref = null; // reason already set: first live tick too late
  else if (!ref) problem = `no futures tick within ${tol} min after the window start ${hhmm(start)}`;
  else if (!fin) problem = `no futures tick within ${tol} min before the window end ${hhmm(end)}${ticks.length && ticks[ticks.length - 1].minutes < end - tol ? " (window not over yet, or a data gap)" : ""}`;
  else if (!(fin.minutes > ref.minutes)) problem = "window has no span between its first and last tick";
  if (problem) return withTracks(scored ? { status: "UNMEASURABLE", reason: problem } : unscored({}), call, null, problem);
  const movePct = Math.round(((fin.price - ref.price) / ref.price) * 100 * 10000) / 10000;
  const outcome = movePct >= bandPct ? "UP" : movePct <= -bandPct ? "DOWN" : "FLAT";
  const bc = call?.call === "RANGE" ? bandCheckOf(call.band, fin.spot) : null;
  const base = {
    refPrice: ref.price, refAt: hhmm(ref.minutes), endPrice: fin.price, endAt: hhmm(fin.minutes),
    movePct, movePts: Math.round((fin.price - ref.price) * 100) / 100, outcome, bandPct,
    ...(shifted ? { refShifted: true, staleSkipped: live.skipped } : {}),
    ...(bc ? { bandCheck: bc } : {}),
  };
  if (!scored) return withTracks(unscored(base), call, outcome, null, fin.spot);
  return withTracks({ status: "MEASURED", ...base, hit: outcome === HIT_OUTCOME[call.call] }, call, outcome, null, fin.spot);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Orchestration (DI; never throws)
// ─────────────────────────────────────────────────────────────────────────────
function withTimeout(promise, ms, label = "timeout") {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(label)), ms); }),
  ]);
}

/**
 * Weekly Astro Lock check (since 1-Dec-2026). The document's "Locked Astro Grid" is written on Sunday,
 * blind to the week's prices, and each night's ASTRO cell must repeat it verbatim. The document itself
 * cannot prove that: its writer could rewrite Thursday's grid row on Wednesday night. So every grid row is
 * stored the FIRST time a pre-open snapshot sees it (setNx, never overwritten; past dates are never
 * recorded), and the day's ASTRO cell is compared with that first-seen row.
 *
 * Statuses (`counted` says whether the ASTRO call counts in the astro tallies):
 *   LOCKED       the cell repeats the first-seen row, and that row was seen at an EARLIER pre-open, or
 *                the session is the first one after the grid's written date (Sunday → Monday: no
 *                snapshot could have seen it earlier). counted.
 *   LATE_ROW     the row was first seen on its own date and is not the first session after its written
 *                date (or has none): it may have been added after earlier sessions' prices. not counted.
 *   CHANGED      the cell differs from the first-seen row. not counted.
 *   NOT_IN_GRID  a grid exists but has no row for this half. not counted.
 *   NO_GRID      no grid at all: counted only before ASTRO_LOCK_START (the nightly era).
 *   UNKNOWN      the store failed: fail closed, not counted.
 * Returns { FIRST, SECOND }, or null for a non-calibrated session. Never throws; the snapshot is never
 * blocked. DI store: get, setNx.
 */
export const ASTRO_LOCK_START = "2026-12-02"; // first session a Locked Astro Grid could cover
const isIsoDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
/** Trading sessions strictly between two ISO dates (null when not countable). */
function sessionsStrictlyBetween(fromIso, toIso) {
  if (!isIsoDate(fromIso) || !isIsoDate(toIso) || !(fromIso < toIso)) return null;
  let n = 0;
  for (let d = addDays(fromIso, 1), k = 0; d < toIso && k < 60; d = addDays(d, 1), k++) if (getSessionKindForDate(d) !== "CLOSED") n++;
  return n;
}
export async function recordAstroLocks({ store, session, date, nowMs, late = false }) {
  if (!session || session.format !== "CALIBRATED_V2" || !isIsoDate(date)) return null;
  const unknown = (why) => ({ status: "UNKNOWN", counted: false, reason: why });
  if (!store) return { FIRST: unknown("no store"), SECOND: unknown("no store") };
  const entries = Array.isArray(session.astroGrid?.entries) ? session.astroGrid.entries : [];
  const seenAt = new Date(Number(nowMs) || 0).toISOString();
  // One row's failure never skips the others. A LATE snapshot (first live poll, after the open) never
  // records rows: a sighting after the open is not a pre-open sighting (review 1-Dec-2026).
  const failed = new Set();
  for (const e of late ? [] : entries) {
    if (!isIsoDate(e?.date) || e.date < date || (e.half !== "FIRST" && e.half !== "SECOND")) continue;
    try {
      await store.setNx(planKeys.astroLock(e.date, e.half), { date: e.date, half: e.half, call: e.call, prob: e.prob ?? null, band: e.band ?? null, writtenOn: e.writtenOn ?? null, firstSeenAt: seenAt, firstSeenOn: date }, PLAN_DOC_SNAP_TTL_SEC);
    } catch (err) {
      failed.add(`${e.date}:${e.half}`);
    }
  }
  const out = {};
  for (const half of ["FIRST", "SECOND"]) {
    const cell = (session.halves || []).find((h) => h && h.half === half)?.astro || null;
    const cellOut = { cellCall: cell?.call ?? null, cellProb: cell?.prob ?? null };
    let lock;
    try {
      lock = await store.get(planKeys.astroLock(date, half));
    } catch (err) {
      out[half] = { ...unknown(`store read failed: ${err?.message || err}`), ...cellOut };
      continue;
    }
    const inGrid = entries.some((e) => e && e.date === date && e.half === half);
    if (!lock || typeof lock !== "object") {
      // Before the lock start the nightly era applies whatever the document carries.
      if (date < ASTRO_LOCK_START) out[half] = { status: "NO_GRID", counted: true, ...cellOut };
      else if (late && inGrid) out[half] = { status: "LATE_ROW", counted: false, reason: "the row was never seen at a pre-open snapshot", ...cellOut };
      else if (inGrid || failed.has(`${date}:${half}`)) out[half] = { ...unknown("grid row could not be recorded"), ...cellOut };
      else if (entries.length) out[half] = { status: "NOT_IN_GRID", counted: false, ...cellOut };
      else out[half] = { status: "NO_GRID", counted: date < ASTRO_LOCK_START, ...cellOut };
      continue;
    }
    const lockOut = { lockedCall: lock.call ?? null, lockedProb: lock.prob ?? null, writtenOn: lock.writtenOn ?? null, firstSeenAt: lock.firstSeenAt ?? null, firstSeenOn: lock.firstSeenOn ?? null };
    if (astroLockStatus(cell, lock) !== "LOCKED") {
      out[half] = { status: "CHANGED", counted: false, ...lockOut, ...cellOut };
      continue;
    }
    const seenEarlier = isIsoDate(lock.firstSeenOn) && lock.firstSeenOn < date;
    const firstAfterWriting = sessionsStrictlyBetween(lock.writtenOn, date) === 0;
    out[half] = seenEarlier || firstAfterWriting
      ? { status: "LOCKED", counted: true, verified: seenEarlier, ...lockOut, ...cellOut }
      : { status: "LATE_ROW", counted: false, ...lockOut, ...cellOut };
  }
  return out;
}

/**
 * Pre-open snapshot (MARKET_CLOSED branch of api/poll.js).
 * deps: { store: {get,setNx,del}, fetchLiveSessions(): sessions[]|null, env?, fetchTimeoutMs? }
 * @returns {{ status: "DISABLED"|"NOT_SESSION_DAY"|"OUTSIDE_WINDOW"|"ALREADY_CLAIMED"|"TAKEN"|"RETRY"|"NO_ENTRY", reason? }}
 */
export async function takePreOpenPlanSnapshot({ nowMs, store, fetchLiveSessions, env = process.env, fetchTimeoutMs = PLAN_DOC_FETCH_TIMEOUT_MS }) {
  const cfg = getPlanDocConfig(env);
  if (!cfg.enabled || !store) return { status: "DISABLED" };
  const p = istParts(nowMs);
  if (getSessionKindForDate(p.date) !== "WEEKDAY") return { status: "NOT_SESSION_DAY" };
  if (p.minutes < cfg.snapshotStartMins || p.minutes > PLAN_DOC_LAST_PREOPEN_MINS) return { status: "OUTSIDE_WINDOW" };
  let claimed = false;
  const release = async () => { try { await store.del(planKeys.snapLock(p.date)); } catch (e) { /* lock expires anyway */ } };
  try {
    claimed = Boolean(await store.setNx(planKeys.snapLock(p.date), { at: new Date(nowMs).toISOString() }, PLAN_DOC_LOCK_TTL_SEC));
    if (!claimed) return { status: "ALREADY_CLAIMED" };
    let sessions = null;
    try {
      sessions = await withTimeout(fetchLiveSessions(), fetchTimeoutMs, `plan document fetch exceeded ${fetchTimeoutMs} ms`);
    } catch (e) {
      sessions = null;
    }
    if (!Array.isArray(sessions) || !sessions.length) {
      await release();
      return { status: "RETRY", reason: "plan document fetch failed or returned no sessions" };
    }
    const session = findSessionForDate(sessions, p.date);
    if (!session) {
      await release();
      return { status: "NO_ENTRY", reason: `the document has no entry for ${p.date}` };
    }
    const snap = buildPlanSnapshot({ isoDate: p.date, session, fetchedAtMs: nowMs, source: "google_doc_live", late: false });
    const astroLock = await recordAstroLocks({ store, session, date: p.date, nowMs });
    if (astroLock) snap.astroLock = astroLock;
    const stored = await store.setNx(planKeys.snap(p.date), snap, PLAN_DOC_SNAP_TTL_SEC);
    return { status: "TAKEN", stored: Boolean(stored) };
  } catch (e) {
    if (claimed) await release();
    return { status: "RETRY", reason: e?.message || String(e) };
  }
}

/**
 * First live poll of the day: append one scorecard event per parsed call, exactly once.
 * deps: { store, getCachedSessions(): {sessions, updatedAt}|null, buildEvents(snapshot) → events[],
 *         recordEvent({store,date,event,env}), env? }
 */
export async function recordPlanEventsOnce({ nowMs, store, getCachedSessions, buildEvents, recordEvent, env = process.env }) {
  const cfg = getPlanDocConfig(env);
  if (!cfg.enabled || !store) return { status: "DISABLED" };
  const p = istParts(nowMs);
  if (getSessionKindForDate(p.date) !== "WEEKDAY") return { status: "NOT_SESSION_DAY" };
  let claimed = false;
  try {
    claimed = Boolean(await store.setNx(planKeys.eventsLock(p.date), { at: new Date(nowMs).toISOString() }, PLAN_DOC_LOCK_TTL_SEC));
    if (!claimed) return { status: "ALREADY_DONE" };
    let snap = await store.get(planKeys.snap(p.date));
    if (!snap || typeof snap !== "object" || !snap.parsed) {
      let cached = null;
      try { cached = await getCachedSessions(); } catch (e) { cached = null; }
      const session = findSessionForDate(cached?.sessions, p.date);
      if (!session) return { status: "NO_ENTRY", reason: `no snapshot and no cached entry for ${p.date}` };
      const late = buildPlanSnapshot({ isoDate: p.date, session, fetchedAtMs: nowMs, source: "redis_cache", late: true, cacheUpdatedAt: cached?.updatedAt || null });
      const astroLock = await recordAstroLocks({ store, session, date: p.date, nowMs, late: true });
      if (astroLock) late.astroLock = astroLock;
      await store.setNx(planKeys.snap(p.date), late, PLAN_DOC_SNAP_TTL_SEC);
      const again = await store.get(planKeys.snap(p.date));
      snap = again && typeof again === "object" && again.parsed ? again : late;
    }
    const events = buildEvents(snap) || [];
    for (const event of events) await recordEvent({ store, date: p.date, event, env });
    return { status: "RECORDED", events: events.length, late: Boolean(snap.late) };
  } catch (e) {
    // Let a later poll retry (event ids are deduplicated by the scorecard).
    if (claimed) { try { await store.del(planKeys.eventsLock(p.date)); } catch (e2) { /* ignore */ } }
    return { status: "ERROR", reason: e?.message || String(e) };
  }
}
