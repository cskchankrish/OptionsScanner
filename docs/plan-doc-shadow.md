# Evening plan (Claude Duet) — shadow measurement

The dashboard shows a plan kept in a Google Doc (`api/argon.js`). Claude Duet rewrites it every evening
for the next session and writes the weekly astro grid; Gemini wrote it until 21-Dec-2026. It mixes
ordinary price levels with astrological timing. Before anything of it is allowed near a decision, its
daily half-day calls are **measured**. This feature is measurement only:

- it feeds **no** decision, order, veto, EOD score, carry decision or Telegram message;
- it sends no Telegram (the `PLAN_DOC` section is filtered out of the daily scorecard message);
- a failure anywhere in it never changes a poll's status code or body (beyond one informational field).

Code: `src/planDocShadow.js` (parsing, snapshot, measurement, orchestration), `api/poll.js` (when),
`src/scorecard.js` (`PLAN_DOC` section), `src/planScoreRows.js` (who writes the plan, the start date and
every label), `src/ScorecardView.jsx` (display).

## What the scorecard counts (since 22-Dec-2026)

**Start date.** 22-Dec-2026 is the first session whose plan was wholly Claude Duet's (`PLAN_WRITER_START`).
The 21-Dec snapshot still held Gemini's market text, so it belongs to the old plan. Plans before the start
date are shown as one closed line and are never added to the rows above it. The section key (`PLAN_DOC`),
event ids and Redis keys are unchanged.

**The call.** Unchanged: on futures, from the start of the half to its end, BULLISH needs a rise of 0.15% or
more, BEARISH a fall of 0.15% or more, RANGE anything between. NO CALL and unreadable calls are not scored.
Details under "Hit rule" below. The plan uses the same ±0.15% test in its own score table, but on Nifty spot,
from the official open and to the official close, so the two can differ on a close call. The plan names this
scorecard as the official record. For 22–24 Dec both give the same six answers.

**What a hit rate is compared with.** The plan splits its odds three ways (up, down, flat), so an ordinary call
carries about 40%, not 50%. Every row therefore has `stated`: the average odds the plan gave for the calls
that were measured, and `edgePp`, the hit rate minus that average. An edge near 0 means the plan is
honest about its odds, not that it can tell direction.

**Stated range.** Each half also names a move it should stay inside, with a claim, e.g. "1st half likely within
±0.49% of the open (held 70% out of sample)". `statedRangeOf` (src/planDocV2.js) reads it from that half's own
cells. `byRange` asks whether the half *ended* inside it and compares the result with the claim. It is asked
for a NO CALL too, and it never changes the call's hit.
- **On Nifty spot, unlike the call**, because the plan words it that way ("of the open", "of the 12:30 price").
  The first half starts from the official open, which finalisation keeps on the day document (`spotOpen`, from
  the index quote at the close); a day without it uses the first spot tick, and the day table says which. The
  second half starts from the 12:30 spot price and ends at the 15:30 price, not at the official close.
- Why not futures: over the 22 sessions to 24 Dec, futures gave a different answer from spot in 4 of 22 first
  halves and 4 of 22 second halves.
- The plan's "close likely within ± points" is not scored.
- The plans of 22, 23 and 24 Dec stated ±0.49% (70%) and ±0.37% (64%), but those days were stored before the
  range was read. The six ranges and three official opens are filled in on read (`PLAN_RANGE_BACKFILL`,
  `PLAN_OPEN_BACKFILL`); nothing is written.
- Day CSV columns: `plan_range_pct`, `plan_range_held`, `plan_range_spot_move_pct`.

**Rows.** Final calls by half and by direction (Bullish and Bearish are both always shown), by stated
probability (under 45%, 45–54%, 55% or more, not stated), the stated range by half, the market side, and the
weekly astro calls by lock status. Dropped: conviction, agreement, the separate FINAL row and the ten
probability rows per side, which this plan leaves empty or which repeat another row.

