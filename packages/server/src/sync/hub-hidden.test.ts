import {
  PROTOCOL_VERSION,
  addLink,
  currentSchemaVersion,
  listEvents,
  operationAccess,
  operationNames,
  operations,
  promoteItem,
  scrubThought,
  ulid,
  undoOperation,
  type CommitMessage,
  type OpMessage,
  type OperationName,
  type ResultMessage,
  type WireEvent,
} from '@atlas/core';
import { addStep, buildHiddenWorld, UNKNOWN_ID, type HiddenWorld } from '@atlas/core/fixtures';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createHarness, type Harness } from '../test/harness.js';
import { connectMemory, type MemoryClient } from './memory.js';

/**
 * An operation marked for an agent over the socket has exactly an agent's
 * rights. Driven by core's operation registry: for every operation, and
 * every path in its input that holds an id (its `refs`, its `moreRefs`, and
 * its `unchecked` paths), the operation is sent naming each hidden thing of
 * that kind and again naming an id that does not exist. The two must be
 * answered alike and write alike, and nothing written or answered may name
 * or hold anything hidden. A new operation, or a new id path, fails here
 * until it has a case. The connection itself receives every event, by
 * design; it is the desktop's.
 */

let h: Harness;
let w: HiddenWorld;
let desktop: MemoryClient;

/** Visible things for the parts of each input that are not under test. */
interface Visible {
  area: string;
  area2: string;
  topic: string;
  topic2: string;
  item: string;
  item2: string;
  thought: string;
  step: string;
  link: string;
  list: string;
  batch: string;
  op: string;
  period: string;
  period2: string;
}
let v: Visible;

beforeEach(async () => {
  h = createHarness();
  const today = (await h.user.ok<{ today: string }>('GET', '/settings')).today;
  w = buildHiddenWorld(h.f, today);
  const ctx = { actor: 'user' };
  const first = (ids: readonly string[], index = 0): string => {
    const id = ids[index];
    if (id === undefined) throw new Error('The hidden world has fewer visible things than this test needs.');
    return id;
  };
  const step = addStep(h.db, ctx, { itemId: first(w.visible.items), title: 'Call the office' });
  const link = addLink(h.db, ctx, { fromNode: first(w.visible.items), toKind: 'url', toRef: 'https://example.test/plumber' });
  const stepOp = listEvents(h.db, { entityId: step.id, limit: 5 })[0]?.opId ?? '';
  v = {
    area: first(w.visible.areas),
    area2: first(w.visible.areas, 1),
    topic: first(w.visible.topics),
    topic2: first(w.visible.topics, 1),
    item: first(w.visible.items),
    item2: first(w.visible.items, 1),
    thought: first(w.visible.thoughts),
    step: step.id,
    link: link.id,
    list: first(w.visible.lists),
    batch: first(w.visible.batches),
    op: stepOp,
    period: h.f.periods.summerTour,
    period2: h.f.periods.autumn,
  };
  desktop = connectMemory(h.app.syncHub, { authorization: `Bearer ${h.user.token}` });
  desktop.send({ type: 'hello', protocol: PROTOCOL_VERSION, schemaVersion: currentSchemaVersion(h.db), lastSeq: 0 });
  await desktop.waitFor((message) => message.type === 'caught-up');
});
afterEach(async () => {
  await h.app.close();
});

// ---------------------------------------------------------------- the cases

type Input = Record<string, unknown>;

/**
 * A valid input for every operation, naming only visible things; and, for
 * an id path that needs another shape of input to be read at all (a
 * relative window, a rule list), that shape. The path under test is then
 * overwritten with the id being tried.
 */
interface Case {
  readonly base: () => Input;
  readonly shapes?: Readonly<Record<string, () => Input>>;
}

const attachment = { filename: 'receipt.pdf', mime: 'application/pdf', sha256: 'a'.repeat(64), path: '2027/receipt.pdf' };

