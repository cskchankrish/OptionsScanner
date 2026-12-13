# Trend day or range day, and how far from here? (13 Dec 2026)

1,219 full NIFTY sessions, Jan 2022 to 11 Dec 2026, 5-minute bars with India VIX at the same minute
(Upstox public candles). Walk-forward: each year is judged by a model trained only on earlier years
(972 test days). `study.mjs` -> `results.txt`, `fit.mjs` -> `model.json` -> `src/dayTypeModel.js`.
An independent reviewer recomputed the headline numbers with separate code and found no look-ahead.

| Question | Answer |
|---|---|
| Range from now to the close (80% band) | Held 79-84% of days at every time tested; 77% on expiry days |
| Trend day? reading of 60% or more | Right 60% at 10:30, 70% at 13:00, 77% at 14:30 (normal day: 33%) |
| Trend day? reading of 20% or less | Still became a trend day 16% at 10:30, 11% at 13:00 |
| After a strong move, does the day go on the same way? | 49-57%: close to a coin flip |
| Can a big move in the REST of the day be foreseen? | Barely (AUC 0.54-0.60) |

Trend day = close at least 0.6 of the day's range and at least half a VIX-day away from the open.
Much of the late-day trend reading is what has already happened. It is not a reason to chase.
Untested: how many crore of option delta comes before a big move (per-strike recording from 14 Dec).
