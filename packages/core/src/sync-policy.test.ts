import { describe, expect, test } from 'vitest';
import { captureThought, doAgain, resolveAsNew, resolveAsSame, trashThought } from './capture.js';
import { DO_NEXT_LIST_ID } from './db.js';
import { logRoutine, markDone } from './doing.js';
import { latestEventSeq, listEvents, selectRow, selectRows, startBatch, type AtlasDb } from './events.js';
import { FIXTURE_NOW, buildFixture, buildHiddenWorld, ruleCode, type Fixture } from './fixtures.js';
import { ulid } from './ids.js';
import { promoteTopic } from './levels.js';
import { addLink, linkRelated } from './links.js';
import { addToDoNext, archiveList, createList, pinList, removeListEntry, renameList } from './lists.js';
import { addListEntry, addStep, demoteArea, demoteTopic } from './made-before.js';
import { operationNames, type OperationName } from './operations.js';
import { listVisibleBatches, listVisibleEvents } from './privacy.js';
import { getDoNext, getNode, getThought, listInbox, listLists } from './queries.js';
import { setSetting } from './settings.js';
import { editStep, removeStep, tickStep } from './steps.js';
import { applyForSync, type SyncResult } from './sync-policy.js';
import { agentFinds } from './sync-sweep-cases.js';
import { typedTextOf } from './sync-text.js';
import { archivePeriod, carryPeriod, editPeriod, resolveSlip, restorePeriod, setDeadline, setWindow } from './time.js';
import {
  archiveNode,
  changeItemType,
  createItem,
  createTopic,
  editNode,
  emptyTrash,
  mergeNodes,
  moveNode,
  promoteItem,
  renameNode,
  restoreNode,
  trashNode,
} from './tree.js';
import type { OperationContext, Thought } from './types.js';
import { undoBatch } from './undo.js';
import { getWarnings } from './warnings.js';
import { addAlias, removeAlias } from './aliases.js';

/**
 * The conflict policy, one test per cell of section 2 of
 * docs/sync-operations.md, then the specific cases of section 4 and agent
 * privacy on every kind of redirect.
 *
 * The server is the only judge, so a cell is tested on one database: build
 * the fixture, run what the other device did first (it reached the server
 * first), then run the device's operation through `applyForSync` with an
 * operation id and an earlier time, as a device that made it offline would.
 * Each test checks the outcome, the rows, and, where something was typed,
 * that the text still exists somewhere afterwards.
 */

const EARLIER = new Date(FIXTURE_NOW.getTime() - 60_000);
const SHA = 'a'.repeat(64);

/** The device's context: the user, an operation id it chose, and the time it made the change. */
function device(extra: Partial<OperationContext> = {}): OperationContext {
  return { actor: 'user', now: EARLIER, opId: ulid(EARLIER), ...extra };
}

function agent(extra: Partial<OperationContext> = {}): OperationContext {
  return { actor: 'agent:claude', now: EARLIER, opId: ulid(EARLIER), ...extra };
}

/** Puts a node in the trash and empties it: removed for good. */
function remove(f: Fixture, nodeId: string): void {
  trashNode(f.db, f.ctx, { nodeId });
  emptyTrash(f.db, f.ctx);
}

function nodeRow(db: AtlasDb, id: string): Record<string, unknown> | undefined {
  return selectRow(db, `SELECT * FROM node_view WHERE id = :id`, { id });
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
  ['batches', 'summary'],
];

/** "No typed text is ever lost": the text is in some row afterwards. */
function expectTextKept(db: AtlasDb, text: string): void {
  const found = TEXT_COLUMNS.some(
    ([table, column]) => selectRow(db, `SELECT 1 AS found FROM ${table} WHERE instr(${column}, :text) > 0 LIMIT 1`, { text }) !== undefined,
  );
  expect([text, found]).toEqual([text, true]);
}

/** The thought a redirect wrote or noted. */
function thoughtOf(result: SyncResult): Thought {
  return result.result as Thought;
}

/** Every event the operation wrote carries the device's operation id. */
function expectOwnEvents(db: AtlasDb, opId: string): void {
  expect(listEvents(db, { opId }).length).toBeGreaterThan(0);
}

interface Cell {
  readonly name: string;
  readonly run: () => void;
}

interface CellSpec<S> {
  /** What the other device did first. Returns what the rest of the cell needs. */
  readonly other: (f: Fixture) => S;
  /** The operation the device sent. */
  readonly send: (f: Fixture, s: S) => readonly [OperationName, unknown];
  readonly ctx?: (f: Fixture, s: S) => OperationContext;
  readonly outcome: SyncResult['outcome'];
  readonly code?: string;
  /** Text the device typed, which must exist somewhere afterwards. */
  readonly typed?: readonly string[];
  readonly check?: (f: Fixture, s: S, result: SyncResult) => void;
  /** An operation that applies and, by design, changes nothing (a second tick). */
  readonly noop?: true;
}

function cell<S>(name: string, spec: CellSpec<S>): Cell {
  return {
    name,
    run: () => {
      const f = buildFixture();
      const s = spec.other(f);
      const ctx = spec.ctx?.(f, s) ?? device();
      const [op, input] = spec.send(f, s);
      const result = applyForSync(f.db, ctx, op, input);
      expect({ outcome: result.outcome, code: result.code }).toEqual({ outcome: spec.outcome, code: spec.code });
      // A redirect always writes; an applied operation may change nothing (a second tick).
      if (result.outcome === 'redirected' && ctx.opId !== undefined) expectOwnEvents(f.db, ctx.opId);
      // An operation that applies changes something, under its own id, unless the cell says it may not.
      if (result.outcome === 'applied' && spec.noop !== true && ctx.opId !== undefined) expectOwnEvents(f.db, ctx.opId);
      if (result.outcome === 'dropped' && ctx.opId !== undefined && result.result === undefined) {
        // A drop writes nothing under the operation's id.
        expect(listEvents(f.db, { opId: ctx.opId })).toEqual([]);
      }
      for (const text of spec.typed ?? []) expectTextKept(f.db, text);
      spec.check?.(f, s, result);
    },
  };
}

function cells(title: string, list: readonly Cell[]): void {
  describe(title, () => {
    for (const c of list) test(c.name, c.run);
  });
}

const none = (): null => null;

// ------------------------------------------------------------------ 2.1

cells('2.1 Editing a node\'s own row', [
  cell('Edited the same field: renameNode, later wins', {
    other: (f) => renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'Other title' }),
    send: (f) => ['renameNode', { nodeId: f.items.refreshVarnish, title: 'Device title' }],
    outcome: 'applied',
    typed: ['Device title'],
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)?.['title']).toBe('Device title'),
  }),
  cell('Edited a different field: editNode fields, both keys stand (U13)', {
    other: (f) => editNode(f.db, f.ctx, { nodeId: f.items.lampfest, fields: { place: 'Harbor hall' } }),
    send: (f) => ['editNode', { nodeId: f.items.lampfest, fields: { date: '2025-09-21' } }],
    outcome: 'applied',
    check: (f) =>
      expect(getNode(f.db, f.items.lampfest).node.fields).toEqual({ place: 'Harbor hall', date: '2025-09-21' }),
  }),
  cell('Moved: renameNode applies where it now is', {
    other: (f) => moveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery }),
    send: (f) => ['renameNode', { nodeId: f.items.refreshVarnish, title: 'Varnish and brush' }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)).toMatchObject({ title: 'Varnish and brush', parent_id: f.topics.boatChandlery }),
  }),
  cell('Item became a topic: renameNode applies to the topic', {
    other: (f) => promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish }),
    send: (f) => ['renameNode', { nodeId: f.items.refreshVarnish, title: 'Varnish project' }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)).toMatchObject({ kind: 'topic', title: 'Varnish project' }),
  }),
  cell('Item became a topic: changeItemType with fields sends them to the Inbox', {
    other: (f) => promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish }),
    send: (f) => ['changeItemType', { itemId: f.items.refreshVarnish, itemType: 'fact', fields: { grade: 'B-30' } }],
    outcome: 'redirected',
    code: 'wrong_kind',
    typed: ['grade: B-30'],
    check: (_f, _s, r) => expect(thoughtOf(r).note).toContain('It is now a topic.'),
  }),
  cell('Item became a topic: changeItemType without fields is dropped', {
    other: (f) => promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish }),
    send: (f) => ['changeItemType', { itemId: f.items.refreshVarnish, itemType: 'fact' }],
    outcome: 'dropped',
    code: 'wrong_kind',
  }),
  cell('Topic became an item: editNode drops the default type and applies the body', {
    other: (f) => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }),
    send: (f) => ['editNode', { nodeId: f.topics.boatUpkeep, body: 'Keep receipts', defaultType: 'fact' }],
    outcome: 'redirected',
    code: 'wrong_kind',
    typed: ['Keep receipts'],
    check: (f) => expect(nodeRow(f.db, f.topics.boatUpkeep)).toMatchObject({ kind: 'item', body: 'Keep receipts' }),
  }),
  cell('Topic became an item: setProject is dropped', {
    other: (f) => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }),
    send: (f) => ['setProject', { topicId: f.topics.boatUpkeep, isProject: true }],
    outcome: 'dropped',
    code: 'wrong_kind',
  }),
  cell('Area became a topic: setAreaState is dropped', {
    other: (f) => demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house }),
    send: (f) => ['setAreaState', { areaId: f.areas.cookbook, areaState: 'current' }],
    outcome: 'dropped',
    code: 'wrong_kind',
  }),
  cell('Item became a step: renameNode becomes editStep (U4)', {
    other: (f) => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }),
    send: (f) => ['renameNode', { nodeId: f.items.refreshVarnish, title: 'Refresh the varnish' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['Refresh the varnish'],
    check: (f) => expect(selectRow(f.db, `SELECT title FROM steps WHERE id = :id`, { id: f.items.refreshVarnish })?.['title']).toBe('Refresh the varnish'),
  }),
  cell('Item became a step: markDone ticks the step (U4)', {
    other: (f) => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }),
    send: (f) => ['markDone', { nodeId: f.items.refreshVarnish }],
    outcome: 'redirected',
    code: 'not_found',
    check: (f) => expect(selectRow(f.db, `SELECT done_at FROM steps WHERE id = :id`, { id: f.items.refreshVarnish })?.['done_at']).not.toBeNull(),
  }),
  cell('Item became a step: editNode body has no step equivalent and goes to the Inbox', {
    other: (f) => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }),
    send: (f) => ['editNode', { nodeId: f.items.refreshVarnish, body: 'Use satin' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['Use satin'],
    check: (_f, _s, r) => expect(thoughtOf(r).note).toContain('It became a step of'),
  }),
  cell('Merged away: renameNode goes to the Inbox naming both (U5)', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }),
    send: (f) => ['renameNode', { nodeId: f.items.refreshVarnish, title: 'Varnish, satin' }],
    outcome: 'redirected',
    code: 'merged',
    typed: ['Varnish, satin'],
    check: (f, _s, r) => {
      expect(thoughtOf(r).note).toContain('Boat › Upkeep › Varnish refresh');
      expect(thoughtOf(r).note).toContain('It was merged into Boat › Chandlery › Fender ropes.');
      expect(nodeRow(f.db, f.items.fenderRopes)?.['title']).toBe('Fender ropes');
    },
  }),
  cell('Merged away: markDone follows to the survivor (U5)', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }),
    send: (f) => ['markDone', { nodeId: f.items.refreshVarnish }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.fenderRopes)?.['status']).toBe('done'),
  }),
  cell('Merged away: setProject is dropped (U5)', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.topics.boatChandlery, survivorId: f.topics.boatUpkeep }),
    send: (f) => ['setProject', { topicId: f.topics.boatChandlery, isProject: true }],
    outcome: 'dropped',
    code: 'merged',
    check: (f) => expect(nodeRow(f.db, f.topics.boatUpkeep)?.['is_project']).toBe(0),
  }),
  cell('Archived: renameNode applies and it stays archived', {
    other: (f) => archiveNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep }),
    send: (f) => ['renameNode', { nodeId: f.items.refreshVarnish, title: 'Varnish later' }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)).toMatchObject({ title: 'Varnish later', is_archived: 1 }),
  }),
  ...(['renameNode', 'editNode', 'setDeadline', 'setWindow', 'markDone', 'setWaiting', 'changeItemType'] as const).map((op) =>
    cell(`Trashed, self or parent: ${op} applies and it stays trashed (U1)`, {
      other: (f) => trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep }),
      send: (f): readonly [OperationName, unknown] => {
        const id = f.items.refreshVarnish;
        const inputs: Record<typeof op, unknown> = {
          renameNode: { nodeId: id, title: 'Trashed rename' },
          editNode: { nodeId: id, body: 'Trashed body' },
          setDeadline: { nodeId: id, deadline: '2025-08-05' },
          setWindow: { nodeId: id, window: { kind: 'day', date: '2025-08-02' } },
          markDone: { nodeId: id },
          setWaiting: { nodeId: id, waitingOn: 'the shop' },
          changeItemType: { itemId: id, itemType: 'fact' },
        };
        return [op, inputs[op]];
      },
      outcome: 'applied',
      check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)?.['is_trashed']).toBe(1),
    }),
  ),
  cell('Trashed, self: logRoutine applies', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.items.watering }),
    send: (f) => ['logRoutine', { itemId: f.items.watering }],
    outcome: 'applied',
  }),
  cell('Removed for good: renameNode sends the title to the Inbox with the old address', {
    other: (f) => remove(f, f.items.refreshVarnish),
    send: (f) => ['renameNode', { nodeId: f.items.refreshVarnish, title: 'Varnish, the good kind' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['Varnish, the good kind'],
    check: (_f, _s, r) => {
      expect(thoughtOf(r)).toMatchObject({ status: 'inbox', source: 'app' });
      expect(thoughtOf(r).note).toBe(
        // Emptying the trash took the item's title out of the log, so the note names what is left.
        'A new title for something in Boat › Upkeep.\nIt was removed for good when the trash was emptied.',
      );
    },
  }),
  cell('Removed for good: setWaiting sends what it waits on to the Inbox', {
    other: (f) => remove(f, f.items.refreshVarnish),
    send: (f) => ['setWaiting', { nodeId: f.items.refreshVarnish, waitingOn: 'a parts order' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['a parts order'],
  }),
  cell('Removed for good: markDone is dropped', {
    other: (f) => remove(f, f.items.refreshVarnish),
    send: (f) => ['markDone', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'not_found',
  }),
  cell('Duplicate: markDone twice is dropped', {
    other: (f) => markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['markDone', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'already_done',
  }),
  cell('Duplicate: reopen twice is dropped', {
    other: none,
    send: (f) => ['reopen', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'not_done',
  }),
  cell('Duplicate: logRoutine twice keeps both rows (R6)', {
    other: (f) => logRoutine(f.db, f.ctx, { itemId: f.items.watering }),
    send: (f) => ['logRoutine', { itemId: f.items.watering }],
    outcome: 'applied',
    check: (f) => expect(selectRows(f.db, `SELECT id FROM routine_log WHERE item_id = :id`, { id: f.items.watering })).toHaveLength(2),
  }),
  cell('Type changed: markDone on what became a routine is dropped', {
    other: (f) => changeItemType(f.db, f.ctx, { itemId: f.items.refreshVarnish, itemType: 'routine' }),
    send: (f) => ['markDone', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'use_routine_log',
  }),
  cell('Relative window anchor trashed: setWindow is dropped', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.items.lampfest }),
    send: (f) => ['setWindow', { nodeId: f.items.mendMarionette, window: { kind: 'relative', nodeId: f.items.lampfest, days: 7 } }],
    outcome: 'dropped',
    code: 'invalid_input',
  }),
  cell('Period named by setWindow archived: applies (R2)', {
    other: (f) => archivePeriod(f.db, f.ctx, { periodId: f.periods.autumn }),
    send: (f) => ['setWindow', { nodeId: f.items.refreshVarnish, window: { kind: 'period', periodId: f.periods.autumn } }],
    outcome: 'applied',
  }),
]);

// ------------------------------------------------------------------ 2.2

cells('2.2 Moving and ordering nodes', [
  cell('Moved it elsewhere: the later move wins (R4)', {
    other: (f) => moveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery }),
    send: (f) => ['moveNode', { nodeId: f.items.refreshVarnish, parentId: f.topics.houseJobs }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)?.['parent_id']).toBe(f.topics.houseJobs),
  }),
  cell('Edited: moveNode applies', {
    other: (f) => renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'Varnish' }),
    send: (f) => ['moveNode', { nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery }],
    outcome: 'applied',
  }),
  cell('The node changed level: moveNode is dropped', {
    other: (f) => promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish }),
    send: (f) => ['moveNode', { nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery }],
    outcome: 'dropped',
    code: 'bad_parent',
  }),
  cell('The new parent became an area: the item goes to its General topic (U3)', {
    other: (f) => promoteTopic(f.db, f.ctx, { topicId: f.topics.boatChandlery }).generalTopic?.id ?? '',
    send: (f) => ['moveNode', { nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery }],
    outcome: 'redirected',
    code: 'bad_parent',
    check: (f, generalId) => expect(nodeRow(f.db, f.items.refreshVarnish)?.['parent_id']).toBe(generalId),
  }),
  cell('The new parent became an area with no General: dropped', {
    other: (f) => {
      const empty = createTopic(f.db, f.ctx, { areaId: f.areas.boat, title: 'Empty' }).id;
      promoteTopic(f.db, f.ctx, { topicId: empty });
      return empty;
    },
    send: (f, empty) => ['moveNode', { nodeId: f.items.refreshVarnish, parentId: empty }],
    outcome: 'dropped',
    code: 'bad_parent',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)?.['parent_id']).toBe(f.topics.boatUpkeep),
  }),
  cell('The new parent, an area, became a topic: a topic moved there is dropped', {
    other: (f) => demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house }),
    send: (f) => ['moveNode', { nodeId: f.topics.boatChandlery, parentId: f.areas.cookbook }],
    outcome: 'dropped',
    code: 'bad_parent',
  }),
  cell('The new parent was merged away: lands in the survivor', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.topics.boatChandlery, survivorId: f.topics.houseJobs }),
    send: (f) => ['moveNode', { nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)?.['parent_id']).toBe(f.topics.houseJobs),
  }),
  cell('The node was merged away: dropped (U5)', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }),
    send: (f) => ['moveNode', { nodeId: f.items.refreshVarnish, parentId: f.topics.houseJobs }],
    outcome: 'dropped',
    code: 'merged',
    check: (f) => expect(nodeRow(f.db, f.items.fenderRopes)?.['parent_id']).toBe(f.topics.boatChandlery),
  }),
  cell('Archived new parent: the move applies (moves are not new nodes; U2 is for creating)', {
    other: (f) => archiveNode(f.db, f.ctx, { nodeId: f.topics.boatChandlery }),
    send: (f) => ['moveNode', { nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery }],
    outcome: 'applied',
  }),
  cell('Trashed, the node: moveNode applies and it stays trashed (U1)', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['moveNode', { nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)).toMatchObject({ parent_id: f.topics.boatChandlery, is_trashed: 1 }),
  }),
  cell('Trashed, the new parent: dropped; the node stays where it was', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.topics.boatChandlery }),
    send: (f) => ['moveNode', { nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery }],
    outcome: 'dropped',
    code: 'is_trashed',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)?.['parent_id']).toBe(f.topics.boatUpkeep),
  }),
  cell('Removed, the node: dropped', {
    other: (f) => remove(f, f.items.refreshVarnish),
    send: (f) => ['reorderNode', { nodeId: f.items.refreshVarnish, place: 'start' }],
    outcome: 'dropped',
    code: 'not_found',
  }),
  cell('The place sibling moved away: placed at the end (U8)', {
    other: (f) => moveNode(f.db, f.ctx, { nodeId: f.items.mendMarionette, parentId: f.topics.stagecraft }),
    send: (f) => ['reorderNode', { nodeId: f.items.readCues, place: { before: f.items.mendMarionette } }],
    outcome: 'applied',
    check: (f) => {
      const children = getNode(f.db, f.topics.workbench).children.map((child) => child.id);
      expect(children[children.length - 1]).toBe(f.items.readCues);
    },
  }),
]);

