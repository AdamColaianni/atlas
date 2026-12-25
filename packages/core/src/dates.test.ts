import { afterEach, describe, expect, test, vi } from 'vitest';
import { dateInTimeZone } from './dates.js';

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
