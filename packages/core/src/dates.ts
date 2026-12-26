/** Date helpers. Dates are `YYYY-MM-DD` strings; times are ISO 8601 UTC. */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function isDateString(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function addDays(date: string, days: number): string {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

/** First and last day of a `YYYY-MM` month. */
export function monthBounds(month: string): { start: string; end: string } {
  const [year, monthNumber] = month.split('-').map(Number) as [number, number];
  const start = `${month}-01`;
  const end = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  return { start, end };
}

/** The same day of the month, whole months later. A day that month does not have becomes its last day: January 31 plus one is February 28 or 29. */
export function addMonths(date: string, months: number): string {
  const [year, month] = date.split('-').map(Number) as [number, number];
  const first = new Date(Date.UTC(year, month - 1 + months, 1)).toISOString().slice(0, 7);
  const last = monthBounds(first).end;
  const same = `${first}${date.slice(7)}`;
  return same < last ? same : last;
}

/** One formatter per time zone: building one is slow, and `dateInTimeZone` runs often. */
const dateFormatters = new Map<string, Intl.DateTimeFormat>();

function dateFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = dateFormatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    dateFormatters.set(timeZone, formatter);
  }
  return formatter;
}

/** The calendar date of an instant in a time zone (an IANA name, or `UTC`). */
export function dateInTimeZone(instant: Date, timeZone: string): string {
  if (timeZone === 'UTC') return instant.toISOString().slice(0, 10);
  const parts = dateFormatter(timeZone).formatToParts(instant);
  const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

const wallClocks = new Map<string, Intl.DateTimeFormat>();

/** What the clocks of a time zone are ahead of UTC at an instant, in milliseconds. */
function offsetAt(instant: number, timeZone: string): number {
  let clock = wallClocks.get(timeZone);
  if (clock === undefined) {
    const two = '2-digit';
    clock = new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: two, day: two, hour: two, minute: two, second: two });
    wallClocks.set(timeZone, clock);
  }
  const parts = clock.formatToParts(new Date(instant));
  const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
  return Date.parse(`${pick('year').padStart(4, '0')}-${pick('month')}-${pick('day')}T${pick('hour')}:${pick('minute')}:${pick('second')}.000Z`) - instant;
}

/** Noon of a calendar date in a time zone, as an ISO 8601 UTC time: the time stored for a day given without one. */
export function noonInTimeZone(date: string, timeZone: string): string {
  const noon = Date.parse(`${date}T12:00:00.000Z`);
  // The first offset is of a moment some hours away, on the other side of a clock change at worst. The second is of that noon.
  const near = noon - offsetAt(noon, timeZone);
  return new Date(noon - offsetAt(near, timeZone)).toISOString();
}

/**
 * Whether a value names a real IANA time zone, such as `America/Sao_Paulo` or
 * `UTC`. `Intl` also accepts UTC offsets like `+05:00`; those are not zones
 * and are refused, since an offset ignores daylight saving.
 */
export function isTimeZone(value: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** The time zone of the machine this code runs on, or `UTC` when it cannot be told. */
export function machineTimeZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return typeof zone === 'string' && isTimeZone(zone) ? zone : 'UTC';
}
