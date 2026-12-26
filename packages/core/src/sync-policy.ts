import {
  captureRedirectIn,
  fileUnderStepIn,
  noteThoughtIn,
  partAgainIn,
  resolveAgainIn,
  type InboxRedirect,
  type KeptNote,
  type SecondResolution,
} from './capture.js';
import { RuleError, type RuleErrorCode } from './errors.js';
import { TRASHED_THOUGHT, getRow, mutate, parseInput, selectRow, updateRow, type AtlasDb, type Tx } from './events.js';
import { currentOperationName, isOperationName, operationRefs, operations, runOperation, type OperationName } from './operations.js';
import type { VisibilityRefs } from './privacy.js';
import { canViewThought, contextViewer, isUserActor, refuseUnsafeFieldKeys } from './rows.js';
import { scrubbedUnseen, type ScrubbedPlace } from './scrub.js';
import { asAskedOf, resolved, type AsAsked } from './sync-asked.js';
import { generalTopicFor, nodeState, ownReadable, placeOf, refsReadable, standInThought, stepState, type Target } from './sync-places.js';
import { asReplay, SYNC_REPLAY } from './sync-replay.js';
import { laterNote, placeNote, SOMETHING_GONE, type PlaceWords } from './sync-notes.js';
import type { Seen } from './sync-seen.js';
import { unseenEvents } from './sync-seen.js';
import { editedPlaces, typedText, type ParsedInput, type TypedText } from './sync-text.js';
import { resolveSlipAgainIn } from './time.js';
import { contextSchema, type ItemType, type OperationContext, type Privacy, type Thought, type Viewer } from './types.js';

/**
 * The conflict policy: how the server applies an operation a device sent,
 * under the rules in docs/sync-operations.md.
 *
 * `applyForSync` first runs the operation as sent, through `runOperation`,
 * as a replay from a device (`sync-replay.ts`): on that path an edit reaches
 * the trash (U1), Do next takes an addition over its limit (R7), a missing
 * neighbor to place next to falls back to the end (U8), a carry or a new list
 * takes what is still there (2.10, U12), a thought in the trash is filed and
 * leaves it (R5), and a new node under something archived is refused so it
 * can go to the Inbox (U2). When core still refuses it, the policy looks up
 * the rule for that operation and what happened to its target, in the table
 * `RULES` below, which follows section 2 of the document: a redirect (a
 * changed form of the operation), the typed text to the Inbox with a note, or
 * a drop. A refusal no rule names falls to the safe default: typed text to the
 * Inbox, the rest dropped.
 *
 * Every write for one operation runs in one transaction under the
 * operation's own id, so the device can match it, and the plain attempt that
 * was refused left nothing behind.
 *
 * An agent's operation goes through the same policy with the agent's rights.
 * A refusal for privacy (`not_found` for an agent, `private`, `forbidden`) is
 * never answered by a redirect: the operation is dropped, and any text it
 * carried goes to the Inbox as the agent's own thought, with a note that
 * names nothing.
 *
 * A thought the policy writes or notes is private (`none`) unless agents
 * could read everything the operation names, and its input did not ask for
 * privacy itself. Its note is the policy's own wording, never a refusal's
 * message, and names a place only on a thought at least as private as that
 * place; `note_about` records which node or step the note names.
 *
 * "No typed text is lost" has one exception: text aimed at a place a scrub
 * erased, sent by a device that had not seen the scrub, is dropped, since
 * the device's stale copy may be the very text the scrub removed
 * (`staleAfterScrub`).
 *
 * Four rules depend on what the sending device had seen, which it says with
 * each operation (`baseSeq` in the context, see `sync-seen.ts`): that one,
 * the order of a node that changed level, what emptying the trash may
 * delete (`emptyTrash`), and a list made global after it was put away
 * (`putAwayUnseen`). None of them reads a device's clock. An operation
 * that says nothing is treated as having seen nothing, which is the
 * cautious reading for the first two.
 */

export type SyncOutcome = 'applied' | 'redirected' | 'dropped';

export interface SyncResult {
  readonly outcome: SyncOutcome;
  /** The refusal that led to the redirect or the drop. `merged` when the target was merged away (U5). */
  readonly code?: string;
  /** What the operation, or the redirect that stood in for it, returned. */
  readonly result?: unknown;
}

// ------------------------------------------------------------------ rules

/** What an operation was meant to make or change, and where, for the note in the Inbox (section 4.3). */
type Aim = AimDetails & (
  /** "A new item (task) for", "A new title for": the address follows. The words are listed where notes are read back (`sync-notes.ts`). */
  | { readonly what: PlaceWords; readonly target: NodeOrStep }
  | { readonly what: string; readonly target: Exclude<Target, NodeOrStep> | null }
);

type NodeOrStep = Extract<Target, { node: string } | { step: string }>;

interface AimDetails {
  /** Said after the address, such as ", as a step". */
  readonly after?: string;
  /** More of the policy's own words for the note. They name no place. */
  readonly details?: readonly string[];
  /** A resolution: the thought it names stays in the Inbox and takes the note. */
  readonly thoughtId?: string;
  /** A file: recorded on the Inbox thought instead. */
  readonly attachment?: { readonly filename: string; readonly mime: string; readonly sha256: string; readonly path: string };
  /** A related item: the topic it named besides the target, or null. The note names it, and `note_about` takes the more private. */
  readonly topicId?: string | null;
}

type Decision =
  /** Nothing is applied. The device takes the server's state. */
  | { readonly kind: 'drop' }
  /** The safe default: typed text to the Inbox with a note, or dropped when there is none. `also` runs in the same transaction. */
  | { readonly kind: 'inbox'; readonly also?: Also }
  /** Another operation in its place, through the registry, with the same rights. */
  | { readonly kind: 'redirect'; readonly name: OperationName; readonly input: unknown }
  /** A changed form that no single operation expresses, in one transaction. */
  | { readonly kind: 'custom'; readonly op: string; readonly run: (tx: Tx) => unknown }
  /** The operation as sent, outside the batch it named, which was undone or is not this writer's. */
  | { readonly kind: 'unbatched' };

/** A change the policy makes beside the note: tightening privacy on what a privacy edit was aimed at. */
interface Also {
  readonly op: string;
  readonly run: (tx: Tx) => void;
}

/** What the policy knows when the plain operation was refused. */
interface Conflict<N extends OperationName> {
  readonly db: AtlasDb;
  readonly ctx: OperationContext;
  readonly input: ParsedInput<N>;
  readonly error: RuleError;
  /** The note the safe default would write, for a redirect that keeps typed text in a note. */
  readonly kept: () => KeptNote;
}

/** U5: what to do when an id the operation acts on was merged away on the other device. */
type MergedRule = 'drop' | 'inbox';

interface Rule<N extends OperationName> {
  readonly aim: (input: ParsedInput<N>) => Aim;
  /** Checked before the operation runs, for a conflict core would not refuse or would refuse too late. */
  readonly before?: (c: Pre<N>) => Early | null;
  /**
   * The id the operation changes, and how a merge of it is treated (U5):
   * structural changes are dropped, text edits go to the Inbox. Ids not named
   * here follow the merge, as core does: additions, status, destinations.
   */
  readonly merged?: (input: ParsedInput<N>) => { readonly id: string; readonly rule: MergedRule } | null;
  /** The target is already in the state the operation asked for; checked on the target, not the code. */
  readonly already?: (c: Conflict<N>) => boolean;
  /** The cells with a rule of their own. Undefined falls to the safe default. */
  readonly refused?: (c: Conflict<N>) => Decision | undefined;
}

