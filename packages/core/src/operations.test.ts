import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { createDevice } from './devices.js';
import { RuleError } from './errors.js';
import { getBatch, listEvents } from './events.js';
import { FIXTURE_TODAY, UNKNOWN_ID, buildFixture, buildHiddenWorld, ruleCode } from './fixtures.js';
import { createIdFactory, ulid } from './ids.js';
import * as core from './index.js';
import { isOperationName, operationNames, operations, runOperation, type OperationName } from './operations.js';
import { getNode } from './queries.js';
import { idSchema, type OperationContext } from './types.js';

/** Every operation a device sends, from section 1 of docs/sync-operations.md. */
const EXPECTED = [
  // Capture
  'captureThought', 'editThought', 'resolveAsSame', 'resolveAsPart', 'resolveAsRelated', 'resolveAsNew',
  'trashThought', 'scrubThought', 'setThoughtPrivacy', 'returnThoughtToInbox', 'doAgain',
  // Tree
  'createArea', 'createTopic', 'createItem', 'renameNode', 'editNode', 'setAreaState', 'setProject', 'moveNode',
  'reorderNode', 'changeItemType', 'promoteItem', 'demoteTopic', 'promoteTopic', 'demoteArea', 'mergeNodes',
  'archiveNode', 'restoreNode', 'trashNode', 'emptyTrash',
  // Steps
  'addStep', 'editStep', 'tickStep', 'reorderStep', 'removeStep', 'restoreStep',
  // Doing
  'markDone', 'reopen', 'logRoutine', 'setWaiting',
  // Time
  'setWindow', 'clearWindow', 'setDeadline', 'clearDeadline', 'createPeriod', 'editPeriod', 'archivePeriod', 'restorePeriod',
  'carryPeriod', 'resolveSlip',
  // Lists
  'createList', 'renameList', 'pinList', 'archiveList', 'restoreList', 'addListEntry', 'removeListEntry', 'reorderListEntry',
  'addToDoNext', 'removeFromDoNext',
  // Links, files, history, settings, shorthand
  'addLink', 'linkRelated', 'removeLink', 'addAttachment', 'startBatch', 'undoBatch', 'undoOperation', 'setSetting',
  'addAlias', 'removeAlias',
];

/** Operations that write but are never sent by a device. */
const NEVER_SENT = ['createDevice', 'revokeDevice'];
/** Shaped like an operation, but it runs the others. */
const NOT_OPERATIONS = ['runOperation', 'applyForSync'];

/**
 * Every function in core's sources shaped like an operation: exported, and
 * taking the database and an operation context first. Read from the code, so
 * a new operation shows up here whether or not anyone remembered it.
 */
function operationsInTheCode(): string[] {
  const here = new URL('.', import.meta.url);
  const found = new Set<string>();
  for (const file of readdirSync(here)) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
    const source = readFileSync(new URL(file, here), 'utf8');
    for (const match of source.matchAll(/export function (\w+)\(\s*db: AtlasDb,\s*ctx: OperationContext\b/g)) {
      if (match[1] !== undefined) found.add(match[1]);
    }
  }
  return [...found].sort();
}

describe('the operation registry', () => {
  test('holds exactly the operations a device sends', () => {
    expect([...operationNames].sort()).toEqual([...EXPECTED].sort());
    expect(operationNames).toHaveLength(70);
  });

  test('misses no exported operation found in the code', () => {
    const inCode = operationsInTheCode();
    expect(inCode.length).toBeGreaterThan(60);
    expect(inCode.filter((name) => !isOperationName(name) && !NEVER_SENT.includes(name) && !NOT_OPERATIONS.includes(name))).toEqual([]);
  });

  test('every entry runs a function exported by the package under the same name', () => {
    const exported: Record<string, unknown> = core;
    for (const name of operationNames) {
      expect([name, exported[name] === operations[name].fn]).toEqual([name, true]);
    }
    expect(exported['runOperation']).toBe(runOperation);
    expect(exported['operations']).toBe(operations);
  });

  test('leaves out what only the server runs', () => {
    for (const name of [...NEVER_SENT, 'seed', 'authenticateDevice', 'openDatabase']) expect(isOperationName(name)).toBe(false);
  });
});

