/**
 * Swing levels and the "short on rise" paper test (owner 17-Dec-2026). DISPLAY AND MEASUREMENT ONLY:
 * nothing here feeds a decision, an alert or an order.
 *
 * Nifty spot in 5-minute bars, three 125-minute candles a day (09:15-11:20, 11:20-13:25, 13:25-15:30), as
 * on a 125m chart (owner 18-Dec-2026; the study used 09:15-11:15 / 11:15-13:15 / 13:15-15:30 blocks, which
 * over Dec-2025..Dec-2026 gave the same swings bar one extra high). Entry still waits for a 15m close.
 * A swing high/low is a 125m candle beyond the SWING_N candles on each side, so it is known SWING_N
 * candles later. Short side (the long side is the same on mirrored prices):
 *   setup    a finished block closes below the last known swing low; once per swing low
 *   leg      from the highest price since the last known swing high down to the running low
 *   zone     50% to 78.6% of the leg; a 15m bar reaching 78.6% drops the idea
 *   entry    price has been in the zone and a 15m bar closes back below 50%: next bar's open
 *   exits    stop 10 pts above the visit's high, target the leg low, else the close 15 blocks later
 *   expiry   no entry within 9 blocks of the break
 * Study on 2023-26 (same rules, 6 pts cost): 26 shorts, +38 pts on average, +/- 78, about 3 in 4 stopped;
 * 23 longs, -34 pts. Many versions were tried, so the short is a lead, not an edge.
 */
export const SWING_N = 4;
export const SWING_KEY = "nifty:swinglv:v2"; // v2: 5m bars for 125m candles (v1 held 15m bars)
export const SWING_KEEP_DAYS = 60; // sessions of bars kept
export const PAPER_FROM = "2026-12-18"; // only breaks after the rules were fixed count
export const PAPER_COST = 6;
export const PAPER_MIN_SAMPLE = 30;
const ZONE_FROM = 0.5;
const ZONE_TO = 0.786;
const FIB_618 = 0.618;
const LIVE_BLOCKS = 9;
const HOLD_BLOCKS = 15;
const STOP_PAD = 10;
const WARM_UP = 30; // blocks: earlier breaks depend on where the stored history starts
const OPEN_MIN = 555;
const CASH_CLOSE = 930;

const r2 = (v) => Math.round(v * 100) / 100;
const num = (v) => (v !== null && v !== undefined && v !== "" && Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : null);
const BAR = 5; // minutes per stored bar
const blockOf = (m) => (m < 680 ? 0 : m < 805 ? 1 : 2); // 125m candles split at 11:20 and 13:25
const BLOCK_LAST_BAR = [675, 800, 925]; // the last 5m bar of each 125m candle
const closesQuarter = (m) => (m - OPEN_MIN) % 15 === 15 - BAR; // this 5m bar ends a 15m candle
const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** Timeline ticks ({minutes, spot, futCombinedOI, synthetic}) -> finished bars [m, o, h, l, c, oi]. */
export function barsFromTicks(ticks) {
  const t = (Array.isArray(ticks) ? ticks : [])
    .filter((p) => p && p.synthetic !== true && Number.isFinite(Number(p.minutes)))
    .map((p) => ({ m: Number(p.minutes), s: num(p.spot), o: num(p.futCombinedOI) })).sort((a, b) => a.m - b.m);
  if (!t.length) return [];
  const lastMin = t[t.length - 1].m;
  const px = t.filter((p) => p.s !== null && p.m >= OPEN_MIN && p.m < CASH_CLOSE);
  const bars = new Map();
  px.forEach((p, i) => {
    // A single bad print (over 0.6% from the middle of its neighbours) is left out.
    const near = px.slice(Math.max(0, i - 2), i + 3).map((x) => x.s).sort((a, b) => a - b);
    if (near.length >= 3 && Math.abs(p.s / near[near.length >> 1] - 1) > 0.006) return;
    const m = OPEN_MIN + BAR * Math.floor((p.m - OPEN_MIN) / BAR);
    const b = bars.get(m);
    if (!b) bars.set(m, [m, p.s, p.s, p.s, p.s, p.o]);
    else { b[2] = Math.max(b[2], p.s); b[3] = Math.min(b[3], p.s); b[4] = p.s; b[5] = p.o ?? b[5]; }
  });
  return [...bars.values()].filter((b) => lastMin >= b[0] + BAR - 1);
}