// ------------------------------------------------------------------ 2.3

cells('2.3 Creating under a parent', [
  cell('Parent renamed: created under it', {
    other: (f) => renameNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep, title: 'Boat jobs' }),
    send: (f) => ['createItem', { topicId: f.topics.boatUpkeep, title: 'Sand the oars' }],
    outcome: 'applied',
    typed: ['Sand the oars'],
  }),
  cell('Parent trashed: createItem goes to the Inbox with a note (R3)', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep }),
    send: (f) => ['createItem', { topicId: f.topics.boatUpkeep, title: 'Sand the oars', body: 'Front to back', itemType: 'task', fields: { miles: 5000 } }],
    outcome: 'redirected',
    code: 'is_trashed',
    typed: ['Sand the oars', 'Front to back'],
    check: (f, _s, r) => {
      expect(thoughtOf(r).text).toBe('Sand the oars\n\nFront to back');
      expect(thoughtOf(r).note).toBe('A new item (task) for Boat › Upkeep.\nIt is in the trash.\nField miles: 5000');
      expect(selectRow(f.db, `SELECT 1 AS found FROM nodes WHERE title = 'Sand the oars'`)).toBeUndefined();
    },
  }),
  cell('Parent trashed: resolveAsNew keeps the thought in the Inbox with the note', {
    other: (f) => {
      const thought = captureThought(f.db, f.ctx, { text: 'sand the oars' }).thought.id;
      trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
      return thought;
    },
    send: (f, thought) => ['resolveAsNew', { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep, title: 'Oars' } }],
    outcome: 'redirected',
    code: 'is_trashed',
    typed: ['sand the oars', 'Oars'],
    check: (f, thought) =>
      expect(getThought(f.db, thought)).toMatchObject({
        status: 'inbox',
        note: 'A new item for Boat › Upkeep.\nIt is in the trash.\nTyped with it: Oars',
      }),
  }),
  cell('Parent removed for good: createTopic goes to the Inbox with the old address', {
    other: (f) => remove(f, f.areas.cookbook),
    send: (f) => ['createTopic', { areaId: f.areas.cookbook, title: 'Fondue weekends', isProject: true }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['Fondue weekends'],
    check: (_f, _s, r) =>
      expect(thoughtOf(r).note).toBe('A new project topic for something no longer there.\nIt was removed for good when the trash was emptied.'),
  }),
  cell('Topic became an item: createItem goes to the Inbox', {
    other: (f) => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }),
    send: (f) => ['createItem', { topicId: f.topics.boatUpkeep, title: 'Wash the boat' }],
    outcome: 'redirected',
    code: 'bad_parent',
    typed: ['Wash the boat'],
    check: (_f, _s, r) => expect(thoughtOf(r).note).toContain('It is now an item.'),
  }),
  cell('Topic was in an area demoted with several topics: createItem goes to the Inbox', {
    other: (f) => demoteArea(f.db, f.ctx, { areaId: f.areas.boat, intoAreaId: f.areas.house }),
    send: (f) => ['createItem', { topicId: f.topics.boatUpkeep, title: 'Try the smoked soup' }],
    outcome: 'redirected',
    code: 'bad_parent',
    typed: ['Try the smoked soup'],
  }),
  cell('Topic was the only topic of a demoted area: lands in the demoted area, now a topic', {
    other: (f) => demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house }),
    send: (f) => ['createItem', { topicId: f.topics.untriedRecipes, title: 'Try the smoked soup' }],
    outcome: 'applied',
    check: (f, _s, r) => expect((r.result as { parentId: string }).parentId).toBe(f.areas.cookbook),
  }),
  cell('Topic became an area: createItem goes to its General topic (U3)', {
    other: (f) => promoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep }).generalTopic?.id ?? '',
    send: (f) => ['createItem', { topicId: f.topics.boatUpkeep, title: 'Sand the oars' }],
    outcome: 'redirected',
    code: 'bad_parent',
    typed: ['Sand the oars'],
    check: (_f, generalId, r) => expect((r.result as { parentId: string }).parentId).toBe(generalId),
  }),
  cell('Topic became an area, General renamed: still found by its recorded id (U3)', {
    other: (f) => {
      const general = promoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep }).generalTopic?.id ?? '';
      renameNode(f.db, f.ctx, { nodeId: general, title: 'Boat basics' });
      return general;
    },
    send: (f) => ['createItem', { topicId: f.topics.boatUpkeep, title: 'Sand the oars' }],
    outcome: 'redirected',
    code: 'bad_parent',
    check: (_f, generalId, r) => expect((r.result as { parentId: string }).parentId).toBe(generalId),
  }),
  cell('Topic became an area with no items, so no General: the Inbox (U3)', {
    other: (f) => {
      const empty = createTopic(f.db, f.ctx, { areaId: f.areas.boat, title: 'Polishing' }).id;
      promoteTopic(f.db, f.ctx, { topicId: empty });
      return empty;
    },
    send: (_f, empty) => ['createItem', { topicId: empty, title: 'Wax' }],
    outcome: 'redirected',
    code: 'bad_parent',
    typed: ['Wax'],
    check: (_f, _s, r) => expect(thoughtOf(r).note).toContain('It is now an area.'),
  }),
  cell('Area became a topic: createTopic goes to the Inbox (U3)', {
    other: (f) => demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house }),
    send: (f) => ['createTopic', { areaId: f.areas.cookbook, title: 'Fondue weekends' }],
    outcome: 'redirected',
    code: 'bad_parent',
    typed: ['Fondue weekends'],
    check: (_f, _s, r) => expect(thoughtOf(r).note).toContain('It is now a topic.'),
  }),
  cell('Parent merged away: created under the survivor', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.topics.boatChandlery, survivorId: f.topics.boatUpkeep }),
    send: (f) => ['createItem', { topicId: f.topics.boatChandlery, title: 'Seat cushions' }],
    outcome: 'applied',
    check: (f, _s, r) => expect((r.result as { parentId: string }).parentId).toBe(f.topics.boatUpkeep),
  }),
  cell('Parent archived: createItem goes to the Inbox (U2)', {
    other: (f) => archiveNode(f.db, f.ctx, { nodeId: f.areas.boat }),
    send: (f) => ['createItem', { topicId: f.topics.boatUpkeep, title: 'Sand the oars' }],
    outcome: 'redirected',
    code: 'is_archived',
    typed: ['Sand the oars'],
    check: (f, _s, r) => {
      expect(thoughtOf(r).note).toBe('A new item for Boat › Upkeep.\nIt is archived.');
      expect(selectRow(f.db, `SELECT 1 AS found FROM nodes WHERE title = 'Sand the oars'`)).toBeUndefined();
    },
  }),
  cell('place sibling gone: created at the end (U8)', {
    other: (f) => remove(f, f.items.mendMarionette),
    send: (f) => ['createItem', { topicId: f.topics.workbench, title: 'Tune the strings', place: { after: f.items.mendMarionette } }],
    outcome: 'applied',
    typed: ['Tune the strings'],
  }),
  cell('doAgain with a thought, the finished item trashed: the thought keeps a note', {
    other: (f) => {
      markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      const thought = captureThought(f.db, f.ctx, { text: 'varnish refresh again' }).thought.id;
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      return thought;
    },
    send: (f, thought) => ['doAgain', { nodeId: f.items.refreshVarnish, thoughtId: thought }],
    outcome: 'redirected',
    code: 'is_trashed',
    typed: ['varnish refresh again'],
    check: (f, thought) => expect(getThought(f.db, thought)).toMatchObject({ status: 'inbox', note: 'Do again: Boat › Upkeep › Varnish refresh.\nIt is in the trash.' }),
  }),
  cell('doAgain without a thought, the finished item removed: dropped', {
    other: (f) => {
      markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      remove(f, f.items.refreshVarnish);
    },
    send: (f) => ['doAgain', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'not_found',
  }),
]);

// ------------------------------------------------------------------ 2.4

cells('2.4 Adding to a node', [
  cell('Edited or moved: addStep applies', {
    other: (f) => moveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery }),
    send: (f) => ['addStep', { itemId: f.items.refreshVarnish, title: 'Buy a brush' }],
    outcome: 'applied',
    typed: ['Buy a brush'],
  }),
  cell('Item became a topic: addStep becomes createItem in that topic (U4)', {
    other: (f) => promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish }),
    send: (f) => ['addStep', { itemId: f.items.refreshVarnish, title: 'Buy a brush' }],
    outcome: 'redirected',
    code: 'wrong_kind',
    typed: ['Buy a brush'],
    check: (f, _s, r) => expect(r.result).toMatchObject({ kind: 'item', parentId: f.items.refreshVarnish, title: 'Buy a brush' }),
  }),
  cell('Item became a topic: resolveAsPart as a step becomes a new item in it (U4)', {
    other: (f) => {
      const thought = captureThought(f.db, f.ctx, { text: 'buy a brush' }).thought.id;
      promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish });
      return thought;
    },
    send: (f, thought) => ['resolveAsPart', { thoughtId: thought, nodeId: f.items.refreshVarnish }],
    outcome: 'redirected',
    code: 'wrong_kind',
    check: (f, thought) => {
      const resolved = getThought(f.db, thought);
      expect(resolved).toMatchObject({ status: 'resolved', resolution: 'new' });
      expect(nodeRow(f.db, resolved.nodeId ?? '')?.['parent_id']).toBe(f.items.refreshVarnish);
    },
  }),
  cell('Item became a topic: addLink applies on the topic', {
    other: (f) => promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish }),
    send: (f) => ['addLink', { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://varnish.example.test' }],
    outcome: 'applied',
    typed: ['https://varnish.example.test'],
  }),
  cell('Item became a step: addStep has no equivalent and goes to the Inbox', {
    other: (f) => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }),
    send: (f) => ['addStep', { itemId: f.items.refreshVarnish, title: 'Buy a brush' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['Buy a brush'],
  }),
  cell('Item became a step: resolveAsSame files the thought under the step (U4)', {
    other: (f) => {
      const thought = captureThought(f.db, f.ctx, { text: 'varnish refresh' }).thought.id;
      demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery });
      return thought;
    },
    send: (f, thought) => ['resolveAsSame', { thoughtId: thought, nodeId: f.items.refreshVarnish }],
    outcome: 'redirected',
    code: 'not_found',
    check: (f, thought) =>
      expect(getThought(f.db, thought)).toMatchObject({ status: 'resolved', resolution: 'part', nodeId: f.topics.boatUpkeep, stepId: f.items.refreshVarnish }),
  }),
  cell('Merged away: addStep lands on the survivor', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }),
    send: (f) => ['addStep', { itemId: f.items.refreshVarnish, title: 'Buy a brush' }],
    outcome: 'applied',
    check: (f, _s, r) => expect(r.result).toMatchObject({ itemId: f.items.fenderRopes }),
  }),
  cell('Archived: addStep applies (R2)', {
    other: (f) => archiveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['addStep', { itemId: f.items.refreshVarnish, title: 'Buy a brush' }],
    outcome: 'applied',
  }),
  cell('Archived: addToDoNext is dropped', {
    other: (f) => archiveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['addToDoNext', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'is_archived',
  }),
  cell('Trashed: addLink applies (U1)', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['addLink', { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://varnish.example.test', label: 'Specs' }],
    outcome: 'applied',
    typed: ['https://varnish.example.test', 'Specs'],
  }),
  cell('Trashed: linkRelated applies (U1)', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['linkRelated', { nodeId: f.items.refreshVarnish, otherId: f.items.fenderRopes }],
    outcome: 'applied',
  }),
  cell('Trashed: addListEntry to a manual list applies (U1)', {
    other: (f) => {
      const list = createList(f.db, f.ctx, { title: 'Errands' }).id;
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      return list;
    },
    send: (f, list) => ['addListEntry', { listId: list, nodeId: f.items.refreshVarnish, note: 'before winter' }],
    outcome: 'applied',
    typed: ['before winter'],
  }),
  cell('Trashed: addAttachment applies (U1)', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['addAttachment', { nodeId: f.items.refreshVarnish, filename: 'receipt.pdf', mime: 'application/pdf', sha256: SHA, path: 'a/receipt.pdf' }],
    outcome: 'applied',
    typed: ['receipt.pdf'],
  }),
  cell('Trashed: addStep goes to the Inbox (U1, new content)', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['addStep', { itemId: f.items.refreshVarnish, title: 'Buy a brush' }],
    outcome: 'redirected',
    code: 'is_trashed',
    typed: ['Buy a brush'],
    check: (_f, _s, r) => expect(thoughtOf(r).note).toBe('A step of Boat › Upkeep › Varnish refresh.\nIt is in the trash.'),
  }),
  cell('Trashed: addToDoNext is dropped (U1)', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['addToDoNext', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'is_trashed',
  }),
  cell('Trashed: resolveAsPart keeps the thought in the Inbox with a note (U1)', {
    other: (f) => {
      const thought = captureThought(f.db, f.ctx, { text: 'buy a brush' }).thought.id;
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      return thought;
    },
    send: (f, thought) => ['resolveAsPart', { thoughtId: thought, nodeId: f.items.refreshVarnish }],
    outcome: 'redirected',
    code: 'is_trashed',
    typed: ['buy a brush'],
    check: (f, thought) =>
      expect(getThought(f.db, thought).note).toBe('Part of Boat › Upkeep › Varnish refresh, as a step.\nIt is in the trash.'),
  }),
  cell('Removed: addLink sends the URL to the Inbox with its label in the note', {
    other: (f) => remove(f, f.items.refreshVarnish),
    send: (f) => ['addLink', { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://varnish.example.test', label: 'Specs' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['https://varnish.example.test', 'Specs'],
    check: (_f, _s, r) => {
      expect(thoughtOf(r).text).toBe('https://varnish.example.test');
      expect(thoughtOf(r).note).toContain('Label: Specs');
    },
  }),
  cell('Removed: addAttachment records the file on the Inbox thought', {
    other: (f) => remove(f, f.items.refreshVarnish),
    send: (f) => ['addAttachment', { nodeId: f.items.refreshVarnish, filename: 'receipt.pdf', mime: 'application/pdf', sha256: SHA, path: 'a/receipt.pdf' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['receipt.pdf'],
    check: (f, _s, r) => {
      expect(thoughtOf(r)).toMatchObject({ text: 'File: receipt.pdf' });
      expect(selectRow(f.db, `SELECT thought_id, node_id FROM attachments WHERE filename = 'receipt.pdf'`)).toEqual({
        thought_id: thoughtOf(r).id,
        node_id: null,
      });
    },
  }),
  cell('Removed: resolveAsSame keeps the thought in the Inbox with a note', {
    other: (f) => {
      const thought = captureThought(f.db, f.ctx, { text: 'varnish refresh' }).thought.id;
      remove(f, f.items.refreshVarnish);
      return thought;
    },
    send: (f, thought) => ['resolveAsSame', { thoughtId: thought, nodeId: f.items.refreshVarnish }],
    outcome: 'redirected',
    code: 'not_found',
    check: (f, thought) =>
      expect(getThought(f.db, thought)).toMatchObject({
        status: 'inbox',
        note: 'Same as something in Boat › Upkeep.\nIt was removed for good when the trash was emptied.',
      }),
  }),
  cell('Duplicate: addLink is dropped', {
    other: (f) => addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://varnish.example.test' }),
    send: (f) => ['addLink', { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://varnish.example.test' }],
    outcome: 'dropped',
    code: 'duplicate',
  }),
  cell('Duplicate link with a different label typed: the label goes to the Inbox', {
    other: (f) => addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://varnish.example.test', label: 'Specs' }),
    send: (f) => ['addLink', { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://varnish.example.test', label: 'Drying chart' }],
    outcome: 'redirected',
    code: 'duplicate',
    typed: ['Drying chart'],
  }),
  cell('Duplicate: addToDoNext is dropped', {
    other: (f) => addToDoNext(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['addToDoNext', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'already_listed',
  }),
  cell('Done: addToDoNext is dropped', {
    other: (f) => markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['addToDoNext', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'already_done',
  }),
  cell('Do next full: kept over the limit (R7)', {
    other: (f) => {
      setSetting(f.db, f.ctx, { key: 'do_next_limit', value: 1 });
      addToDoNext(f.db, f.ctx, { nodeId: f.items.plumber });
    },
    send: (f) => ['addToDoNext', { nodeId: f.items.refreshVarnish }],
    outcome: 'applied',
    check: (f) => expect(getDoNext(f.db)).toMatchObject({ limit: 1, room: 0, over: 1 }),
  }),
  cell('The two ends of linkRelated merged into each other: dropped', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }),
    send: (f) => ['linkRelated', { nodeId: f.items.refreshVarnish, otherId: f.items.fenderRopes }],
    outcome: 'dropped',
    code: 'invalid_input',
  }),
  cell('addAttachment to a thought: applies', {
    other: (f) => captureThought(f.db, f.ctx, { text: 'scan of the title' }).thought.id,
    send: (_f, thought) => ['addAttachment', { thoughtId: thought, filename: 'title.png', mime: 'image/png', sha256: SHA, path: 'a/title.png' }],
    outcome: 'applied',
  }),
]);

// ------------------------------------------------------------------ 2.5

cells('2.5 Archive, restore, trash, empty the trash', [
  cell('archiveNode on something archived: dropped', {
    other: (f) => archiveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['archiveNode', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'is_archived',
  }),
  cell('archiveNode on something trashed: applies (U1)', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['archiveNode', { nodeId: f.items.refreshVarnish }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)).toMatchObject({ is_trashed: 1, is_archived: 1 }),
  }),
  cell('archiveNode under an archived parent: applies', {
    other: (f) => archiveNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep }),
    send: (f) => ['archiveNode', { nodeId: f.items.refreshVarnish }],
    outcome: 'applied',
  }),
  cell('trashNode on something trashed: dropped', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['trashNode', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'is_trashed',
  }),
  cell('trashNode under a trashed parent: applies', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep }),
    send: (f) => ['trashNode', { nodeId: f.items.refreshVarnish }],
    outcome: 'applied',
  }),
  cell('restoreNode on something neither archived nor trashed: dropped', {
    other: none,
    send: (f) => ['restoreNode', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'not_archived',
  }),
  cell('restoreNode on something archived and trashed: out of the trash, still archived', {
    other: (f) => {
      archiveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    },
    send: (f) => ['restoreNode', { nodeId: f.items.refreshVarnish }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)).toMatchObject({ is_trashed: 0, is_archived: 1 }),
  }),
  cell('Any of the three after a change of level: applies at the new level', {
    other: (f) => promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish }),
    send: (f) => ['trashNode', { nodeId: f.items.refreshVarnish }],
    outcome: 'applied',
  }),
  cell('Item became a step: trashNode becomes removeStep (U4)', {
    other: (f) => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }),
    send: (f) => ['trashNode', { nodeId: f.items.refreshVarnish }],
    outcome: 'redirected',
    code: 'not_found',
    check: (f) => expect(selectRow(f.db, `SELECT removed_at FROM steps WHERE id = :id`, { id: f.items.refreshVarnish })?.['removed_at']).not.toBeNull(),
  }),
  cell('Item became a step: restoreNode becomes restoreStep (U4)', {
    other: (f) => {
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery });
    },
    send: (f) => ['restoreNode', { nodeId: f.items.refreshVarnish }],
    outcome: 'redirected',
    code: 'not_found',
    check: (f) => expect(selectRow(f.db, `SELECT removed_at FROM steps WHERE id = :id`, { id: f.items.refreshVarnish })?.['removed_at']).toBeNull(),
  }),
  cell('Any of the three on a merged-away node: dropped (U5)', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }),
    send: (f) => ['trashNode', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'merged',
    check: (f) => expect(nodeRow(f.db, f.items.fenderRopes)?.['is_trashed']).toBe(0),
  }),
  cell('Any of the three after the node was removed: dropped', {
    other: (f) => remove(f, f.items.refreshVarnish),
    send: (f) => ['restoreNode', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'not_found',
  }),
  cell('emptyTrash twice: the second applies and removes nothing', {
    noop: true,
    other: (f) => remove(f, f.items.refreshVarnish),
    send: () => ['emptyTrash', {}],
    outcome: 'applied',
    check: (_f, _s, r) => expect(r.result).toMatchObject({ nodes: 0 }),
  }),
  cell('emptyTrash after the other device restored something: the restored node survives', {
    noop: true,
    other: (f) => {
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      restoreNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    },
    send: (f) => ['emptyTrash', { nodeIds: [f.items.refreshVarnish] }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)).toBeDefined(),
  }),
  cell('emptyTrash after the other device trashed something new: only what the device saw goes (U10)', {
    other: (f) => {
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      trashNode(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    },
    send: (f) => ['emptyTrash', { nodeIds: [f.items.refreshVarnish] }],
    outcome: 'applied',
    check: (f) => {
      expect(nodeRow(f.db, f.items.refreshVarnish)).toBeUndefined();
      expect(nodeRow(f.db, f.items.fenderRopes)).toBeDefined();
    },
  }),
]);

