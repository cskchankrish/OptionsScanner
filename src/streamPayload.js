/**
 * The slim payload /api/poll hands back to the VM collector for the live stream (phase 2).
 *
 * The VM relay (nifty-algo live/stream_relay.py) keeps the day's ticks itself, so each minute it
 * only needs the snapshot WITHOUT the timeline plus the last few ticks (the newest one, and the one
 * before it in case the refresh corrected it). The collector asks for this with the request header
 * `x-stream-payload: 1`; without the header /api/poll answers exactly as before, so this file does
 * nothing until the VM side is deployed.
 */
export const STREAM_HEADER = "x-stream-payload";
export const STREAM_PAYLOAD_VERSION = 1;
export const STREAM_TICKS = 3;

export function wantsStreamPayload(headerValue) {
  const v = String(headerValue ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/** payload (the refresh result, same shape as GET /api/nifty-oi) → { v, snapshot, ticks } | null. */
export function buildStreamPayload(payload, { ticks = STREAM_TICKS } = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const { intradayTimeline, ...snapshot } = payload;
  const tl = Array.isArray(intradayTimeline)
    ? intradayTimeline.filter((t) => t && typeof t === "object" && Number.isFinite(Number(t.minutes)))
    : [];
  const n = Math.max(0, Math.floor(Number(ticks) || 0));
  return { v: STREAM_PAYLOAD_VERSION, snapshot, ticks: n > 0 ? tl.slice(-n) : [] };
}
