import { z } from 'zod';
import { RuleError } from './errors.js';
import { THOUGHT_IN_TRASH, insertRow, keepThoughtPrivate, mutate, parseInput, selectRow, updateRow, type AtlasDb, type Tx } from './events.js';
import { linkRelatedIn } from './links.js';
import { findMatches, type MatchCandidate } from './matching.js';
import { requireThought } from './privacy.js';
import { loadNode, requireNode, requireRow, requireUserForPrivacy, stricterViewer, thoughtFor, toStep, toThought } from './rows.js';
import { addStepIn } from './steps.js';
import { replayAllows } from './sync-replay.js';
import {
  createAreaIn,
  createAreaInputSchema,
  createItemIn,
  createItemInputSchema,
  createTopicIn,
  createTopicInputSchema,
} from './tree.js';
import {
  areaKindSchema,
  areaStateSchema,
  idSchema,
  itemTypeSchema,
  privacySchema,
  thoughtSourceSchema,
  timestampSchema,
  titleSchema,
  type NodeView,
  type OperationContext,
  type Privacy,
  type Row,
  type Step,
  type Thought,
  type Viewer,
} from './types.js';

/**
 * Capture and resolution. A thought goes in as typed and waits in the Inbox
 * until it is resolved as the same as something, part of something, related
 * to something, or something new, or is moved to the trash. Nothing here
 * removes a thought: only emptying the trash does, for the thoughts in it and
 * the thoughts filed under what it removes.
 */

const thoughtTextSchema = z.string().max(100_000).refine((text) => text.trim() !== '', 'A thought needs some text.');

/** A title made from a thought: its first line, trimmed to fit. */
function titleFrom(text: string): string {
  const firstLine = text.trim().split('\n')[0]?.trim() ?? '';
  return firstLine.slice(0, 500);
}

function inboxThought(tx: Tx, thoughtId: string): Thought {
  const thought = requireThought(tx, thoughtId);
  if (thought.status !== 'inbox') {
    throw new RuleError('thought_resolved', 'This thought was already resolved.', {
      thoughtId,
      status: thought.status,
      resolution: thought.resolution,
    });
  }
  return thought;
}

/**
 * The thought a filing is about: one in the Inbox. Replayed from a device, one
 * the other device put in the trash (or whose capture it undid) is filed all
 * the same, and `resolveThought` takes it out of the trash.
 */
function thoughtToFile(tx: Tx, thoughtId: string): Thought {
  if (replayAllows('trashedThought')) {
    const thought = requireThought(tx, thoughtId);
    if (thought.status === 'trashed') return thought;
  }
  return inboxThought(tx, thoughtId);
}

/** A thought as whoever made the change may read it, for the result. */
function shown(tx: Tx, row: Row): Thought {
  return thoughtFor(row, tx.viewer);
}

function resolveThought(tx: Tx, thoughtId: string, resolution: string, nodeId: string, stepId: string | null = null): Thought {
  return shown(
    tx,
    updateRow(tx, 'thoughts', { id: thoughtId }, { status: 'resolved', resolution, node_id: nodeId, step_id: stepId }),
  );
}

export const captureThoughtInputSchema = z.object({
  text: thoughtTextSchema,
  device: z.string().trim().min(1).max(200).optional(),
  /** `app` or `agent`. Defaults to `agent` for an `agent:` actor and `app` otherwise; an agent's thought is always `agent`. */
  source: thoughtSourceSchema.optional(),
  /** When it was written, if not now: a note written down before it reached Atlas. */
  capturedAt: timestampSchema.optional(),
  /** How many match candidates to return. Zero skips matching. */
  matchLimit: z.number().int().min(0).max(50).default(4),
  /** Which agents may read it. Only the user may set this. */
  privacy: privacySchema.optional(),
});
export type CaptureThoughtInput = z.input<typeof captureThoughtInputSchema>;

export interface CaptureResult {
  readonly thought: Thought;
  /** Existing nodes this thought may repeat, best first. */
  readonly matches: MatchCandidate[];
}

