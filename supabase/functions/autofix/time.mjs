// Time helpers. Everything internal is "minutes since local midnight of the shift date".

/** YYYY-MM-DD for "now + offsetDays" in the given IANA timezone. */
export function localDate(tz, offsetDays = 0, now = new Date()) {
  const d = new Date(now.getTime() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function weekday(dateStr) {
  return new Date(dateStr + 'T12:00:00Z').getUTCDay();
}

/** Offset (minutes) of tz vs UTC at a given date, e.g. +60 for Paris in winter. */
export function tzOffsetMin(tz, dateStr) {
  const d = new Date(dateStr + 'T12:00:00Z');
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(d).map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
  return Math.round((asUtc - d.getTime()) / 60000);
}

/**
 * Parse a Factorial clock value into minutes since local midnight of `dateStr`.
 * Accepts "HH:MM", "HH:MM:SS" or a full ISO datetime.
 */
export function toMin(value, dateStr, tz) {
  if (value === null || value === undefined || value === '') return null;
  const s = String(value);
  const hm = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (hm) return +hm[1] * 60 + +hm[2];
  const t = Date.parse(s);
  if (isNaN(t)) return null;
  const midnightUtc = Date.parse(dateStr + 'T00:00:00Z') - tzOffsetMin(tz, dateStr) * 60000;
  return Math.round((t - midnightUtc) / 60000);
}

/** Format minutes back in the same style Factorial used for this shift. */
export function fromMin(min, dateStr, tz, styleSample) {
  const hh = String(Math.floor(min / 60)).padStart(2, '0');
  const mm = String(min % 60).padStart(2, '0');
  if (!styleSample || /^\d{1,2}:\d{2}/.test(String(styleSample))) return `${hh}:${mm}`;
  const off = tzOffsetMin(tz, dateStr);
  const sign = off >= 0 ? '+' : '-';
  const oh = String(Math.floor(Math.abs(off) / 60)).padStart(2, '0');
  const om = String(Math.abs(off) % 60).padStart(2, '0');
  return `${dateStr}T${hh}:${mm}:00${sign}${oh}:${om}`;
}

export const hhmm = (min) =>
  min === null || min === undefined ? '—' : `${String(Math.floor(min / 60)).padStart(2, '0')}h${String(min % 60).padStart(2, '0')}`;

export const round = (min, step) => Math.round(min / step) * step;
