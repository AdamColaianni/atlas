import { RuleError } from './errors.js';
import { getRow, selectRow, type AtlasDb } from './events.js';
import { generalTopicOf } from './levels.js';
import {
  assertCanSee,
  assertCanSeeBatch,
  assertCanSeeLink,
  assertCanSeeOperation,
  canSeeList,
  type VisibilityRefs,
} from './privacy.js';
import { NODE_VIEW_SELECT, canViewThought, isAgentViewer, isHiddenPrivacy, toNodeView, toStep, toThought } from './rows.js';
import { SCRUBBED_MARK } from './scrub.js';
import type { NodeKind, NodeView, Privacy, Row, Step, Thought, Viewer } from './types.js';

/**
 * What became of the place an operation was aimed at, read after the server
 * refused it, for the conflict policy: whether the node is still there, in
 * the trash, merged away, turned into a step, or removed for good, and the
 * address and reason a note in the Inbox gives for it (section 4.3 of
 * docs/sync-operations.md).
 *
 * Everything here is read as the reader may see it. For an agent an address
 * is given only when every part of it is visible to the agent; otherwise the
 * note names no place at all, so a redirect never shows an agent what privacy
 * hides from it.
 */

export type NodeState =
  /** Still a node, maybe archived, trashed, or at another level. Not merged away. */
  | { readonly kind: 'node'; readonly node: NodeView }
  /** Merged away; operations that look it up follow `mergedInto` to the survivor. */
  | { readonly kind: 'merged'; readonly node: NodeView; readonly survivorId: string }
  /** An item that became a step of another item when its topic was demoted. Same id. */
  | { readonly kind: 'step'; readonly step: Step }
  /** Removed for good when the trash was emptied, or never there. */
  | { readonly kind: 'removed' };

/** The node row as stored, not following merges, whatever its state. */
function storedNode(db: AtlasDb, id: string): NodeView | null {
  const row = selectRow(db, `${NODE_VIEW_SELECT} WHERE v.id = :id`, { id });
  return row ? toNodeView(row, '') : null;
}

export function nodeState(db: AtlasDb, id: string): NodeState {
  const node = storedNode(db, id);
  if (node !== null) {
    return node.mergedInto === null ? { kind: 'node', node } : { kind: 'merged', node, survivorId: survivorOf(db, id) };
  }
  const step = getRow(db, 'steps', { id });
  if (step) return { kind: 'step', step: toStep(step) };
  return { kind: 'removed' };
}

/** The node a merged-away id leads to now. */
function survivorOf(db: AtlasDb, id: string): string {
  let current = id;
  for (let hops = 0; hops < 50; hops++) {
    const row = getRow(db, 'nodes', { id: current });
    const next = row?.['merged_into'];
    if (typeof next !== 'string') return current;
    current = next;
  }
  return current;
}

export type StepState =
  | { readonly kind: 'step'; readonly step: Step }
  /** A step whose item became a topic, so the step became an item with the same id. */
  | { readonly kind: 'node'; readonly node: NodeView }
  | { readonly kind: 'removed' };

export function stepState(db: AtlasDb, id: string): StepState {
  const step = getRow(db, 'steps', { id });
  if (step) return { kind: 'step', step: toStep(step) };
  const node = storedNode(db, id);
  return node !== null ? { kind: 'node', node } : { kind: 'removed' };
}

/**
 * The General topic a topic's items went to when it became an area
 * (U3), when the node is now such an area and General is still a topic
 * under it. Null otherwise; the caller then falls back to the Inbox.
 */
export function generalTopicFor(db: AtlasDb, id: string): string | null {
  const node = storedNode(db, id);
  if (node === null || node.kind !== 'area') return null;
  const generalId = generalTopicOf(node.fields);
  if (generalId === null) return null;
  const general = storedNode(db, generalId);
  return general !== null && general.kind === 'topic' && general.parentId === node.id && general.mergedInto === null
    ? general.id
    : null;
}

// --------------------------------------------------------------- notes

/** What a note says about a place. */
export interface Place {
  /** `Area › Topic › Item` as the device knew it, or null when it cannot be shown to this reader. */
  readonly address: string | null;
  /** What happened to it, as a sentence, or null when nothing is known. */
  readonly reason: string | null;
  /** The place's effective privacy, for the thought sent to the Inbox in its stead. */
  readonly privacy: Privacy;
}

