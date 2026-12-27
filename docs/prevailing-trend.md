# Prevailing trend and the 10:00 day range on a chart

Added 27-Dec-2026 at the owner's request. Display only: nothing here sends a message, makes a
decision or reaches the Algo.

## Prevailing trend (Fusion section, first panel)

The old first reading, the Turn Tracker, labels every counter-move from the day's high or low
(EARLY, LIKELY, CONFIRMED). On a falling day it could read "early bullish" and then "confirmed
bearish", which confused readers. The prevailing trend replaces it at the top of the section and holds
until an important level breaks (`src/dayBias.js`, `src/DayBiasPanel.jsx`).

- **Price reference: the opening range**, 09:15 to 09:30. The server saves NSE's official day high and
  low as they stood at 09:30 (`stepOpeningRange`, kept in the positioning document next to the 10:00
  range, no extra Redis calls). If that was not saved, the dashboard's one-minute readings are used
  and the panel says so; they can miss the opening print (24-Dec: official high 25,496 at the open,
  highest reading 25,465).
- **Set**: the first 5-minute close more than 0.05% beyond one side of the range.
- **Flip**: only a 5-minute close as far beyond the *other* side (the flip level on the panel). Going
  back inside the range does not change it.
- **Positioning grades it, never sets or flips it**: futures build-up against the previous close and
  option flow since the open (bullish or bearish lean). The verdict is agrees, does not agree, mixed or
  neutral. Earlier studies found positioning mostly restates price, so it only grades.
- **Tested** on 1,219 sessions (2022 to 11-Dec-2026, 5-minute bars): set on 96% of days, by 10:30 on
  73%; about 0.28 changes a day (one every 3-4 days). At 12:00 it matched the day's close against its
  open 78% of the time, but the rest of the day went its way only 55%. It describes the day; it is
  not a forecast.
- The Turn Tracker is still there, folded under "Turn watch", with a line saying whether the current
  turn runs with the prevailing trend or against it.

## Hidden by default

The Institutional radar and the Weekly outlook are hidden behind a "Show them" switch (kept per
browser). Neither showed an edge in the Nov-Dec 2026 signal audits: radar calls were right 33% of the
time, weekly down calls 0 of 4. The strike table and chart in the positioning panel are folded too.

## The 10:00 day range on a TradingView chart

`nifty_day_range_10am.pine` draws the same 50% and 80% bands as the dashboard's "Day range fixed at
10:00" card. Open the Pine Editor in TradingView, paste the file, save it and add it to a 1-15 minute
chart of NSE:NIFTY. It reads India VIX from NSE:INDIAVIX.

- At 10:00 it takes the 10:00 price, the day's high and low so far and VIX, and keeps the bands
  unchanged to 15:30. The latest day's levels extend to the right edge with their values. A table
  shows the levels, whether the band has held since 10:00, and how often it held on the days loaded
  on the chart.
- **Check (27-Dec-2026).** The script, the dashboard's JavaScript model and the stored dashboard band
  agree to within 1 point for the same inputs. On 24-Dec the dashboard's 10:00 reading was 25,376.7 and
  the 5-minute bar closed at 25,386.35, so TradingView's bands sit about 10 points higher.
- **How it held** on TradingView 5-minute data, 1-Dec-2025 to 23-Dec-2026 (263 whole days): the 80% band
  held the whole rest of the day on 223 days (85%), the 50% band on 138 (52%); the close finished inside
  the 80% band on 239 days (91%) and inside the 50% band on 203 (77%). Most of those days were in the
  model's fitting data, so the fair figure is still the walk-forward one: 79-84% for the 80% band and
  47-58% for the 50% band. On the 9 sessions after the model's data ends (14-24 Dec) the 80% band
  held 9 of 9 and the 50% band 5 of 9.
