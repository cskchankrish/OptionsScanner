/**
 * Option positioning since the open (13-Dec-2026, owner request): strike by strike, what was added or
 * closed in calls and puts, as delta in rupees crore.
 *
 * DISPLAY ONLY. Nothing here feeds fusion, a veto, sizing, the EOD score, carry or an order. The daily
 * version was tested on 2019-2026 bhavcopy (research/hedgewall_eval): it mostly restates the price move
 * (the same-day return explains about 54% of it) and did not predict the next move.
 *
 * Delta of a change = |change in OI| x |option delta| x spot (shares -> crore). Its sign is the side
 * that is taken to have started it, read from OI and premium together:
 *   call: OI up + premium up = bought (long)      | OI up + premium down = written (short)
 *         OI down + premium up = short cover (long) | OI down + premium down = long unwind (short)
 *   put:  OI up + premium up = bought (short)     | OI up + premium down = written (long)
 *         OI down + premium up = short cover (short) | OI down + premium down = long unwind (long)
 * Who started a trade is inferred; the exchange does not publish it.
 *
 * Pure: no I/O, no clock reads. The strikes counted are fixed by the opening snapshot, so a move in
 * spot never changes which strikes are in the total.
 */
export const POS_DOC_VERSION = 1;
export const POS_BAND_PTS = 1000; // strikes kept, either side of the opening spot
export const POS_OPEN_MIN = 556; // 09:16: the first full minute of trading
export const POS_LATE_OPEN_MIN = 565; // a first snapshot after 09:25 is not "the open"
export const POS_RING_STEP = 5; // minutes between the snapshots kept for the 15 / 30 min windows
export const POS_HIST_STEP = 3; // minutes between chart points
export const POS_WINDOWS = Object.freeze([15, 30]);
export const POS_ROWS_EACH_SIDE = 8; // strikes sent to the table either side of spot
export const POS_MIN_STRIKES = 8;
export const POS_BALANCED_SHARE = 0.2; // net below 20% of gross = neither side leads
const RATE = 0.065;
const DIV_YIELD = 0.012;
const CR = 1e7;
const MIN_YEARS = 30 / (365 * 24 * 60); // 30 minutes: keeps delta finite at expiry

const fin = (v) => (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : NaN);
const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const cr = (v) => Math.round(v);

function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
/** Years from nowMs to 15:30 IST on an NSE-format expiry ("15-Dec-2026"); NaN when malformed. */
export function yearsToExpiry(expiry, nowMs) {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(String(expiry || "").trim());
  const mi = m ? MON[m[2].toLowerCase()] : undefined;
  if (mi === undefined) return NaN;
  const end = Date.UTC(Number(m[3]), mi, Number(m[1]), 10, 0); // 15:30 IST = 10:00 UTC
  return Math.max(MIN_YEARS, (end - nowMs) / (365 * 86400000));
}

/** Black-Scholes delta: call 0..1, put -1..0. NaN without a usable IV. */
export function optionDelta(type, spot, strike, ivPct, years) {
  const s = fin(spot);
  const k = fin(strike);
  const v = fin(ivPct) / 100;
  if (!(s > 0) || !(k > 0) || !(v > 0.01 && v < 3) || !(years > 0)) return NaN;
  const d1 = (Math.log(s / k) + (RATE - DIV_YIELD + (v * v) / 2) * years) / (v * Math.sqrt(years));
  const c = Math.exp(-DIV_YIELD * years) * normCdf(d1);
  return type === "CE" ? c : c - Math.exp(-DIV_YIELD * years);
}

/** Raw rows (NSE shape, OI in lots) -> { strike: [ceOi, ceLtp, peOi, peLtp] } near `spot`. */
export function snapshotStrikes(rows, spot, band = POS_BAND_PTS) {
  const out = {};
  for (const r of Array.isArray(rows) ? rows : []) {
    const k = fin(r?.strikePrice);
    if (!(k > 0) || !(Math.abs(k - spot) <= band)) continue;
    const v = [fin(r.CE?.openInterest), fin(r.CE?.lastPrice), fin(r.PE?.openInterest), fin(r.PE?.lastPrice)];
    if (!v.some((x) => x > 0)) continue;
    out[k] = v.map((x, i) => (Number.isFinite(x) ? (i % 2 ? Math.round(x * 100) / 100 : Math.round(x)) : null));
  }
  return out;
}