export type Target =
  | { readonly node: string }
  | { readonly step: string }
  | { readonly thought: string }
  | { readonly list: string }
  | { readonly period: string };

const KIND_WORD: Readonly<Record<NodeKind, string>> = { area: 'an area', topic: 'a topic', item: 'an item' };

function visibleTo(viewer: Viewer | undefined, node: NodeView): boolean {
  return !isAgentViewer(viewer) || node.effectivePrivacy === 'any';
}

/** How a row left its table: the row it last held, and whether emptying the trash removed it. */
interface Removal {
  readonly row: Row;
  readonly emptied: boolean;
}

/** The event that deleted a row, when one did. */
function removal(db: AtlasDb, entity: 'nodes' | 'steps' | 'thoughts', id: string): Removal | null {
  const row = selectRow(
    db,
    `SELECT before, op FROM events WHERE entity = :entity AND entity_id = :id AND after IS NULL ORDER BY seq DESC LIMIT 1`,
    { entity, id },
  );
  if (typeof row?.['before'] !== 'string') return null;
  return { row: JSON.parse(row['before']) as Row, emptied: row['op'] === 'trash.empty' };
}

/** The last row a node held before it left the `nodes` table, from the event that removed it. */
function lastRow(db: AtlasDb, id: string): Row | null {
  return removal(db, 'nodes', id)?.row ?? null;
}

const EMPTIED = 'It was removed for good when the trash was emptied.';
/** For a row that left some other way (its creation undone), or that this copy never held. */
const GONE = 'It is no longer there.';

interface LastAddress {
  readonly address: string | null;
  /** The address stops short: a removed part's title left the log with it. */
  readonly partial: boolean;
  readonly privacy: Privacy;
}

/**
 * The address of a node that is no longer in `nodes`, from its last row and
 * its parent's (as it is now, or its own last row), with its privacy. Only
 * for the user: an agent is never shown what is gone (see the file comment).
 *
 * Emptying the trash takes the text of what it removes out of the log too,
 * so a removed node's last row holds the
 * scrubbed mark instead of its title. The address then ends at the nearest
 * part still known, and says so; it never shows the mark.
 */
function lastAddress(db: AtlasDb, id: string, depth = 0): LastAddress | null {
  const node = storedNode(db, id);
  if (node !== null) return { address: node.address, partial: false, privacy: node.effectivePrivacy };
  const row = lastRow(db, id);
  if (row === null || depth > 3) return null;
  const title = typeof row['title'] === 'string' && !row['title'].includes(SCRUBBED_MARK) ? row['title'] : null;
  const parentId = row['parent_id'];
  const parent = typeof parentId === 'string' ? lastAddress(db, parentId, depth + 1) : null;
  const own: Privacy = isHiddenPrivacy(row['privacy']) ? 'none' : 'any';
  const privacy: Privacy = own === 'none' || parent?.privacy === 'none' ? 'none' : 'any';
  if (title === null || parent?.partial === true) return { address: parent?.address ?? null, partial: true, privacy };
  return { address: parent?.address == null ? title : `${parent.address} › ${title}`, partial: false, privacy };
}

/** How a note names a removed place: in full, or as "something in" the part still known. */
function spoken(last: LastAddress | null): string | null {
  if (last === null || last.address === null) return null;
  return last.partial ? `something in ${last.address}` : last.address;
}

