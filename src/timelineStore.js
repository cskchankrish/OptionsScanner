/**
 * Per-minute timeline storage in Upstash (Upstash plan, Saturday 19-Dec-2026).
 *
 * Before: each refresh read the whole day's timeline (`nifty_timeline_v2_<d-m-yyyy>`, ~146 KB at the
 * close on 18-Dec) and wrote the whole array back, and both snapshot keys carried it again.
 * Now: one hash per trading day, field = IST minute, value = that minute's tick as JSON.
 *   nifty:tl:<yyyy-mm-dd>      live ticks          (14-day expiry)
 *   nifty:tl:bf:<yyyy-mm-dd>   backfilled ticks    (14-day expiry)
 * A write sends only the ticks that changed; a warm reader asks for the field names (HKEYS) and
 * fetches only the minutes it does not hold.
 *
 * TIMELINE_STORE (Vercel env) picks the mode:
 *   blob  the old whole-array keys only (rollback)
 *   both  write the hash AND the old key, read the hash first (old key as fallback); 19-22 Dec 2026
 *   hash  default since 22-Dec-2026 (after two clean sessions in both): write the hash only; the old
 *         key is read only for days stored before the switch
 * Pure apart from the injected `command(args)` (Upstash REST command → result).
 */

export const TL_PREFIX = "nifty:tl:";
export const TL_BF_PREFIX = "nifty:tl:bf:";
export const TL_TTL_SEC = 14 * 86400;
export const TIMELINE_STORE_MODES = ["blob", "both", "hash"];

/** The configured mode; anything unknown or unset is "hash". Rollback: TIMELINE_STORE=both or blob. */
export function timelineStoreMode(env = process.env) {
  const v = String(env?.TIMELINE_STORE || "").trim().toLowerCase();
  return TIMELINE_STORE_MODES.includes(v) ? v : "hash";
}

/** "19-12-2026", "5-12-2026", "19/12/2026" or "2026-12-19" → "2026-12-19"; null when unreadable. */
export function isoOfDateKey(dateKey) {
  const s = String(dateKey || "").trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return null;
}

export const tlHashKey = (iso) => `${TL_PREFIX}${iso}`;
export const tlBackfillHashKey = (iso) => `${TL_BF_PREFIX}${iso}`;

const parseTick = (v) => {
  if (v === null || v === undefined) return null;
  if (typeof v === "object") return v;
  try { return JSON.parse(v); } catch (e) { return null; }
};
const validTick = (t) => t && typeof t === "object" && Number.isFinite(Number(t.minutes));
const byMinute = (a, b) => Number(a.minutes) - Number(b.minutes);

/** Upstash returns HGETALL as a flat [field, value, …] list (an object from some clients). */
export function ticksFromHgetall(result) {
  const out = [];
  if (Array.isArray(result)) {
    for (let i = 1; i < result.length; i += 2) {
      const t = parseTick(result[i]);
      if (validTick(t)) out.push(t);
    }
  } else if (result && typeof result === "object") {
    for (const v of Object.values(result)) {
      const t = parseTick(v);
      if (validTick(t)) out.push(t);
    }
  }
  return out.sort(byMinute);
}

/** The whole day from a hash, sorted by minute ([] when empty or missing). Throws on store errors. */
export async function readHashTicks(command, key) {
  return ticksFromHgetall(await command(["HGETALL", key]));
}

/**
 * Only the minutes this reader does not hold. `have` = minutes already held (Set of numbers).
 * @returns {{ ticks: object[], minutes: Set<number> }} minutes = every field in the hash.
 * Throws on store errors.
 */
export async function readHashMissing(command, key, have = new Set()) {
  const fields = (await command(["HKEYS", key])) || [];
  const minutes = new Set();
  for (const f of Array.isArray(fields) ? fields : []) {
    const n = Number(f);
    if (Number.isFinite(n)) minutes.add(n);
  }
  const missing = [...minutes].filter((m) => !have.has(m)).sort((a, b) => a - b);
  if (missing.length === 0) return { ticks: [], minutes };
  const values = (await command(["HMGET", key, ...missing.map(String)])) || [];
  const ticks = [];
  for (const v of Array.isArray(values) ? values : []) {
    const t = parseTick(v);
    if (validTick(t)) ticks.push(t);
  }
  return { ticks: ticks.sort(byMinute), minutes };
}

