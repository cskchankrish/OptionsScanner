# Daily Telegram alerts (information only)

Two once-a-day messages, added 27-Dec-2026 at the owner's request (`src/dailyAlerts.js`, called from
`api/nifty-oi.js`). Telegram only: nothing reads them back. They feed no decision, veto, EOD score,
carry or Algo order.

## 1. Trend or range? Final reading (sent 14:45 to 15:00)

- **When the result is final.** The day type (`src/dayTypeModel.js`) is recomputed every minute from
  09:45 (trend odds from 10:15) and stops at 14:45. The dashboard then keeps the 14:45 reading. That
  reading is the final result, and it is sent once, between 14:45 and 15:00.
- **Why not earlier.** On 1,219 sessions (Jan-2022 to 11-Dec-2026) the label changed about 2.3 times a
  day between 10:15 and 14:30, and on 43% of days it changed three or more times. A "same label twice
  in a row" rule would have called Trend by about 13:00 (median), but wrongly 27% of the time.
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
  an ordinary up day, not more. Every message carries these numbers and ends "Information only — not
  advice and not a trade signal."

## Once a day, retries and switches

- Before sending, each alert claims a Redis key with `SET NX` (`nifty:alert:daytype-final:<date>`,
  `nifty:alert:pcr-divergence:<date>`, kept 3 days). A failed send releases the claim, so the next
  minute in the window tries again. Outside the two windows the code does no I/O at all.
- It runs inside the live refresh, on the near chain only, after everything else in the refresh. Errors
  are caught and logged. It is skipped (and retried the next minute) when the request has less than 4
  seconds left.
- Switches (Vercel environment, then redeploy): `DAYTYPE_FINAL_ALERT=off`, `PCR_DIVERGENCE_ALERT=off`
  (`false`, `0` and `no` also work).

## Known limits

- The 15:35 check compares a live PCR with the previous session's 15:45 close reading. Gaps of up to
  about 2% between a live reading and the close reading are normal, hence the 2% floor.
- Nifty's official close is set in the closing auction at about 15:40. At 15:35 the message uses the
  live index value and says so.
