# Day view and the 10:00 day range on a chart

Added 27-Dec-2026 as the prevailing trend and rebuilt as the day view on 28-Dec-2026, both at the
owner's request. It makes no decision and never reaches the Algo. The Turn Tracker Telegram carries
three lines from it.

## Day view (Fusion section, first panel)

One headline for the day, with the levels that will change it shown before they break
(`src/dayPlan.js`, `src/DayBiasPanel.jsx`). The 27-Dec rule changed the headline only when the far side
of the opening range broke. On 24-Dec-2026 that was 25,478, while the market had been turning back from
about 25,360 and later 25,300: too far away to be useful.

### When it decides

- **09:30 to 10:00: the morning read** (`src/dayBias.js`). The first 5-minute close more than 0.05%
  beyond one side of the opening range (09:15 to 09:30) sets it, and only a close as far beyond the
  other side changes it. The range is NSE's official day high and low as they stood at 09:30, saved by
  the server; if that was not saved, the one-minute readings are used, which can miss the opening print.
- **10:00: the plan for the day, fixed.** The trend-day odds at 10:00 (`trendOddsAt` in
  `src/dayTypeModel.js`) are saved with the 10:00 range. 42% or more is a trend day, in the direction of
  the move from the open. Below that is a range day, between the edges of the 10:00 50% band. A normal
  day is 33%.
- **From 10:00: the headline.** It changes only on a 15-minute close beyond one of the levels shown.

### What changes it

| Headline | A 15-minute close | Becomes |
|---|---|---|
| RANGING | outside the 10:00 range | LIKELY that way; the range plan is broken |
| LIKELY, after a broken range | back inside the range by 0.05% | RANGING |
| LIKELY, on a trend plan | past the middle of the opening range | plan cancelled; the range rules apply |
| LIKELY, either way | 0.05% beyond the last hour's other end (its high when bearish, its low when bullish) | EARLY the other way |
| EARLY | as far beyond the near end of the last hour | LIKELY again |

On 24-Dec-2026 it would have said TREND-DOWN DAY at 10:00 (odds 49%), failing above 25,455. The EARLY
BULLISH level then came down with the market: 25,400 at 11:00, 25,375 at noon, 25,354 at 13:00 and
25,306 at 15:00. It never broke.

### Also on the panel

- **Live trend odds** (from 10:15) next to the plan, with a warning when they disagree with the headline.
  "Trend day likely" while it says RANGING came up on 19% of days, and 64% of those ended as trend days;
  "range day likely" while it says LIKELY or EARLY on 14%, of which 10% did. The headline still waits
  for a level. Until 14:45 the card below gives the odds alone, so the page never shows two labels.
- **Value area**: where Nifty spent 70% of its minutes so far, in 5-point steps. It measures time, not
  traded volume. RANGING adds inside, above or below value.
- **Positioning grades the headline, never sets it**: futures build-up against the previous close and
  option flow since the open. Earlier studies found positioning mostly restates price.
- The Turn Tracker is folded under "Turn watch", with a note on how its turn sits with the day view.

### How good it is

972 sessions, 2023 to 11-Dec-2026, 5-minute bars. Each year was scored with odds from a model trained
only on earlier years.

| Known at 10:00 | Days | Ended as a trend day | 2026 alone |
|---|---|---|---|
| Any day | 972 | 32% | 36% |
| Range plan | 777 | 28% | 31% |
| Range plan with odds under 33% | 494 | 23% | 29% |
| Trend plan | 195 | 50%, all in the plan's direction | 48% |

- **Known only later.** A range plan whose band broke by 14:30 ended as a trend day 43% of the time,
  against 21% when it held. A trend plan cancelled by 14:30 (30% of them) became a trend day its way
  10% of the time, against 67% when it held. Part of that gap is the move itself.
- The headline changes about 0.9 times a day after 10:00, and not at all on 52% of days.
- **It is not a forecast of direction.** After LIKELY the rest of the day went that way 55% of the time,
  after EARLY 50%. The levels say when the plan stops being true; the label alone is close to a coin flip.

### When data is missing

- No 10:00 range (no update between 10:00 and 10:15): no plan that day, and the morning read stands.
- No opening range: the day's open is used as the level that cancels a trend plan.
- A 15-minute candle with no reading in its last 3 minutes does not count as a close.
- Before the open and on closed days the panel shows the last session, titled with its date. Sessions
  saved before 28-Dec-2026 have no stored odds, so their plan is worked out from the saved 10:00 range.

### In Telegram

Each Turn Tracker alert says what the day view is and whether the turn runs with it, the 10:00 plan and
where it fails, and the next level. The lines are read only when an alert goes out. If they cannot be
read, the alert goes out without them.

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
