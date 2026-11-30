# Weekly Outlook (shadow)

A multi-day view of Nifty, for holds of up to a week: is it more likely to trend, range or break,
and which reference levels matter. It is **shadow only**:

- no orders, no Algo dispatch, no Telegram message;
- nothing in the live refresh, fusion, vetoes, EOD score, carry radar, webhook or scorecard reads it;
- it is not one of the scorecard sections.

Code: `src/swingSummary.js` (daily summary and capture), `src/weeklyOutlook.js` (outlook and
outcome measurement), `api/swing.js` (read-only API), `src/WeeklyOutlookCard.jsx` (card under the
EOD verdict card). Tests: `test/swingOutlook.test.js`.

## What is recorded each day, and when

Option-chain history cannot be backfilled, so recording starts with this release.

**When.** On weekday sessions, from 15:20 IST (`SWING_CAPTURE_START`) to 15:40 IST, a refresh of the
near expiry captures at most once every 300 s (`SWING_CAPTURE_EVERY_SEC`, Redis lock
`nifty:swing:capture_lock`, `SET NX EX`). Later captures overwrite earlier ones, so the last one
(about 15:35–15:40) stands. Not captured: Muhurat sessions, closed days, `?test=eod_alert`,
non-near-expiry refreshes, the TradingView webhook's pre-order refresh, or without Redis.