/** The node an address and reason are given for, as it stands now. */
export function nodePlace(db: AtlasDb, id: string, viewer: Viewer | undefined, refusal?: { code: string }): Place {
  const state = nodeState(db, id);
  const agent = isAgentViewer(viewer);
  switch (state.kind) {
    case 'node': {
      const node = state.node;
      if (!visibleTo(viewer, node)) return { address: null, reason: null, privacy: 'none' };
      const reason = node.isTrashed
        ? 'It is in the trash.'
        : node.isArchived && refusal?.code === 'is_archived'
          ? 'It is archived.'
          : refusal?.code === 'bad_parent' || refusal?.code === 'wrong_kind'
            ? `It is now ${KIND_WORD[node.kind]}.`
            : null;
      return { address: node.address, reason, privacy: node.effectivePrivacy };
    }
    case 'merged': {
      const survivor = storedNode(db, state.survivorId);
      if (!visibleTo(viewer, state.node) || survivor === null || !visibleTo(viewer, survivor)) {
        return { address: null, reason: null, privacy: 'none' };
      }
      return {
        address: state.node.address,
        reason: `It was merged into ${survivor.address}.`,
        privacy: survivor.effectivePrivacy === 'none' || state.node.effectivePrivacy === 'none' ? 'none' : 'any',
      };
    }
    case 'step': {
      const item = storedNode(db, state.step.itemId);
      if (item === null || !visibleTo(viewer, item)) return { address: null, reason: null, privacy: 'none' };
      const was = agent ? null : lastAddress(db, id);
      return {
        address: (was?.partial === false ? was.address : null) ?? `${item.address} › ${state.step.title}`,
        reason: `It became a step of ${item.address}.`,
        privacy: item.effectivePrivacy,
      };
    }
    case 'removed': {
      // What nothing records is treated as private.
      if (agent) return { address: null, reason: null, privacy: 'none' };
      const gone = removal(db, 'nodes', id);
      const was = lastAddress(db, id);
      return {
        address: spoken(was),
        reason: gone?.emptied === true ? EMPTIED : GONE,
        privacy: was?.privacy ?? 'none',
      };
    }
  }
}

function stepPlace(db: AtlasDb, id: string, viewer: Viewer | undefined): Place {
  const state = stepState(db, id);
  if (state.kind === 'node') {
    if (!visibleTo(viewer, state.node)) return { address: null, reason: null, privacy: 'none' };
    return { address: state.node.address, reason: `It is now ${KIND_WORD[state.node.kind]}.`, privacy: state.node.effectivePrivacy };
  }
  if (state.kind === 'removed') {
    if (isAgentViewer(viewer)) return { address: null, reason: null, privacy: 'none' };
    const gone = removal(db, 'steps', id);
    const before = gone?.row ?? null;
    const item = typeof before?.['item_id'] === 'string' ? lastAddress(db, before['item_id']) : null;
    const title = typeof before?.['title'] === 'string' && !before['title'].includes(SCRUBBED_MARK) ? before['title'] : null;
    const itemAddress = spoken(item);
    return {
      // With the title scrubbed, the note names the item the step was in.
      address:
        itemAddress === null ? title : title === null || item?.partial === true ? `in ${itemAddress}` : `${itemAddress} › ${title}`,
      reason: gone?.emptied === true ? EMPTIED : GONE,
      privacy: item?.privacy ?? 'none',
    };
  }
  const item = storedNode(db, state.step.itemId);
  if (item === null || !visibleTo(viewer, item)) return { address: null, reason: null, privacy: 'none' };
  return {
    address: `${item.address} › ${state.step.title}`,
    reason: item.isTrashed ? 'Its item is in the trash.' : state.step.removedAt !== null ? 'It was removed.' : null,
    privacy: item.effectivePrivacy,
  };
}

/** The address, reason, and privacy a note gives for a target. */
export function placeOf(db: AtlasDb, target: Target | null, viewer: Viewer | undefined, refusal?: { code: string }): Place {
  if (target === null) return { address: null, reason: null, privacy: 'any' };
  if ('node' in target) return nodePlace(db, target.node, viewer, refusal);
  if ('step' in target) return stepPlace(db, target.step, viewer);
  if ('list' in target) {
    const list = getRow(db, 'lists', { id: target.list });
    if (!list) return { address: null, reason: GONE, privacy: 'none' };
    const privacy: Privacy = canSeeList(db, 'agent', list) ? 'any' : 'none';
    // An agent is told a list's title only when it may see the list.
    const named = typeof list['title'] === 'string' && (!isAgentViewer(viewer) || privacy === 'any');
    return { address: named ? String(list['title']) : null, reason: null, privacy };
  }
  if ('period' in target) {
    const period = getRow(db, 'periods', { id: target.period });
    return { address: typeof period?.['title'] === 'string' ? period['title'] : null, reason: period ? null : GONE, privacy: 'any' };
  }
  const thought = getRow(db, 'thoughts', { id: target.thought });
  if (thought) return { address: null, reason: null, privacy: thoughtReadable(db, target.thought) ? 'any' : 'none' };
  const gone = removal(db, 'thoughts', target.thought);
  return {
    address: null,
    reason: gone?.emptied === true ? 'The thought is no longer there: it went when the trash was emptied.' : 'The thought is no longer there.',
    privacy: thoughtReadable(db, target.thought) ? 'any' : 'none',
  };
}

