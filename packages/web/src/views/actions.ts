import type { AreaKind, AreaState, EditNodeInput, ItemType, NodeKind, Placement, SlipDecision, WindowInput } from '@atlas/core/browser';
import { useMemo } from 'react';
import { useAtlas, useRun } from '../data/hooks.js';
import type { BatchOutcome, OperationCall, RunOptions, RunOutcome } from '../data/runtime.js';
import type { ReadStore } from '../data/store.js';
import { facadeError, toFacadeError, type FacadeError } from '../facade/client.js';
import { blockedDemotion } from './levels.js';
import { explained, othersChanged, plainError, refusalText } from './refusals.js';
import { countSlips, windowCall } from './slips.js';

/**
 * How an action made of one operation or of several ended, in one shape:
 * done, refused (a rule said no; nothing changed), or `uncertain` (no answer
 * came, so it may have applied: say so, and do not invite a blind repeat).
 */
export type ActionResult =
  | { readonly ok: true; /** The batch, when several operations ran as one. */ readonly batchId: string | null }
  | { readonly ok: false; readonly error: FacadeError; readonly uncertain: boolean };

/** One outcome or a batch's, as an `ActionResult`. A batch is done only when every operation in it was applied. */
export function actionResult(outcome: RunOutcome | BatchOutcome): ActionResult {
  if ('outcomes' in outcome) {
    const unsure = outcome.outcomes.find((one) => !one.ok && one.uncertain);
    const failed = unsure ?? outcome.outcomes.find((one) => !one.ok);
    if (failed !== undefined && !failed.ok) return { ok: false, error: failed.error, uncertain: failed.uncertain };
    return { ok: true, batchId: outcome.batchId };
  }
  if (outcome.ok) return { ok: true, batchId: null };
  return { ok: false, error: outcome.error, uncertain: 'uncertain' in outcome ? outcome.uncertain : false };
}

/** A batch that put several things on Do next, and which of them it did put there. */
export type ManyToDoNext = BatchOutcome & {
  /** Now on Do next because of this. Take them out of the selection. */
  readonly added: readonly string[];
  /** Not added: refused, or it is not known. They stay selected. */
  readonly notAdded: readonly string[];
};

/** Which were added, and refusals that also say how many others were: "Do next is full. Finish or remove one first. The other 2 were changed." */
function manyToDoNext(nodeIds: readonly string[], outcome: BatchOutcome): ManyToDoNext {
  if (!outcome.ok) return { ...outcome, added: [], notAdded: nodeIds };
  const added = nodeIds.filter((_, at) => outcome.outcomes[at]?.ok === true);
  const outcomes = outcome.outcomes.map((one) =>
    one.ok || one.uncertain ? one : { ...one, error: plainError(one.error.code, refusalText(one.error) + othersChanged(added.length), one.error.details) },
  );
  return { ...outcome, outcomes, added, notAdded: nodeIds.filter((id) => !added.includes(id)) };
}

/** For an action that makes something from a form: the id `useFormDraft(…).submit` gives, so that trying again never makes a second one. */
export type MakeOptions = Pick<RunOptions, 'opId'>;

/** What "Edit details" changes at once. Leave out what did not change. */
export interface DetailsEdit {
  readonly nodeId: string;
  readonly title?: string;
  /** The notes. Null or an empty text clears them. */
  readonly notes?: string | null;
  /** The type's fields, by name. Only the names given change; null removes one. */
  readonly fields?: Readonly<Record<string, unknown>>;
}

/**
 * What can be done to a node, from any view. Each is one core operation (or
 * one batch of them, for several nodes at once), and resolves with its
 * result or the refusal. Nothing is checked here, with one
 * exception: the screens never make checklist steps, so a topic or an
 * area that still holds items is not made into an item or a topic from
 * here (`demote`).
 */
