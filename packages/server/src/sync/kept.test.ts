import { describe, expect, test } from 'vitest';
import { boundKeptInput, notKept } from './kept.js';

describe('what is kept of a refused input', () => {
  test('the input itself, whatever its shape or size, with its size in characters of JSON', () => {
    const long = { text: 'a line with no end '.repeat(50_000), list: [1, { a: ['b'] }], ['k'.repeat(500)]: null };
    for (const input of [{ text: 'short' }, 'text', 7, null, [1, { a: ['b'] }], {}, long]) {
      const kept = boundKeptInput(input);
      expect(kept.input).toBe(input);
      expect(kept.chars).toBe(JSON.stringify(input).length);
    }
    expect(boundKeptInput(undefined)).toEqual({ input: undefined, chars: 0 });
  });

  test('the marker for an input that is not kept holds a size and a reason, and nothing else', () => {
    expect(notKept(60_038, 'why')).toEqual({ notKeptByServer: { chars: 60_038, why: 'why' } });
  });
});
