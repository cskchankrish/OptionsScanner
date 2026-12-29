/**
 * The Turn Tracker's reading for the VM's LIKELY spread (nifty-algo live/likely_spread.py, owner 29-Dec-2026),
 * sent back as `turn` in the answer to the VM's own push. It is the object behind the Telegram message and the
 * dashboard panel (src/turnTracker.js), cut to what the VM needs; nothing is decided or computed here. Pure.
 * Futures prices throughout. null = nothing to hand over.
 */
const point = (p) => (p && Number(p.price) > 0 ? { kind: p.kind ?? undefined, time: p.time, minutes: p.minutes, price: Number(p.price) } : null);

export function buildTurnRead(tracker, { snapshotAt, futuresExpiry = null } = {}) {
  const at = Number(snapshotAt);
  if (!tracker || typeof tracker !== "object" || !tracker.status || !(at > 0)) return null;
  return {
    status: tracker.status, stage: tracker.stage ?? null, direction: tracker.direction ?? null,
    at: new Date(at).toISOString(), now: point(tracker.current), extreme: point(tracker.reference),
    stop: Number(tracker.stop?.level) > 0 ? Number(tracker.stop.level) : null, futuresExpiry: futuresExpiry || null,
  };
}
