/**
 * GET /api/swing?days=30   Weekly Outlook (SHADOW — display and measurement only).
 *
 * Reads the last `days` (1–120, default 30) calendar dates of nifty:swing:day:<date>; a date with
 * no swing summary but with a scorecard day document gets a partial summary derived from the
 * scorecard series (computed here, never written). Returns the current outlook, compact day
 * summaries, the stored daily outlook snapshots measured against the sessions after them, and a
 * per-regime tally. Public and read-only: no writes, no NSE call, no Telegram. Closed weekend
 * dates are skipped. See docs/weekly-outlook.md.
 *
 * GET /api/swing?levels=1 returns only the past sessions' 15-minute bars and the saved paper trades for
 * the Swing levels card (src/swingLevels.js), and `saved` (last date, sessions and trades in the
 * after-close save) to check that save from outside. Read-only.
 *
 * GET /api/swing?pcr=1 returns the per-minute PCR (with Nifty spot) of recent sessions for the PCR vs
 * Nifty chart (src/pcrChart.js). Read-only.
 *
 * GET /api/swing?official=1 is the one exception: it also runs catchUpOfficialAlert, which sends
 * today's or yesterday's official close verdict to Telegram if its push-time alert never went out
 * (one NX claim per date, so it is sent once however often the dashboard reads it).
 */
import { swingKeys, getSwingConfig, loadSwingHistory, lastDates } from "../src/swingSummary.js";
import { computeWeeklyOutlook, computeOutlookSeries, evaluateOutlookOutcome, getOutlookConfig, REGIMES, OUTLOOK_HIT_RULES, OUTLOOK_HORIZON_RULE, OUTLOOK_VERSION } from "../src/weeklyOutlook.js";
import { istOf, keys as scKeys } from "../src/scorecard.js";
import { profileFromSeries } from "../src/volumeProfile.js";
import { getSessionKindForDate } from "../src/marketCalendar.js";
import { evaluateSetupOutcome, tallySetups, getSetupConfig } from "../src/outlookSetups.js";
import { readSwing, PAPER_FROM } from "../src/swingLevels.js";
import { OFFICIAL_KEYS, OFFICIAL_SEND_OPTS, catchUpOfficialAlert } from "../src/officialOi.js";
import { pcrChartDates, pcrDayFromDoc, PCR_FLOW_FROM } from "../src/pcrChart.js";
import { compactFlowPath } from "../src/holdShadow.js";

export const SWING_API_DEFAULT_DAYS = 30;
export const SWING_API_MAX_DAYS = 120;
export const SWING_LEVEL_DAYS = 45; // calendar days of sessions for the Swing levels card

async function defaultDeps() {
  const { redisRestCommand } = await import("./nifty-oi.js");
  const { scStoreFromCommand } = await import("../src/scorecard.js");
  const store = scStoreFromCommand(redisRestCommand);
  return {
    now: () => Date.now(),
    mget: (ks) => store.mget(ks),
    get: (k) => store.get(k),
    lrange: (k, a, b) => store.lrange(k, a, b),
    env: () => process.env,
    // Official close alert catch-up only (one SET NX per read; a send at most once per date).
    setNx: async (k, v, ttl) => (await import("./nifty-oi.js")).redisRestSetNx(k, v, ttl),
    del: async (k) => (await import("./nifty-oi.js")).redisRestCommand(["DEL", k]),
    sendText: async (t) => {
      const { sendTelegramText } = await import("./tv-webhook.js");
      return sendTelegramText(t, OFFICIAL_SEND_OPTS);
    },
  };
}

export function clampDays(raw) {
  const n = Math.round(Number(raw));
  if (raw === undefined || raw === null || raw === "" || !Number.isFinite(n)) return SWING_API_DEFAULT_DAYS;
  return Math.max(1, Math.min(SWING_API_MAX_DAYS, n));
}

const compactChain = (c) => (c ? { expiry: c.expiry, dte: c.dte, atm: c.atm, straddle: c.straddle, expectedRange: c.expectedRange, callWall: c.callWall, putWall: c.putWall, pcr: c.pcr } : null);

export function compactDay(d) {
  return {
    date: d.date,
    source: d.source || "capture",
    partial: Boolean(d.partial),
    coveragePct: d.coveragePct ?? null,
    spot: d.spot || null,
    fut: d.fut ? { open: d.fut.open, high: d.fut.high, low: d.fut.low, close: d.fut.close, oiClose: d.fut.oiClose, oiChangePct: d.fut.oiChangePct, expiry: d.fut.expiry ?? null, oiSource: d.fut.oiSource || "LIVE", oiCloseLive: d.fut.oiCloseLive ?? null } : null,
    chains: { near: compactChain(d.chains?.near), nextWeekly: compactChain(d.chains?.nextWeekly), monthly: compactChain(d.chains?.monthly), setup: compactChain(d.chains?.setup) },
    notes: Array.isArray(d.notes) ? d.notes : [],
  };
}

