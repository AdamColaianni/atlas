import { captureThought, resolveAsSame, trashThought } from './capture.js';
import { markDone } from './doing.js';
import { selectRow, selectRows, startBatch, type AtlasDb } from './events.js';
import { FIXTURE_NOW, buildFixture, type Fixture } from './fixtures.js';
import { ulid } from './ids.js';
import { promoteTopic } from './levels.js';
import { addLink, linkRelated } from './links.js';
import { archiveList, createList } from './lists.js';
import { addListEntry, addStep, demoteArea, demoteTopic } from './made-before.js';
import { operationRefs, operations, type OperationName } from './operations.js';
import { assertCanSeeAll, listVisibleEvents } from './privacy.js';
import { getList, getNode, getThought, listInbox, listLists, search } from './queries.js';
import { scrubThought } from './scrub.js';
import { removeStep } from './steps.js';
import {
  archiveNode,
  changeItemType,
  editNode,
  emptyTrash,
  mergeNodes,
  promoteItem,
  renameNode,
  trashNode,
} from './tree.js';
import type { OperationContext } from './types.js';
import { undoBatch } from './undo.js';
import { getWarnings } from './warnings.js';

/**
 * Cases for the conflict policy's sweeps (`sync-policy-sweep-*.test.ts`) and
 * `sync-policy-text-and-privacy.test.ts`: every target state built generically from the fixture,
 * every operation that carries typed text, and what an agent can read. Test
 * code only; left out of the build.
 */

export const EARLIER = new Date(FIXTURE_NOW.getTime() - 60_000);
export const SHA = 'a'.repeat(64);

export function device(extra: Partial<OperationContext> = {}): OperationContext {
  return { actor: 'user', now: EARLIER, opId: ulid(EARLIER), ...extra };
}

export function agent(extra: Partial<OperationContext> = {}): OperationContext {
  return { actor: 'agent:claude', now: EARLIER, opId: ulid(EARLIER), ...extra };
}

export function remove(f: Fixture, nodeId: string): void {
  trashNode(f.db, f.ctx, { nodeId });
  emptyTrash(f.db, f.ctx);
}


export function undoneBatch(f: Fixture): string {
  const batch = startBatch(f.db, { actor: 'user', summary: 'b', now: FIXTURE_NOW }).id;
  undoBatch(f.db, f.ctx, batch);
  return batch;
}

const TEXT_COLUMNS: readonly [string, string][] = [
  ['thoughts', 'text'],
  ['thoughts', 'note'],
  ['nodes', 'title'],
  ['nodes', 'body'],
  ['nodes', 'fields'],
  ['steps', 'title'],
  ['links', 'to_ref'],
  ['links', 'label'],
  ['lists', 'title'],
  ['list_entries', 'note'],
  ['periods', 'title'],
  ['attachments', 'filename'],
  ['aliases', 'term'],
  ['aliases', 'expansion'],
  ['batches', 'summary'],
];

/** Whether the text is in some row: a node, step, thought, note, link, list, and so on. */
export function kept(db: AtlasDb, text: string): boolean {
  return TEXT_COLUMNS.some(
    ([table, column]) =>
      selectRow(db, `SELECT 1 AS found FROM ${table} WHERE instr(lower(${column}), lower(:text)) > 0 LIMIT 1`, { text }) !== undefined,
  );
}

/** Everything an agent can read through the reads core offers, as one string. */
export function agentReadable(db: AtlasDb): string {
  const parts: unknown[] = [listInbox(db, { viewer: 'agent' })];
  const tryRead = (read: () => unknown): void => {
    try {
      parts.push(read());
    } catch {
      // Hidden or gone: refused as missing, which shows nothing.
    }
  };
  for (const row of selectRows(db, `SELECT id FROM nodes`)) tryRead(() => getNode(db, String(row['id']), { viewer: 'agent' }));
  for (const row of selectRows(db, `SELECT id FROM thoughts`)) tryRead(() => getThought(db, String(row['id']), { viewer: 'agent' }));
  for (const list of listLists(db, { includeArchived: true, viewer: 'agent' })) tryRead(() => getList(db, list.id, { viewer: 'agent' }));
  parts.push(listVisibleEvents(db, { limit: 1000 }, { viewer: 'agent' }));
  parts.push(getWarnings(db, { viewer: 'agent' }));
  return JSON.stringify(parts).toLowerCase();
}

