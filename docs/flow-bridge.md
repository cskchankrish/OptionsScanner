# Flow execution bridge (scanner side, contract v1.1)

The scanner (`api/tv-webhook.js`) can send approved flow signals to the external execution
engine ("the Algo") as signed `FLOW_ENTRY` instructions. The Algo places at most **1 lot**.

In v1.1 the Algo acknowledges at once (`accepted` means validated and queued, **not** filled) and
executes in the background. It then reports the entry outcome (`ENTRY_FILLED` or `ENTRY_FAILED`)
and later the exits, all through sync-back.

### Trade states (`execution.status`)

```
PENDING ──accepted──▶ ACCEPTED ──ENTRY_FILLED──▶ FILLED ──exit sync-back──▶ (closed)
   │                     │  └──ENTRY_FAILED──▶ NOT_EXECUTED (lock released)
   │                     └─ no report > FLOW_BRIDGE_FILL_WAIT_SEC ⇒ one "no fill report" Telegram
   ├──rejected/duplicate──▶ NOT_EXECUTED (lock released)
   └──timeout/5xx/…──▶ UNKNOWN ──ENTRY_FILLED──▶ FILLED   (or ENTRY_FAILED ⇒ NOT_EXECUTED)
```

`PENDING`, `ACCEPTED`, `UNKNOWN` and `FILLED` are **Algo-owned**:
- the auto-lifecycle never touches them;
- exits must carry the matching `tradeId`. Code: `src/flowBridge.js` (dispatcher), wiring in `api/tv-webhook.js`,
tests in `test/flowBridge.test.js`.

## Turning it off instantly

Set `FLOW_BRIDGE_ENABLED=false` (or remove it) in the Vercel env and redeploy/promote. The flag
is read on every request. With the bridge off, the webhook behaves as before: paper trades only,
auto-managed by `evaluateActiveTradeLifecycle`.

Trades that are already bridge-owned stay bridge-owned after the flag is turned off. Clear one
by hand once you have checked the broker:
`GET /api/tv-webhook?close_trade=1&tradeId=<id>&key=<webhook secret>`.

## Environment variables (names only)

| Name | Meaning |
|---|---|
| `FLOW_BRIDGE_ENABLED` | `true` turns the bridge on. Anything else means off. |
| `FLOW_BRIDGE_URL` | The Algo's entry endpoint. Required. |
| `FLOW_BRIDGE_SECRET` | HMAC key shared with the Algo. Required. |
| `FLOW_BRIDGE_DECISIONS` | Comma-separated decision allow-list. Default `EXECUTE_TIER1_SCOUT,EXECUTE_HIGH_CONVICTION_SYNERGY,EXECUTE_MODERATE_SYNERGY` (moderate added 27-Nov-2026). The Algo must allow the same decisions (`flow_bridge.allowed_decisions`). |
| `FLOW_BRIDGE_TIMEOUT_MS` | Upper bound for the dispatch call. Default 3000, clamped to 1000..5000. |
| `FLOW_BRIDGE_FILL_WAIT_SEC` | Seconds an `ACCEPTED` trade may wait for ENTRY_FILLED or ENTRY_FAILED before the one-time "no fill report" alert. Default 120. |
| `SYNERGY_WAIT_FOR_TURN` | `true` makes a synergy wait for a dip and a 5-minute turn before its order (see below). Anything else means off. |
| `TV_WEBHOOK_SECRET` | Existing secret. The Algo's sync-back must carry it. |

The bridge is enabled only when the flag is `true` **and** both the URL and the secret are set.

## Entry instruction (scanner → Algo)

`POST {FLOW_BRIDGE_URL}`

```json
{ "v":1, "type":"FLOW_ENTRY", "id":"ft-1762841000000-a1b2c3d4", "ts":1762841000000,
  "grade":"SYNERGY_BEAR", "decision":"EXECUTE_HIGH_CONVICTION_SYNERGY", "dir":"SHORT",
  "spot":24960, "entry":24960, "sl":25025, "t1":24895, "t2":24830, "lots":1, "snapshotAgeSec":20 }
```

- The keys are always in this order. Every price is a NIFTY **spot** level.
- `spot` is the scanner's spot at signal time: the chart's signal close, the same value as
  `entry`. The snapshot's own `spotPrice` is deliberately not used, because it can carry a
  hard-coded fallback.
- `lots` is always `1`, whatever `recommendedLots` says.
- `id` format: `ft-<epoch ms>-<8 hex>`. The same id is stored on the active trade, shown in
  Telegram and returned as `fusedVerdict.tradeId`.
- Headers:
  - `Content-Type: application/json`
  - `X-Flow-Timestamp: <ts>`
  - `X-Flow-Signature: hex(HMAC-SHA256(FLOW_BRIDGE_SECRET, "<ts>.<raw body>"))`, in lowercase.
    The raw body is the exact string sent.
- The scanner dispatches only when all of these hold:
  - the grade is one of `BEAR_TRAP_BUY`, `BULL_TRAP_SELL`, `SYNERGY_BULL`, `SYNERGY_BEAR`;
  - the decision is in the allow-list;
  - the single-position lock was claimed;
  - `entry`, `sl`, `t1`, `t2` are positive numbers and `dir` is LONG or SHORT. Otherwise the
    trade is recorded as `NOT_EXECUTED` ("missing/invalid …") and the lock is released.