type Rules = { readonly [N in OperationName]: Rule<N> };

/** What a check before the run decided, and the code the device is told. */
interface Early {
  readonly code: string;
  readonly decision: Decision;
}

interface Pre<N extends OperationName> {
  readonly db: AtlasDb;
  readonly ctx: OperationContext;
  readonly input: ParsedInput<N>;
}

const drop: Decision = { kind: 'drop' };
const node = (id: string): { readonly node: string } => ({ node: id });
const redirect = <N extends OperationName>(name: N, input: ParsedInput<N> | Record<string, unknown>): Decision => ({
  kind: 'redirect',
  name,
  input,
});
const structural = (id: string): { id: string; rule: MergedRule } => ({ id, rule: 'drop' });

function thoughtStatus(db: AtlasDb, id: string): string | null {
  const row = getRow(db, 'thoughts', { id });
  return typeof row?.['status'] === 'string' ? row['status'] : null;
}

/** The node as it stands, or null when it is no longer a node (merged away counts as a node here). */
function current(db: AtlasDb, id: string) {
  const state = nodeState(db, id);
  return state.kind === 'node' || state.kind === 'merged' ? state.node : null;
}

/** U4: the item became a step; its id is the step's id. */
function becameStep(db: AtlasDb, id: string): boolean {
  return nodeState(db, id).kind === 'step';
}

/** U4, the reverse: the step's item became a topic, so the step is now an item with the same id. */
function becameItem(db: AtlasDb, id: string): boolean {
  return stepState(db, id).kind === 'node';
}

/** A trashing that meets a thought the other device filed or trashed first. */
function resolvedFirst(c: Conflict<OperationName>, thoughtId: string): boolean {
  return c.error.code === 'thought_resolved' && thoughtStatus(c.db, thoughtId) !== 'inbox';
}

/**
 * A filing that meets a thought the other device filed first. One in the trash
 * was not filed: core files it on this path and takes it out (R5).
 */
function filedFirst(c: Conflict<OperationName>, thoughtId: string): boolean {
  return resolvedFirst(c, thoughtId) && thoughtStatus(c.db, thoughtId) !== TRASHED_THOUGHT;
}

/** U3: a new or moved item aimed at a topic that became an area goes to its General topic, when there is one. */
function intoGeneral(c: Conflict<OperationName>, topicId: string, redirectTo: (generalId: string) => Decision): Decision | undefined {
  const generalId = generalTopicFor(c.db, topicId);
  return generalId === null ? undefined : redirectTo(generalId);
}

function second(resolution: SecondResolution): Decision {
  return { kind: 'custom', op: 'thought.resolve.again', run: (tx) => resolveAgainIn(tx, resolution) };
}

/**
 * U4: a thought aimed at an item that became a step is filed under the item
 * holding it, with `step_id` set. A title typed for a step of its own goes in
 * the thought's note.
 */
function fileUnderStep(thoughtId: string, stepId: string, keep?: KeptNote): Decision {
  return { kind: 'custom', op: 'thought.resolve.part', run: (tx) => fileUnderStepIn(tx, thoughtId, stepId, keep) };
}

/** The item that holds a step. */
function itemOfStep(db: AtlasDb, stepId: string): string | null {
  const state = stepState(db, stepId);
  return state.kind === 'step' ? state.step.itemId : null;
}

/** Makes a node private, for a privacy edit that follows a merge or a level change. */
function tighten(nodeId: string): Also {
  return { op: 'node.edit', run: (tx) => void updateRow(tx, 'nodes', { id: nodeId }, { privacy: 'none' }) };
}

/**
 * A privacy edit aimed at a node that is now another (a merge survivor, the
 * item holding what became a step): making it private follows to that node;
 * making it public is dropped. Only the user sets privacy.
 */
function privacyFollow(ctx: OperationContext, privacy: Privacy | null | undefined, nowId: string | null): Also | undefined {
  return privacy === 'none' && nowId !== null && isUserActor(ctx.actor) ? tighten(nowId) : undefined;
}

/** What `editNode` carries beside privacy: text for the Inbox, or settings that apply to the node itself. */
function editCarriesText(input: ParsedInput<'editNode'>): boolean {
  return input.body !== undefined || input.fields !== undefined;
}

/** What the device that sent the operation had seen. One that does not say is taken to have seen nothing. */
function seenBy(ctx: OperationContext): Seen {
  return { base: ctx.baseSeq ?? 0, deviceId: ctx.deviceId ?? null };
}

/**
 * Whether the node changed level (item to topic, topic to item or area, and
 * back) in a change the sending device had not seen. Decided by where the
 * change sits in the log against the device's base, so a device whose clock
 * is wrong is judged the same as any other.
 */
function levelChangedUnseen(db: AtlasDb, id: string, seen: Seen): boolean {
  const unseen = unseenEvents(db, seen);
  return (
    selectRow(
      db,
      `SELECT 1 AS found FROM events e WHERE e.entity = 'nodes' AND e.entity_id = :id AND e.before IS NOT NULL AND e.after IS NOT NULL
         AND json_extract(e.before, '$.kind') IS NOT json_extract(e.after, '$.kind') AND ${unseen.sql} LIMIT 1`,
      { id, ...unseen.params },
    ) !== undefined
  );
}

/** Whether the list is marked hidden from agents by a change the sending device had not seen (`movePinnedLists`). */
function putAwayUnseen(db: AtlasDb, listId: string, seen: Seen): boolean {
  if (getRow(db, 'lists', { id: listId })?.['hidden_from_agents'] !== 1) return false;
  const unseen = unseenEvents(db, seen);
  return (
    selectRow(
      db,
      `SELECT 1 AS found FROM events e WHERE e.entity = 'lists' AND e.entity_id = :id AND e.before IS NOT NULL AND e.after IS NOT NULL
         AND json_extract(e.after, '$.hidden_from_agents') = 1 AND json_extract(e.before, '$.hidden_from_agents') IS NOT 1
         AND ${unseen.sql} LIMIT 1`,
      { id: listId, ...unseen.params },
    ) !== undefined
  );
}

const itemWhat = (itemType: ItemType | undefined): PlaceWords => (itemType === undefined ? 'A new item for' : `A new item (${itemType}) for`);

/**
 * The table, in the order of section 2 of docs/sync-operations.md's
 * operation list. Each entry says what the operation was meant to do (for
 * the note), which of its ids a merge on the other device stops (U5), which
 * refusals mean "already done" (section 4.8), and its own cells. Everything else an
 * operation meets is the safe default.
 */