const CASES: { readonly [N in OperationName]: Case } = {
  captureThought: { base: () => ({ text: 'Noted by the agent' }) },
  editThought: { base: () => ({ thoughtId: v.thought, text: 'Reworded by the agent' }) },
  resolveAsSame: { base: () => ({ thoughtId: v.thought, nodeId: v.item }) },
  resolveAsPart: { base: () => ({ thoughtId: v.thought, nodeId: v.item }) },
  resolveAsRelated: { base: () => ({ thoughtId: v.thought, relatedNodeId: v.item, topicId: v.topic }) },
  resolveAsNew: {
    base: () => ({ thoughtId: v.thought, as: { kind: 'item', topicId: v.topic } }),
    shapes: { 'as.areaId': () => ({ thoughtId: v.thought, as: { kind: 'topic', areaId: v.area, title: 'From the agent' } }) },
  },
  trashThought: { base: () => ({ thoughtId: v.thought }) },
  scrubThought: {
    base: () => ({ thoughtId: v.thought }),
    shapes: {
      'also.id': () => ({ thoughtId: v.thought, also: [{ kind: 'node_title', id: v.item }] }),
      'also.listId': () => ({ thoughtId: v.thought, also: [{ kind: 'list_entry_note', listId: v.list, nodeId: v.item }] }),
      'also.nodeId': () => ({ thoughtId: v.thought, also: [{ kind: 'list_entry_note', listId: v.list, nodeId: v.item }] }),
    },
  },
  setThoughtPrivacy: { base: () => ({ thoughtId: v.thought, privacy: 'any' }) },
  returnThoughtToInbox: { base: () => ({ thoughtId: v.thought }) },
  doAgain: { base: () => ({ nodeId: v.item, thoughtId: v.thought }) },
  createArea: { base: () => ({ title: 'An area from the agent', areaKind: 'area' }) },
  createTopic: { base: () => ({ areaId: v.area, title: 'A topic from the agent' }) },
  createItem: { base: () => ({ topicId: v.topic, title: 'An item from the agent' }) },
  renameNode: { base: () => ({ nodeId: v.item, title: 'Renamed by the agent' }) },
  editNode: { base: () => ({ nodeId: v.item, body: 'A body from the agent' }) },
  setAreaState: { base: () => ({ areaId: v.area, areaState: 'reference' }) },
  setProject: { base: () => ({ topicId: v.topic, isProject: true }) },
  moveNode: { base: () => ({ nodeId: v.item, parentId: v.topic2 }) },
  reorderNode: { base: () => ({ nodeId: v.item, place: 'start' }) },
  changeItemType: { base: () => ({ itemId: v.item, itemType: 'idea' }) },
  promoteItem: { base: () => ({ itemId: v.item }) },
  demoteTopic: { base: () => ({ topicId: v.topic, intoTopicId: v.topic2 }) },
  promoteTopic: { base: () => ({ topicId: v.topic }) },
  demoteArea: { base: () => ({ areaId: v.area, intoAreaId: v.area2 }) },
  mergeNodes: { base: () => ({ loserId: v.item2, survivorId: v.item }) },
  archiveNode: { base: () => ({ nodeId: v.item }) },
  restoreNode: { base: () => ({ nodeId: v.item }) },
  trashNode: { base: () => ({ nodeId: v.item }) },
  emptyTrash: { base: () => ({ nodeIds: [v.item], stepIds: [v.step], thoughtIds: [v.thought] }) },
  addStep: { base: () => ({ itemId: v.item, title: 'A step from the agent' }) },
  editStep: { base: () => ({ stepId: v.step, title: 'A step reworded by the agent' }) },
  tickStep: { base: () => ({ stepId: v.step }) },
  reorderStep: { base: () => ({ stepId: v.step, place: 'start' }) },
  removeStep: { base: () => ({ stepId: v.step }) },
  restoreStep: { base: () => ({ stepId: v.step }) },
  markDone: { base: () => ({ nodeId: v.item }) },
  reopen: { base: () => ({ nodeId: v.item }) },
  logRoutine: { base: () => ({ itemId: v.item }) },
  setWaiting: { base: () => ({ nodeId: v.item, waitingOn: 'the boatbuilder' }) },
  setWindow: {
    base: () => ({ nodeId: v.item, window: { kind: 'day', date: '2025-10-01' } }),
    shapes: { 'window.nodeId': () => ({ nodeId: v.item, window: { kind: 'relative', nodeId: v.item2, days: 3 } }) },
  },
  clearWindow: { base: () => ({ nodeId: v.item }) },
  setDeadline: { base: () => ({ nodeId: v.item, deadline: '2025-10-01' }) },
  clearDeadline: { base: () => ({ nodeId: v.item }) },
  createPeriod: { base: () => ({ title: 'Winter by the agent', startDate: '2026-01-01', endDate: '2026-01-31' }) },
  editPeriod: { base: () => ({ periodId: v.period, title: 'Renamed by the agent' }) },
  archivePeriod: { base: () => ({ periodId: v.period }) },
  restorePeriod: { base: () => ({ periodId: v.period }) },
  carryPeriod: { base: () => ({ fromPeriodId: v.period, toPeriodId: v.period2, nodeIds: [v.item] }) },
  resolveSlip: {
    base: () => ({ nodeId: v.item, decision: { kind: 'do_now' } }),
    shapes: {
      'decision.window.nodeId': () => ({
        nodeId: v.item,
        decision: { kind: 'new_window', window: { kind: 'relative', nodeId: v.item2, days: 3 } },
      }),
    },
  },
  createList: {
    base: () => ({ title: 'A list from the agent', nodeIds: [v.item], areaId: v.area }),
    shapes: {
      'rule.areaId': () => ({ title: 'A rule list from the agent', kind: 'rule', rule: { areaId: v.area } }),
      'rule.topicId': () => ({ title: 'A rule list from the agent', kind: 'rule', rule: { topicId: v.topic } }),
      'rule.linkedTo': () => ({ title: 'A rule list from the agent', kind: 'rule', rule: { linkedTo: v.item } }),
    },
  },
  renameList: { base: () => ({ listId: v.list, title: 'A list renamed by the agent' }) },
  pinList: { base: () => ({ listId: v.list, areaId: v.area }) },
  archiveList: { base: () => ({ listId: v.list }) },
  restoreList: { base: () => ({ listId: v.list }) },
  addListEntry: { base: () => ({ listId: v.list, nodeId: v.item }) },
  removeListEntry: { base: () => ({ listId: v.list, nodeId: v.item }) },
  reorderListEntry: { base: () => ({ listId: v.list, nodeId: v.item, place: 'start' }) },
  addToDoNext: { base: () => ({ nodeId: v.item }) },
  removeFromDoNext: { base: () => ({ nodeId: v.item }) },
  addLink: { base: () => ({ fromNode: v.item, toKind: 'node', toRef: v.item2 }) },
  linkRelated: { base: () => ({ nodeId: v.item, otherId: v.item2 }) },
  removeLink: { base: () => ({ linkId: v.link }) },
  addAttachment: {
    base: () => ({ thoughtId: v.thought, ...attachment }),
    shapes: { nodeId: () => ({ nodeId: v.item, ...attachment }) },
  },
  startBatch: { base: () => ({ summary: 'A batch from the agent' }) },
  undoBatch: { base: () => ({ batchId: v.batch }) },
  undoOperation: { base: () => ({ opId: v.op }) },
  setSetting: { base: () => ({ key: 'timezone', value: 'UTC' }) },
  addAlias: { base: () => ({ term: 'zq', expansion: 'zebra quilt' }) },
  removeAlias: { base: () => ({ term: 'zq', expansion: 'zebra quilt' }) },
};

