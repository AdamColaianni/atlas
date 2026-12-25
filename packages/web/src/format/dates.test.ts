import { describe, expect, it } from 'vitest';
import { addDays, addMonths, createFormatter, daysBetween, isDate, monthBounds, monthOf, weekStart } from './dates.js';

describe('calendar dates', () => {
  it('adds days across months, years, and leap days', () => {
    expect(addDays('2027-03-10', 1)).toBe('2027-03-11');
    expect(addDays('2027-12-31', 1)).toBe('2028-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28');
    expect(daysBetween('2027-03-10', '2027-03-17')).toBe(7);
    expect(daysBetween('2027-03-10', '2027-03-01')).toBe(-9);
  });

  it('knows months', () => {
    expect(monthOf('2027-03-10')).toBe('2027-03');
    expect(addMonths('2027-11', 3)).toBe('2028-02');
    expect(addMonths('2027-01', -1)).toBe('2026-12');
    expect(monthBounds('2028-02')).toEqual({ start: '2028-02-01', end: '2028-02-29' });
  });

  it('finds the start of a week, Monday unless told otherwise', () => {
    // 2027-03-10 is a Wednesday.
    expect(weekStart('2027-03-10')).toBe('2027-03-08');
    expect(weekStart('2027-03-08')).toBe('2027-03-08');
    expect(weekStart('2027-03-14')).toBe('2027-03-08');
    expect(weekStart('2027-03-10', 0)).toBe('2027-03-07');
  });

  it('tells a date from other text', () => {
    expect(isDate('2027-03-10')).toBe(true);
    expect(isDate('2027-3-10')).toBe(false);
    expect(isDate(20270310)).toBe(false);
  });
});

describe('labels', () => {
  const format = createFormatter({ timeZone: 'America/Sao_Paulo', today: '2027-03-10' });

  it('formats a calendar date as the date it is, in any zone', () => {
    for (const timeZone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'UTC']) {
      const one = createFormatter({ timeZone, today: '2027-03-10' }).date('2027-03-10');
      expect(one.label).toBe('Wed, Mar 10');
      expect(one.long).toBe('Wednesday, March 10, 2027');
      expect(one.when).toBe('today');
    }
  });

  it('adds the year when it is not this one, and counts from today', () => {
    expect(format.date('2028-03-10').label).toBe('Fri, Mar 10, 2028');
    expect(format.date('2027-03-08')).toMatchObject({ fromToday: -2, when: 'past' });
    expect(format.date('2027-03-20')).toMatchObject({ fromToday: 10, when: 'future' });
  });

  it('places an instant in the user\'s time zone', () => {
    // 01:30 UTC on the 11th is still the 10th in São Paulo.
    const instant = format.instant('2027-03-11T01:30:00.000Z');
    expect(instant.day.date).toBe('2027-03-10');
    expect(instant.time.replace(/\s/g, ' ')).toBe('10:30 PM');
    expect(instant.label.replace(/\s/g, ' ')).toBe('Wed, Mar 10, 10:30 PM');
    expect(createFormatter({ timeZone: 'Asia/Tokyo', today: '2027-03-10' }).instant('2027-03-11T01:30:00.000Z').day.date).toBe('2027-03-11');
  });

  it('falls back to UTC for a zone the runtime does not know', () => {
    expect(createFormatter({ timeZone: 'Nowhere/Nothing', today: '2027-03-10' }).instant('2027-03-10T12:00:00.000Z').day.date).toBe('2027-03-10');
  });

  it('never throws on what is not a date: the stored text is shown as it is', () => {
    for (const bad of ['', 'soon', '2027-13-45', 'not-a-date', '2027-03-10T25:00:00Z']) {
      const day = format.date(bad);
      expect(day).toMatchObject({ date: bad, label: bad, long: bad, when: 'unknown' });
      expect(Number.isNaN(day.fromToday)).toBe(false);
      const instant = format.instant(bad);
      expect(instant).toMatchObject({ at: bad, label: bad });
      expect(instant.day.when).toBe('unknown');
    }
    expect(() => format.range('nonsense', '2027-03-10')).not.toThrow();
    expect(() => format.month('2027-99')).not.toThrow();
    // A formatter whose own "today" is unreadable still formats.
    expect(() => createFormatter({ timeZone: 'UTC', today: 'never' }).date('2027-03-10')).not.toThrow();
  });

  it('is on the Gregorian calendar with Latin digits, whatever the locale\'s own', () => {
    for (const locale of ['th-TH', 'fa-IR', 'ar-SA', 'ja-JP-u-ca-japanese', 'en-US-u-ca-buddhist']) {
      const local = createFormatter({ timeZone: 'UTC', today: '2027-03-10', locale });
      const day = local.date('2027-03-14');
      // The stored date is the one shown: the year is 2027, never 2570 or 1405.
      expect(day.date).toBe('2027-03-14');
      expect(day.fromToday).toBe(4);
      expect(day.long, locale).toContain('2027');
      expect(day.long, locale).not.toMatch(/2570|1405|1448|\u0e50|[\u0660-\u0669\u06f0-\u06f9]/);
      const instant = local.instant('2027-03-14T12:00:00.000Z');
      expect(instant.day.date).toBe('2027-03-14');
      expect(instant.day.fromToday).toBe(4);
      expect(local.month('2027-03').label, locale).toContain('2027');
    }
  });

  it('labels months and ranges', () => {
    expect(format.month('2027-03')).toEqual({ month: '2027-03', label: 'March 2027', start: '2027-03-01', end: '2027-03-31' });
    expect(format.range('2027-03-08', '2027-03-14')).toBe('Mar 8 – 14');
    expect(format.range('2027-03-29', '2027-04-04')).toBe('Mar 29 – Apr 4');
    expect(format.range('2027-03-10', '2027-03-10')).toBe('Mar 10');
    expect(format.range('2028-03-08', '2028-03-14')).toBe('Mar 8 – 14, 2028');
    expect(format.range('2027-12-27', '2028-01-02')).toBe('Dec 27, 2027 – Jan 2, 2028');
  });
});