const RULES: Rules = {
  // ---------------------------------------------------------- Capture (2.8)
  captureThought: {
    aim: () => ({ what: 'A thought', target: null }),
    // A capture into a batch undone on the other device is still a capture: it is kept, outside the batch, as sent.
    refused: (c) => (batchRefusal(c.ctx, c.error) ? { kind: 'unbatched' } : undefined),
  },
  editThought: {
    // A thought deleted with what it was filed under (emptying the trash) leaves its new wording to the safe default.
    aim: (input) => ({ what: 'A new wording for a thought', target: { thought: input.thoughtId } }),
  },
  resolveAsSame: {
    aim: (input) => ({ what: 'Same as', target: node(input.nodeId), thoughtId: input.thoughtId }),
    // U6: one thought is one repeat, already counted where the first resolution put it.
    already: (c) => filedFirst(c, c.input.thoughtId),
    refused: (c) => (becameStep(c.db, c.input.nodeId) ? fileUnderStep(c.input.thoughtId, c.input.nodeId) : undefined),
  },
  resolveAsPart: {
    aim: (input) => ({ what: 'Part of', target: node(input.nodeId), after: `, as a ${input.as}`, thoughtId: input.thoughtId }),
    refused: (c) => {
      const { input } = c;
      // U6: a second resolution as part keeps its step or note, and leaves the thought as the first left it.
      if (filedFirst(c, input.thoughtId)) return { kind: 'custom', op: 'thought.resolve.part', run: (tx) => partAgainIn(tx, input) };
      if (becameStep(c.db, input.nodeId)) return fileUnderStep(input.thoughtId, input.nodeId, input.title !== undefined ? c.kept() : undefined);
      // U4: a step for an item that became a topic is a new item in that topic, as its old steps became.
      const now = current(c.db, input.nodeId);
      if (c.error.code === 'wrong_kind' && input.as === 'step' && now?.kind === 'topic') {
        return redirect('resolveAsNew', {
          thoughtId: input.thoughtId,
          as: { kind: 'item', topicId: now.id, ...(input.title !== undefined ? { title: input.title } : {}) },
        });
      }
      return undefined;
    },
  },
  resolveAsRelated: {
    aim: (input) => ({
      what: 'A new item related to',
      target: node(input.relatedNodeId),
      thoughtId: input.thoughtId,
      topicId: input.topicId ?? null,
    }),
    refused: (c) => {
      const { input } = c;
      // R5: the first resolution stands; the item this one made is kept and marked as a possible duplicate.
      if (filedFirst(c, input.thoughtId)) return second({ name: 'resolveAsRelated', input });
      const topicId = input.topicId ?? current(c.db, input.relatedNodeId)?.topicId ?? input.relatedNodeId;
      if (input.topicId !== undefined || c.error.code === 'bad_parent') {
        return intoGeneral(c, topicId, (generalId) => redirect('resolveAsRelated', { ...input, topicId: generalId }));
      }
      return undefined;
    },
  },
  resolveAsNew: {
    aim: (input) => {
      const as = input.as;
      if (as.kind === 'item') return { what: itemWhat(as.itemType), target: node(as.topicId), thoughtId: input.thoughtId };
      if (as.kind === 'topic') {
        return { what: as.isProject === true ? 'A new project topic for' : 'A new topic for', target: node(as.areaId), thoughtId: input.thoughtId };
      }
      return { what: 'A new area', target: null, thoughtId: input.thoughtId };
    },
    refused: (c) => {
      const { input } = c;
      if (filedFirst(c, input.thoughtId)) return second({ name: 'resolveAsNew', input });
      // U3: an item aimed at a topic that became an area goes to its General topic.
      const as = input.as;
      if (as.kind === 'item') return intoGeneral(c, as.topicId, (generalId) => redirect('resolveAsNew', { ...input, as: { ...as, topicId: generalId } }));
      // U3: a topic aimed at an area that became a topic goes to the Inbox, which the safe default does.
      return undefined;
    },
  },
  trashThought: {
    aim: (input) => ({ what: 'Move a thought to the trash', target: { thought: input.thoughtId } }),
    already: (c) => resolvedFirst(c, c.input.thoughtId),
  },
  setThoughtPrivacy: { aim: (input) => ({ what: 'Privacy for a thought', target: { thought: input.thoughtId } }) },
  returnThoughtToInbox: {
    aim: (input) => ({ what: 'Back to the Inbox', target: { thought: input.thoughtId } }),
    already: (c) => thoughtStatus(c.db, c.input.thoughtId) === 'inbox',
  },
  scrubThought: { aim: (input) => ({ what: 'Scrub a thought', target: { thought: input.thoughtId } }) },
  doAgain: {
    aim: (input) => ({
      what: 'Do again:',
      target: node(input.nodeId),
      ...(input.thoughtId !== undefined ? { thoughtId: input.thoughtId } : {}),
    }),
    refused: (c) => {
      const { input } = c;
      if (input.thoughtId !== undefined && filedFirst(c, input.thoughtId)) return second({ name: 'doAgain', input });
      return undefined;
    },
  },

  // --------------------------------------------- Tree (2.1 to 2.3, 2.5, 2.6)
  createArea: { aim: () => ({ what: 'A new area', target: null }) },
  createTopic: {
    // U3: a topic aimed at an area that became a topic goes to the Inbox, which the safe default does.
    aim: (input) => ({
      what: input.isProject ? 'A new project topic for' : 'A new topic for',
      target: node(input.areaId),
      details: input.defaultType === undefined ? [] : [`Default type: ${input.defaultType}`],
    }),
  },
  createItem: {
    aim: (input) => ({ what: itemWhat(input.itemType), target: node(input.topicId) }),
    refused: (c) => intoGeneral(c, c.input.topicId, (generalId) => redirect('createItem', { ...c.input, topicId: generalId })),
  },
  renameNode: {
    aim: (input) => ({ what: 'A new title for', target: node(input.nodeId) }),
    merged: (input) => ({ id: input.nodeId, rule: 'inbox' }),
    // U4: a node that became a step is renamed as a step.
    refused: (c) => (becameStep(c.db, c.input.nodeId) ? redirect('editStep', { stepId: c.input.nodeId, title: c.input.title }) : undefined),
  },
  editNode: {
    aim: (input) => ({
      what: typeof input.body === 'string' ? 'New notes for' : input.fields !== undefined ? 'Fields for' : 'A change to',
      target: node(input.nodeId),
    }),
    // U5: text edits of a merged-away node go to the Inbox; what else editNode sets is structural.
    // A privacy edit is never dropped silently: making it private follows to the survivor.
    before: (c) => {
      const state = nodeState(c.db, c.input.nodeId);
      if (state.kind !== 'merged' || c.input.privacy === undefined) return null;
      const also = privacyFollow(c.ctx, c.input.privacy, state.survivorId);
      if (also === undefined) return null;
      return { code: 'merged', decision: { kind: 'inbox', also } };
    },
    merged: (input) => ({ id: input.nodeId, rule: editCarriesText(input) ? 'inbox' : 'drop' }),
    refused: (c) => {
      // U4: a privacy edit aimed at an item that became a step makes the item holding it private; its text goes to the Inbox.
      if (becameStep(c.db, c.input.nodeId)) {
        const also = privacyFollow(c.ctx, c.input.privacy, itemOfStep(c.db, c.input.nodeId));
        return also === undefined ? undefined : { kind: 'inbox', also };
      }
      // 2.1: a default type or area kind that no longer fits the node's level is dropped, and the rest applies.
      if (c.error.code !== 'wrong_kind') return undefined;
      const now = current(c.db, c.input.nodeId);
      if (now === null) return undefined;
      const rest: Record<string, unknown> = { ...c.input };
      if (now.kind !== 'topic') delete rest['defaultType'];
      if (now.kind !== 'area') delete rest['areaKind'];
      const changes = Object.keys(rest).filter((key) => key !== 'nodeId');
      return changes.length === 0 ? drop : redirect('editNode', rest);
    },
  },
  setAreaState: {
    aim: (input) => ({ what: 'A new state for', target: node(input.areaId) }),
    merged: (input) => structural(input.areaId),
  },
  setProject: {
    aim: (input) => ({ what: 'Project or not, for', target: node(input.topicId) }),
    merged: (input) => structural(input.topicId),
  },
  moveNode: {
    aim: (input) => ({ what: 'A move of', target: node(input.nodeId) }),
    merged: (input) => structural(input.nodeId),
    // U3: an item moved into a topic that became an area goes to its General topic.
    refused: (c) =>
      current(c.db, c.input.nodeId)?.kind === 'item'
        ? intoGeneral(c, c.input.parentId, (generalId) => redirect('moveNode', { ...c.input, parentId: generalId }))
        : undefined,
  },
  reorderNode: {
    aim: (input) => ({ what: 'A new place for', target: node(input.nodeId) }),
    merged: (input) => structural(input.nodeId),
    // 2.2: after a change of level the old order means nothing among the new siblings; it stays where the other device put it.
    // An agent learns of a change of level only where it can read the node; elsewhere it is answered as for a missing one.
    before: (c) =>
      (contextViewer(c.ctx) !== 'agent' || refsReadable(c.db, { nodes: [c.input.nodeId] })) &&
      levelChangedUnseen(c.db, c.input.nodeId, seenBy(c.ctx))
        ? { code: 'wrong_kind', decision: drop }
        : null,
  },
  changeItemType: {
    aim: (input) => ({ what: 'Fields for', target: node(input.itemId), after: `, as ${input.itemType}` }),
    merged: (input) => ({ id: input.itemId, rule: input.fields !== undefined ? 'inbox' : 'drop' }),
  },
  promoteItem: { aim: (input) => ({ what: 'Promote', target: node(input.itemId) }), merged: (input) => structural(input.itemId) },
  demoteTopic: { aim: (input) => ({ what: 'Demote', target: node(input.topicId) }), merged: (input) => structural(input.topicId) },
  promoteTopic: { aim: (input) => ({ what: 'Promote', target: node(input.topicId) }), merged: (input) => structural(input.topicId) },
  demoteArea: { aim: (input) => ({ what: 'Demote', target: node(input.areaId) }), merged: (input) => structural(input.areaId) },
  mergeNodes: {
    aim: (input) => ({ what: 'Merge', target: node(input.loserId) }),
    merged: (input) => structural(input.loserId),
  },
  archiveNode: {
    aim: (input) => ({ what: 'Archive', target: node(input.nodeId) }),
    merged: (input) => structural(input.nodeId),
    already: (c) => current(c.db, c.input.nodeId)?.archivedAt != null,
  },
  restoreNode: {
    aim: (input) => ({ what: 'Restore', target: node(input.nodeId) }),
    merged: (input) => structural(input.nodeId),
    already: (c) => {
      const now = current(c.db, c.input.nodeId);
      return c.error.code === 'not_archived' && now !== null && now.archivedAt === null && now.trashedAt === null;
    },
    refused: (c) => (becameStep(c.db, c.input.nodeId) ? redirect('restoreStep', { stepId: c.input.nodeId }) : undefined),
  },
  trashNode: {
    aim: (input) => ({ what: 'Trash', target: node(input.nodeId) }),
    merged: (input) => structural(input.nodeId),
    already: (c) => current(c.db, c.input.nodeId)?.trashedAt != null,
    refused: (c) => (becameStep(c.db, c.input.nodeId) ? redirect('removeStep', { stepId: c.input.nodeId }) : undefined),
  },
  emptyTrash: { aim: () => ({ what: 'Empty the trash', target: null }) },

  // ------------------------------------------------------------ Steps (2.7)
  addStep: {
    // U1: a new step for a trashed item goes to the Inbox, which the safe default does.
    aim: (input) => ({ what: 'A step of', target: node(input.itemId) }),
    refused: (c) => {
      // U4: a step for an item that became a topic is a new item in that topic.
      const now = current(c.db, c.input.itemId);
      return c.error.code === 'wrong_kind' && now?.kind === 'topic'
        ? redirect('createItem', { topicId: now.id, title: c.input.title })
        : undefined;
    },
  },
  editStep: {
    aim: (input) => ({ what: 'A new title for the step', target: { step: input.stepId } }),
    refused: (c) => (becameItem(c.db, c.input.stepId) ? redirect('renameNode', { nodeId: c.input.stepId, title: c.input.title }) : undefined),
  },
  tickStep: {
    aim: (input) => ({ what: input.done ? 'Tick the step' : 'Untick the step', target: { step: input.stepId } }),
    refused: (c) =>
      becameItem(c.db, c.input.stepId) ? redirect(c.input.done ? 'markDone' : 'reopen', { nodeId: c.input.stepId }) : undefined,
  },
  reorderStep: { aim: (input) => ({ what: 'A new place for the step', target: { step: input.stepId } }) },
  removeStep: {
    aim: (input) => ({ what: 'Remove the step', target: { step: input.stepId } }),
    already: (c) => {
      const state = stepState(c.db, c.input.stepId);
      return state.kind === 'step' && state.step.removedAt !== null;
    },
    refused: (c) => (becameItem(c.db, c.input.stepId) ? redirect('trashNode', { nodeId: c.input.stepId }) : undefined),
  },
  restoreStep: {
    aim: (input) => ({ what: 'Restore the step', target: { step: input.stepId } }),
    already: (c) => {
      const state = stepState(c.db, c.input.stepId);
      return state.kind === 'step' && state.step.removedAt === null;
    },
    refused: (c) => (becameItem(c.db, c.input.stepId) ? redirect('restoreNode', { nodeId: c.input.stepId }) : undefined),
  },

  // ------------------------------------------------------------ Doing (2.1)
  markDone: {
    aim: (input) => ({ what: 'Done:', target: node(input.nodeId) }),
    already: (c) => c.error.code === 'already_done' && current(c.db, resolved(c.db, c.input.nodeId))?.status === 'done',
    refused: (c) => (becameStep(c.db, c.input.nodeId) ? redirect('tickStep', { stepId: c.input.nodeId, done: true }) : undefined),
  },
  reopen: {
    aim: (input) => ({ what: 'Reopen', target: node(input.nodeId) }),
    already: (c) => c.error.code === 'not_done' && current(c.db, resolved(c.db, c.input.nodeId))?.status === 'open',
    refused: (c) => (becameStep(c.db, c.input.nodeId) ? redirect('tickStep', { stepId: c.input.nodeId, done: false }) : undefined),
  },
  logRoutine: { aim: (input) => ({ what: 'Done once:', target: node(input.itemId) }) },
  setWaiting: { aim: (input) => ({ what: 'Waiting on this, for', target: node(input.nodeId) }) },

  // ------------------------------------------------------------- Time (2.10)
  setWindow: { aim: (input) => ({ what: 'A window for', target: node(input.nodeId) }) },
  clearWindow: { aim: (input) => ({ what: 'Clear the window of', target: node(input.nodeId) }) },
  setDeadline: { aim: (input) => ({ what: 'A deadline for', target: node(input.nodeId) }) },
  clearDeadline: { aim: (input) => ({ what: 'Clear the deadline of', target: node(input.nodeId) }) },
  createPeriod: { aim: () => ({ what: 'A new period', target: null }) },
  editPeriod: {
    // 2.10: dates that no longer fit are dropped; a typed title goes to the Inbox.
    aim: (input) => ({ what: 'A new title for the period', target: { period: input.periodId } }),
  },
  archivePeriod: {
    aim: (input) => ({ what: 'Archive the period', target: { period: input.periodId } }),
    already: (c) => getRow(c.db, 'periods', { id: c.input.periodId })?.['archived_at'] != null,
  },
  restorePeriod: {
    aim: (input) => ({ what: 'Restore the period', target: { period: input.periodId } }),
    already: (c) => c.error.code === 'not_archived' && getRow(c.db, 'periods', { id: c.input.periodId })?.['archived_at'] === null,
  },
  carryPeriod: { aim: (input) => ({ what: 'Carry', target: { period: input.fromPeriodId } }) },
  resolveSlip: {
    aim: (input) => ({ what: 'A slip decision for', target: node(input.nodeId) }),
    // U7: the same slip resolved twice; the later decision applies as an ordinary edit, not counted again.
    refused: (c) =>
      c.error.code === 'not_slipped'
        ? { kind: 'custom', op: `slip.resolve.${c.input.decision.kind}`, run: (tx) => resolveSlipAgainIn(tx, c.input) }
        : undefined,
  },

  // ------------------------------------------------------------ Lists (2.9)
  createList: {
    // U12: the replay creates the list with what is left; what still fails sends its title to the Inbox.
    aim: (input) => (input.areaId === undefined ? { what: 'A new list', target: null } : { what: 'A new list pinned to', target: node(input.areaId) }),
    // A list has no privacy of its own: pinned to a private area that is gone, it would come out unpinned and open
    // to agents. Its title goes to the Inbox instead, as private as the area was.
    // (An agent is refused anything it cannot see before this matters, hidden and missing alike.)
    before: (c) =>
      contextViewer(c.ctx) !== 'agent' &&
      c.input.areaId !== undefined &&
      nodeState(c.db, c.input.areaId).kind === 'removed' &&
      !ownReadable(c.db, c.input.areaId)
        ? { code: 'not_found', decision: { kind: 'inbox' } }
        : null,
  },
  renameList: { aim: (input) => ({ what: 'A new title for the list', target: { list: input.listId } }) },
  pinList: {
    // Later wins (R1); an archived list and a trashed area take the pin (R2). A new name sent with the pin is typed
    // text: when the pin cannot be made it goes to the Inbox, as private as the area was, and the list keeps its name.
    aim: (input) => ({ what: input.title === undefined ? 'A new place for the list' : 'A new name and place for the list', target: { list: input.listId } }),
    // A list made global by a device that had not seen it put away (its private area went, and it is marked hidden
    // from agents): it stays hidden. Without a name nothing is left to apply, so it is dropped and the device records
    // why; a name sent with it goes to the Inbox, private, as for any pin that cannot be made.
    before: (c) =>
      contextViewer(c.ctx) !== 'agent' && c.input.areaId === null && putAwayUnseen(c.db, c.input.listId, seenBy(c.ctx))
        ? { code: 'private', decision: { kind: 'inbox' } }
        : null,
    // U3: an area that became a topic gives the pin to the area that topic now sits in, as `demoteArea` re-pins.
    refused: (c) => {
      if (c.error.code !== 'wrong_kind' || c.input.areaId === null) return undefined;
      const was = current(c.db, c.input.areaId);
      if (was === null || was.kind !== 'topic' || was.areaId === null) return undefined;
      // A list has no privacy of its own, so it moves to the area around a private one only when that area is private too.
      if (was.effectivePrivacy === 'none' && current(c.db, was.areaId)?.effectivePrivacy !== 'none') return undefined;
      return redirect('pinList', { ...c.input, areaId: was.areaId });
    },
  },
  archiveList: {
    aim: (input) => ({ what: 'Archive the list', target: { list: input.listId } }),
    already: (c) => getRow(c.db, 'lists', { id: c.input.listId })?.['archived_at'] != null,
  },
  restoreList: {
    aim: (input) => ({ what: 'Restore the list', target: { list: input.listId } }),
    already: (c) => c.error.code === 'not_archived' && getRow(c.db, 'lists', { id: c.input.listId })?.['archived_at'] === null,
  },
  addListEntry: {
    aim: (input) => ({ what: 'A note on a list entry for', target: node(input.nodeId) }),
    already: (c) => sameEntry(c.db, c.input.listId, c.input.nodeId, c.input.note),
  },
  removeListEntry: { aim: (input) => ({ what: 'Off a list:', target: node(input.nodeId) }) },
  reorderListEntry: { aim: (input) => ({ what: 'A new place on a list for', target: node(input.nodeId) }) },
  addToDoNext: {
    // U1: adding something trashed to Do next is dropped, as is something done or archived.
    aim: (input) => ({ what: 'Do next:', target: node(input.nodeId) }),
  },
  removeFromDoNext: { aim: (input) => ({ what: 'Off Do next:', target: node(input.nodeId) }) },

  // ------------------------------------- Links, files, history, settings (2.4, 2.11, 2.12)
  addLink: {
    aim: (input) => ({ what: 'A link on', target: node(input.fromNode) }),
    already: (c) => c.error.code === 'duplicate' && sameLabel(c.db, c.error, c.input.label),
  },
  linkRelated: {
    aim: (input) => ({ what: 'A related link on', target: node(input.nodeId) }),
    already: (c) => c.error.code === 'duplicate' && sameLabel(c.db, c.error, c.input.label),
  },
  removeLink: { aim: () => ({ what: 'Remove a link', target: null }) },
  addAttachment: {
    aim: (input) => ({
      ...(input.nodeId !== undefined
        ? { what: 'Attached to', target: node(input.nodeId) }
        : { what: 'A file for a thought', target: { thought: input.thoughtId ?? '' } }),
      attachment: { filename: input.filename, mime: input.mime, sha256: input.sha256, path: input.path },
    }),
    refused: (c) => {
      const thoughtId = c.input.thoughtId;
      if (thoughtId === undefined) return undefined;
      // A file for a thought that emptying the trash deleted is dropped. Checked on the thought, not the code.
      if (!getRow(c.db, 'thoughts', { id: thoughtId })) return drop;
      return batchRefusal(c.ctx, c.error) ? { kind: 'unbatched' } : undefined;
    },
  },
  startBatch: { aim: () => ({ what: 'A batch', target: null }) },
  // R9: a refused undo is dropped with its code.
  undoBatch: { aim: () => ({ what: 'Undo a batch', target: null }) },
  undoOperation: { aim: () => ({ what: 'Undo a change', target: null }) },
  setSetting: { aim: () => ({ what: 'A setting', target: null }) },
  addAlias: {
    aim: () => ({ what: 'Shorthand', target: null }),
    already: (c) => getRow(c.db, 'aliases', { term: c.input.term, expansion: c.input.expansion }) !== undefined,
  },
  removeAlias: { aim: () => ({ what: 'Remove shorthand', target: null }) },
};