**Where it runs.** After the refresh has computed its payload and persisted (or started persisting)
the snapshot. On the poller (awaited persist) it is awaited inside the poll's deadline: the next
weekly and monthly chains are fetched only when at least 4.5 s (`SWING_MIN_BUDGET_MS`) remain, each
with a 3.5 s timeout (`SWING_FETCH_TIMEOUT_MS`), and the whole capture is cut off at
`min(5 s, deadline − 0.25 s)` (`SWING_MAX_CAPTURE_MS`, default 5000 ms, leaving the poll handler
time for its heartbeat, watchdog and bookkeeping inside Vercel's 15 s limit). On browser/cron refreshes it is not awaited.
Its errors are swallowed; it can never fail or change a refresh.

**What** (`nifty:swing:day:<YYYY-MM-DD>`, kept 400 days, `SWING_RETENTION_DAYS`):

- spot open/high/low/close from the real ticks (synthetic ticks excluded; spot high/low ignore the
  15:15–15:30 closing-auction freeze). When the day has at least 30 live ticks
  (`isLiveTick !== false`; `SWING_MIN_LIVE_TICKS`), spot and futures OHLC and OI open/close use the
  live ticks only, so gap-bridging (interpolated) ticks synced back by a browser cannot set a high
  or low (seen on 11-Nov 09:16–09:23). With fewer live ticks it falls back to all non-synthetic
  ticks and adds a note. The summary records `ticks`, `ticksUsed`, `nonLiveExcluded` and
  `liveOnly`;
- futures open/high/low/close, open interest at open and close, OI change %, volume. Futures
  open/high/low and OI-open use ticks from 09:17 onward (the first minutes can carry a stale
  previous-day quote);
- for the near weekly, next weekly and monthly chains: ATM strike, ATM straddle (CE + PE last
  price), expected range (spot ± straddle), top-3 call-OI and put-OI strikes, call wall / put wall
  (largest OI), PCR by OI, days to expiry, strike count. Equal expiries are not fetched twice; on
  expiry-day afternoons the next-expiry chain the refresh already fetched is reused. A failed fetch
  leaves that chain `null` with a note;
- the near expiry's intraday floor, roof, PCR, ΔPCR, total put/call writing;
- tick coverage %, a `partial` flag (no spot or futures ticks, no near chain, or coverage < 50%) and
  notes.

Each capture also stores the outlook computed at that moment at `nifty:swing:outlook:<date>` (same
retention); these snapshots are what the past-outlook record measures.

Days before recording started (11–13 Nov 2026) and any day without a swing summary but with a
scorecard day document get a **partial** summary derived from the scorecard series (spot and
futures OHLC and OI; no chains). It is computed when read and never written. The scorecard series
carries no live/non-live flag, so this derivation cannot exclude gap-bridging ticks: such days may
still show an interpolated high or low.

## The four groups

Every threshold is a default you can override; every raw input is kept in `groups.*.inputs`.

| Group | Needs | Rule | Score |
|---|---|---|---|
| Price | 5 daily bars (`SWING_PRICE_MIN_DAYS`) | close vs 5-day mean of closes (±0.3%, `SWING_PRICE_MEAN_BAND_PCT`): +1/−1; higher highs and higher lows over the last 3 sessions +1, lower lows and lower highs −1; close in the top / bottom third of the 5-day high–low range +1/−1 | sum, clamped to −2..+2 |
| Futures | 3 sessions with futures close and OI (`SWING_FUTURES_MIN_DAYS`), uses up to the last 5 (`SWING_FUTURES_LOOKBACK_DAYS`) | net futures close change and net OI change across the window, with the day-quadrant deadbands 0.08% price / 0.25% OI (`SWING_FUT_PRICE_DEADBAND_PCT`, `SWING_FUT_OI_DEADBAND_PCT`) | long build-up +2, short build-up −2, short covering +1, long unwinding −1, inside a deadband 0 |
| Options | the outlook-expiry chain on the last session | position: above the call wall +1, below the put wall −1, lower third between the walls (near put support) +1, upper third (near call resistance) −1; PCR ≥ 1.2 +1 (`SWING_PCR_SUPPORTIVE`), ≤ 0.8 −1 (`SWING_PCR_RESISTIVE`); wall migration vs the previous session's chain of the same expiry: walls moving up +1, down −1 | sum, clamped to −2..+2 |
| Volatility (not directional) | the straddle and 3 daily ranges (`SWING_VOL_MIN_DAYS`), uses up to 5 (`SWING_VOL_LOOKBACK_DAYS`) | implied high–low range a session = 2 × straddle / √T (`SWING_VOL_RANGE_FACTOR`), T = trading sessions left + 0.25 × closed days left (`SWING_CLOSED_DAY_VAR_WEIGHT`), vs the average daily spot range. `COMPRESSED` = premium rich, `EXPANDING` = premium cheap | `COMPRESSED` if implied ≥ 1.3 × realised, `EXPANDING` if realised ≥ 1.3 × implied (`SWING_VOL_RATIO`), else `NORMAL` |

**Outlook expiry.** The near weekly if it has at least 2 trading sessions left after the recorded
session (`SWING_MIN_NEAR_SESSIONS`; weekdays minus NSE holidays from `src/marketCalendar.js`, and Muhurat dates),
otherwise the next weekly. When sessions cannot be counted the old rule applies (≥ 3 calendar days,
`SWING_MIN_NEAR_DTE`). If that chain was not captured, the first captured of near / next weekly /
monthly is used and the outlook says so.

## Regimes

The score is the sum of the available directional groups (price, futures, options).

- `INSUFFICIENT_DATA` — no directional group available, or fewer than 3 recorded sessions
  (`SWING_MIN_DAYS_FOR_REGIME`). The expected range and walls are still shown when a chain exists.
- `TREND_UP` — score ≥ +3 (`SWING_TREND_SCORE`), at least two groups positive, none negative.
  `TREND_DOWN` is the mirror.
- `BREAK_RISK_UP` — the reference close is within 0.25 × straddle (`SWING_BREAK_PROXIMITY_FRAC`) of
  the call wall, or above it, **and** volatility is `EXPANDING` or the call wall moved up since the
  previous session. `BREAK_RISK_DOWN` mirrors this with the put wall (moving down).
- `RANGE` — otherwise.

Trend is checked before break risk.

**Confidence.** Trend: HIGH when |score| ≥ 5 (`SWING_HIGH_CONFIDENCE_SCORE`), else MEDIUM. Break
risk: HIGH when both expanding volatility and wall migration agree, else MEDIUM. Range: HIGH when
|score| ≤ 1 and volatility is known and not expanding, else MEDIUM. Then capped by the directional
groups available (1 → LOW, 2 → MEDIUM, 3 → HIGH possible), and LOW whenever the last session is
partial.

## Levels

- Expected range: outlook-expiry spot ± ATM straddle.
- Call wall / put wall: largest call / put OI of the outlook-expiry chain.
- Previous day high/low: the last recorded session.
- Previous week high/low and pivot: the last complete calendar week (the week of the last session
  if that session is a Friday, otherwise the week before). Classic pivot (H + L + C) / 3 when that
  week has ≥ 4 recorded sessions (`SWING_PIVOT_MIN_SESSIONS`); otherwise the mean of the last (up
  to 5) recorded closes. `levels.pivot.basis` says which.
- Invalidation: trend up / break risk up → a daily close below the put wall (or the expected-range
  low without a wall); trend down / break risk down → a close above the call wall; range → a daily
  close outside the expected range.

## Bad ticks and hysteresis (outlook v3, 30-Nov-2026)

Post-mortem of 30-Nov-2026: the live stance changed on 6 of 9 sessions and every trend call matched
that day's move; the day's stored bar carried a 25,030.35 spot tick low (futures never traded below
25,795.5), which tripled the day's range and turned volatility to EXPANDING.

**Bad spot ticks (capture, `src/swingSummary.js`).**
- A spot tick whose basis (futures − spot at the same minute) is more than max(0.35% of spot,
  6 × MAD) from the day's median basis is ignored for high/low (`spotSpikeMinutes`). Only live
  futures ticks are used, and the official close printed after 15:30 is never judged.
- The NSE index quote is compared with the ticks *before* the closing session (`spot.preClose`): the
  quote's "last" is frozen at the pre-auction price, while the tick close is the official close.
  When it agrees, high/low come from the quote, widened to include the official close.
- The raw quote is stored in the day summary (`indexQuote`).

**Stored days (read, `repairSpotBar` in `src/weeklyOutlook.js`, never written back).** A stored spot
high/low more than 1% of the close beyond that day's futures range is replaced by the NSE quote recorded
at capture (the `indexQuote` field, or the "disagrees" note older summaries carry) when the quote is
itself consistent with futures; otherwise it is clamped to the futures range ± 1%. The note says so.

**Hysteresis (`applyHysteresis`).** A trend is still entered at |score| ≥ 3 with no group against it.
Once in a trend, it is held while the score stays ≥ +1 (≤ −1), at most one group is against it and the
close has not broken the previous outlook's invalidation level (shown as "still favoured … held from",
confidence LOW). A trend in the opposite direction straight after a trend is shown as RANGE until a
close breaks the previous invalidation; the gate is carried from session to session (`gatedSince`)
and ends when that close comes or the opposite evidence fades. A trend with no invalidation level
cannot gate. Spot ticks are only judged against LIVE futures: a minute whose futures price and
cumulative volume repeat the previous tick (the cached snapshot the poller records during a futures
outage), or that is flagged stale, is skipped. `SWING_TREND_HOLD_SCORE` (1) and `SWING_HYSTERESIS` (true)
tune or disable it. Each session's outlook is chained to the previous session's by
`computeOutlookSeries`, in both the 15:20 capture and `GET /api/swing`. v2 snapshots are recomputed
under v3 on read (the stored v2 stance is kept under `stored`).

