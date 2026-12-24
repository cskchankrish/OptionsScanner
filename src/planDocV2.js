/**
 * Plan document, calibrated format (first issue 29-Nov-2026; written by Claude Duet since 22-Dec-2026,
 * by Gemini before).
 *
 * The document holds ONE next-session plan, rewritten every evening:
 *   "Next Session Plan — Monday, Nov 30, 2026"
 *   a table   Half Window | Step 1: MARKET_BIAS | Step 2: ASTRO_BIAS | Step 3: FINAL
 *   rows      "1st Half (09:15–12:30 IST)" and "2nd Half (12:30–15:30 IST)"
 *   cells     "BEARISH (65%) — Reasons: …", "NO CALL (55%) — …", "RANGE 25,800–25,950 (60%) — …"
 *   Step 4 levels, Step 5 pre-close action with "Sectors to Lead: … Sectors to Avoid: …".
 *
 * parseCalibratedPlan(text) turns the Google Docs plain-text export into the session shape the
 * dashboard already shows (session/day/date/label/stance/forecast/action/sectors) plus `format` and
 * `halves` (the three calls of each half), which src/planDocShadow.js scores. It never guesses: a
 * cell that does not start with BULLISH, BEARISH, RANGE or NO CALL is UNPARSED, and a half whose row
 * is missing is UNPARSED too, so a format slip shows up in the scorecard instead of vanishing.
 *
 * Pure, no Node or browser APIs: imported by api/argon.js (server) and src/NiftyFlowView.jsx (client).
 */