/** A refusal about the batch the context named: undone, another writer's, or unknown here. */
function batchRefusal(ctx: OperationContext, error: RuleError): boolean {
  if (ctx.batchId === undefined) return false;
  if (error.code === 'batch_closed') return true;
  const named = error.details['batchId'] ?? (error.details['what'] === 'batch' ? error.details['id'] : undefined);
  return (error.code === 'forbidden' || error.code === 'not_found') && named === ctx.batchId;
}

/** "Already done" for a list entry: already there, and no different note was typed for it. */
function sameEntry(db: AtlasDb, listId: string, nodeId: string, note: string | undefined): boolean {
  const entry = getRow(db, 'list_entries', { list_id: listId, node_id: resolved(db, nodeId) });
  return entry !== undefined && (note === undefined || entry['note'] === note);
}

/** "Already done" for a link: it exists, and no different label was typed for it. */
function sameLabel(db: AtlasDb, error: RuleError, label: string | undefined): boolean {
  const linkId = error.details['linkId'];
  if (typeof linkId !== 'string') return label === undefined;
  const link = getRow(db, 'links', { id: linkId });
  return label === undefined || link?.['label'] === label;
}

// ------------------------------------------- for a device's own record

/**
 * What an operation was aimed at, as the table above says it: the place a
 * note would name. Null for an operation aimed at no one place (an undo, a
 * setting, emptying the trash), an unknown name, or an input that fails its
 * schema. A device reads it for its record of a change the server dropped
 * (sync/dropped.ts).
 */