Replay of the recorded 11–30 Nov sessions: stance changes 10 → 8 of 12; 30-Nov volatility NORMAL
(was EXPANDING). The remaining changes are closes through the previous invalidation level, which are
real reversals. Whether this improves hit rates is untested: 10 captures are too few.

## Corrections of 21-Nov-2026 (outlook v2)

Found by checking the 20-Nov-2026 card against TradingView and India VIX:

| What | v1 | v2 |
|---|---|---|
| Outlook expiry | calendar days: Friday 20-Nov → Monday 23-Nov counted as 3 days (≥ 3), so a one-session chain set the "weekly" view (its PCR 1.65 was expiry-week positioning) | trading sessions: 1 session < 2, so the 1-Dec weekly is used. On the same data the regime reads RANGE (+2) instead of TREND_UP (+4): the 1-Dec chain has PCR 0.87 and its put wall moved down 25500 → 25000 |
| Volatility | straddle / √calendar days (136) vs the daily high–low range (289): EXPANDING. Two errors: weekend days counted as full days, and a straddle (≈ 0.8 σ) compared with a range (≈ 1.6 σ) | 2 × straddle / √T with T in sessions: NORMAL on the 1-Dec chain (365 vs 289), consistent with India VIX 17.3 |
| Ladder warning | could sit beyond step 2 (20-Nov: warning 25225 below the 25368 invalidation) | built after step 2 and kept only when it lies between the close and step 2 (by half a tolerance): the farther of POC / VWAP, else the nearer, else the near-money OI wall, else no warning step with a note (`warningNote`) |
| Volume reference | only inside the warning step | always kept (`levels.ladder.volumeReference`): "5-session volume point of control … · 5-session volume-weighted average …", the value area and the close's distance from the VWAP |
| Spot high / low | minute ticks only: they miss intra-minute extremes (20-Nov low recorded 25368 = the open; NSE low 25345.2; 19-Nov 25120.45 vs 25104.8) | the capture also reads NSE's index list (`/api/allIndices`, NIFTY 50 open / high / low, `SWING_INDEX_QUOTE`, 2.5 s timeout) and uses it when it agrees with the ticks (high ≥ tick high − 1, low ≤ tick low + 1, open and last inside its own range, last within 0.5% of the tick close; the capture leaves 1.5 s for its writes, `SWING_QUOTE_WRITE_RESERVE_MS`); otherwise the ticks stay and a note says why. `spot.source` and `spot.ticks` record which was used |