**Weekly astro.** A call counts only when it matches the grid row first seen before an open (see "Weekly Astro
Lock"). The grid of 22–24 Dec was rewritten during the session of Mon 21 Dec, after the 09:00 sighting, so
those six calls are listed as not counted. For a week to count, its grid must be final before the week's
first pre-open check (from 08:45 on its first session) and must not be edited afterwards.

**First three days (22–24 Dec), as an example of reading it:** 2 of 6 calls right (33%, against 38.7% stated);
3 of 6 ranges held (first half 1 of 3 against a claimed 70%, second half 2 of 3 against 64%); no astro call
counted. Six calls prove nothing. The plan also said the same thing each day: first half BEARISH about 40%,
second half RANGE 37%. By its own figures those are simply the usual odds (2024–26: first half down 40%, up
32%, flat 28%; second half flat 37%, down 32%, up 31%). While that lasts, its direction rows cannot show an
edge, and the stated ranges are the part worth watching.

## What is snapshotted, and when

QStash calls `/api/poll` every minute from 08:30 IST on weekdays; before 09:15 it answers `MARKET_CLOSED`.

1. **Pre-open snapshot** (`MARKET_CLOSED` branch). On a weekday session day (src/marketCalendar.js,
   Muhurat weekends excluded) between `PLAN_DOC_SNAPSHOT_START` (default 08:45) and 09:14 IST:
   - claim `nifty:plan:snap_lock:<date>` (SET NX, 20 h);
   - fetch the Google Doc live (`fetchArgonSessionsLive`, capped at 8 s), parse it with `parseArgonDoc`;
   - pick today's entry with `findSessionForDate` — exact `date` ("16 Nov") **and** weekday; never the
     closest day; a document from another week gives no entry;
   - store `nifty:plan:snap:<date>` (SET NX, 400 days).
   If the fetch fails or the document has no entry for today, the lock is released and the next pre-open
   poll retries. The response gets `planSnapshot: "TAKEN" | "RETRY" | "NO_ENTRY" | "TIMEOUT"` only on the
   poll that did the work.
2. **First live poll** (after the refresh, heartbeat, watchdog and bookkeeping of a `LIVE_POLL_SUCCESS`):
   claim `nifty:plan:events_lock:<date>` (SET NX, 20 h), read the snapshot and append one scorecard event
   per parsed call with `recordEvent`. Response field `planEvents: "RECORDED" | "NO_ENTRY" | "TIMEOUT"`
   on that poll only. Skipped (left to the next poll, lock not claimed) when less than 0.5 s of the
   poll's 14 s budget is left; capped at 3 s.

Events are appended only at the first **live** poll, so an exchange holiday with a snapshot but no
session never gets a scorecard day document.

**Later edits to the Google Doc are ignored**: only the snapshot is scored.

### Late snapshots

If no pre-open snapshot exists at the first live poll (QStash down, Google unreachable), a snapshot is
built from the dashboard's Redis cache of the document (`argon_live_sessions_v2`, no network call),
stored with `late: true`, `source: "redis_cache"` and `cacheUpdatedAt`. That cache may have been
refreshed after the open, so late events carry `data.late = true` and the aggregate counts them
(`late`); exclude them when judging the document strictly.

## Parsing a session

`parsePlanCalls(session)` reads only the **stance** (for the calls) and the **forecast** (for the
windows).

- Conviction: `(Conviction: HIGHEST|HIGH|MEDIUM|LOW)`, else `null`.
- The stance text before `(Conviction:` is split on `·`. A phrase tagged `1ST-HALF` / `FIRST HALF` or
  `2ND-HALF` / `SECOND HALF` maps to that half. With no tag anywhere: two phrases → FIRST and SECOND by
  position; one phrase (or three or more, joined) → FULL. When some phrases are tagged, an untagged
  phrase continues the preceding tagged one (and is classified together with it).
- Keyword families (case-insensitive, matched at the start of a word, so `BOUNCE` also matches
  `BOUNCES` and `FALL` also matches `FALLBACK`); exported as constants:
  - bullish `PLAN_BULLISH_KEYWORDS`: BOUNCE, RALLY, RALLIES, RECOVER, STABILI, TURN SETUP, BREAKOUT, BUY,
    UPSIDE, REVERSAL UP, UPTREND
  - bearish `PLAN_BEARISH_KEYWORDS`: REJECT, SELL-OFF, SELLOFF, SELL, FLUSH, BREAKDOWN, DOWNSIDE, STRESS,
    FALL, TEST OF S&lt;digit&gt;, CRASH, DOWNTREND
  - range `PLAN_RANGE_KEYWORDS`: PINNING, PINNED, TWO-WAY, TWO WAY, RANGE, CHOP, WHIPSAW, SIDEWAYS,
    CONSOLIDAT
- **UNPARSED rule (never guess)**: a phrase containing `TRAP`, a phrase matching more than one family,
  or a phrase matching none is `UNPARSED`, with the reason. UNPARSED calls are recorded but not scored.

The week of 16 Nov 2026 parses as:

| Day | First half | Second half | Conviction |
|---|---|---|---|
| Mon 16 | BOUNCE TO SUPPLY → BULLISH, 09:15–12:00 | VYATIPATA REJECTION → BEARISH, 12:30–15:30 | HIGH |
| Tue 17 | TWO-WAY EXPIRY PINNING → RANGE, 09:15–13:00 | LATE RAHU KAAL WHIPSAW → RANGE, 13:00–15:30 | HIGH |
| Wed 18 | TRAP BOUNCE → UNPARSED, 09:15–12:05 | SUN-JUPITER SQUARE SELL-OFF → BEARISH, 12:06–15:30 | HIGHEST |
| Thu 19 | PEAK STRESS WINDOW → BEARISH, 09:15–13:15 | TEST OF S1 / DOWNSIDE FALLBACK → BEARISH, 13:31–15:30 | HIGHEST |
| Fri 20 | FINAL FLUSH/TEST → BEARISH, 09:15–12:15 | STABILIZATION & TURN SETUP → BULLISH, 13:00–15:30 | HIGH |

### Windows

`1st Half (HH:MM–HH:MM IST)` and `2nd Half (…)` are read from the forecast (`–`, `-` or `—`),
clamped to 09:15–15:30. Missing or unusable → defaults FIRST 09:15–12:00, SECOND 12:30–15:30.
FULL is always 09:15–15:30.

### Calibrated format (since 29-Nov-2026)

The document is rewritten every evening with ONE next-session plan: a
`Next Session Plan — Monday, Nov 30, 2026` heading and a table with one row per half
(`1st Half (09:15–12:30 IST)`, `2nd Half (12:30–15:30 IST)`) and three cells — `MARKET_BIAS` (no
astrology), `ASTRO_BIAS` (no market data) and `FINAL` — each starting with `BULLISH`, `BEARISH`,
`RANGE [low–high]` or `NO CALL`, then the stated probability, e.g. `BEARISH (65%) — Reasons: …`.

`src/planDocV2.js` (`parseCalibratedPlan`) reads it; `api/argon.js` tries it first and only falls
back to the weekly-table parser above when the heading is absent. The endpoint accepts this single
session (the old format still needs four weekdays). Only the text before `Weekly Overview Appendix`,
`Tab 2:` or the archive is read, so archived weekly tables are never picked up. Column order is taken
from the header cells; the window comes from the row label (clamped, else the defaults above).

Nothing is guessed: a cell that does not start with one of the four call words is `UNPARSED`, and a
half whose row is missing, short or duplicated is still emitted (`UNPARSED` or with a `note`), so a
format slip shows up in the scorecard instead of vanishing. Column order is read once, from the
header cells before the first row; blank cells keep their column; bold markers are ignored. A
document whose heading is there but whose table gives no readable FINAL call (mid-edit, not pasted
yet, export changed) is treated as no plan: the endpoint keeps its last good cache and the pre-open
snapshot retries rather than freezing an all-UNPARSED day. A missing probability is flagged in the
call's reason and listed under `byProbability.NOT_STATED`. The dashboard badges the plan from its
own date: TODAY, NEXT (e.g. Monday's plan on Friday evening) or STALE (not rewritten yet).

Scoring: the event is the FINAL call, measured with the hit rule below; `NO CALL` is `NOT_SCORED`.
The MARKET and ASTRO calls of the same half ride in `data.tracks` and are scored on the same window
and the same outcome (`outcome.tracks`) — ASTRO is scored even when FINAL is NO CALL. In the aggregate
the MARKET side is `byTrack.MARKET` and the ASTRO side is `byAstroLock`. A RANGE call's stated band is
informational (`bandCheck`: spot at the window's last tick inside it);
the hit stays the ±0.15% FLAT rule so every document is judged the same way. Per-astro-factor tallies
are not parsed (free text); they stay in the document itself.

### Weekly Astro Lock (since 1-Dec-2026)

The weekly astro update writes a `Locked Astro Grid — Week N (written <date>; …)` table in the Weekly Overview
Appendix: one row per trading day and half (`Wednesday, Dec 2 — 1st Half (09:15–12:30 IST)`) with
the astro call, written blind to that week's prices. Each nightly run must copy the next session's
two rows verbatim into the ASTRO_BIAS column.

- `parseAstroGrid` (src/planDocV2.js) reads every grid in the document; a date+half written twice
  with different calls is a conflict (the first row is kept). The session carries `isoDate`,
  `astroGrid` (rows without their text) and, per half, `astroLock` (does the cell repeat the row in
  THIS document — shown on the dashboard as "🔒 locked" or "⚠ differs from locked grid").
- The document alone cannot prove the lock: its writer could rewrite Thursday's row on Wednesday night.
  `recordAstroLocks` (src/planDocShadow.js) therefore stores every grid row for today or later the
  FIRST time a pre-open snapshot sees it (`nifty:plan:astro_lock:<date>:<half>`, set-if-absent, 400
  days) and compares the day's ASTRO cell with that first-seen row. The result is
  `snapshot.astroLock`, copied to each event as `data.astroLock`:
  - `LOCKED` (counted): the cell repeats the first-seen row, and the row was seen at an EARLIER
    pre-open (`verified: true`), or the day is the first session after the grid's written date
    (Sunday → Monday; nothing could have seen it earlier, `verified: false`).
  - `LATE_ROW`: the row was first seen on its own day and is not the first session after its written
    date (or it has none) — it may have been added after earlier prices.
  - `CHANGED`: the cell differs from the first-seen row.
  - `NOT_IN_GRID`: a grid exists but has no row for that half.
  - `NO_GRID`: no grid at all — counted only before `ASTRO_LOCK_START` (2-Dec-2026, the nightly era).
  - `UNKNOWN`: the store failed — fail closed. One row's write failure never skips the others.
- Grid parsing: the heading must start a line; the grid ends at the next section or table (mechanical
  log, model tally, archive, Tab 2); a "BULLISH / BEARISH / …" log cell is never a grid call; row
  labels and the written date accept ordinals and day-first dates; a year-less row takes its year from
  the written date, else the plan's date, across the Dec/Jan boundary.
- Scoring: an ASTRO call that is not counted is still measured, but its track status is `UNLOCKED`, so
  it never counts. `byAstroLock` splits ASTRO calls by lock status: `LOCKED` is the clean blind test and
  the only one that counts; a call with no lock record is `UNKNOWN` and does not count.
- Dashboard (2-Dec-2026): the plan card shows the whole grid as **🪐 Weekly Astro Forecast** under
  Sectors Guidance (`src/WeeklyAstroGrid.jsx`, rows from `weeklyAstroDays`): one row per day with both
  halves, today highlighted, past days dimmed, and each row's reasons behind "Why". Grid entries on the
  session carry a `reason` (the cell text after the call, up to 260 characters) for this view only; the
  lock record never stores it. Sectors Guidance is hidden when the plan has none (the calibrated format).

## Hit rule

On NIFTY futures (the scorecard's compact series): reference = the first tick at/after the window start
(within 5 minutes), end = the last tick at/before the window end (within 5 minutes); otherwise
`UNMEASURABLE` with the reason. `movePct = (end − ref) / ref × 100`; outcome `UP` if ≥ +band, `DOWN`
if ≤ −band, else `FLAT`; band `PLAN_DOC_BAND_PCT` (default 0.15%).

**Carry-over quotes at the open are never the reference.** NSE's feed often repeats the previous
session's futures quote, OI and cumulative volume on the first tick(s) of a session. `firstLiveIndex`
(src/sessionOpen.js) finds the first tick that belongs to today:
- *Volume reset (primary):* within the first 10 minutes of the series, a tick whose cumulative futures
  volume falls below half of an earlier tick's volume marks a reset; every tick before the last reset
  is carry-over and the reset tick is the first live tick.
- *Fallback when volume is missing:* a leading tick is carry-over only if its OI differs by more than
  1% **and** its futures price by more than 0.25% from the median of the next up-to-5 ticks within
  10 minutes (at least 3 needed), so a genuinely fast open is not discarded.

When a window starts before the first live tick, the reference is the first live tick, provided it is
at most 10 minutes after the window start (otherwise `UNMEASURABLE`); the outcome then carries
`refShifted: true` and `staleSkipped: n`. Windows that start later are unaffected.
Example, Mon 16 Nov 2026 first half (BULLISH, 09:15–12:00): 09:15 showed Friday's 25175 (volume
2,733,315), 09:16 the live 25275 (volume 68,835). Measured from 25175 the half was +0.389% UP (a false
hit); from 25275 it is −0.008% FLAT (a miss).

Stored day documents keep the outcome measured at finalisation. On read (day view, public and
authenticated, and the rolling aggregate) each `PLAN_DOC` event of a document that carries its series
is re-measured with the current rule; if the answer differs it replaces the stored one, marked
`remeasured: true` with `storedHit` / `storedRefPrice`. Nothing is written back and no other section
is re-measured.

Hit: BULLISH → UP, BEARISH → DOWN, RANGE → FLAT. UNPARSED → `NOT_SCORED` (the window move is still
recorded for the base rate).

## Reading the hit rate: the outcome mix

The `PLAN_DOC` section shows the hit rate by half and by call **and** the outcome mix:
how many measured windows went up, down or stayed flat. That mix is the base rate. A call type that is
right only as often as its outcome happens anyway has no edge — e.g. if 45% of windows are DOWN, a
BEARISH hit rate of 45% means the document adds nothing. Also mind the sample: two calls a day means 30
sessions ≈ 60 calls in total, split across three call types.

## Re-parsing from stored raw text

Each snapshot keeps `raw.stance`, `raw.forecast`, `raw.action`, `raw.sectors`, `raw.sessionTitle`
verbatim (`GET /api/scorecard?date=…` returns it as `planDoc`). To change the keyword lists or the
window rule later, re-run `parsePlanCalls(snapshot.raw)` on the stored snapshots and
`buildPlanEvents` + `measureEvent` against the stored day series; the scorecard event list itself is
not rewritten automatically.

## Settings and kill switch

| Env | Default | Meaning |
|---|---|---|
| `PLAN_DOC_SHADOW_ENABLED` | on | `false` / `0` / `off` stops both the snapshot and the events |
| `PLAN_DOC_BAND_PCT` | 0.15 | flat band for the outcome |
| `PLAN_DOC_SNAPSHOT_START` | 08:45 | first IST minute of the pre-open window (must be ≤ 09:14) |

All three are in the scorecard settings snapshot whitelist.