export function agentFinds(db: AtlasDb, text: string, readable: string = agentReadable(db)): boolean {
  return readable.includes(text.toLowerCase()) || search(db, { query: text }, { viewer: 'agent' }).length > 0;
}

export interface State {
  readonly f: Fixture;
  readonly step: string;
  readonly list: string;
  readonly thought: string;
  batch?: string;
}

/** What the other device did first, built from the fixture alone. */
export const STATES: Record<string, (s: State) => void> = {
  none: () => undefined,
  itemTrashed: (s) => void trashNode(s.f.db, s.f.ctx, { nodeId: s.f.items.refreshVarnish }),
  itemRemoved: (s) => remove(s.f, s.f.items.refreshVarnish),
  itemArchived: (s) => void archiveNode(s.f.db, s.f.ctx, { nodeId: s.f.items.refreshVarnish }),
  topicTrashed: (s) => void trashNode(s.f.db, s.f.ctx, { nodeId: s.f.topics.boatUpkeep }),
  topicRemoved: (s) => remove(s.f, s.f.topics.boatUpkeep),
  topicArchived: (s) => void archiveNode(s.f.db, s.f.ctx, { nodeId: s.f.topics.boatUpkeep }),
  areaRemoved: (s) => remove(s.f, s.f.areas.boat),
  areaArchived: (s) => void archiveNode(s.f.db, s.f.ctx, { nodeId: s.f.areas.boat }),
  areaTrashed: (s) => void trashNode(s.f.db, s.f.ctx, { nodeId: s.f.areas.boat }),
  areaMerged: (s) => void mergeNodes(s.f.db, s.f.ctx, { loserId: s.f.areas.boat, survivorId: s.f.areas.house }),
  itemMerged: (s) => void mergeNodes(s.f.db, s.f.ctx, { loserId: s.f.items.refreshVarnish, survivorId: s.f.items.fenderRopes }),
  topicMerged: (s) => void mergeNodes(s.f.db, s.f.ctx, { loserId: s.f.topics.boatUpkeep, survivorId: s.f.topics.boatChandlery }),
  itemPromoted: (s) => void promoteItem(s.f.db, s.f.ctx, { itemId: s.f.items.refreshVarnish }),
  topicPromoted: (s) => void promoteTopic(s.f.db, s.f.ctx, { topicId: s.f.topics.boatUpkeep }),
  topicDemoted: (s) => void demoteTopic(s.f.db, s.f.ctx, { topicId: s.f.topics.boatUpkeep, intoTopicId: s.f.topics.boatChandlery }),
  areaDemoted: (s) => void demoteArea(s.f.db, s.f.ctx, { areaId: s.f.areas.boat, intoAreaId: s.f.areas.house }),
  itemDone: (s) => void markDone(s.f.db, s.f.ctx, { nodeId: s.f.items.refreshVarnish }),
  itemFact: (s) => void changeItemType(s.f.db, s.f.ctx, { itemId: s.f.items.refreshVarnish, itemType: 'fact' }),
  stepRemoved: (s) => void removeStep(s.f.db, s.f.ctx, { stepId: s.step }),
  stepRemovedForGood: (s) => {
    removeStep(s.f.db, s.f.ctx, { stepId: s.step });
    emptyTrash(s.f.db, s.f.ctx);
  },
  thoughtResolved: (s) => void resolveAsSame(s.f.db, s.f.ctx, { thoughtId: s.thought, nodeId: s.f.items.plumber }),
  thoughtTrashed: (s) => void trashThought(s.f.db, s.f.ctx, { thoughtId: s.thought }),
  thoughtDeleted: (s) => {
    resolveAsSame(s.f.db, s.f.ctx, { thoughtId: s.thought, nodeId: s.f.items.plumber });
    remove(s.f, s.f.items.plumber);
  },
  thoughtScrubbed: (s) => void scrubThought(s.f.db, s.f.ctx, { thoughtId: s.thought }),
  // A thought worded as the item's title, scrubbed together with that title.
  itemTitleScrubbed: (s) => {
    const title = getNode(s.f.db, s.f.items.refreshVarnish).node.title;
    const copy = captureThought(s.f.db, s.f.ctx, { text: title }).thought.id;
    scrubThought(s.f.db, s.f.ctx, { thoughtId: copy, also: [{ kind: 'node_title', id: s.f.items.refreshVarnish }] });
  },
  batchUndone: (s) => {
    s.batch = undoneBatch(s.f);
  },
  duplicates: (s) => {
    addLink(s.f.db, s.f.ctx, { fromNode: s.f.items.refreshVarnish, toKind: 'url', toRef: 'https://TOKURL.test', label: 'old' });
    linkRelated(s.f.db, s.f.ctx, { nodeId: s.f.items.refreshVarnish, otherId: s.f.items.fenderRopes, label: 'old' });
    addListEntry(s.f.db, s.f.ctx, { listId: s.list, nodeId: s.f.items.refreshVarnish, note: 'old' });
  },
  listArchived: (s) => void archiveList(s.f.db, s.f.ctx, { listId: s.list }),
};