- **Extreme-PCR veto (owner rule, 8-Dec-2026).** A signal that would otherwise execute becomes
  `VETO_EXTREME_PCR` (0 lots, no dispatch) when the snapshot's whole-expiry PCR (`pcr`, put OI /
  call OI — not ΔPCR) is at an extreme: `SYNERGY_BULL` at PCR ≥ 1.63, `SYNERGY_BEAR` at PCR ≤ 0.65
  (0.55 until 17-Dec-2026).
  - It is one-sided, and a missing PCR never vetoes. The traps use the same levels (owner,
    17-Dec-2026): `BEAR_TRAP_BUY` at PCR ≥ 1.63, `BULL_TRAP_SELL` at PCR ≤ 0.65.
  - `SYNERGY_PCR_VETO=false` turns it off; `SYNERGY_PCR_VETO_HIGH` / `SYNERGY_PCR_VETO_LOW` change
    the levels. All three are read on every request.
  - The rule is **not backtested**: PCR was not stored at signal time before this change. From now
    on every signal stores `pcr` (archive, CSV column `Pcr`, scorecard event `data.pcr`), and a
    vetoed signal is still measured by the scorecard, so the rule can be judged later.
  - **Hold shadow (paper test, 17-Dec-2026, `src/holdShadow.js`).** After the close the scorecard
    replays what holding would have done: a PCR-blocked signal entered once PCR is back inside the
    limit, and an approved signal against a one-sided positioning reading (bear with longs > 90%, bull
    with longs < 10%) entered once that eases. 60-minute limit, dropped if the stop or T1 is touched
    first. It never holds or sends an order.
- **Synergy entry timing (28-Dec-2026, `src/waitForTurn.js`, off unless `SYNERGY_WAIT_FOR_TURN=true`; on in production since 29-Dec-2026).** An
  approved 15-minute `SYNERGY_BULL` / `SYNERGY_BEAR` is not ordered at the signal candle. For a buy (a sell is
  the mirror image; the stop, T1 and T2 never move):
  1. From 10:00 on, the top of the 10:00 range (`dayFixed.band50`) must be at least 1.5 stop distances away,
     otherwise `SKIP_NO_ROOM`. Also skipped: a stop over 120 points, no time left before 15:15, bad levels.
  2. `WAIT_FOR_TURN` (0 lots, no lock): price must come back by 0.2 of the stop distance, then a later 5-minute
     candle must close above the high of the candle before it, within 60 minutes and not past 15:15.
  3. At that close the signal goes through **every check above again** (option chain, PCR, freshness, position
     lock) with `entry` = the close, and is ordered once.
  4. Dropped with one Telegram message (`WAIT_CANCELLED`) if price touches the stop or T1 first, the turn is more
     than 120 points from the stop, the time runs out, the candles do not arrive, or a `SIGNAL_NEGATED` alert says
     the signal no longer holds on the final futures data. That alert comes within seconds of the signal: handled
     before it, the signal is left out (`SKIP_NEGATED`).
  - The order leaves about 25 to 30 seconds after the turn candle closes (the VM pushes at hh:mm:20). The Algo still
    refuses it when spot is more than 10 points from `entry`: about 1 turn in 14 at the pace of Nov to Dec 2026.
  - The VM's minute push must carry `upstox.candles5` (`{ date, bars: [[start minute, open, high, low, close]] }`,
    finished candles only; nifty-algo `live/chain_collector.py`). Without it no waiting synergy is ever ordered,
    so the VM part goes live first.
  - A newer synergy replaces the waiting one. While a trade is open a synergy is blocked, at the signal and at the
    turn; it never closes and flips a trade. Traps and the overnight carry do not wait.
  - Turned off, a signal that is still waiting is not ordered. `GET /api/tv-webhook?status=1` shows
    `waitForTurn: { enabled, waiting }`.
- The scanner **never retries automatically**. A manual resend with the same `id` is safe because
  the Algo answers `duplicate`.

### Algo response

HTTP 200 with `{ "status":"accepted"|"rejected"|"duplicate", "reason":…, "mode":"dry_run"|"shadow"|"live", "orderRef":… }`.

| Algo result | Stored `execution` | Lock | Telegram |
|---|---|---|---|
| `accepted` | `{status:"ACCEPTED", mode, orderRef, at, dispatchMs}` | held, normal TTL | "SENT TO ALGO · AWAITING FILL (1 LOT)" (not "executed") |
| `rejected` / `duplicate` | `{status:"NOT_EXECUTED", outcome, reason, mode, orderRef, at}` | **released** | "APPROVED BUT NOT EXECUTED" + reason |
| non-200, timeout, network error, non-JSON, unknown `status` | `{status:"UNKNOWN", error, httpStatus, timeoutMs, at}` | held **with no expiry** | "ALGO OUTCOME UNKNOWN — CHECK YOUR BROKER NOW" |

- `execution` is also written to `fusedVerdict.execution`, so it appears in the signal archive and
  the main alert.
- A `NOT_EXECUTED` trade is removed from `nifty:tv:active_trade`; its record stays in the archive.