Summaries recorded before this change keep their tick-based highs and lows, except where corrected by
`scripts/fix-swing-day-spot.mjs` (16–20 Nov 2026 stored; 11–13 Nov 2026 derived days stored from the
scorecard with the NSE daily bar; `spot.source: "manual-nse-correction"`, originals in `spot.ticks`).

## End-to-end audit of 21-Nov-2026

An independent recompute of every number against NSE daily bars, TradingView option closes and the
archived minute series (5 slices, 150+ checks, each mismatch adversarially verified). Confirmed and fixed:

| What | Before | Now |
|---|---|---|
| Sessions to expiry | exchange holidays not modelled: 7 sessions + 4 closed days to 01-Dec | weekday NSE holidays (`DEFAULT_EXCHANGE_HOLIDAYS` 24-Nov-2026, 25-Dec-2026, 26-Jan-2027, plus `SWING_EXCHANGE_HOLIDAYS`) are closed days: 6 + 5, T 7.25. Since 24-Nov-2026 the list lives in `src/marketCalendar.js` (`DEFAULT_MARKET_HOLIDAYS`, env `MARKET_HOLIDAYS`) and closes those days for the whole system |
| Futures contract roll | only a note; the price change spanned two contracts (December trades ~0.6% above an expiring November) | a roll is detected by a change of the recorded contract expiry or, when not recorded, a basis (fut − spot) jump ≥ 0.35% of spot (`SWING_FUT_ROLL_BASIS_PCT`); the price leg then uses the spot change. OI is near + next month combined, so roll-safe |
| Futures close | the last captured tick (2–19 pts from NSE's close) | NSE's method: the 15:10–15:40 IST volume-weighted average of the minute ticks (futures trade until 15:40), matching the official daily close within 0.2–4.8 pts on 13–20 Nov; the time-weighted average without volume; `fut.last` keeps the last trade and `fut.closeBasis` says which was used |
| Past outlooks | v1 snapshots scored as stored (20-Nov: TREND_UP into a one-session chain, tick lows) | snapshots with an older `v` are recomputed with the current rules from the recorded days up to their own date (no later data); `recomputed: true` and the stored regime / headline are kept in `stored` |
| Ladder warning text | listed both POC and VWAP although only one was the level | lists the level used; a skipped one is named as lying beyond the next step |
| Setup stop text | the half-straddle fallback had no number | states the level; the card also prints reward and risk in points and the entry they are measured from |

Checked and correct: price group, weekly pivot, previous day / week levels, expected range (spot ±
straddle; the 01-Dec straddle 516.15 vs TradingView closes 514.60), options group, score, regime,
confidence, headline, ladder steps, tolerance, 5-session volume profile (VWAP within 0.5 pt of a
recompute from the raw series), setups and the tally. Known limits: the straddle and walls are a
15:35–15:40 snapshot, not NSE's closing prices; futures highs / lows remain minute-snapshot extremes
(not used by the outlook); `fut.oiChangePct` is open-to-close within the day (not used by the outlook).

**Load time.** The card used to mount only after `/api/nifty-oi` returned (it sits inside the EOD
section, and the page shows a loading screen until the live chain arrives), and only then started
its own request. `primeWeeklyOutlook()` now starts `/api/swing` when the page opens, the loading
screen shows the card, and the last result is kept for re-mounts.

## Option setups (shadow, added 21-Nov-2026)

Owner idea: longer-dated OTM calls near put-wall support, puts near call-wall resistance. Code:
`src/outlookSetups.js`; tests: `test/outlookSetups.test.js`. Shadow only: no orders, no Telegram,
not advice.

**Setup chain.** Each capture also fetches the first monthly expiry (the last listed expiry of its
month) with at least 45 days left (`SWING_SETUP_MIN_DTE`; late November → January), in the same
parallel batch as the other chains, and keeps a compact strike list within spot ± 12% (price, IV
and OI per side, at most 90 strikes) at `chains.setup`. `SWING_SETUP_CHAIN=false` switches it off.

**Rule, each side** (calls shown; puts mirror):

| Part | Definition |
|---|---|
| Zone | the near-money put OI wall of the outlook expiry, merged with recorded levels within the ladder tolerance (previous day / week lows, swing low, POC, VWAP, value-area low). No near-money wall → no zone (`NO_DATA`): a previous-day extreme alone is not support |
| Stop | a daily close below the next recorded structure more than one tolerance below the zone (swing, previous week / day, volume levels, whole-chain put wall); half a straddle below the zone when none |
| T1 / T2 | T1 = the near-money call wall; without one, the nearer of the whole-chain call wall and the expected-range high. T2 = the setup chain's own call wall when farther |
| Regime | calls blocked in TREND_DOWN / BREAK_RISK_DOWN, puts in TREND_UP / BREAK_RISK_UP, both without a regime |
| Trigger | allowed, close inside the zone (up to one tolerance above it), reward:risk to T1 ≥ 1.5 (`SWING_SETUP_MIN_RR`) |
| Option | the setup expiry's OTM strike nearest |delta| 0.375 within 0.25–0.50 (Black–Scholes on the strike's own IV, ATM IV when missing, r = 6.5%). Estimated premiums at the zone, at T1 and at the stop after 10 days (`SWING_SETUP_HOLD_DAYS`), and the option's own reward:risk |
| Premium | the volatility state: COMPRESSED is shown as "premium is expensive to buy" |