export const PLAN_FORMAT_V2 = "CALIBRATED_V2";
export const PLAN_V2_TRACKS = Object.freeze(["MARKET", "ASTRO", "FINAL"]);
export const PLAN_V2_CALLS = Object.freeze(["BULLISH", "BEARISH", "RANGE", "NO_CALL"]);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_RE = MONTHS.join("|");
const WEEKDAY_RE = "Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday";
const DASH = "[–—\\-]";
const TEXT_MAX = 600;

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
const squash = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const clip = (s, n = TEXT_MAX) => { const t = squash(s); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
/** Undo markdown escapes some exports carry ("MARKET\_BIAS", "\~0.55%", "\&apos;"). */
const unescape = (s) => String(s ?? "").replace(/\\+([_~*&<>#|\\.\-!()[\]])/g, "$1").replace(/&apos;/g, "'");
const num = (s) => Number(String(s).replace(/,/g, ""));

const HEADING_RE = new RegExp(`Next\\s+Session\\s+Plan\\s*${DASH}\\s*(${WEEKDAY_RE}),?\\s+(?:(${MONTH_RE})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_RE})[a-z]*\\.?)(?:,?\\s+(\\d{4}))?`, "i");
const STEPS_HEADING_RE = new RegExp(`Steps?\\s*1\\s*${DASH}\\s*3[^\\n]*?${DASH}\\s*(${WEEKDAY_RE}),?\\s+(?:(${MONTH_RE})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_RE})[a-z]*\\.?)(?:,?\\s+(\\d{4}))?`, "i");
/**
 * End of the live plan: everything after belongs to the weekly appendix, Tab 2 or the archive.
 * Headings only (start of a line), so a sentence that mentions "Tab 2:" never cuts the plan short.
 */
const ACTIVE_END_RES = [/^[ \t]*Weekly\s+Overview\s+Appendix/im, /^[ \t]*Tab\s*2\s*:/im, /^[ \t]*Completed\s+Week\s+\d+\s+Archive/im, /^[ \t]*Archive[ \t]*$/im];
const HALF_ROW_RE = new RegExp(`^(1st|first|2nd|second)[\\s-]*half\\s*\\(\\s*(\\d{1,2}):(\\d{2})\\s*${DASH}\\s*(\\d{1,2}):(\\d{2})`, "i");
const CALL_RE = /^\s*(BULLISH|BEARISH|RANGE|NO[\s_-]*CALL)\b/i;
/**
 * The probability straight after the call word (and band): "(65%)", "65%", "~65%", or "— (55%)".
 * A span such as "(60–65%)" is not one number and gives none.
 */
const PROB_AFTER_CALL_RE = /^\s*(?:\(\s*~?\s*(\d{1,3}(?:\.\d+)?)\s*%\s*\)|~?\s*(\d{1,3}(?:\.\d+)?)\s*%|[—–-]\s*\(\s*~?\s*(\d{1,3}(?:\.\d+)?)\s*%\s*\))/;
/** Leading / trailing markdown emphasis around a cell or label ("**BEARISH (65%)**"). */
const stripEmphasis = (s) => String(s ?? "").replace(/\*\*|__/g, "").replace(/^[\s*_`]+/, "").replace(/[\s*_`]+$/, "");
/** Header cells of the forecast table: "Step 1: MARKET_BIAS (…)", "ASTRO_BIAS", "Step 3: FINAL CALL …". */
const HEADER_RE = /^(?:(?:Step\s*)?\d\s*[:.)\-–—]?\s*)?(MARKET[\s_]*BIAS|ASTRO[\s_]*BIAS|FINAL)\b/i;
const BAND_RE = new RegExp(`^\\s*RANGE\\b[^0-9(]{0,12}\\(?\\s*(\\d{1,2},?\\d{3}(?:\\.\\d+)?)\\s*(?:${DASH}|to)\\s*(\\d{1,2},?\\d{3}(?:\\.\\d+)?)`, "i");

/** True when the text carries the calibrated next-session heading. */
export function isCalibratedPlanText(text) {
  return HEADING_RE.test(unescape(text || ""));
}

/** The heading's weekday and date: { day: "Monday", date: "30 Nov", year: 2026|null, title }. */
export function parsePlanHeading(text) {
  const t = unescape(text || "");
  const m = HEADING_RE.exec(t) || STEPS_HEADING_RE.exec(t);
  if (!m) return null;
  const mon = m[2] || m[5];
  const dd = Number(m[3] || m[4]);
  if (!mon || !(dd >= 1 && dd <= 31)) return null;
  const year = m[6] ? Number(m[6]) : null;
  const day = cap(m[1]);
  const date = `${dd} ${cap(mon.slice(0, 3))}`;
  return { day, date, year, title: `${day}, ${cap(mon.slice(0, 3))} ${dd}${year ? `, ${year}` : ""}` };
}

/**
 * One table cell → { call, prob, band, text, reason }.
 * call ∈ BULLISH | BEARISH | RANGE | NO_CALL | UNPARSED. prob is the stated % (50–80 asked) or null.
 */
export function parseCallCell(cell) {
  const text = stripEmphasis(squash(unescape(cell)));
  if (!text) return { call: "UNPARSED", prob: null, band: null, text: "", reason: "empty cell" };
  const m = CALL_RE.exec(text);
  if (!m) return { call: "UNPARSED", prob: null, band: null, text: clip(text), reason: "cell does not start with BULLISH, BEARISH, RANGE or NO CALL" };
  const call = /^NO/i.test(m[1]) ? "NO_CALL" : m[1].toUpperCase();
  // The probability (and a RANGE band) must sit right after the call word — "BEARISH (65%)",
  // "BEARISH 65%", "NO CALL — (55%)", "RANGE 25,800–25,950 (60%)" — never inside the explanation,
  // so "BEARISH — 70% of FIIs short" states no probability.
  let rest = text.slice(m[0].length);
  let band = null;
  if (call === "RANGE") {
    const b = BAND_RE.exec(text);
    if (b) {
      const lo = num(b[1]);
      const hi = num(b[2]);
      if (Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) band = { low: lo, high: hi };
      rest = text.slice(b[0].length).replace(/^\s*\)/, "");
    }
  }
  const pm = PROB_AFTER_CALL_RE.exec(rest);
  const p = pm ? Number(pm[1] ?? pm[2] ?? pm[3]) : null;
  const prob = p !== null && p > 0 && p <= 100 ? p : null;
  const noProb = prob === null && call !== "NO_CALL" ? " — no probability stated" : "";
  return { call, prob, band, text: clip(text), reason: `stated ${call.replace("_", " ")}${prob !== null ? ` (${prob}%)` : ""}${noProb}` };
}

const HALF_WITHIN = (names) => new RegExp(`\\b(?:${names})[\\s-]*half\\s+likely\\s+within\\s*(?:±|\\+\\s*/?\\s*-)\\s*(\\d{1,2}(?:\\.\\d+)?)\\s*%`, "i");
const STATED_RANGE_RE = { FIRST: HALF_WITHIN("1st|first"), SECOND: HALF_WITHIN("2nd|second") };
/** The claim must follow its range in the same sentence: "… of the open (held 70% out of sample)". */
const RANGE_CLAIM_RE = /^[^.;(]{0,60}\((?:[^()]*?\b)?held\s+(\d{1,3}(?:\.\d+)?)\s*%/i;

/**
 * The move a half is expected to stay inside, as the plan states it since 22-Dec-2026:
 * "Band: 1st half likely within ±0.49% of the open (held 70% out of sample)" → { pct: 0.49, claimedPct: 70 }.
 * `texts` are that half's own cells, FINAL first; the claim usually stands in the ASTRO cell only, and
 * counts only next to the same ± figure. A sentence about the other half is ignored. Null without a range.
 */
export function statedRangeOf(half, texts) {
  const re = STATED_RANGE_RE[half];
  if (!re) return null;
  let pct = null;
  let claimedPct = null;
  for (const raw of Array.isArray(texts) ? texts : []) {
    const text = squash(unescape(raw));
    const m = re.exec(text);
    const p = m ? Number(m[1]) : NaN;
    if (!(p > 0) || (pct !== null && p !== pct)) continue;
    pct = p;
    const c = RANGE_CLAIM_RE.exec(text.slice(m.index + m[0].length));
    if (claimedPct === null && c && Number(c[1]) > 0 && Number(c[1]) <= 100) claimedPct = Number(c[1]);
  }
  return pct === null ? null : { pct, claimedPct };
}

/**
 * Column order of the forecast table, read ONCE from the header cells just before the first half row
 * (never from result cells, which may mention "MARKET_BIAS" in their text); default MARKET, ASTRO, FINAL.
 */
function columnOrder(rawPieces, firstRowIdx) {
  const order = [];
  for (let j = Math.max(0, firstRowIdx - 8); j < firstRowIdx; j++) {
    // A header cell's label may wrap over lines ("Step 1:\n\nMARKET_BIAS"): read the whole piece.
    const m = HEADER_RE.exec(stripEmphasis(squash(rawPieces[j] || "").slice(0, 160)));
    if (!m) continue;
    const c = m[1].toUpperCase();
    order.push(c.startsWith("MARKET") ? "MARKET" : c.startsWith("ASTRO") ? "ASTRO" : "FINAL");
  }
  const last3 = order.slice(-3);
  return last3.length === 3 && new Set(last3).size === 3
    ? { order: last3, recognised: true }
    : { order: ["MARKET", "ASTRO", "FINAL"], recognised: false };
}

/** A table cell's own text: up to the first blank line (what follows a blank line is document text). */
const cellText = (piece) => String(piece ?? "").split(/\r?\n[ \t]*\r?\n/)[0].trim();

const UNPARSED_TRACK = (reason) => ({ call: "UNPARSED", prob: null, band: null, text: "", reason });

/** Lines of the section that starts at a heading matching `startRe`, up to one matching `endRe`. */
function sectionLines(lines, startRe, endRe) {
  const i = lines.findIndex((l) => startRe.test(l));
  if (i === -1) return [];
  const out = [];
  for (let j = i + 1; j < lines.length; j++) {
    if (endRe.test(lines[j])) break;
    out.push(lines[j]);
  }
  return out;
}

const hhmm = (mins) => `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
const fmtTrack = (t) => (t.call === "UNPARSED" ? "UNPARSED" : `${t.call.replace("_", " ")}${t.band ? ` ${t.band.low}–${t.band.high}` : ""}${t.prob !== null ? ` ${t.prob}%` : ""}`);

/**
 * Sessions from a calibrated plan document: [] when the text is not in that format, else exactly one
 * session (the next session the document plans).
 */
export function parseCalibratedPlan(text) {
  if (!text || typeof text !== "string") return [];
  const clean = unescape(text.replace(/^﻿/, "")).replace(/\*\*/g, "");
  const heading = parsePlanHeading(clean);
  if (!heading || !HEADING_RE.test(clean)) return [];

  let active = clean;
  for (const re of ACTIVE_END_RES) {
    const k = active.search(re);
    if (k > 0) active = active.slice(0, k);
  }

  // Google Docs' text export puts every table cell on its own tab-led line. Empty cells are kept as
  // positional placeholders so a blank cell never shifts the next cell into its column.
  const rawPieces = active.split("\t");
  const cells = rawPieces.map(cellText);
  const labelOf = (c) => stripEmphasis(squash(String(c || "").split(/\r?\n/)[0]));
  const rowIdx = [];
  for (let i = 0; i < cells.length; i++) if (HALF_ROW_RE.test(labelOf(cells[i]))) rowIdx.push(i);
  const cols = rowIdx.length ? columnOrder(rawPieces, rowIdx[0]) : { order: ["MARKET", "ASTRO", "FINAL"], recognised: false };
  const order = cols.order;
  const headerNote = cols.recognised ? null : "column headers not recognised: MARKET, ASTRO, FINAL order assumed";
  const found = {};
  for (const i of rowIdx) {
    const first = labelOf(cells[i]);
    const m = HALF_ROW_RE.exec(first);
    const half = /^(1st|first)/i.test(m[1]) ? "FIRST" : "SECOND";
    if (found[half]) { found[half].duplicate = true; continue; }
    const a = Number(m[2]) * 60 + Number(m[3]);
    const b = Number(m[4]) * 60 + Number(m[5]);
    const okWindow = Number(m[3]) < 60 && Number(m[5]) < 60 && b > a;
    const tracks = {};
    const cellOf = {};
    let rowEnded = false;
    order.forEach((track, k) => {
      const idx = i + 1 + k;
      // The next row label (or the end of the text) ends a short row: never read across rows.
      if (idx >= cells.length || HALF_ROW_RE.test(labelOf(cells[idx]))) rowEnded = true;
      tracks[track] = rowEnded ? UNPARSED_TRACK("cell missing") : parseCallCell(cells[idx]);
      if (!rowEnded) cellOf[track] = cells[idx];
    });
    const statedRange = statedRangeOf(half, [cellOf.FINAL, cellOf.MARKET, cellOf.ASTRO]);
    found[half] = { half, window: okWindow ? { startMins: a, endMins: b } : null, label: first, tracks, statedRange };
  }

  const halves = ["FIRST", "SECOND"].map((half) => {
    const f = found[half];
    if (!f) return { half, window: null, label: null, market: UNPARSED_TRACK("half row not found"), astro: UNPARSED_TRACK("half row not found"), final: UNPARSED_TRACK("half row not found"), note: "half row not found in the document" };
    const notes = [
      f.duplicate ? "two rows for this half: the first one is used" : null,
      f.window ? null : "window unreadable: the default window is used",
      headerNote,
    ].filter(Boolean);
    const note = notes.length ? notes.join("; ") : null;
    return { half, window: f.window, label: f.label, market: f.tracks.MARKET, astro: f.tracks.ASTRO, final: f.tracks.FINAL, note, ...(f.statedRange ? { statedRange: f.statedRange } : {}) };
  });
  // A heading with no readable FINAL call (table not pasted yet, mid-edit, export changed) is not a
  // plan: return nothing, so the endpoint keeps its last good cache and the pre-open snapshot retries
  // instead of freezing an all-UNPARSED day.
  if (!halves.some(hasFinalCall)) return [];

  const lines = active.split(/\r?\n/).map((l) => squash(l.replace(/^[*•\-\s]+/, ""))).filter(Boolean);
  const step4 = sectionLines(lines, /^Step\s*4\b/i, /^(Step\s*[5-9]\b|_{4,})/i);
  const levels = parseLevels(step4);
  const step5 = sectionLines(lines, /^Step\s*5\b/i, /^(Step\s*[6-9]\b|_{4,})/i);
  const actionText = squash(step5.join(" "));
  const sec = /Sectors?\s+to\s+Lead\s*:\s*(.*?)\s*(?:\.\s*)?Sectors?\s+to\s+Avoid\s*:\s*(.*?)\s*\.?\s*$/i.exec(actionText);
  const sectors = sec ? `LEAD: ${sec[1].replace(/\.$/, "")} · AVOID: ${sec[2].replace(/\.$/, "")}` : "";
  const action = sec ? squash(actionText.slice(0, sec.index)) : actionText;

  const halfName = (h) => (h.half === "FIRST" ? "1st Half" : "2nd Half");
  const windowText = (h) => (h.window ? `${hhmm(h.window.startMins)}–${hhmm(h.window.endMins)} IST` : "window ?");
  const stance = halves.map((h) => `${h.half === "FIRST" ? "1ST-HALF" : "2ND-HALF"} ${fmtTrack(h.final)}`).join(" · ");
  const forecast = [
    ...halves.map((h) => `${halfName(h)} (${windowText(h)}): FINAL ${fmtTrack(h.final)} | MARKET ${fmtTrack(h.market)} | ASTRO ${fmtTrack(h.astro)}${h.final.text ? ` — ${clip(h.final.text, 240)}` : ""}`),
    ...(step4.length ? [`Key levels: ${clip(step4.join(" "), 500)}`] : []),
  ].join("\n");

  // Weekly Astro Lock: the grid as written in the document, and whether each half's ASTRO cell repeats
  // its row (display only; the scanner's binding check compares with the FIRST-SEEN grid, see
  // recordAstroLocks in src/planDocShadow.js).
  const mi = MONTHS.findIndex((x) => x.toLowerCase() === heading.date.slice(-3).toLowerCase());
  const isoDate = heading.year && mi >= 0 ? `${heading.year}-${String(mi + 1).padStart(2, "0")}-${String(Number(heading.date.split(" ")[0])).padStart(2, "0")}` : null;
  const grid = parseAstroGrid(clean, heading.year, isoDate);
  for (const h of halves) {
    const e = isoDate ? grid.entries.find((x) => x.date === isoDate && x.half === h.half) : null;
    h.astroLock = e ? { status: astroLockStatus(h.astro, e), call: e.call, prob: e.prob, writtenOn: e.writtenOn } : null;
  }

  return [{
    format: PLAN_FORMAT_V2,
    isoDate,
    astroGrid: grid.entries.length || grid.conflicts.length ? { entries: grid.entries.map(({ text, ...rest }) => ({ ...rest, reason: clip(explanationOf(text), 260) || null })), conflicts: grid.conflicts, writtenOn: grid.grids.map((g) => g.writtenOn).filter(Boolean) } : null,
    session: heading.title,
    day: heading.day,
    date: heading.date,
    year: heading.year,
    label: `${heading.day} · ${heading.date}`,
    stance,
    forecast,
    action: clip(action, 800),
    sectors,
    halves,
    levels,
  }];
}

/** "BULLISH (60%) — Reasons: (1) …" → "Reasons: (1) …" (the call is shown separately). */
export function explanationOf(text) {
  const t = String(text || "").trim();
  // call word, optional band (any dash, "to"), optional probability, then the separating dash.
  const m = /^(BULLISH|BEARISH|RANGE|NO[\s_-]*CALL)\b\s*(?:\(?\s*\d{1,2},?\d{3}(?:\.\d+)?\s*(?:[–—-]|to)\s*\d{1,2},?\d{3}(?:\.\d+)?\s*\)?)?\s*(?:\(?\s*~?\s*\d{1,3}(?:\.\d+)?\s*%\s*\)?)?\s*[—–-]\s*/i.exec(t);
  return m ? t.slice(m[0].length).trim() : t;
}

const LEVEL_ITEM_RE = /^(?:\d+\s*[.)]\s*)?(\d{1,2},?\d{3}(?:\.\d+)?(?:\s*[–—-]\s*\d{1,2},?\d{3}(?:\.\d+)?)?)\s*[—–:-]\s*(.+)$/;

/**
 * Step 4's level lists → { supports: [{ value, label }], resistances: [...] } in document order.
 * A line mentioning "Support" or "Resistance" (and ending with ":") opens a list; numbered lines
 * "1. 26,048.81 — Week 49 Fibonacci R2 (…)" are its items. Empty lists when the section is absent.
 */
export function parseLevels(step4Lines) {
  const out = { supports: [], resistances: [] };
  let current = null;
  for (const raw of Array.isArray(step4Lines) ? step4Lines : []) {
    const line = squash(stripEmphasis(raw));
    if (/support/i.test(line) && /:\s*$/.test(line)) { current = out.supports; continue; }
    if (/resistance/i.test(line) && /:\s*$/.test(line)) { current = out.resistances; continue; }
    const m = LEVEL_ITEM_RE.exec(line);
    if (current && m) current.push({ value: m[1].replace(/\s+/g, " "), label: clip(m[2], 220) });
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Locked astro grid (Weekly Astro Lock, since 1-Dec-2026)
// ─────────────────────────────────────────────────────────────────────────────
// A heading only at the start of a line (review 1-Dec-2026: a prose mention such as "copy from the
// Locked Astro Grid" turned the mechanical log's dated rows into grid rows).
const GRID_HEADING_RE = /^[ \t]*Locked\s+Astro\s+Grid[^\n]*/gim;
// The grid ends at the next section that cannot be inside it; tables that may follow it (mechanical log,
// model tally, a Step heading) end it only AFTER its first row, so a note such as "Step 2 cells are
// copied verbatim" above the rows never cuts the grid short (review 1-Dec-2026).
const GRID_END_RE = /^[ \t]*(?:Completed\s+Week|Tab\s*2\s*:|Archive[ \t]*$|Locked\s+Astro\s+Grid)/im;
const GRID_AFTER_ROWS_END_RE = /^[ \t]*(?:Session[\s-]+(?:and|by)[\s-]+(?:Half|Session)|Model\s+Track|Astro\s+Factor|Step\s*\d)/im;
const GRID_ROW_RE = new RegExp(`^(?:${WEEKDAY_RE}|Mon|Tue|Wed|Thu|Fri)[a-z]*\\.?,?\\s+(?:(${MONTH_RE})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_RE})[a-z]*\\.?)(?:,?\\s+(\\d{4}))?\\s*${DASH}\\s*(1st|first|2nd|second)[\\s-]*half`, "i");
const WRITTEN_RE = new RegExp(`written\\s+(?:on\\s+)?(?:(?:${WEEKDAY_RE}),?\\s+)?(?:(${MONTH_RE})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_RE})[a-z]*\\.?),?\\s+(\\d{4})`, "i");
/** A grid row label at the start of a line (tab-led in the export). */
const GRID_ROW_LINE_RE = new RegExp(`^[ \\t]*${GRID_ROW_RE.source.slice(1)}`, "im");
/** A mechanical-log cell ("BULLISH (60%) / BEARISH (55%) / BULLISH (60%)") is never a grid call. */
const LOG_CELL_RE = /\s\/\s*(?:BULLISH|BEARISH|RANGE|NO[\s_-]*CALL)\b/i;
/** Year for a year-less row: the reference year, moved across the Dec/Jan boundary when needed. */
function rowYear(monthIdx, ref) {
  if (!ref) return null;
  const ry = Number(ref.slice(0, 4));
  const rm = Number(ref.slice(5, 7)) - 1;
  if (monthIdx - rm > 6) return ry - 1;
  if (rm - monthIdx > 6) return ry + 1;
  return ry;
}
const firstLine = (c) => stripEmphasis(squash(String(c ?? "").split(/\r?\n/)[0]));

/**
 * The "Locked Astro Grid" tables of the Weekly Overview Appendix (Sunday run: one row per trading day
 * and half, copied verbatim into the nightly Step 2). Returns { grids: [{ heading, writtenOn }],
 * entries: [{ date (ISO), half, call, prob, band, text, writtenOn }], conflicts: [...] }. A date+half
 * written twice with different calls is a conflict; the first one (document order) is kept. Pure.
 */
export function parseAstroGrid(text, fallbackYear = null, refIso = null) {
  const out = { grids: [], entries: [], conflicts: [] };
  try {
    const clean = unescape(String(text || "").replace(/^﻿/, "")).replace(/\*\*/g, "");
    const starts = [];
    let m;
    GRID_HEADING_RE.lastIndex = 0;
    while ((m = GRID_HEADING_RE.exec(clean))) starts.push({ index: m.index, heading: m[0] });
    const seen = new Map();
    for (const s of starts) {
      const after = clean.slice(s.index + s.heading.length);
      const endAt = after.search(GRID_END_RE);
      let body = endAt >= 0 ? after.slice(0, endAt) : after;
      const firstRowAt = body.search(GRID_ROW_LINE_RE);
      if (firstRowAt >= 0) {
        const tail = body.slice(firstRowAt);
        const secondEnd = tail.search(GRID_AFTER_ROWS_END_RE);
        if (secondEnd > 0) body = body.slice(0, firstRowAt + secondEnd);
      }
      const w = WRITTEN_RE.exec(s.heading);
      const wMon = w ? MONTHS.findIndex((x) => x.toLowerCase() === (w[1] || w[4]).slice(0, 3).toLowerCase()) : -1;
      const writtenOn = w && wMon >= 0 ? `${w[5]}-${String(wMon + 1).padStart(2, "0")}-${String(Number(w[2] || w[3])).padStart(2, "0")}` : null;
      out.grids.push({ heading: clip(s.heading, 160), writtenOn });
      const cells = body.split("\t").map(cellText);
      for (let i = 0; i < cells.length; i++) {
        const r = GRID_ROW_RE.exec(firstLine(cells[i]));
        if (!r) continue;
        const mon = MONTHS.findIndex((x) => x.toLowerCase() === (r[1] || r[4]).slice(0, 3).toLowerCase());
        const dd = Number(r[2] || r[3]);
        if (mon < 0 || !(dd >= 1 && dd <= 31)) continue;
        // Year: stated, else from the written date, else from the plan's own date (refIso), else the
        // fallback year — always moved across the Dec/Jan boundary relative to its reference.
        const ref = writtenOn || refIso || (Number(fallbackYear) ? `${Number(fallbackYear)}-${String(mon + 1).padStart(2, "0")}-01` : null);
        const year = r[5] ? Number(r[5]) : rowYear(mon, ref);
        if (!year) continue;
        const date = `${year}-${String(mon + 1).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
        const half = /^(1st|first)/i.test(r[6]) ? "FIRST" : "SECOND";
        const next = cells[i + 1];
        if (next !== undefined && LOG_CELL_RE.test(String(next))) continue; // a mechanical-log row
        const c = next !== undefined && !GRID_ROW_RE.test(firstLine(next)) ? parseCallCell(next) : UNPARSED_TRACK("cell missing");
        const entry = { date, half, call: c.call, prob: c.prob, band: c.band, text: clip(c.text, 300), writtenOn };
        const key = `${date}:${half}`;
        if (seen.has(key)) {
          const prev = seen.get(key);
          if (prev.call !== entry.call || prev.prob !== entry.prob) out.conflicts.push({ date, half, kept: { call: prev.call, prob: prev.prob }, ignored: { call: entry.call, prob: entry.prob } });
          continue;
        }
        seen.set(key, entry);
        out.entries.push(entry);
      }
    }
  } catch (e) {
    /* a malformed grid never breaks the plan */
  }
  return out;
}