type Kind = 'nodes' | 'thoughts' | 'steps' | 'links' | 'lists' | 'batches' | 'operations';

/**
 * What each `unchecked` path names. A sibling to place next to is a node;
 * a scrub's extra place is a node or a step, and scrubbing is the user's
 * alone. Periods are not private, so there is no hidden period to name.
 */
const UNCHECKED: Readonly<Record<string, Kind | 'not private'>> = {
  'place.before': 'nodes',
  'place.after': 'nodes',
  'also.id': 'nodes',
  'also.listId': 'lists',
  'also.nodeId': 'nodes',
  periodId: 'not private',
  fromPeriodId: 'not private',
  toPeriodId: 'not private',
  'window.periodId': 'not private',
  'decision.window.periodId': 'not private',
  'rule.periodId': 'not private',
};

/** The paths `moreRefs` reads, for the shape of input in `CASES`. */
const MORE_REFS: Readonly<Partial<Record<OperationName, Readonly<Partial<Record<Kind, readonly string[]>>>>>> = {
  addLink: { nodes: ['toRef'] },
};

function hiddenOf(kind: Kind): readonly string[] {
  switch (kind) {
    case 'nodes':
      return [...w.hidden.areas, ...w.hidden.topics, ...w.hidden.items];
    case 'operations':
      return w.hidden.ops;
    default:
      return w.hidden[kind];
  }
}