export interface NodeActions {
  finish(nodeId: string): Promise<RunOutcome<'markDone'>>;
  reopen(nodeId: string): Promise<RunOutcome<'reopen'>>;
  /** Finishes an open thing; reopens a finished one. */
  toggleDone(row: { readonly id: string; readonly done: boolean }): Promise<RunOutcome<'markDone'> | RunOutcome<'reopen'>>;
  /** Records that a routine was done once: now, or on the date given (`YYYY-MM-DD`, in the user's time zone, today at the latest). */
  logRoutine(itemId: string, on?: string): Promise<RunOutcome<'logRoutine'>>;
  /** Marks it waiting, with whom or what it waits on. */
  setWaiting(nodeId: string, waitingOn?: string): Promise<RunOutcome<'setWaiting'>>;
  /** Ends the waiting: it is open again, and the note of whom it waited on goes. */
  clearWaiting(nodeId: string): Promise<RunOutcome<'reopen'>>;
  /** "You finished this. Do it again?" Makes a new open occurrence. */
  doAgain(nodeId: string): Promise<RunOutcome<'doAgain'>>;

  addToDoNext(nodeId: string, place?: Placement): Promise<RunOutcome<'addToDoNext'>>;
  removeFromDoNext(nodeId: string): Promise<RunOutcome<'removeFromDoNext'>>;

  /**
   * Gives a node a window, or with null takes it away. The one way anything
   * is scheduled: when the node has slipped, this answers the slip and it is
   * counted (`slips.ts`). `setWindow`, `setSingleDate`, and `clearWindow` are
   * this action with its second argument filled in.
   */
  schedule(nodeId: string, window: WindowInput | null): Promise<ActionResult>;
  setWindow(nodeId: string, window: WindowInput): Promise<ActionResult>;
  /** "Or a single date": the window becomes that one day. */
  setSingleDate(nodeId: string, date: string): Promise<ActionResult>;
  clearWindow(nodeId: string): Promise<ActionResult>;
  /** The window becomes the `days` days (1 to 3,660) that end the day before `anchorId`'s date, and moves with it. The same as `schedule` with `{ kind: 'relative', nodeId: anchorId, days }`. */
  scheduleBefore(nodeId: string, anchorId: string, days: number): Promise<ActionResult>;
  /** Null clears the deadline. The deadline is separate from the window. */
  setDeadline(nodeId: string, deadline: string | null): Promise<RunOutcome<'setDeadline'>>;
  /** The one decision a slipped item asks for: do now, a new window, someday, or archive. */
  resolveSlip(nodeId: string, decision: SlipDecision): Promise<RunOutcome<'resolveSlip'>>;

  rename(nodeId: string, title: string): Promise<RunOutcome<'renameNode'>>;
  edit(input: EditNodeInput): Promise<RunOutcome<'editNode'>>;
  /** The name, the notes, and the type's fields together: one operation, or one batch when the name changed too. */
  editDetails(edit: DetailsEdit): Promise<ActionResult>;
  changeType(itemId: string, itemType: ItemType): Promise<RunOutcome<'changeItemType'>>;
  setAreaState(areaId: string, areaState: AreaState): Promise<RunOutcome<'setAreaState'>>;
  /** Changes an area's kind. */
  setAreaKind(areaId: string, areaKind: AreaKind): Promise<RunOutcome<'editNode'>>;
  setProject(topicId: string, isProject: boolean): Promise<RunOutcome<'setProject'>>;
  /**
   * The "AI agents can read" switch, the other way round: true hides the
   * node, and everything inside it, from agents. False goes back to what its
   * parent allows.
   */
  setPrivate(nodeId: string, isPrivate: boolean): Promise<RunOutcome<'editNode'>>;

  createArea(input: { title: string; areaKind: AreaKind; areaState?: AreaState; starterTopics?: boolean }): Promise<RunOutcome<'createArea'>>;
  /** The New area form: a name, a state, and a kind. The area starts with its kind's topics (`AreasData.newArea` previews them). */
  newArea(input: { title: string; state: AreaState; kind: AreaKind }, options?: MakeOptions): Promise<RunOutcome<'createArea'>>;
  createTopic(areaId: string, title: string, extra?: { isProject?: boolean; defaultType?: ItemType } & MakeOptions): Promise<RunOutcome<'createTopic'>>;
  createItem(topicId: string, title: string, extra?: { itemType?: ItemType; place?: Placement }): Promise<RunOutcome<'createItem'>>;

