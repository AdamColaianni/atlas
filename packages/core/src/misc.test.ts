import { describe, expect, test } from 'vitest';
import { addAlias, removeAlias } from './aliases.js';
import { captureThought } from './capture.js';
import { buildFixture, ruleCode, UNKNOWN_ID } from './fixtures.js';
import { addAttachment } from './made-before.js';
import { getNode, listAliases } from './queries.js';

describe('aliases', () => {
  test('are stored lowercase, listed, and removed', () => {
    const f = buildFixture();
    addAlias(f.db, f.ctx, { term: 'BK', expansion: 'Bookbinding' });
    expect(listAliases(f.db)).toContainEqual({ term: 'bk', expansion: 'bookbinding' });
    expect(ruleCode(() => addAlias(f.db, f.ctx, { term: 'bk', expansion: 'bookbinding' }))).toBe('duplicate');
    expect(ruleCode(() => addAlias(f.db, f.ctx, { term: 'two words', expansion: 'x' }))).toBe('invalid_input');
    removeAlias(f.db, f.ctx, { term: 'bk', expansion: 'bookbinding' });
    expect(listAliases(f.db).map((alias) => alias.term)).toEqual(['mn', 'sw']);
    expect(ruleCode(() => removeAlias(f.db, f.ctx, { term: 'bk', expansion: 'bookbinding' }))).toBe('not_found');
  });
});

describe('attachments', () => {
  const sha256 = 'a'.repeat(64);

  test('a file record belongs to a node or to a thought, never both or neither', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'receipt photo' });
    const file = { filename: 'receipt.jpg', mime: 'image/jpeg', sha256, path: 'aa/receipt.jpg' };
    addAttachment(f.db, f.ctx, { ...file, nodeId: f.items.refreshVarnish });
    expect(addAttachment(f.db, f.ctx, { ...file, thoughtId: thought.id })).toMatchObject({ thoughtId: thought.id, nodeId: null });
    expect(getNode(f.db, f.items.refreshVarnish).attachments.map((attachment) => attachment.filename)).toEqual(['receipt.jpg']);
    expect(ruleCode(() => addAttachment(f.db, f.ctx, file))).toBe('invalid_input');
    expect(ruleCode(() => addAttachment(f.db, f.ctx, { ...file, nodeId: f.items.refreshVarnish, thoughtId: thought.id }))).toBe('invalid_input');
    expect(ruleCode(() => addAttachment(f.db, f.ctx, { ...file, nodeId: UNKNOWN_ID }))).toBe('not_found');
  });
});
