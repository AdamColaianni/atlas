import { resolveSlipInputSchema, SCRUBBED_MARK } from '@atlas/core';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, made, type World } from '../test/world.js';
import { INTERNAL_FIELDS } from './detail.js';
import { OPERATION_LABELS, historyOf, type RowContext } from './shapes.js';

let world: World | undefined;
afterEach(() => {
  world?.close();
  world = undefined;
});

/**
 * Core exports no list of the operation names it writes to the log, so this
 * reads them from core's source: every name given to `mutate`, and every
 * `op:` a sync resolution carries. A name core adds fails this test until it
 * has a label.
 */
describe('the labels for recorded operations', () => {
  const coreSource = fileURLToPath(new URL('../../../core/src', import.meta.url));
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return files(path);
      return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
    });

  /** The decisions a slip can be resolved with, from core's schema. */
  const slipKinds = (resolveSlipInputSchema.shape.decision.options as readonly { shape: { kind: { value: string } } }[]).map((option) => option.shape.kind.value);

  /** The first `count` arguments of the call whose opening parenthesis is at `open`, split at its own commas. */
  function argumentsAt(text: string, open: number, count: number): string[] {
    const parts: string[] = [];
    let depth = 0;
    let start = open + 1;
    let quote: string | null = null;
    for (let at = open; at < text.length; at++) {
      const char = text[at] ?? '';
      if (quote !== null) {
        if (char === '\\') at++;
        else if (char === quote) quote = null;
        continue;
      }
      if (char === "'" || char === '"' || char === '`') quote = char;
      else if (char === '(' || char === '[' || char === '{') depth++;
      else if (char === ')' || char === ']' || char === '}') {
        depth--;
        if (depth === 0) {
          parts.push(text.slice(start, at));
          return parts;
        }
      } else if (char === ',' && depth === 1) {
        parts.push(text.slice(start, at));
        start = at + 1;
        // The callback that follows is not read: a comment in it may hold a quote mark.
        if (parts.length === count) return parts;
      }
    }
    return parts;
  }

  /** Every operation name an expression can stand for, or null when it is a form this test does not know. */
  function namesIn(expression: string): string[] | null {
    const names: string[] = [];
    let rest = expression;
    for (const [whole, literal] of expression.matchAll(/'([^']*)'/g)) {
      names.push(literal ?? '');
      rest = rest.replace(whole, '');
    }
    for (const [whole, template] of expression.matchAll(/`([^`]*)`/g)) {
      const prefix = /^([a-z_.]+\.)\$\{[^}]*\}$/.exec(template ?? '')?.[1];
      if (prefix !== 'slip.resolve.') return null;
      names.push(...slipKinds.map((kind) => `${prefix}${kind}`));
      rest = rest.replace(whole, '');
    }
    const leftover = rest.replace(/\s+/g, ' ').trim();
    // A variable that carries a name written elsewhere as `op: '…'`.
    if (names.length === 0) return ['decision.op', 'op'].includes(leftover) ? [] : null;
    // Nothing else, or the condition of a ternary between two names.
    return leftover === '' || (names.length === 2 && /^[\w.]+( (===|!==) \w+)? \? :$/.test(leftover)) ? names : null;
  }

  function recordedNames(): { names: Set<string>; unknown: string[] } {
    const names = new Set<string>();
    const unknown: string[] = [];
    for (const path of files(coreSource)) {
      const text = readFileSync(path, 'utf8');
      const expressions: string[] = [];
      // mutate(db, ctx, <op>, (tx) => …): the third argument of every call.
      for (const found of text.matchAll(/(?<!function )\bmutate\(/g)) {
        const args = argumentsAt(text, (found.index ?? 0) + found[0].length - 1, 3);
        if (args.length === 3) expressions.push(args[2] ?? '');
        else unknown.push(`${path}: mutate(${args.join(',')})`);
      }
      // { op: <name>, run: … }: what a sync resolution records.
      for (const found of text.matchAll(/\bop:\s*('[^']*'|`[^`]*`)\s*,\s*run\b/g)) expressions.push(found[1] ?? '');
      for (const expression of expressions) {
        const found = namesIn(expression);
        if (found === null) unknown.push(`${path}: ${expression.trim()}`);
        else for (const name of found) names.add(name);
      }
    }
    return { names, unknown };
  }

  it('reads core\'s source in every form core writes a name', () => {
    const { names, unknown } = recordedNames();
    expect(unknown).toEqual([]);
    expect(names.size).toBeGreaterThan(60);
    // One of each form: a plain name, a ternary, a template, a name a sync resolution carries, the seed.
    for (const name of ['node.create', 'step.tick', 'step.untick', 'node.deadline.set', 'node.deadline.clear', 'slip.resolve.new_window', 'thought.resolve.again', 'device.add', 'device.revoke', 'seed']) {
      expect(names, name).toContain(name);
    }
  });

  it('has a label for every operation core records, and none for one it does not', () => {
    const { names } = recordedNames();
    expect([...names].filter((name) => OPERATION_LABELS[name] === undefined).sort()).toEqual([]);
    // A log from before thoughts could be trashed still holds this one.
    const retired = ['thought.resolve.archived'];
    expect(Object.keys(OPERATION_LABELS).filter((name) => !names.has(name)).sort()).toEqual(retired);
    for (const label of Object.values(OPERATION_LABELS)) expect(label.trim()).not.toBe('');
  });

  it('has a label for everything in a real copy\'s log', () => {
    world = createWorld();
    const recorded = world.db.prepare('SELECT DISTINCT op FROM events').all().map((row) => String(row['op']));
    expect(recorded.length).toBeGreaterThan(5);
    expect(recorded.filter((op) => OPERATION_LABELS[op] === undefined)).toEqual([]);
  });
});

