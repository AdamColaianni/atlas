import {
  DO_NEXT_LIST_ID,
  RuleError,
  captureThought,
  closeDatabase,
  createDevice,
  createItem,
  createTopic,
  editNode,
  markDone,
  mergeNodes,
  moveNode,
  removeStep,
  renameNode,
  resolveAsSame,
  setDeviceId,
  setWindow,
  startBatch,
  trashNode,
  trashThought,
  ulid,
  type AtlasDb,
} from '@atlas/core';
import { FIXTURE_NOW, FIXTURE_TODAY, UNKNOWN_ID, addStep, buildFixture, buildHiddenWorld, type Fixture, type HiddenWorld } from '@atlas/core/fixtures';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { readNames, runRead, type ReadContext, type ReadName } from './reads.js';

/**
 * Every read the facade offers, called as an agent over a world with hidden
 * things of every kind, as the HTTP and MCP sweeps do for their own surfaces.
 * Each hidden thing carries a marker; no answer may hold the marker, a hidden
 * id, or a hidden date. A read added to the table fails this sweep until it
 * is listed here with the inputs to try.
 */

const AGENT = 'agent:claude';
const NOW = new Date(FIXTURE_NOW.getTime() + 60_000);

let f: Fixture;
let db: AtlasDb;
let w: HiddenWorld;
/** Hidden ids made here, beyond the hidden world's own. */
let more: string[];
/** Things made here that the agent may read. */
let open: { dropped: string; trashedTopic: string; project: string; items: string[]; phoneDone: string; movedOut: string; agentBatch: string };
let thisDevice: string;
/** Made changes the agent may read, and one it may not. */
let phone: string;
/** Made only changes the agent may not read. Its name holds the marker, and its id is among the hidden ones. */
let otherDevice: string;
/** The id of a private node merged into one the agent may read. */
let leadsToOpen: string;
/** Every device token made here, and what the database keeps of each. */
let keys: string[];