The option's reward:risk is usually far below the index's: on simulated 20-Nov inputs a 4.4 : 1
index setup was about 1.25 : 1 on a 0.37-delta January call after 10 days of decay.

**Measurement.** A triggered setup is counted when a later day's high reaches T1 (TARGET) or a
daily close passes the stop (STOP; both on one day counts as STOP), within 15 sessions
(`SWING_SETUP_HORIZON_SESSIONS`), else EXPIRED. The option result uses the premium recorded in the
setup chain on the exit day for the same expiry and strike. Consecutive days of the same setup
(same expiry, strike and zone) count once. `GET /api/swing` returns `setups` and `setupOutcomes`
per stored outlook and `tally.setups`; judge after 20–30 triggered setups per side.

## Measuring past outlooks

Horizon: the first recorded session on/after the outlook's expiry date, or the 5th later session,
whichever comes first. Until it is recorded the outcome is `PENDING`. Hit rules (spot closes):

- `TREND_UP`: horizon close above the reference close; `TREND_DOWN`: below.
- `RANGE`: every later close up to the horizon inside the expected range.
- `BREAK_RISK_UP`: some later close up to the horizon above the expected-range high;
  `BREAK_RISK_DOWN`: below the low.
- `INSUFFICIENT_DATA`: not measured.

