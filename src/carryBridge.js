/**
 * Overnight carry bridge (BTST / STBT) — scanner side.
 *
 * Near the close the scanner may instruct the Algo to place ONE overnight carry trade per IST date
 * (CARRY_ENTRY, same endpoint / headers / HMAC as FLOW_ENTRY). The carry is tracked in its own Redis
 * key (`nifty:carry:active`, no expiry while open) and never blocks intraday signal validation.
 *
 * Everything is dependency-injected through a small store adapter:
 *   store = { get(k) -> parsed|null (throws on Redis error), set(k, v, ttlSec|null),
 *             setNx(k, v, ttlSec|null) -> bool (null = no expiry), del(k), lpush(k, v), ltrim(k, start, stop) }
 * and deps = { env, now, fetchImpl, sendText, newId }.
 *
 * See docs/flow-bridge.md ("Overnight carry").
 */
import { randomBytes } from "node:crypto";
import { sessionRegime, REGIME } from "./sessionClock.js";
import { getFlowBridgeConfig, dispatchFlowEntry, getFillWaitSec } from "./flowBridge.js";
import { parseAlgoPnl, algoPnlLines, indexMovePts } from "./algoPnl.js";

export const CARRY_ACTIVE_KEY = "nifty:carry:active";
export const CARRY_HISTORY_KEY = "nifty:carry:history";
export const carryPollsKey = (date) => `nifty:carry:polls:${date}`;
export const carryClaimKey = (date) => `nifty:carry:claim:${date}`;
export const carryBlockKey = (date) => `nifty:carry:lastblock:${date}`;
export const carryReportKey = (date) => `nifty:carry:report:${date}`;
export const carryFailedKey = (id) => `nifty:carry:failed:${id}`;
export const carryExitedKey = (id) => `nifty:carry:exited:${id}`;
export const carryStuckKey = (id) => `nifty:carry:stuck_alert:${id}`;

export const CARRY_SYNC_GRADES = ["CARRY_FILLED", "CARRY_FAILED", "CARRY_EXIT"];
export const CARRY_OWNED_STATUSES = ["PENDING", "ACCEPTED", "UNKNOWN", "FILLED"];
const CARRY_REPORTABLE = ["PENDING", "ACCEPTED", "UNKNOWN"];
const DAY_SEC = 86400;
const MARKER_TTL_SEC = 14 * DAY_SEC;
// A scanner carry is PENDING only while its CARRY_ENTRY is on the way to the Algo: the poll that
// sends it records the outcome within its 15 s function limit. Younger than this = in flight.
export const DISPATCH_GRACE_MS = 60_000;

const parseHHMM = (v, dflt) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? "").trim());
  if (!m) return dflt;
  const mins = Number(m[1]) * 60 + Number(m[2]);
  return mins >= 0 && mins < 1440 ? mins : dflt;
};
const posNum = (v, dflt) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};
export const minsToHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export function getCarryConfig(env = process.env) {
  const flow = getFlowBridgeConfig({ ...env, FLOW_BRIDGE_ENABLED: "true" }); // URL + secret presence only
  const flag = String(env.CARRY_BRIDGE_ENABLED || "").trim().toLowerCase() === "true";
  return {
    enabled: flag && flow.enabled,
    flag,
    flowConfigPresent: flow.enabled,
    url: flow.url,
    secret: flow.secret,
    timeoutMs: flow.timeoutMs,
    windowStartMins: parseHHMM(env.CARRY_WINDOW_START, 931), // 15:31 IST
    windowEndMins: parseHHMM(env.CARRY_WINDOW_END, 937), // 15:37 IST
    reportMins: parseHHMM(env.CARRY_REPORT_TIME, 938), // 15:38 IST
    requiredPolls: Math.max(1, Math.round(posNum(env.CARRY_REQUIRED_POLLS, 3))),
    minAgreement: posNum(env.CARRY_MIN_AGREEMENT, 65),
    minPollGapSec: posNum(env.CARRY_MIN_POLL_GAP_SEC, 30),
    maxAgeSec: posNum(env.FLOW_MAX_AGE_SEC, 900), // same rule as signal validation
    fillWaitSec: getFillWaitSec(env),
  };
}

/** Public-safe view of the carry settings (no URL, no secret). */
export function describeCarryConfig(cfg) {
  return {
    enabled: cfg.enabled,
    flag: cfg.flag,
    flowConfigPresent: cfg.flowConfigPresent,
    window: `${minsToHHMM(cfg.windowStartMins)}–${minsToHHMM(cfg.windowEndMins)} IST`,
    notSentReportAt: `${minsToHHMM(cfg.reportMins)} IST`,
    requiredPolls: cfg.requiredPolls,
    minAgreement: cfg.minAgreement,
    minPollGapSec: cfg.minPollGapSec,
    maxSnapshotAgeSec: cfg.maxAgeSec,
    fillWaitSec: cfg.fillWaitSec,
    dispatchTimeoutMs: cfg.timeoutMs,
  };
}

/** Same mapping the EOD flip alerts use (getEodCarryCategory). */
export function carryCategory(eodDecision) {
  if (eodDecision?.bias === "BULLISH") return "BTST";
  if (eodDecision?.bias === "BEARISH") return "STBT";
  return "NO_CARRY";
}

/** The owner's PCR rule for shorts (src/pcrDay.js) is on but had no reading: such a short is not carried. */
const isUncheckedShort = (d) => carryCategory(d) === "STBT" && Boolean(d?.pcrRule?.on) && !d.pcrRule.checked;

export function agreementValue(eodDecision) {
  const v = eodDecision?.agreement?.value ?? eodDecision?.conviction;
  return Number.isFinite(Number(v)) ? Number(v) : null;
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
/** Parses NSE's option-chain timestamp "12-Nov-2026 15:30:00" (IST) to epoch ms, or null. */
export function parseNseTimestamp(s) {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(s ?? "").trim());
  if (!m) return null;
  const mon = MONTHS[m[2].toLowerCase()];
  if (mon === undefined) return null;
  return Date.UTC(Number(m[3]), mon, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6] || 0)) - 5.5 * 3600 * 1000;
}