describe('runOperation', () => {
  test('validates, runs, and returns what the operation returns', () => {
    const f = buildFixture();
    const opId = ulid();
    const node = runOperation(f.db, { ...f.ctx, opId }, 'createItem', { topicId: f.topics.boatUpkeep, title: 'Sand the oars' });
    expect(node.title).toBe('Sand the oars');
    expect(node.id).toBe(createIdFactory(opId, 'rows')());
    expect(listEvents(f.db, { opId }).map((event) => event.op)).toEqual(['node.create']);
  });

  test('refuses an unknown name and an input that does not fit, with invalid_input', () => {
    const f = buildFixture();
    expect(ruleCode(() => runOperation(f.db, f.ctx, 'dropTables', {}))).toBe('invalid_input');
    expect(ruleCode(() => runOperation(f.db, f.ctx, 'toString', {}))).toBe('invalid_input');
    expect(ruleCode(() => runOperation(f.db, f.ctx, 'renameNode', { nodeId: f.items.plumber }))).toBe('invalid_input');
    expect(ruleCode(() => runOperation(f.db, f.ctx, 'undoBatch', 'not an object'))).toBe('invalid_input');
  });

  test('takes every operation as one input object, the adapted ones included', () => {
    const f = buildFixture();
    const opId = ulid();
    const batch = runOperation(f.db, { ...f.ctx, opId }, 'startBatch', { summary: 'Boat jobs' });
    expect(batch.id).toBe(createIdFactory(opId, 'rows')());
    expect(getBatch(f.db, batch.id)).toMatchObject({ actor: 'user', summary: 'Boat jobs' });

    const renamed = ulid();
    runOperation(f.db, { ...f.ctx, opId: renamed }, 'renameNode', { nodeId: f.items.fenderRopes, title: 'New fenders' });
    expect(runOperation(f.db, f.ctx, 'undoOperation', { opId: renamed }).reversed).toBe(1);
    expect(getNode(f.db, f.items.fenderRopes).node.title).toBe('Fender ropes');
    runOperation(f.db, { ...f.ctx, batchId: batch.id }, 'renameNode', { nodeId: f.items.refreshVarnish, title: 'Varnish and brush' });
    expect(runOperation(f.db, f.ctx, 'undoBatch', { batchId: batch.id }).reversed).toBe(1);
    expect(getNode(f.db, f.items.refreshVarnish).node.title).toBe('Varnish refresh');

    runOperation(f.db, f.ctx, 'trashNode', { nodeId: f.items.fenderRopes });
    expect(runOperation(f.db, f.ctx, 'emptyTrash', {}).nodes).toBe(1);
  });
});

/** What a zod schema exposes about its own shape, as far as this walk needs. */
interface SchemaNode {
  readonly _zod: {
    readonly def: {
      readonly type: string;
      readonly shape?: Readonly<Record<string, SchemaNode>>;
      readonly innerType?: SchemaNode;
      readonly element?: SchemaNode;
      readonly options?: readonly SchemaNode[];
      readonly in?: SchemaNode;
      readonly left?: SchemaNode;
      readonly right?: SchemaNode;
    };
  };
}

/**
 * Every path in an input schema that holds an id (`idSchema`), found by
 * walking the schema itself: into objects, optional and default values,
 * arrays (the array's path), and every option of a union.
 */
function idPaths(schema: SchemaNode, path: string): string[] {
  if ((schema as unknown) === idSchema) return [path];
  const def = schema._zod.def;
  const at = (key: string): string => (path === '' ? key : `${path}.${key}`);
  switch (def.type) {
    case 'object':
      return Object.entries(def.shape ?? {}).flatMap(([key, inner]) => idPaths(inner, at(key)));
    case 'array':
      return def.element ? idPaths(def.element, path) : [];
    case 'union':
      return [...new Set((def.options ?? []).flatMap((option) => idPaths(option, path)))];
    case 'intersection':
      return [def.left, def.right].flatMap((side) => (side ? idPaths(side, path) : []));
    case 'pipe':
      return def.in ? idPaths(def.in, path) : [];
    case 'string':
      // A plain string that is meant to hold an id would slip past this walk; ids are always `idSchema`.
      return [];
    default:
      return def.innerType ? idPaths(def.innerType, path) : [];
  }
}