`GET /api/swing?days=30` (1–120) returns `{ outlook, days, pastOutlooks, tally: { byRegime: { n,
hits, pending } } }`. Public, read-only, `Cache-Control: no-store`; no writes, no NSE call.
Switch everything off with `SWING_ENABLED=false`.

## What becomes available when

- **Day 1 with a capture:** expected range, walls, options group (position, PCR); regime still
  `INSUFFICIENT_DATA`.
- **2 captured sessions of the same expiry:** wall migration.
- **3 sessions:** futures group, volatility state, and a regime (confidence LOW with one group,
  at most MEDIUM with two).
- **5 sessions:** price group — all three directional groups, HIGH confidence possible.
- **A full previous calendar week (≥ 4 sessions):** the classic weekly pivot and previous-week
  high/low.

## Thresholds are starting values

None of these thresholds has been fitted to data. They are starting points chosen to be easy to
read. Every raw input behind each group is stored with each daily outlook snapshot, so after 20–30
sessions they should be re-fitted from the recorded inputs and the measured outcomes (the past
outlook tally), not tuned to a handful of days.

## Invalidation ladder (added 2026-11-19)

The invalidation used to be the whole-chain call wall (bearish view) or put wall (bullish). Those
sit on far round strikes that collect hedges: 26000 / 24000 on 18-Nov-2026, about 800 points
away. On NIFTY daily bars from Oct-2021 to Nov-2026 a level that far was reached 7 times, never in
time to matter.

An invalidation is a **risk boundary, not a forecast**. On the same bars, a first daily close
beyond the last swing level was followed by a move in the new direction over the next 3 days 51%
(up) and 56% (down) of the time, against 54% for any day. So the outlook now shows the nearest
real structure, in three steps, each a daily close beyond the level:

| Step | Bearish view (mirror for bullish) |
|---|---|
| 1 Warning | back above the multi-session volume centre: the higher of the point of control and the volume-weighted average (5 sessions; futures volume at spot price, 15:15–15:30 skipped) |
| 2 Invalidated | above the previous day's high, merged with the value-area high and the largest near-money call OI when within max(25 pts, 0.15 × straddle) |
| 3 Narrative flipped | above the last confirmed swing high (a day whose high beat the days either side), merged with the near-money call wall when close; the expected-range high when no swing is recorded |

A range view shows both an upper and a lower ladder. `levels.invalidation` is step 2 (or step 3
when there is no step 2) with `source: "ladder"`; the whole-chain walls are still reported as
information. Near-money walls (`nearCallWall` / `nearPutWall` in each chain summary: the largest
call OI above and put OI below spot within spot ± straddle) are recorded from the first daily
capture after this change; earlier days use price and volume levels only. Stored outlooks record
when each step was first breached (`outcome.ladderBreaches`), so the ladder is measured too.