// ------------------------------------------------------------- privacy

/**
 * Whether agents could read everything an operation names: each id judged as
 * it is now, or, when it is gone, by the last row the log holds for it (its
 * own privacy and the parent it had). An id nothing records counts as
 * private. The conflict policy makes a thought it writes private unless this
 * holds, so what the user typed about a private thing, and the notes naming
 * it, stay away from agents (section 4.3).
 */
export function refsReadable(db: AtlasDb, refs: VisibilityRefs): boolean {
  return (
    (refs.nodes ?? []).every((id) => nodeReadable(db, id)) &&
    (refs.steps ?? []).every((id) => stepReadable(db, id)) &&
    (refs.thoughts ?? []).every((id) => thoughtReadable(db, id)) &&
    (refs.lists ?? []).every((id) => {
      const row = getRow(db, 'lists', { id });
      return row !== undefined && canSeeList(db, 'agent', row);
    }) &&
    (refs.links ?? []).every((id) => passes(() => assertCanSeeLink(db, 'agent', id))) &&
    (refs.batches ?? []).every((id) => passes(() => assertCanSeeBatch(db, 'agent', id))) &&
    (refs.operations ?? []).every((id) => passes(() => assertCanSeeOperation(db, 'agent', id)))
  );
}

function passes(check: () => void): boolean {
  try {
    check();
    return true;
  } catch (error) {
    if (error instanceof RuleError) return false;
    throw error;
  }
}

/**
 * Whether agents could read the node itself, judged on its own row (a
 * merged-away node by its own privacy, not its survivor's), for choosing the
 * more private of two nodes a note names.
 */
export function ownReadable(db: AtlasDb, id: string): boolean {
  const stored = storedNode(db, id);
  return stored !== null ? stored.effectivePrivacy === 'any' : nodeReadable(db, id);
}

function nodeReadable(db: AtlasDb, id: string, depth = 0): boolean {
  const stored = storedNode(db, id);
  if (stored !== null) return stored.effectivePrivacy === 'any' && passes(() => assertCanSee(db, 'agent', id));
  const step = getRow(db, 'steps', { id });
  if (step) return nodeReadable(db, String(step['item_id']), depth + 1);
  const last = lastRow(db, id);
  if (last !== null && depth < 4) {
    const parent = last['parent_id'];
    return !isHiddenPrivacy(last['privacy']) && (typeof parent !== 'string' || nodeReadable(db, parent, depth + 1));
  }
  const standIn = standInThought(db, id);
  return standIn !== null && thoughtReadable(db, standIn.id);
}

function stepReadable(db: AtlasDb, id: string): boolean {
  const step = getRow(db, 'steps', { id });
  if (step) return nodeReadable(db, String(step['item_id']));
  if (storedNode(db, id) !== null) return nodeReadable(db, id);
  const gone = removal(db, 'steps', id);
  if (gone !== null) return typeof gone.row['item_id'] === 'string' && nodeReadable(db, gone.row['item_id']);
  const standIn = standInThought(db, id);
  return standIn !== null && thoughtReadable(db, standIn.id);
}

function thoughtReadable(db: AtlasDb, id: string): boolean {
  const row = getRow(db, 'thoughts', { id });
  if (row) return canViewThought(db, toThought(row), 'agent');
  const gone = removal(db, 'thoughts', id);
  if (gone === null || isHiddenPrivacy(gone.row['privacy'])) return false;
  const nodeId = gone.row['node_id'];
  return typeof nodeId !== 'string' || nodeReadable(db, nodeId);
}

/**
 * The Inbox thought that stands in for a row a device created when the
 * creation went to the Inbox instead: the policy writes that thought first,
 * under the operation's id, so it has the id the device gave the row. Null
 * when the id names a row of any other kind, or nothing.
 */
export function standInThought(db: AtlasDb, id: string): Thought | null {
  if (storedNode(db, id) !== null || getRow(db, 'steps', { id }) || getRow(db, 'lists', { id }) || getRow(db, 'periods', { id })) {
    return null;
  }
  const row = getRow(db, 'thoughts', { id });
  if (!row || row['note'] === null) return null;
  return toThought(row);
}
