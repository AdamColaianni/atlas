import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { createIdFactory, isUlid, ulid } from './ids.js';

const NOW = new Date('2026-12-21T09:30:00.000Z');
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** The 80 bits after the time, as a number. */
function randomPart(id: string): bigint {
  let value = 0n;
  for (const char of id.slice(10)) value = value * 32n + BigInt(ALPHABET.indexOf(char));
  return value;
}

/** The ULID whose 80-bit part is `value`, at `NOW`. */
function withRandomPart(value: bigint): string {
  let out = '';
  for (let i = 0; i < 16; i++) out = ALPHABET.charAt(Number((value >> BigInt(5 * i)) & 31n)) + out;
  return ulid(NOW).slice(0, 10) + out;
}

const TOP_BIT = 1n << 79n;

describe('ids derived from an operation id', () => {
  test('rows count up by one from a start derived from the operation id, with the top bit cleared', () => {
    const next = createIdFactory(ulid(NOW), 'rows');
    const made = Array.from({ length: 5 }, () => next());
    const parts = made.map(randomPart);
    expect(parts.every((part) => (part & TOP_BIT) === 0n)).toBe(true);
    expect(parts.slice(1).map((part, index) => part - (parts[index] ?? 0n))).toEqual([1n, 1n, 1n, 1n]);
    expect([...made].sort()).toEqual(made);
  });

  test('events count from the same start with the top bit set, so the two never meet', () => {
    const opId = ulid(NOW);
    const rows = createIdFactory(opId, 'rows');
    const events = createIdFactory(opId, 'events');
    const rowIds = Array.from({ length: 50 }, () => rows());
    const eventIds = Array.from({ length: 50 }, () => events());
    expect(rowIds.every((id) => (randomPart(id) & TOP_BIT) === 0n)).toBe(true);
    expect(eventIds.every((id) => (randomPart(id) & TOP_BIT) === TOP_BIT)).toBe(true);
    expect(randomPart(eventIds[0] ?? '')).toBe(randomPart(rowIds[0] ?? '') | TOP_BIT);
    expect([...rowIds, ...eventIds].every(isUlid)).toBe(true);
  });

  test('every id is a function of the operation id alone, time part included', () => {
    const opId = ulid(new Date('2020-01-01T00:00:00Z'));
    const a = createIdFactory(opId, 'rows');
    const b = createIdFactory(opId, 'rows');
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    expect(createIdFactory(opId, 'rows')().slice(0, 10)).toBe(opId.slice(0, 10));
    expect(createIdFactory(opId, 'events')().slice(0, 10)).toBe(opId.slice(0, 10));
  });

  test('neighbouring operation ids in one millisecond share no id', () => {
    for (const start of [0n, 12345n, TOP_BIT - 1n, (1n << 80n) - 2n]) {
      const [first, second] = [withRandomPart(start), withRandomPart(start + 1n)];
      const made = new Set<string>();
      for (const opId of [first, second]) {
        for (const lane of ['rows', 'events'] as const) {
          const next = createIdFactory(opId, lane);
          for (let i = 0; i < 50; i++) made.add(next());
        }
      }
      expect(made.size).toBe(200);
    }
  });

  test('ids take their randomness from crypto.getRandomValues, not from node:crypto', () => {
    const source = readFileSync(new URL('./ids.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/from 'node:/);
    expect(source).toMatch(/crypto\.getRandomValues/);
    const made = new Set(Array.from({ length: 200 }, () => ulid(NOW)));
    expect(made.size).toBe(200);
  });
});