describe('what an agent must be able to see', () => {
  test('every id an operation\'s input can hold is checked, or listed as unchecked with a reason', () => {
    const missing: string[] = [];
    const stale: string[] = [];
    for (const name of operationNames) {
      const entry = operations[name];
      const found = new Set(idPaths(entry.input as unknown as SchemaNode, ''));
      const declared = [...Object.values(entry.refs).flat(), ...Object.keys(entry.unchecked)];
      for (const path of found) if (!declared.includes(path)) missing.push(`${name}: ${path}`);
      for (const path of declared) if (!found.has(path)) stale.push(`${name}: ${path}`);
    }
    expect(missing).toEqual([]);
    expect(stale).toEqual([]);
    // The walk does find ids, nested ones included.
    expect(idPaths(operations.resolveSlip.input as unknown as SchemaNode, '').sort()).toEqual([
      'decision.window.nodeId',
      'decision.window.periodId',
      'nodeId',
    ]);
  });

  const agent: OperationContext = { actor: 'agent:claude', now: new Date(`${FIXTURE_TODAY}T15:00:00.000Z`) };

  function refusal(fn: () => unknown): { code: string; message: string } {
    try {
      fn();
    } catch (error) {
      if (error instanceof RuleError) return { code: error.code, message: error.message };
      throw error;
    }
    throw new Error('Expected a refusal.');
  }

  /** Runs the operation naming the hidden id, then naming an unknown id, and expects the same answer. */
  function readsAsMissing(
    db: core.AtlasDb,
    ctx: OperationContext,
    name: OperationName,
    hiddenId: string,
    input: (id: string) => Record<string, unknown>,
  ): void {
    const hidden = refusal(() => runOperation(db, ctx, name, input(hiddenId)));
    const unknown = refusal(() => runOperation(db, ctx, name, input(UNKNOWN_ID)));
    expect([name, hidden.code]).toEqual([name, 'not_found']);
    expect([name, hidden.message.replaceAll(hiddenId, UNKNOWN_ID)]).toEqual([name, unknown.message]);
  }

  test('a hidden node, thought, step, link, list, batch, or operation reads as missing, in every group', () => {
    const f = buildFixture();
    const w = buildHiddenWorld(f, FIXTURE_TODAY);
    const [hiddenItem = '', , , valuation = ''] = w.hidden.items;
    const [hiddenTopic = ''] = w.hidden.topics;
    const [secret = ''] = w.hidden.thoughts;
    const [hiddenStep = ''] = w.hidden.steps;
    const [hiddenLink = ''] = w.hidden.links;
    const [hiddenList = ''] = w.hidden.lists;
    const [hiddenBatch = ''] = w.hidden.batches;
    const [hiddenOp = ''] = w.hidden.ops;
    const [visibleThought = ''] = w.visible.thoughts;
    const [visibleItem = ''] = w.visible.items;
    const [visibleTopic = ''] = w.visible.topics;
    const [visibleList = ''] = w.visible.lists;
    const { db } = f;

    // Capture
    readsAsMissing(db, agent, 'editThought', secret, (id) => ({ thoughtId: id, text: 'changed' }));
    readsAsMissing(db, agent, 'resolveAsSame', hiddenItem, (id) => ({ thoughtId: visibleThought, nodeId: id }));
    readsAsMissing(db, agent, 'resolveAsNew', hiddenTopic, (id) => ({ thoughtId: visibleThought, as: { kind: 'item', topicId: id } }));
    // Tree
    readsAsMissing(db, agent, 'renameNode', hiddenItem, (id) => ({ nodeId: id, title: 'Renamed' }));
    readsAsMissing(db, agent, 'createItem', hiddenTopic, (id) => ({ topicId: id, title: 'New' }));
    readsAsMissing(db, agent, 'moveNode', hiddenTopic, (id) => ({ nodeId: visibleItem, parentId: id }));
    // Steps
    readsAsMissing(db, agent, 'tickStep', hiddenStep, (id) => ({ stepId: id, done: true }));
    readsAsMissing(db, agent, 'addStep', hiddenItem, (id) => ({ itemId: id, title: 'Step' }));
    // Doing
    readsAsMissing(db, agent, 'markDone', valuation, (id) => ({ nodeId: id }));
    // Time
    readsAsMissing(db, agent, 'setWindow', valuation, (id) => ({ nodeId: visibleItem, window: { kind: 'relative', nodeId: id, days: 2 } }));
    // Lists
    readsAsMissing(db, agent, 'renameList', hiddenList, (id) => ({ listId: id, title: 'Renamed' }));
    readsAsMissing(db, agent, 'addListEntry', hiddenItem, (id) => ({ listId: visibleList, nodeId: id }));
    readsAsMissing(db, agent, 'createList', hiddenTopic, (id) => ({ title: 'Rule', kind: 'rule', rule: { topicId: id } }));
    // Links, history
    readsAsMissing(db, agent, 'removeLink', hiddenLink, (id) => ({ linkId: id }));
    readsAsMissing(db, agent, 'addLink', hiddenItem, (id) => ({ fromNode: visibleItem, toKind: 'node', toRef: id }));
    readsAsMissing(db, agent, 'undoBatch', hiddenBatch, (id) => ({ batchId: id }));
    readsAsMissing(db, agent, 'undoOperation', hiddenOp, (id) => ({ opId: id }));

    // A hidden batch named by the context, whatever the operation.
    const inHidden = refusal(() =>
      runOperation(db, { ...agent, batchId: hiddenBatch }, 'renameNode', { nodeId: visibleItem, title: 'Renamed' }),
    );
    const inUnknown = refusal(() =>
      runOperation(db, { ...agent, batchId: UNKNOWN_ID }, 'renameNode', { nodeId: visibleItem, title: 'Renamed' }),
    );
    expect(inHidden.code).toBe('not_found');
    expect(inHidden.message.replaceAll(hiddenBatch, UNKNOWN_ID)).toBe(inUnknown.message);

    // The same names go through for the user, and a visible one goes through for the agent.
    expect(runOperation(db, f.ctx, 'renameNode', { nodeId: hiddenItem, title: 'Varnish refresh' }).title).toBe('Varnish refresh');
    expect(runOperation(db, agent, 'createItem', { topicId: visibleTopic, title: 'Floss' }).title).toBe('Floss');
  });

  test('a user-only operation is forbidden to an agent', () => {
    const f = buildFixture();
    expect(ruleCode(() => runOperation(f.db, agent, 'emptyTrash', {}))).toBe('forbidden');
    expect(ruleCode(() => runOperation(f.db, { ...f.ctx, viewer: 'agent' }, 'emptyTrash', {}))).toBe('forbidden');
    expect(runOperation(f.db, f.ctx, 'emptyTrash', {}).nodes).toBe(0);
  });
});

