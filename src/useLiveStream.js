/**
 * useLiveStream: the dashboard's live feed from the VM relay (phase 2).
 *
 * Off unless VITE_STREAM_URL is set at build time, so shipping this changes nothing until the VM
 * side is deployed. When on and `enabled` (market live, near expiry view), it opens an EventSource,
 * rebuilds the GET /api/nifty-oi payload from the events (src/liveStreamCore.js) and hands it to
 * onPayload. If no message arrives for 45 s it reports "lost", closes the link and retries with
 * back-off; the caller turns its 60 s polling back on while the status is not "live".
 *
 * Returns { status: "off" | "idle" | "connecting" | "live" | "lost", lastPayloadAt, lastMessageAt }.
 * "off": no stream configured; "idle": configured but not enabled right now.
 */
import { useEffect, useRef, useState } from "react";
import {
  applyStreamMessage,
  createStreamState,
  isStreamStale,
  payloadFromState,
  retryDelayMs,
  streamUrlFrom,
  STREAM_STALE_MS,
} from "./liveStreamCore.js";

const ENV = (typeof import.meta !== "undefined" && import.meta.env) || {};
export const LIVE_STREAM_URL = streamUrlFrom(ENV.VITE_STREAM_URL, ENV.VITE_STREAM_KEY);

export function useLiveStream({ enabled, onPayload, url = LIVE_STREAM_URL, staleMs = STREAM_STALE_MS }) {
  const onPayloadRef = useRef(onPayload);
  onPayloadRef.current = onPayload;
  const [status, setStatus] = useState(url ? "idle" : "off");
  const [lastPayloadAt, setLastPayloadAt] = useState(null);
  const [lastMessageAt, setLastMessageAt] = useState(null);
  const active = Boolean(url && enabled && typeof window !== "undefined" && typeof window.EventSource === "function");

  useEffect(() => {
    if (!active) {
      setStatus(url ? "idle" : "off");
      return undefined;
    }
    let es = null;
    let state = createStreamState();
    let lastMsg = null;
    let attempt = 0;
    let retryTimer = null;
    let closed = false;

    const onMessage = (type) => (ev) => {
      lastMsg = Date.now();
      setLastMessageAt(lastMsg);
      attempt = 0;
      let data = null;
      try { data = JSON.parse(ev.data); } catch (e) { return; }
      const r = applyStreamMessage(state, type, data);
      state = r.state;
      if (r.changed) {
        const payload = payloadFromState(state);
        if (payload) {
          try { onPayloadRef.current?.(payload); } catch (e) { console.error("Live stream apply failed:", e); }
          setLastPayloadAt(Date.now());
        }
      }
      if (state.snapshot) setStatus("live");
    };

    const open = () => {
      if (closed) return;
      setStatus((s) => (s === "live" ? s : "connecting"));
      lastMsg = Date.now();           // give a new link the full stale window to say hello
      es = new window.EventSource(url);
      es.addEventListener("full", onMessage("full"));
      es.addEventListener("tick", onMessage("tick"));
      es.addEventListener("ping", onMessage("ping"));
      // EventSource retries by itself after an error; the stale check below decides when to give up.
    };

    const reopenLater = () => {
      if (es) { try { es.close(); } catch (e) { /* ignore */ } es = null; }
      setStatus("lost");
      const wait = retryDelayMs(attempt);
      attempt += 1;
      retryTimer = setTimeout(() => { retryTimer = null; open(); }, wait);
    };

    const check = setInterval(() => {
      if (closed || retryTimer) return;
      if (isStreamStale(lastMsg, Date.now(), staleMs)) reopenLater();
    }, 5000);

    open();
    return () => {
      closed = true;
      clearInterval(check);
      if (retryTimer) clearTimeout(retryTimer);
      if (es) { try { es.close(); } catch (e) { /* ignore */ } }
    };
  }, [active, url, staleMs]);

  return { status: active ? status : (url ? "idle" : "off"), lastPayloadAt, lastMessageAt };
}