## Single-position lock

`nifty:tv:active_trade` is claimed with `SET … NX EX <ttl>` before any dispatch. The TTL is
8 h for intraday trades and 7 d for 125m, daily or synergy trades. Of several concurrent
actionable alerts, exactly one gets `OK`. The others become `BLOCKED_BY_ACTIVE_TRADE`, get no
trade id and send no dispatch.

A blocked signal keeps the scanner's own decision in `wouldBe` (`decision`, `tier`, `reasoning`), and
its Telegram message shows it: "Passed all scanner checks · HIGH CONVICTION Synergy", or which veto it
would have hit. This is information only: the signal stays at 0 lots, and nothing reads `wouldBe` to
make a decision. The Algo's own checks are not included, because a blocked signal is never sent to it.

- When the bridge will dispatch, the claimed record carries `execution.status = "PENDING"`. If
  the function dies mid-dispatch, the trade therefore stays bridge-owned and locked.
- If Redis is not configured or the claim errors, the bridge does **not** dispatch
  (`NOT_EXECUTED`, "position lock unavailable"). Paper trades keep today's lenient behaviour.
- The lock is released with read-check-delete: the key is deleted only if it still holds that
  trade's id. This is not atomic. In the tiny window between the read and the delete, a new claim
  is impossible because the key still exists.

## Trade identity and exit matching

- Every opened trade (paper or bridge) has an `id`.
- An exit POST (`TARGET_1_HIT`, `TARGET_2_HIT`, `BREAKEVEN_STOP`, `STOP_LOSS_HIT`,
  `TIME_STOP_EXIT`, `MANUAL_CLOSE`) that carries `tradeId` must match the active trade's id.
  Otherwise it gets **409** `{ok:false, error:"TRADE_ID_MISMATCH"}`, a log line, and no state
  change.
- A **bridge-owned** trade (`execution.status` PENDING, ACCEPTED, UNKNOWN or FILLED) is exited only by an
  exit with its matching `tradeId`. TradingView exits without a `tradeId` get 409. The same rule
  applies to `GET ?close_trade=1`, which takes `&tradeId=`.
- `evaluateActiveTradeLifecycle` (GET `?spot=` and the `nifty-oi` hook) skips bridge-owned trades
  entirely: no auto T1, SL or T2.
- Paper trades without a `tradeId` in the exit keep the old behaviour.

## Sync-back (Algo → scanner)

`POST /api/tv-webhook`, authenticated with `TV_WEBHOOK_SECRET` through the existing mechanism:
the `x-webhook-secret` header, a `secret` field in the body, or `?key=`.

Final accepted fields:

| Field | Required | Use |
|---|---|---|
| `grade` | yes | One of the six exit grades above |
| `tradeId` | yes for bridge trades | Must equal the `id` from FLOW_ENTRY |
| `spot` | recommended | NIFTY spot at the fill. Used as the exit/fill level |
| `close` | optional alias | Takes precedence over `spot` if both are sent (TradingView's key) |
| `optionFill` | optional | Option premium fill. Stored in `sync`, not used in P&L |
| `lots` | optional | Stored in `sync` |
| `mode` | optional | `dry_run` / `shadow` / `live`. Stored in `sync` |
| `source` | optional | e.g. `"algo"`. Stored in `sync` |
| `t` | optional | Epoch ms. Stored in `sync` |
| `secret` | when not using the header or `?key=` | Webhook auth |

- If neither `close` nor `spot` is given, the fill level falls back to `entry`, then to the
  trade's T1, T2 or entry, as before.
- Exit and T1 archive records carry `sync: {source, tradeId, spot, optionFill, lots, mode, t}`.
- `TARGET_1_HIT` keeps the trade open, sets `hitT1` and moves SL to cost.
- A matching `TARGET_1_HIT` on a `PENDING`, `ACCEPTED` or `UNKNOWN` trade turns it into `FILLED`
  (`resolvedBy:"sync-back"`), since a T1 proves a filled position.

### Entry outcome sync-back (v1.1)

Same endpoint and auth as exits. A `tradeId` matching the open trade is **required**.

| Grade | Body | Valid from | Effect |
|---|---|---|---|
| `ENTRY_FILLED` | `{grade, tradeId, source:"algo", spot, optionFill, contract, lots, mode, t}` | PENDING, ACCEPTED, UNKNOWN | `execution` becomes `{status:"FILLED", previousStatus, optionFill, contract, mode, lots, fillSpot, filledAt}`. `filledAt` comes from `t`, else now. The lock is kept with the trade TTL. The record is archived and Telegram "ENTRY FILLED BY ALGO" is sent with the contract and fill. |
| `ENTRY_FAILED` | `{grade, tradeId, source:"algo", reason, mode, t}` | PENDING, ACCEPTED, UNKNOWN | `execution` becomes `{status:"NOT_EXECUTED", outcome:"ENTRY_FAILED", reason, mode}`. The lock is **released** and a marker `nifty:tv:bridge:failed:<id>` is kept for 7 d. The record is archived and Telegram "APPROVED BUT NOT EXECUTED" is sent with the reason. |

The response is `200 {ok:true, event, tradeId, execution}`. Other cases:

| Situation | Response |
|---|---|
| Repeat `ENTRY_FILLED` on a FILLED trade | 200 `{duplicate:true}`, no change, no Telegram |
| Repeat `ENTRY_FAILED` (failed marker exists) | 200 `{duplicate:true}`, no change, no Telegram |
| Missing `tradeId` | 409 `TRADE_ID_REQUIRED` |
| `tradeId` doesn't match the open trade | 409 `TRADE_ID_MISMATCH` |
| Report on a paper trade | 409 `INVALID_TRANSITION` |
| `ENTRY_FAILED` on a FILLED trade | 409 `CONTRADICTORY_REPORT` + loud Telegram, state unchanged |
| `ENTRY_FILLED` after `ENTRY_FAILED` released the lock | 409 `CONTRADICTORY_REPORT` + loud Telegram ("scanner is NOT tracking this position") |
| Redis not configured or unreadable | 503 `REDIS_UNAVAILABLE` |

### Stuck-ACCEPTED guard

A trade can stay `ACCEPTED` with no ENTRY_FILLED or ENTRY_FAILED for longer than
`FLOW_BRIDGE_FILL_WAIT_SEC` (default 120 s, measured from `execution.at`). When that happens, the
next place that already inspects the open trade sends **one** Telegram, "NO FILL REPORT FROM ALGO —
CHECK THE BROKER". Those places are:
- `evaluateActiveTradeLifecycle`, which runs from the `nifty-oi` refresh and from GET `?spot=`;
- an actionable webhook that is blocked by the trade.

The alert is deduped with `SET NX` on `nifty:tv:bridge:stuck_alert:<id>` (7 d). State is never
changed, and no scheduler was added. The alert fires only when one of those code paths runs.
- Full exits delete the trade.
- P&L is still computed in spot points by the existing formulas.

## Timeout choice

- Vercel caps the function at 15 s.
- Before the dispatch, a request can spend about 1 s on auth and Redis, up to 8 s on the
  on-demand refresh (only when the snapshot is stale), and about 0.5 s on the fusion and the lock
  claim.
- After the dispatch, the work needs about 4 s, reserved as `POST_DISPATCH_RESERVE_MS`:
  - record the outcome in Redis;
  - the bridge Telegram message (3 s client timeout);
  - archive writes;
  - the main alert;
  - the watchdog.
- The dispatch timeout is therefore `min(FLOW_BRIDGE_TIMEOUT_MS (default 3000), 15000 − 4000 − elapsed)`.
  - In the normal case (fresh snapshot, about 1 s elapsed) that is the full 3 s.
  - After a full 8 s refresh it shrinks to about 2 s.
  - If less than 1 s would remain, the scanner does not dispatch at all and records
    `NOT_EXECUTED` ("time budget exhausted"). A known non-execution is safer than a likely
    `UNKNOWN`.
- This fits without changing `vercel.json`.
- The Algo should answer quickly: acknowledge the signal and do the broker work asynchronously.
  Otherwise slow broker calls turn into `UNKNOWN`.

## Failure modes

| Failure | Result |
|---|---|
| Bridge env incomplete | Bridge off; paper behaviour |
| Algo down, slow or returns 5xx | `UNKNOWN`, locked forever, loud Telegram. Check the broker, then close with `tradeId` (or let the Algo sync back) |
| Algo rejects or reports duplicate | `NOT_EXECUTED`, lock released, Telegram with the reason |
| Function killed mid-dispatch | Trade stays `PENDING` (bridge-owned, locked until TTL). No Telegram. Check the broker and the Algo log |
| Redis down at claim | No dispatch; Telegram "NOT EXECUTED (position lock unavailable)" |
| Redis write of the outcome fails | Trade stays `PENDING` and locked; the Telegram message still reports the true outcome |
| Wrong or missing `tradeId` on an exit for a bridge trade | 409, nothing changes |
| A TradingView exit alert while a bridge trade is open | 409 (the Algo owns exits) |

`PENDING` trades keep the claim TTL, unlike `UNKNOWN`. A function killed mid-dispatch therefore
unlocks after 8 h or 7 d.

## Bridge status readout: `GET /api/bridge-status`

The status readout checks the Vercel-side bridge settings and the link to the Algo without waiting
for a live signal. It is **read-only**:
- it never sends a `FLOW_ENTRY`;
- it never touches `nifty:tv:active_trade`;
- it never sends Telegram.

Code: `api/bridge-status.js`, plus `inspectFlowBridgeConfig` and `pingAlgo` in `src/flowBridge.js`.
Tests: `test/bridgeStatus.test.js`.

### What it does

1. **Config check.** It reads the flag, whether the URL is present and parses as http(s), and
   whether the secret is present. Values are never returned or logged.
2. **Ping.** It sends one signed `FLOW_PING`, bounded at 4 s, to the origin of
   `FLOW_BRIDGE_URL` + `/flow-ping`. The path and query of the configured URL are replaced.
   - Body: `{"v":1,"type":"FLOW_PING","ts":<ms>}`
   - Headers: `Content-Type`, `X-Flow-Timestamp`, `X-Flow-Signature`, signed with `signFlowBody`
     exactly as for `FLOW_ENTRY`.

### States

| `state` | Meaning |
|---|---|
| `OFF` | `FLOW_BRIDGE_ENABLED` is not `true`. No ping. |
| `MISCONFIGURED` | Enabled, but the URL is missing or invalid, or the secret is missing. `detail.config.problems` says which. No ping. |
| `UNREACHABLE` | Timeout, network error, or any reply other than 200/401/404 or a recognised 200 body (`detail.ping.error`) |
| `ALGO_OUTDATED` | 404: the Algo build has no `/flow-ping` |
| `SIGNATURE_REJECTED` | 401: `FLOW_BRIDGE_SECRET` differs between the two sides |
| `ALGO_REJECTED` | 200 `{status:"rejected"}`. The reason is in `detail.reason` (e.g. clock skew) |
| `ALGO_BRIDGE_OFF` | 200 ok, but the Algo reports `flowBridgeEnabled` other than `true` |
| `OK` | Everything lines up |

### Response

- **Public:** `{ ok, state, checkedAt, cached }`, where `ok` is true only for `OK`.
- **Authenticated** with the webhook secret through `authorizeRequest` (`x-webhook-secret` header
  or `?key=`): adds `detail`:
  - `config`: `enabledFlag`, `urlPresent`, `urlValid`, `secretPresent`, `problems`, `target`
    (scheme + host only), the `decisions` allow-list in effect, `dispatchTimeoutMs`, `fillWaitSec`;
  - `ping`: `httpStatus`, `latencyMs`, `error`;
  - `algo`: `mode`, `flowBridgeEnabled`, `accounts[{account, position}]`, `feed{feed, quotes, down}`,
    `serverTime`, `clockDiffMs` (Algo `serverTime` minus the midpoint of the scanner's round trip;
    epoch ms, epoch s or ISO accepted);
  - `reason`, and `guard`, which says how the rate limit was enforced.
- A credential that is presented but wrong gets 401/503. No credential gets the public view.

### Rate guard

- At most one real ping per 60 s. The guard is an atomic `SET NX EX 60` on
  `nifty:bridge:status:lock`, and the last result is stored in `nifty:bridge:status:last` for 1 h.
- Inside the window, callers get the stored result with `cached: true`.
- Without Redis, a per-instance in-memory guard is used instead.
- An authenticated `fresh=1` bypasses the cache and restarts the window. `fresh=1` from a public
  caller is ignored.
- In the rare case where the window is held but no result is stored yet (a ping still in flight),
  the response is 429.
- Error strings keep only error codes, and every response is scrubbed of the bridge secret, the
  webhook secret and the full URL.

### Example

```bash
curl -s -H "x-webhook-secret: $TV_WEBHOOK_SECRET" "https://niftyninjaa.vercel.app/api/bridge-status?fresh=1"
```

## Overnight carry (BTST / STBT)

Near the close the scanner can tell the Algo to place **one overnight carry trade per IST date**.

- Code: `src/carryBridge.js`, called from the EOD-radar call site in `refreshLiveSnapshot`, so it
  runs on every poll.
- Tests: `test/carryBridge.test.js`.
- The carry is tracked in `nifty:carry:active`, separately from the intraday trade. It does
  **not** block intraday signal validation; the Algo itself rejects entries while it holds a carry.

### Switch

- The carry runs only when `CARRY_BRIDGE_ENABLED=true` **and** `FLOW_BRIDGE_URL` +
  `FLOW_BRIDGE_SECRET` are set.
- It is independent of `FLOW_BRIDGE_ENABLED`.
- The default is off. Turn it off instantly with `CARRY_BRIDGE_ENABLED=false`.
- When off, nothing is recorded, sent or reported.

| Env var | Default | Meaning |
|---|---|---|
| `CARRY_BRIDGE_ENABLED` | off | Master switch for the carry |
| `CARRY_WINDOW_START` / `CARRY_WINDOW_END` | `15:31` / `15:37` | Dispatch window (IST, inclusive) |
| `CARRY_REPORT_TIME` | `15:38` | When the "nothing sent today" line is sent (checked 15:38–15:40) |
| `CARRY_REQUIRED_POLLS` | 3 | Number of consecutive in-window polls that must show the same category |
| `CARRY_MIN_POLL_GAP_SEC` | 30 | Polls closer together than this count as one, so a burst of browser refreshes cannot fake stability |
| `CARRY_MIN_AGREEMENT` | 65 | Minimum `eodDecision.agreement.value`. 65 means at least two evidence groups agree, given caps of 60 for one group and 75 for two |
| `FLOW_MAX_AGE_SEC` | 900 | Freshness rule, the same as for signal validation |
| `FLOW_BRIDGE_TIMEOUT_MS` | 3000 | Dispatch timeout, shared with the flow bridge |
| `FLOW_BRIDGE_FILL_WAIT_SEC` | 120 | Stuck-ACCEPTED alert, shared with the flow bridge |
| `FLOW_ALGO_SQUAREOFF_TIME` | unset | Square-off time printed in the intraday Algo protocol text. If unset, the text says "the Algo's configured square-off time" |

### Conditions

All of these must hold, checked in this order. The first one that fails is recorded as that day's
"why not".

1. The poll falls inside the window, on a weekday (Mon–Fri; the Sunday Muhurat session is excluded).
2. The carry category is BTST or STBT. The mapping is the same `bias` mapping the flip alerts use.
   Only refreshes of the poller's chain count: another expiry opened on the website is not looked at.
   A short also needs the owner's PCR rule (`src/pcrDay.js`, 30-Dec-2026): Nifty down on the day with a
   PCR that is not lower makes it NO_CARRY, and without a reading no short is sent
   (`STBT_PCR_VETO=off` switches the rule off; docs/daily-alerts.md, section 3).
3. The category is identical on the last `CARRY_REQUIRED_POLLS` in-window polls. These are kept in
   `nifty:carry:polls:<date>`.
4. Agreement is at least `CARRY_MIN_AGREEMENT`.
5. This poll carries a real NSE `underlyingValue`. The display fallback value is never used.
6. NSE's option-chain timestamp (`records.timestamp`, IST) is parseable and no older than
   `FLOW_MAX_AGE_SEC`.
7. `eodDecision.stopLoss` is present and on the correct side of the reference: below it for LONG,
   above it for SHORT.
8. There is enough request time left. Inside the poller, the dispatch timeout is
   `min(3000, deadline − now − 4500)`. If that is under 1 s, the scanner skips this poll and lets
   the next one send.
9. No previous carry is still open.
10. The atomic daily claim `SET NX nifty:carry:claim:<date>` (3 d) is won. It is **never
    released** once a send was attempted, whatever the outcome.

### Instruction

```json
{ "v":1, "type":"CARRY_ENTRY", "id":"ct-<ms>-<8hex>", "ts":<ms>, "verdict":"BTST|STBT",
  "dir":"LONG|SHORT", "spot":<reference>, "sl":<stop>, "score":<eod score>, "agreement":<value>, "lots":1 }
```

- Endpoint, headers and HMAC are the same as for `FLOW_ENTRY`.
- **`spot` (the reference)** is the NSE `underlyingValue` of the dispatching poll, taken
  between 15:31 and 15:37. By then the spot index has printed the 15:30 closing-auction close, so
  the reference is the official auction close. It is also the `spot` that the EOD decision used.
- **`sl`** is `eodDecision.stopLoss`. For BTST that is the floor below spot, or spot − 35 when
  there is none. For STBT it is the roof above spot, or spot + 35.
- **`dir`** is LONG for BTST and SHORT for STBT. **`lots`** is always 1.

### Outcomes

The handling matches `FLOW_ENTRY`:
- **accepted:** `ACCEPTED`, with "sent to Algo, awaiting fill".
- **rejected / duplicate:** `NOT_EXECUTED`. The carry is released and archived, but the daily claim is kept.
- **non-200, timeout or anything else:** `UNKNOWN`, with a loud "check your broker". The carry is kept with no
  expiry and is never auto-cleared.

The carry record is written as `PENDING` before sending, so a function killed mid-dispatch still
leaves it visible and owned.

### Sync-back on `/api/tv-webhook`

The existing secret is required, and so is a `tradeId` matching `nifty:carry:active`. Repeats of
the same report are 200 no-ops.

| Grade | Valid from | Effect |
|---|---|---|
| `CARRY_FILLED` `{tradeId, source, lots, optionFill, contract, mode, t, accounts, converted}` | PENDING / ACCEPTED / UNKNOWN | Becomes `FILLED`; stores the fields and `filledAt`. Telegram shows contract, average fill, accounts and whether it was converted. |
| `CARRY_FAILED` `{tradeId, source, reason, mode, t}` | PENDING / ACCEPTED / UNKNOWN | Becomes `NOT_EXECUTED`; the carry is released and archived. A FILLED carry gets 409 `CONTRADICTORY_REPORT` with a loud Telegram. |
| `CARRY_EXIT` `{tradeId, source, reason, spot, optionFill, lots, mode, t, accounts}` | any open state | The carry is cleared and a track-record entry is pushed to `nifty:carry:history` with `entry{spotRef, sl, score, agreement, contract, optionFill, filledAt, converted}` and `exit{reason, spot, optionFill, lots, mode, t, accounts}`. Telegram shows per-account figures as reported. |

`CARRY_EXIT` reasons are `MORNING_EXIT`, `STOP_AT_OPEN` or `MANUAL_CLOSE`.

The scanner answers 409 in these cases:

| Error | When |
|---|---|
| `TRADE_ID_REQUIRED` | No `tradeId` |
| `TRADE_ID_MISMATCH` | The `tradeId` doesn't match the open carry |
| `CONTRADICTORY_REPORT` (with a loud Telegram) | FILLED or EXIT after FAILED, or FAILED after EXIT |

The stuck-ACCEPTED alert, "NO CARRY FILL REPORT", is sent once per carry from the per-poll check.

**Conversion.** When the Algo turns an intraday position into the carry, it sends a normal
`MANUAL_CLOSE` with the intraday `tradeId` and `reason: "converted to carry"`. The reason is stored
as `exitRecord.closeReason` and in `sync.reason`; nothing else about exits changes.

### Visibility and Telegram

The open carry appears in these places:
- `GET /api/tv-webhook?status=1`, as `openCarry`;
- the default GET;
- every actionable intraday alert, as a "🌙 Open overnight carry" line;
- `/api/bridge-status`: `carryEnabled` in the public view; carry settings and the open carry in
  the authenticated `detail.carry`.

Telegram messages:
- conditions met and instruction sent: verdict, score, agreement, the polls, reference, stop and
  id;
- the dispatch outcome;
- fill;
- morning exit;
- stuck-ACCEPTED;
- contradictory reports;
- at 15:38, once per weekday when the carry was enabled and nothing was sent, the condition that
  failed last, or "no poll ran inside the window".

Each of these is tried twice (since 30-Dec-2026). The first answer is awaited 2.5 to 4.5 s, the second try
gets 1 to 2 s. Both end 3 s before the poll's deadline, or take 4 s when a slow dispatch has used the time
up; for the Algo's own reports they take 7 s at most (it waits 10 s). A missing answer does not mean that
the message is lost, so the second copy begins with "Same message again: Telegram did not confirm the first
one." Neither try changes any state.

The BTST/STBT radar message of each slot (5 s for both tries) and the scorecard's daily and morning messages
(4.5 s) are tried twice in the same way. A radar message that got no answer counts as sent, so there are never
more than two copies; a refusal or a network error frees the slot for the next poll, as before.

### Intraday Telegram for Algo-owned trades

When a flow signal is handed to the Algo, the entry message no longer prints the paper protocol
("Recommended Size: 2 Lots", "Scale out 60%", "Fill at next bar open"). Instead it says:
- the Algo buys 1 lot per account immediately;
- it moves the stop to entry at T1;
- it exits fully at T2;
- it squares off at `FLOW_ALGO_SQUAREOFF_TIME`, or at "the Algo's configured square-off time" if
  that is unset.

A `NOT_EXECUTED` signal says that no position was opened. Paper trades keep the old text.

## Money result of Algo trades (₹ from the Algo)

For a trade executed by the Algo, the **only** P&L is what the Algo reports. The scanner's
index-point figure (exit spot minus signal entry, with paper scale-out weights) is not the
owner's P&L and is never presented as one.

### Fields

The Algo sends these on the final flow exits (`TARGET_2_HIT`, `BREAKEVEN_STOP`, `STOP_LOSS_HIT`,
`TIME_STOP_EXIT`, `MANUAL_CLOSE`) and on `CARRY_EXIT`. Older Algo builds omit them.

| Field | Type | Meaning |
|---|---|---|
| `pnlInr` | number | ₹, summed over accounts, option premium on real fills, before charges |
| `pnlKnown` | boolean | `false` when the total excludes accounts whose exit price is unknown |
| `entryFill`, `exitFill` | number or null | Fills |
| `qty` | number | Total units |
| `accounts[]` | array | Each entry: `{account, grade, lots, qty, entryFill, exitFill, pnlInr, exitFillSource}`, where `exitFillSource` is `engine_order`, `broker_tradebook` or `unknown` |

Validation (`src/algoPnl.js`, `parseAlgoPnl`) checks **types only**. A malformed piece becomes
`null`, and an account entry that isn't an object is dropped. The event itself is never rejected
because of them.

### Stored

- **Exit record** (archive `nifty:tv:signals:master_archive`), for an Algo-owned trade:
  - `algoOwned: true`
  - `pnlBasis: "ALGO_INR"`
  - `algoPnl` (the parsed fields)
  - `pnlInr` and `pnlKnown` (top level)
  - `indexMovePts`
  - `netPnl: null`
- **Paper exits:** `pnlBasis: "PAPER_INDEX_POINTS"`, with `netPnl` in index points.
- **Algo-owned `TARGET_1_HIT` records:** also `netPnl: null`.
- **Carry history** (`nifty:carry:history`): `CARRY_EXIT` entries carry `pnlInr`, `pnlKnown`,
  `algoPnl`, `pnlBasis: "ALGO_INR"` and `indexMovePts`.
- **Latest closed trade:** kept in `nifty:tv:last_exit` (7 d) for the status GET.

### CSV export (`?export=csv`)

- `NetPnL` now holds **paper index points only**. Algo-owned rows leave it empty.
- New columns at the end: `PnlBasis`, `PnlInr`, `PnlKnown`, `EntryFill`, `ExitFill`, `Qty`,
  `IndexMovePtsNotPnl`, `Accounts` (formatted as `account:pnlInr(source)`, separated by `;`).

### Telegram (closing message)

- **Algo-owned trade:** the message leads with `💰 Result: +₹1,070.00`, then one line per account:
  - lots, entry fill → exit fill, ₹ result;
  - "exit price from broker trade book" or "exit price unknown" where relevant.

  When `pnlKnown` is false, a note says the total excludes the accounts whose exit price is
  unknown. The index figure is shown only as "Index move, signal entry to exit (not your P&L)".
  Without the fields, the message says "₹ P&L not reported by the Algo".
- **Paper trade:** the same points message as before, labelled "Paper result in index points".
- **`CARRY_EXIT`:** the same ₹ treatment. The index move is labelled "reference to exit (not your
  P&L)".

