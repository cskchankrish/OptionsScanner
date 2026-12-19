/**
 * GET /api/scorecard
 *   ?date=YYYY-MM-DD   one day in full detail (finalises the day lazily and idempotently when the
 *                      session is over and nothing finalised it at 15:38). A date with no session
 *                      (closed weekend day, or no ticks and no events) returns 200 { noSession: true }
 *                      and is never written or sent to Telegram.
 *   ?date=…&timeline=1 (authenticated) the raw per-minute timeline (Redis keeps it 14 days)
 *   ?days=30           rolling aggregate per section (1–180), Wilson 95% intervals, "too few to judge"
 *   &format=csv        CSV of either
 *   POST {action:"outside_trade", date, trade:{direction, entryTime, exitTime?, pnlInr, instrument?, note?}}
 *        (authenticated) — logs a trade taken outside the system for the override-cost tracker;
 *        {action:"outside_trade_delete", date, id} removes one.
 *   POST {action:"backfill", day:{...}} (authenticated) — writes one prepared backfilled day document
 *                      (produced by scripts/backfill-scorecard.mjs). Never automatic.
 *
 * Public: panel statistics and events. Authenticated (webhook secret): also rupee trade results and
 * the settings snapshot. Measurement only — no NSE call, no decision touched.
 */
import { authorizeRequest, extractRequestSecret } from "../src/webhookAuth.js";
import { computeDataQuality } from "../src/dataQuality.js";
import {
  keys, finaliseDay, aggregate, publicDayView, withRemeasuredPlanDoc, dayToCsv, aggregateToCsv, istOf, timelineKeysFor,
  scStoreFromCommand, measureEvent, compactSeries, finalEodEvent, getScorecardConfig, SC_CLOSE_MEASURE_MINS, SC_TTL_SEC,
  isEmptyDayDoc, isSessionDayDoc, NO_SESSION_REASON_WEEKEND, NO_SESSION_REASON_EMPTY,
} from "../src/scorecard.js";
import { getSessionKindForDate } from "../src/marketCalendar.js";
import { withCorrectedEodOutcome } from "../src/scorecardBaseline.js";
import { fnoCloseMinsFor } from "../src/sessionClock.js";
import { planKeys } from "../src/planDocShadow.js";
import { evaluateDayExitRules, aggregateExitRules } from "../src/exitRuleShadow.js";
import { evaluateDayHolds, aggregateHolds } from "../src/holdShadow.js";
import { buildCandidatePaper } from "../src/candidatePaper.js";
import { evaluateDayOverrides, aggregateOverrides, normaliseOutsideTrade } from "../src/overrideCost.js";

async function defaultDeps() {
  const { redisRestCommand, scorecardSettings } = await import("./nifty-oi.js");
  const { sendTelegramText } = await import("./tv-webhook.js");
  const store = scStoreFromCommand(redisRestCommand);
  return {
    now: () => Date.now(),
    store,
    // The day's per-minute hash first, the old whole-array keys as fallback (src/timelineStore.js).
    getTimeline: async (date) => {
      const { readDayTimeline, timelineStoreMode } = await import("../src/timelineStore.js");
      return readDayTimeline(redisRestCommand, date, { legacyKeys: timelineKeysFor(date), mode: timelineStoreMode() });
    },
    settings: () => scorecardSettings(),
    send: sendTelegramText,
  };
}

const isoOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));