const CLASS = {
  CE: { "1,1": ["LONG_BUILD", 1], "1,-1": ["SHORT_BUILD", -1], "-1,1": ["SHORT_COVER", 1], "-1,-1": ["LONG_UNWIND", -1] },
  PE: { "1,1": ["LONG_BUILD", -1], "1,-1": ["SHORT_BUILD", 1], "-1,1": ["SHORT_COVER", -1], "-1,-1": ["LONG_UNWIND", 1] },
};
/** -> { cls, sign } ; cls null when OI or premium did not change (nothing to read). */
export function classifyLeg(type, dOi, dPrem) {
  const hit = CLASS[type]?.[`${Math.sign(dOi)},${Math.sign(dPrem)}`];
  return hit ? { cls: hit[0], sign: hit[1] } : { cls: null, sign: 0 };
}

/** Positioning between two snapshots. Deltas use the current spot and IV. */
export function comparePositions({ base, rows, spot, lotSize, expiry, nowMs }) {
  const years = yearsToExpiry(expiry, nowMs);
  const unit = (lotSize * spot) / CR;
  const byK = new Map((rows || []).map((r) => [Number(r?.strikePrice), r]));
  // IV of the other leg of the strike stands in for a leg whose IV is not quoted (deep in the money).
  const side = () => ({ added: 0, closed: 0, long: 0, short: 0, dOi: 0, premium: 0 });
  const tot = { CE: side(), PE: side() };
  let state = 0;
  let flow = 0;
  const table = [];
  for (const [ks, b] of Object.entries(base || {})) {
    const k = Number(ks);
    const r = byK.get(k);
    if (!r) continue;
    const row = { k };
    let used = false;
    for (const [type, oi0, p0, alt] of [["CE", b[0], b[1], "PE"], ["PE", b[2], b[3], "CE"]]) {
      const oi = fin(r[type]?.openInterest);
      const ltp = fin(r[type]?.lastPrice);
      const ivOwn = fin(r[type]?.impliedVolatility);
      const delta = optionDelta(type, spot, k, ivOwn > 1 ? ivOwn : r[alt]?.impliedVolatility, years);
      if (!Number.isFinite(oi) || oi0 === null || !Number.isFinite(delta)) continue;
      used = true;
      const dOi = oi - oi0;
      const dPrem = Number.isFinite(ltp) && p0 !== null ? ltp - p0 : 0;
      const c = classifyLeg(type, Math.round(dOi), Math.round(dPrem * 100) / 100);
      const size = Math.abs(dOi) * Math.abs(delta) * unit;
      const T = tot[type];
      if (c.sign > 0) T.long += size;
      if (c.sign < 0) T.short += size;
      if (dOi > 0) T.added += size; else T.closed += size;
      T.dOi += dOi;
      if (ltp > 0) T.premium += (oi * ltp * lotSize) / CR;
      state += oi * delta * unit;
      flow += dOi * delta * unit;
      row[type] = { oi: Math.round(oi), dOi: Math.round(dOi), ltp: Number.isFinite(ltp) ? ltp : null, dPrem: Math.round(dPrem * 100) / 100, cls: c.cls, cr: cr(c.sign * size) };
    }
    if (used) table.push(row);
  }
  if (table.length < POS_MIN_STRIKES) return null;
  table.sort((a, b) => b.k - a.k);
  const gC = tot.CE.long + tot.CE.short;
  const gP = tot.PE.long + tot.PE.short;
  const net = tot.CE.long + tot.PE.long - tot.CE.short - tot.PE.short;
  const gross = gC + gP;
  const out = (T) => ({ long: cr(T.long), short: cr(T.short), gross: cr(T.long + T.short), net: cr(T.long - T.short), added: cr(T.added), closed: cr(T.closed), dOi: Math.round(T.dOi), premium: cr(T.premium) });
  return {
    net: cr(net),
    gross: cr(gross),
    longPct: gross > 0 ? Math.round(((tot.CE.long + tot.PE.long) / gross) * 100) : null,
    lean: gross > 0 && Math.abs(net) >= POS_BALANCED_SHARE * gross ? (net > 0 ? "LONG" : "SHORT") : "BALANCED",
    heavier: gross <= 0 ? null : gP > gC ? "PUTS" : gC > gP ? "CALLS" : null,
    ratio: Math.min(gC, gP) > 0 ? Math.round((Math.max(gC, gP) / Math.min(gC, gP)) * 10) / 10 : null,
    calls: out(tot.CE),
    puts: out(tot.PE),
    state: cr(state),
    flow: cr(flow),
    strikes: table.length,
    table,
  };
}