/**
 * Core exports no list of the field names it keeps for itself in a node's
 * `fields`. This finds them in core's source (every `fields['name']` core
 * writes or deletes) and by running the operation that writes one.
 */
describe('the fields core keeps for itself', () => {
  it('are all known here, so none is shown as one of the user\'s own fields', async () => {
    const coreSource = fileURLToPath(new URL('../../../core/src', import.meta.url));
    const written = new Set<string>();
    for (const name of readdirSync(coreSource)) {
      if (!/\.ts$/.test(name) || /\.test\.ts$/.test(name)) continue;
      const text = readFileSync(join(coreSource, name), 'utf8');
      for (const found of text.matchAll(/\bfields\[['"](\w+)['"]\]\s*=[^=]|\bdelete\s+fields\[['"](\w+)['"]\]/g)) written.add(found[1] ?? found[2] ?? '');
    }
    expect([...written].sort()).toEqual([...INTERNAL_FIELDS].sort());

    world = createWorld();
    const { ids, runtime, facade } = world;
    made(await runtime.run('editNode', { nodeId: ids.items.frontWheel, fields: { size: '700c' } }));
    await runtime.run('setWaiting', { nodeId: ids.items.frontWheel, waitingOn: 'a truing stand' });
    const fields = Object.keys((await facade.read('getNode', { nodeId: ids.items.frontWheel })).node.fields);
    expect(fields.sort()).toEqual(['size', 'waitingOn']);
    expect(fields.filter((name) => !INTERNAL_FIELDS.has(name))).toEqual(['size']);
    // A promoted item carries what it was: none of that is a field of the user's.
    const topic = made(await runtime.run('promoteItem', { itemId: ids.items.frontWheel }));
    const promoted = Object.keys((await facade.read('getNode', { nodeId: topic.id })).node.fields);
    expect(promoted.length).toBeGreaterThan(1);
    expect(promoted.filter((name) => !INTERNAL_FIELDS.has(name))).toEqual(['size']);
  });
});

/** An edit says in history what the text was before it, and nothing brings back what a scrub erased. */
describe('the earlier wording in history', () => {
  it('has both sides of a rename, of edited notes and fields, and of a reworded thought, and only the mark after a scrub', async () => {
    world = createWorld();
    const { ids, runtime, facade } = world;
    const nodeId = ids.items.raisedBed;
    const title = (await facade.read('getNode', { nodeId })).node.title;
    made(await runtime.run('renameNode', { nodeId, title: 'Build the cedar bed' }));
    made(await runtime.run('editNode', { nodeId, fields: { wood: 'cedar' } }));
    made(await runtime.run('editNode', { nodeId, fields: { wood: 'larch' } }));
    const { thought } = made(await runtime.run('captureThought', { text: 'the gate code is 4417', matchLimit: 0 }));
    made(await runtime.run('editThought', { thoughtId: thought.id, text: 'the gate code is 9020' }));
    made(await runtime.run('resolveAsSame', { thoughtId: thought.id, nodeId }));

    const context = { format: { instant: (at: string) => at } } as unknown as RowContext;
    const wording = async () => historyOf((await facade.read('getNode', { nodeId })).history, context).flatMap((entry) => entry.wording);
    const before = await wording();
    expect(before).toContainEqual({ entity: 'nodes', entityId: nodeId, what: 'title', field: null, before: title, after: 'Build the cedar bed' });
    expect(before).toContainEqual({ entity: 'nodes', entityId: nodeId, what: 'field', field: 'wood', before: 'cedar', after: 'larch' });
    expect(before).toContainEqual({ entity: 'thoughts', entityId: thought.id, what: 'thought', field: null, before: 'the gate code is 4417', after: 'the gate code is 9020' });

    made(await runtime.run('scrubThought', { thoughtId: thought.id }));
    await world.settle();
    const words = (await wording()).filter((change) => change.entity === 'thoughts').flatMap((change) => [change.before, change.after]);
    expect(words.filter((text) => text !== SCRUBBED_MARK)).toEqual([]);
  });
});
