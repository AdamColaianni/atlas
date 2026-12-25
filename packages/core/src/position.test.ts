import { describe, expect, test } from 'vitest';
import { createIdFactory, isUlid, ulid } from './ids.js';
import { positionBetween, positionsAfter } from './position.js';
import { addDays, dateInTimeZone, isDateString, monthBounds } from './dates.js';

describe('positions', () => {
  test('first, append, prepend, and between all sort correctly', () => {
    const first = positionBetween(null, null);
    const after = positionBetween(first, null);
    const before = positionBetween(null, first);
    const middle = positionBetween(first, after);
    expect(before < first).toBe(true);
    expect(first < middle && middle < after).toBe(true);
  });

  test('appending a thousand times keeps positions short and ordered', () => {
    const positions = positionsAfter(null, 1000);
    expect([...positions].sort()).toEqual(positions);
    expect(new Set(positions).size).toBe(1000);
    expect(Math.max(...positions.map((p) => p.length))).toBeLessThanOrEqual(4);
  });

  test('random insertions always land strictly between their neighbors', () => {
    let seed = 42;
    const random = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const list: string[] = [];
    for (let i = 0; i < 2000; i++) {
      const index = Math.floor(random() * (list.length + 1));
      const made = positionBetween(list[index - 1] ?? null, list[index] ?? null);
      list.splice(index, 0, made);
    }
    expect([...list].sort()).toEqual(list);
    expect(new Set(list).size).toBe(list.length);
  });

  test('repeatedly inserting at the same spot still works', () => {
    const low = positionBetween(null, null);
    let high = positionBetween(low, null);
    for (let i = 0; i < 200; i++) {
      const made = positionBetween(low, high);
      expect(low < made && made < high).toBe(true);
      high = made;
    }
  });

  test('refuses positions given out of order', () => {
    expect(() => positionBetween('a1', 'a0')).toThrow();
    expect(() => positionBetween('a0', 'a0')).toThrow();
  });
});

describe('ids', () => {
  test('a ULID is 26 Crockford characters and sorts by time', () => {
    const early = ulid(new Date('2026-01-01T00:00:00Z'));
    const late = ulid(new Date('2026-01-02T00:00:00Z'));
    expect(isUlid(early)).toBe(true);
    expect(early < late).toBe(true);
  });

  test('a factory makes ids that sort in creation order within one instant', () => {
    const next = createIdFactory(ulid(new Date('2025-07-19T00:00:00Z')));
    const made = Array.from({ length: 500 }, () => next());
    expect([...made].sort()).toEqual(made);
    expect(new Set(made).size).toBe(500);
    expect(made.every(isUlid)).toBe(true);
  });
});

describe('dates', () => {
  test('validates real dates only', () => {
    expect(isDateString('2027-02-28')).toBe(true);
    expect(isDateString('2027-02-30')).toBe(false);
    expect(isDateString('2027-2-3')).toBe(false);
  });

  test('adds days and finds month bounds', () => {
    expect(addDays('2026-12-28', 6)).toBe('2027-01-03');
    expect(monthBounds('2028-02')).toEqual({ start: '2028-02-01', end: '2028-02-29' });
  });

  test('today depends on the time zone', () => {
    const instant = new Date('2025-07-20T02:30:00Z');
    expect(dateInTimeZone(instant, 'UTC')).toBe('2025-07-20');
    expect(dateInTimeZone(instant, 'America/Sao_Paulo')).toBe('2025-07-19');
  });
});