/** Compact scorecard series ({m, s, o}) -> the same bars. */
export const barsFromSeries = (s) => barsFromTicks((s?.m || []).map((minutes, i) => ({ minutes, spot: s.s?.[i], futCombinedOI: s.o?.[i] })));

/**
 * Minute prices miss the true high and low (by 22 pts on 11-Dec-2026, enough to call a swing low broken
 * that held). A swing high or low beats SWING_N blocks on each side, more than a day, so it is always
 * its day's own high or low: put the official ones (swing day summary, NSE index quote) on those bars.
 * Only a quote that passed its checks carries `source`; without one the bars stay as recorded. When the
 * day's high or low is the close itself it may be the closing-session print, which no 15m candle traded
 * (7-Dec-2026: 65 pts above): that side stays as recorded too.
 */
export function applyOfficial(bars, spot) {
  if (!bars?.length || !spot?.source || num(spot.high) === null || num(spot.low) === null) return bars;
  const hi = spot.high === spot.close ? Math.max(...bars.map((b) => b[2])) : Number(spot.high);
  const lo = spot.low === spot.close ? Math.min(...bars.map((b) => b[3])) : Number(spot.low);
  if (hi <= lo) return bars;
  const fit = (v) => Math.min(hi, Math.max(lo, v));
  const out = bars.map(([m, o, h, l, c, oi]) => [m, fit(o), fit(h), fit(l), fit(c), oi]);
  out.reduce((a, b) => (b[2] > a[2] ? b : a))[2] = hi;
  out.reduce((a, b) => (b[3] < a[3] ? b : a))[3] = lo;
  return out;
}

/** days { date: bars } -> flat bars and blocks; dir -1 mirrors prices so one set of rules serves both sides. */
function build(days, dir) {
  const B = [];
  for (const date of Object.keys(days).sort()) {
    for (const [m, o, h, l, c, oi] of days[date] || []) {
      B.push(dir > 0 ? { date, m, o, h, l, c, oi } : { date, m, o: -o, h: -l, l: -h, c: -c, oi });
    }
  }
  const K = [];
  B.forEach((b, i) => {
    const q = blockOf(b.m);
    const k = K[K.length - 1];
    if (k && k.date === b.date && k.q === q) { k.h = Math.max(k.h, b.h); k.l = Math.min(k.l, b.l); k.c = b.c; k.e = i; } else K.push({ date: b.date, q, h: b.h, l: b.l, c: b.c, s: i, e: i });
  });
  const tail = K[K.length - 1];
  const done = tail && B[tail.e].m < BLOCK_LAST_BAR[tail.q] ? K.length - 1 : K.length; // finished blocks
  const W = Array.from({ length: SWING_N }, (_, i) => i + 1);
  const H = [];
  const L = [];
  for (let i = SWING_N; i + SWING_N < done; i++) {
    if (W.every((j) => K[i].h >= K[i - j].h && K[i].h > K[i + j].h)) H.push(i);
    if (W.every((j) => K[i].l <= K[i - j].l && K[i].l < K[i + j].l)) L.push(i);
  }
  return { B, K, H, L, done };
}
const known = (A, i) => A.filter((x) => x + SWING_N <= i).slice(-2);