function visibleOf(kind: Kind): string {
  const table: Record<Kind, string> = {
    nodes: v.item,
    thoughts: v.thought,
    steps: v.step,
    links: v.link,
    lists: v.list,
    batches: v.batch,
    operations: v.op,
  };
  return table[kind];
}

/** Every id path of an operation, with the kind of thing it names. Throws for a path this test cannot place. */
function idPaths(name: OperationName): { path: string; kind: Kind }[] {
  const entry = operations[name];
  const out: { path: string; kind: Kind }[] = [];
  for (const [kind, paths] of Object.entries(entry.refs) as [Kind, readonly string[]][]) {
    for (const path of paths) out.push({ path, kind });
  }
  if (entry.moreRefs !== undefined) {
    const more = MORE_REFS[name];
    if (more === undefined) throw new Error(`${name} has moreRefs: list the paths it reads in MORE_REFS.`);
    for (const [kind, paths] of Object.entries(more) as [Kind, readonly string[]][]) {
      for (const path of paths) out.push({ path, kind });
    }
  }
  for (const path of Object.keys(entry.unchecked)) {
    const kind = UNCHECKED[path];
    if (kind === undefined) throw new Error(`${name}: say in UNCHECKED what the unchecked path ${path} names.`);
    if (kind !== 'not private') out.push({ path, kind });
  }
  return out;
}

/** A copy of `input` with the id at a dotted path replaced; arrays along the way are set in each element, and an array at the end becomes `[id]`. */
function withId(input: unknown, path: readonly string[], id: string): unknown {
  if (Array.isArray(input)) return input.map((element) => withId(element, path, id));
  const [head, ...rest] = path;
  if (head === undefined) return id;
  const object = typeof input === 'object' && input !== null ? (input as Input) : {};
  const current = object[head];
  if (rest.length === 0) return { ...object, [head]: Array.isArray(current) ? [id] : id };
  return { ...object, [head]: withId(current, rest, id) };
}

function inputFor(name: OperationName, path: string | null, id: string | null): Input {
  const entry = CASES[name];
  const shape = path === null ? entry.base : (entry.shapes?.[path] ?? entry.base);
  return path === null || id === null ? shape() : (withId(shape(), path.split('.'), id) as Input);
}

// ------------------------------------------------------------ running them

/** What an agent operation did: its answer, without its id, and the events it wrote. */
interface Effect {
  readonly result: Omit<ResultMessage, 'opId'>;
  readonly events: readonly WireEvent[];
}

/**
 * `base` is what the device says it had seen. The sweep sends each case as a
 * device that had seen everything; the cases about the rules that read the
 * base send it as one that had seen nothing.
 */
async function asAgent(name: string, input: unknown, batchId?: string, base: number = Number.MAX_SAFE_INTEGER): Promise<Effect> {
  const message: OpMessage = {
    type: 'op',
    opId: ulid(),
    name,
    input,
    at: new Date().toISOString(),
    base,
    agent: 'claude',
    ...(batchId === undefined ? {} : { batchId }),
  };
  const from = desktop.received.length;
  desktop.send(message);
  const answer = (await desktop.waitFor((m) => m.type === 'result' && m.opId === message.opId, { from })) as ResultMessage;
  const events = desktop.received
    .filter((m): m is CommitMessage => m.type === 'commit')
    .flatMap((m) => m.events)
    .filter((event) => event.opId === message.opId);
  // Put back whatever it did, so every case starts from the same state.
  if (events.length > 0) undoOperation(h.db, { actor: 'user' }, message.opId);
  const { opId: _opId, ...result } = answer;
  return { result, events };
}

/**
 * The shape of what was written, with every id, time, and place among
 * siblings taken out. `updated_at` goes too: whether an update carries it
 * depends only on whether the undo before it ran in the same millisecond.
 */
