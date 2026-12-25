import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { sha256 } from './sha256.js';

test('gives what Node gives, at every length around a block and beyond', () => {
  for (const text of ['', 'abc', 'é › 漢字 🌿', ...Array.from({ length: 130 }, (_, n) => 'x'.repeat(n)), 'long '.repeat(50_000)]) {
    expect(sha256(text)).toBe(createHash('sha256').update(text).digest('hex'));
  }
});