  /** An item to another topic, or a topic to another area. */
  move(nodeId: string, parentId: string, place?: Placement): Promise<RunOutcome<'moveNode'>>;
  reorder(nodeId: string, place: Placement): Promise<RunOutcome<'reorderNode'>>;
  /** An item becomes a topic; a topic becomes an area. */
  promote(node: { readonly id: string; readonly kind: NodeKind }): Promise<RunOutcome<'promoteItem'> | RunOutcome<'promoteTopic'> | null>;
  /**
   * A topic becomes an item of the topic `intoId`; an area becomes a topic
   * of the area `intoId`. Left out, core puts it back where it was promoted
   * from.
   *
   * A topic that still holds items is not made into an item from the
   * screens, and neither is an area whose topics would have to become items
   * while they hold any: core would turn those items into checklist steps,
   * which the screens never show. The action then resolves with the refusal
   * `items_must_move`, naming the first item to move out, and core is not
   * called. (An area with exactly one topic folds that topic into itself and
   * keeps its items as items, so that goes through.)
   */
  demote(node: { readonly id: string; readonly kind: NodeKind }, intoId?: string): Promise<RunOutcome<'demoteTopic'> | RunOutcome<'demoteArea'> | null>;
  /** Two things that turned out to be the same: `loserId` goes, `survivorId` stays. */
  merge(loserId: string, survivorId: string): Promise<RunOutcome<'mergeNodes'>>;

  /** Archives it. When it has slipped, this answers the slip and it is counted, as `schedule` does. */
  archive(nodeId: string): Promise<ActionResult>;
  /** Out of the trash if it is there, else out of the archive. */
  restore(nodeId: string): Promise<RunOutcome<'restoreNode'>>;
  /** Delete: to the trash, with everything inside it. */
  trash(nodeId: string): Promise<RunOutcome<'trashNode'>>;

  // Several nodes at once: one batch, undone with one action.
  /** `archive` for each: a slip among them is counted. */
  archiveMany(nodeIds: readonly string[]): Promise<BatchOutcome>;
  trashMany(nodeIds: readonly string[]): Promise<BatchOutcome>;
  /** `schedule` for each: a slip among them is counted. */
  scheduleMany(nodeIds: readonly string[], window: WindowInput): Promise<BatchOutcome>;
  moveMany(nodeIds: readonly string[], parentId: string): Promise<BatchOutcome>;
  /** One batch, in order. When Do next fills up part way, the ones before that are added and the rest refused; the result says which. */
  addManyToDoNext(nodeIds: readonly string[]): Promise<ManyToDoNext>;
  /** "Make a list" from a selection: one operation, undone with one action. */
  makeList(title: string, nodeIds: readonly string[], areaId?: string, options?: MakeOptions): Promise<RunOutcome<'createList'>>;
}

