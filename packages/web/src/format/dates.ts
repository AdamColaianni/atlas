/**
 * Calendar arithmetic and labels for the screens. A date is a `YYYY-MM-DD`
 * string, as core stores it; an instant is an ISO 8601 time. Nothing here
 * decides what "today" is: that comes from the copy (`getSettings().today`),
 * counted in the user's time zone.
 */

export function addDays(date: string, days: number): string {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

/** Whole days from `from` to `to`; negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000);
}

/** `YYYY-MM` of a date. */
export function monthOf(date: string): string {
  return date.slice(0, 7);
}

export function addMonths(month: string, months: number): string {
  const [year, number] = month.split('-').map(Number) as [number, number];
  const shifted = new Date(Date.UTC(year, number - 1 + months, 1));
  return shifted.toISOString().slice(0, 7);
}

/** First and last day of a `YYYY-MM` month. */
export function monthBounds(month: string): { start: string; end: string } {
  const [year, number] = month.split('-').map(Number) as [number, number];
  return { start: `${month}-01`, end: new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10) };
}

/** 0 is Sunday. */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/** The first day of the week a date falls in. Weeks start on Monday unless told otherwise. */
export function weekStart(date: string, startsOn: Weekday = 1): string {
  const day = new Date(`${date}T00:00:00.000Z`).getUTCDay();
  return addDays(date, -((day - startsOn + 7) % 7));
}

export function isDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

// ---------------------------------------------------------------- values

/** A calendar date, ready to show. */
export interface DateValue {
  readonly date: string;
  /** "Wed, Mar 10". The year is added when it is not this year's: "Wed, Mar 10, 2028". */
  readonly label: string;
  /** "Wednesday, March 10, 2027". */
  readonly long: string;
  /** Days from today: 0 today, negative in the past. Zero when `when` is `unknown`. */
  readonly fromToday: number;
  /** `unknown`: the value is not a date (a scrubbed or damaged field). `label` and `long` are then the value as stored. */
  readonly when: 'past' | 'today' | 'future' | 'unknown';
}

/** An instant, ready to show in the user's time zone. */
export interface InstantValue {
  /** The ISO time as stored. */
  readonly at: string;
  /** The calendar date it falls on in the user's time zone. */
  readonly day: DateValue;
  /** "3:00 PM". Empty when the value is not a time. */
  readonly time: string;
  /** "Wed, Mar 10, 3:00 PM". */
  readonly label: string;
}

export interface MonthValue {
  /** `YYYY-MM`. */
  readonly month: string;
  /** "March 2027". */
  readonly label: string;
  readonly start: string;
  readonly end: string;
}

export interface Formatter {
  readonly timeZone: string;
  readonly today: string;
  readonly locale: string;
  date(date: string): DateValue;
  instant(at: string): InstantValue;
  month(month: string): MonthValue;
  /** "Mar 8 – 14", "Mar 29 – Apr 4", "Dec 28, 2027 – Jan 3, 2028". */
  range(start: string, end: string): string;
}

export interface FormatterOptions {
  /** IANA zone from the settings. */
  readonly timeZone: string;
  /** Today in that zone, from the settings. */
  readonly today: string;
  /** Default `en-US`. */
  readonly locale?: string;
}

/**
 * Labels in the user's time zone. Calendar dates are formatted as the dates
 * they are (never shifted by a zone); instants are placed in `timeZone`.
 *
 * The calendar is always the Gregorian one with Latin digits, whatever the
 * locale's own is: core's dates are Gregorian, and a year read off another
 * calendar would be a different date. A value that is not a date or a time
 * never throws: it comes back with `when: 'unknown'` and the stored text as
 * its label, so nothing reaches a render as an exception.
 */
export function createFormatter(options: FormatterOptions): Formatter {
  const { timeZone, today } = options;
  const locale = options.locale ?? 'en-US';
  const year = today.slice(0, 4);
  // Calendar dates are formatted at UTC noon in UTC, so no zone can move them to the day before.
  const GREGORIAN = { calendar: 'gregory', numberingSystem: 'latn' } as const;
  const calendar = (parts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat => new Intl.DateTimeFormat(locale, { ...parts, ...GREGORIAN, timeZone: 'UTC' });
  const short = calendar({ weekday: 'short', month: 'short', day: 'numeric' });
  const shortYear = calendar({ weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const long = calendar({ weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  const monthLabel = calendar({ month: 'long', year: 'numeric' });
  const monthDay = calendar({ month: 'short', day: 'numeric' });
  const monthDayYear = calendar({ month: 'short', day: 'numeric', year: 'numeric' });
  const dayOnly = calendar({ day: 'numeric' });
  const zoned = (parts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat => {
    try {
      return new Intl.DateTimeFormat(locale, { ...parts, ...GREGORIAN, timeZone });
    } catch {
      return new Intl.DateTimeFormat(locale, { ...parts, ...GREGORIAN, timeZone: 'UTC' });
    }
  };
  const clock = zoned({ hour: 'numeric', minute: '2-digit' });
  const zonedDay = zoned({ year: 'numeric', month: '2-digit', day: '2-digit' });
  const noon = (date: string): Date => new Date(`${date}T12:00:00.000Z`);

  const unknown = (value: unknown): DateValue => {
    const text = typeof value === 'string' ? value : String(value);
    return { date: text, label: text, long: text, fromToday: 0, when: 'unknown' };
  };

  const date = (value: string): DateValue => {
    if (!isDate(value)) return unknown(value);
    const fromToday = daysBetween(today, value);
    const at = noon(value);
    return {
      date: value,
      label: (value.slice(0, 4) === year ? short : shortYear).format(at),
      long: long.format(at),
      fromToday,
      when: fromToday === 0 ? 'today' : fromToday < 0 ? 'past' : 'future',
    };
  };

  return {
    timeZone,
    today,
    locale,
    date,
    instant(at: string): InstantValue {
      const moment = new Date(at);
      if (typeof at !== 'string' || Number.isNaN(moment.getTime())) return { at, day: unknown(at), time: '', label: typeof at === 'string' ? at : String(at) };
      const parts = zonedDay.formatToParts(moment);
      const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
      const day = date(`${pick('year')}-${pick('month')}-${pick('day')}`);
      const time = clock.format(moment);
      return { at, day, time, label: `${day.label}, ${time}` };
    },
    month(month: string): MonthValue {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { month, label: month, start: month, end: month };
      return { month, label: monthLabel.format(noon(`${month}-15`)), ...monthBounds(month) };
    },
    range(start: string, end: string): string {
      if (!isDate(start) || !isDate(end)) return `${start} – ${end}`;
      const sameYear = start.slice(0, 4) === end.slice(0, 4);
      if (!sameYear) return `${monthDayYear.format(noon(start))} – ${monthDayYear.format(noon(end))}`;
      const tail = start.slice(0, 4) === year ? '' : `, ${start.slice(0, 4)}`;
      if (start === end) return `${monthDay.format(noon(start))}${tail}`;
      if (start.slice(0, 7) === end.slice(0, 7)) return `${monthDay.format(noon(start))} – ${dayOnly.format(noon(end))}${tail}`;
      return `${monthDay.format(noon(start))} – ${monthDay.format(noon(end))}${tail}`;
    },
  };
}