### Status GET

`GET /api/tv-webhook?status=1`, and the default GET, now start with `lastResult`:

| Field | Meaning |
|---|---|
| `headline` | e.g. `+₹1,070.00`, `+₹640.00 (incomplete: …)`, `₹ P&L not reported by the Algo`, or `-74 pts (paper result in index points)` |
| `basis` | `ALGO_INR` or `PAPER_INDEX_POINTS` |
| `pnlInr`, `pnlKnown`, `accounts` | The Algo's figures |
| `paperIndexPts` | Paper trades only |
| `indexMovePtsNotPnl` | Algo-owned trades only; context, not P&L |
| `exitReason`, `closeReason`, `tradeId`, `closedAt` | Trade details |

### Running totals

`pnlContribution(record)` in `src/algoPnl.js` is the rule for anything that adds up P&L:
- an Algo-owned record counts **₹ only when `pnlKnown === true`**;
- a paper record counts index points;
- the two units are never summed together.

No server-side running total of trade P&L exists today. The dashboard's carry win rate and net
points come from the EOD *signal* track record (`eodHistory.gapPts`), not from executed trades.

## Owner's carry-or-close choice (Algo-originated carry, 2026-12-23)

The Algo can ask the owner on Telegram at 15:20 whether to carry an open intraday flow position
overnight (nifty-algo `docs/flow-bridge.md` §15). Scanner side:

- `/api/poll` answers with `carryRead` (`src/carryBridge.js` `buildCarryRead`): the latest
  `eodDecision` as `{category BTST|STBT|NO_CARRY, verdict, score, agreement, stopLoss,
  unverifiedGroups, closingFlowPending, at, time}`. The VM poller keeps the last one. Only present
  when the snapshot has an EOD decision.
- When the owner chose Carry, the Algo converts the position and sends `CARRY_FILLED` with
  `origin: "owner_choice"` and `ownerChoice {verdict, dir, spot, sl, score, agreement, flowId,
  readCategory, readTime, readStatus, stopSource, tapped}`. No `CARRY_ENTRY` came from here, so
  `handleCarrySync` adopts it as `nifty:carry:active` (status FILLED, `origin: "owner_choice"`),
  Telegram "CARRY HELD BY YOUR CHOICE". From then on it is an ordinary open carry: the scanner's
  own dispatch is blocked ("previous carry … is still open") and the next morning's `CARRY_EXIT`
  closes it into the history and scorecard.
- While the scanner's own `CARRY_ENTRY` is being sent (its carry is PENDING, recorded at most
  60 s ago: `DISPATCH_GRACE_MS`), the owner carry gets 503 `CARRY_DISPATCH_IN_FLIGHT`, with no
  alarm. The dispatch's outcome is recorded within seconds and the Algo's sync-back retries a 5xx
  for about a minute. When every carry account held the converted trade, the Algo rejects the
  scanner's carry and a retry adopts the owner carry. If an account that did not hold it accepts
  the scanner's carry, or its outcome is UNKNOWN, the retry ends in the 409 below. Before
  2026-12-27 this was always a 409, which the Algo drops for good.