/** Every operation that carries typed text, with the strings it typed. `thought` marks those aimed at the state's thought. */
export interface Typed {
  readonly send: (s: State) => [OperationName, Record<string, unknown>];
  readonly tokens: readonly string[];
  readonly thought?: true;
}

export const TYPED: Record<string, Typed> = {
  captureThought: { send: () => ['captureThought', { text: 'TOKA' }], tokens: ['TOKA'] },
  editThought: { send: (s) => ['editThought', { thoughtId: s.thought, text: 'TOKA' }], tokens: ['TOKA'], thought: true },
  resolveAsPartStep: {
    send: (s) => ['resolveAsPart', { thoughtId: s.thought, nodeId: s.f.items.refreshVarnish, as: 'step', title: 'TOKA' }],
    tokens: ['TOKA'],
    thought: true,
  },
  resolveAsRelated: {
    send: (s) => ['resolveAsRelated', { thoughtId: s.thought, relatedNodeId: s.f.items.refreshVarnish, title: 'TOKA' }],
    tokens: ['TOKA'],
    thought: true,
  },
  resolveAsRelatedTopic: {
    send: (s) => ['resolveAsRelated', { thoughtId: s.thought, relatedNodeId: s.f.items.plumber, topicId: s.f.topics.boatUpkeep, title: 'TOKA' }],
    tokens: ['TOKA'],
    thought: true,
  },
  resolveAsNewItem: {
    send: (s) => ['resolveAsNew', { thoughtId: s.thought, as: { kind: 'item', topicId: s.f.topics.boatUpkeep, title: 'TOKA' } }],
    tokens: ['TOKA'],
    thought: true,
  },
  resolveAsNewTopic: {
    send: (s) => ['resolveAsNew', { thoughtId: s.thought, as: { kind: 'topic', areaId: s.f.areas.boat, title: 'TOKA' } }],
    tokens: ['TOKA'],
    thought: true,
  },
  createTopic: { send: (s) => ['createTopic', { areaId: s.f.areas.boat, title: 'TOKA', body: 'TOKB' }], tokens: ['TOKA', 'TOKB'] },
  createItem: {
    send: (s) => [
      'createItem',
      { topicId: s.f.topics.boatUpkeep, title: 'TOKA', body: 'TOKB', fields: { k: 'TOKC', n: { deep: 'TOKD' } }, place: { after: s.f.items.refreshVarnish } },
    ],
    tokens: ['TOKA', 'TOKB', 'TOKC', 'TOKD'],
  },
  renameNode: { send: (s) => ['renameNode', { nodeId: s.f.items.refreshVarnish, title: 'TOKA' }], tokens: ['TOKA'] },
  renameTopic: { send: (s) => ['renameNode', { nodeId: s.f.topics.boatUpkeep, title: 'TOKA' }], tokens: ['TOKA'] },
  editNode: { send: (s) => ['editNode', { nodeId: s.f.items.refreshVarnish, body: 'TOKA', fields: { k: 'TOKB' } }], tokens: ['TOKA', 'TOKB'] },
  editNodeFields: { send: (s) => ['editNode', { nodeId: s.f.items.refreshVarnish, body: null, fields: { k: 'TOKB' } }], tokens: ['TOKB'] },
  editTopicDefault: {
    send: (s) => ['editNode', { nodeId: s.f.topics.boatUpkeep, body: 'TOKA', fields: { k: 'TOKB' }, defaultType: 'fact' }],
    tokens: ['TOKA', 'TOKB'],
  },
  editAreaKind: { send: (s) => ['editNode', { nodeId: s.f.areas.boat, body: 'TOKA', areaKind: 'role' }], tokens: ['TOKA'] },
  changeItemType: { send: (s) => ['changeItemType', { itemId: s.f.items.refreshVarnish, itemType: 'person', fields: { k: 'TOKA' } }], tokens: ['TOKA'] },
  addStep: { send: (s) => ['addStep', { itemId: s.f.items.refreshVarnish, title: 'TOKA' }], tokens: ['TOKA'] },
  editStep: { send: (s) => ['editStep', { stepId: s.step, title: 'TOKA' }], tokens: ['TOKA'] },
  setWaiting: { send: (s) => ['setWaiting', { nodeId: s.f.items.refreshVarnish, waitingOn: 'TOKA' }], tokens: ['TOKA'] },
  createList: {
    send: (s) => ['createList', { title: 'TOKA', areaId: s.f.areas.boat, nodeIds: [s.f.items.refreshVarnish, s.f.items.fenderRopes] }],
    tokens: ['TOKA'],
  },
  createListRule: { send: (s) => ['createList', { title: 'TOKA', kind: 'rule', rule: { topicId: s.f.topics.boatUpkeep } }], tokens: ['TOKA'] },
  createListPeriod: {
    send: (s) => ['createList', { title: 'TOKA', kind: 'rule', rule: { periodId: s.f.periods.autumn }, areaId: s.f.areas.boat }],
    tokens: ['TOKA'],
  },
  renameList: { send: (s) => ['renameList', { listId: s.list, title: 'TOKA' }], tokens: ['TOKA'] },
  // What the screens send for a new name and a new pin in one save: one operation, so the name never applies without the pin.
  pinListNamed: { send: (s) => ['pinList', { listId: s.list, areaId: s.f.areas.boat, title: 'TOKA' }], tokens: ['TOKA'] },
  // No typed text: here so the pin meets every state, and no private title shows through it.
  pinList: { send: (s) => ['pinList', { listId: s.list, areaId: s.f.areas.boat }], tokens: [] },
  addListEntry: { send: (s) => ['addListEntry', { listId: s.list, nodeId: s.f.items.refreshVarnish, note: 'TOKA' }], tokens: ['TOKA'] },
  addLinkUrl: {
    send: (s) => ['addLink', { fromNode: s.f.items.refreshVarnish, toKind: 'url', toRef: 'https://TOKURL.test', label: 'TOKA' }],
    tokens: ['TOKURL', 'TOKA'],
  },
  addLinkNode: {
    send: (s) => ['addLink', { fromNode: s.f.items.plumber, toKind: 'node', toRef: s.f.items.refreshVarnish, label: 'TOKA' }],
    tokens: ['TOKA'],
  },
  linkRelated: { send: (s) => ['linkRelated', { nodeId: s.f.items.refreshVarnish, otherId: s.f.items.fenderRopes, label: 'TOKA' }], tokens: ['TOKA'] },
  linkRelatedOther: { send: (s) => ['linkRelated', { nodeId: s.f.items.plumber, otherId: s.f.items.refreshVarnish, label: 'TOKA' }], tokens: ['TOKA'] },
  addAttachmentNode: {
    send: (s) => ['addAttachment', { nodeId: s.f.items.refreshVarnish, filename: 'TOKA.pdf', mime: 'application/pdf', sha256: SHA, path: 'a/x.pdf' }],
    tokens: ['TOKA.pdf'],
  },
  addAttachmentThought: {
    send: (s) => ['addAttachment', { thoughtId: s.thought, filename: 'TOKA.pdf', mime: 'application/pdf', sha256: SHA, path: 'a/x.pdf' }],
    tokens: ['TOKA.pdf'],
    thought: true,
  },
  editPeriod: { send: (s) => ['editPeriod', { periodId: s.f.periods.autumn, title: 'TOKA' }], tokens: ['TOKA'] },
  createPeriod: { send: () => ['createPeriod', { title: 'TOKA', startDate: '2026-01-01', endDate: '2026-01-31' }], tokens: ['TOKA'] },
  createArea: { send: () => ['createArea', { title: 'TOKA', body: 'TOKB', areaKind: 'area' }], tokens: ['TOKA', 'TOKB'] },
  addAlias: { send: () => ['addAlias', { term: 'TOKA', expansion: 'TOKB' }], tokens: ['TOKA', 'TOKB'] },
};