/**
 * The BTST/STBT read the VM's carry-or-close choice uses (nifty-algo live/carry_choice.py,
 * 2026-12-23): returned as `carryRead` by /api/poll. The official verdict is saved only at 15:38,
 * after the close, so the Algo decides on this latest reading. Never an instruction.
 */
export function buildCarryRead(eodDecision, { snapshotAt } = {}) {
  if (!eodDecision || typeof eodDecision !== "object") return null;
  const category = isUncheckedShort(eodDecision) ? "NO_CARRY" : carryCategory(eodDecision);
  const num = (v) => (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
  const ms = Number(snapshotAt);
  const ok = Number.isFinite(ms) && ms > 0;
  let time = null;
  if (ok) {
    const ist = new Date(ms + 5.5 * 3600 * 1000);
    time = `${String(ist.getUTCHours()).padStart(2, "0")}:${String(ist.getUTCMinutes()).padStart(2, "0")}`;
  }
  return {
    category,
    verdict: typeof eodDecision.verdict === "string" ? eodDecision.verdict.slice(0, 80) : null,
    score: num(eodDecision.score),
    agreement: agreementValue(eodDecision),
    stopLoss: num(eodDecision.stopLoss),
    unverifiedGroups: Array.isArray(eodDecision.unverifiedGroups) ? eodDecision.unverifiedGroups.map(String) : [],
    closingFlowPending: Boolean(eodDecision.groups?.B?.pending),
    at: ok ? new Date(ms).toISOString() : null,
    time,
  };
}

export const newCarryId = (nowMs = Date.now()) => `ct-${nowMs}-${randomBytes(4).toString("hex")}`;

function mdSafe(v) {
  return String(v ?? "").replace(/[*_`[\]]/g, "").slice(0, 300);
}

// What a carry message may take, both tries together. The first answer is awaited 2.5 to 4.5 s; after a
// pause of 0.5 s (sendTelegramText) the second try gets the rest, 1 to 2 s.
const SEND_MIN_MS = 4000;
const SEND_MAX_MS = 7000;   // the Algo waits 10 s for the answer to its report
const SEND_AGAIN_MS = 2500;
const SEND_REST_MS = 3000;  // left before the poll's deadline for the snapshot write and what else follows

/**
 * Sends one Telegram message; if Telegram does not confirm it, once more. The first one may have arrived
 * all the same, so the second says that it is a repeat and never looks like another trade.
 * @param {number} [endAt] when the request needs its time for something else (epoch ms)
 */
async function say(deps, text, endAt = Infinity) {
  const totalMs = Math.min(SEND_MAX_MS, Math.max(SEND_MIN_MS, endAt - Date.now()));
  const timeoutMs = Math.max(SEND_AGAIN_MS, totalMs - SEND_AGAIN_MS);
  try {
    await deps.sendText(text, { timeoutMs, totalMs, retry: true, markRepeat: true });
  } catch (e) { /* Telegram failures never change state */ }
}

/** Short summary of an open carry for other messages / status views. */
export function summarizeCarry(t) {
  if (!t) return null;
  return {
    id: t.id, verdict: t.verdict, dir: t.dir, status: t.execution?.status ?? null,
    spot: t.spot, sl: t.sl, contract: t.execution?.contract ?? null, optionFill: t.execution?.optionFill ?? null,
    date: t.date, sentAt: t.sentAt,
  };
}

export function isCarryOpen(t) {
  return Boolean(t && CARRY_OWNED_STATUSES.includes(t.execution?.status));
}

/**
 * True while the scanner's own CARRY_ENTRY is being sent: a PENDING scanner carry recorded less
 * than DISPATCH_GRACE_MS ago. Its outcome follows within seconds; an older PENDING is stuck.
 */
export function isDispatchInFlight(t, nowMs) {
  if (!t || t.origin === "owner_choice" || t.execution?.status !== "PENDING") return false;
  const age = nowMs - Date.parse(t.execution.at);
  return Number.isFinite(age) && age >= -5000 && age <= DISPATCH_GRACE_MS;
}

/**
 * Removes the open-carry record only while it is still carry `id`: a record written meanwhile
 * (another carry) is never deleted. Throws on a Redis error (callers answer 503).
 */
async function releaseCarry(store, id) {
  const cur = await store.get(CARRY_ACTIVE_KEY);
  if (cur && String(cur.id || "") === String(id)) await store.del(CARRY_ACTIVE_KEY);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Stuck-ACCEPTED guard (one Telegram per carry id)
// ─────────────────────────────────────────────────────────────────────────────
export async function checkCarryStuck({ store, deps, cfg }) {
  try {
    const t = await store.get(CARRY_ACTIVE_KEY);
    if (!t || t.execution?.status !== "ACCEPTED") return false;
    const at = Date.parse(t.execution.at);
    const nowMs = deps.now();
    if (!Number.isFinite(at) || nowMs - at <= cfg.fillWaitSec * 1000) return false;
    if (!(await store.setNx(carryStuckKey(t.id), { at: new Date(nowMs).toISOString() }, MARKER_TTL_SEC))) return false;
    await say(deps, [
      `🚨 *NO CARRY FILL REPORT FROM ALGO — CHECK THE BROKER* 🚨`,
      `• Carry \`${t.verdict}\` (${t.dir}) · Trade ID \`${t.id}\``,
      `• Accepted ${Math.round((nowMs - at) / 1000)}s ago (limit ${cfg.fillWaitSec}s) with no CARRY\\_FILLED / CARRY\\_FAILED.`,
      `• State unchanged. This alert is sent once.`,
    ].join("\n"), 0); // the shortest time: this poll's own checks come after it
    return true;
  } catch (e) {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Dispatcher — called on every poll from the EOD radar call site
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {object} p
 * @param {number} p.istMinutes  IST minutes of this poll
 * @param {string} p.istDateStr  IST date YYYY-MM-DD
 * @param {number} p.dayOfWeek   0=Sun … 6=Sat
 * @param {object} p.eodDecision this poll's EOD decision
 * @param {number|null} p.spot   NSE underlyingValue of this poll (null if NSE did not send one)
 * @param {string|null} p.dataTimestamp NSE option-chain timestamp string (raw, no fallback)
 * @param {number|null} [p.deadlineMs] absolute deadline of the enclosing request, if any
 * @param {object|null} [p.call] the verdict fields of this decision (eodVerdictFields): kept in the day's
 *   claim, so the track record scores the call that was sent (sentCallFromClaim)
 */
export async function runCarryDispatch({ istMinutes, istDateStr, dayOfWeek, eodDecision, spot, dataTimestamp, deadlineMs = null, call = null, store, deps }) {
  const cfg = getCarryConfig(deps.env());
  if (!cfg.enabled) return { status: "DISABLED" };
  if (!store) return { status: "NO_REDIS" };

  await checkCarryStuck({ store, deps, cfg });
  // The messages end 3 s before the poll's deadline. Without one, the time already used is not known: 5 s from here.
  const endAt = Number.isFinite(deadlineMs) ? deadlineMs - SEND_REST_MS : Date.now() + 5000;

  const nowMs = deps.now();
  const isWeekday = dayOfWeek >= 1 && dayOfWeek <= 5;

  // 15:38 "nothing was sent" report (once per date).
  if (istMinutes >= cfg.reportMins && istMinutes <= cfg.reportMins + 2) {
    if (!isWeekday) return { status: "NOT_A_SESSION" };
    try {
      if (await store.get(carryClaimKey(istDateStr))) return { status: "REPORT_NOT_NEEDED" };
      const block = await store.get(carryBlockKey(istDateStr));
      if (!(await store.setNx(carryReportKey(istDateStr), { at: new Date(nowMs).toISOString() }, 3 * DAY_SEC))) {
        return { status: "REPORT_ALREADY_SENT" };
      }
      const why = block?.reason || `no poll ran inside ${minsToHHMM(cfg.windowStartMins)}–${minsToHHMM(cfg.windowEndMins)} IST`;
      await say(deps, `🌙 *Carry: nothing sent today* (${istDateStr}) — ${mdSafe(why)}${block?.at ? ` (last check ${mdSafe(block.time)} IST)` : ""}`, endAt);
      return { status: "REPORT_SENT", reason: why };
    } catch (e) {
      return { status: "REPORT_ERROR", error: e?.message };
    }
  }

  if (istMinutes < cfg.windowStartMins || istMinutes > cfg.windowEndMins) return { status: "OUTSIDE_WINDOW" };

  const category = carryCategory(eodDecision);
  const uncheckedShort = isUncheckedShort(eodDecision);
  const agreement = agreementValue(eodDecision);
  const score = Number.isFinite(Number(eodDecision?.score)) ? Number(eodDecision.score) : null;
  const timeStr = minsToHHMM(Math.floor(istMinutes));

  let polls;
  try {
    // Rolling record of this date's in-window polls (polls closer than minPollGapSec replace the last one).
    polls = (await store.get(carryPollsKey(istDateStr))) || [];
    if (!Array.isArray(polls)) polls = [];
    // A short that could not be checked never counts towards the "same call on the last polls".
    const obs = { at: new Date(nowMs).toISOString(), time: timeStr, category: uncheckedShort ? "NO_CARRY" : category, score, agreement };
    const last = polls[polls.length - 1];
    if (last && nowMs - Date.parse(last.at) < cfg.minPollGapSec * 1000) polls[polls.length - 1] = { ...obs, at: last.at };
    else polls.push(obs);
    polls = polls.slice(-10);
    await store.set(carryPollsKey(istDateStr), polls, 2 * DAY_SEC);
  } catch (e) {
    return { status: "NO_REDIS", error: e?.message };
  }

  const block = async (reason) => {
    try { await store.set(carryBlockKey(istDateStr), { reason, time: timeStr, at: new Date(nowMs).toISOString() }, 2 * DAY_SEC); } catch (e) {}
    return { status: "BLOCKED", reason };
  };

  if (!isWeekday) return block("not a regular weekday session");
  if (category !== "BTST" && category !== "STBT") return block(eodDecision?.pcrVeto || `EOD verdict is ${category}`);
  if (uncheckedShort) {
    return block(`the PCR rule for shorts could not be checked (${eodDecision.pcrRule.reason || "no reading"})`);
  }
  // Never carry on a verdict built on missing data (12-Nov data-quality rule).
  const unverified = Array.isArray(eodDecision?.unverifiedGroups) ? eodDecision.unverifiedGroups : [];
  if (unverified.length) {
    return block(`EOD group(s) ${unverified.join(", ")} UNVERIFIED (not enough data)${eodDecision.dataQualityCaveat ? ` — ${String(eodDecision.dataQualityCaveat).replace(/^⚠️ Data caveat: /, "").slice(0, 200)}` : ""}`);
  }
  const lastN = polls.slice(-cfg.requiredPolls);
  if (lastN.length < cfg.requiredPolls || !lastN.every((p) => p.category === category)) {
    return block(`${category} not stable on the last ${cfg.requiredPolls} polls (${lastN.map((p) => `${p.time} ${p.category}`).join(", ") || "none"})`);
  }
  if (agreement === null || agreement < cfg.minAgreement) return block(`agreement ${agreement ?? "n/a"} < ${cfg.minAgreement}`);
  const ref = Number(spot);
  if (!(Number.isFinite(ref) && ref > 0)) return block("no real NSE spot in this poll");
  const dataMs = parseNseTimestamp(dataTimestamp);
  if (dataMs === null) return block(`option-chain timestamp unreadable (${dataTimestamp ?? "missing"})`);
  const ageSec = Math.round((nowMs - dataMs) / 1000);
  if (ageSec > cfg.maxAgeSec || ageSec < -60) return block(`option-chain snapshot not fresh (age ${ageSec}s > ${cfg.maxAgeSec}s)`);
  const dir = category === "BTST" ? "LONG" : "SHORT";
  const sl = Number(eodDecision?.stopLoss);
  if (!(Number.isFinite(sl) && sl > 0)) return block("EOD decision has no stop level");
  if (dir === "LONG" ? !(sl < ref) : !(sl > ref)) {
    return block(`stop ${sl} is on the wrong side of reference ${ref} for ${dir}`);
  }
  let timeoutMs = cfg.timeoutMs;
  // Inside the poller the refresh core has a deadline (start + 12s; function cap 15s). Keep ~4.5s
  // after the dispatch for the outcome read and write (milliseconds when Redis is healthy) and the
  // Telegram messages (sent in parallel, at most 4s when the dispatch took its whole time; see say).
  // The snapshot write follows. If that does not fit, skip: the next poll can send.
  if (Number.isFinite(deadlineMs)) timeoutMs = Math.min(timeoutMs, deadlineMs - Date.now() - 4500);
  if (timeoutMs < 1000) return block("not enough request time left to dispatch");

  let open;
  try {
    open = await store.get(CARRY_ACTIVE_KEY);
    if (isCarryOpen(open)) return block(`previous carry ${open.id} is still open (${open.execution.status})`);
  } catch (e) {
    return block("could not read the open-carry state");
  }

  // One dispatch per IST date: claimed before sending, never released after a send attempt.
  const id = deps.newId(nowMs);
  let claimed = false;
  try {
    claimed = await store.setNx(carryClaimKey(istDateStr), { id, at: new Date(nowMs).toISOString() }, 3 * DAY_SEC);
  } catch (e) {
    return block("could not take the daily dispatch claim (Redis)");
  }
  if (!claimed) return { status: "ALREADY_DISPATCHED" };

  const entry = {
    v: 1, type: "CARRY_ENTRY", id, ts: nowMs, verdict: category, dir,
    spot: ref, sl, score, agreement, lots: 1,
  };
  const trade = {
    id, date: istDateStr, verdict: category, dir, spot: ref, sl, score, agreement, lots: 1,
    polls: lastN, sentAt: new Date(nowMs).toISOString(), sentTime: timeStr,
    execution: { status: "PENDING", at: new Date(nowMs).toISOString() },
  };
  // If the PENDING record is not surely ours, nothing is sent. The claim stays (one carry per day,
  // the day is used up) and says why, for the carry status line.
  const markNotSent = async (why) => {
    try {
      await store.set(carryClaimKey(istDateStr), { id, at: new Date(nowMs).toISOString(), notSent: true, reason: why }, 3 * DAY_SEC);
    } catch (e) { /* the claim from above stays; only the status line is less precise */ }
  };
  const writeFailed = async () => {
    await Promise.all([
      // If the write landed although its reply was lost, remove it (only if it is ours).
      releaseCarry(store, id).catch(() => { /* Redis down: nothing more to do */ }),
      markNotSent("could not record the carry trade in Redis"),
      say(deps, `⚠️ *Carry NOT sent* — could not record the carry trade in Redis (${istDateStr}). Trade ID \`${id}\``, endAt),
    ]);
    return { status: "NOT_SENT_STATE_WRITE_FAILED" };
  };
  let recorded;
  try {
    // Only if nothing is recorded (atomic): an owner carry adopted since the check above
    // (handleCarrySync) is never overwritten. A leftover record that is not open is replaced.
    recorded = open ? (await store.set(CARRY_ACTIVE_KEY, trade, null), true)
      : await store.setNx(CARRY_ACTIVE_KEY, trade, null);
  } catch (e) {
    return writeFailed();
  }
  if (!recorded) {
    let other;
    try { other = await store.get(CARRY_ACTIVE_KEY); } catch (e) { return writeFailed(); }  // whose is it? unknown
    if (!(other && String(other.id || "") === id)) {
      // Another carry was recorded first (the owner's choice on Telegram).
      const why = `carry ${other?.id || "?"} was recorded first${other?.origin === "owner_choice" ? " (your choice on Telegram)" : ""}`;
      await Promise.all([
        markNotSent(why),
        say(deps, `🌙 *Carry not sent* (${istDateStr}) — ${mdSafe(why)}. Trade ID \`${id}\` unused.`, endAt),
      ]);
      return { status: "NOT_SENT_CARRY_RECORDED", id, other: other?.id ?? null };
    }
    // Our own write, answered "not set" by a client retry after a lost reply: it is recorded.
  }

  // From here the order surely goes out: the claim keeps the call for the track record
  // (src/eodTrackRecord.js sentCallFromClaim). Without this write the record keeps the 15:38 reading.
  if (call) {
    try {
      await store.set(carryClaimKey(istDateStr), { id, at: new Date(nowMs).toISOString(), call: { ...call, time: timeStr } }, 3 * DAY_SEC);
    } catch (e) { /* the claim from above stays */ }
  }

  const d = await dispatchFlowEntry({ config: { url: cfg.url, secret: cfg.secret }, entry, fetchImpl: deps.fetchImpl, timeoutMs });
  const at = new Date(deps.now()).toISOString();
  if (d.outcome === "ACCEPTED") trade.execution = { status: "ACCEPTED", mode: d.mode, orderRef: d.orderRef, at, dispatchMs: d.durationMs };
  else if (d.outcome === "REJECTED" || d.outcome === "DUPLICATE") trade.execution = { status: "NOT_EXECUTED", outcome: d.outcome, reason: d.reason, mode: d.mode, at };
  else trade.execution = { status: "UNKNOWN", error: d.error, httpStatus: d.httpStatus, at, timeoutMs };

  // Record the outcome only while the record is still this PENDING carry: a CARRY_FILLED or
  // CARRY_FAILED that already arrived, or another carry, is never overwritten or removed. If the
  // read fails, write as before.
  let cur = null;
  let known = true;
  try { cur = await store.get(CARRY_ACTIVE_KEY); } catch (e) { known = false; }
  const ours = !known || Boolean(cur && String(cur.id || "") === id && cur.execution?.status === "PENDING");
  const displaced = known && Boolean(cur) && String(cur.id || "") !== id && trade.execution.status !== "NOT_EXECUTED";
  try {
    if (trade.execution.status === "NOT_EXECUTED") {
      if (ours) await store.del(CARRY_ACTIVE_KEY);
      await store.lpush(CARRY_HISTORY_KEY, { type: "CARRY_NOT_EXECUTED", ...trade });
    } else if (ours) {
      await store.set(CARRY_ACTIVE_KEY, trade, null); // no expiry while open
      // The read and this write are two steps. A CARRY_FAILED handled in between has set its
      // marker before releasing the record, so undo the write then (never left open by mistake).
      if (await store.get(carryFailedKey(id))) await releaseCarry(store, id);
    }
  } catch (e) { /* PENDING stays recorded: still owned and visible */ }

  const pollsLine = lastN.map((p) => `${p.time} ${p.category} (score ${p.score ?? "?"}, agr ${p.agreement ?? "?"})`).join(" · ");
  const conditionsMsg = [
    `🌙📤 *CARRY CONDITIONS MET · INSTRUCTION SENT* · \`${category}\` (${dir}) · 1 lot`,
    `• *Score:* \`${score ?? "?"}\` | *Agreement:* \`${agreement}\` (min ${cfg.minAgreement})`,
    `• *Polls:* ${pollsLine}`,
    `• *Reference (NSE spot at ${timeStr} IST, ${sessionRegime(istDateStr) === REGIME.CAS_1545 ? "last continuous print; auction close not yet published" : "post-auction"}):* \`${ref}\` | *Stop:* \`${sl}\``,
    `• *Trade ID:* \`${id}\``,
  ].join("\n");
  const ex = trade.execution;
  let outcomeMsg;
  if (ex.status === "ACCEPTED") {
    outcomeMsg = `🌙📨 *CARRY SENT TO ALGO · AWAITING FILL* · \`${id}\` · mode \`${mdSafe(ex.mode || "?")}\` · orderRef \`${mdSafe(ex.orderRef || "none")}\``;
  } else if (ex.status === "NOT_EXECUTED") {
    outcomeMsg = `⚠️ *CARRY APPROVED BUT NOT EXECUTED* · \`${id}\` · Algo said \`${ex.outcome}\`: ${mdSafe(ex.reason || "no reason given")}`;
  } else {
    outcomeMsg = [
      `🚨🚨 *CARRY OUTCOME UNKNOWN — CHECK YOUR BROKER NOW* 🚨🚨`,
      `• \`${category}\` (${dir}) · Trade ID \`${id}\``,
      `• *Problem:* ${mdSafe(ex.error || "no response")}`,
      `• An overnight position MAY exist. The carry stays recorded and will NOT auto-clear; no other carry is sent today.`,
    ].join("\n");
  }
  // The Algo may hold this carry while another one is recorded here: say so loudly.
  const displacedMsg = displaced ? [
    `🚨🚨 *CONTRADICTORY CARRY REPORTS — CHECK YOUR BROKER NOW* 🚨🚨`,
    `• Carry \`${id}\` was ${ex.status === "ACCEPTED" ? "accepted by the Algo" : "sent with an unknown outcome"}, but carry \`${mdSafe(cur.id)}\` is recorded.`,
    `• The scanner keeps tracking \`${mdSafe(cur.id)}\` only. Check both at the broker.`,
  ].join("\n") : null;
  // Distinct messages, sent in parallel to bound the time spent inside the poll.
  await Promise.all([say(deps, conditionsMsg, endAt), say(deps, outcomeMsg, endAt), displacedMsg ? say(deps, displacedMsg, endAt) : null]);
  return { status: "DISPATCHED", outcome: d.outcome, id, entry };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Sync-back: CARRY_FILLED / CARRY_FAILED / CARRY_EXIT
// ─────────────────────────────────────────────────────────────────────────────

function fmtAccounts(accounts) {
  if (!Array.isArray(accounts) || !accounts.length) return "n/a";
  return accounts.slice(0, 10).map((a) => {
    if (!a || typeof a !== "object") return mdSafe(a);
    const parts = Object.entries(a).filter(([k]) => k !== "account").map(([k, v]) => `${k} ${typeof v === "object" ? JSON.stringify(v) : v}`);
    return `${mdSafe(a.account ?? "?")}: ${mdSafe(parts.join(", "))}`;
  }).join(" | ");
}

/**
 * Applies a carry sync-back. Returns { status, body } for the HTTP response. Never throws.
 */
export async function handleCarrySync({ payload, store, deps }) {
  const grade = payload.grade;
  const tradeId = payload.tradeId === undefined || payload.tradeId === null ? "" : String(payload.tradeId);
  const reject = (status, error, detail) => {
    console.warn(`[carry] ${grade} rejected (${status}): ${detail}`);
    return { status, body: { ok: false, error, detail } };
  };
  const dup = () => ({ status: 200, body: { ok: true, event: grade, duplicate: true, tradeId } });
  if (!tradeId) return reject(409, "TRADE_ID_REQUIRED", `${grade} must carry the tradeId from CARRY_ENTRY`);
  if (!store) return reject(503, "REDIS_UNAVAILABLE", "Redis not configured");

  let active, failed, exited;
  try {
    active = await store.get(CARRY_ACTIVE_KEY);
    failed = await store.get(carryFailedKey(tradeId));
    exited = await store.get(carryExitedKey(tradeId));
  } catch (e) {
    return reject(503, "REDIS_UNAVAILABLE", `could not read carry state: ${e?.message}`);
  }
  const nowIso = new Date(deps.now()).toISOString();
  const sync = {
    source: payload.source ?? null, tradeId, spot: payload.spot ?? null, optionFill: payload.optionFill ?? null,
    contract: payload.contract ?? null, lots: payload.lots ?? null, mode: payload.mode ?? null,
    reason: payload.reason ?? null, t: payload.t ?? null, accounts: Array.isArray(payload.accounts) ? payload.accounts : null,
    converted: typeof payload.converted === "boolean" ? payload.converted : null,
  };
  const loud = (lines) => say(deps, [`🚨🚨 *CONTRADICTORY CARRY REPORTS — CHECK YOUR BROKER NOW* 🚨🚨`, ...lines].join("\n"));

  // Owner's carry-or-close choice (Algo-originated, 2026-12-23): the Algo converted the open
  // intraday trade into a carry because the owner chose Carry on Telegram. No CARRY_ENTRY was sent
  // from here, so the carry is adopted on its CARRY_FILLED and then tracked like any other.
  if (grade === "CARRY_FILLED" && payload.origin === "owner_choice" && !failed && !exited
      && (!active || String(active.id || "") !== tradeId)) {
    // The scanner's own CARRY_ENTRY may be on its way to the Algo right now (15:31–15:37). Its
    // outcome is recorded within seconds, so ask for a retry: the Algo's sync-back retries a 503
    // for about a minute. When every carry account held the converted trade, the Algo rejects the
    // scanner's carry and the retry adopts this one; if an account accepts it (one that did not
    // hold the trade), the retry still ends in the 409 and the alarm below.
    const inFlight = (t) => reject(503, "CARRY_DISPATCH_IN_FLIGHT", `scanner carry ${t.id} is being sent to the Algo; retry`);
    const refuseOpen = async (t) => {
      await loud([`• Owner carry \`${mdSafe(tradeId)}\` reported *FILLED* while carry \`${mdSafe(t.id)}\` is still open.`,
        `• The scanner keeps tracking \`${mdSafe(t.id)}\` only. Check both at the broker.`]);
      return reject(409, "CARRY_ALREADY_OPEN", `carry ${t.id} is open`);
    };
    if (isCarryOpen(active)) {
      if (isDispatchInFlight(active, deps.now())) return inFlight(active);
      return refuseOpen(active);
    }
    const oc = payload.ownerChoice && typeof payload.ownerChoice === "object" ? payload.ownerChoice : {};
    const dir = oc.dir === "SHORT" ? "SHORT" : oc.dir === "LONG" ? "LONG" : null;
    const verdict = dir === "SHORT" ? "STBT" : dir === "LONG" ? "BTST" : null;
    if (!dir) return reject(422, "OWNER_CARRY_INVALID", "ownerChoice.dir must be LONG or SHORT");
    const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    const istDate = new Date(deps.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const filledAtMs = Number(payload.t) > 0 ? Number(payload.t) : deps.now();
    const rec = {
      id: tradeId, date: istDate, verdict, dir, spot: n(oc.spot), sl: n(oc.sl), score: n(oc.score),
      agreement: n(oc.agreement), lots: sync.lots ?? 1, origin: "owner_choice",
      ownerChoice: {
        flowId: oc.flowId ?? null, readCategory: oc.readCategory ?? null, readTime: oc.readTime ?? null,
        readStatus: oc.readStatus ?? null, stopSource: oc.stopSource ?? null, tapped: oc.tapped === true,
      },
      sentAt: nowIso, sentTime: null, polls: [],
      execution: {
        status: "FILLED", previousStatus: null, lots: sync.lots, optionFill: sync.optionFill, contract: sync.contract,
        mode: sync.mode, accounts: sync.accounts, converted: sync.converted, filledAt: new Date(filledAtMs).toISOString(),
      },
      writeId: randomBytes(6).toString("hex"),   // tells this write apart from a concurrent copy
    };
    let wrote;
    try {
      // Only if nothing is recorded (atomic): a scanner carry recorded since the read above is
      // never overwritten. A leftover record that is not open is replaced.
      wrote = active ? (await store.set(CARRY_ACTIVE_KEY, rec, null), true)
        : await store.setNx(CARRY_ACTIVE_KEY, rec, null);
    } catch (e) {
      return reject(503, "REDIS_UNAVAILABLE", "could not record the owner carry");
    }
    if (!wrote) {
      // Someone recorded a carry between the read and the write: answer by what is there now.
      let cur;
      try {
        cur = await store.get(CARRY_ACTIVE_KEY);
      } catch (e) {
        return reject(503, "REDIS_UNAVAILABLE", `could not read carry state: ${e?.message}`);
      }
      if (cur && String(cur.id || "") === tradeId) {
        // The same report, twice at once → a duplicate. Our own write (same writeId), answered
        // "not set" by a client retry after a lost reply → recorded: carry on with the message.
        if (cur.writeId !== rec.writeId) return dup();
      } else {
        if (isDispatchInFlight(cur, deps.now())) return inFlight(cur);
        if (isCarryOpen(cur)) return refuseOpen(cur);
        return reject(503, "CARRY_STATE_CHANGED", "the open-carry record changed while recording; retry");
      }
    }
    await say(deps, [
      `🌙✅ *CARRY HELD BY YOUR CHOICE* · \`${verdict}\` (${dir}) · Trade ID \`${mdSafe(tradeId)}\``,
      `• *Contract:* \`${mdSafe(sync.contract || "?")}\` | *Entry fill:* \`${mdSafe(sync.optionFill ?? "?")}\` | *Lots:* \`${mdSafe(sync.lots ?? "?")}\` | *Mode:* \`${mdSafe(sync.mode || "?")}\``,
      `• *Stop:* \`${mdSafe(rec.sl ?? "?")}\` (${mdSafe(rec.ownerChoice.stopSource || "?")}) | *BTST/STBT read ${mdSafe(rec.ownerChoice.readTime || "?")}:* ${mdSafe(rec.ownerChoice.readCategory || "n/a")}`,
      `• *Was intraday trade:* \`${mdSafe(rec.ownerChoice.flowId || "?")}\` · ${rec.ownerChoice.tapped ? "you tapped Carry" : "default (read agreed)"}`,
    ].join("\n"));
    return { status: 200, body: { ok: true, event: grade, tradeId, adopted: true, execution: rec.execution } };
  }

  if (!active || String(active.id || "") !== tradeId) {
    if (failed) {
      if (grade === "CARRY_FAILED") return dup();
      await loud([`• Carry \`${tradeId}\` was reported *FAILED* (released), now reported *${grade}*.`, `• The scanner is NOT tracking it. Manage it at the broker.`]);
      return reject(409, "CONTRADICTORY_REPORT", `carry ${tradeId} already failed`);
    }
    if (exited) {
      if (grade === "CARRY_EXIT" || grade === "CARRY_FILLED") return dup();
      await loud([`• Carry \`${tradeId}\` already *EXITED*, now reported *FAILED*.`]);
      return reject(409, "CONTRADICTORY_REPORT", `carry ${tradeId} already exited`);
    }
    return reject(409, "TRADE_ID_MISMATCH", active ? `tradeId ${tradeId} does not match the open carry (${active.id})` : `no open carry for tradeId ${tradeId}`);
  }

  const status = active.execution?.status;
  const head = `\`${active.verdict}\` (${active.dir}) · Trade ID \`${tradeId}\``;

  if (grade === "CARRY_FILLED") {
    if (status === "FILLED") return dup();
    if (!CARRY_REPORTABLE.includes(status)) return reject(409, "INVALID_TRANSITION", `carry ${tradeId} is ${status}`);
    const filledAtMs = Number(payload.t) > 0 ? Number(payload.t) : deps.now();
    active.execution = {
      ...active.execution, status: "FILLED", previousStatus: status, lots: sync.lots, optionFill: sync.optionFill,
      contract: sync.contract, mode: sync.mode ?? active.execution?.mode ?? null, accounts: sync.accounts,
      converted: sync.converted, filledAt: new Date(filledAtMs).toISOString(),
    };
    try {
      await store.set(CARRY_ACTIVE_KEY, active, null);
    } catch (e) {
      return reject(503, "REDIS_UNAVAILABLE", "could not record the fill");
    }
    await say(deps, [
      `🌙✅ *CARRY FILLED BY ALGO* · ${head}`,
      `• *Contract:* \`${mdSafe(sync.contract || "?")}\` | *Avg fill:* \`${mdSafe(sync.optionFill ?? "?")}\` | *Lots:* \`${mdSafe(sync.lots ?? "?")}\` | *Mode:* \`${mdSafe(sync.mode || "?")}\``,
      `• *Converted from intraday position:* ${sync.converted === true ? "YES" : sync.converted === false ? "no" : "n/a"}`,
      `• *Accounts:* ${fmtAccounts(sync.accounts)}`,
    ].join("\n"));
    return { status: 200, body: { ok: true, event: grade, tradeId, execution: active.execution } };
  }

  if (grade === "CARRY_FAILED") {
    if (status === "FILLED") {
      await loud([`• ${head}`, `• Already *FILLED* (\`${mdSafe(active.execution.contract || "?")}\`), now reported *FAILED*: ${mdSafe(sync.reason || "no reason")}`, `• State NOT changed: carry stays open.`]);
      return reject(409, "CONTRADICTORY_REPORT", `carry ${tradeId} is FILLED`);
    }
    if (!CARRY_REPORTABLE.includes(status)) return reject(409, "INVALID_TRANSITION", `carry ${tradeId} is ${status}`);
    active.execution = { ...active.execution, status: "NOT_EXECUTED", previousStatus: status, outcome: "CARRY_FAILED", reason: sync.reason, mode: sync.mode ?? active.execution?.mode ?? null, at: nowIso };
    try {
      await store.set(carryFailedKey(tradeId), { reason: sync.reason, at: nowIso }, MARKER_TTL_SEC);
      await releaseCarry(store, tradeId);
      await store.lpush(CARRY_HISTORY_KEY, { type: "CARRY_FAILED", ...active, sync });
      await store.ltrim(CARRY_HISTORY_KEY, 0, 199);
    } catch (e) {
      return reject(503, "REDIS_UNAVAILABLE", "could not record the failure");
    }
    await say(deps, [
      `⚠️ *CARRY APPROVED BUT NOT EXECUTED* · ${head}`,
      `• *Algo said:* \`CARRY_FAILED\`${sync.mode ? ` (mode \`${mdSafe(sync.mode)}\`)` : ""}`,
      `• *Reason:* ${mdSafe(sync.reason || "no reason given")}`,
    ].join("\n"));
    return { status: 200, body: { ok: true, event: grade, tradeId, execution: active.execution } };
  }

  // CARRY_EXIT — accepted from any open state (the Algo exiting it proves it held it).
  // The Algo's ₹ figures are the only P&L; the index move is context only.
  const algoPnl = parseAlgoPnl(payload);
  const move = indexMovePts(active.dir, active.spot, sync.spot);
  const record = {
    type: "CARRY_EXIT",
    id: tradeId, date: active.date, verdict: active.verdict, dir: active.dir, lots: active.lots,
    pnlBasis: "ALGO_INR",
    pnlInr: algoPnl?.reported ? algoPnl.pnlInr : null,
    pnlKnown: algoPnl ? algoPnl.pnlKnown : null,
    algoPnl,
    indexMovePts: move,
    entry: { spotRef: active.spot, sl: active.sl, score: active.score, agreement: active.agreement, sentAt: active.sentAt,
      contract: active.execution?.contract ?? null, optionFill: active.execution?.optionFill ?? null,
      filledAt: active.execution?.filledAt ?? null, converted: active.execution?.converted ?? null, statusBeforeExit: status },
    exit: { reason: sync.reason, spot: sync.spot, optionFill: sync.optionFill, lots: sync.lots, mode: sync.mode,
      t: sync.t, at: nowIso, accounts: sync.accounts },
  };
  try {
    await store.set(carryExitedKey(tradeId), { at: nowIso, reason: sync.reason }, MARKER_TTL_SEC);
    await releaseCarry(store, tradeId);
    await store.lpush(CARRY_HISTORY_KEY, record);
    await store.ltrim(CARRY_HISTORY_KEY, 0, 199);
  } catch (e) {
    return reject(503, "REDIS_UNAVAILABLE", "could not record the exit");
  }
  await say(deps, [
    `🌅🏁 *CARRY EXITED* · ${head}`,
    ...algoPnlLines(algoPnl),
    `• *Reason:* \`${mdSafe(sync.reason || "?")}\` | *Spot:* \`${mdSafe(sync.spot ?? "?")}\` | *Exit fill:* \`${mdSafe(sync.optionFill ?? "?")}\` | *Mode:* \`${mdSafe(sync.mode || "?")}\``,
    `• *Entry:* \`${mdSafe(record.entry.contract || "?")}\` @ \`${mdSafe(record.entry.optionFill ?? "?")}\` (ref spot \`${active.spot}\`, stop \`${active.sl}\`)`,
    // Older Algo builds: show the free-form account list as before.
    algoPnl?.accounts?.length ? null : `• *Accounts (as reported):* ${fmtAccounts(sync.accounts)}`,
    move !== null ? `• *Index move, reference to exit (not your P&L):* \`${move >= 0 ? "+" : ""}${move} pts\`` : null,
  ].filter(Boolean).join("\n"));
  return { status: 200, body: { ok: true, event: grade, tradeId, record } };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Carry automation status in plain words (EOD verdict card / EOD Telegram header)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {{ cfg, nowMins, date, claim, active, block, lastHistory }} s  (all read-only state)
 * @returns {{ state: string, text: string }}
 */
export function describeCarryAutomation({ cfg, nowMins, date, claim = null, active = null, block = null, lastHistory = null }) {
  if (!cfg?.enabled) return { state: "OFF", text: "Carry automation off" };
  const inr = (v) => (Number.isFinite(Number(v)) ? `${Number(v) < 0 ? "-" : "+"}₹${Math.abs(Number(v)).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : null);
  if (isCarryOpen(active)) {
    const ex = active.execution;
    if (ex.status === "FILLED") return { state: "FILLED", text: `Filled: ${active.verdict} ${ex.contract || ""}${ex.optionFill != null ? ` @ ${ex.optionFill}` : ""} (id ${active.id})`.replace(/\s+/g, " ") };
    if (ex.status === "UNKNOWN") return { state: "UNKNOWN", text: `Instruction sent — outcome UNKNOWN, check the broker (id ${active.id})` };
    if (ex.status === "ACCEPTED") return { state: "SENT", text: `Instruction sent (${active.verdict}) — awaiting fill (id ${active.id})` };
    return { state: "SENT", text: `Instruction sent (${active.verdict}) — awaiting Algo reply (id ${active.id})` };
  }
  const lastExitTxt = lastHistory?.type === "CARRY_EXIT"
    ? `last carry (${lastHistory.date}) exited ${lastHistory.pnlInr != null ? inr(lastHistory.pnlInr) : "— ₹ not reported"}${lastHistory.pnlKnown === false ? " (incomplete)" : ""}`
    : null;
  if (claim) {
    // Conditions were met but nothing was sent: another carry was recorded first.
    if (claim.notSent) return { state: "NOT_SENT", text: `Not sent: ${claim.reason || "another carry was recorded first"}` };
    if (lastHistory && lastHistory.id === claim.id) {
      if (lastHistory.type === "CARRY_EXIT") return { state: "EXITED", text: `Exited: ${lastHistory.pnlInr != null ? inr(lastHistory.pnlInr) : "₹ not reported"}` };
      const reason = lastHistory.execution?.reason || lastHistory.sync?.reason || lastHistory.execution?.outcome || "no reason given";
      return { state: "NOT_EXECUTED", text: `Not executed: ${reason}` };
    }
    return { state: "SENT", text: "Instruction sent today" };
  }
  const hh = minsToHHMM;
  if (nowMins < cfg.windowStartMins) return { state: "WAITING", text: `Waiting for ${hh(cfg.windowStartMins)}${lastExitTxt ? ` · ${lastExitTxt}` : ""}` };
  if (nowMins <= cfg.windowEndMins) return { state: "WATCHING", text: `Watching ${hh(cfg.windowStartMins)}–${hh(cfg.windowEndMins)}: ${block?.reason || "no reading yet"}` };
  return { state: "NOT_SENT", text: `Not sent: ${block?.reason || `no poll ran inside ${hh(cfg.windowStartMins)}–${hh(cfg.windowEndMins)}`}` };
}

/** Reads the state describeCarryAutomation needs (store adapter with get + lrange). Never throws. */
export async function readCarryAutomation({ store, env = process.env, nowMins, date }) {
  const cfg = getCarryConfig(env);
  if (!cfg.enabled || !store) return describeCarryAutomation({ cfg, nowMins, date });
  const safe = async (fn) => { try { return await fn(); } catch (e) { return null; } };
  const [claim, active, block, hist] = await Promise.all([
    safe(() => store.get(carryClaimKey(date))),
    safe(() => store.get(CARRY_ACTIVE_KEY)),
    safe(() => store.get(carryBlockKey(date))),
    safe(() => (store.lrange ? store.lrange(CARRY_HISTORY_KEY, 0, 0) : null)),
  ]);
  return describeCarryAutomation({ cfg, nowMins, date, claim, active, block, lastHistory: Array.isArray(hist) ? hist[0] || null : null });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Store adapters
// ─────────────────────────────────────────────────────────────────────────────

const enc = (v) => (typeof v === "string" ? v : JSON.stringify(v));
const dec = (v) => {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch (e) { return v; }
};

/** Adapter over an @upstash/redis-style client (get/set(opts)/del/lpush/ltrim). */
export function storeFromClient(redis) {
  if (!redis) return null;
  return {
    get: async (k) => dec(await redis.get(k)),
    set: async (k, v, ttl) => (ttl ? redis.set(k, enc(v), { ex: ttl }) : redis.set(k, enc(v))),
    setNx: async (k, v, ttl) => (await redis.set(k, enc(v), ttl ? { nx: true, ex: ttl } : { nx: true })) === "OK",
    del: async (k) => redis.del(k),
    lpush: async (k, v) => redis.lpush(k, enc(v)),
    ltrim: async (k, a, b) => redis.ltrim(k, a, b),
    lrange: async (k, a, b) => ((await redis.lrange(k, a, b)) || []).map(dec),
  };
}

/** Adapter over an Upstash REST command function: cmd(["GET", k]) -> result (throws on error). */
export function storeFromCommand(cmd) {
  return {
    get: async (k) => dec(await cmd(["GET", k])),
    set: async (k, v, ttl) => cmd(ttl ? ["SET", k, enc(v), "EX", String(ttl)] : ["SET", k, enc(v)]),
    setNx: async (k, v, ttl) => (await cmd(ttl ? ["SET", k, enc(v), "NX", "EX", String(ttl)] : ["SET", k, enc(v), "NX"])) === "OK",
    del: async (k) => cmd(["DEL", k]),
    lpush: async (k, v) => cmd(["LPUSH", k, enc(v)]),
    ltrim: async (k, a, b) => cmd(["LTRIM", k, String(a), String(b)]),
    lrange: async (k, a, b) => ((await cmd(["LRANGE", k, String(a), String(b)])) || []).map(dec),
  };
}