/** "LOCKED" when an astro cell repeats a lock entry's call and probability, "CHANGED" when not, null without an entry. */
export function astroLockStatus(cell, entry) {
  if (!entry) return null;
  const same = Boolean(cell) && cell.call === entry.call && (cell.prob ?? null) === (entry.prob ?? null);
  return same ? "LOCKED" : "CHANGED";
}

/**
 * Where a calibrated plan sits relative to the IST date of `nowMs`: "TODAY", "NEXT" (a later date,
 * e.g. Monday's plan read on Friday evening), "STALE" (an earlier date: not rewritten yet) or null.
 */
export function calibratedPlanTiming(session, nowMs = Date.now()) {
  if (!session || session.format !== PLAN_FORMAT_V2) return null;
  const m = /^\s*(\d{1,2})\s+([A-Za-z]{3})/.exec(String(session.date || ""));
  if (!m) return null;
  const mon = MONTHS.findIndex((x) => x.toLowerCase() === m[2].toLowerCase());
  if (mon === -1) return null;
  const today = new Date(Number(nowMs) + 330 * 60000).toISOString().slice(0, 10);
  let year = Number(session.year) || Number(today.slice(0, 4));
  // No year in the heading: a December plan read in January belongs to the year before, and a
  // January plan read in December (written for the first session of the new year) to the year after.
  if (!session.year && mon === 11 && today.slice(5, 7) === "01") year -= 1;
  if (!session.year && mon === 0 && today.slice(5, 7) === "12") year += 1;
  const iso = `${year}-${String(mon + 1).padStart(2, "0")}-${String(Number(m[1])).padStart(2, "0")}`;
  return iso === today ? "TODAY" : iso > today ? "NEXT" : "STALE";
}