describe('startBatch through the registry', () => {
  test('takes the actor, device, and time from the context', () => {
    const f = buildFixture();
    const desktop = createDevice(f.db, { actor: 'user' }, { name: 'desk', kind: 'desktop' }).device;
    const now = new Date('2025-07-20T08:30:00.000Z');
    const claude: OperationContext = { actor: 'agent:claude', deviceId: desktop.id, now };
    const batch = runOperation(f.db, claude, 'startBatch', { summary: 'Sort the Inbox' });
    expect(getBatch(f.db, batch.id)).toMatchObject({
      actor: 'agent:claude',
      device: { id: desktop.id, name: 'desk' },
      startedAt: now.toISOString(),
    });
    const into = { batchId: batch.id };
    runOperation(f.db, { ...claude, ...into }, 'renameNode', { nodeId: f.items.plumber, title: 'Plumber, Tuesday' });
    expect(ruleCode(() => runOperation(f.db, { actor: 'agent:helper', deviceId: desktop.id, ...into }, 'renameNode', {
      nodeId: f.items.plumber,
      title: 'Plumber, Friday',
    }))).toBe('forbidden');
  });

  test('refuses a context that is already in a batch', () => {
    const f = buildFixture();
    const batch = runOperation(f.db, f.ctx, 'startBatch', { summary: 'Outer' });
    expect(ruleCode(() => runOperation(f.db, { ...f.ctx, batchId: batch.id }, 'startBatch', { summary: 'Inner' }))).toBe(
      'invalid_input',
    );
  });
});
