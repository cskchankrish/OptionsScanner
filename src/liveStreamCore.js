/**
 * Live stream from the VM relay (phase 2), pure logic. No I/O, so it runs under `node --test`.
 *
 * The relay (nifty-algo live/stream_relay.py) sends Server-Sent Events:
 *   event: full  data: { date, seq, snapshot, ticks: [...] }   the whole day, on connect
 *   event: tick  data: { date, seq, snapshot, ticks: [...] }   changed ticks since the last event
 *   event: ping  data: { date, seq, at }                       every 15 s, keeps the link alive
 * Ticks are keyed by `minutes`; a later tick for the same minute replaces the earlier one.
 * The dashboard is rebuilt as { ...snapshot, intradayTimeline }, the shape GET /api/nifty-oi returns.
 */

export const STREAM_STALE_MS = 45000;          // no message (ping included) for this long → lost
export const STREAM_RETRY_MS = [5000, 10000, 30000, 60000];

/** base URL + read key → full stream URL, or null when the stream is not configured. */
export function streamUrlFrom(base, key) {
  const b = String(base ?? "").trim();
  if (!b || !/^https:\/\//i.test(b)) return null;
  const k = String(key ?? "").trim();
  if (!k) return b;
  return `${b}${b.includes("?") ? "&" : "?"}key=${encodeURIComponent(k)}`;
}

export function createStreamState() {
  return { date: null, seq: null, snapshot: null, ticks: new Map() };
}

function tickMinute(t) {
  const m = Number(t?.minutes);
  return t && typeof t === "object" && Number.isFinite(m) ? m : null;
}

/**
 * Apply one message. Returns { state, changed } with a NEW state object (the old one is untouched).
 * Unknown types, bad data and pings leave the data unchanged (changed: false).
 */
export function applyStreamMessage(state, type, data) {
  const prev = state || createStreamState();
  if (!data || typeof data !== "object" || (type !== "full" && type !== "tick")) {
    return { state: prev, changed: false };
  }
  const newDay = data.date && prev.date && data.date !== prev.date;
  const ticks = type === "full" || newDay ? new Map() : new Map(prev.ticks);
  for (const t of Array.isArray(data.ticks) ? data.ticks : []) {
    const m = tickMinute(t);
    if (m !== null) ticks.set(m, t);
  }
  const snapshot = data.snapshot && typeof data.snapshot === "object" ? data.snapshot : (newDay ? null : prev.snapshot);
  return {
    state: { date: data.date ?? prev.date, seq: data.seq ?? prev.seq, snapshot, ticks },
    changed: true,
  };
}

/** state → payload in the GET /api/nifty-oi shape, or null until a snapshot has arrived. */
export function payloadFromState(state) {
  if (!state?.snapshot) return null;
  const intradayTimeline = [...state.ticks.keys()].sort((a, b) => a - b).map((m) => state.ticks.get(m));
  return { ...state.snapshot, intradayTimeline, streamSeq: state.seq ?? null };
}

/** true when the last message (ping included) is older than staleMs. */
export function isStreamStale(lastMessageAt, nowMs, staleMs = STREAM_STALE_MS) {
  if (!Number.isFinite(lastMessageAt)) return true;
  return nowMs - lastMessageAt > staleMs;
}

/** Wait before reconnect attempt n (0-based) after the stream was lost. */
export function retryDelayMs(attempt) {
  const i = Math.max(0, Math.min(STREAM_RETRY_MS.length - 1, Math.floor(Number(attempt) || 0)));
  return STREAM_RETRY_MS[i];
}