const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? '' : 's'}`;

/** The refusal `demote` gives without calling core. */
export const ITEMS_MUST_MOVE = 'items_must_move';

async function demoteCheck(reads: ReadStore, node: { readonly id: string; readonly kind: NodeKind }): Promise<FacadeError | null> {
  try {
    const trash = await reads.load('listTrash');
    if (node.kind === 'topic') {
      const detail = await reads.load('getNode', { nodeId: node.id });
      const blocked = blockedDemotion({ kind: 'topic', id: detail.node.id, title: detail.node.title, items: detail.children, trashed: trash });
      return blocked === null ? null : facadeError(ITEMS_MUST_MOVE, blocked.message, { nodeId: node.id, childId: blocked.item.id });
    }
    const tree = await reads.load('getAreaTree', { areaId: node.id });
    const blocked = blockedDemotion({ kind: 'area', title: tree.area.title, tree, trashed: trash });
    return blocked === null ? null : facadeError(ITEMS_MUST_MOVE, blocked.message, { nodeId: node.id, childId: blocked.item.id });
  } catch (error) {
    // What it holds could not be read, so it is not known to be safe: nothing runs.
    return toFacadeError(error);
  }
}

export function useNodeActions(): NodeActions {
  const { run, runCall, runBatch } = useRun();
  const { reads } = useAtlas();
  return useMemo((): NodeActions => {
    const many = (summary: string, nodeIds: readonly string[], call: (nodeId: string) => OperationCall): Promise<BatchOutcome> =>
      runBatch(summary, nodeIds.map(call));
    // The one way a window changes and a thing is archived, so a slip is counted whichever control answered it.
    const settle = async (call: OperationCall): Promise<ActionResult> => {
      let calls: OperationCall[];
      try {
        calls = await countSlips(reads, [call]);
      } catch (error) {
        return { ok: false, error: toFacadeError(error), uncertain: false };
      }
      const [only] = calls;
      return actionResult(explained(calls.length === 1 && only !== undefined ? await runCall(only) : await runBatch('Clear a slipped window', calls), call.name === 'setWindow' && call.input.window.kind === 'relative' ? 'scheduleBefore' : 'schedule'));
    };
    const settleMany = async (summary: string, calls: readonly OperationCall[]): Promise<BatchOutcome> => {
      try {
        return explained(await runBatch(summary, await countSlips(reads, calls)), 'schedule');
      } catch (error) {
        return { ok: false, error: toFacadeError(error) };
      }
    };
    const schedule = (nodeId: string, window: WindowInput | null): Promise<ActionResult> => settle(windowCall(nodeId, window));
    return {
      finish: (nodeId) => run('markDone', { nodeId }),
      reopen: (nodeId) => run('reopen', { nodeId }),
      toggleDone: (row) => (row.done ? run('reopen', { nodeId: row.id }) : run('markDone', { nodeId: row.id })),
      // `doneOn` counts. `doneAt` is for a server that does not know it yet.
      logRoutine: async (itemId, on) => explained(await run('logRoutine', { itemId, ...(on !== undefined ? { doneOn: on, doneAt: `${on}T12:00:00.000Z` } : {}) }), 'logRoutine'),
      setWaiting: (nodeId, waitingOn) => run('setWaiting', { nodeId, ...(waitingOn !== undefined && waitingOn.trim() !== '' ? { waitingOn } : {}) }),
      clearWaiting: (nodeId) => run('reopen', { nodeId }),
      doAgain: (nodeId) => run('doAgain', { nodeId }),

      addToDoNext: (nodeId, place) => run('addToDoNext', { nodeId, ...(place !== undefined ? { place } : {}) }),
      removeFromDoNext: (nodeId) => run('removeFromDoNext', { nodeId }),

      schedule,
      setWindow: schedule,
      setSingleDate: (nodeId, date) => schedule(nodeId, { kind: 'day', date }),
      clearWindow: (nodeId) => schedule(nodeId, null),
      scheduleBefore: (nodeId, anchorId, days) => schedule(nodeId, { kind: 'relative', nodeId: anchorId, days }),
      setDeadline: (nodeId, deadline) => run('setDeadline', { nodeId, deadline }),
      resolveSlip: (nodeId, decision) => run('resolveSlip', { nodeId, decision }),

      rename: (nodeId, title) => run('renameNode', { nodeId, title }),
      edit: (input) => run('editNode', input),
      editDetails: async (edit) => {
        const calls: OperationCall[] = [];
        if (edit.title !== undefined) calls.push({ name: 'renameNode', input: { nodeId: edit.nodeId, title: edit.title } });
        if (edit.notes !== undefined || edit.fields !== undefined) {
          calls.push({
            name: 'editNode',
            input: {
              nodeId: edit.nodeId,
              ...(edit.notes !== undefined ? { body: edit.notes } : {}),
              ...(edit.fields !== undefined ? { fields: { ...edit.fields } } : {}),
            },
          });
        }
        const [only] = calls;
        if (only === undefined) return { ok: true, batchId: null };
        return actionResult(calls.length === 1 ? await runCall(only) : await runBatch('Edit details', calls));
      },
      changeType: (itemId, itemType) => run('changeItemType', { itemId, itemType }),
      setAreaState: (areaId, areaState) => run('setAreaState', { areaId, areaState }),
      setAreaKind: (areaId, areaKind) => run('editNode', { nodeId: areaId, areaKind }),
      setProject: (topicId, isProject) => run('setProject', { topicId, isProject }),
      setPrivate: (nodeId, isPrivate) => run('editNode', { nodeId, privacy: isPrivate ? 'none' : null }),

      createArea: (input) => run('createArea', input),
      newArea: (input, options) => run('createArea', { title: input.title, areaKind: input.kind, areaState: input.state, starterTopics: true }, options),
      createTopic: (areaId, title, { opId, ...extra } = {}) => run('createTopic', { areaId, title, ...extra }, opId === undefined ? {} : { opId }),
      createItem: (topicId, title, extra = {}) => run('createItem', { topicId, title, ...extra }),

      move: (nodeId, parentId, place) => run('moveNode', { nodeId, parentId, ...(place !== undefined ? { place } : {}) }),
      reorder: (nodeId, place) => run('reorderNode', { nodeId, place }),
      promote: (node) =>
        node.kind === 'item'
          ? run('promoteItem', { itemId: node.id })
          : node.kind === 'topic'
            ? run('promoteTopic', { topicId: node.id })
            : Promise.resolve(null),
      demote: async (node, intoId) => {
        if (node.kind === 'item') return null;
        const blocked = await demoteCheck(reads, node);
        if (blocked !== null) return { ok: false, error: blocked, opId: '', uncertain: false };
        return node.kind === 'topic'
          ? run('demoteTopic', { topicId: node.id, ...(intoId !== undefined ? { intoTopicId: intoId } : {}) })
          : run('demoteArea', { areaId: node.id, ...(intoId !== undefined ? { intoAreaId: intoId } : {}) });
      },
      merge: (loserId, survivorId) => run('mergeNodes', { loserId, survivorId }),

      archive: (nodeId) => settle({ name: 'archiveNode', input: { nodeId } }),
      restore: (nodeId) => run('restoreNode', { nodeId }),
      trash: (nodeId) => run('trashNode', { nodeId }),

      archiveMany: (nodeIds) => settleMany(`Archive ${plural(nodeIds.length, 'thing')}`, nodeIds.map((nodeId) => ({ name: 'archiveNode', input: { nodeId } }))),
      trashMany: (nodeIds) => many(`Move ${plural(nodeIds.length, 'thing')} to the trash`, nodeIds, (nodeId) => ({ name: 'trashNode', input: { nodeId } })),
      scheduleMany: (nodeIds, window) => settleMany(`Schedule ${plural(nodeIds.length, 'thing')}`, nodeIds.map((nodeId) => windowCall(nodeId, window))),
      moveMany: (nodeIds, parentId) => many(`Move ${plural(nodeIds.length, 'thing')}`, nodeIds, (nodeId) => ({ name: 'moveNode', input: { nodeId, parentId } })),
      addManyToDoNext: async (nodeIds) =>
        manyToDoNext(nodeIds, await many(`Add ${plural(nodeIds.length, 'thing')} to Do next`, nodeIds, (nodeId) => ({ name: 'addToDoNext', input: { nodeId } }))),
      makeList: (title, nodeIds, areaId, options) => run('createList', { title, nodeIds: [...nodeIds], ...(areaId !== undefined ? { areaId } : {}) }, options),
    };
  }, [run, runCall, runBatch, reads]);
}