// ------------------------------------------------------------------ 2.6

cells('2.6 Promote, demote, merge', [
  cell('Duplicate promote: dropped', {
    other: (f) => promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish }),
    send: (f) => ['promoteItem', { itemId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'wrong_kind',
  }),
  cell('Duplicate merge: dropped', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }),
    send: (f) => ['mergeNodes', { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }],
    outcome: 'dropped',
    code: 'merged',
  }),
  cell('promoteItem after the item became a routine: dropped', {
    other: (f) => changeItemType(f.db, f.ctx, { itemId: f.items.refreshVarnish, itemType: 'routine' }),
    send: (f) => ['promoteItem', { itemId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'cannot_promote',
  }),
  cell('demoteTopic after the other device added something a step cannot hold: dropped', {
    other: (f) => addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Buy a brush' }),
    send: (f) => ['demoteTopic', { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }],
    outcome: 'dropped',
    code: 'not_simple',
  }),
  cell('demoteTopic into a destination that was trashed: dropped', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.topics.boatChandlery }),
    send: (f) => ['demoteTopic', { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }],
    outcome: 'dropped',
    code: 'is_trashed',
  }),
  cell('mergeNodes with a survivor that was trashed: dropped', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.items.fenderRopes }),
    send: (f) => ['mergeNodes', { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }],
    outcome: 'dropped',
    code: 'is_trashed',
  }),
  cell('mergeNodes with a survivor that changed level: dropped', {
    other: (f) => promoteItem(f.db, f.ctx, { itemId: f.items.fenderRopes }),
    send: (f) => ['mergeNodes', { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }],
    outcome: 'dropped',
    code: 'cannot_merge',
  }),
  cell('mergeNodes with a survivor merged into a third node: merges into the third', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.items.fenderRopes, survivorId: f.items.plumber }),
    send: (f) => ['mergeNodes', { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)?.['merged_into']).toBe(f.items.plumber),
  }),
  cell('Any of them on a target that is trashed: dropped (U1)', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['promoteItem', { itemId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'is_trashed',
  }),
  cell('Any of them on a merged-away target: dropped (U5)', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }),
    send: (f) => ['promoteItem', { itemId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'merged',
    check: (f) => expect(nodeRow(f.db, f.items.fenderRopes)?.['kind']).toBe('item'),
  }),
  cell('Any of them on a removed target: dropped', {
    other: (f) => remove(f, f.items.refreshVarnish),
    send: (f) => ['promoteItem', { itemId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'not_found',
  }),
  cell('Any of them on an archived target: applies, still archived', {
    other: (f) => archiveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }),
    send: (f) => ['promoteItem', { itemId: f.items.refreshVarnish }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)).toMatchObject({ kind: 'topic', is_archived: 1 }),
  }),
]);

// ------------------------------------------------------------------ 2.7

/** A step on the varnish refresh, made before either device's change. */
function withStep(f: Fixture): string {
  return addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Buy a brush' }).id;
}

cells('2.7 Steps', [
  cell('Step edited, same field: later wins', {
    other: (f) => {
      const step = withStep(f);
      editStep(f.db, f.ctx, { stepId: step, title: 'Buy two brushes' });
      return step;
    },
    send: (_f, step) => ['editStep', { stepId: step, title: 'Buy the cheap brush' }],
    outcome: 'applied',
    typed: ['Buy the cheap brush'],
  }),
  cell('Step ticked: a second tick changes nothing', {
    noop: true,
    other: (f) => {
      const step = withStep(f);
      tickStep(f.db, f.ctx, { stepId: step });
      return step;
    },
    send: (_f, step) => ['tickStep', { stepId: step }],
    outcome: 'applied',
  }),
  cell('Step removed: editStep applies and it stays removed (U1)', {
    other: (f) => {
      const step = withStep(f);
      removeStep(f.db, f.ctx, { stepId: step });
      return step;
    },
    send: (_f, step) => ['editStep', { stepId: step, title: 'Buy a better brush' }],
    outcome: 'applied',
    typed: ['Buy a better brush'],
    check: (f, step) => expect(selectRow(f.db, `SELECT removed_at FROM steps WHERE id = :id`, { id: step })?.['removed_at']).not.toBeNull(),
  }),
  cell('Step removed: tickStep applies (U1)', {
    other: (f) => {
      const step = withStep(f);
      removeStep(f.db, f.ctx, { stepId: step });
      return step;
    },
    send: (_f, step) => ['tickStep', { stepId: step }],
    outcome: 'applied',
  }),
  cell('Step removed: a second removeStep is dropped', {
    other: (f) => {
      const step = withStep(f);
      removeStep(f.db, f.ctx, { stepId: step });
      return step;
    },
    send: (_f, step) => ['removeStep', { stepId: step }],
    outcome: 'dropped',
    code: 'is_trashed',
  }),
  cell('Step removed for good: editStep sends the title to the Inbox', {
    other: (f) => {
      const step = withStep(f);
      removeStep(f.db, f.ctx, { stepId: step });
      emptyTrash(f.db, f.ctx);
      return step;
    },
    send: (_f, step) => ['editStep', { stepId: step, title: 'Buy a better brush' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['Buy a better brush'],
    check: (_f, _s, r) =>
      expect(thoughtOf(r).note).toBe(
        'A new title for the step in Boat › Upkeep › Varnish refresh.\nIt was removed for good when the trash was emptied.',
      ),
  }),
  cell('Item became a topic, the step is an item: editStep becomes renameNode (U4)', {
    other: (f) => {
      const step = withStep(f);
      promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish });
      return step;
    },
    send: (_f, step) => ['editStep', { stepId: step, title: 'Buy the brush' }],
    outcome: 'redirected',
    code: 'not_found',
    check: (f, step) => expect(nodeRow(f.db, step)).toMatchObject({ kind: 'item', title: 'Buy the brush' }),
  }),
  cell('Item became a topic, the step is an item: tickStep becomes markDone (U4)', {
    other: (f) => {
      const step = withStep(f);
      promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish });
      return step;
    },
    send: (_f, step) => ['tickStep', { stepId: step }],
    outcome: 'redirected',
    code: 'not_found',
    check: (f, step) => expect(nodeRow(f.db, step)?.['status']).toBe('done'),
  }),
  cell('Item became a topic, the step is an item: removeStep becomes trashNode (U4)', {
    other: (f) => {
      const step = withStep(f);
      promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish });
      return step;
    },
    send: (_f, step) => ['removeStep', { stepId: step }],
    outcome: 'redirected',
    code: 'not_found',
    check: (f, step) => expect(nodeRow(f.db, step)?.['is_trashed']).toBe(1),
  }),
  cell('Item merged: step operations apply', {
    other: (f) => {
      const step = withStep(f);
      mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes });
      return step;
    },
    send: (_f, step) => ['tickStep', { stepId: step }],
    outcome: 'applied',
  }),
  cell('Item archived: editStep applies', {
    other: (f) => {
      const step = withStep(f);
      archiveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      return step;
    },
    send: (_f, step) => ['editStep', { stepId: step, title: 'Brush' }],
    outcome: 'applied',
  }),
  cell('Item trashed: editStep applies (U1)', {
    other: (f) => {
      const step = withStep(f);
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      return step;
    },
    send: (_f, step) => ['editStep', { stepId: step, title: 'Brush' }],
    outcome: 'applied',
  }),
  cell('Item trashed: restoreStep applies', {
    other: (f) => {
      const step = withStep(f);
      removeStep(f.db, f.ctx, { stepId: step });
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      return step;
    },
    send: (_f, step) => ['restoreStep', { stepId: step }],
    outcome: 'applied',
  }),
  cell('Item removed: editStep sends the title to the Inbox', {
    other: (f) => {
      const step = withStep(f);
      remove(f, f.items.refreshVarnish);
      return step;
    },
    send: (_f, step) => ['editStep', { stepId: step, title: 'Brush' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['Brush'],
  }),
  cell('place step gone: placed at the end (U8)', {
    other: (f) => {
      const first = withStep(f);
      const gone = addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Scraper' }).id;
      addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Gloves' });
      removeStep(f.db, f.ctx, { stepId: gone });
      emptyTrash(f.db, f.ctx);
      return { first, gone };
    },
    send: (_f, s) => ['reorderStep', { stepId: s.first, place: { after: s.gone } }],
    outcome: 'applied',
    check: (f, s) => {
      const steps = getNode(f.db, f.items.refreshVarnish).steps.map((step) => step.id);
      expect(steps[steps.length - 1]).toBe(s.first);
    },
  }),
]);

// ------------------------------------------------------------------ 2.8

function captured(f: Fixture, text = 'sand the oars'): string {
  return captureThought(f.db, f.ctx, { text }).thought.id;
}

cells('2.8 Thoughts', [
  cell('Thought edited: a resolution applies', {
    other: (f) => {
      const thought = captured(f);
      captureThought(f.db, f.ctx, { text: 'unrelated' });
      return thought;
    },
    send: (f, thought) => ['resolveAsNew', { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep } }],
    outcome: 'applied',
  }),
  cell('Thought edited on both: later wins', {
    other: (f) => captured(f),
    send: (_f, thought) => ['editThought', { thoughtId: thought, text: 'sand and balance the oars' }],
    outcome: 'applied',
    typed: ['sand and balance the oars'],
  }),
  cell('Resolved first: a second resolveAsNew keeps its item, marked as a possible duplicate (R5)', {
    other: (f) => {
      const thought = captured(f);
      const first = resolveAsNew(f.db, f.ctx, { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep } }).node.id;
      return { thought, first };
    },
    send: (f, s) => ['resolveAsNew', { thoughtId: s.thought, as: { kind: 'item', topicId: f.topics.boatChandlery, title: 'Oars' } }],
    outcome: 'redirected',
    code: 'thought_resolved',
    typed: ['Oars'],
    check: (f, s, r) => {
      const made = (r.result as { node: { id: string } }).node.id;
      expect(getThought(f.db, s.thought)).toMatchObject({ status: 'resolved', nodeId: s.first });
      expect(getWarnings(f.db).possibleDuplicates.map((pair) => [pair.node.id, pair.of.id])).toEqual([[made, s.first]]);
    },
  }),
  cell('Resolved first: a second resolveAsRelated keeps its item and its links, marked', {
    other: (f) => {
      const thought = captured(f);
      const first = resolveAsNew(f.db, f.ctx, { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep } }).node.id;
      return { thought, first };
    },
    send: (f, s) => ['resolveAsRelated', { thoughtId: s.thought, relatedNodeId: f.items.refreshVarnish }],
    outcome: 'redirected',
    code: 'thought_resolved',
    check: (f, s, r) => {
      const made = (r.result as { node: { id: string } }).node.id;
      const labels = getNode(f.db, made).links.outgoing.map((out) => out.link.label);
      expect(labels.sort()).toEqual([null, 'possible duplicate']);
      expect(getWarnings(f.db).possibleDuplicates).toHaveLength(1);
      expect(getThought(f.db, s.thought).nodeId).toBe(s.first);
    },
  }),
  cell('Resolved first: a second doAgain keeps its occurrence, marked', {
    other: (f) => {
      markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      const thought = captured(f, 'varnish refresh again');
      const first = doAgain(f.db, f.ctx, { nodeId: f.items.refreshVarnish, thoughtId: thought }).node.id;
      return { thought, first };
    },
    send: (f, s) => ['doAgain', { nodeId: f.items.refreshVarnish, thoughtId: s.thought }],
    outcome: 'redirected',
    code: 'thought_resolved',
    check: (f, s) => {
      expect(getWarnings(f.db).possibleDuplicates.map((pair) => pair.of.id)).toEqual([s.first]);
      expect(getThought(f.db, s.thought).nodeId).toBe(s.first);
    },
  }),
  cell('Resolved first: a second resolveAsSame is dropped (U6)', {
    other: (f) => {
      const thought = captured(f);
      resolveAsSame(f.db, f.ctx, { thoughtId: thought, nodeId: f.items.refreshVarnish });
      return thought;
    },
    send: (f, thought) => ['resolveAsSame', { thoughtId: thought, nodeId: f.items.fenderRopes }],
    outcome: 'dropped',
    code: 'thought_resolved',
    check: (f) => expect(nodeRow(f.db, f.items.fenderRopes)?.['repeat_count']).toBe(0),
  }),
  cell('Resolved first: a second resolveAsPart keeps its step, unmarked (U6)', {
    other: (f) => {
      const thought = captured(f, 'buy a brush');
      resolveAsSame(f.db, f.ctx, { thoughtId: thought, nodeId: f.items.refreshVarnish });
      return thought;
    },
    send: (f, thought) => ['resolveAsPart', { thoughtId: thought, nodeId: f.items.fenderRopes, title: 'Brush too' }],
    outcome: 'redirected',
    code: 'thought_resolved',
    typed: ['Brush too'],
    check: (f, thought) => {
      expect(getNode(f.db, f.items.fenderRopes).steps.map((step) => step.title)).toEqual(['Brush too']);
      expect(getThought(f.db, thought)).toMatchObject({ resolution: 'same', nodeId: f.items.refreshVarnish });
    },
  }),
  cell('Resolved first: a second trashThought is dropped (U6)', {
    other: (f) => {
      const thought = captured(f);
      trashThought(f.db, f.ctx, { thoughtId: thought });
      return thought;
    },
    send: (_f, thought) => ['trashThought', { thoughtId: thought }],
    outcome: 'dropped',
    code: 'thought_resolved',
  }),
  cell('Trashed first: a filing applies in full and takes the thought out of the trash (R5)', {
    other: (f) => {
      const thought = captured(f);
      trashThought(f.db, f.ctx, { thoughtId: thought });
      return thought;
    },
    send: (f, thought) => ['resolveAsNew', { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep } }],
    outcome: 'applied',
    check: (f, thought) => {
      expect(getWarnings(f.db).possibleDuplicates).toEqual([]);
      const made = selectRow(f.db, `SELECT id FROM nodes WHERE title = 'sand the oars'`)?.['id'];
      expect(getThought(f.db, thought)).toMatchObject({ status: 'resolved', resolution: 'new', nodeId: made });
    },
  }),
  cell('Trashed first: resolveAsSame counts the repeat (R5, R6)', {
    other: (f) => {
      const thought = captured(f);
      trashThought(f.db, f.ctx, { thoughtId: thought });
      return thought;
    },
    send: (f, thought) => ['resolveAsSame', { thoughtId: thought, nodeId: f.items.fenderRopes }],
    outcome: 'applied',
    check: (f, thought) => {
      expect(nodeRow(f.db, f.items.fenderRopes)?.['repeat_count']).toBe(1);
      expect(getThought(f.db, thought)).toMatchObject({ status: 'resolved', resolution: 'same', nodeId: f.items.fenderRopes });
    },
  }),
  cell('Trashed first, and the item a step now: resolveAsSame is filed under the item holding it (R5, U4)', {
    other: (f) => {
      const thought = captured(f);
      trashThought(f.db, f.ctx, { thoughtId: thought });
      demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery });
      return thought;
    },
    send: (f, thought) => ['resolveAsSame', { thoughtId: thought, nodeId: f.items.refreshVarnish }],
    outcome: 'redirected',
    code: 'not_found',
    check: (f, thought) =>
      expect(getThought(f.db, thought)).toMatchObject({ status: 'resolved', resolution: 'part', nodeId: f.topics.boatUpkeep, stepId: f.items.refreshVarnish }),
  }),
  cell('Trashed first, and the target trashed too: the thought is back in the Inbox with a note (R5, R3)', {
    other: (f) => {
      const thought = captured(f);
      trashThought(f.db, f.ctx, { thoughtId: thought });
      trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
      return thought;
    },
    send: (f, thought) => ['resolveAsNew', { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep, title: 'Sand both oars' } }],
    outcome: 'redirected',
    code: 'is_trashed',
    typed: ['Sand both oars'],
    check: (f, thought) =>
      expect(getThought(f.db, thought)).toMatchObject({
        status: 'inbox',
        resolution: null,
        note: 'A new item for Boat › Upkeep.\nIt is in the trash.\nTyped with it: Sand both oars',
      }),
  }),
  cell('Capture undone with its batch, and a filing sent into that batch: back in the Inbox with a note (R5, SD)', {
    other: (f) => {
      const batch = startBatch(f.db, 'user', 'Sorting', FIXTURE_NOW).id;
      const thought = captureThought(f.db, { ...f.ctx, batchId: batch }, { text: 'sand the oars', matchLimit: 0 }).thought.id;
      undoBatch(f.db, f.ctx, batch);
      return { thought, batch };
    },
    ctx: (_f, { batch }) => device({ batchId: batch }),
    send: (f, { thought }) => ['resolveAsSame', { thoughtId: thought, nodeId: f.items.fenderRopes }],
    outcome: 'redirected',
    code: 'batch_closed',
    check: (f, { thought }) =>
      expect(getThought(f.db, thought)).toMatchObject({ status: 'inbox', note: expect.stringContaining('Same as Boat › Chandlery › Fender ropes.') }),
  }),
  cell('Resolved, then returned to the Inbox: applies', {
    other: (f) => {
      const thought = captured(f);
      resolveAsSame(f.db, f.ctx, { thoughtId: thought, nodeId: f.items.refreshVarnish });
      applyForSync(f.db, device(), 'returnThoughtToInbox', { thoughtId: thought });
      return thought;
    },
    send: (f, thought) => ['resolveAsSame', { thoughtId: thought, nodeId: f.items.fenderRopes }],
    outcome: 'applied',
  }),
  cell('returnThoughtToInbox on a thought already in the Inbox: dropped', {
    other: (f) => captured(f),
    send: (_f, thought) => ['returnThoughtToInbox', { thoughtId: thought }],
    outcome: 'dropped',
    code: 'invalid_input',
  }),
  cell('returnThoughtToInbox after the node it was filed under was merged: applies', {
    other: (f) => {
      const thought = captured(f);
      resolveAsSame(f.db, f.ctx, { thoughtId: thought, nodeId: f.items.refreshVarnish });
      mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes });
      return thought;
    },
    send: (_f, thought) => ['returnThoughtToInbox', { thoughtId: thought }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.fenderRopes)?.['repeat_count']).toBe(0),
  }),
  cell('returnThoughtToInbox after that node was removed: the thought went with it; dropped', {
    other: (f) => {
      const thought = captured(f);
      resolveAsSame(f.db, f.ctx, { thoughtId: thought, nodeId: f.items.refreshVarnish });
      remove(f, f.items.refreshVarnish);
      return thought;
    },
    send: (_f, thought) => ['returnThoughtToInbox', { thoughtId: thought }],
    outcome: 'dropped',
    code: 'not_found',
  }),
  cell('editThought after its node was removed: the new wording goes to the Inbox', {
    other: (f) => {
      const thought = captured(f);
      resolveAsSame(f.db, f.ctx, { thoughtId: thought, nodeId: f.items.refreshVarnish });
      remove(f, f.items.refreshVarnish);
      return thought;
    },
    send: (_f, thought) => ['editThought', { thoughtId: thought, text: 'sand the oars every 50 outings' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['sand the oars every 50 outings'],
    check: (_f, _s, r) =>
      expect(thoughtOf(r).note).toBe('A new wording for a thought.\nThe thought is no longer there: it went when the trash was emptied.'),
  }),
  cell('setThoughtPrivacy after its node was removed: dropped', {
    other: (f) => {
      const thought = captured(f);
      resolveAsSame(f.db, f.ctx, { thoughtId: thought, nodeId: f.items.refreshVarnish });
      remove(f, f.items.refreshVarnish);
      return thought;
    },
    send: (_f, thought) => ['setThoughtPrivacy', { thoughtId: thought, privacy: 'none' }],
    outcome: 'dropped',
    code: 'not_found',
  }),
  cell('addAttachment to a thought deleted with its node: dropped', {
    other: (f) => {
      const thought = captured(f);
      resolveAsSame(f.db, f.ctx, { thoughtId: thought, nodeId: f.items.refreshVarnish });
      remove(f, f.items.refreshVarnish);
      return thought;
    },
    send: (_f, thought) => ['addAttachment', { thoughtId: thought, filename: 'x.png', mime: 'image/png', sha256: SHA, path: 'a/x.png' }],
    outcome: 'dropped',
    code: 'not_found',
  }),
  cell('A resolution naming a thought deleted with its node: dropped', {
    other: (f) => {
      const thought = captured(f);
      resolveAsSame(f.db, f.ctx, { thoughtId: thought, nodeId: f.items.refreshVarnish });
      remove(f, f.items.refreshVarnish);
      return thought;
    },
    send: (f, thought) => ['resolveAsSame', { thoughtId: thought, nodeId: f.items.fenderRopes }],
    outcome: 'dropped',
    code: 'not_found',
  }),
  cell('captureThought always applies', {
    other: (f) => remove(f, f.items.refreshVarnish),
    send: () => ['captureThought', { text: 'buy deck soap' }],
    outcome: 'applied',
    typed: ['buy deck soap'],
  }),
]);

