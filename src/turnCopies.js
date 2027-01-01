/**
 * Copies of the Turn Tracker's Telegram alerts (LIKELY TURN and CONFIRMED: src/turnTracker.js dispatchTurnAlert) for people
 * besides the owner, and of nothing else: this list is read only where that alert goes out (api/nifty-oi.js). A copy is sent
 * after Telegram accepted the owner's own message: the same text, without buttons, once.
 *
 * TURN_ALERT_COPY_CHAT_IDS: both alerts. TURN_LIKELY_COPY_CHAT_IDS: LIKELY TURN only. Numeric Telegram chat ids, separated by commas. They are personal data: they belong in the
 * environment (Vercel), never in this public repository, and in no log. Telegram delivers only to somebody who has pressed
 * Start in the bot. To take somebody off the list, change the variable and redeploy.
 */
export const MAX_TURN_COPIES = 5;

export function turnCopyChatIds(stage, env = process.env) {
  const owner = String(env?.TELEGRAM_CHAT_ID ?? "").trim();
  const lists = [env?.TURN_ALERT_COPY_CHAT_IDS, stage === "LIKELY_TURN" ? env?.TURN_LIKELY_COPY_CHAT_IDS : ""];
  const ids = lists.map((x) => x ?? "").join(",").split(/[\s,;]+/).filter((id) => /^-?\d{4,20}$/.test(id) && id !== owner);
  return [...new Set(ids)].slice(0, MAX_TURN_COPIES);
}

/** Sends `text` to all of them at the same time; how many Telegram accepted. Never throws. */
export async function sendTurnCopies({ text, ids, send }) {
  const accepted = (await Promise.all(ids.map(async (chatId) => {
    try {
      return await send(text, { chatId, timeoutMs: 2000 });
    } catch (e) {
      return false;
    }
  }))).filter(Boolean).length;
  if (accepted < ids.length) console.error(`Turn Tracker copy: ${ids.length - accepted} of ${ids.length} not accepted by Telegram (has the person pressed Start in the bot?)`);
  return accepted;
}