const nearRows = (table, spot) => {
  if (!table.length) return [];
  let at = 0;
  table.forEach((r, i) => { if (Math.abs(r.k - spot) < Math.abs(table[at].k - spot)) at = i; });
  return table.slice(Math.max(0, at - POS_ROWS_EACH_SIDE), at + POS_ROWS_EACH_SIDE + 1);
};

/**
 * One minute: the stored day document + this minute's chain -> the document to store and the view.
 * @param {{ doc, date, minutes, rows, spot, lotSize, expiry, nowMs }} i  doc: null on the first minute
 * @returns {{ doc: object|null, view: object }} doc null = nothing to store
 */
export function stepPositioning({ doc, date, minutes, rows, spot, lotSize, expiry, nowMs }) {
  const wait = (message) => ({ doc: null, view: { status: "WAIT", message } });
  if (!(spot > 0) || !(lotSize > 0)) return wait("Waiting for the option chain.");
  if (minutes < POS_OPEN_MIN) return wait("Starts at 09:16, after the first full minute of trading.");
  const snap = snapshotStrikes(rows, spot, POS_BAND_PTS * 2);
  if (Object.keys(snap).length < POS_MIN_STRIKES) return wait("Waiting for the option chain.");
  const valid = doc && doc.v === POS_DOC_VERSION && doc.date === date && doc.expiry === expiry && doc.base?.k;
  const d = valid
    ? { ...doc, ring: [...(doc.ring || [])], hist: [...(doc.hist || [])] }
    : { v: POS_DOC_VERSION, date, expiry, base: { m: minutes, spot, k: snapshotStrikes(rows, spot) }, ring: [], hist: [] };
  if (minutes < d.base.m) return wait("Waiting for the next minute.");

  const pick = (base) => comparePositions({ base, rows, spot, lotSize, expiry, nowMs });
  const open = pick(d.base.k);
  if (!open) return wait("Waiting for the option chain.");
  const slim = (p) => ({ ...p, table: nearRows(p.table, spot) });

  const windows = {};
  for (const w of POS_WINDOWS) {
    // The snapshot closest to w minutes ago, at most half a ring step off.
    const s = d.ring.filter((r) => Math.abs(minutes - r.m - w) <= POS_RING_STEP / 2 + 0.5)
      .sort((a, b) => Math.abs(minutes - a.m - w) - Math.abs(minutes - b.m - w))[0];
    const p = s ? pick(s.k) : null;
    if (p) windows[w] = { from: clock(s.m), spotFrom: s.spot, ...slim(p) };
  }

  const last = d.ring[d.ring.length - 1];
  if (!last || minutes - last.m >= POS_RING_STEP) {
    const inBase = Object.fromEntries(Object.keys(d.base.k).filter((k) => snap[k]).map((k) => [k, snap[k]]));
    d.ring.push({ m: minutes, spot, k: inBase });
  }
  d.ring = d.ring.filter((r) => minutes - r.m <= Math.max(...POS_WINDOWS) + POS_RING_STEP);
  const point = [minutes, Math.round(spot * 10) / 10, open.net, open.calls.net, open.puts.net];
  const lastH = d.hist[d.hist.length - 1];
  if (!lastH || minutes - lastH[0] >= POS_HIST_STEP) d.hist.push(point);
  const hist = d.hist[d.hist.length - 1][0] === minutes ? d.hist : [...d.hist, point];

  return {
    doc: d,
    view: {
      status: "OK",
      date,
      at: clock(minutes),
      from: clock(d.base.m),
      lateStart: d.base.m > POS_LATE_OPEN_MIN,
      expiry,
      spot,
      spotFrom: d.base.spot,
      spotChange: Math.round((spot - d.base.spot) * 10) / 10,
      open: slim(open),
      windows,
      hist,
    },
  };
}

/** Redis key of a day's positioning document. */
export const positioningKey = (date, expiry) => `nifty:pos:${date}:${expiry}`;
/** The day's last good reading ("day" = day type and range, "pos" = puts against calls). */
export const positioningLastKey = (date, what) => `nifty:poslast:${date}:${what}`;