export function aimedAt(name: string, input: unknown): Target | null {
  if (!isOperationName(name)) return null;
  const parsed = operations[name].input.safeParse(input);
  if (!parsed.success) return null;
  return (RULES[name] as Rule<OperationName>).aim(parsed.data as never).target;
}

/**
 * Whether what a dropped operation asked for is so all the same on this
 * copy, given the code the server refused it with, so a device can tell a
 * drop that lost nothing (marked done twice, a link both devices made) from
 * one the user would notice. `asAskedOf` (sync-asked.ts) says how it is
 * told for each operation: by the server's own question, asked of the same
 * rule (`already`, `settle`), by a check of the rows, or never. It reads the
 * target, never the operation's own effect: the device asks after it has
 * taken that effect back out. It changes nothing on the server, which
 * decides from `RULES` alone.
 */
export function alreadyAsAsked(
  db: AtlasDb,
  asked: { readonly ctx: OperationContext; readonly name: string; readonly input: unknown; readonly code: string },
): boolean {
  const { ctx, name, input, code } = asked;
  if (!isOperationName(name)) return false;
  const parsed = operations[name].input.safeParse(input);
  if (!parsed.success) return false;
  const entry = asAskedOf[name] as AsAsked<OperationName>;
  try {
    if (typeof entry === 'function') return entry({ db, now: ctx.now, input: parsed.data as never });
    if (entry !== 'policy') return false;
    const conflict: Conflict<OperationName> = {
      db,
      ctx,
      input: parsed.data as never,
      // The server's refusal, by its code alone: its message and details did not cross the wire.
      error: new RuleError(code as RuleErrorCode, ''),
      kept: () => {
        throw new Error('A check on a copy keeps no note.');
      },
    };
    return (RULES[name] as Rule<OperationName>).already?.(conflict) === true;
  } catch (error) {
    if (error instanceof RuleError) return false;
    throw error;
  }
}