// ------------------------------------------------------------------ 2.9

function listRow(db: AtlasDb, id: string): Record<string, unknown> | undefined {
  return selectRow(db, `SELECT * FROM lists WHERE id = :id`, { id });
}

/** Whether an agent can read the text anywhere: a list, the Inbox, a node, history, search. */
function agentReads(db: AtlasDb, text: string): boolean {
  return agentFinds(db, text);
}

function errands(f: Fixture, nodeIds: string[] = [f.items.refreshVarnish, f.items.plumber]): string {
  return createList(f.db, f.ctx, { title: 'Errands', nodeIds }).id;
}

cells('2.9 Lists', [
  cell('List renamed: later wins', {
    other: (f) => {
      const list = errands(f);
      renameList(f.db, f.ctx, { listId: list, title: 'Town' });
      return list;
    },
    send: (_f, list) => ['renameList', { listId: list, title: 'Saturday' }],
    outcome: 'applied',
    typed: ['Saturday'],
  }),
  cell('List archived: adding an entry applies', {
    other: (f) => {
      const list = errands(f);
      archiveList(f.db, f.ctx, { listId: list });
      return list;
    },
    send: (f, list) => ['addListEntry', { listId: list, nodeId: f.items.fenderRopes }],
    outcome: 'applied',
  }),
  cell('List archived: archiveList again is dropped', {
    other: (f) => {
      const list = errands(f);
      archiveList(f.db, f.ctx, { listId: list });
      return list;
    },
    send: (_f, list) => ['archiveList', { listId: list }],
    outcome: 'dropped',
    code: 'is_archived',
  }),
  cell('List restored: restoreList again is dropped', {
    other: (f) => errands(f),
    send: (_f, list) => ['restoreList', { listId: list }],
    outcome: 'dropped',
    code: 'not_archived',
  }),
  cell('Entry removed: removeListEntry and reorderListEntry are dropped', {
    other: (f) => {
      const list = errands(f);
      removeListEntry(f.db, f.ctx, { listId: list, nodeId: f.items.refreshVarnish });
      return list;
    },
    send: (f, list) => ['reorderListEntry', { listId: list, nodeId: f.items.refreshVarnish, place: 'start' }],
    outcome: 'dropped',
    code: 'not_listed',
  }),
  cell('Entry added twice: dropped', {
    other: (f) => errands(f),
    send: (f, list) => ['addListEntry', { listId: list, nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'already_listed',
  }),
  cell("Entry's node merged: reordering by the loser's id applies", {
    other: (f) => {
      const list = errands(f);
      mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes });
      return list;
    },
    send: (f, list) => ['reorderListEntry', { listId: list, nodeId: f.items.refreshVarnish, place: 'end' }],
    outcome: 'applied',
  }),
  cell("Entry's node trashed: removeFromDoNext is dropped, the entry already went", {
    other: (f) => {
      addToDoNext(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    },
    send: (f) => ['removeFromDoNext', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'not_listed',
  }),
  cell("Entry's node trashed: removeListEntry on a manual list applies", {
    other: (f) => {
      const list = errands(f);
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      return list;
    },
    send: (f, list) => ['removeListEntry', { listId: list, nodeId: f.items.refreshVarnish }],
    outcome: 'applied',
  }),
  cell("Entry's node removed: dropped", {
    other: (f) => {
      const list = errands(f);
      remove(f, f.items.refreshVarnish);
      return list;
    },
    send: (f, list) => ['removeListEntry', { listId: list, nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'not_found',
  }),
  cell('place entry gone: placed at the end (U8)', {
    other: (f) => {
      const list = errands(f);
      removeListEntry(f.db, f.ctx, { listId: list, nodeId: f.items.refreshVarnish });
      return list;
    },
    send: (f, list) => ['addListEntry', { listId: list, nodeId: f.items.fenderRopes, place: { before: f.items.refreshVarnish } }],
    outcome: 'applied',
  }),
  cell('createList pinned to an area that was trashed: pinned there (U12)', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.areas.cookbook }),
    send: (f) => ['createList', { title: 'Packing', areaId: f.areas.cookbook }],
    outcome: 'applied',
    typed: ['Packing'],
    check: (f, _s, r) => expect(r.result).toMatchObject({ areaId: f.areas.cookbook }),
  }),
  cell('createList pinned to an area that was removed: unpinned (U12)', {
    other: (f) => remove(f, f.areas.cookbook),
    send: (f) => ['createList', { title: 'Packing', areaId: f.areas.cookbook }],
    outcome: 'applied',
    check: (_f, _s, r) => expect(r.result).toMatchObject({ areaId: null }),
  }),
  cell('createList pinned to an area that became a topic: pinned to the area it sits in (U12)', {
    other: (f) => demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house }),
    send: (f) => ['createList', { title: 'Packing', areaId: f.areas.cookbook }],
    outcome: 'applied',
    check: (f, _s, r) => expect(r.result).toMatchObject({ areaId: f.areas.house }),
  }),
  cell('createList starting nodes trashed, removed, and merged: made with what is left (U12)', {
    other: (f) => {
      remove(f, f.items.walnutLoaf);
      trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
      mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes });
    },
    send: (f) => ['createList', { title: 'Errands', nodeIds: [f.items.plumber, f.items.walnutLoaf, f.items.refreshVarnish, f.items.fenderRopes] }],
    outcome: 'applied',
    check: (f, _s, r) => {
      const listId = (r.result as { id: string }).id;
      const entries = selectRows(f.db, `SELECT node_id FROM list_entries WHERE list_id = :id ORDER BY position`, { id: listId });
      expect(entries.map((row) => row['node_id'])).toEqual([f.items.plumber, f.items.fenderRopes]);
    },
  }),
  cell('createList by a period rule, the period archived first: applies (R2)', {
    other: (f) => archivePeriod(f.db, f.ctx, { periodId: f.periods.autumn }),
    send: (f) => ['createList', { title: 'Autumn jobs', kind: 'rule', rule: { periodId: f.periods.autumn } }],
    outcome: 'applied',
    typed: ['Autumn jobs'],
    check: (f, _s, r) => expect(r.result).toMatchObject({ kind: 'rule', rule: { periodId: f.periods.autumn }, archivedAt: null }),
  }),
  cell('pinList, the list pinned elsewhere first: later wins (R1)', {
    other: (f) => {
      const list = errands(f);
      pinList(f.db, f.ctx, { listId: list, areaId: f.areas.house });
      return list;
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.boat }],
    outcome: 'applied',
    check: (f, list) => expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.boat }),
  }),
  cell('pinList, the list made global first: later wins (R1)', {
    other: (f) => errands(f),
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.boat }],
    outcome: 'applied',
    check: (f, list) => expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.boat }),
  }),
  cell('pinList, the list archived first: applies, and it stays archived (R2)', {
    other: (f) => {
      const list = errands(f);
      archiveList(f.db, f.ctx, { listId: list });
      return list;
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.boat }],
    outcome: 'applied',
    check: (f, list) => {
      expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.boat });
      expect(listRow(f.db, list)?.['archived_at']).not.toBeNull();
    },
  }),
  cell('pinList to an area that was archived: applies (fact 3)', {
    other: (f) => {
      archiveNode(f.db, f.ctx, { nodeId: f.areas.cookbook });
      return errands(f);
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.cookbook }],
    outcome: 'applied',
    check: (f, list) => expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.cookbook }),
  }),
  cell('pinList to an area that was merged away: pinned to the survivor (fact 1)', {
    other: (f) => {
      mergeNodes(f.db, f.ctx, { loserId: f.areas.cookbook, survivorId: f.areas.house });
      return errands(f);
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.cookbook }],
    outcome: 'applied',
    check: (f, list) => expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.house }),
  }),
  cell('pinList to an area that was trashed: pinned there, and the area stays in the trash (R2)', {
    other: (f) => {
      const list = createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.house }).id;
      trashNode(f.db, f.ctx, { nodeId: f.areas.cookbook });
      return list;
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.cookbook }],
    outcome: 'applied',
    check: (f, list) => {
      expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.cookbook });
      expect(nodeRow(f.db, f.areas.cookbook)?.['is_trashed']).toBe(1);
      // Only on the sync path: a direct call is still refused.
      expect(ruleCode(() => pinList(f.db, f.ctx, { listId: list, areaId: f.areas.cookbook }))).toBe('is_trashed');
    },
  }),
  cell('pinList with a new name: both apply together', {
    other: (f) => errands(f),
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.boat, title: 'Repairs' }],
    outcome: 'applied',
    typed: ['Repairs'],
    check: (f, list) => expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.boat, title: 'Repairs' }),
  }),
  cell('pinList with a new name to a private area that was trashed: pinned and renamed, out of an agent\'s sight (R2)', {
    other: (f) => {
      const list = errands(f);
      editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
      trashNode(f.db, f.ctx, { nodeId: f.areas.boat });
      return list;
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.boat, title: 'SECRETNAME repairs' }],
    outcome: 'applied',
    check: (f, list) => {
      expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.boat, title: 'SECRETNAME repairs' });
      expect(agentReads(f.db, 'SECRETNAME')).toBe(false);
    },
  }),
  cell('pinList with a new name to a private area that was removed: the name goes to a private Inbox thought, the list keeps its name (SD)', {
    other: (f) => {
      const list = errands(f);
      editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
      remove(f, f.areas.boat);
      return list;
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.boat, title: 'SECRETNAME repairs' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['SECRETNAME repairs'],
    check: (f, list, r) => {
      expect(listRow(f.db, list)).toMatchObject({ area_id: null, title: 'Errands' });
      expect(thoughtOf(r)).toMatchObject({ text: 'SECRETNAME repairs', privacy: 'none', status: 'inbox' });
      expect(thoughtOf(r).note).toContain('A new name and place for the list');
      expect(agentReads(f.db, 'SECRETNAME')).toBe(false);
    },
  }),
  cell('pinList with a new name to a private area that became a topic in an open area: the same (SD)', {
    other: (f) => {
      const list = errands(f, [f.items.plumber]);
      editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
      demoteArea(f.db, f.ctx, { areaId: f.areas.boat, intoAreaId: f.areas.house });
      return list;
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.boat, title: 'SECRETNAME repairs' }],
    outcome: 'redirected',
    code: 'wrong_kind',
    typed: ['SECRETNAME repairs'],
    check: (f, list, r) => {
      expect(listRow(f.db, list)).toMatchObject({ area_id: null, title: 'Errands' });
      expect(thoughtOf(r)).toMatchObject({ text: 'SECRETNAME repairs', privacy: 'none' });
      expect(agentReads(f.db, 'SECRETNAME')).toBe(false);
    },
  }),
  cell('pinList with a new name to an open area that was removed: the name goes to the Inbox, the list keeps its name (SD)', {
    other: (f) => {
      const list = errands(f);
      remove(f, f.areas.cookbook);
      return list;
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.cookbook, title: 'Packing' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['Packing'],
    check: (f, list) => expect(listRow(f.db, list)).toMatchObject({ area_id: null, title: 'Errands' }),
  }),
  cell('pinList with a new name to an area that became a topic: both follow to the area it sits in (U3)', {
    other: (f) => {
      demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house });
      return errands(f);
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.cookbook, title: 'Packing' }],
    outcome: 'redirected',
    code: 'wrong_kind',
    typed: ['Packing'],
    check: (f, list) => expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.house, title: 'Packing' }),
  }),
  cell('pinList to an area that was removed: dropped, the list stays where it was (SD)', {
    other: (f) => {
      const list = createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.house }).id;
      remove(f, f.areas.cookbook);
      return list;
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.cookbook }],
    outcome: 'dropped',
    code: 'not_found',
    check: (f, list) => expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.house }),
  }),
  cell('pinList to an area that became a topic: pinned to the area it sits in (U3)', {
    other: (f) => {
      demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house });
      return errands(f);
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.cookbook }],
    outcome: 'redirected',
    code: 'wrong_kind',
    check: (f, list) => expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.house }),
  }),
  cell('pinList to a private area that became a topic in an open area: dropped, the list is not moved into the open', {
    other: (f) => {
      const list = createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.boat }).id;
      editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
      editNode(f.db, f.ctx, { nodeId: f.areas.cookbook, privacy: 'none' });
      demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house });
      return list;
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.cookbook }],
    outcome: 'dropped',
    code: 'wrong_kind',
    check: (f, list) => {
      expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.boat });
      expect(listLists(f.db, { viewer: 'agent' }).map((entry) => entry.id)).not.toContain(list);
    },
  }),
  cell('pinList to a private area that became a topic in a private area: pinned to that area (U3)', {
    other: (f) => {
      editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
      editNode(f.db, f.ctx, { nodeId: f.areas.cookbook, privacy: 'none' });
      demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.boat });
      return errands(f);
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.cookbook }],
    outcome: 'redirected',
    code: 'wrong_kind',
    check: (f, list) => expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.boat }),
  }),
  cell('pinList to an area that became a topic in an area that was then trashed: pinned to that area (U3, R2)', {
    other: (f) => {
      const list = errands(f, []);
      demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house });
      trashNode(f.db, f.ctx, { nodeId: f.areas.house });
      return list;
    },
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.cookbook }],
    outcome: 'redirected',
    code: 'wrong_kind',
    check: (f, list) => expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.house }),
  }),
  cell('pinList by an agent to an area made private first: dropped as missing, and nothing is written', {
    other: (f) => {
      const list = createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.house }).id;
      editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
      return list;
    },
    ctx: () => agent(),
    send: (f, list) => ['pinList', { listId: list, areaId: f.areas.boat }],
    outcome: 'dropped',
    code: 'not_found',
    check: (f, list) => expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.house }),
  }),
  cell('pinList by an agent on a list the user pinned to a private area first: dropped as missing', {
    other: (f) => {
      const list = errands(f);
      editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
      pinList(f.db, f.ctx, { listId: list, areaId: f.areas.boat });
      return list;
    },
    ctx: () => agent(),
    send: (_f, list) => ['pinList', { listId: list, areaId: null }],
    outcome: 'dropped',
    code: 'not_found',
    check: (f, list) => expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.boat }),
  }),
  // A list has no privacy of its own. When its private area is removed or made a topic of an open area, the list is
  // unpinned and archived and stays hidden from agents, in either order of arrival.
  ...(['demoteArea', 'emptyTrash'] as const).flatMap((op) =>
    [undefined, 'SECRETNAME repairs'].flatMap((title) => {
      const named = title === undefined ? '' : ' with a new name';
      const hidden = (f: Fixture, list: string): void => {
        expect(listLists(f.db, { includeArchived: true, viewer: 'agent' }).map((entry) => entry.id)).not.toContain(list);
        expect(['SECRETNAME', 'SECRETNOTE'].filter((text) => agentReads(f.db, text))).toEqual([]);
      };
      const gone = (f: Fixture): void => {
        if (op === 'emptyTrash') remove(f, f.areas.boat);
        else demoteArea(f.db, f.ctx, { areaId: f.areas.boat, intoAreaId: f.areas.house });
      };
      return [
        cell(`${op} after the other device pinned a list${named} to the private area: applies, the list is archived and unpinned, out of an agent's sight`, {
          other: (f) => {
            const list = errands(f, [f.items.plumber]);
            addListEntry(f.db, f.ctx, { listId: list, nodeId: f.items.watering, note: 'SECRETNOTE' });
            editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
            // What the sending device had done before, and the pin that reached the server first.
            pinList(f.db, f.ctx, { listId: list, areaId: f.areas.boat, ...(title === undefined ? {} : { title }) });
            if (op === 'emptyTrash') trashNode(f.db, f.ctx, { nodeId: f.areas.boat });
            return list;
          },
          send: (f) => (op === 'emptyTrash' ? ['emptyTrash', { nodeIds: [f.areas.boat] }] : ['demoteArea', { areaId: f.areas.boat, intoAreaId: f.areas.house }]),
          outcome: 'applied',
          ...(title === undefined ? {} : { typed: [title] }),
          check: (f, list) => {
            expect(listRow(f.db, list)).toMatchObject({ area_id: null, title: title ?? 'Errands' });
            expect(listRow(f.db, list)?.['archived_at']).not.toBeNull();
            hidden(f, list);
          },
        }),
        cell(`pinList${named} to the private area after ${op} took it: the pin is not made, and the lists it had held stay archived and hidden (SD)`, {
          other: (f) => {
            const list = errands(f, [f.items.plumber]);
            editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
            const held = createList(f.db, f.ctx, { title: 'SECRETNAME held', areaId: f.areas.boat, nodeIds: [f.items.plumber] }).id;
            addListEntry(f.db, f.ctx, { listId: held, nodeId: f.items.watering, note: 'SECRETNOTE' });
            gone(f);
            return { list, held };
          },
          send: (f, s) => ['pinList', { listId: s.list, areaId: f.areas.boat, ...(title === undefined ? {} : { title }) }],
          outcome: title === undefined ? 'dropped' : 'redirected',
          code: op === 'emptyTrash' ? 'not_found' : 'wrong_kind',
          ...(title === undefined ? {} : { typed: [title] }),
          check: (f, s, r) => {
            expect(listRow(f.db, s.list)).toMatchObject({ area_id: null, title: 'Errands', archived_at: null });
            if (title !== undefined) expect(thoughtOf(r)).toMatchObject({ text: title, privacy: 'none', status: 'inbox' });
            expect(listRow(f.db, s.held)).toMatchObject({ area_id: null, title: 'SECRETNAME held' });
            expect(listRow(f.db, s.held)?.['archived_at']).not.toBeNull();
            hidden(f, s.held);
          },
        }),
        cell(`restoreList, renameList, and a note on an entry after ${op} put the list away: each applies, and the list stays hidden (R2)`, {
          other: (f) => {
            editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
            const list = createList(f.db, f.ctx, { title: 'SECRETNAME held', areaId: f.areas.boat, nodeIds: [f.items.plumber] }).id;
            gone(f);
            expect(applyForSync(f.db, device(), 'restoreList', { listId: list }).outcome).toBe('applied');
            expect(applyForSync(f.db, device(), 'addListEntry', { listId: list, nodeId: f.items.watering, note: 'SECRETNOTE' }).outcome).toBe('applied');
            return list;
          },
          send: (_f, list) => ['renameList', { listId: list, title: 'SECRETNAME again' }],
          outcome: 'applied',
          typed: ['SECRETNAME again', 'SECRETNOTE'],
          check: (f, list) => {
            expect(listRow(f.db, list)).toMatchObject({ area_id: null, archived_at: null, title: 'SECRETNAME again' });
            hidden(f, list);
          },
        }),
      ].filter((_cell, index) => index < 2 || title === undefined);
    }),
  ),
  // The same list, already in the private area on both devices, and what one device sent about it without having seen
  // the other's demote or emptied trash. `late`: the area went first. `early`: the device's change reached the server first.
  ...(['demoteArea', 'emptyTrash'] as const).flatMap((op) => {
    const start = (f: Fixture): string => {
      editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
      editNode(f.db, f.ctx, { nodeId: f.areas.cookbook, privacy: 'none' });
      const list = createList(f.db, f.ctx, { title: 'SECRETNAME held', areaId: f.areas.boat, nodeIds: [f.items.plumber] }).id;
      addListEntry(f.db, f.ctx, { listId: list, nodeId: f.items.watering, note: 'SECRETNOTE' });
      return list;
    };
    const go = (f: Fixture): readonly [OperationName, unknown] =>
      op === 'emptyTrash' ? ['emptyTrash', { nodeIds: [f.areas.boat] }] : ['demoteArea', { areaId: f.areas.boat, intoAreaId: f.areas.house }];
    const gone = (f: Fixture): void => {
      if (op === 'emptyTrash') trashNode(f.db, f.ctx, { nodeId: f.areas.boat });
      expect(applyForSync(f.db, device(), ...go(f)).outcome).toBe('applied');
    };
    const agentLists = (f: Fixture): string[] => listLists(f.db, { includeArchived: true, viewer: 'agent' }).map((entry) => entry.id);
    const secrets = (f: Fixture): string[] => ['SECRETNAME', 'SECRETNOTE'].filter((text) => agentReads(f.db, text));
    const putAway = (f: Fixture, list: string, title = 'SECRETNAME held'): void => {
      expect(listRow(f.db, list)).toMatchObject({ area_id: null, hidden_from_agents: 1, title });
      expect(listRow(f.db, list)?.['archived_at']).not.toBeNull();
      expect(agentLists(f)).not.toContain(list);
      expect(secrets(f)).toEqual([]);
    };
    type Sent = {
      readonly name: string;
      readonly send: (f: Fixture, list: string) => readonly [OperationName, unknown];
      readonly typed?: string;
      /** When the area went first. */
      readonly late: { readonly outcome: SyncResult['outcome']; readonly code?: string; readonly check: (f: Fixture, list: string, r: SyncResult) => void };
      /** When this reached the server first, and the area went after. */
      readonly early: (f: Fixture, list: string) => void;
    };
    const sent: Sent[] = [
      {
        name: 'pinList to an open area',
        send: (f, list) => ['pinList', { listId: list, areaId: f.areas.theater }],
        late: {
          outcome: 'applied',
          // R1: a pin to an area is the user's own choice of place. The list is as readable as that area, and stays archived.
          check: (f, list) => {
            expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.theater, hidden_from_agents: 0, title: 'SECRETNAME held' });
            expect(listRow(f.db, list)?.['archived_at']).not.toBeNull();
            expect(agentLists(f)).toContain(list);
          },
        },
        early: (f, list) => {
          expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.theater, hidden_from_agents: 0, archived_at: null });
          expect(agentLists(f)).toContain(list);
        },
      },
      {
        name: 'pinList to an open area with a new name',
        send: (f, list) => ['pinList', { listId: list, areaId: f.areas.theater, title: 'Open name' }],
        typed: 'Open name',
        late: {
          outcome: 'applied',
          // The name it had while it was hidden is in no event or batch an agent reads.
          check: (f, list) => {
            expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.theater, hidden_from_agents: 0, title: 'Open name' });
            expect(agentLists(f)).toContain(list);
            expect(secrets(f)).toEqual(['SECRETNOTE']);
            expect(JSON.stringify(listVisibleEvents(f.db, { limit: 5000 }, { viewer: 'agent' }))).not.toContain('SECRETNAME');
            expect(JSON.stringify(listVisibleBatches(f.db, {}, { viewer: 'agent' }))).not.toContain('SECRETNAME');
          },
        },
        early: (f, list) => {
          expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.theater, hidden_from_agents: 0, title: 'Open name', archived_at: null });
          expect(JSON.stringify(listVisibleEvents(f.db, { limit: 5000 }, { viewer: 'agent' }))).not.toContain('SECRETNAME');
        },
      },
      {
        name: 'pinList to another private area with a new name',
        send: (f, list) => ['pinList', { listId: list, areaId: f.areas.cookbook, title: 'SECRETNAME moved' }],
        typed: 'SECRETNAME moved',
        late: {
          outcome: 'applied',
          check: (f, list) => {
            expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.cookbook, hidden_from_agents: 0, title: 'SECRETNAME moved' });
            expect(agentLists(f)).not.toContain(list);
            expect(secrets(f)).toEqual([]);
          },
        },
        early: (f, list) => {
          expect(listRow(f.db, list)).toMatchObject({ area_id: f.areas.cookbook, hidden_from_agents: 0, archived_at: null });
          expect(agentLists(f)).not.toContain(list);
          expect(secrets(f)).toEqual([]);
        },
      },
      {
        name: 'pinList making it global',
        send: (_f, list) => ['pinList', { listId: list, areaId: null }],
        late: { outcome: 'dropped', code: 'private', check: (f, list) => putAway(f, list) },
        // Made global while it was not hidden: a global list, as any other.
        early: (f, list) => {
          expect(listRow(f.db, list)).toMatchObject({ area_id: null, hidden_from_agents: 0, archived_at: null });
          expect(agentLists(f)).toContain(list);
        },
      },
      {
        name: 'pinList making it global with a new name',
        send: (_f, list) => ['pinList', { listId: list, areaId: null, title: 'SECRETNAME global' }],
        typed: 'SECRETNAME global',
        late: {
          outcome: 'redirected',
          code: 'private',
          check: (f, list, r) => {
            putAway(f, list);
            expect(thoughtOf(r)).toMatchObject({ text: 'SECRETNAME global', privacy: 'none', status: 'inbox' });
            expect(thoughtOf(r).note).toContain('A new name and place for the list');
          },
        },
        early: (f, list) => expect(listRow(f.db, list)).toMatchObject({ area_id: null, hidden_from_agents: 0, title: 'SECRETNAME global', archived_at: null }),
      },
      {
        name: 'renameList',
        send: (_f, list) => ['renameList', { listId: list, title: 'SECRETNAME again' }],
        typed: 'SECRETNAME again',
        late: { outcome: 'applied', check: (f, list) => putAway(f, list, 'SECRETNAME again') },
        early: (f, list) => putAway(f, list, 'SECRETNAME again'),
      },
      {
        name: 'addListEntry with a note',
        send: (f, list) => ['addListEntry', { listId: list, nodeId: f.items.walnutLoaf, note: 'SECRETNOTE two' }],
        typed: 'SECRETNOTE two',
        late: { outcome: 'applied', check: (f, list) => putAway(f, list) },
        early: (f, list) => putAway(f, list),
      },
    ];
    return [
      ...sent.flatMap((one) => [
        cell(`${one.name}, after ${op} put the list away unseen`, {
          other: (f) => {
            const list = start(f);
            gone(f);
            return list;
          },
          send: one.send,
          outcome: one.late.outcome,
          ...(one.late.code === undefined ? {} : { code: one.late.code }),
          ...(one.typed === undefined ? {} : { typed: [one.typed] }),
          check: one.late.check,
        }),
        cell(`${op}, after ${one.name} reached the server first`, {
          other: (f) => {
            const list = start(f);
            if (op === 'emptyTrash') trashNode(f.db, f.ctx, { nodeId: f.areas.boat });
            expect(applyForSync(f.db, device(), ...one.send(f, list)).outcome).toBe('applied');
            return list;
          },
          send: (f) => go(f),
          outcome: 'applied',
          ...(one.typed === undefined ? {} : { typed: [one.typed] }),
          check: (f, list) => one.early(f, list),
        }),
      ]),
      cell(`restoreList, after ${op} put an archived list away unseen: applies, and the list stays hidden (R2)`, {
        other: (f) => {
          const list = start(f);
          archiveList(f.db, f.ctx, { listId: list });
          gone(f);
          return list;
        },
        send: (_f, list) => ['restoreList', { listId: list }],
        outcome: 'applied',
        check: (f, list) => {
          expect(listRow(f.db, list)).toMatchObject({ area_id: null, hidden_from_agents: 1, archived_at: null });
          expect(agentLists(f)).not.toContain(list);
          expect(secrets(f)).toEqual([]);
        },
      }),
      cell(`${op}, after restoreList reached the server first: the list is put away, archived again`, {
        other: (f) => {
          const list = start(f);
          archiveList(f.db, f.ctx, { listId: list });
          if (op === 'emptyTrash') trashNode(f.db, f.ctx, { nodeId: f.areas.boat });
          expect(applyForSync(f.db, device(), 'restoreList', { listId: list }).outcome).toBe('applied');
          return list;
        },
        send: (f) => go(f),
        outcome: 'applied',
        check: (f, list) => putAway(f, list),
      }),
      cell(`pinList making it global with a new name, from a device that had seen ${op} put the list away: the name is saved, and it stays hidden`, {
        other: (f) => {
          const list = start(f);
          gone(f);
          return list;
        },
        ctx: (f) => device({ baseSeq: latestEventSeq(f.db) }),
        send: (_f, list) => ['pinList', { listId: list, areaId: null, title: 'SECRETNAME kept' }],
        outcome: 'applied',
        typed: ['SECRETNAME kept'],
        check: (f, list) => putAway(f, list, 'SECRETNAME kept'),
      }),
      cell(`pinList making it global, from a device that had seen ${op} put the list away: applies and changes nothing`, {
        other: (f) => {
          const list = start(f);
          gone(f);
          return list;
        },
        ctx: (f) => device({ baseSeq: latestEventSeq(f.db) }),
        send: (_f, list) => ['pinList', { listId: list, areaId: null }],
        outcome: 'applied',
        noop: true,
        check: (f, list) => putAway(f, list),
      }),
    ];
  }),
  cell('pinList on Do next: dropped', {
    other: none,
    send: (f) => ['pinList', { listId: DO_NEXT_LIST_ID, areaId: f.areas.boat }],
    outcome: 'dropped',
    code: 'system_list',
  }),
  cell('createList rule naming a trashed area: applies', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.areas.cookbook }),
    send: (f) => ['createList', { title: 'Menu ideas', kind: 'rule', rule: { areaId: f.areas.cookbook } }],
    outcome: 'applied',
  }),
  cell('Do next full: addListEntry to Do next is kept over the limit (R7)', {
    other: (f) => {
      setSetting(f.db, f.ctx, { key: 'do_next_limit', value: 1 });
      addToDoNext(f.db, f.ctx, { nodeId: f.items.plumber });
    },
    send: (f) => ['addListEntry', { listId: DO_NEXT_LIST_ID, nodeId: f.items.refreshVarnish }],
    outcome: 'applied',
    check: (f) => expect(getDoNext(f.db).over).toBe(1),
  }),
]);