/** Stores a thought exactly as typed and returns what it may repeat. */
export function captureThought(
  db: AtlasDb,
  ctx: OperationContext,
  input: CaptureThoughtInput,
  /** Who will read the matches. An agent is not shown nodes it may not read. */
  options: { viewer?: Viewer } = {},
): CaptureResult {
  const parsed = parseInput(captureThoughtInputSchema, input);
  const thought = mutate(db, ctx, 'thought.capture', (tx) => {
    if (parsed.privacy !== undefined) requireUserForPrivacy(tx.actor, 'a thought');
    return toThought(
      insertRow(tx, 'thoughts', {
        id: tx.newId(),
        text: parsed.text,
        captured_at: parsed.capturedAt ?? tx.now,
        device: parsed.device ?? null,
        source: tx.actor.startsWith('agent:') ? 'agent' : (parsed.source ?? 'app'),
        status: 'inbox',
        privacy: parsed.privacy ?? null,
      }),
    );
  });
  // The stricter of what the caller asks for and what its actor allows.
  const viewer = stricterViewer(options.viewer, ctx.actor.startsWith('agent:') ? 'agent' : ctx.viewer);
  const matches =
    parsed.matchLimit === 0
      ? []
      : findMatches(
          db,
          { text: parsed.text, limit: parsed.matchLimit },
          { ...(ctx.now ? { now: ctx.now } : {}), ...(viewer ? { viewer } : {}) },
        );
  return { thought, matches };
}

export const editThoughtInputSchema = z.object({ thoughtId: idSchema, text: thoughtTextSchema });
export type EditThoughtInput = z.input<typeof editThoughtInputSchema>;

/** Changes a thought's wording. The earlier wording stays in the event log. */
export function editThought(db: AtlasDb, ctx: OperationContext, input: EditThoughtInput): Thought {
  const parsed = parseInput(editThoughtInputSchema, input);
  return mutate(db, ctx, 'thought.edit', (tx) => {
    requireThought(tx, parsed.thoughtId);
    return shown(tx, updateRow(tx, 'thoughts', { id: parsed.thoughtId }, { text: parsed.text }));
  });
}

// ------------------------------------------------------------------- same

export const resolveAsSameInputSchema = z.object({ thoughtId: idSchema, nodeId: idSchema });
export type ResolveAsSameInput = z.input<typeof resolveAsSameInputSchema>;

export interface ResolveAsSameResult {
  readonly thought: Thought;
  readonly node: NodeView;
  /**
   * The node was already finished. The repeat is still counted; the caller
   * can offer "You finished this. Do it again?" and call `doAgain`.
   */
  readonly wasDone: boolean;
  readonly doneAt: string | null;
}

/**
 * The thought repeats an existing node. Nothing is created: the thought is
 * attached to the node as one of its originals and the node's repeat count
 * goes up by one.
 */
export function resolveAsSame(db: AtlasDb, ctx: OperationContext, input: ResolveAsSameInput): ResolveAsSameResult {
  const parsed = parseInput(resolveAsSameInputSchema, input);
  return mutate(db, ctx, 'thought.resolve.same', (tx) => {
    thoughtToFile(tx, parsed.thoughtId);
    const node = requireNode(tx.db, parsed.nodeId, tx);
    updateRow(tx, 'nodes', { id: node.id }, { repeat_count: node.repeatCount + 1 });
    const thought = resolveThought(tx, parsed.thoughtId, 'same', node.id);
    return { thought, node: loadNode(tx.db, node.id, tx), wasDone: node.status === 'done', doneAt: node.doneAt };
  });
}

// ------------------------------------------------------------------- part

export const resolveAsPartInputSchema = z.object({
  thoughtId: idSchema,
  nodeId: idSchema,
  /**
   * `note` appends the thought's text to the node's body. `step` added a
   * checklist line; it is refused now, and kept, as the default too, so that
   * an operation made before steps were withdrawn still replays as it ran.
   */
  as: z.enum(['step', 'note']).default('step'),
  /** For `step`: its title. Defaults to the thought's first line. */
  title: titleSchema.optional(),
});
export type ResolveAsPartInput = z.input<typeof resolveAsPartInputSchema>;

export interface ResolveAsPartResult {
  readonly thought: Thought;
  readonly node: NodeView;
  readonly step: Step | null;
}

/** The thought belongs inside an existing node: its text goes to the node's notes. */
export function resolveAsPart(db: AtlasDb, ctx: OperationContext, input: ResolveAsPartInput): ResolveAsPartResult {
  const parsed = parseInput(resolveAsPartInputSchema, input);
  return mutate(db, ctx, 'thought.resolve.part', (tx) => {
    const thought = thoughtToFile(tx, parsed.thoughtId);
    const node = requireNode(tx.db, parsed.nodeId, tx);
    const step = addPartIn(tx, node, parsed, thought);
    const resolved = resolveThought(tx, thought.id, 'part', node.id, step?.id ?? null);
    return { thought: resolved, node: loadNode(tx.db, node.id, tx), step };
  });
}

