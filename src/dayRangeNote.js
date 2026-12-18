/**
 * Where a signal's first target sits against the day's likely range (owner 17-Dec-2026).
 * INFORMATION ONLY: one line in the signal's Telegram message and a field stored with the signal.
 * No decision, veto, size or order reads it. The range is src/dayTypeModel.js, from the snapshot the
 * signal was checked against; it runs 09:45-14:45 only, so earlier and later signals carry no note.
 */
const fin = (v) => (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const band = (b) => {
  const lo = fin(b?.[0]);
  const hi = fin(b?.[1]);
  return lo > 0 && hi > lo ? [lo, hi] : null;
};

/** -> { t1, zone: "INSIDE_50"|"INSIDE_80"|"OUTSIDE_80", band50, band80 } or null. Never throws. */
export function dayRangeNote(dayType, target1, isoDate) {
  try {
    const t1 = fin(target1);
    // A frozen reading is the 14:45 one shown later; another date is an earlier session.
    if (!(t1 > 0) || dayType?.status !== "OK" || dayType.frozen || dayType.date !== isoDate) return null;
    const band50 = band(dayType.band50);
    const band80 = band(dayType.band80);
    if (!band50 || !band80) return null;
    const within = (b) => t1 >= b[0] && t1 <= b[1];
    return { t1, zone: within(band50) ? "INSIDE_50" : within(band80) ? "INSIDE_80" : "OUTSIDE_80", band50, band80 };
  } catch (e) {
    return null;
  }
}

/** The Telegram line, or null without a note. */
export function dayRangeLine(note) {
  if (!note?.band80 || !note.band50) return null;
  const f = ([a, b]) => `\`${a} – ${b}\``;
  const text = {
    INSIDE_50: `T1 \`${note.t1}\` is inside today's 50% spot range ${f(note.band50)}`,
    INSIDE_80: `T1 \`${note.t1}\` is in the outer part of today's likely spot range ${f(note.band80)}`,
    OUTSIDE_80: `T1 \`${note.t1}\` is outside today's likely spot range ${f(note.band80)}. Reaching it today would be unusual`,
  }[note.zone];
  return text ? `• *Day Range:* ${text}. Information only.` : null;
}