// ------------------------------------------------------------------ 2.10

/** The varnish refresh, scheduled to a day that has ended, so it has slipped. */
function slipped(f: Fixture): void {
  setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'day', date: '2025-07-10' } });
}

cells('2.10 Periods, carrying, slips', [
  cell('Period archived: editPeriod applies', {
    other: (f) => archivePeriod(f.db, f.ctx, { periodId: f.periods.autumn }),
    send: (f) => ['editPeriod', { periodId: f.periods.autumn, title: 'Autumn run' }],
    outcome: 'applied',
    typed: ['Autumn run'],
  }),
  cell('Period archived: archivePeriod again is dropped', {
    other: (f) => archivePeriod(f.db, f.ctx, { periodId: f.periods.autumn }),
    send: (f) => ['archivePeriod', { periodId: f.periods.autumn }],
    outcome: 'dropped',
    code: 'is_archived',
  }),
  cell('Period restored: restorePeriod again is dropped', {
    other: (f) => {
      archivePeriod(f.db, f.ctx, { periodId: f.periods.autumn });
      restorePeriod(f.db, f.ctx, { periodId: f.periods.autumn });
    },
    send: (f) => ['restorePeriod', { periodId: f.periods.autumn }],
    outcome: 'dropped',
    code: 'not_archived',
  }),
  cell('Period dates edited on both, different ends: both stand', {
    other: (f) => editPeriod(f.db, f.ctx, { periodId: f.periods.autumn, startDate: '2025-08-12' }),
    send: (f) => ['editPeriod', { periodId: f.periods.autumn, endDate: '2025-12-08' }],
    outcome: 'applied',
    check: (f) =>
      expect(selectRow(f.db, `SELECT start_date, end_date FROM periods WHERE id = :id`, { id: f.periods.autumn })).toEqual({
        start_date: '2025-08-12',
        end_date: '2025-12-08',
      }),
  }),
  cell('Period dates that combined end before they start: the title goes to the Inbox, the dates are dropped', {
    other: (f) => editPeriod(f.db, f.ctx, { periodId: f.periods.autumn, startDate: '2025-11-01' }),
    send: (f) => ['editPeriod', { periodId: f.periods.autumn, title: 'Short autumn', endDate: '2025-10-01' }],
    outcome: 'redirected',
    code: 'invalid_input',
    typed: ['Short autumn'],
    check: (_f, _s, r) => expect(thoughtOf(r).note).toContain('A new title for the period Autumn 2025.'),
  }),
  cell('carryPeriod twice: the second carries nothing', {
    noop: true,
    other: (f) => {
      setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'period', periodId: f.periods.summerTour } });
      carryPeriod(f.db, f.ctx, { fromPeriodId: f.periods.summerTour, toPeriodId: f.periods.autumn });
    },
    send: (f) => ['carryPeriod', { fromPeriodId: f.periods.summerTour, toPeriodId: f.periods.autumn }],
    outcome: 'applied',
    check: (_f, _s, r) => expect((r.result as { carried: unknown[] }).carried).toEqual([]),
  }),
  cell('carryPeriod with nodeIds, one already done: carries the rest', {
    other: (f) => {
      for (const nodeId of [f.items.refreshVarnish, f.items.plumber]) {
        setWindow(f.db, f.ctx, { nodeId, window: { kind: 'period', periodId: f.periods.summerTour } });
      }
      markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    },
    send: (f) => ['carryPeriod', { fromPeriodId: f.periods.summerTour, toPeriodId: f.periods.autumn, nodeIds: [f.items.refreshVarnish, f.items.plumber] }],
    outcome: 'applied',
    check: (f, _s, r) => expect((r.result as { carried: { id: string }[] }).carried.map((n) => n.id)).toEqual([f.items.plumber]),
  }),
  cell('resolveSlip after the other device resolved the same slip: the later window applies, not counted again (U7)', {
    other: (f) => {
      slipped(f);
      resolveSlip(f.db, f.ctx, { nodeId: f.items.refreshVarnish, decision: { kind: 'someday' } });
    },
    send: (f) => ['resolveSlip', { nodeId: f.items.refreshVarnish, decision: { kind: 'new_window', window: { kind: 'day', date: '2025-07-28' } } }],
    outcome: 'redirected',
    code: 'not_slipped',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)).toMatchObject({ window_kind: 'day', window_start: '2025-07-28', slip_count: 1 }),
  }),
  cell('resolveSlip do_now after the other device resolved it: added to Do next, over the limit (U7, R7)', {
    other: (f) => {
      slipped(f);
      resolveSlip(f.db, f.ctx, { nodeId: f.items.refreshVarnish, decision: { kind: 'someday' } });
      setSetting(f.db, f.ctx, { key: 'do_next_limit', value: 1 });
      addToDoNext(f.db, f.ctx, { nodeId: f.items.plumber });
    },
    send: (f) => ['resolveSlip', { nodeId: f.items.refreshVarnish, decision: { kind: 'do_now' } }],
    outcome: 'redirected',
    code: 'not_slipped',
    check: (f) => {
      expect(nodeRow(f.db, f.items.refreshVarnish)?.['slip_count']).toBe(1);
      expect(getDoNext(f.db).over).toBe(1);
    },
  }),
  cell('resolveSlip do_now with Do next full: added over the limit (R7)', {
    other: (f) => {
      slipped(f);
      setSetting(f.db, f.ctx, { key: 'do_next_limit', value: 1 });
      addToDoNext(f.db, f.ctx, { nodeId: f.items.plumber });
    },
    send: (f) => ['resolveSlip', { nodeId: f.items.refreshVarnish, decision: { kind: 'do_now' } }],
    outcome: 'applied',
    check: (_f, _s, r) => expect(r.result).toMatchObject({ addedToDoNext: true }),
  }),
  cell('resolveSlip on a trashed node: applies, as 2.1', {
    other: (f) => {
      slipped(f);
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    },
    send: (f) => ['resolveSlip', { nodeId: f.items.refreshVarnish, decision: { kind: 'someday' } }],
    outcome: 'applied',
  }),
  cell('resolveSlip on a merged-away node: follows to the survivor, as 2.1', {
    other: (f) => {
      setWindow(f.db, f.ctx, { nodeId: f.items.fenderRopes, window: { kind: 'day', date: '2025-07-10' } });
      mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes });
    },
    send: (f) => ['resolveSlip', { nodeId: f.items.refreshVarnish, decision: { kind: 'someday' } }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.fenderRopes)?.['window_kind']).toBe('someday'),
  }),
]);