/** Adds the step, or appends the thought as a note to the body. */
function addPartIn(tx: Tx, node: NodeView, parsed: z.output<typeof resolveAsPartInputSchema>, thought: Thought): Step | null {
  if (parsed.as === 'step') {
    if (node.kind !== 'item') {
      throw new RuleError('wrong_kind', `Only an item holds steps, and "${node.title}" is ${node.kind}.`, {
        nodeId: node.id,
      });
    }
    return addStepIn(tx, node.id, parsed.title ?? titleFrom(thought.text));
  }
  const note = thought.text.trim();
  updateRow(tx, 'nodes', { id: node.id }, {
    body: node.body === null || node.body.trim() === '' ? note : `${node.body}\n\n${note}`,
  });
  return null;
}

// ---------------------------------------------------------------- related

export const resolveAsRelatedInputSchema = z.object({
  thoughtId: idSchema,
  /** The existing node this thought is related to. */
  relatedNodeId: idSchema,
  /** Where the new item goes. Defaults to the related node's topic. */
  topicId: idSchema.optional(),
  title: titleSchema.optional(),
  itemType: itemTypeSchema.optional(),
});
export type ResolveAsRelatedInput = z.input<typeof resolveAsRelatedInputSchema>;

export interface ResolveAsNodeResult {
  readonly thought: Thought;
  /** The node the thought became. */
  readonly node: NodeView;
}

/**
 * The thought is its own item, related to an existing node. Creates the
 * item and links the two in both directions.
 */
export function resolveAsRelated(db: AtlasDb, ctx: OperationContext, input: ResolveAsRelatedInput): ResolveAsNodeResult {
  const parsed = parseInput(resolveAsRelatedInputSchema, input);
  return mutate(db, ctx, 'thought.resolve.related', (tx) => {
    const thought = thoughtToFile(tx, parsed.thoughtId);
    const node = createRelatedIn(tx, parsed, thought);
    return { thought: resolveThought(tx, thought.id, 'related', node.id), node };
  });
}

function createRelatedIn(tx: Tx, parsed: z.output<typeof resolveAsRelatedInputSchema>, thought: Thought): NodeView {
  const related = requireNode(tx.db, parsed.relatedNodeId, tx);
  const topicId = parsed.topicId ?? related.topicId;
  if (topicId === null) {
    throw new RuleError('bad_parent', `"${related.title}" is an area. Say which topic the new item goes in.`, {
      nodeId: related.id,
    });
  }
  const node = createItemIn(
    tx,
    createItemInputSchema.parse({ topicId, title: parsed.title ?? titleFrom(thought.text), itemType: parsed.itemType }),
  );
  linkRelatedIn(tx, node.id, related.id);
  return node;
}

// -------------------------------------------------------------------- new

export const newNodeTargetSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('item'),
      topicId: idSchema,
      title: titleSchema.optional(),
      itemType: itemTypeSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('topic'),
      areaId: idSchema,
      title: titleSchema.optional(),
      isProject: z.boolean().optional(),
      defaultType: itemTypeSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('area'),
      title: titleSchema.optional(),
      areaKind: areaKindSchema,
      areaState: areaStateSchema.optional(),
      starterTopics: z.boolean().optional(),
    })
    .strict(),
]);
export type NewNodeTarget = z.input<typeof newNodeTargetSchema>;

export const resolveAsNewInputSchema = z.object({ thoughtId: idSchema, as: newNodeTargetSchema });
export type ResolveAsNewInput = z.input<typeof resolveAsNewInputSchema>;

/**
 * The thought is something new: an item in a topic, a topic in an area, or
 * an area. The title defaults to the thought's first line, and the thought
 * is kept as the new node's original.
 */
export function resolveAsNew(db: AtlasDb, ctx: OperationContext, input: ResolveAsNewInput): ResolveAsNodeResult {
  const parsed = parseInput(resolveAsNewInputSchema, input);
  return mutate(db, ctx, 'thought.resolve.new', (tx) => {
    const thought = thoughtToFile(tx, parsed.thoughtId);
    const node = createNewIn(tx, parsed.as, thought);
    return { thought: resolveThought(tx, thought.id, 'new', node.id), node };
  });
}