/** One short setup (mirrored for longs) from the bar after the break. Mirrored prices in, mirrored out. */
function follow({ B, K, done }, s) {
  const lastBlock = s.i + LIVE_BLOCKS;
  const end = K[Math.min(K.length - 1, lastBlock)].e;
  let x = s.x;
  let ext = null;
  let touch = null;
  const at = (b) => ({ date: b.date, time: clock(b.m) });
  // The zone visit, for PCR after the close: first bar at 50%, last bar of the visit, how it ended.
  const visit = (j, how) => ({ how, from: { date: B[touch ?? j].date, m: B[touch ?? j].m }, to: { date: B[j].date, m: B[j].m } });
  for (let j = K[s.i].e + 1; j <= end; j++) {
    const b = B[j];
    const mid = x + (s.top - x) * ZONE_FROM;
    const far = x + (s.top - x) * ZONE_TO;
    if (b.h >= far) return { state: "DROPPED", low: x, done: at(b), visit: visit(j, "RAN_THROUGH") };
    if (b.h >= mid) { ext = ext === null ? b.h : Math.max(ext, b.h); if (touch === null) touch = j; }
    if (ext !== null && closesQuarter(b.m) && b.c < mid) { // a 15m close back below 50%
      const stop = ext + STOP_PAD;
      const e = B[j + 1];
      const v = visit(j, "REJECTED");
      if (!e) return { state: "ENTRY_NEXT", low: x, stop, target: x, visit: v };
      if (e.o >= stop || e.o <= x) return { state: "DROPPED", low: x, done: at(e), visit: v };
      const k0 = K.findIndex((k) => k.e >= j + 1);
      const endBlock = k0 + HOLD_BLOCKS;
      const base = { low: x, entry: e.o, entryAt: at(e), stop, target: x, visit: v };
      for (let q = j + 1; q <= K[Math.min(K.length - 1, endBlock)].e; q++) {
        const z = B[q];
        if (z.h >= stop) return { ...base, state: "STOP", exit: Math.max(z.o, stop), done: at(z) };
        if (z.l <= x) return { ...base, state: "TARGET", exit: x, done: at(z) };
      }
      if (endBlock < done) { const z = B[K[endBlock].e]; return { ...base, state: "TIME", exit: z.c, done: at(z) }; }
      return { ...base, state: "OPEN", mark: B[B.length - 1].c };
    }
    if (ext === null && b.l < x) x = b.l;
  }
  if (lastBlock < done) return { state: "EXPIRED", low: x, done: at(B[end]), ...(touch !== null ? { visit: visit(end, "STAYED") } : {}) };
  return { state: ext !== null ? "IN_ZONE" : "WAITING", low: x };
}

/** Every setup of both sides, oldest first. Points are after PAPER_COST. */
export function findSetups(days, { from = null, warmUp = WARM_UP } = {}) {
  const out = [];
  for (const dir of [1, -1]) { // 1: short on rise as is; -1: buy on dip on mirrored prices
    const d = build(days, dir);
    const { B, K, H, L, done } = d;
    const used = new Set();
    const real = (v) => (v === undefined || v === null ? null : r2(dir * v));
    for (let i = 10; i < done; i++) {
      const hs = known(H, i);
      const ls = known(L, i);
      if (hs.length < 2 || ls.length < 2) continue;
      const low = ls[1];
      if (!(K[i].c < K[low].l) || used.has(low)) continue;
      used.add(low);
      if (i < warmUp || (from && K[i].date < from)) continue;
      const leg = K.slice(hs[1], i + 1);
      const s = { i, top: Math.max(...leg.map((k) => k.h)), x: Math.min(...leg.map((k) => k.l)) };
      const f = follow(d, s);
      // Futures OI at the break against the previous session's last reading (front + next month).
      const prev = B.slice(0, K[i].e).filter((b) => b.date < K[i].date && b.oi).pop();
      const now = B.slice(K[i].s, K[i].e + 1).filter((b) => b.oi).pop();
      const pts = f.exit !== undefined ? f.entry - f.exit - PAPER_COST : f.mark !== undefined ? f.entry - f.mark - PAPER_COST : null;
      out.push({
        id: `${dir > 0 ? "S" : "L"}|${K[low].date}|${K[low].q}`, side: dir > 0 ? "SHORT" : "LONG",
        brokeOn: K[i].date, brokeAt: clock(B[K[i].e].m + BAR), level: real(K[low].l), top: real(s.top), low: real(f.low),
        steps: K[hs[1]].h < K[hs[0]].h, // lower high before a short, higher low before a long
        oiPct: prev && now ? r2(100 * (now.oi / prev.oi - 1)) : null,
        state: f.state, entry: real(f.entry), entryAt: f.entryAt || null, stop: real(f.stop), target: real(f.target),
        exit: real(f.exit), done: f.done || null, pts: pts === null ? null : Math.round(pts * 10) / 10,
        visit: f.visit || null,
      });
    }
  }
  return out.sort((a, b) => `${a.brokeOn}${a.brokeAt}`.localeCompare(`${b.brokeOn}${b.brokeAt}`));
}