- Refused while another carry is open (ACCEPTED, UNKNOWN, FILLED, or PENDING for more than 60 s):
  409 `CARRY_ALREADY_OPEN`, loud Telegram; state unchanged. The same report twice at once is
  adopted once (the second is a duplicate).
  A `CARRY_FILLED` for an unknown id without `origin` is still `TRADE_ID_MISMATCH`.
- Writers of `nifty:carry:active` (2026-12-27). A new carry (the dispatcher's PENDING, an
  adopted owner carry) is recorded only if none is (SET NX, atomic); if an owner carry got in
  first, the dispatcher sends nothing ("Carry not sent — carry … was recorded first"); while that
  carry is open the carry status line shows it, and once it is closed the line for that date says
  "Not sent: …". If the record cannot be written or confirmed, nothing is sent either ("Carry NOT
  sent — could not record …"). After the Algo's answer the dispatcher reads the record
  again and writes its outcome only while it is still its own PENDING carry, so a `CARRY_FILLED` /
  `CARRY_FAILED` that arrived before the answer stands. The read and the write are two steps: a
  `CARRY_FAILED` landing between them is caught by its marker and the record is released again;
  a `CARRY_FILLED` landing there (one Redis round trip) can still be reset to ACCEPTED (the
  morning `CARRY_EXIT` still closes it). If that read fails, the outcome is written as before.
  If another carry is recorded and the Algo accepted the scanner's, a loud Telegram says so.
  `CARRY_FAILED` and `CARRY_EXIT` remove the record only while it is still their carry.

## The Turn Tracker's reading in the answer to a push (2026-12-29)

An answer to a pushed snapshot (never to any other caller) carries `turn` (`src/turnRead.js` `buildTurnRead`):
`{status, stage, direction, at, now {kind, time, minutes, price}, extreme {kind, time, minutes, price}, stop,
futuresExpiry}`. It is the object behind the Turn Tracker panel and its Telegram message, for this very snapshot (`at`),
futures prices throughout; nothing is decided here. nifty-algo's LIKELY spread (`live/likely_spread.py`) reads it once a minute
and applies the scorecard's rule itself: the first `LIKELY_TURN` for each `direction` and `extreme.minutes`.
Absent while the market is closed or when the tracker gave nothing. Test: `test/turnRead.test.js`.