function createNewIn(tx: Tx, target: z.output<typeof newNodeTargetSchema>, thought: Thought): NodeView {
  const title = target.title ?? titleFrom(thought.text);
  if (target.kind === 'item') {
    return createItemIn(tx, createItemInputSchema.parse({ topicId: target.topicId, title, itemType: target.itemType }));
  }
  if (target.kind === 'topic') {
    return createTopicIn(
      tx,
      createTopicInputSchema.parse({
        areaId: target.areaId,
        title,
        isProject: target.isProject,
        defaultType: target.defaultType,
      }),
    );
  }
  return createAreaIn(
    tx,
    createAreaInputSchema.parse({
      title,
      areaKind: target.areaKind,
      areaState: target.areaState,
      starterTopics: target.starterTopics,
    }),
  );
}

// ------------------------------------------------------------------ trash

export const thoughtIdInputSchema = z.object({ thoughtId: idSchema });
export type ThoughtIdInput = z.input<typeof thoughtIdInputSchema>;

/**
 * Moves a thought from the Inbox to the trash. `returnThoughtToInbox` brings
 * it back as it was; `emptyTrash` deletes it for good.
 */
export function trashThought(db: AtlasDb, ctx: OperationContext, input: ThoughtIdInput): Thought {
  const parsed = parseInput(thoughtIdInputSchema, input);
  return mutate(db, ctx, 'thought.trash', (tx) => {
    inboxThought(tx, parsed.thoughtId);
    return shown(tx, updateRow(tx, 'thoughts', { id: parsed.thoughtId }, THOUGHT_IN_TRASH));
  });
}

export const setThoughtPrivacyInputSchema = z.object({
  thoughtId: idSchema,
  /** Null clears it: the thought is then as private as the node it is filed under, or open in the Inbox. */
  privacy: privacySchema.nullable(),
});
export type SetThoughtPrivacyInput = z.input<typeof setThoughtPrivacyInputSchema>;

/** Sets or clears a thought's own privacy. Only the user may. */
export function setThoughtPrivacy(db: AtlasDb, ctx: OperationContext, input: SetThoughtPrivacyInput): Thought {
  const parsed = parseInput(setThoughtPrivacyInputSchema, input);
  return mutate(db, ctx, 'thought.privacy', (tx) => {
    requireThought(tx, parsed.thoughtId);
    requireUserForPrivacy(tx.actor, 'a thought');
    return shown(tx, updateRow(tx, 'thoughts', { id: parsed.thoughtId }, { privacy: parsed.privacy }));
  });
}

/**
 * Puts a resolved or trashed thought back in the Inbox to be resolved
 * again. It keeps the stricter of its own privacy and the node's, so taking
 * it out of a private node never exposes it.
 */
export function returnThoughtToInbox(db: AtlasDb, ctx: OperationContext, input: ThoughtIdInput): Thought {
  const parsed = parseInput(thoughtIdInputSchema, input);
  return mutate(db, ctx, 'thought.reopen', (tx) => {
    const thought = requireThought(tx, parsed.thoughtId);
    if (thought.status === 'inbox') throw new RuleError('invalid_input', 'This thought is already in the Inbox.');
    if (thought.resolution === 'same' && thought.nodeId !== null) {
      const node = requireNode(tx.db, thought.nodeId, tx, { allowTrashed: true });
      updateRow(tx, 'nodes', { id: node.id }, { repeat_count: Math.max(0, node.repeatCount - 1) });
    }
    const current = requireRow(tx.db, 'thoughts', thought.id);
    const patch: Row = { status: 'inbox', resolution: null, node_id: null, step_id: null };
    keepThoughtPrivate(tx, current, patch);
    return shown(tx, updateRow(tx, 'thoughts', { id: thought.id }, patch));
  });
}

// --------------------------------------------------------------- do again

/** The label on the links `doAgain` makes between an occurrence and the one before it. */
export const DONE_AGAIN_LABEL = 'done again';

export const doAgainInputSchema = z.object({
  /** The finished item to do again. */
  nodeId: idSchema,
  /** The thought that brought it back, if one did. It becomes the new item's original. */
  thoughtId: idSchema.optional(),
});
export type DoAgainInput = z.input<typeof doAgainInputSchema>;

export interface DoAgainResult {
  readonly node: NodeView;
  readonly previous: NodeView;
  readonly thought: Thought | null;
}

/**
 * "You finished this. Do it again?" Yes creates a new open occurrence next
 * to the finished one and links the two.
 */
