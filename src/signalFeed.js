/**
 * The signal feed for a friend's own server (owner, 1-Jan-2027): GET /api/poll?read=signal. It hands out the Turn Tracker
 * reading of the latest push, exactly what the VM got in the answer to it (src/turnRead.js), so both act on the same one.
 * The key is one of SIGNAL_READ_KEYS (commas between them), sent in the x-webhook-secret header. It opens this reading and
 * the day view and nothing else: it cannot write, poll or send. Taking a key out of the list ends that friend's access.
 */
import { secretsMatch } from "./webhookAuth.js";
import { istParts } from "./marketCalendar.js";

export const SIGNAL_KEY = "nifty:turn:latest";
export const SIGNAL_TTL_SEC = 86400;
const MIN_KEY_LENGTH = 24;

/** Short entries do not count: a slip in the setting must not open the feed. */
export function signalKeys(env = process.env) {
  return String(env?.SIGNAL_READ_KEYS || "").split(/[\s,]+/).filter((k) => k.length >= MIN_KEY_LENGTH);
}

export function signalKeyOk(provided, env = process.env) {
  return signalKeys(env).filter((k) => secretsMatch(provided, k)).length > 0;
}

/** stored: what the last push left; null = nothing. Only a reading of today is handed out. */
export function buildSignalRead(stored, { nowMs, live }) {
  const none = (status) => ({ at: new Date(nowMs).toISOString(), status, turn: null });
  if (!live) return none("MARKET_CLOSED");
  const at = Date.parse(stored?.at);
  if (!(at > 0) || istParts(at).date !== istParts(nowMs).date) return none("NO_READING");
  return { at: stored.at, status: stored.status ?? null, turn: stored.turn ?? null };
}