export function tallyOutcomes(pastOutlooks) {
  const byRegime = {};
  for (const r of REGIMES) if (r !== "INSUFFICIENT_DATA") byRegime[r] = { n: 0, hits: 0, pending: 0 };
  for (const p of pastOutlooks) {
    const b = byRegime[p.regime];
    if (!b) continue;
    if (p.outcome?.status === "PENDING") b.pending += 1;
    else if (p.outcome?.hit === true || p.outcome?.hit === false) {
      b.n += 1;
      if (p.outcome.hit) b.hits += 1;
    }
  }
  const total = Object.values(byRegime).reduce((a, b) => ({ n: a.n + b.n, hits: a.hits + b.hits, pending: a.pending + b.pending }), { n: 0, hits: 0, pending: 0 });
  return { byRegime, total };
}

export function createSwingHandler(overrides = {}) {
  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "OPTIONS") return res.status(200).end();
    if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method Not Allowed. Use GET." });
    const needDefaults = !overrides.mget || !overrides.now;
    const deps = { ...(needDefaults ? await defaultDeps() : {}), ...overrides };
    const env = typeof deps.env === "function" ? deps.env() : process.env;
    // ?official=1 → only the official end-of-day verdict (NSE bhavcopy, src/officialOi.js): one read.
    if (String(req.query?.official || "") === "1") {
      let official = null;
      try {
        official = ((await deps.mget([OFFICIAL_KEYS.verdict])) || [])[0] || null;
      } catch (e) {
        return res.status(200).json({ ok: false, official: null, error: "store unavailable" });
      }
      let alert = { status: "NOT_DUE" };
      if (official && typeof deps.setNx === "function" && typeof deps.sendText === "function") {
        const nowMs = deps.now();
        alert = await catchUpOfficialAlert(official, { todayIso: istOf(nowMs).date, nowMs, setNx: deps.setNx, del: deps.del, mget: deps.mget, sendText: deps.sendText });
      }
      return res.status(200).json({ ok: true, official, alert: alert.status });
    }
    // ?pcr=1 → the per-minute PCR path of recent sessions for the PCR vs Nifty chart (src/pcrChart.js):
    // past days from the day documents (PCR with spot), today from the live flow list (PCR only; the
    // page adds spot from its own timeline). Read-only.
    if (String(req.query?.pcr || "") === "1") {
      try {
        const today = istOf(deps.now()).date;
        const dates = pcrChartDates(today);
        const docs = dates.length ? (await deps.mget(dates.map(scKeys.day))) || [] : [];
        const days = {};
        dates.forEach((d, i) => { const p = pcrDayFromDoc(docs[i], d); if (p) days[d] = p; });
        if (dates[0] === today && !days[today] && typeof deps.lrange === "function") {
          const f = compactFlowPath(await deps.lrange(scKeys.flow(today), 0, -1));
          const keep = f.m.map((_, i) => i).filter((i) => f.r[i] !== null);
          if (keep.length) days[today] = { m: keep.map((i) => f.m[i]), s: null, r: keep.map((i) => f.r[i]) };
        }
        return res.status(200).json({ ok: true, from: PCR_FLOW_FROM, days });
      } catch (e) {
        return res.status(200).json({ ok: false, error: "store unavailable" });
      }
    }
    if (String(req.query?.levels || "") === "1") {
      try {
        const dates = lastDates(istOf(deps.now()).date, SWING_LEVEL_DAYS).filter((d) => getSessionKindForDate(d) === "WEEKDAY");
        const { days, closes, trades, watch, saved } = await readSwing({ get: deps.get, mget: deps.mget, dayKey: scKeys.day, officialKey: swingKeys.day, dates });
        return res.status(200).json({ ok: true, paperFrom: PAPER_FROM, saved, days, closes, trades, watch });
      } catch (e) {
        return res.status(200).json({ ok: false, error: "store unavailable" });
      }
    }
    const swingCfg = getSwingConfig(env);
    const n = clampDays(req.query?.days);
    const emptyTally = tallyOutcomes([]);
    if (!swingCfg.enabled) {
      return res.status(200).json({ ok: true, enabled: false, shadow: true, asOf: null, outlook: null, days: [], pastOutlooks: [], tally: emptyTally });
    }
    try {
      const today = istOf(deps.now()).date;
      const dates = lastDates(today, n).filter((d) => getSessionKindForDate(d) !== "CLOSED");
      // Recomputing an older snapshot needs the same history its capture saw (the lookback before its
      // date, SWING_OUTLOOK_LOOKBACK_DAYS = 21), even when it sits at the start of the requested
      // window (review 21-Nov-2026: ?days=7 recomputed on 1–7 days). Load that extra lead-in once;
      // it is used only for recomputes and never returned.
      const windowSet = new Set(dates);
      const poolDates = lastDates(today, n + swingCfg.lookbackDays).filter((d) => getSessionKindForDate(d) !== "CLOSED");
      const pool = await loadSwingHistory({ mget: deps.mget, dates: poolDates, includeOutlooks: true });
      const poolDays = pool.days;
      const days = poolDays.filter((d) => windowSet.has(d.date));
      const outlooks = pool.outlooks.filter((o) => windowSet.has(o.date));
      // Volume profiles for the invalidation ladder: summaries captured before 19-Nov-2026 carry
      // none, so derive them (on read, never written) from that day's scorecard minute series.
      const needVp = poolDays.filter((d) => !d.volProfile);
      if (needVp.length) {
        try {
          const docs = (await deps.mget(needVp.map((d) => scKeys.day(d.date)))) || [];
          needVp.forEach((d, i) => {
            const doc = docs[i];
            if (doc && doc.date === d.date && doc.series) d.volProfile = profileFromSeries(doc.series, { isoDate: d.date });
          });
        } catch (e) { /* ladder works without volume levels */ }
      }
      // Each session's outlook chained to the one before it (hysteresis), over the whole pool so the
      // first dates of the window inherit their state from the lead-in. Same lookback as the capture.
      const cfgSeries = getOutlookConfig(env);
      const series = computeOutlookSeries({ days: poolDays, config: cfgSeries, lookbackDays: swingCfg.lookbackDays });
      const seriesByDate = new Map(series.map((x) => [x.date, x.outlook]));
      const lastDate = days.length ? days[days.length - 1].date : null;
      const prevIdx = series.findIndex((x) => x.date === lastDate) - 1;
      const outlook = computeWeeklyOutlook({ days, config: cfgSeries, previous: prevIdx >= 0 ? series[prevIdx].outlook : null });
      const setupCfg = getSetupConfig(env);
      const outcomeOf = (o, date, k) => evaluateSetupOutcome({ setup: o.setups?.[k], asOf: o.asOf || date, laterDays: days, cfg: setupCfg });
      // Snapshots stored by an older outlook version are recomputed with the current rules from the
      // recorded days up to and including their own date only (no later data, so no hindsight).
      // Audit 21-Nov-2026: the v1 20-Nov snapshot (TREND_UP into a 1-session chain, tick lows)
      // contradicted the v2 outlook for the same date and would have been scored under v1 rules.
      const current = outlooks.map(({ date, outlook: stored }) => {
        const sv = Number(stored?.v);
        if (!(Number.isFinite(sv) && sv < OUTLOOK_VERSION)) return { date, outlook: stored, recomputed: false };
        // Same lookback as the capture, chained to the previous session (computeOutlookSeries).
        const o = seriesByDate.get(date);
        if (!o) return { date, outlook: stored, recomputed: false };
        return { date, outlook: o, recomputed: true, stored: { v: sv, regime: stored?.regime ?? null, confidence: stored?.confidence ?? null, headline: stored?.headline ?? null } };
      });
      const pastOutlooks = current.map(({ date, outlook: o, recomputed, stored }) => ({
        date,
        regime: o.regime,
        hysteresis: o.hysteresis ?? null,
        confidence: o.confidence ?? null,
        headline: o.headline ?? null,
        reference: o.reference ?? null,
        expectedRange: o.expectedRange ?? null,
        horizon: o.horizon ?? null,
        outcome: evaluateOutlookOutcome({ outlook: { ...o, asOf: o.asOf || date }, laterDays: days }),
        // v2 snapshots carry option setups (src/outlookSetups.js); older ones have none.
        setups: o.setups ? { call: o.setups.call || null, put: o.setups.put || null, setupExpiry: o.setups.setupExpiry || null } : null,
        setupOutcomes: o.setups ? { call: outcomeOf(o, date, "call"), put: outcomeOf(o, date, "put") } : null,
        recomputed,
        ...(recomputed ? { stored } : {}),
      }));
      return res.status(200).json({
        ok: true,
        enabled: true,
        shadow: true,
        note: "Shadow outlook: display and measurement only. No orders, no Telegram, not part of the scorecard sections.",
        asOf: outlook.asOf,
        daysRequested: n,
        outlook,
        days: days.map(compactDay),
        pastOutlooks,
        tally: { ...tallyOutcomes(pastOutlooks), setups: tallySetups(pastOutlooks) },
        rules: { hit: OUTLOOK_HIT_RULES, horizon: OUTLOOK_HORIZON_RULE },
      });
    } catch (e) {
      return res.status(200).json({ ok: false, enabled: true, error: String(e?.message || e), asOf: null, outlook: null, days: [], pastOutlooks: [], tally: emptyTally });
    }
  };
}

export default createSwingHandler();