/** The levels as they stand now, broken or not. side SHORT = sell a rise after a fall. */
export function currentLevels(days, side = "SHORT", livePrice = null) {
  const dir = side === "SHORT" ? 1 : -1;
  const { B, K, H, L, done } = build(days, dir);
  if (!H.length || !L.length) return { side, status: "WAIT" };
  const from = K[H[H.length - 1]].s;
  let t = from;
  for (let j = from; j < B.length; j++) if (B[j].h > B[t].h) t = j;
  let n = t + 1 < B.length ? t + 1 : null;
  if (n !== null) for (let j = n; j < B.length; j++) if (B[j].l < B[n].l) n = j;
  const live = num(livePrice) === null ? null : dir * Number(livePrice);
  const price = live ?? B[B.length - 1].c;
  if (n === null || price > B[t].h) return { side, status: "NO_LEG" };
  const top = B[t].h;
  const low = Math.min(B[n].l, price);
  if ((top - low) / Math.abs(top) < 0.004) return { side, status: "NO_LEG" };
  const kt = K.findIndex((k) => k.e >= t);
  const prior = L.filter((x) => x < kt).pop();
  const level = prior === undefined ? null : K[prior].l;
  const hit = level === null ? -1 : K.findIndex((k, i) => i > kt && i < done && k.c < level);
  const mid = low + (top - low) * ZONE_FROM;
  const far = low + (top - low) * ZONE_TO;
  const R = (v) => (v === null ? null : r2(dir * v));
  // Owner 18-Dec-2026: is a close past 50% / 61.8% (towards the leg's start) a pullback or a bounce?
  // Tested the same day (2023-26): not proven, see the card's note. Uses the leg as it stands now.
  const fib = low + (top - low) * FIB_618;
  // Only a close after the bar that made the leg's end counts: before that there is no pullback yet.
  const closeAt = (j) => (j === null || j <= n ? null : { date: B[j].date, time: clock(B[j].m + BAR), price: R(B[j].c), past50: B[j].c >= mid, past618: B[j].c >= fib });
  let dayJ = null;
  for (let j = B.length - 1; j >= 0 && dayJ === null; j--) if (B[j].m >= BLOCK_LAST_BAR[2] && j >= t) dayJ = j;
  const blockJ = done > 0 && K[done - 1].e >= t ? K[done - 1].e : null;
  // 2-hour structure from the last known swing highs and lows. Tested 18-Dec-2026 (see the card's note): one
  // step did no better than chance; two steps in a row beat it, on very few cases.
  const hs = H.filter((x) => x + SWING_N <= done).slice(-3);
  const ls = L.filter((x) => x + SWING_N <= done).slice(-3);
  const fall = (A, f, a) => A.length > a + 1 && K[A[A.length - 1 - a]][f] < K[A[A.length - 2 - a]][f];
  const rise = (A, f, a) => A.length > a + 1 && K[A[A.length - 1 - a]][f] > K[A[A.length - 2 - a]][f];
  const down = fall(hs, "h", 0) && fall(ls, "l", 0);
  const up = rise(hs, "h", 0) && rise(ls, "l", 0);
  const structure = down ? (dir > 0 ? "LOWER_HIGHS_LOWS" : "HIGHER_HIGHS_LOWS") : up ? (dir > 0 ? "HIGHER_HIGHS_LOWS" : "LOWER_HIGHS_LOWS") : "RANGE";
  // Steps in this side's own move (mirrored prices: always "falling"): 2 = two lower highs and two lower lows
  // in a row. Owner rule 18-Dec-2026: use 50% / 61.8% only with 2 steps; a range or 1 step did worse than chance.
  const steps = !down ? 0 : fall(hs, "h", 1) && fall(ls, "l", 1) ? 2 : 1;
  return {
    structure, steps, fibOn: steps >= 2, fib618: R(fib), dayClose: closeAt(dayJ), blockClose: closeAt(blockJ),
    side, status: "OK", price: R(price),
    top: R(top), topOn: B[t].date, low: R(low), lowOn: low < B[n].l ? null : B[n].date,
    zone: [R(mid), R(far)], // where the idea starts, and where it is dropped
    worstStop: R(far + STOP_PAD), target: R(low),
    worstRr: Math.round(((mid - low) / (far + STOP_PAD - mid)) * 10) / 10,
    level: R(level), levelOn: prior === undefined ? null : K[prior].date,
    confirmed: hit >= 0, confirmedOn: hit >= 0 ? K[hit].date : null,
    dipped: level !== null && hit < 0 && low < level,
    where: price < mid ? "BEFORE" : price < far ? "IN" : "PAST", toZone: Math.round(Math.abs(mid - price)),
  };
}