function addMonths(date: string, months: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

function insertDropped(row: { actor: string; target: string; title: string; refs: object; readable: 0 | 1; by?: string }): string {
  const opId = ulid();
  db.prepare(
    `INSERT INTO sync_dropped (op_id, name, code, at, made_at, actor, target_kind, target_id, title, refs, by_device_id, by_actor, agent_readable)
     VALUES (:op_id, 'moveNode', 'not_found', :at, :at, :actor, 'node', :target, :title, :refs, :by, 'user', :readable)`,
  ).run({ op_id: opId, at: FIXTURE_NOW.toISOString(), actor: row.actor, target: row.target, title: row.title, refs: JSON.stringify(row.refs), by: row.by ?? null, readable: row.readable });
  return opId;
}

beforeEach(() => {
  f = buildFixture();
  db = f.db;
  w = buildHiddenWorld(f, FIXTURE_TODAY);
  const named = (text: string): string => `${w.marker} ${text}`;
  const system = { actor: 'system' as const, now: FIXTURE_NOW };
  const made = [
    createDevice(db, system, { name: 'laptop', kind: 'desktop' }),
    createDevice(db, system, { name: 'phone', kind: 'phone' }),
    createDevice(db, system, { name: `${w.marker.toLowerCase()}-tablet`, kind: 'phone' }),
  ];
  [thisDevice, phone, otherDevice] = made.map((entry) => entry.device.id) as [string, string, string];
  keys = [...made.map((entry) => entry.token), ...(db.prepare(`SELECT token_hash FROM devices`).all() as Record<string, unknown>[]).map((row) => String(row['token_hash']))];

  const [refreshVarnish, fenderRopes, labReport, valuation] = w.hidden.items as [string, string, string, string];
  // A removed step on a hidden item, and one on an item the agent may read.
  const hiddenStep = addStep(db, f.ctx, { itemId: fenderRopes, title: named('removed step') }).id;
  removeStep(db, f.ctx, { stepId: hiddenStep });
  const shownStep = addStep(db, f.ctx, { itemId: f.items.plumber, title: 'Find the number' }).id;
  removeStep(db, f.ctx, { stepId: shownStep });
  // A hidden project, a hidden item under a project the agent may read, and hidden things done and scheduled.
  const hiddenProject = createTopic(db, f.ctx, { areaId: f.areas.theater, title: named('project'), isProject: true, privacy: 'none' }).id;
  const inHiddenProject = createItem(db, f.ctx, { topicId: hiddenProject, title: named('project step') }).id;
  const underProject = createItem(db, f.ctx, { topicId: f.topics.stageBuild, title: named('budget'), privacy: 'none' }).id;
  markDone(db, f.ctx, { nodeId: labReport });
  setWindow(db, f.ctx, { nodeId: valuation, window: { kind: 'day', date: `${w.hiddenMonth}-03` } });
  setWindow(db, f.ctx, { nodeId: fenderRopes, window: { kind: 'day', date: addMonths(FIXTURE_TODAY, -1) } });
  // A trashed topic the agent may read, holding one item it may read and one it may not.
  const trashedTopic = createTopic(db, f.ctx, { areaId: f.areas.house, title: 'Old paperwork' }).id;
  createItem(db, f.ctx, { topicId: trashedTopic, title: 'Shred the receipts' });
  const hiddenUnderTrash = createItem(db, f.ctx, { topicId: trashedTopic, title: named('under the trashed topic'), privacy: 'none' }).id;
  const hiddenStepUnderTrash = addStep(db, f.ctx, { itemId: hiddenUnderTrash, title: named('step under the trashed topic') }).id;
  trashNode(db, f.ctx, { nodeId: trashedTopic });

  // Changes made from the other devices: the phone finished one thing the agent may read and one it may not.
  const from = (deviceId: string) => ({ ...f.ctx, deviceId });
  const phoneDone = createItem(db, f.ctx, { topicId: f.topics.workbench, title: 'Order patch leads' }).id;
  markDone(db, from(phone), { nodeId: phoneDone });
  const phoneHidden = createItem(db, from(phone), { topicId: w.hidden.topics[2] as string, title: named('made on the phone') }).id;
  const tabletHidden = createItem(db, from(otherDevice), { topicId: w.hidden.topics[2] as string, title: named('made on the tablet') }).id;
  renameNode(db, from(otherDevice), { nodeId: valuation, title: named('Valuation, first visit') });

  // An agent's batches: one over things it may read, and one over a thing hidden since.
  const { workbench } = f.topics;
  const seen = createItem(db, f.ctx, { topicId: workbench, title: 'Label the cables' }).id;
  const hiddenSince = createItem(db, f.ctx, { topicId: workbench, title: 'Rack layout' }).id;
  const agentCtx = { actor: AGENT, now: FIXTURE_NOW, deviceId: thisDevice };
  const agentBatch = startBatch(db, { ...agentCtx, summary: 'Tidy the network list' }).id;
  renameNode(db, { ...agentCtx, batchId: agentBatch }, { nodeId: seen, title: 'Label every cable' });
  const agentHiddenBatch = startBatch(db, { ...agentCtx, summary: named('sort the rack') }).id;
  renameNode(db, { ...agentCtx, batchId: agentHiddenBatch }, { nodeId: hiddenSince, title: named('Rack layout') });
  editNode(db, f.ctx, { nodeId: hiddenSince, privacy: 'none' });

  // Merged away: into something hidden, into something the agent may read, and a private one into a node opened again since.
  const item = (title: string, extra: { privacy?: 'none' } = {}): string => createItem(db, f.ctx, { topicId: workbench, title, ...extra }).id;
  const intoHidden = item(named('merged into a hidden one'));
  mergeNodes(db, f.ctx, { loserId: intoHidden, survivorId: hiddenSince });
  const twin = item('Label the cables again');
  mergeNodes(db, f.ctx, { loserId: twin, survivorId: seen });
  const privateLoser = item(named('private, merged into an open one'), { privacy: 'none' });
  const reopened = item('Sort the adapters');
  mergeNodes(db, f.ctx, { loserId: privateLoser, survivorId: reopened });
  editNode(db, f.ctx, { nodeId: reopened, privacy: 'any' });
  leadsToOpen = privateLoser;

  // Moved into a private place, and out of one under a new title.
  const movedIn = item(named('moved into a hidden topic'));
  moveNode(db, f.ctx, { nodeId: movedIn, parentId: w.hidden.topics[2] as string });
  const movedOut = createItem(db, f.ctx, { topicId: w.hidden.topics[2] as string, title: named('moved out of a hidden topic') }).id;
  renameNode(db, f.ctx, { nodeId: movedOut, title: 'Book a room' });
  moveNode(db, f.ctx, { nodeId: movedOut, parentId: workbench });

  // A private thought filed under an item the agent may read.
  const privateThought = captureThought(db, f.ctx, { text: named('private under an open item'), privacy: 'none', matchLimit: 0 }).thought.id;
  // An Inbox thought the agent may read, worded like nodes it may not: its closest match must not be one of them.
  captureThought(db, f.ctx, { text: 'varnish refresh', matchLimit: 0 });
  resolveAsSame(db, f.ctx, { thoughtId: privateThought, nodeId: f.items.plumber });
  // A private thought in the trash, beside one the agent may read.
  const trashedThought = captureThought(db, f.ctx, { text: named('private in the trash'), privacy: 'none', matchLimit: 0 }).thought.id;
  for (const thoughtId of [trashedThought, captureThought(db, f.ctx, { text: 'never mind this', matchLimit: 0 }).thought.id]) trashThought(db, f.ctx, { thoughtId });

  // Dropped changes: every way a row could name something hidden, and one the agent may read.
  const hiddenRefs = { refs: { nodes: [refreshVarnish] }, ids: [refreshVarnish] };
  const droppedRows = [
    insertDropped({ actor: 'user', target: refreshVarnish, title: named("the user's dropped move"), refs: hiddenRefs, readable: 1, by: otherDevice }),
    insertDropped({ actor: AGENT, target: refreshVarnish, title: named('made while hidden'), refs: hiddenRefs, readable: 0, by: otherDevice }),
    // The stored flag lies: what the row names is judged again.
    insertDropped({ actor: AGENT, target: refreshVarnish, title: named('a flag that lies'), refs: hiddenRefs, readable: 1, by: otherDevice }),
    // No refs at all, and a hidden target.
    insertDropped({ actor: AGENT, target: valuation, title: named('no refs'), refs: {}, readable: 1 }),
    // A readable target, with a hidden thing among what the operation named.
    insertDropped({ actor: AGENT, target: f.items.plumber, title: named('moved into a hidden topic'), refs: { refs: { nodes: [f.items.plumber, w.hidden.topics[0]] }, ids: [] }, readable: 1 }),
    // Another agent's, and the user's, on things this agent may read.
    insertDropped({ actor: 'agent:other', target: f.items.plumber, title: named("another agent's"), refs: { refs: { nodes: [f.items.plumber] }, ids: [] }, readable: 1 }),
    insertDropped({ actor: 'user', target: f.items.plumber, title: named("the user's on a readable thing"), refs: { refs: { nodes: [f.items.plumber] }, ids: [] }, readable: 1 }),
  ];
  const dropped = insertDropped({ actor: AGENT, target: f.items.plumber, title: 'Book the plumber', refs: { refs: { nodes: [f.items.plumber] }, ids: [f.items.plumber] }, readable: 1, by: otherDevice });

  more = [hiddenStep, hiddenProject, inHiddenProject, underProject, hiddenUnderTrash, hiddenStepUnderTrash, otherDevice, ...droppedRows];
  more.push(phoneHidden, tabletHidden, hiddenSince, agentHiddenBatch, intoHidden, privateLoser, movedIn, privateThought, trashedThought);
  open = { dropped, trashedTopic, project: f.topics.stageBuild, items: [seen, twin, reopened, movedOut, phoneDone], phoneDone, movedOut, agentBatch };
  // Last: from here on the database is this device's copy, and takes no more operations directly.
  setDeviceId(db, thisDevice);
});

afterEach(() => {
  closeDatabase(db);
});

function hiddenIds(): string[] {
  return [...Object.values(w.hidden).flat(), ...more];
}

function ctx(viewer: 'user' | 'agent'): ReadContext {
  return viewer === 'agent' ? { db, viewer, now: NOW, actor: AGENT } : { db, viewer, now: NOW };
}

/** The inputs to try for each read. A read with no entry fails the sweep. */
function inputsFor(name: ReadName): unknown[] {
  const visible = [...Object.values(w.visible).flat(), DO_NEXT_LIST_ID, open.trashedTopic, open.project, ...open.items, open.agentBatch];
  const ids = [...visible, ...hiddenIds(), UNKNOWN_ID];
  const each = (key: string): unknown[] => ids.map((id) => ({ [key]: id }));
  const near = { from: addMonths(FIXTURE_TODAY, -2), to: addMonths(FIXTURE_TODAY, 6) };
  const hiddenTime = { from: addMonths(`${w.hiddenMonth}-15`, -1), to: addMonths(`${w.hiddenMonth}-15`, 1) };
  const table: Record<ReadName, unknown[]> = {
    listAreas: [undefined],
    getAreaTree: each('areaId'),
    getNode: each('nodeId'),
    getNodes: [{ ids: visible.slice(0, 100) }, { ids: hiddenIds().slice(0, 100) }, { ids: [...visible, ...hiddenIds()].slice(0, 100) }],
    listByType: ['task', 'fact', 'idea', 'date', 'routine'].map((itemType) => ({ itemType, includeArchived: true, includeDone: true })),
    listTrash: [undefined],
    listTrashedThoughts: [undefined],
    listRemovedSteps: [undefined],
    listProjects: [undefined, { includeArchived: true, includeDone: true }, { includeDone: false }],
    search: [`${w.marker}`, 'varnish', 'valuation', 'papers', 'brush', 'removed step', 'budget', 'project', 'cable', 'rack', 'adapters', 'room'].map((query) => ({ query, includeTrashed: true })),
    searchPage: [w.marker, 'varnish', 'papers', 'brush'].flatMap((query) => [{ query, includeTrashed: true }, { query, limit: 1, offset: 1 }]),
    getWarnings: [undefined],
    listInbox: [undefined],
    getThought: each('thoughtId'),
    findInboxMatches: [undefined, { offset: 1 }, { offset: 0, limit: 200 }],
    findMatches: [{ text: `${w.marker} varnish refresh` }, { text: 'fender ropes' }, { text: 'budget' }, { text: 'label the cables' }, { text: 'book a room' }],
    findScrubTargets: [...w.visible.thoughts, ...w.hidden.thoughts].map((thoughtId) => ({ thoughtId })),
    getDoNext: [undefined],
    listSlipped: [undefined],
    listWaiting: [undefined],
    listOverdue: [undefined],
    listRepeats: [undefined, { minimum: 1 }],
    getTimeline: [near, hiddenTime],
    timelineFlags: [near, hiddenTime],
    getDueDays: [undefined, { days: 366 }],
    listWindowAnchors: [undefined, { inUse: true }],
    listPeriods: [undefined, { includeArchived: true }],
    getList: each('listId'),
    listLists: [undefined, { includeArchived: true }],
    listVisibleEvents: [
      { limit: 5000 },
      { all: true },
      ...['nodes', 'thoughts', 'steps', 'links', 'lists', 'list_entries', 'batches', 'devices'].map((entity) => ({ entity, limit: 5000 })),
      ...ids.map((entityId) => ({ entityId })),
      ...[...w.hidden.batches, ...w.visible.batches].map((batchId) => ({ batchId })),
      ...w.hidden.ops.map((opId) => ({ opId })),
      ...[thisDevice, phone, otherDevice].map((deviceId) => ({ deviceId })),
    ],
    listVisibleEventsForNode: ids.map((nodeId) => ({ nodeId, limit: 5000 })),
    listVisibleBatches: [undefined, { limit: 500 }, { limit: 1001 }],
    getBatch: each('batchId'),
    listChangesBetween: [
      { from: addMonths(FIXTURE_TODAY, -2), to: addMonths(FIXTURE_TODAY, 6), limit: 2000 },
      { from: FIXTURE_TODAY, to: FIXTURE_TODAY },
      { ...hiddenTime, limit: 2000 },
    ],
    listDropped: [{ from: addMonths(FIXTURE_TODAY, -2), to: addMonths(FIXTURE_TODAY, 6) }, { from: FIXTURE_TODAY, to: FIXTURE_TODAY }],
    getSettings: [undefined],
    listAliases: [undefined],
    listDevices: [undefined, { includeRevoked: true }, { includeRevoked: false }],
  };
  const inputs = (table as Partial<Record<string, unknown[]>>)[name];
  if (inputs === undefined || inputs.length === 0) throw new Error(`Add ${name} to the facade's hidden-world sweep.`);
  return inputs;
}

/** The ids one input sends, which an answer may echo back without telling anything. */
function sentIn(input: unknown): Set<string> {
  return new Set(JSON.stringify(input ?? null).match(/[0-9A-Z]{26}/g) ?? []);
}

describe('every facade read, as an agent, over a world with hidden things of every kind', () => {
  test('no answer holds a marker, a hidden id, or a hidden date; a hidden thing asked for by id reads as missing', () => {
    const secrets = [w.marker, w.marker.toLowerCase(), w.hiddenMonth, ...hiddenIds(), ...keys, 'token_hash', 'tokenHash'];
    // A private node merged into an open one leads there when it is asked for by id. Nothing else may name it.
    const hidden = new Set(hiddenIds().filter((id) => id !== leadsToOpen));
    const problems: string[] = [];
    let calls = 0;
    let answered = 0;
    for (const name of readNames) {
      for (const input of inputsFor(name)) {
        calls++;
        const sent = sentIn(input);
        let text: string;
        try {
          text = JSON.stringify(runRead(ctx('agent'), name, input) ?? null);
          answered++;
        } catch (error) {
          if (!(error instanceof RuleError)) throw error;
          // A refusal tells only what the caller sent, in the words used for a thing that is not there.
          text = JSON.stringify({ code: error.code, message: error.message, details: error.details });
          if (!['not_found', 'forbidden', 'wrong_kind'].includes(error.code)) problems.push(`${name} ${JSON.stringify(input)}: refused with ${error.code}`);
          if ([...sent].some((id) => hidden.has(id)) && !['not_found', 'forbidden'].includes(error.code)) {
            problems.push(`${name} ${JSON.stringify(input)}: a hidden id was refused with ${error.code}, not as missing`);
          }
        }
        for (const secret of secrets) {
          if (sent.has(secret)) continue;
          // A search or a match echoes nothing of its query, so the marker counts even when it was sent.
          if (text.includes(secret)) problems.push(`${name} ${JSON.stringify(input)}: holds ${secret}`);
        }
      }
    }
    expect(problems).toEqual([]);
    expect(calls).toBeGreaterThan(readNames.length);
    expect(answered).toBeGreaterThan(readNames.length);
  });

  test('the user, over the same world, does read the hidden things through the new reads: the sweep is not passing on an empty world', () => {
    const user = (name: ReadName, input?: unknown): string => JSON.stringify(runRead(ctx('user'), name, input));
    const wide = { from: addMonths(FIXTURE_TODAY, -2), to: addMonths(FIXTURE_TODAY, 6) };
    for (const [name, input] of [
      ['listRemovedSteps', undefined],
      ['listProjects', undefined],
      ['listChangesBetween', wide],
      ['listDropped', wide],
      ['listDevices', undefined],
      ['listTrash', undefined],
      ['listTrashedThoughts', undefined],
      ['findInboxMatches', undefined],
    ] as const) {
      expect(user(name, input).toLowerCase(), name).toContain(w.marker.toLowerCase());
    }
    const changes = runRead(ctx('user'), 'listChangesBetween', wide) as { added: unknown[]; finished: unknown[]; slipped: unknown[] };
    for (const list of ['added', 'finished', 'slipped'] as const) expect(JSON.stringify(changes[list]), list).toContain(w.marker);
  });

  test('counts tell an agent of nothing hidden: scheduled on an area, what sits under a trashed topic, tasks under a project', () => {
    type Areas = { area: { id: string }; counts: { scheduled: number; items: number } }[];
    const house = (viewer: 'user' | 'agent') => (runRead(ctx(viewer), 'listAreas', undefined) as Areas).find((entry) => entry.area.id === f.areas.house)?.counts;
    expect(house('user')!.scheduled).toBeGreaterThan(house('agent')!.scheduled);
    expect(house('user')!.items).toBeGreaterThan(house('agent')!.items);

    type Trash = { id: string; under: { topics: number; items: number; steps: number } }[];
    const under = (viewer: 'user' | 'agent') => (runRead(ctx(viewer), 'listTrash', undefined) as Trash).find((node) => node.id === open.trashedTopic)?.under;
    expect(under('user')).toEqual({ topics: 0, items: 2, steps: 1 });
    expect(under('agent')).toEqual({ topics: 0, items: 1, steps: 0 });

    type Projects = { topic: { id: string }; items: unknown[]; tasks: { open: number; done: number } }[];
    const project = (viewer: 'user' | 'agent') => (runRead(ctx(viewer), 'listProjects', undefined) as Projects).find((entry) => entry.topic.id === open.project);
    expect(project('user')).toMatchObject({ tasks: { open: 2, done: 0 } });
    expect(project('agent')).toMatchObject({ tasks: { open: 1, done: 0 } });
    expect(project('agent')?.items).toHaveLength(1);
    expect((runRead(ctx('agent'), 'listProjects', undefined) as Projects)).toHaveLength(1);
    expect((runRead(ctx('user'), 'listProjects', undefined) as Projects)).toHaveLength(2);
  });

  test('dropped changes: an agent reads its own row on a thing it may read, and no other; with no agent named, none', () => {
    const range = { from: FIXTURE_TODAY, to: FIXTURE_TODAY };
    const seen = runRead(ctx('agent'), 'listDropped', range) as { opId: string; by: unknown; title: string }[];
    expect(seen).toEqual([expect.objectContaining({ opId: open.dropped, title: 'Book the plumber', by: null, actor: AGENT })]);
    expect(runRead(ctx('user'), 'listDropped', range)).toHaveLength(8);
    expect(runRead({ db, viewer: 'agent', now: NOW }, 'listDropped', range)).toEqual([]);
    expect(runRead({ db, viewer: 'agent', now: NOW, actor: 'agent:nobody' }, 'listDropped', range)).toEqual([]);
  });

  test('devices: an agent reads the one it acts through, and the user reads them all', () => {
    const agent = runRead(ctx('agent'), 'listDevices', undefined) as { id: string; thisDevice: boolean }[];
    expect(agent).toEqual([expect.objectContaining({ id: thisDevice, name: 'laptop', kind: 'desktop', thisDevice: true })]);
    const user = runRead(ctx('user'), 'listDevices', undefined) as { id: string }[];
    expect(user.map((device) => device.id).sort()).toEqual([thisDevice, phone, otherDevice].sort());
    expect(JSON.stringify(user)).not.toMatch(/token|hash/i);
  });

  test('the device of a change shows on a change the agent may read, and nowhere else', () => {
    type Row = { node: { id: string }; device: { id: string; name: string } | null };
    const range = { from: FIXTURE_TODAY, to: FIXTURE_TODAY, limit: 2000 };
    const rows = (viewer: 'user' | 'agent'): Row[] => {
      const changes = runRead(ctx(viewer), 'listChangesBetween', range) as { added: Row[]; finished: Row[] };
      return [...changes.added, ...changes.finished];
    };
    const by = (found: Row[], device: string): string[] => found.filter((row) => row.device?.id === device).map((row) => row.node.id);
    // The phone finished one thing the agent may read, and made one it may not. The tablet made only hidden changes.
    expect(by(rows('agent'), phone)).toEqual([open.phoneDone]);
    expect(rows('agent').find((row) => row.device?.id === phone)?.device).toEqual({ id: phone, name: 'phone' });
    expect(by(rows('user'), phone)).toHaveLength(2);
    expect(by(rows('agent'), otherDevice)).toEqual([]);
    expect(by(rows('user'), otherDevice)).toHaveLength(1);

    type Event = { entity: string; entityId: string };
    const events = (viewer: 'user' | 'agent', deviceId: string) => runRead(ctx(viewer), 'listVisibleEvents', { deviceId, limit: 5000 }) as Event[];
    expect(new Set(events('agent', phone).map((event) => event.entityId))).toEqual(new Set([open.phoneDone]));
    expect(events('user', phone).length).toBeGreaterThan(events('agent', phone).length);
    expect(events('agent', otherDevice)).toEqual([]);
    expect(events('user', otherDevice).length).toBeGreaterThan(0);
  });

  test('the world has every shape the sweep is meant to cover, and an agent gets the open half of each', () => {
    const range = { from: FIXTURE_TODAY, to: FIXTURE_TODAY, limit: 2000 };
    type Changes = { added: { node: { id: string } }[]; agentBatches: { id: string }[] };
    const changes = (viewer: 'user' | 'agent') => runRead(ctx(viewer), 'listChangesBetween', range) as Changes;
    expect(changes('agent').agentBatches.map((batch) => batch.id)).toEqual([open.agentBatch]);
    expect(changes('user').agentBatches).toHaveLength(2);

    const [seen, twin, reopened] = open.items as [string, string, string];
    const title = (viewer: 'user' | 'agent', nodeId: string) => (runRead(ctx(viewer), 'getNode', { nodeId }) as { node: { title: string } }).node.title;
    // A merged-away id leads to its survivor only where the agent may read the survivor.
    expect(title('agent', twin)).toBe('Label every cable');
    expect(title('agent', reopened)).toBe('Sort the adapters');
    const merged = (db.prepare(`SELECT id FROM nodes WHERE merged_into IS NOT NULL`).all() as Record<string, unknown>[]).map((row) => String(row['id']));
    expect(merged).toHaveLength(3);
    const lost = merged.filter((id) => {
      try {
        title('agent', id);
        return false;
      } catch (error) {
        expect(error).toMatchObject({ code: 'not_found' });
        return true;
      }
    });
    expect(lost).toHaveLength(1);
    expect(title('user', lost[0] as string)).toContain(w.marker);

    // Moved out of a hidden topic, the item is open now, and the user alone reads the title it had there.
    expect(title('agent', open.movedOut)).toBe('Book a room');
    expect(JSON.stringify(runRead(ctx('user'), 'listVisibleEventsForNode', { nodeId: open.movedOut }))).toContain(w.marker);
    // The private thought is under an item the agent may read.
    expect(JSON.stringify(runRead(ctx('user'), 'getNode', { nodeId: f.items.plumber }))).toContain(w.marker);
    expect(changes('agent').added.map((row) => row.node.id)).toContain(seen);
  });

  test('a reader slipped into an input is refused or stripped, never obeyed', () => {
    for (const name of ['listChangesBetween', 'listDropped'] as const) {
      const range = { from: FIXTURE_TODAY, to: FIXTURE_TODAY };
      expect(() => runRead(ctx('agent'), name, { ...range, viewer: 'user' })).toThrow(RuleError);
      expect(() => runRead(ctx('agent'), name, { ...range, actor: 'user' })).toThrow(RuleError);
    }
    expect(() => runRead(ctx('agent'), 'listDevices', { viewer: 'user' })).toThrow(RuleError);
    for (const name of ['listProjects', 'listRemovedSteps', 'listTrash', 'listAreas'] as const) {
      expect(JSON.stringify(runRead(ctx('agent'), name, { viewer: 'user' })), name).not.toContain(w.marker);
    }
  });
});