/**
 * Writes the given ticks (field = minute). Sets the expiry when the write created a field, so a
 * day's hash always expires 14 days after its last new minute. Returns the minutes written.
 * Throws on store errors.
 */
export async function writeHashTicks(command, key, ticks, ttlSec = TL_TTL_SEC) {
  const args = ["HSET", key];
  const written = [];
  const seen = new Set();
  for (const t of Array.isArray(ticks) ? ticks : []) {
    if (!validTick(t)) continue;
    const m = Number(t.minutes);
    if (seen.has(m)) continue; // the later copy of a minute is dropped; callers pass one per minute
    seen.add(m);
    args.push(String(m), JSON.stringify(t));
    written.push(m);
  }
  if (written.length === 0) return [];
  const created = Number(await command(args)) || 0;
  if (created > 0) await command(["EXPIRE", key, String(ttlSec)]);
  return written;
}

/** GET of the first old whole-array key that holds ticks ([] when none). Throws on store errors. */
export async function readLegacyTicks(command, keys) {
  for (const k of Array.isArray(keys) ? keys : []) {
    const r = await command(["GET", k]);
    const v = parseTick(r);
    if (Array.isArray(v) && v.length) return v;
  }
  return [];
}

/**
 * A day's timeline for readers outside the refresh (history view, scorecard, carry check): in
 * blob mode the old key first, otherwise the hash first; the other one is the fallback.
 * Never throws: [] when nothing is stored or the store fails.
 */
export async function readDayTimeline(command, iso, { legacyKeys = [], mode = "both" } = {}) {
  const fromHash = async () => {
    try { return await readHashTicks(command, tlHashKey(iso)); } catch (e) { return []; }
  };
  const fromLegacy = async () => {
    try { return await readLegacyTicks(command, legacyKeys); } catch (e) { return []; }
  };
  const [first, second] = mode === "blob" ? [fromLegacy, fromHash] : [fromHash, fromLegacy];
  const a = await first();
  if (a.length) return a;
  return second();
}

/**
 * The ticks to write after a refresh: the ones this refresh changed, plus any tick held in
 * memory whose minute the hash does not have yet (seeds the hash from the old key the first time,
 * and repairs a write that failed earlier). `known` = minutes the hash is known to hold.
 */
export function ticksToWrite(timeline, changed = [], known = new Set()) {
  const out = new Map();
  for (const t of Array.isArray(timeline) ? timeline : []) {
    if (validTick(t) && !known.has(Number(t.minutes))) out.set(Number(t.minutes), t);
  }
  for (const t of Array.isArray(changed) ? changed : []) {
    if (validTick(t)) out.set(Number(t.minutes), t);
  }
  return [...out.values()].sort(byMinute);
}

/** What a snapshot keeps instead of its timeline, so readers can fetch it and poll can check it. */
export function timelineRefOf(timeline, dateKey) {
  const iso = isoOfDateKey(dateKey);
  if (!iso || !Array.isArray(timeline) || timeline.length === 0) return null;
  if (timeline.some((t) => !validTick(t) || t.synthetic === true)) return null; // placeholder: keep it inline
  let last = -Infinity;
  for (const t of timeline) last = Math.max(last, Number(t.minutes));
  return { date: String(dateKey), iso, ticks: timeline.length, lastMinute: last };
}

/** The snapshot as stored: without the timeline when a ref can be made (never in blob mode). */
export function stripTimelineForStore(payload, dateKey, mode = "both") {
  if (!payload || mode === "blob" || !Array.isArray(payload.intradayTimeline)) return payload;
  const ref = timelineRefOf(payload.intradayTimeline, dateKey);
  if (!ref) return payload;
  const { intradayTimeline: _omit, ...rest } = payload;
  return { ...rest, timelineRef: ref };
}