// ------------------------------------------------------------------ 2.11

cells('2.11 Links', [
  cell('removeLink twice: dropped', {
    other: (f) => {
      const link = addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://varnish.example.test' }).id;
      applyForSync(f.db, device(), 'removeLink', { linkId: link });
      return link;
    },
    send: (_f, link) => ['removeLink', { linkId: link }],
    outcome: 'dropped',
    code: 'not_found',
  }),
  cell("removeLink after the link's node was merged and the link moved: applies", {
    other: (f) => {
      const link = addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://varnish.example.test' }).id;
      mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes });
      return link;
    },
    send: (_f, link) => ['removeLink', { linkId: link }],
    outcome: 'applied',
  }),
  cell('removeLink after a merge dropped the link as a repeat: dropped', {
    other: (f) => {
      const link = addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://varnish.example.test' }).id;
      addLink(f.db, f.ctx, { fromNode: f.items.fenderRopes, toKind: 'url', toRef: 'https://varnish.example.test' });
      mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes });
      return link;
    },
    send: (_f, link) => ['removeLink', { linkId: link }],
    outcome: 'dropped',
    code: 'not_found',
  }),
  cell('removeLink after either end was trashed: applies', {
    other: (f) => {
      const [link] = linkRelated(f.db, f.ctx, { nodeId: f.items.refreshVarnish, otherId: f.items.plumber });
      trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
      return link?.id ?? '';
    },
    send: (_f, link) => ['removeLink', { linkId: link }],
    outcome: 'applied',
  }),
  cell('removeLink after either end was removed: dropped', {
    other: (f) => {
      const [link] = linkRelated(f.db, f.ctx, { nodeId: f.items.refreshVarnish, otherId: f.items.plumber });
      remove(f, f.items.plumber);
      return link?.id ?? '';
    },
    send: (_f, link) => ['removeLink', { linkId: link }],
    outcome: 'dropped',
    code: 'not_found',
  }),
]);

// ------------------------------------------------------------------ 2.12

cells('2.12 Settings, shorthand, batches, undo', [
  cell('setSetting on both devices: later wins', {
    other: (f) => setSetting(f.db, f.ctx, { key: 'do_next_limit', value: 4 }),
    send: () => ['setSetting', { key: 'do_next_limit', value: 6 }],
    outcome: 'applied',
  }),
  cell('addAlias twice: dropped', {
    other: (f) => addAlias(f.db, f.ctx, { term: 'oc', expansion: 'varnish refresh' }),
    send: () => ['addAlias', { term: 'oc', expansion: 'varnish refresh' }],
    outcome: 'dropped',
    code: 'duplicate',
  }),
  cell('removeAlias twice: dropped', {
    other: (f) => removeAlias(f.db, f.ctx, { term: 'mn', expansion: 'marionette' }),
    send: () => ['removeAlias', { term: 'mn', expansion: 'marionette' }],
    outcome: 'dropped',
    code: 'not_found',
  }),
  cell('startBatch: always applies', {
    other: none,
    send: () => ['startBatch', { summary: 'Sort the boat' }],
    outcome: 'applied',
    typed: ['Sort the boat'],
  }),
  cell('A call into a batch the other device undid: its text goes to the Inbox outside the batch', {
    other: (f) => {
      const batch = startBatch(f.db, { actor: 'user', summary: 'Sort the boat' }).id;
      renameNode(f.db, { ...f.ctx, batchId: batch }, { nodeId: f.items.fenderRopes, title: 'Fenders' });
      undoBatch(f.db, f.ctx, batch);
      return batch;
    },
    ctx: (_f, batch) => device({ batchId: batch }),
    send: (f) => ['renameNode', { nodeId: f.items.refreshVarnish, title: 'Varnish, batch' }],
    outcome: 'redirected',
    code: 'batch_closed',
    typed: ['Varnish, batch'],
    // The policy's own words, never the refusal's message.
    check: (_f, _s, r) => {
      expect(thoughtOf(r).note).toContain('The batch it was part of was undone.');
      expect(thoughtOf(r).note).not.toContain('This batch was undone and cannot take more changes');
    },
  }),
  cell('A call with no text into a batch the other device undid: dropped', {
    other: (f) => {
      const batch = startBatch(f.db, { actor: 'user', summary: 'Sort the boat' }).id;
      undoBatch(f.db, f.ctx, batch);
      return batch;
    },
    ctx: (_f, batch) => device({ batchId: batch }),
    send: (f) => ['markDone', { nodeId: f.items.refreshVarnish }],
    outcome: 'dropped',
    code: 'batch_closed',
  }),
  cell('undoOperation after the other device changed the same column: dropped (R9)', {
    other: (f) => {
      const opId = ulid(FIXTURE_NOW);
      renameNode(f.db, { ...f.ctx, opId }, { nodeId: f.items.refreshVarnish, title: 'First' });
      renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'Second' });
      return opId;
    },
    send: (_f, opId) => ['undoOperation', { opId }],
    outcome: 'dropped',
    code: 'undo_conflict',
  }),
  cell('The same undo from both devices: dropped', {
    other: (f) => {
      const batch = startBatch(f.db, { actor: 'user', summary: 'Rename' }).id;
      renameNode(f.db, { ...f.ctx, batchId: batch }, { nodeId: f.items.refreshVarnish, title: 'First' });
      undoBatch(f.db, f.ctx, batch);
      return batch;
    },
    send: (_f, batch) => ['undoBatch', { batchId: batch }],
    outcome: 'dropped',
    code: 'already_undone',
  }),
  cell('Undo of emptyTrash: refused, dropped', {
    other: (f) => {
      const opId = ulid(FIXTURE_NOW);
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      emptyTrash(f.db, { ...f.ctx, opId });
      return opId;
    },
    send: (_f, opId) => ['undoOperation', { opId }],
    outcome: 'dropped',
    code: 'undo_conflict',
  }),
]);

// ------------------------------------------------------------- malformed

describe('a malformed message is refused, not settled', () => {
  test('an unknown operation name throws', () => {
    const f = buildFixture();
    expect(ruleCode(() => applyForSync(f.db, device(), 'renameEverything', {}))).toBe('invalid_input');
  });

  test('input that fails the schema throws', () => {
    const f = buildFixture();
    expect(ruleCode(() => applyForSync(f.db, device(), 'renameNode', { nodeId: f.items.refreshVarnish }))).toBe('invalid_input');
  });

  test('an operation id already applied throws duplicate_operation', () => {
    const f = buildFixture();
    const ctx = device();
    applyForSync(f.db, ctx, 'renameNode', { nodeId: f.items.refreshVarnish, title: 'Once' });
    expect(ruleCode(() => applyForSync(f.db, ctx, 'renameNode', { nodeId: f.items.refreshVarnish, title: 'Twice' }))).toBe(
      'duplicate_operation',
    );
  });

  test('every operation in the registry says what typed text it carries', () => {
    expect(Object.keys(typedTextOf).sort()).toEqual([...operationNames].sort());
  });
});

// --------------------------------------------------- the plain path is unchanged

describe('direct calls keep their refusals; only the sync path relaxes them', () => {
  test('an edit to something trashed is still refused when called directly', () => {
    const f = buildFixture();
    trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    expect(ruleCode(() => renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'x' }))).toBe('is_trashed');
    const step = withStep(buildFixture());
    expect(step).toBeTruthy();
  });

  test('Do next still refuses at its limit when called directly', () => {
    const f = buildFixture();
    setSetting(f.db, f.ctx, { key: 'do_next_limit', value: 1 });
    addToDoNext(f.db, f.ctx, { nodeId: f.items.plumber });
    expect(ruleCode(() => addToDoNext(f.db, f.ctx, { nodeId: f.items.refreshVarnish }))).toBe('do_next_full');
    expect(ruleCode(() => addListEntry(f.db, f.ctx, { listId: DO_NEXT_LIST_ID, nodeId: f.items.refreshVarnish }))).toBe('do_next_full');
  });

  test('a missing place sibling is still refused when called directly', () => {
    const f = buildFixture();
    moveNode(f.db, f.ctx, { nodeId: f.items.mendMarionette, parentId: f.topics.stagecraft });
    expect(
      ruleCode(() => createItem(f.db, f.ctx, { topicId: f.topics.workbench, title: 'x', place: { after: f.items.mendMarionette } })),
    ).toBe('not_found');
  });

  test('a new item under an archived topic is still created there when called directly', () => {
    const f = buildFixture();
    archiveNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    expect(createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'Hidden' }).isArchived).toBe(true);
  });

  test('carryPeriod with a gone node is still refused whole when called directly', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.plumber, window: { kind: 'period', periodId: f.periods.summerTour } });
    expect(
      ruleCode(() =>
        carryPeriod(f.db, f.ctx, { fromPeriodId: f.periods.summerTour, toPeriodId: f.periods.autumn, nodeIds: [f.items.plumber, f.items.refreshVarnish] }),
      ),
    ).toBe('not_found');
  });

  test('createList with a removed starting node is still refused whole when called directly', () => {
    const f = buildFixture();
    remove(f, f.items.walnutLoaf);
    expect(ruleCode(() => createList(f.db, f.ctx, { title: 'x', nodeIds: [f.items.walnutLoaf] }))).toBe('not_found');
  });

  test('editNode fields change only the keys sent, for every caller (U13); null deletes a key', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.items.lampfest, fields: { place: 'Hall B' } });
    editNode(f.db, f.ctx, { nodeId: f.items.lampfest, fields: { date: null } });
    expect(getNode(f.db, f.items.lampfest).node.fields).toEqual({ place: 'Hall B' });
  });

  test('editNode cannot delete a reserved key', () => {
    const f = buildFixture();
    const area = promoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep }).area.id;
    expect(ruleCode(() => editNode(f.db, f.ctx, { nodeId: area, fields: { wasTopic: null } }))).toBe('invalid_input');
  });

  test('changeItemType sets the fields given over the ones there are', () => {
    const f = buildFixture();
    changeItemType(f.db, f.ctx, { itemId: f.items.lampfest, itemType: 'fact', fields: { source: 'flyer' } });
    expect(getNode(f.db, f.items.lampfest).node.fields).toEqual({ date: '2025-09-20', source: 'flyer' });
  });
});

// ------------------------------------------------------------------- 4.x

describe('4.1 Do next over its limit', () => {
  test('getDoNext reports how far over the list is, and an agent counts only what it sees', () => {
    const f = buildFixture();
    const world = buildHiddenWorld(f, '2025-07-19');
    setSetting(f.db, f.ctx, { key: 'do_next_limit', value: 1 });
    expect(applyForSync(f.db, device(), 'addToDoNext', { nodeId: f.items.plumber }).outcome).toBe('applied');
    expect(applyForSync(f.db, device(), 'addToDoNext', { nodeId: f.items.watering }).outcome).toBe('applied');
    // Varnish refresh (hidden) is on the list too: three entries, limit one.
    expect(getDoNext(f.db)).toMatchObject({ room: 0, over: 2 });
    expect(getDoNext(f.db, { viewer: 'agent' })).toMatchObject({ room: 0, over: 1 });
    expect(world.hidden.items).toContain(f.items.refreshVarnish);
  });

  test('the other refusals stay: a done node never goes on Do next', () => {
    const f = buildFixture();
    markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    expect(applyForSync(f.db, device(), 'addToDoNext', { nodeId: f.items.refreshVarnish })).toEqual({ outcome: 'dropped', code: 'already_done' });
  });
});

describe('4.2 The same Inbox thought resolved two ways', () => {
  test('merging the two clears the mark', () => {
    const f = buildFixture();
    const thought = captured(f);
    const first = resolveAsNew(f.db, f.ctx, { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep } }).node.id;
    const r = applyForSync(f.db, device(), 'resolveAsNew', { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep } });
    const made = (r.result as { node: { id: string } }).node.id;
    expect(getWarnings(f.db).possibleDuplicates).toHaveLength(1);
    mergeNodes(f.db, f.ctx, { loserId: made, survivorId: first });
    expect(getWarnings(f.db).possibleDuplicates).toEqual([]);
  });

  test('every write of the second resolution carries the device operation id', () => {
    const f = buildFixture();
    const thought = captured(f);
    resolveAsNew(f.db, f.ctx, { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep } });
    const ctx = device();
    applyForSync(f.db, ctx, 'resolveAsNew', { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep } });
    const entities = listEvents(f.db, { opId: ctx.opId }).map((event) => event.entity);
    expect(entities).toEqual(['nodes', 'links', 'links']);
  });

  test('an agent is not shown a pair with a hidden side', () => {
    const f = buildFixture();
    buildHiddenWorld(f, '2025-07-19');
    const thought = captured(f);
    resolveAsNew(f.db, f.ctx, { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep } });
    applyForSync(f.db, device(), 'resolveAsNew', { thoughtId: thought, as: { kind: 'item', topicId: f.topics.workbench } });
    expect(getWarnings(f.db).possibleDuplicates).toHaveLength(1);
    expect(getWarnings(f.db, { viewer: 'agent' }).possibleDuplicates).toEqual([]);
  });
});

describe('4.3 A new thing aimed at a parent that is gone or changed', () => {
  test('the Inbox thought is as private as the place it was aimed at', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep, privacy: 'none' });
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    const r = applyForSync(f.db, device(), 'createItem', { topicId: f.topics.boatUpkeep, title: 'Private plan' });
    expect(thoughtOf(r)).toMatchObject({ privacy: 'none', status: 'inbox' });
    expect(listInbox(f.db, { viewer: 'agent' }).map((t) => t.text)).not.toContain('Private plan');
  });

  test('a removed target is named by its last address, built from the rows the log kept', () => {
    const f = buildFixture();
    remove(f, f.topics.boatUpkeep);
    const r = applyForSync(f.db, device(), 'createItem', { topicId: f.topics.boatUpkeep, title: 'Wash' });
    expect(thoughtOf(r).note).toBe('A new item for something in Boat.\nIt was removed for good when the trash was emptied.');
  });

  test('a removed private target keeps its thought private', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
    remove(f, f.topics.boatUpkeep);
    const r = applyForSync(f.db, device(), 'createItem', { topicId: f.topics.boatUpkeep, title: 'Wash' });
    expect(thoughtOf(r).privacy).toBe('none');
  });

  test('a second note on a thought keeps the first', () => {
    const f = buildFixture();
    const thought = captured(f);
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    trashNode(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    applyForSync(f.db, device(), 'resolveAsNew', { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep } });
    applyForSync(f.db, device(), 'resolveAsSame', { thoughtId: thought, nodeId: f.items.fenderRopes });
    expect(getThought(f.db, thought).note).toBe(
      'A new item for Boat › Upkeep.\nIt is in the trash.\n\nSame as Boat › Chandlery › Fender ropes.\nIt is in the trash.',
    );
  });
});