export function doAgain(db: AtlasDb, ctx: OperationContext, input: DoAgainInput): DoAgainResult {
  const parsed = parseInput(doAgainInputSchema, input);
  return mutate(db, ctx, 'node.again', (tx) => {
    const previous = finishedItem(tx, parsed.nodeId);
    if (parsed.thoughtId !== undefined) thoughtToFile(tx, parsed.thoughtId);
    const node = occurrenceIn(tx, previous);
    const thought = parsed.thoughtId === undefined ? null : resolveThought(tx, parsed.thoughtId, 'new', node.id);
    return { node, previous: loadNode(tx.db, previous.id, tx), thought };
  });
}

function finishedItem(tx: Tx, nodeId: string): NodeView {
  const previous = requireNode(tx.db, nodeId, tx, { kind: 'item' });
  if (previous.status !== 'done' || previous.parentId === null) {
    throw new RuleError('not_done', `"${previous.title}" is not finished, so there is nothing to do again.`, {
      nodeId: previous.id,
    });
  }
  return previous;
}

/** A new open occurrence next to the finished one, linked to it, and as private: it holds the same title. */
function occurrenceIn(tx: Tx, previous: NodeView): NodeView {
  if (previous.parentId === null) throw new Error('An item always has a parent.');
  const node = createItemIn(
    tx,
    createItemInputSchema.parse({
      topicId: previous.parentId,
      title: previous.title,
      itemType: previous.itemType ?? undefined,
      place: { after: previous.id },
    }),
    // Next to it, it inherits the same. Its own privacy is copied.
    previous.privacy,
  );
  linkRelatedIn(tx, node.id, previous.id, DONE_AGAIN_LABEL);
  return node;
}

// ------------------------------------------------------------------- sync

/**
 * The label on the links between a node made by a second resolution of one
 * thought and the node the first resolution filed it under (R5).
 * `getWarnings` lists the pairs as possible duplicates; merging the two, or
 * removing the link, clears the mark.
 */
export const POSSIBLE_DUPLICATE_LABEL = 'possible duplicate';

/** A resolution that makes a node, as sync may replay it a second time. */
export type SecondResolution =
  | { readonly name: 'resolveAsNew'; readonly input: ResolveAsNewInput }
  | { readonly name: 'resolveAsRelated'; readonly input: ResolveAsRelatedInput }
  | { readonly name: 'doAgain'; readonly input: DoAgainInput };

/**
 * A second resolution of a thought the other device resolved first (R5,
 * U6). The first stands: the thought is left as it left it. The node this one
 * makes is kept, with its links, and marked as a possible duplicate of the
 * node the first filed the thought under, by a link each way. When the first
 * filed it under something this actor may not see, the node is kept unmarked.
 * A trashing is no first resolution: the filing then runs as sent
 * (`thoughtToFile`). Runs inside the conflict policy's transaction.
 */
export function resolveAgainIn(tx: Tx, second: SecondResolution): ResolveAsNodeResult {
  let thoughtId: string;
  let node: NodeView;
  if (second.name === 'doAgain') {
    const parsed = parseInput(doAgainInputSchema, second.input);
    if (parsed.thoughtId === undefined) throw new Error('A second resolution names a thought.');
    thoughtId = parsed.thoughtId;
    requireThought(tx, thoughtId);
    node = occurrenceIn(tx, finishedItem(tx, parsed.nodeId));
  } else if (second.name === 'resolveAsRelated') {
    const parsed = parseInput(resolveAsRelatedInputSchema, second.input);
    thoughtId = parsed.thoughtId;
    node = createRelatedIn(tx, parsed, requireThought(tx, thoughtId));
  } else {
    const parsed = parseInput(resolveAsNewInputSchema, second.input);
    thoughtId = parsed.thoughtId;
    node = createNewIn(tx, parsed.as, requireThought(tx, thoughtId));
  }
  const thought = requireThought(tx, thoughtId);
  const first = thought.nodeId;
  // Two occurrences of one finished item are already linked as done again; a link holds one label.
  const linked = first !== null && selectRow(tx.db, `SELECT 1 AS found FROM links WHERE from_node = :a AND to_kind = 'node' AND to_ref = :b`, { a: node.id, b: first });
  if (first !== null && first !== node.id && !linked && canSeeNode(tx, first)) {
    linkRelatedIn(tx, node.id, first, POSSIBLE_DUPLICATE_LABEL);
  }
  return { thought, node: loadNode(tx.db, node.id, tx) };
}