function shape(events: readonly WireEvent[]): string {
  const plain = events.map(({ seq: _seq, id: _id, at: _at, opId: _opId, entityId: _entityId, ...rest }) => {
    if (rest.kind !== 'update') return rest;
    const { updated_at: _updated, ...set } = rest.set;
    return { ...rest, set };
  });
  return JSON.stringify(plain)
    .replace(/[0-9A-HJKMNP-TV-Z]{26}/g, '<id>')
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<time>')
    .replace(/"position":"[^"]*"/g, '"position":"<pos>"');
}

function hiddenIds(): string[] {
  return Object.values(w.hidden).flat();
}

/** Anything hidden that a piece of JSON names or holds. */
function leaks(value: unknown): string[] {
  const text = JSON.stringify(value);
  return [w.marker, w.hiddenMonth, ...hiddenIds()].filter((secret) => text.includes(secret));
}

/** Compares what each id did with what the first did; returns what differs or leaks. */
async function compare(label: string, runs: readonly { id: string; run: () => Promise<Effect> }[]): Promise<string[]> {
  const problems: string[] = [];
  const effects: { id: string; effect: Effect }[] = [];
  for (const { id, run } of runs) effects.push({ id, effect: await run() });
  const [reference] = effects;
  if (reference === undefined) return problems;
  if (reference.effect.result.code === 'malformed') problems.push(`${label}: the test's own input is malformed`);
  for (const { id, effect } of effects) {
    if (JSON.stringify(effect.result) !== JSON.stringify(reference.effect.result)) {
      problems.push(`${label} with ${id}: answered ${JSON.stringify(effect.result)}, with ${reference.id} ${JSON.stringify(reference.effect.result)}`);
    }
    if (shape(effect.events) !== shape(reference.effect.events)) {
      problems.push(`${label} with ${id}: wrote ${shape(effect.events)}, with ${reference.id} ${shape(reference.effect.events)}`);
    }
    const found = leaks([effect.result, effect.events]);
    if (found.length > 0) problems.push(`${label} with ${id}: leaks ${found.join(', ')}`);
    if (effect.events.some((event) => hiddenIds().includes(event.entityId))) problems.push(`${label} with ${id}: reached a hidden row`);
  }
  return problems;
}