function shiftDate(iso, days) {
  const t = Date.parse(`${iso}T00:00:00Z`) + days * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

export function createScorecardHandler(overrides = {}) {
  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "OPTIONS") return res.status(200).end();
    let body = null;
    try { body = typeof req.body === "string" ? JSON.parse(req.body) : req.body; } catch (e) { body = null; }
    const presented = extractRequestSecret(req, body) !== null;
    const auth = presented ? authorizeRequest(req, body) : { ok: false };
    if (presented && !auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });
    const authed = auth.ok === true;
    const deps = { ...(await defaultDeps()), ...overrides };
    const store = deps.store;
    const nowMs = deps.now();
    const today = istOf(nowMs);

    if (req.method === "POST") {
      if (!authed) return res.status(401).json({ ok: false, error: "Unauthorized" });
      if (body?.action === "outside_trade" || body?.action === "outside_trade_delete") {
        if (!isoOk(body.date)) return res.status(400).json({ ok: false, error: "date must be YYYY-MM-DD" });
        const got = await store.get(keys.outside(body.date));
        const list = Array.isArray(got) ? got : [];
        if (body.action === "outside_trade_delete") {
          const next = list.filter((x) => x.id !== String(body.id || ""));
          await store.set(keys.outside(body.date), next, SC_TTL_SEC);
          return res.status(200).json({ ok: true, removed: list.length - next.length, trades: next });
        }
        const n = normaliseOutsideTrade(body.trade);
        if (!n.ok) return res.status(400).json({ ok: false, error: n.error });
        const next = [...list.filter((x) => x.id !== n.trade.id), n.trade].slice(-20);
        await store.set(keys.outside(body.date), next, SC_TTL_SEC);
        return res.status(200).json({ ok: true, logged: n.trade, trades: next });
      }
      if (body?.action !== "backfill" || !body.day || !isoOk(body.day.date) || body.day.backfilled !== true) {
        return res.status(400).json({ ok: false, error: "expected { action: 'backfill', day: <document with backfilled: true> }" });
      }
      const existing = await store.get(keys.day(body.day.date));
      if (existing && !existing.backfilled && !body.overwrite) {
        return res.status(409).json({ ok: false, error: "a live-recorded day exists for this date; not overwritten" });
      }
      await store.set(keys.day(body.day.date), body.day, SC_TTL_SEC);
      return res.status(200).json({ ok: true, written: body.day.date });
    }
    if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method Not Allowed" });
    const csv = String(req.query?.format || "") === "csv";

    // ── one day ──
    if (req.query?.date !== undefined) {
      const date = String(req.query.date);
      if (!isoOk(date)) return res.status(400).json({ ok: false, error: "date must be YYYY-MM-DD" });
      // Authenticated: the raw per-minute timeline (kept 14 days in Redis) for the cloud archive.
      if (req.query?.timeline === "1") {
        if (!authed) return res.status(401).json({ ok: false, error: "Unauthorized" });
        let timeline = [];
        try { timeline = (await deps.getTimeline(date)) || []; } catch (e) { timeline = []; }
        return res.status(200).json({ ok: true, date, points: timeline.length, timeline });
      }
      // No session on this date (closed weekend day, or nothing was ever recorded): a clear,
      // non-persisted answer instead of a fabricated 0% day; nothing written, no Telegram.
      const noSession = (reason) => {
        if (csv) {
          res.setHeader("Content-Type", "text/csv");
          return res.status(200).send(dayToCsv({ date, events: [] }, { authed }));
        }
        return res.status(200).json({ ok: true, authenticated: authed, date, noSession: true, persisted: false, reason, events: [], outcomes: {}, eodFinal: null, eodOutcome: null, dataQuality: null, seriesPoints: 0 });
      };
      if (getSessionKindForDate(date) === "CLOSED") return noSession(NO_SESSION_REASON_WEEKEND);
      let doc = await store.get(keys.day(date));
      if (doc && isEmptyDayDoc(doc)) return noSession(NO_SESSION_REASON_EMPTY);
      const over = date < today.date || (date === today.date && today.minutes >= SC_CLOSE_MEASURE_MINS);
      if (!doc?.finalisedAt && over) {
        const r = await finaliseDay({
          store, date,
          deps: {
            getTimeline: deps.getTimeline,
            computeDataQuality: (tl) => computeDataQuality({ timeline: tl, nowMins: fnoCloseMinsFor(date), isSunday: false, isLive: false, isoDate: date }),
            settings: deps.settings(),
            send: deps.send,
            now: deps.now,
          },
        });
        if (r.status === "NO_SESSION") return noSession(r.reason || NO_SESSION_REASON_EMPTY);
        doc = r.doc || doc;
      }
      if (!doc) {
        // Today, still live: provisional outcomes on the timeline so far.
        const events = ((await store.lrange(keys.events(date), 0, -1)) || []).filter((e) => e && e.id);
        const state = await store.get(keys.state(date));
        const timeline = await deps.getTimeline(date);
        const series = compactSeries(timeline);
        const cfg = getScorecardConfig();
        doc = {
          v: 1, date, provisional: true, finalisedAt: null, events, series,
          outcomes: Object.fromEntries(events.map((e) => [e.id, measureEvent(e, series, cfg)])),
          eodFinal: finalEodEvent(state), eodOutcome: null,
          dataQuality: timeline.length ? (() => { const { _gapMins, ...dq } = computeDataQuality({ timeline, nowMins: today.minutes, isLive: true, isoDate: today.date }); return dq; })() : null,
        };
      }
      // PLAN_DOC outcomes are re-measured from the document's own series on read (no write).
      // EOD outcomes measured on a closed date are corrected on read for every viewer (12-Dec-2026).
      const view = authed ? withCorrectedEodOutcome(withRemeasuredPlanDoc(doc)) : publicDayView(doc);
      if (csv) {
        res.setHeader("Content-Type", "text/csv");
        return res.status(200).send(dayToCsv(view, { authed }));
      }
      const { series, flowPath, ...light } = view;
      // Read-only: the stored plan-document snapshot (raw text verbatim) for this date, if any.
      let planDoc = null;
      try {
        const snap = await store.get(planKeys.snap(date));
        if (snap && typeof snap === "object" && snap.raw) planDoc = { fetchedAt: snap.fetchedAt ?? null, source: snap.source ?? null, late: Boolean(snap.late), raw: snap.raw, parsed: snap.parsed ?? null };
      } catch (e) {
        planDoc = null;
      }
      // Exit-rule shadow: every position of the day replayed under rules A–E (measurement only).
      const exitRules = evaluateDayExitRules(view);
      // Hold shadow: signals that waited for PCR or the longs to ease (measurement only).
      const holds = evaluateDayHolds(view);
      // Candidate paper ledger (shadow): confirmed candidates traded as if real under the Algo's rules.
      let candidatePaper = null;
      try { candidatePaper = buildCandidatePaper([view]); } catch (e) { candidatePaper = null; }
      let outside = [];
      try { outside = (await store.get(keys.outside(date))) || []; } catch (e) { outside = []; }
      let overrides = null;
      try { overrides = evaluateDayOverrides(authed ? doc : view, Array.isArray(outside) ? outside : [], { authed }); } catch (e) { overrides = null; }
      return res.status(200).json({ ok: true, authenticated: authed, ...light, exitRules, holds, candidatePaper, overrides, seriesPoints: series?.m?.length ?? null, ...(req.query?.series === "1" ? { series, flowPath: flowPath ?? null } : {}), ...(planDoc ? { planDoc } : {}) });
    }

    // ── rolling aggregate ──
    const n = Math.max(1, Math.min(180, Math.round(Number(req.query?.days) || 30)));
    const dates = [];
    for (let i = 0; i < n; i++) dates.push(shiftDate(today.date, -i));
    let docs = [];
    try {
      // Stored documents that measured nothing (zero ticks and zero events, e.g. the lazily
      // finalised weekend days) or dated on a closed weekend day are not sessions.
      docs = (await store.mget(dates.map((d) => keys.day(d)))).filter((d) => d && d.date && isSessionDayDoc(d));
    } catch (e) {
      docs = [];
    }
    const agg = aggregate(docs, { minSample: getScorecardConfig().minSample, includeTrades: authed });
    agg.days = n;
    agg.exitRules = aggregateExitRules(docs); // shadow: rules A–E replayed on every position
    agg.holds = aggregateHolds(docs); // shadow: hold a signal until PCR / the longs ease
    // Candidate paper ledger (shadow): the go-live record is the WHOLE stored history (180 days,
    // the scorecard TTL), not the window chosen in the dropdown (review 23-Nov-2026).
    try {
      let ledgerDocs = docs;
      if (n < 180) {
        const all = [];
        for (let i = 0; i < 180; i++) all.push(shiftDate(today.date, -i));
        ledgerDocs = (await store.mget(all.map((d) => keys.day(d)))).filter((d) => d && d.date && isSessionDayDoc(d));
      }
      agg.candidatePaper = buildCandidatePaper(ledgerDocs);
    } catch (e) {
      agg.candidatePaper = null;
    }
    try {
      const outs = await store.mget(docs.map((d) => keys.outside(d.date)));
      agg.overrides = aggregateOverrides(docs.map((d, i) => evaluateDayOverrides(d, Array.isArray(outs?.[i]) ? outs[i] : [], { authed })));
    } catch (e) {
      agg.overrides = null;
    }
    agg.datesWithData = docs.map((d) => ({ date: d.date, backfilled: Boolean(d.backfilled), coveragePct: d.dataQuality?.coveragePct ?? null }));
    if (csv) {
      res.setHeader("Content-Type", "text/csv");
      return res.status(200).send(aggregateToCsv(agg));
    }
    return res.status(200).json({ ok: true, authenticated: authed, ...agg });
  };
}

export default createScorecardHandler();