/**
 * Next-day watch (owner 21-Dec-2026, after the 18-Dec close in the zone and a week of futures short build-up
 * came before a fall on 21-Dec; owner: both directions, always). At a session's close, per side:
 *   zone     SHORT: the close is inside the short zone (50%..78.6% back up a fall, the leg as it stood at
 *            that close) and the day's high stayed below 78.6%. LONG: the mirror (50%..78.6% back down a
 *            rise, the day's low stayed above 78.6%).
 *   build-up over the last WATCH_LOOKBACK sessions futures OI (near + next, the day's last reading) rose while
 *            spot closed lower (SHORT: short build-up) or higher (LONG: long build-up); no deadband
 * Tested 21-Dec-2026 on 2023-26 (2-hour blocks, TradingView OI), with the move in the flag's direction:
 *   SHORT next day lower 58-61% of 19-26 (any day 47%, zone without build-up 36-41%); 3 days later 50-54%.
 *   LONG  next day higher 50-54% of 13-14 (any day 53%): nothing; 3 days later higher 69-71% (zone without
 *         build-up 59-63%, any leg 52-55%).
 * The two sides do not agree (one leans the next day, the other over 3 days) and the samples are small: not
 * proven either way. Shown and paper-logged for both sides.
 */
export const WATCH_FROM = "2026-12-21"; // paper log: closes after the rule was fixed (18-Dec was the example)
export const WATCH_LOOKBACK = 5;

const lastOi = (bars) => { for (let i = bars.length - 1; i >= 0; i--) if (num(bars[i][5]) !== null) return Number(bars[i][5]); return null; };
const finished = (bars) => Boolean(bars?.length) && bars[bars.length - 1][0] >= BLOCK_LAST_BAR[2];

/**
 * A session's close for the watch: the official NSE close when known (`closes`, from the swing day summary),
 * else the last 5m bar's close. The last bar is the last trade before the closing auction, not the close:
 * 18-Dec-2026 it read 25,809.7 against an official 25,728.55. The bars themselves keep the traded print.
 */
export function closeOf(days, date, closes = null) {
  const c = num(closes?.[date]);
  if (c !== null && c > 0) return c;
  const bars = days?.[date];
  return bars?.length ? bars[bars.length - 1][4] : null;
}

/** Official closes { date: close } from swing day summaries; only quotes that passed their checks (`source`). */
export function officialCloses(dates, sums) {
  const out = {};
  (dates || []).forEach((d, i) => {
    const s = sums?.[i];
    if (s?.date === d && s.spot?.source && num(s.spot.close) > 0) out[d] = Number(s.spot.close);
  });
  return out;
}

/** The watch of one side at the close of `date` (a finished session in `days`), or null when it cannot be judged. */
export function watchAt(days, date, side = "SHORT", closes = null) {
  const dates = Object.keys(days).sort().filter((d) => d <= date);
  const bars = days[date];
  if (dates[dates.length - 1] !== date || !finished(bars) || dates.length <= WATCH_LOOKBACK) return null;
  const short = side === "SHORT";
  const upTo = Object.fromEntries(dates.map((d) => [d, days[d]]));
  const lv = currentLevels(upTo, side);
  const close = closeOf(days, date, closes);
  const extreme = short ? Math.max(...bars.map((b) => b[2])) : Math.min(...bars.map((b) => b[3])); // high for a short, low for a long
  const ago = dates[dates.length - 1 - WATCH_LOOKBACK];
  const closeAgo = closeOf(days, ago, closes);
  const oiNow = lastOi(bars), oiAgo = lastOi(days[ago]);
  const buildUp = oiNow !== null && oiAgo !== null ? (short ? close < closeAgo : close > closeAgo) && oiNow > oiAgo : null;
  const ok = lv.status === "OK";
  // Real prices: the short zone runs up from zone[0] to zone[1]; the long zone runs down.
  const inZone = ok && (short ? close >= lv.zone[0] && close < lv.zone[1] && extreme < lv.zone[1] : close <= lv.zone[0] && close > lv.zone[1] && extreme > lv.zone[1]);
  return {
    id: `${side}|${date}`, side, date, on: Boolean(inZone && buildUp), inZone, buildUp,
    close: r2(close), closeSource: num(closes?.[date]) > 0 ? "OFFICIAL" : "LAST_TRADE", extreme: r2(extreme), zone: ok ? lv.zone : null, fib618: ok ? lv.fib618 : null,
    from: ago, closeFrom: r2(closeAgo), oiFrom: oiAgo, oiTo: oiNow,
    oiPct: oiNow !== null && oiAgo ? r2(100 * (oiNow / oiAgo - 1)) : null,
  };
}

