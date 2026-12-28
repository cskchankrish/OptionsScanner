/**
 * The day's likely range as it stood at 10:00, kept unchanged to the close (owner 17-Dec-2026).
 * The moving range (src/dayTypeModel.js) answers "from now to the close"; this one is a steady map.
 * On 827 days (Apr-2023 to Dec-2026, previous close's VIX) the 10:00 80% band held to the close on 80%
 * of days and the 50% band on 50%. DISPLAY ONLY: no decision, message or order reads it. Pure.
 */
import { trendOddsAt } from "./dayTypeModel.js";

export const FIXED_FROM_MIN = 600; // 10:00
export const FIXED_TO_MIN = 615; // set late (no update at 10:00) up to 10:15, then not at all that day

const pos = (v) => (Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : null);
const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const r1 = (v) => Math.round(v * 10) / 10;

/**
 * @param {{ saved, dayType, date, minutes, spot, high, low }} i  saved: this function's last OK answer
 *   for the day or null; high and low: the day's official figures so far
 * @returns {{ status: "OK", ... } | { status: "EARLY"|"MISSED" }} only an OK answer is worth saving
 */
export function stepFixedRange({ saved, dayType, date, minutes, spot, high, low } = {}) {
  let f = saved?.status === "OK" && saved.date === date ? { ...saved } : null;
  if (!f) {
    if (!(minutes >= FIXED_FROM_MIN)) return { status: "EARLY" };
    if (minutes > FIXED_TO_MIN) return { status: "MISSED" };
    if (dayType?.status !== "OK" || dayType.frozen || dayType.date !== date) return { status: "EARLY" };
    // h0 / l0: the day's high and low when set. A later official extreme beyond them happened after that.
    // open, vix and trendP: the 10:00 day plan (src/dayPlan.js) — trend or range day, frozen with the range.
    const trendP = trendOddsAt(minutes, dayType);
    return { status: "OK", date, at: clock(minutes), price: dayType.price, band50: dayType.band50, band80: dayType.band80, h0: dayType.high, l0: dayType.low, hi: dayType.price, lo: dayType.price, broke: null, open: dayType.open ?? null, vix: dayType.vix ?? null, trendP: trendP === null ? null : Math.round(trendP * 1000) / 1000 };
  }
  const sane = (v) => (pos(v) && Math.abs(v - f.price) < f.price * 0.1 ? Number(v) : null);
  const s = sane(spot);
  const h = sane(high);
  const l = sane(low);
  f.hi = r1(Math.max(f.hi, s ?? f.hi, h !== null && h > f.h0 ? h : f.hi));
  f.lo = r1(Math.min(f.lo, s ?? f.lo, l !== null && l < f.l0 ? l : f.lo));
  // The first side broken, and the minute it was seen.
  if (!f.broke) {
    const side = f.hi > f.band80[1] ? "ABOVE" : f.lo < f.band80[0] ? "BELOW" : null;
    if (side) f.broke = { side, at: clock(minutes) };
  }
  return f;
}