describe('4.4 Counts add up', () => {
  test('two repeats from two devices count twice, and two routine logs are two rows', () => {
    const f = buildFixture();
    const a = captured(f, 'varnish refresh');
    const b = captured(f, 'varnish refresh soon');
    applyForSync(f.db, device(), 'resolveAsSame', { thoughtId: a, nodeId: f.items.refreshVarnish });
    applyForSync(f.db, device(), 'resolveAsSame', { thoughtId: b, nodeId: f.items.refreshVarnish });
    expect(nodeRow(f.db, f.items.refreshVarnish)?.['repeat_count']).toBe(2);
  });

  test('doAgain from two devices makes two open occurrences', () => {
    const f = buildFixture();
    markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    doAgain(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    expect(applyForSync(f.db, device(), 'doAgain', { nodeId: f.items.refreshVarnish }).outcome).toBe('applied');
    expect(getNode(f.db, f.topics.boatUpkeep).children.filter((child) => child.title === 'Varnish refresh')).toHaveLength(3);
  });
});

describe('4.5 Order: a missing neighbor falls back to the end', () => {
  test('for list entries placed after one that left the list', () => {
    const f = buildFixture();
    const list = errands(f, [f.items.refreshVarnish, f.items.plumber]);
    removeListEntry(f.db, f.ctx, { listId: list, nodeId: f.items.refreshVarnish });
    applyForSync(f.db, device(), 'addListEntry', { listId: list, nodeId: f.items.watering, place: { after: f.items.refreshVarnish } });
    const order = selectRows(f.db, `SELECT node_id FROM list_entries WHERE list_id = :id ORDER BY position, node_id`, { id: list });
    expect(order.map((row) => row['node_id'])).toEqual([f.items.plumber, f.items.watering]);
  });

  test('for a merged-away neighbor, which is not among the siblings', () => {
    const f = buildFixture();
    mergeNodes(f.db, f.ctx, { loserId: f.items.mendMarionette, survivorId: f.items.refreshVarnish });
    const r = applyForSync(f.db, device(), 'createItem', { topicId: f.topics.workbench, title: 'Strings', place: { before: f.items.mendMarionette } });
    expect(r.outcome).toBe('applied');
  });
});

// --------------------------------------------------------- agent privacy

describe('an agent near hidden things: no redirect reaches or reveals them', () => {
  function hidden() {
    const f = buildFixture();
    const world = buildHiddenWorld(f, '2025-07-19');
    return { f, world };
  }

  /** Nothing the agent can read afterwards, nor any thought it made, carries the hidden marker. */
  function expectNothingHiddenShown(f: Fixture, marker: string, r: SyncResult): void {
    expect(JSON.stringify(r)).not.toContain(marker);
    for (const thought of listInbox(f.db, { viewer: 'agent' })) {
      expect(`${thought.text} ${thought.note ?? ''}`).not.toContain(marker);
    }
  }

  test('a new item aimed at a hidden topic: dropped; its text is the agent\'s own thought, with a note naming nothing', () => {
    const { f, world } = hidden();
    const r = applyForSync(f.db, agent(), 'createItem', { topicId: f.topics.boatUpkeep, title: 'Check oar balance' });
    expect(r.outcome).toBe('dropped');
    expect(r.code).toBe('not_found');
    expect(thoughtOf(r)).toMatchObject({ source: 'agent', privacy: null, note: 'Typed by an agent. It could not be applied where it was aimed.' });
    expect(selectRow(f.db, `SELECT 1 AS found FROM nodes WHERE parent_id = :id AND title = 'Check oar balance'`, { id: f.topics.boatUpkeep })).toBeUndefined();
    expectTextKept(f.db, 'Check oar balance');
    expectNothingHiddenShown(f, world.marker, r);
  });

  test('a rename of a hidden node: dropped, the title kept as the agent\'s thought, the node untouched', () => {
    const { f, world } = hidden();
    const r = applyForSync(f.db, agent(), 'renameNode', { nodeId: f.items.refreshVarnish, title: 'Agent title' });
    expect(r).toMatchObject({ outcome: 'dropped', code: 'not_found' });
    expect(nodeRow(f.db, f.items.refreshVarnish)?.['title']).toContain(world.marker);
    expectNothingHiddenShown(f, world.marker, r);
  });

  test('a merged-away node whose survivor is hidden: no Inbox note names either', () => {
    const { f, world } = hidden();
    mergeNodes(f.db, f.ctx, { loserId: f.items.plumber, survivorId: f.items.fenderRopes });
    const r = applyForSync(f.db, agent(), 'renameNode', { nodeId: f.items.plumber, title: 'Plumber, again' });
    expect(r).toMatchObject({ outcome: 'dropped', code: 'not_found' });
    expectNothingHiddenShown(f, world.marker, r);
  });

  test('a container change refused with private: dropped, not redirected', () => {
    const { f, world } = hidden();
    const r = applyForSync(f.db, agent(), 'trashNode', { nodeId: f.topics.houseJobs });
    expect(r).toEqual({ outcome: 'dropped', code: 'private' });
    expect(nodeRow(f.db, f.topics.houseJobs)?.['is_trashed']).toBe(0);
    expect(world.visible.topics).toContain(f.topics.houseJobs);
  });

  test('a forbidden privacy edit: dropped, the body kept as the agent\'s thought', () => {
    const { f, world } = hidden();
    const r = applyForSync(f.db, agent(), 'editNode', { nodeId: f.items.plumber, body: 'Bring the card', privacy: 'none' });
    expect(r.outcome).toBe('dropped');
    expect(r.code).toBe('forbidden');
    expectTextKept(f.db, 'Bring the card');
    expectNothingHiddenShown(f, world.marker, r);
  });

  test('the safe default for a visible place: the agent\'s note names it, and only it', () => {
    const { f, world } = hidden();
    trashNode(f.db, f.ctx, { nodeId: f.topics.workbench });
    const r = applyForSync(f.db, agent(), 'createItem', { topicId: f.topics.workbench, title: 'Read the curtain manual' });
    expect(r.outcome).toBe('redirected');
    expect(thoughtOf(r)).toMatchObject({ source: 'agent', privacy: null });
    expect(thoughtOf(r).note).toBe('A new item for Puppet theater › On the workbench.\nIt is in the trash.');
    expectNothingHiddenShown(f, world.marker, r);
  });

  test('a General redirect into a visible area works for an agent; a hidden General is never reached', () => {
    const { f, world } = hidden();
    const general = promoteTopic(f.db, f.ctx, { topicId: f.topics.houseJobs }).generalTopic?.id ?? '';
    const ok = applyForSync(f.db, agent(), 'createItem', { topicId: f.topics.houseJobs, title: 'Book the gas check' });
    expect(ok.outcome).toBe('redirected');
    expect((ok.result as { parentId: string }).parentId).toBe(general);
    // The valuation visit is hidden and now sits in General, so General itself stays visible; hide General outright.
    editNode(f.db, f.ctx, { nodeId: general, privacy: 'none' });
    const r = applyForSync(f.db, agent(), 'createItem', { topicId: f.topics.houseJobs, title: 'Book the chimney sweep' });
    expect(r.outcome).toBe('redirected');
    expect(thoughtOf(r)).toMatchObject({ source: 'agent', privacy: null });
    expect(selectRow(f.db, `SELECT 1 AS found FROM nodes WHERE parent_id = :id AND title = 'Book the chimney sweep'`, { id: general })).toBeUndefined();
    expectNothingHiddenShown(f, world.marker, r);
    expect(thoughtOf(r).note).not.toContain('General');
  });

  test('a step redirect for an agent works on a visible item, and a hidden one is dropped', () => {
    const { f, world } = hidden();
    const drills = createTopic(f.db, f.ctx, { areaId: f.areas.theater, title: 'Walk-throughs' }).id;
    const drill = createItem(f.db, f.ctx, { topicId: drills, title: 'Run a full rehearsal' }).id;
    demoteTopic(f.db, f.ctx, { topicId: drills, intoTopicId: f.topics.stagecraft });
    const ok = applyForSync(f.db, agent(), 'markDone', { nodeId: drill });
    expect(ok.outcome).toBe('redirected');
    expect(selectRow(f.db, `SELECT done_at FROM steps WHERE id = :id`, { id: drill })?.['done_at']).not.toBeNull();
    const r = applyForSync(f.db, agent(), 'renameNode', { nodeId: f.items.refreshVarnish, title: 'Varnish' });
    expect(r.outcome).toBe('dropped');
    expectNothingHiddenShown(f, world.marker, r);
  });

  test('a second resolution by an agent, first filed under something hidden: kept unmarked', () => {
    const { f, world } = hidden();
    const thought = captured(f, 'oars again');
    resolveAsSame(f.db, f.ctx, { thoughtId: thought, nodeId: f.items.plumber });
    editNode(f.db, f.ctx, { nodeId: f.items.plumber, privacy: 'none' });
    // The thought is now hidden too, as it is filed under a hidden node: the agent's resolution is refused as missing.
    const r = applyForSync(f.db, agent(), 'resolveAsNew', { thoughtId: thought, as: { kind: 'item', topicId: f.topics.workbench } });
    expect(r).toEqual({ outcome: 'dropped', code: 'not_found' });
    expect(getWarnings(f.db).possibleDuplicates).toEqual([]);
    expectNothingHiddenShown(f, world.marker, r);
  });

  test('a second resolution by an agent, first visible: marked, and the agent sees the pair', () => {
    const { f } = hidden();
    const thought = captured(f, 'renew the permit');
    resolveAsNew(f.db, f.ctx, { thoughtId: thought, as: { kind: 'item', topicId: f.topics.workbench } });
    const r = applyForSync(f.db, agent(), 'resolveAsNew', { thoughtId: thought, as: { kind: 'item', topicId: f.topics.stagecraft } });
    expect(r.outcome).toBe('redirected');
    expect(getWarnings(f.db, { viewer: 'agent' }).possibleDuplicates).toHaveLength(1);
  });

  test('a resolution note by an agent on a visible thought names only visible places', () => {
    const { f, world } = hidden();
    const thought = captured(f, 'mend for lampfest');
    trashNode(f.db, f.ctx, { nodeId: f.topics.workbench });
    const r = applyForSync(f.db, agent(), 'resolveAsNew', { thoughtId: thought, as: { kind: 'item', topicId: f.topics.workbench } });
    expect(r.outcome).toBe('redirected');
    expect(getThought(f.db, thought).note).toBe('A new item for Puppet theater › On the workbench.\nIt is in the trash.');
    // An agent is given no note, whatever it names.
    expect(getThought(f.db, thought, { viewer: 'agent' }).note).toBeNull();
    expectNothingHiddenShown(f, world.marker, r);
  });

  test('a slip decided twice by an agent on a node it cannot see: dropped', () => {
    const { f, world } = hidden();
    const r = applyForSync(f.db, agent(), 'resolveSlip', { nodeId: f.items.refreshVarnish, decision: { kind: 'someday' } });
    expect(r).toEqual({ outcome: 'dropped', code: 'not_found' });
    expectNothingHiddenShown(f, world.marker, r);
  });

  test('an agent\'s Do next over the limit is kept, and over counts only what it sees', () => {
    const { f } = hidden();
    setSetting(f.db, f.ctx, { key: 'do_next_limit', value: 1 });
    expect(applyForSync(f.db, agent(), 'addToDoNext', { nodeId: f.items.plumber }).outcome).toBe('applied');
    expect(getDoNext(f.db, { viewer: 'agent' })).toMatchObject({ over: 0, room: 0 });
  });

  test('an attachment for a hidden node: dropped; the file name is kept as the agent\'s thought, with no record moved', () => {
    const { f, world } = hidden();
    const r = applyForSync(f.db, agent(), 'addAttachment', { nodeId: f.items.refreshVarnish, filename: 'varnish.pdf', mime: 'application/pdf', sha256: SHA, path: 'a/varnish.pdf' });
    expect(r.outcome).toBe('dropped');
    expect(selectRow(f.db, `SELECT 1 AS found FROM attachments WHERE filename = 'varnish.pdf'`)).toBeUndefined();
    expectTextKept(f.db, 'File: varnish.pdf');
    expectNothingHiddenShown(f, world.marker, r);
  });
});

// keep imports used by helpers above
void captureThought;
void tickStep;
void setDeadline;

// ------------------------------------------------- further cells

cells('2.1 Editing a node\'s own row (more cells)', [
  cell('Area became a topic: editNode areaKind alone is dropped', {
    other: (f) => demoteArea(f.db, f.ctx, { areaId: f.areas.boat, intoAreaId: f.areas.house }),
    send: (f) => ['editNode', { nodeId: f.areas.boat, areaKind: 'role' }],
    outcome: 'dropped',
    code: 'wrong_kind',
  }),
  cell('Area became a topic: editNode areaKind with a body applies the body', {
    other: (f) => demoteArea(f.db, f.ctx, { areaId: f.areas.boat, intoAreaId: f.areas.house }),
    send: (f) => ['editNode', { nodeId: f.areas.boat, areaKind: 'role', body: 'Notes on the boat' }],
    outcome: 'redirected',
    code: 'wrong_kind',
    check: (f) => expect(nodeRow(f.db, f.areas.boat)).toMatchObject({ kind: 'topic', body: 'Notes on the boat' }),
  }),
  cell('Topic became an area: editNode defaultType with a body applies the body', {
    other: (f) => promoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep }),
    send: (f) => ['editNode', { nodeId: f.topics.boatUpkeep, defaultType: 'fact', body: 'Boat jobs' }],
    outcome: 'redirected',
    code: 'wrong_kind',
    check: (f) => expect(nodeRow(f.db, f.topics.boatUpkeep)).toMatchObject({ kind: 'area', body: 'Boat jobs' }),
  }),
  cell('Merged away: editNode body goes to the Inbox (U5)', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }),
    send: (f) => ['editNode', { nodeId: f.items.refreshVarnish, body: 'Use B-30' }],
    outcome: 'redirected',
    code: 'merged',
    typed: ['Use B-30'],
    check: (f, _s, r) => {
      expect(thoughtOf(r).note).toContain('It was merged into Boat › Chandlery › Fender ropes.');
      expect(nodeRow(f.db, f.items.fenderRopes)?.['body']).toBeNull();
    },
  }),
  cell('Merged away: changeItemType with fields goes to the Inbox (U5)', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }),
    send: (f) => ['changeItemType', { itemId: f.items.refreshVarnish, itemType: 'fact', fields: { grade: 'B-30' } }],
    outcome: 'redirected',
    code: 'merged',
    typed: ['grade: B-30'],
    check: (f) => expect(nodeRow(f.db, f.items.fenderRopes)?.['item_type']).toBe('task'),
  }),
  cell('Merged away: changeItemType without fields is dropped (U5)', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes }),
    send: (f) => ['changeItemType', { itemId: f.items.refreshVarnish, itemType: 'fact' }],
    outcome: 'dropped',
    code: 'merged',
  }),
  cell('Trashed: reopen applies and it stays trashed (U1)', {
    other: (f) => {
      markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    },
    send: (f) => ['reopen', { nodeId: f.items.refreshVarnish }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)).toMatchObject({ status: 'open', is_trashed: 1 }),
  }),
  cell('Trashed: setProject applies and it stays trashed (U1)', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep }),
    send: (f) => ['setProject', { topicId: f.topics.boatUpkeep, isProject: true }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.topics.boatUpkeep)).toMatchObject({ is_project: 1, is_trashed: 1 }),
  }),
  cell('Trashed: setAreaState applies and it stays trashed (U1)', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.areas.boat }),
    send: (f) => ['setAreaState', { areaId: f.areas.boat, areaState: 'reference' }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.areas.boat)).toMatchObject({ area_state: 'reference', is_trashed: 1 }),
  }),
  cell('Trashed: clearWindow applies and it stays trashed (U1)', {
    other: (f) => {
      setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'someday' } });
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    },
    send: (f) => ['clearWindow', { nodeId: f.items.refreshVarnish }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)).toMatchObject({ window_kind: null, is_trashed: 1 }),
  }),
  cell('Trashed: clearDeadline applies and it stays trashed (U1)', {
    other: (f) => {
      setDeadline(f.db, f.ctx, { nodeId: f.items.refreshVarnish, deadline: '2025-08-15' });
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    },
    send: (f) => ['clearDeadline', { nodeId: f.items.refreshVarnish }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)).toMatchObject({ deadline: null, is_trashed: 1 }),
  }),
  cell('Type changed: logRoutine on what is no longer a routine is dropped', {
    other: (f) => changeItemType(f.db, f.ctx, { itemId: f.items.watering, itemType: 'task' }),
    send: (f) => ['logRoutine', { itemId: f.items.watering }],
    outcome: 'dropped',
    code: 'wrong_type',
    check: (f) => expect(selectRows(f.db, `SELECT 1 FROM routine_log WHERE item_id = :id`, { id: f.items.watering })).toEqual([]),
  }),
  cell('Relative window anchor removed for good: setWindow is dropped', {
    other: (f) => remove(f, f.items.lampfest),
    send: (f) => ['setWindow', { nodeId: f.items.mendMarionette, window: { kind: 'relative', nodeId: f.items.lampfest, days: 7 } }],
    outcome: 'dropped',
    code: 'not_found',
    check: (f) => expect(nodeRow(f.db, f.items.mendMarionette)?.['window_kind']).toBeNull(),
  }),
  cell('Relative window anchor merged away: anchored on the survivor', {
    other: (f) => {
      const other = createItem(f.db, f.ctx, { topicId: f.topics.performances, title: 'Lampfest again', itemType: 'date', fields: { date: '2025-10-01' } }).id;
      mergeNodes(f.db, f.ctx, { loserId: f.items.lampfest, survivorId: other });
      return other;
    },
    send: (f) => ['setWindow', { nodeId: f.items.mendMarionette, window: { kind: 'relative', nodeId: f.items.lampfest, days: 7 } }],
    outcome: 'applied',
    check: (f, other) => expect(nodeRow(f.db, f.items.mendMarionette)).toMatchObject({ window_kind: 'relative', relative_to: other }),
  }),
]);