describe('an agent-marked op over the socket, for every operation and every id path in the registry', () => {
  test('every operation has a case, and every id path a kind', () => {
    expect(Object.keys(CASES).sort()).toEqual([...operationNames].sort());
    // Every path where an input schema holds an id is one this sweep tries, or names a period.
    for (const access of operationAccess()) {
      const tried = new Set(idPaths(access.name).map((entry) => entry.path));
      const missing = access.idPaths.filter((path) => !tried.has(path) && UNCHECKED[path] !== 'not private');
      expect([access.name, missing]).toEqual([access.name, []]);
    }
    for (const name of operationNames) {
      expect(() => idPaths(name)).not.toThrow();
      for (const path of Object.keys(CASES[name].shapes ?? {})) {
        expect([name, idPaths(name).some((entry) => entry.path === path)]).toEqual([name, true]);
      }
    }
  });

  const agentOperations = operationNames.filter((name) => !operations[name].userOnly);
  // Grouped so a failure names a small set; each group runs every path of every operation in it.
  const groups = [agentOperations.slice(0, 12), agentOperations.slice(12, 24), agentOperations.slice(24, 36), agentOperations.slice(36, 48), agentOperations.slice(48)];
  for (const group of groups) {
    test(`a hidden id and a missing one are answered and written alike: ${group.join(', ')}`, async () => {
      const problems: string[] = [];
      let runs = 0;
      for (const name of group) {
        for (const { path, kind } of idPaths(name)) {
          const ids = [UNKNOWN_ID, ...hiddenOf(kind)];
          runs += ids.length;
          problems.push(
            ...(await compare(
              `${name} ${path}`,
              ids.map((id) => ({ id, run: () => asAgent(name, inputFor(name, path, id)) })),
            )),
          );
        }
      }
      expect(problems).toEqual([]);
      expect(runs).toBeGreaterThan(0);
    });
  }

  test('a hidden batch named on the message is answered and written like a missing one, for every operation', async () => {
    const problems: string[] = [];
    for (const name of agentOperations) {
      const ids = [UNKNOWN_ID, ...w.hidden.batches];
      problems.push(
        ...(await compare(
          `${name} in a batch`,
          ids.map((id) => ({ id, run: () => asAgent(name, inputFor(name, null, null), id) })),
        )),
      );
    }
    expect(problems).toEqual([]);
  });

  test('the rules that read the base answer a hidden thing like a missing one: a scrubbed thought, a node that changed level', async () => {
    // What another device did, which this one had not seen: a hidden thought scrubbed, a hidden item made a topic.
    const user = { actor: 'user' };
    const thought = w.hidden.thoughts[0] ?? '';
    const item = w.hidden.items[0] ?? '';
    scrubThought(h.db, user, { thoughtId: thought });
    promoteItem(h.db, user, { itemId: item });
    const problems: string[] = [];
    const cases: [OperationName, (id: string) => unknown][] = [
      ['editThought', (id) => ({ thoughtId: id, text: 'typed by an agent' })],
      ['resolveAsNew', (id) => ({ thoughtId: id, as: { kind: 'item', topicId: v.topic, title: 'typed by an agent' } })],
      ['addAttachment', (id) => ({ thoughtId: id, ...attachment })],
      ['reorderNode', (id) => ({ nodeId: id, place: { after: v.item } })],
      ['renameNode', (id) => ({ nodeId: id, title: 'typed by an agent' })],
    ];
    for (const [name, input] of cases) {
      const target = name === 'reorderNode' || name === 'renameNode' ? item : thought;
      for (const base of [0, Number.MAX_SAFE_INTEGER]) {
        problems.push(
          ...(await compare(
            `${name} with base ${base}`,
            [UNKNOWN_ID, target].map((id) => ({ id, run: () => asAgent(name, input(id), undefined, base) })),
          )),
        );
      }
    }
    expect(problems).toEqual([]);
    // The same from the user, who may know: the stale edit is dropped as scrubbed, the stale order as the wrong kind.
    const asUser = async (name: string, input: unknown): Promise<ResultMessage> => {
      const message: OpMessage = { type: 'op', opId: ulid(), name, input, at: new Date().toISOString(), base: 0 };
      desktop.send(message);
      return (await desktop.waitFor((m) => m.type === 'result' && m.opId === message.opId)) as ResultMessage;
    };
    expect(await asUser('editThought', { thoughtId: thought, text: 'typed by the user' })).toMatchObject({ outcome: 'dropped', code: 'scrubbed' });
    expect(await asUser('reorderNode', { nodeId: item, place: { after: v.item } })).toMatchObject({ outcome: 'dropped', code: 'wrong_kind' });
  });

  test('every user-only operation is refused for an agent alike, whether its ids are visible, hidden, or missing', async () => {
    const userOnly = operationNames.filter((name) => operations[name].userOnly);
    expect(userOnly.length).toBeGreaterThan(0);
    const problems: string[] = [];
    for (const name of userOnly) {
      for (const { path, kind } of idPaths(name)) {
        const ids = [visibleOf(kind), UNKNOWN_ID, ...hiddenOf(kind)];
        const runs = ids.map((id) => ({ id, run: () => asAgent(name, inputFor(name, path, id)) }));
        problems.push(...(await compare(`${name} ${path}`, runs)));
        const first = await asAgent(name, inputFor(name, path, visibleOf(kind)));
        if (first.result.outcome !== 'dropped' || first.result.code !== 'forbidden' || first.events.length > 0) {
          problems.push(`${name} ${path}: not refused as forbidden: ${JSON.stringify(first)}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  test('the same operations by the user do reach the hidden things, so the sweep has something to miss', async () => {
    const node = w.hidden.items[0] ?? '';
    const message: OpMessage = {
      type: 'op',
      opId: ulid(),
      name: 'renameNode',
      input: { nodeId: node, title: `${w.marker} renamed by the user` },
      at: new Date().toISOString(),
    base: Number.MAX_SAFE_INTEGER,
    };
    desktop.send(message);
    expect(await desktop.waitFor((m) => m.type === 'result' && m.opId === message.opId)).toMatchObject({ outcome: 'applied' });
    // And the desktop's connection receives it, hidden or not: a connection is a device's, never an agent's.
    const events = desktop.received.filter((m): m is CommitMessage => m.type === 'commit').flatMap((m) => m.events);
    expect(events.some((event) => event.opId === message.opId && event.entityId === node)).toBe(true);
  });
});