/** Every finished close from `from` on where a side's watch was ON, with the next close and the close 3 sessions later. */
export function watchLog(days, from = WATCH_FROM, closes = null) {
  const dates = Object.keys(days).sort();
  const out = [];
  dates.forEach((d, i) => {
    if (d < from) return;
    for (const side of ["SHORT", "LONG"]) {
      const w = watchAt(days, d, side, closes);
      if (!w?.on) continue;
      const later = (k) => (dates[i + k] && finished(days[dates[i + k]]) ? closeOf(days, dates[i + k], closes) : null);
      const n1 = later(1), n3 = later(3);
      out.push({ ...w, next1: n1 === null ? null : r2(n1 - w.close), next3: n3 === null ? null : r2(n3 - w.close), complete: n3 !== null });
    }
  });
  return out;
}

/** Saved flags first (kept for good), then newer ones; an incomplete saved flag is replaced by a fresher one. */
export function mergeWatch(saved, fresh) {
  const key = (x) => x.id || `SHORT|${x.date}`;
  const by = new Map((Array.isArray(saved) ? saved : []).map((x) => [key(x), x]));
  for (const x of fresh) if (!by.get(key(x))?.complete) by.set(key(x), x);
  return [...by.values()].sort((a, b) => `${a.date}${a.side}`.localeCompare(`${b.date}${b.side}`));
}

/** Per side: flags, and how many moved the flag's way (lower for SHORT, higher for LONG) next day and 3 days later. */
export function tallyWatch(log) {
  const out = {};
  for (const side of ["SHORT", "LONG"]) {
    const s = log.filter((x) => (x.side || "SHORT") === side);
    const way = (v) => (side === "SHORT" ? v < 0 : v > 0);
    const one = s.filter((x) => x.next1 !== null), three = s.filter((x) => x.next3 !== null);
    out[side] = { flags: s.length, judged1: one.length, with1: one.filter((x) => way(x.next1)).length, judged3: three.length, with3: three.filter((x) => way(x.next3)).length };
  }
  return out;
}
/** "above 50%, below 61.8%"; above/below flip for the dip-buy side (a fall back into a rise). */
export function closeText(c, short) {
  const [past, not] = short ? ["above", "below"] : ["below", "above"];
  return `${c.past50 ? past : not} 50%, ${c.past618 ? past : not} 61.8%`;
}

/**
 * PCR (near expiry, put OI / call OI, as recorded each minute in the day document's flowPath { m, r })
 * over a zone visit: at the touch, highest, lowest, at the end. Recording began 17-Dec-2026, so older
 * visits get null. Owner request 18-Dec-2026: find the PCR range where retracements reject.
 */
export function pcrOfVisit(visit, flowByDate) {
  if (!visit?.from || !visit?.to) return null;
  const vals = [];
  for (const date of Object.keys(flowByDate || {}).sort()) {
    if (date < visit.from.date || date > visit.to.date) continue;
    const f = flowByDate[date];
    (f?.m || []).forEach((m, i) => {
      const r = num(f.r?.[i]);
      if (r === null) return;
      if (date === visit.from.date && m < visit.from.m) return;
      if (date === visit.to.date && m >= visit.to.m + BAR) return;
      vals.push(r);
    });
  }
  if (!vals.length) return null;
  return { touch: vals[0], high: Math.max(...vals), low: Math.min(...vals), end: vals[vals.length - 1], n: vals.length };
}

/** Puts PCR on new finished setups that had a zone visit, from the day documents of the visit's days. */
export async function addVisitPcr(list, { mget, dayKey }) {
  const need = list.filter((x) => x.visit && x.pcr === undefined);
  const dates = [...new Set(need.flatMap((x) => [x.visit.from.date, x.visit.to.date]))];
  if (!dates.length) return list;
  const docs = (await mget(dates.map(dayKey))) || [];
  const flow = {};
  dates.forEach((d, i) => { if (docs[i]?.date === d && docs[i].flowPath) flow[d] = docs[i].flowPath; });
  for (const x of need) {
    const span = Object.fromEntries(Object.entries(flow).filter(([d]) => d >= x.visit.from.date && d <= x.visit.to.date));
    x.pcr = pcrOfVisit(x.visit, span);
  }
  return list;
}