/**
 * Where text may rightly go nowhere. There are two such places and no other:
 * text aimed at a place that a scrub erased, sent by a device that had not
 * seen the scrub (`seen` false), and a file for a thought that emptying the
 * trash deleted.
 */
export function mayVanish(state: string, op: string, typed: Typed, seen = false): boolean {
  if (!seen && state === 'thoughtScrubbed' && typed.thought === true) return true;
  if (!seen && state === 'itemTitleScrubbed' && op === 'renameNode') return true;
  return op === 'addAttachmentThought' && state === 'thoughtDeleted';
}

export function setUp(stateName: string): State {
  const f = buildFixture();
  const holder = ['topicDemoted', 'areaDemoted'].includes(stateName) ? f.items.plumber : f.items.refreshVarnish;
  return {
    f,
    step: addStep(f.db, f.ctx, { itemId: holder, title: 'a step' }).id,
    list: createList(f.db, f.ctx, { title: 'A list' }).id,
    thought: captureThought(f.db, f.ctx, { text: 'TOKTHOUGHT' }).thought.id,
  };
}

/**
 * The Boat area and what is in it are private, with titles that say so, so a
 * private title showing anywhere an agent reads is caught. The area and its
 * topics are private on their own rows, so they stay private through any
 * change of level; the items inherit it (an item private on its own row could
 * not become a step).
 */