cells('2.2 Moving and ordering nodes (more cells)', [
  cell('Item became a topic: reorderNode is dropped; it stays where the other device put it', {
    other: (f) => promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish }),
    send: (f) => ['reorderNode', { nodeId: f.items.refreshVarnish, place: 'start' }],
    outcome: 'dropped',
    code: 'wrong_kind',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)?.['kind']).toBe('topic'),
  }),
  cell('Topic became an area: reorderNode is dropped', {
    other: (f) => promoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep }),
    send: (f) => ['reorderNode', { nodeId: f.topics.boatUpkeep, place: 'start' }],
    outcome: 'dropped',
    code: 'wrong_kind',
  }),
  cell('Topic became an item: reorderNode is dropped', {
    other: (f) => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }),
    send: (f) => ['reorderNode', { nodeId: f.topics.boatUpkeep, place: { before: f.items.fenderRopes } }],
    outcome: 'dropped',
    code: 'wrong_kind',
  }),
  cell('A reorder from a device that had seen the change of level applies', {
    other: (f) => promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish }),
    send: (f) => ['reorderNode', { nodeId: f.items.refreshVarnish, place: 'start' }],
    ctx: (f) => device({ baseSeq: latestEventSeq(f.db) }),
    outcome: 'applied',
  }),
  cell('A device clock that runs ahead does not make a stale reorder apply: the base decides, not the time', {
    other: (f) => promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish }),
    send: (f) => ['reorderNode', { nodeId: f.items.refreshVarnish, place: 'start' }],
    ctx: (f) => device({ baseSeq: latestEventSeq(f.db) - 1, now: new Date(FIXTURE_NOW.getTime() + 60_000), opId: ulid(FIXTURE_NOW.getTime() + 60_000) }),
    outcome: 'dropped',
    code: 'wrong_kind',
  }),
  cell('A device clock that runs behind does not make a fresh reorder drop', {
    other: (f) => promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish }),
    send: (f) => ['reorderNode', { nodeId: f.items.refreshVarnish, place: 'start' }],
    ctx: (f) => device({ baseSeq: latestEventSeq(f.db), now: new Date(EARLIER.getTime() - 86_400_000), opId: ulid(EARLIER.getTime() - 86_400_000) }),
    outcome: 'applied',
  }),
  cell('The new parent became an item: the move is dropped', {
    other: (f) => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatChandlery, intoTopicId: f.topics.boatUpkeep }),
    send: (f) => ['moveNode', { nodeId: f.items.plumber, parentId: f.topics.boatChandlery }],
    outcome: 'dropped',
    code: 'bad_parent',
    check: (f) => expect(nodeRow(f.db, f.items.plumber)?.['parent_id']).toBe(f.topics.houseJobs),
  }),
  cell('The new parent was removed for good: the move is dropped', {
    other: (f) => remove(f, f.topics.boatChandlery),
    send: (f) => ['moveNode', { nodeId: f.items.plumber, parentId: f.topics.boatChandlery }],
    outcome: 'dropped',
    code: 'not_found',
    check: (f) => expect(nodeRow(f.db, f.items.plumber)?.['parent_id']).toBe(f.topics.houseJobs),
  }),
]);

cells('2.3 Creating under a parent (more cells)', [
  cell('Parent trashed: createTopic goes to the Inbox (R3)', {
    other: (f) => trashNode(f.db, f.ctx, { nodeId: f.areas.boat }),
    send: (f) => ['createTopic', { areaId: f.areas.boat, title: 'Insurance' }],
    outcome: 'redirected',
    code: 'is_trashed',
    typed: ['Insurance'],
    check: (_f, _s, r) => expect(thoughtOf(r).note).toBe('A new topic for Boat.\nIt is in the trash.'),
  }),
  cell('Parent archived: createTopic goes to the Inbox (U2)', {
    other: (f) => archiveNode(f.db, f.ctx, { nodeId: f.areas.boat }),
    send: (f) => ['createTopic', { areaId: f.areas.boat, title: 'Insurance' }],
    outcome: 'redirected',
    code: 'is_archived',
    typed: ['Insurance'],
    check: (_f, _s, r) => expect(thoughtOf(r).note).toBe('A new topic for Boat.\nIt is archived.'),
  }),
  cell('resolveAsRelated, the related node trashed: the thought keeps a note', {
    other: (f) => {
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      return captureThought(f.db, f.ctx, { text: 'Varnish brush too' }).thought.id;
    },
    send: (f, thought) => ['resolveAsRelated', { thoughtId: thought, relatedNodeId: f.items.refreshVarnish, title: 'Buy a brush' }],
    outcome: 'redirected',
    code: 'is_trashed',
    typed: ['Buy a brush', 'Varnish brush too'],
    check: (f, thought) => {
      expect(getThought(f.db, thought)).toMatchObject({ status: 'inbox', note: expect.stringContaining('Typed with it: Buy a brush') as unknown });
    },
  }),
  cell('resolveAsRelated, the related node removed for good: the thought keeps a note', {
    other: (f) => {
      remove(f, f.items.refreshVarnish);
      return captureThought(f.db, f.ctx, { text: 'Varnish brush too' }).thought.id;
    },
    send: (f, thought) => ['resolveAsRelated', { thoughtId: thought, relatedNodeId: f.items.refreshVarnish, title: 'Buy a brush' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['Buy a brush'],
    check: (f, thought) => expect(getThought(f.db, thought).note).toContain('It was removed for good when the trash was emptied.'),
  }),
  cell('resolveAsRelated, the related node merged away: made beside the survivor', {
    other: (f) => {
      mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes });
      return captureThought(f.db, f.ctx, { text: 'Varnish brush too' }).thought.id;
    },
    send: (f, thought) => ['resolveAsRelated', { thoughtId: thought, relatedNodeId: f.items.refreshVarnish, title: 'Buy a brush' }],
    outcome: 'applied',
    check: (f, thought) => expect(getThought(f.db, thought).status).toBe('resolved'),
  }),
  cell('resolveAsRelated, the topic it named trashed: the thought keeps a note naming it', {
    other: (f) => {
      trashNode(f.db, f.ctx, { nodeId: f.topics.boatChandlery });
      return captureThought(f.db, f.ctx, { text: 'Varnish brush too' }).thought.id;
    },
    send: (f, thought) => ['resolveAsRelated', { thoughtId: thought, relatedNodeId: f.items.refreshVarnish, topicId: f.topics.boatChandlery, title: 'Buy a brush' }],
    outcome: 'redirected',
    code: 'is_trashed',
    typed: ['Buy a brush'],
    check: (f, thought) => expect(getThought(f.db, thought).note).toContain('In the topic it named: Boat › Chandlery'),
  }),
  cell('resolveAsRelated, the topic it named became an area: made in its General topic (U3)', {
    other: (f) => {
      const general = promoteTopic(f.db, f.ctx, { topicId: f.topics.boatChandlery }).generalTopic?.id;
      return { general, thought: captureThought(f.db, f.ctx, { text: 'Varnish brush too' }).thought.id };
    },
    send: (f, s) => ['resolveAsRelated', { thoughtId: s.thought, relatedNodeId: f.items.refreshVarnish, topicId: f.topics.boatChandlery, title: 'Buy a brush' }],
    outcome: 'redirected',
    code: 'bad_parent',
    check: (_f, s, r) => expect((r.result as { node: { parentId: string } }).node.parentId).toBe(s.general),
  }),
  cell('resolveAsNew item into a topic that became an area: its General topic (U3)', {
    other: (f) => {
      const general = promoteTopic(f.db, f.ctx, { topicId: f.topics.boatChandlery }).generalTopic?.id;
      return { general, thought: captureThought(f.db, f.ctx, { text: 'Oar strap' }).thought.id };
    },
    send: (f, s) => ['resolveAsNew', { thoughtId: s.thought, as: { kind: 'item', topicId: f.topics.boatChandlery } }],
    outcome: 'redirected',
    code: 'bad_parent',
    check: (_f, s, r) => expect((r.result as { node: { parentId: string } }).node.parentId).toBe(s.general),
  }),
  cell('doAgain, the finished item became a topic: the thought keeps a note', {
    other: (f) => {
      markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish });
      return captureThought(f.db, f.ctx, { text: 'varnish again' }).thought.id;
    },
    send: (f, thought) => ['doAgain', { nodeId: f.items.refreshVarnish, thoughtId: thought }],
    outcome: 'redirected',
    code: 'wrong_kind',
    check: (f, thought) => expect(getThought(f.db, thought)).toMatchObject({ status: 'inbox', note: 'Do again: Boat › Varnish refresh.\nIt is now a topic.' }),
  }),
  cell('doAgain, the finished item merged into an open one: the thought keeps a note', {
    other: (f) => {
      markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes });
      return captureThought(f.db, f.ctx, { text: 'varnish again' }).thought.id;
    },
    send: (f, thought) => ['doAgain', { nodeId: f.items.refreshVarnish, thoughtId: thought }],
    outcome: 'redirected',
    code: 'not_done',
    check: (f, thought) => expect(getThought(f.db, thought)).toMatchObject({ status: 'inbox', note: expect.stringContaining('It was merged into Boat › Chandlery › Fender ropes.') as unknown }),
  }),
]);

cells('2.4 Adding to a node (more cells)', [
  cell('linkRelated twice with the same label: dropped', {
    other: (f) => linkRelated(f.db, f.ctx, { nodeId: f.items.refreshVarnish, otherId: f.items.fenderRopes, label: 'same trip' }),
    send: (f) => ['linkRelated', { nodeId: f.items.refreshVarnish, otherId: f.items.fenderRopes, label: 'same trip' }],
    outcome: 'dropped',
    code: 'duplicate',
  }),
  cell('linkRelated twice with another label: the label goes to the Inbox', {
    other: (f) => linkRelated(f.db, f.ctx, { nodeId: f.items.refreshVarnish, otherId: f.items.fenderRopes, label: 'same trip' }),
    send: (f) => ['linkRelated', { nodeId: f.items.refreshVarnish, otherId: f.items.fenderRopes, label: 'both at the boatyard' }],
    outcome: 'redirected',
    code: 'duplicate',
    typed: ['both at the boatyard'],
  }),
  cell('Item became a step: addLink sends the URL and label to the Inbox', {
    other: (f) => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }),
    send: (f) => ['addLink', { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://varnish.test', label: 'Prices' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['https://varnish.test', 'Label: Prices'],
    check: (_f, _s, r) => expect(thoughtOf(r).note).toContain('It became a step of Boat › Chandlery › Upkeep.'),
  }),
  cell('Item became a step: linkRelated sends its label to the Inbox', {
    other: (f) => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }),
    send: (f) => ['linkRelated', { nodeId: f.items.refreshVarnish, otherId: f.items.plumber, label: 'same afternoon' }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['same afternoon'],
  }),
  cell('Item became a step: addAttachment records the file on an Inbox thought', {
    other: (f) => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }),
    send: (f) => ['addAttachment', { nodeId: f.items.refreshVarnish, filename: 'receipt.pdf', mime: 'application/pdf', sha256: SHA, path: 'a/receipt.pdf' }],
    outcome: 'redirected',
    code: 'not_found',
    check: (f, _s, r) =>
      expect(selectRow(f.db, `SELECT filename FROM attachments WHERE thought_id = :id`, { id: thoughtOf(r).id })?.['filename']).toBe('receipt.pdf'),
  }),
]);

cells('2.6 Promote, demote, merge (demoteArea cells)', [
  cell('demoteArea twice: the second is dropped', {
    other: (f) => demoteArea(f.db, f.ctx, { areaId: f.areas.boat, intoAreaId: f.areas.house }),
    send: (f) => ['demoteArea', { areaId: f.areas.boat, intoAreaId: f.areas.house }],
    outcome: 'dropped',
    code: 'wrong_kind',
  }),
  cell('demoteArea into an area removed for good: dropped', {
    other: (f) => remove(f, f.areas.house),
    send: (f) => ['demoteArea', { areaId: f.areas.boat, intoAreaId: f.areas.house }],
    outcome: 'dropped',
    code: 'not_found',
    check: (f) => expect(nodeRow(f.db, f.areas.boat)?.['kind']).toBe('area'),
  }),
  cell('demoteArea into an area that became a topic: dropped', {
    other: (f) => demoteArea(f.db, f.ctx, { areaId: f.areas.house, intoAreaId: f.areas.theater }),
    send: (f) => ['demoteArea', { areaId: f.areas.boat, intoAreaId: f.areas.house }],
    outcome: 'dropped',
    code: 'wrong_kind',
    check: (f) => expect(nodeRow(f.db, f.areas.boat)?.['kind']).toBe('area'),
  }),
  cell('demoteArea of an area merged away: dropped (U5)', {
    other: (f) => mergeNodes(f.db, f.ctx, { loserId: f.areas.boat, survivorId: f.areas.cookbook }),
    send: (f) => ['demoteArea', { areaId: f.areas.boat, intoAreaId: f.areas.house }],
    outcome: 'dropped',
    code: 'merged',
  }),
  cell('demoteArea after the other device added an item a step cannot hold: dropped', {
    other: (f) => createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'Registration', itemType: 'fact' }),
    send: (f) => ['demoteArea', { areaId: f.areas.boat, intoAreaId: f.areas.house }],
    outcome: 'dropped',
    code: 'not_simple',
    check: (f) => expect(nodeRow(f.db, f.areas.boat)?.['kind']).toBe('area'),
  }),
  cell('demoteArea into an archived area: applies', {
    other: (f) => archiveNode(f.db, f.ctx, { nodeId: f.areas.house }),
    send: (f) => ['demoteArea', { areaId: f.areas.boat, intoAreaId: f.areas.house }],
    outcome: 'applied',
    check: (f) => expect(nodeRow(f.db, f.areas.boat)).toMatchObject({ kind: 'topic', parent_id: f.areas.house }),
  }),
]);

cells('2.7 Steps (more cells)', [
  cell('Step became an item: restoreStep becomes restoreNode (U4)', {
    other: (f) => {
      const step = addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Buy a brush' }).id;
      trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      restoreNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      removeStep(f.db, f.ctx, { stepId: step });
      promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish });
      return step;
    },
    send: (_f, step) => ['restoreStep', { stepId: step }],
    outcome: 'redirected',
    code: 'not_found',
    check: (f, step) => expect(nodeRow(f.db, step)).toMatchObject({ kind: 'item', is_trashed: 0 }),
  }),
  cell('Step became an item: reorderStep is dropped', {
    other: (f) => {
      const step = addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Buy a brush' }).id;
      addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Strip the varnish' });
      promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish });
      return step;
    },
    send: (_f, step) => ['reorderStep', { stepId: step, place: 'start' }],
    outcome: 'dropped',
    code: 'not_found',
    check: (f, step) => expect(nodeRow(f.db, step)?.['kind']).toBe('item'),
  }),
]);

cells('2.9 Lists (more cells)', [
  cell('createList that still fails: its title goes to the Inbox', {
    other: (f) => remove(f, f.topics.boatUpkeep),
    send: (f) => ['createList', { title: 'Boat jobs', kind: 'rule', rule: { topicId: f.topics.boatUpkeep } }],
    outcome: 'redirected',
    code: 'not_found',
    typed: ['Boat jobs'],
  }),
]);

cells('2.12 Settings, shorthand, batches, undo (more cells)', [
  cell('undoBatch after the other device changed the same column: dropped (R9)', {
    other: (f) => {
      const batch = startBatch(f.db, { actor: 'user', summary: 'Rename', now: FIXTURE_NOW }).id;
      renameNode(f.db, { ...f.ctx, batchId: batch }, { nodeId: f.items.refreshVarnish, title: 'Varnish' });
      renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'Varnish, later' });
      return batch;
    },
    send: (_f, batch) => ['undoBatch', { batchId: batch }],
    outcome: 'dropped',
    code: 'undo_conflict',
    check: (f) => expect(nodeRow(f.db, f.items.refreshVarnish)?.['title']).toBe('Varnish, later'),
  }),
  cell('createArea: always applies', {
    other: none,
    send: () => ['createArea', { title: 'Garden', areaKind: 'area' }],
    outcome: 'applied',
    check: (f) => expect(selectRow(f.db, `SELECT kind FROM nodes WHERE title = 'Garden'`)?.['kind']).toBe('area'),
  }),
  cell('createPeriod: always applies', {
    other: none,
    send: () => ['createPeriod', { title: 'Winter 2026', startDate: '2026-01-01', endDate: '2026-03-31' }],
    outcome: 'applied',
    check: (f) => expect(selectRow(f.db, `SELECT 1 AS found FROM periods WHERE title = 'Winter 2026'`)).toBeDefined(),
  }),
  cell('scrubThought on a thought emptying the trash deleted, unseen by the device: applied, and the place chosen with it is erased', {
    other: (f) => {
      const thought = captureThought(f.db, f.ctx, { text: 'pin 4421' }).thought.id;
      resolveAsSame(f.db, f.ctx, { thoughtId: thought, nodeId: f.items.refreshVarnish });
      renameNode(f.db, f.ctx, { nodeId: f.items.plumber, title: 'pin 4421' });
      const base = latestEventSeq(f.db);
      remove(f, f.items.refreshVarnish);
      return { thought, base };
    },
    // Chosen before the device had seen the trash emptied.
    ctx: (_f, s) => device({ baseSeq: s.base }),
    send: (f, s) => ['scrubThought', { thoughtId: s.thought, also: [{ kind: 'node_title', id: f.items.plumber }] }],
    outcome: 'applied',
    check: (f) => {
      expect(nodeRow(f.db, f.items.plumber)?.['title']).toBe('[scrubbed]');
      expect(selectRows(f.db, `SELECT 1 FROM events WHERE instr(coalesce(before, '') || coalesce(after, ''), 'pin 4421') > 0`)).toEqual([]);
    },
  }),
  cell('scrubThought on a thought that was never there: dropped, and the place named with it is left alone', {
    other: () => ulid(),
    send: (f, thought) => ['scrubThought', { thoughtId: thought, also: [{ kind: 'node_title', id: f.items.plumber }] }],
    outcome: 'dropped',
    code: 'not_found',
    check: (f) => expect(nodeRow(f.db, f.items.plumber)?.['title']).toBe('Book the plumber'),
  }),
  cell('scrubThought whose extra target vanished: the scrub still applies', {
    other: (f) => {
      const thought = captureThought(f.db, f.ctx, { text: 'pin 4421' }).thought.id;
      const step = addStep(f.db, f.ctx, { itemId: f.items.plumber, title: 'pin 4421' }).id;
      removeStep(f.db, f.ctx, { stepId: step });
      remove(f, f.items.plumber);
      return { thought, step };
    },
    send: (_f, s) => ['scrubThought', { thoughtId: s.thought, also: [{ kind: 'step_title', id: s.step }] }],
    outcome: 'applied',
    check: (f, s) => expect(getThought(f.db, s.thought).text).toBe('[scrubbed]'),
  }),
]);
