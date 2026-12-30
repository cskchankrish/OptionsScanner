# Daily Telegram alerts (information only)

Three once-a-day messages, the first two added 27-Dec-2026 and the third 30-Dec-2026 at the owner's
request (`src/dailyAlerts.js`, called from `api/nifty-oi.js`). Telegram only: nothing reads them back. They feed no decision, veto, EOD score,
carry or Algo order.

## 1. Trend or range? Final reading (sent 14:45 to 15:00)

- **When the result is final.** The day type (`src/dayTypeModel.js`) is recomputed every minute from
  09:45 (trend odds from 10:15) and stops at 14:45. The dashboard then keeps the 14:45 reading. That
  reading is the final result, and it is sent once, between 14:45 and 15:00.
- **Why not earlier.** On 1,219 sessions (Jan-2022 to 11-Dec-2026) the label changed about 2.3 times a
  day between 10:15 and 14:30, and on 43% of days it changed three or more times. A "same label twice
  in a row" rule would have called Trend by about 13:00 (median), but 28% of those did not end as trend
  days. The 10:00 plan in `docs/prevailing-trend.md` is the early answer, with the level where it fails.
- **How good it is.** Walk-forward (each year scored by a model trained only on earlier years): a 14:30
  reading of Trend ended as a trend day 77% of the time, a reading of Range 7%, against 33% for any day.
- **What it is not.** A direction call. After a move of half a VIX day or more, the rest of the day went
  the same way only 49-57% of the time.

## 2. Price up, PCR down (sent 15:35 to 15:45)

- **Rule.** Nifty above the previous session's close, and the near-expiry PCR down 2% or more from the
  previous session's close reading (the daily point on the dashboard's PCR chart). A fall of 10% or
  more is called large.
- **Not on weekly expiry days** (Tuesday, or the trading day before a Tuesday holiday, from the exchange
  calendar). The expiring chain stops at 15:30 and the chart's daily point moves to next week's chain,
  so the two PCRs would come from different chains.
- **What the data says** (checked before building):

  | Series | Days like this | Next day down | Fell 1% or more |
  |---|---|---|---|
  | Dashboard PCR chart, Dec-2024 to 24-Dec-2026, PCR down 10%+ | 25 | 11 (up 14) | 1 |
  | Same, PCR down 2-10% | 12 | 4 (up 8) | 0 |
  | Same, every up day (for comparison) | 212 | 102 (48%) | 17 |
  | NSE bhavcopy 2009-2026, near chain, expiry days left out, PCR down 2%+ | 227 | 40% | 22 |
  | Same, every up day | 1,794 | 45% | 179 |

  The two examples that prompted the alert (16-Oct and 23-Dec-2026) were the two largest next-day
  falls among the 25 large-drop days. Across the history the pattern was followed by fewer falls than
  an ordinary up day, not more. Every message carries these numbers.
- **Pairing it with futures does not turn it into a signal** (checked 28-Dec-2026). NSE bhavcopy, 2009 to
  4-Dec-2026, expiry days left out: 2,066 up days, 293 of them with the PCR down 2% or more. There are
  more days than in the table above because the first day of each new weekly expiry is included.

  | The pattern, and also | Days | Next day down | Same days without the PCR fall |
  |---|---|---|---|
  | Nothing else | 293 | 39% | 45% |
  | Short build-up or long unwinding earlier in the week | 116 | 43% | 43% |
  | Short build-up or long unwinding the day before | 83 | 46% | 45% |
  | The same on 2 of the last 3 days | 84 | 46% | 46% |
  | Short covering on the day | 68 | 50% | 45% |
  | Long build-up on the day | 148 | 34% | 44% |
  | Close below the 20-day average | 72 | 50% | 47% |

  Twelve pairings were tried. None made a next-day fall clearly more likely than on the same kind of day
  without the PCR drop. Short covering looked best at 50%, but that came from 2009-17 (60%); in 2018-26 it
  was 44%. Over the next three days the results leaned the other way, if anything. Nothing was added to
  the alert.

## 3. Price down, PCR up (sent 15:35 to 15:45)

- **Rule.** Nifty below the previous session's close and the PCR up, by any amount (0.95 → 0.96 counts),
  on expiry days too. Two PCR pairs are read and either may be the one that rose (`src/pcrDay.js`):
  - the daily PCR shown on the page, now against the previous session's stored one. Around an expiry day
    the two come from different expiries or strike ranges;
  - one expiry on both days, all its strikes. Yesterday's open interest is today's minus the day's change.
- **What the data says** (179 down days, June 2025 to 24-Dec-2026): Nifty stood higher at 09:20 the next
  morning after 34 of 59 such days (58%), after the other down days 52% of the time. At the very first
  price it was a coin flip (49% and 51%).
- **The same reading is also a rule** (the owner's decision, 30-Dec-2026): no short is carried overnight
  (STBT) when Nifty is down on the day and either PCR pair is not lower. It sits in `calculateEODDecision`
  as a veto like the others, names itself on the card, in the 15:38 "nothing sent" message and, when the
  PCR rose, in this alert (an unchanged PCR stops the short too, but sends no alert). It never touches a
  BTST. If the reading cannot be made (no stored close for the previous session, no live PCR) a short is
  not sent either, and the card says so. A short call that was already sent stays the day's call, also when the Algo refused it; the texts then say so. On 59 rebuilt short calls the rule stopped 20: a
  bought option lost 11.8 points a unit on those and 2.9 on the 39 that were kept. It takes out some of
  the worse nights; it does not make the score good.
- Checked from 14:15, the first BTST/STBT message. Switch: `STBT_PCR_VETO=off`.

## Once a day, retries and switches

- Before sending, each alert claims a Redis key with `SET NX` (`nifty:alert:daytype-final:<date>`,
  `nifty:alert:pcr-divergence:<date>`, `nifty:alert:pcr-up-price-down:<date>`, kept 3 days). A failed send releases the claim, so the next
  minute in the window tries again. Outside the two windows the code does no I/O at all.
- It runs inside the live refresh, on the near chain only, after everything else in the refresh. Errors
  are caught and logged. It is skipped (and retried the next minute) when the request has less than 4
  seconds left.
- Switches (Vercel environment, then redeploy): `DAYTYPE_FINAL_ALERT=off`, `PCR_DIVERGENCE_ALERT=off`
  (both PCR messages; `false`, `0` and `no` also work).

## Known limits

- The 15:35 check compares a live PCR with the previous session's 15:45 close reading. Gaps of up to
  about 2% between a live reading and the close reading are normal, hence the 2% floor.
- Nifty's official close is set in the closing auction at about 15:40. At 15:35 the message uses the
  live index value and says so.