/** The operations the server itself may find already done, for the test that holds `asAskedOf` to them. */
export function hasAlreadyRule(name: OperationName): boolean {
  return RULES[name].already !== undefined;
}

// --------------------------------------------------------------- applying

/**
 * Runs one operation a device sent, under the conflict policy. Returns how it
 * ended: `applied` as sent (on the sync path, which lets an edit reach the
 * trash and an addition go over the Do next limit), `redirected` (a changed
 * form applied, or its typed text sent to the Inbox with a note), or
 * `dropped` (nothing applied; the device takes the server's state).
 *
 * Never throws a `RuleError` for a conflict the table covers. Throws for a
 * malformed message, which is a bug rather than a conflict: an unknown
 * operation name, a context or input that fails its schema (all
 * `invalid_input`), and an operation id already applied
 * (`duplicate_operation`), which the server answers from its own record.
 */
export function applyForSync(db: AtlasDb, ctx: OperationContext, sentAs: string, input: unknown): SyncResult {
  // A device may still hold a change it queued under an operation's earlier name.
  const name = currentOperationName(sentAs);
  if (!isOperationName(name)) {
    throw new RuleError('invalid_input', `There is no operation named "${name}".`, { name });
  }
  const context = parseInput(contextSchema, ctx);
  // Parsing drops a `__proto__` key without a word, so the input as sent is checked first.
  refuseUnsafeFieldKeys((input as { fields?: unknown } | null | undefined)?.fields);
  const parsed = parseInput(operations[name].input, input) as ParsedInput<OperationName>;
  return applyNamed(db, context, name, parsed, input);
}

/** What the device sent, with what the table says about it. */
interface Sent<N extends OperationName> {
  readonly db: AtlasDb;
  readonly ctx: OperationContext;
  readonly name: N;
  readonly input: ParsedInput<N>;
  /** The input as sent, which `runOperation` parses itself. */
  readonly raw: unknown;
  readonly viewer: Viewer;
  readonly aim: Aim;
  readonly text: TypedText | null;
  /** Every id the input names, by kind. */
  readonly refs: VisibilityRefs;
}

function applyNamed<N extends OperationName>(
  db: AtlasDb,
  ctx: OperationContext,
  name: N,
  parsed: ParsedInput<N>,
  raw: unknown,
): SyncResult {
  const rule = RULES[name] as Rule<N>;
  const viewer = contextViewer(ctx);
  const sent: Sent<N> = {
    db,
    ctx,
    name,
    input: parsed,
    raw,
    viewer,
    aim: rule.aim(parsed),
    text: typedText(name, parsed),
    refs: operationRefs(operations[name], parsed),
  };

  // The one exception to "no typed text is lost": text aimed at a place a
  // scrub erased, from a device that had not seen the scrub, may be the very
  // text the scrub removed, so it goes nowhere.
  // An agent that names something it cannot read is not told a scrub happened
  // there: it goes on to be answered as for a thing that is missing.
  if (staleAnswerFor(db, seenBy(ctx), viewer, name, parsed)) return { outcome: 'dropped', code: 'scrubbed' };

  const early = rule.before?.({ db, ctx, input: parsed }) ?? null;
  if (early !== null) return decide(sent, early.code, early.decision);

  // U5: core follows a merge silently, so the policy reads the row first.
  const target = rule.merged?.(parsed) ?? null;
  if (target !== null) {
    const state = nodeState(db, target.id);
    if (state.kind === 'merged' && canSee(viewer, state.node.effectivePrivacy, db, state.survivorId)) {
      return target.rule === 'drop' ? { outcome: 'dropped', code: 'merged' } : toInbox(sent, 'merged');
    }
  }

  try {
    return { outcome: 'applied', result: replay(() => runOperation(db, ctx, name, raw)) };
  } catch (error) {
    if (!(error instanceof RuleError) || error.code === 'duplicate_operation') throw error;
    return settle(sent, rule, error);
  }
}