export function hideCar(f: Fixture): void {
  const titles: [string, string][] = [
    [f.areas.boat, 'HIDDENAREA'],
    [f.topics.boatUpkeep, 'HIDDENTOPIC'],
    [f.topics.boatChandlery, 'HIDDENBUY'],
    [f.items.refreshVarnish, 'HIDDENITEM'],
    [f.items.fenderRopes, 'HIDDENFENDER'],
  ];
  for (const [id, title] of titles) renameNode(f.db, f.ctx, { nodeId: id, title });
  for (const id of [f.areas.boat, f.topics.boatUpkeep, f.topics.boatChandlery]) editNode(f.db, f.ctx, { nodeId: id, privacy: 'none' });
}

export const HIDDEN_TITLES = ['HIDDENAREA', 'HIDDENTOPIC', 'HIDDENBUY', 'HIDDENITEM', 'HIDDENFENDER'];

/** Operations that say `privacy: 'none'` themselves, aimed at public places. */
export const ASKED_PRIVATE: Record<string, Typed> = {
  captureThoughtPrivate: { send: () => ['captureThought', { text: 'TOKA', privacy: 'none' }], tokens: ['TOKA'] },
  createAreaPrivate: { send: () => ['createArea', { title: 'TOKA', areaKind: 'area', privacy: 'none' }], tokens: ['TOKA'] },
  createTopicPrivate: { send: (s) => ['createTopic', { areaId: s.f.areas.house, title: 'TOKA', privacy: 'none' }], tokens: ['TOKA'] },
  createItemPrivate: { send: (s) => ['createItem', { topicId: s.f.topics.houseJobs, title: 'TOKA', privacy: 'none' }], tokens: ['TOKA'] },
  editNodePrivate: { send: (s) => ['editNode', { nodeId: s.f.items.plumber, body: 'TOKA', privacy: 'none' }], tokens: ['TOKA'] },
  createItemPrivateIntoCar: {
    send: (s) => ['createItem', { topicId: s.f.topics.boatUpkeep, title: 'TOKA', privacy: 'none' }],
    tokens: ['TOKA'],
  },
};