export const FINISHED = ["TARGET", "STOP", "TIME", "DROPPED", "EXPIRED"];
const TRADED = ["TARGET", "STOP", "TIME"];

/** Saved results first (kept for good), then anything newer from the bars. */
export function mergeTrades(saved, fresh) {
  const by = new Map((Array.isArray(saved) ? saved : []).map((x) => [x.id, x]));
  for (const x of fresh) if (!by.has(x.id)) by.set(x.id, x);
  return [...by.values()].sort((a, b) => `${a.brokeOn}${a.brokeAt}`.localeCompare(`${b.brokeOn}${b.brokeAt}`));
}

export function tallyTrades(trades) {
  const out = {};
  for (const side of ["SHORT", "LONG"]) {
    const m = trades.filter((x) => x.side === side && TRADED.includes(x.state));
    const total = m.reduce((a, x) => a + x.pts, 0);
    out[side] = { trades: m.length, wins: m.filter((x) => x.pts > 0).length, total: Math.round(total), avg: m.length ? Math.round(total / m.length) : null, tooFew: m.length < PAPER_MIN_SAMPLE };
  }
  return out;
}

/**
 * Bars for `dates`: missing ones from the scorecard day documents, all set to the official high and low
 * (read only). `closesOut`, when given, receives the official closes { date: close } for the watch.
 */
async function fillDays(stored, dates, { mget, dayKey, officialKey }, closesOut = null) {
  const days = { ...(stored || {}) };
  const missing = dates.filter((d) => !days[d]);
  if (missing.length) {
    const docs = (await mget(missing.map(dayKey))) || [];
    missing.forEach((d, i) => {
      const bars = docs[i]?.date === d ? barsFromSeries(docs[i].series) : [];
      if (bars.length) days[d] = bars;
    });
  }
  const have = dates.filter((d) => days[d]);
  if (have.length) {
    const sums = (await mget(have.map(officialKey))) || [];
    have.forEach((d, i) => { if (sums[i]?.date === d) days[d] = applyOfficial(days[d], sums[i].spot); });
    if (closesOut) Object.assign(closesOut, officialCloses(have, sums));
  }
  return days;
}

/**
 * Read for the page: past sessions' bars and the saved paper trades. Writes nothing. `saved` is what the
 * after-close save itself holds (missing days are rebuilt here, so `days` alone cannot show it ran).
 */
export async function readSwing({ get, mget, dayKey, officialKey, dates }) {
  const doc = await get(SWING_KEY);
  const kept = Object.keys(doc?.days || {}).sort();
  const saved = { through: kept.length ? kept[kept.length - 1] : null, days: kept.length, trades: (doc?.trades || []).length };
  const closes = {};
  const days = await fillDays(doc?.days, dates, { mget, dayKey, officialKey }, closes);
  return { days, closes, trades: doc?.trades || [], watch: doc?.watch || [], saved: { ...saved, watch: (doc?.watch || []).length } };
}

/**
 * After the close, once a day: add the session's bars and file every finished paper trade for good.
 * A date already stored returns at once, so a failed minute is simply retried by the next one.
 */
export async function saveSwingDay({ store, date, series, dates, dayKey, officialKey }) {
  try {
    const doc = await store.get(SWING_KEY);
    if (doc?.days?.[date]) return { status: "ALREADY" };
    const bars = barsFromSeries(series);
    if (!bars.length) return { status: "NO_BARS" };
    const closes = {};
    const all = await fillDays({ ...(doc?.days || {}), [date]: bars }, dates, { mget: store.mget, dayKey, officialKey }, closes);
    const keep = Object.keys(all).sort().slice(-SWING_KEEP_DAYS);
    const days = Object.fromEntries(keep.map((d) => [d, all[d]]));
    const saved = new Set((doc?.trades || []).map((x) => x.id));
    const fresh = findSetups(days, { from: PAPER_FROM }).filter((x) => FINISHED.includes(x.state) && !saved.has(x.id));
    await addVisitPcr(fresh, { mget: store.mget, dayKey });
    const trades = mergeTrades(doc?.trades, fresh);
    const watch = mergeWatch(doc?.watch, watchLog(days, WATCH_FROM, closes));
    await store.set(SWING_KEY, { days, trades, watch });
    return { status: "SAVED", days: keep.length, trades: trades.length, watch: watch.length };
  } catch (e) {
    return { status: "ERROR", error: e?.message };
  }
}
