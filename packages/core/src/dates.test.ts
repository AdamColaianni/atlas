import { afterEach, describe, expect, test, vi } from 'vitest';
import { addDays, dateInTimeZone, noonInTimeZone } from './dates.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('dateInTimeZone', () => {
  test('builds one formatter per time zone and keeps zones apart', () => {
    const Real = Intl.DateTimeFormat;
    const built = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locales, options) {
      return new Real(locales, options);
    });
    const instant = new Date('2026-12-21T12:00:00.000Z');
    for (let i = 0; i < 3; i += 1) {
      expect(dateInTimeZone(instant, 'Pacific/Kiritimati')).toBe('2026-12-22');
      expect(dateInTimeZone(instant, 'Pacific/Pago_Pago')).toBe('2026-12-21');
    }
    expect(dateInTimeZone(new Date('2026-12-21T10:30:00.000Z'), 'Pacific/Pago_Pago')).toBe('2026-12-20');
    expect(built).toHaveBeenCalledTimes(2);
  });

  test('an unknown time zone throws every time', () => {
    const instant = new Date('2026-12-21T12:00:00.000Z');
    expect(() => dateInTimeZone(instant, 'Mars/Olympus')).toThrow(RangeError);
    expect(() => dateInTimeZone(instant, 'Mars/Olympus')).toThrow(RangeError);
  });
});

describe('noonInTimeZone', () => {
  test('reads back as the same day and as noon in every zone, also on the days its clocks change', () => {
    const wrong: string[] = [];
    for (const zone of ['UTC', ...Intl.supportedValuesOf('timeZone')]) {
      const hour = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' });
      // Around the changes of 2025 in the north and in the south.
      for (const start of ['2025-03-08', '2025-03-29', '2025-04-05', '2025-09-06', '2025-09-27', '2025-10-04', '2025-10-25', '2025-11-01']) {
        for (const day of [start, addDays(start, 1), addDays(start, 2)]) {
          const at = new Date(noonInTimeZone(day, zone));
          if (dateInTimeZone(at, zone) !== day || hour.format(at) !== '12:00') wrong.push(`${zone} ${day}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});