/** States that make a public place gone or changed, for the operations that ask for privacy. */
export const ASKED_STATES: Record<string, (s: State) => void> = {
  none: () => undefined,
  batchUndone: (s) => {
    s.batch = undoneBatch(s.f);
  },
  healthTrashed: (s) => void trashNode(s.f.db, s.f.ctx, { nodeId: s.f.areas.house }),
  dentistRemoved: (s) => remove(s.f, s.f.items.plumber),
  dentistMerged: (s) => void mergeNodes(s.f.db, s.f.ctx, { loserId: s.f.items.plumber, survivorId: s.f.items.watering }),
  appointmentsDemoted: (s) => {
    changeItemType(s.f.db, s.f.ctx, { itemId: s.f.items.watering, itemType: 'task' });
    demoteTopic(s.f.db, s.f.ctx, { topicId: s.f.topics.houseJobs, intoTopicId: s.f.topics.workbench });
  },
  topicTrashed: (s) => void trashNode(s.f.db, s.f.ctx, { nodeId: s.f.topics.boatUpkeep }),
  topicArchived: (s) => void archiveNode(s.f.db, s.f.ctx, { nodeId: s.f.topics.boatUpkeep }),
};

/**
 * The two operations after which an area is no area, as a device sends
 * them: a list pinned to it has to go somewhere, and a list has no privacy
 * of its own. `setUp('areaDemoted')` builds a Boat area that can be demoted.
 */
export const AREA_GOES: Record<string, (s: State) => [OperationName, Record<string, unknown>][]> = {
  demoteArea: (s) => [['demoteArea', { areaId: s.f.areas.boat, intoAreaId: s.f.areas.house }]],
  emptyTrash: (s) => [
    ['trashNode', { nodeId: s.f.areas.boat }],
    ['emptyTrash', { nodeIds: [s.f.areas.boat] }],
  ],
};

/** The operations of `TYPED` that type on a list or pin one, which the other device may have made first. */
export const LIST_TYPED = ['createList', 'createListPeriod', 'renameList', 'pinListNamed', 'pinList', 'addListEntry'] as const;

export function namesHidden(db: AtlasDb, name: OperationName, input: Record<string, unknown>): boolean {
  try {
    assertCanSeeAll(db, 'agent', operationRefs(operations[name], operations[name].input.parse(input)));
    return false;
  } catch {
    return true;
  }
}