function canSeeNode(tx: Tx, nodeId: string): boolean {
  try {
    requireNode(tx.db, nodeId, tx, { allowTrashed: true });
    return true;
  } catch (error) {
    if (error instanceof RuleError) return false;
    throw error;
  }
}

/**
 * A second `resolveAsPart` of a thought the other device resolved first (U6):
 * the step it adds, or the note it appends, is kept, so what each device made
 * is kept; the thought is left as the first left it. A step cannot carry a
 * link, so it is not marked. Runs inside the conflict policy's transaction.
 */
export function partAgainIn(tx: Tx, input: ResolveAsPartInput): ResolveAsPartResult {
  const parsed = parseInput(resolveAsPartInputSchema, input);
  const thought = requireThought(tx, parsed.thoughtId);
  const node = requireNode(tx.db, parsed.nodeId, tx);
  const step = addPartIn(tx, node, parsed, thought);
  return { thought, node: loadNode(tx.db, node.id, tx), step };
}

/**
 * A thought resolved as the same as, or part of, an item that became a step
 * on the other device, when its topic was demoted (U4). It is filed as
 * part of the item that now holds the step, with `step_id` set, which is what
 * the demotion did with that item's own thoughts. Runs inside the conflict
 * policy's transaction.
 */
export function fileUnderStepIn(tx: Tx, thoughtId: string, stepId: string, keep?: KeptNote): ResolveAsPartResult {
  const thought = thoughtToFile(tx, thoughtId);
  const step = toStep(requireRow(tx.db, 'steps', stepId));
  const item = requireNode(tx.db, step.itemId, tx);
  resolveThought(tx, thought.id, 'part', item.id, step.id);
  // What was typed with the resolution (a title for a step of its own) cannot become a step of a step; the note keeps it.
  const resolved = keep === undefined ? requireThought(tx, thought.id) : noteThoughtIn(tx, thought.id, keep);
  return { thought: resolved, node: loadNode(tx.db, item.id, tx), step };
}

/** A note the conflict policy adds to a thought, with the id of what it names (`thoughts.note_about`). */
export interface KeptNote {
  readonly note: string;
  /** The stricter of the thought's privacy and this. Null leaves the thought's own. */
  readonly privacy: Privacy | null;
  /** The node or step the note names, so emptying the trash or a scrub can mask it. Null when it names none. */
  readonly about: string | null;
}

export interface InboxRedirect extends KeptNote {
  /** What was typed, as the thought's text. */
  readonly text: string;
  /** A file the operation would have attached to a node; it is recorded on the new thought instead. */
  readonly attachment?: { readonly filename: string; readonly mime: string; readonly sha256: string; readonly path: string } | undefined;
}

/**
 * Captures typed text that could not go where it was aimed as a new Inbox
 * thought with a note (R3, the safe default). The thought's source is
 * the actor's, as for any capture. Runs inside the conflict policy's
 * transaction.
 */
export function captureRedirectIn(tx: Tx, redirect: InboxRedirect): Thought {
  const row = insertRow(tx, 'thoughts', {
    id: tx.newId(),
    text: redirect.text,
    captured_at: tx.now,
    source: tx.actor.startsWith('agent:') ? 'agent' : 'app',
    status: 'inbox',
    privacy: redirect.privacy === 'none' ? 'none' : null,
    note: redirect.note,
    note_about: redirect.about,
  });
  if (redirect.attachment !== undefined) {
    insertRow(tx, 'attachments', { id: tx.newId(), thought_id: String(row['id']), node_id: null, ...redirect.attachment });
  }
  return toThought(row);
}

/**
 * Adds a note to a thought: a resolution's thought kept in the Inbox, where
 * the refusal left it, or the thought standing in for something whose
 * creation went to the Inbox. A note it already had is kept above the new
 * one. Its privacy becomes the stricter of its own and the note's, and
 * `note_about` takes the note's when it had none (the conflict policy passes
 * the more private of the two otherwise). Runs inside the conflict policy's
 * transaction.
 */
export function noteThoughtIn(tx: Tx, thoughtId: string, kept: KeptNote): Thought {
  const thought = requireThought(tx, thoughtId);
  const patch: Row = { note: thought.note === null ? kept.note : `${thought.note}\n\n${kept.note}` };
  if (kept.privacy === 'none' && thought.privacy !== 'none') patch['privacy'] = 'none';
  if (kept.about !== null) patch['note_about'] = kept.about;
  return toThought(updateRow(tx, 'thoughts', { id: thought.id }, patch));
}