/**
 * Whether the operation is answered as stale after a scrub, for whoever made
 * it. The user is told. An agent is told only where it can read everything
 * the operation names, so a rule that reads the device's base never answers
 * a hidden thing differently from a missing one: elsewhere the operation
 * goes on, and is refused as for a thing that is not there.
 *
 * The server and a device's copy both ask here (`staleHere` in
 * sync/replica.ts), so an agent on the desktop reads the same answer from
 * its own copy as the server will give.
 */
export function staleAnswerFor<N extends OperationName>(db: AtlasDb, seen: Seen, viewer: Viewer, name: N, input: ParsedInput<N>): boolean {
  if (viewer === 'agent' && !refsReadable(db, operationRefs(operations[name], input))) return false;
  return staleAfterScrub(db, seen, name, input);
}

/**
 * Whether an operation carries typed text aimed at a place that a scrub the
 * device had not seen erased. The places are the columns the operation
 * writes its text into (`editedPlaces`), the text of every thought it names
 * (a resolution's title is most often the thought's own wording), and the
 * text of a thought standing in for the row it names (its creation went to
 * the Inbox, and what is typed for it joins that thought's note).
 *
 * A device that had seen the scrub, or made it, is not stale: what it types
 * into the place afterwards is new text and is applied like any other. The
 * decision reads the scrub records and the device's base, never what the
 * place holds. A device's own copy asks the same question when it runs its
 * queue again, so it does not show the text again while the server's answer
 * is on its way.
 */
export function staleAfterScrub<N extends OperationName>(db: AtlasDb, seen: Seen, name: N, input: ParsedInput<N>): boolean {
  if (typedText(name, input) === null) return false;
  const places: ScrubbedPlace[] = [...editedPlaces(name, input)];
  const refs = operationRefs(operations[name], input);
  for (const id of refs.thoughts ?? []) places.push({ table: 'thoughts', entityId: id, column: 'text' });
  const target = RULES[name].aim(input as never).target;
  if (target !== null && !('thought' in target)) {
    const standIn = standInThought(db, targetId(target));
    if (standIn !== null) places.push({ table: 'thoughts', entityId: standIn.id, column: 'text' });
  }
  return scrubbedUnseen(db, seen, places);
}

function targetId(target: Exclude<Target, { thought: string }>): string {
  return 'node' in target ? target.node : 'step' in target ? target.step : 'list' in target ? target.list : target.period;
}

function settle<N extends OperationName>(sent: Sent<N>, rule: Rule<N>, error: RuleError): SyncResult {
  const code = error.code;
  // An id whose creation went to the Inbox names the thought standing in for it.
  const standIn = standInFor(sent);
  if (standIn !== null) return noteStandIn(sent, standIn, code);
  if (isPrivacyRefusal(sent, error)) return privacyDrop(sent, code);
  const conflict: Conflict<N> = {
    db: sent.db,
    ctx: sent.ctx,
    input: sent.input,
    error,
    kept: () => keptNote(sent, code, true),
  };
  if (rule.already?.(conflict) === true) return { outcome: 'dropped', code };
  return decide(sent, code, rule.refused?.(conflict) ?? { kind: 'inbox' });
}

function decide(sent: Sent<OperationName>, code: string, decision: Decision): SyncResult {
  const { db, ctx } = sent;
  switch (decision.kind) {
    case 'drop':
      return { outcome: 'dropped', code };
    case 'inbox':
      return toInbox(sent, code, decision.also);
    case 'redirect':
      return orInbox(sent, code, () => runOperation(db, ctx, decision.name, decision.input));
    case 'custom':
      return orInbox(sent, code, () => mutate(db, ctx, decision.op, decision.run));
    case 'unbatched': {
      const { batchId: _batch, ...unbatched } = ctx;
      return orInbox(sent, code, () => runOperation(db, unbatched, sent.name, sent.raw));
    }
  }
}

/** A changed form of the operation, or the safe default when that is refused too. */
function orInbox(sent: Sent<OperationName>, code: string, run: () => unknown): SyncResult {
  try {
    return { outcome: 'redirected', code, result: replay(run) };
  } catch (error) {
    if (!(error instanceof RuleError)) throw error;
    return toInbox(sent, code);
  }
}

/**
 * A refusal for privacy: `private` (the container and dates rules), and, for
 * an agent, `forbidden` and `not_found`, since a hidden thing is refused in
 * the words of a missing one. An agent's `not_found` that a change of level
 * explains (U4: the item it names is now a step of an item the agent can
 * see, or the reverse) is not about privacy, and gets its redirect.
 */
function isPrivacyRefusal(sent: Sent<OperationName>, error: RuleError): boolean {
  if (error.code === 'private') return true;
  if (sent.viewer !== 'agent') return false;
  if (error.code === 'forbidden') return true;
  if (error.code !== 'not_found') return false;
  const target = sent.aim.target;
  if (target !== null && 'node' in target && nodeState(sent.db, target.node).kind === 'step') {
    return placeOf(sent.db, target, 'agent').address === null;
  }
  if (target !== null && 'step' in target && stepState(sent.db, target.step).kind === 'node') {
    return placeOf(sent.db, target, 'agent').address === null;
  }
  return true;
}

/** The whole note on a thought sent to the Inbox for privacy: it names no place and no reason. */
const AGENT_NOTE = 'Typed by an agent. It could not be applied where it was aimed.';

/**
 * Dropped for privacy. Typed text goes to the Inbox as the agent's own
 * thought, open to it, with a note that names nothing: no place, no reason.
 */
function privacyDrop(sent: Sent<OperationName>, code: string): SyncResult {
  const text = sent.text?.text ?? null;
  if (text === null) return { outcome: 'dropped', code };
  const note = [AGENT_NOTE, ...(sent.text?.details ?? [])].join('\n');
  const thought = write(sent, 'thought.capture', (tx) => captureRedirectIn(tx, { text, note, privacy: null, about: null }));
  return { outcome: 'dropped', code, result: thought };
}

/** The thought standing in for the row the operation names, when the reader may see it. */
function standInFor(sent: Sent<OperationName>): Thought | null {
  const target = sent.aim.target;
  if (target === null || 'thought' in target) return null;
  const thought = standInThought(sent.db, targetId(target));
  return thought !== null && canViewThought(sent.db, thought, sent.viewer) ? thought : null;
}

/**
 * An operation on something whose creation went to the Inbox: what it typed
 * joins the note of the thought standing in for it, which already says where
 * the thing was aimed. Nothing typed, nothing to keep: dropped.
 */
function noteStandIn(sent: Sent<OperationName>, thought: Thought, code: string): SyncResult {
  const text = sent.text?.text ?? null;
  if (text === null) return { outcome: 'dropped', code };
  const note = laterNote(sent.aim.what, text, sent.text?.details ?? []);
  const privacy = thoughtPrivacy(sent, 'any');
  const noted = write(sent, 'thought.note', (tx) => noteThoughtIn(tx, thought.id, { note, privacy, about: null }));
  return { outcome: 'redirected', code, result: noted };
}