function hasFinalCall(h) {
  return Boolean(h && h.final && PLAN_V2_CALLS.includes(h.final.call));
}

/**
 * True for a parsed session list in the calibrated format (one session is a complete document) with at
 * least one readable FINAL call — also guards plans posted back by a client.
 */
export function isCalibratedSessions(sessions) {
  return Array.isArray(sessions) && sessions.length > 0 && sessions.every((s) => s && s.format === PLAN_FORMAT_V2 && Array.isArray(s.halves) && s.halves.some(hasFinalCall));
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * The Locked Astro Grid as one row per trading day for the dashboard's weekly view:
 * [{ date, label: "Wed 2-Dec", status: "PAST" | "TODAY" | "UPCOMING", FIRST, SECOND }] in date order,
 * where FIRST / SECOND are the grid entries (or null when the grid has no row for that half).
 * `todayIso` is the IST date. Empty for a missing or malformed grid. Pure.
 */
export function weeklyAstroDays(astroGrid, todayIso) {
  const entries = Array.isArray(astroGrid?.entries) ? astroGrid.entries : [];
  const byDate = new Map();
  for (const e of entries) {
    if (!e || !/^\d{4}-\d{2}-\d{2}$/.test(String(e.date)) || (e.half !== "FIRST" && e.half !== "SECOND")) continue;
    if (!byDate.has(e.date)) byDate.set(e.date, { FIRST: null, SECOND: null });
    const row = byDate.get(e.date);
    if (!row[e.half]) row[e.half] = e;
  }
  return [...byDate.keys()].sort().map((date) => {
    const d = new Date(`${date}T00:00:00Z`);
    const label = `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}`;
    const status = !todayIso ? "UPCOMING" : date < todayIso ? "PAST" : date === todayIso ? "TODAY" : "UPCOMING";
    return { date, label, status, ...byDate.get(date) };
  });
}