/**
 * The privacy of a thought the policy writes or notes: private when the
 * place is, when the input asked for it, or when anything the input names is
 * hidden from agents or cannot be judged (gone, with nothing recording it).
 */
function thoughtPrivacy(sent: Sent<OperationName>, placePrivacy: Privacy): Privacy {
  const asked = (sent.input as { privacy?: unknown }).privacy === 'none';
  return placePrivacy === 'none' || asked || !refsReadable(sent.db, sent.refs) ? 'none' : 'any';
}

/** The policy's own words for why an operation could not apply, by refusal; never the refusal's message. */
const REASONS: Readonly<Record<string, string>> = {
  is_trashed: 'It is in the trash.',
  is_archived: 'It is archived.',
  not_found: 'It is no longer there.',
  merged: 'It was merged into another.',
  wrong_kind: 'It is at another level now.',
  bad_parent: 'It is at another level now.',
  batch_closed: 'The batch it was part of was undone.',
  thought_resolved: 'The thought was already resolved.',
  duplicate: 'It was already there, with something else typed.',
};
const FALLBACK_REASON = 'It could not be applied there.';

/**
 * The note for a thought: what the operation was meant to do, where it was
 * aimed as the device knew it, and what happened there (section 4.3). Built
 * after the thought's privacy, so it names a place only on a thought at least
 * as private as that place. `beside` adds what a resolution typed besides
 * its thought, for a note on that thought.
 */
function keptNote(sent: Sent<OperationName>, code: string, beside: boolean): KeptNote {
  const { db, viewer, aim } = sent;
  const place = placeOf(db, aim.target, viewer, { code });
  const privacy = thoughtPrivacy(sent, place.privacy);
  const nameable = place.privacy === 'any' || privacy === 'none';
  const address = nameable ? place.address : null;
  const reason = (nameable ? place.reason : null) ?? REASONS[code] ?? FALLBACK_REASON;
  const typedBeside = beside && sent.text?.text != null ? [`Typed with it: ${sent.text.text}`] : [];
  // A node or step that cannot be named is still said to be gone; a thought, list, or period just goes unnamed.
  const named = aim.target !== null && ('node' in aim.target || 'step' in aim.target);
  const where = address !== null ? ` ${address}` : named ? ` ${SOMETHING_GONE}` : '';
  // What was typed is copied as it is, after every line that names a place.
  const note = placeNote({
    head: `${aim.what}${where}${aim.after ?? ''}`,
    reason,
    topic: aim.topicId == null ? aim.topicId : topicAddress(db, aim.topicId, viewer, privacy),
    details: aim.details ?? [],
    typed: [...typedBeside, ...(sent.text?.details ?? [])],
  });
  return { note, privacy, about: aboutOf(sent) };
}

/**
 * The node or step a note names, for `note_about`: the one the operation was
 * aimed at (for a creation, the parent), even when it is gone; of two (a
 * merge's survivor, a topic given besides), the more private, else the first.
 */
function aboutOf(sent: Sent<OperationName>): string | null {
  const target = sent.aim.target;
  if (target === null || !('node' in target || 'step' in target)) return null;
  const id = 'node' in target ? target.node : target.step;
  const ids = [id];
  const state = 'node' in target ? nodeState(sent.db, id) : null;
  if (state?.kind === 'merged') ids.push(state.survivorId);
  if (sent.aim.topicId != null) ids.push(sent.aim.topicId);
  return morePrivate(sent.db, ids);
}

function morePrivate(db: AtlasDb, ids: readonly string[]): string | null {
  return ids.find((id) => !ownReadable(db, id)) ?? ids[0] ?? null;
}

/**
 * The safe default (R3, SD): the typed text goes to the Inbox with a
 * note saying what it was meant to be, where it was aimed as the device knew
 * it, and what happened to that place. A resolution's thought is already in
 * the Inbox, or goes back there from the trash, so it keeps the note instead.
 * An operation with no typed text is dropped, unless it carries a change of
 * its own (`also`).
 */
function toInbox(sent: Sent<OperationName>, code: string, also?: Also): SyncResult {
  const { db, aim } = sent;
  const thoughtId = aim.thoughtId;
  const status = thoughtId === undefined || thoughtId === '' ? null : thoughtStatus(db, thoughtId);
  if (thoughtId !== undefined && (status === 'inbox' || status === TRASHED_THOUGHT)) {
    const kept = keptNote(sent, code, true);
    const existing = getRow(db, 'thoughts', { id: thoughtId })?.['note_about'];
    const about = typeof existing === 'string' ? morePrivate(db, kept.about === null ? [existing] : [existing, kept.about]) : kept.about;
    const thought = write(sent, 'thought.note', (tx) => {
      also?.run(tx);
      if (status === TRASHED_THOUGHT) updateRow(tx, 'thoughts', { id: thoughtId }, { status: 'inbox', resolution: null });
      return noteThoughtIn(tx, thoughtId, { ...kept, about });
    });
    return { outcome: 'redirected', code, result: thought };
  }
  // A resolution whose thought is gone or resolved keeps only what was typed besides it, as a thought of its own.
  const text = sent.text?.text ?? null;
  if (text === null) {
    if (also === undefined) return { outcome: 'dropped', code };
    write(sent, also.op, (tx) => also.run(tx));
    return { outcome: 'redirected', code };
  }
  const kept = keptNote(sent, code, false);
  const redirect: InboxRedirect = { ...kept, text, ...(aim.attachment !== undefined ? { attachment: aim.attachment } : {}) };
  const thought = write(sent, 'thought.capture', (tx) => {
    // The new thought is the first row the policy makes, so it takes the id the device gave what it created.
    const made = captureRedirectIn(tx, redirect);
    also?.run(tx);
    return made;
  });
  return { outcome: 'redirected', code, result: thought };
}

/** The address of a topic named besides the target, as the reader may see it, when the thought is at least as private as the topic. */
function topicAddress(db: AtlasDb, topicId: string, viewer: Viewer, privacy: Privacy): string {
  const place = placeOf(db, { node: topicId }, viewer);
  return place.address !== null && (place.privacy === 'any' || privacy === 'none') ? place.address : 'a topic';
}

/**
 * Writes the policy's own change under the operation's id. A batch the
 * operation named that can no longer take changes (undone on the other
 * device, or another writer's) does not stop the text reaching the Inbox: it
 * is written outside the batch then.
 */
function write<T>(sent: Sent<OperationName>, op: string, fn: (tx: Tx) => T): T {
  try {
    return mutate(sent.db, sent.ctx, op, fn);
  } catch (error) {
    if (!(error instanceof RuleError) || !batchRefusal(sent.ctx, error)) throw error;
    const { batchId: _batch, ...unbatched } = sent.ctx;
    return mutate(sent.db, unbatched, op, fn);
  }
}

function replay<T>(fn: () => T): T {
  return asReplay(SYNC_REPLAY, fn);
}

/** Whether a merged-away node and its survivor are both visible to the reader. */
function canSee(viewer: Viewer, loserPrivacy: Privacy, db: AtlasDb, survivorId: string): boolean {
  if (viewer !== 'agent') return true;
  return loserPrivacy === 'any' && current(db, survivorId)?.effectivePrivacy === 'any';
}
