import { z } from 'zod';
import { addAlias, aliasInputSchema, removeAlias } from './aliases.js';
import { addAttachment, addAttachmentInputSchema } from './attachments.js';
import {
  captureThought,
  captureThoughtInputSchema,
  doAgain,
  doAgainInputSchema,
  editThought,
  editThoughtInputSchema,
  resolveAsNew,
  resolveAsNewInputSchema,
  resolveAsPart,
  resolveAsPartInputSchema,
  resolveAsRelated,
  resolveAsRelatedInputSchema,
  resolveAsSame,
  resolveAsSameInputSchema,
  returnThoughtToInbox,
  setThoughtPrivacy,
  setThoughtPrivacyInputSchema,
  thoughtIdInputSchema,
  trashThought,
} from './capture.js';
import {
  logRoutine,
  logRoutineInputSchema,
  markDone,
  markDoneInputSchema,
  reopen,
  reopenInputSchema,
  setWaiting,
  setWaitingInputSchema,
} from './doing.js';
import { RuleError } from './errors.js';
import { parseInput, startBatch, startBatchInputSchema, type AtlasDb } from './events.js';
import { assertCanSeeAll, assertCanSeeBatch, type VisibilityRefs } from './privacy.js';
import { contextViewer } from './rows.js';
import { demoteArea, demoteAreaInputSchema, promoteTopic, promoteTopicInputSchema } from './levels.js';
import {
  addLink,
  addLinkInputSchema,
  linkRelated,
  linkRelatedInputSchema,
  removeLink,
  removeLinkInputSchema,
} from './links.js';
import {
  addListEntry,
  addListEntryInputSchema,
  addToDoNext,
  addToDoNextInputSchema,
  archiveList,
  createList,
  createListInputSchema,
  listEntryInputSchema,
  listIdInputSchema,
  removeFromDoNext,
  removeFromDoNextInputSchema,
  removeListEntry,
  pinList,
  pinListInputSchema,
  renameList,
  renameListInputSchema,
  reorderListEntry,
  reorderListEntryInputSchema,
  restoreList,
} from './lists.js';
import { scrubThought, scrubThoughtInputSchema } from './scrub.js';
import { setSetting, setSettingInputSchema } from './settings.js';
import {
  addStep,
  addStepInputSchema,
  editStep,
  editStepInputSchema,
  removeStep,
  reorderStep,
  reorderStepInputSchema,
  restoreStep,
  stepIdInputSchema,
  tickStep,
  tickStepInputSchema,
} from './steps.js';
import {
  archivePeriod,
  restorePeriod,
  carryPeriod,
  carryPeriodInputSchema,
  clearDeadline,
  clearWindow,
  clearWindowInputSchema,
  createPeriod,
  createPeriodInputSchema,
  editPeriod,
  editPeriodInputSchema,
  periodIdInputSchema,
  resolveSlip,
  resolveSlipInputSchema,
  setDeadline,
  setDeadlineInputSchema,
  setWindow,
  setWindowInputSchema,
} from './time.js';
import {
  archiveNode,
  changeItemType,
  changeItemTypeInputSchema,
  createArea,
  createAreaInputSchema,
  createItem,
  createItemInputSchema,
  createTopic,
  createTopicInputSchema,
  demoteTopic,
  demoteTopicInputSchema,
  editNode,
  editNodeInputSchema,
  emptyTrash,
  emptyTrashInputSchema,
  mergeNodes,
  mergeNodesInputSchema,
  moveNode,
  moveNodeInputSchema,
  nodeIdInputSchema,
  promoteItem,
  promoteItemInputSchema,
  renameNode,
  renameNodeInputSchema,
  reorderNode,
  reorderNodeInputSchema,
  restoreNode,
  restoreNodeInputSchema,
  setAreaState,
  setAreaStateInputSchema,
  setProject,
  setProjectInputSchema,
  trashNode,
} from './tree.js';
import { idSchema, type OperationContext } from './types.js';
import { undoBatch, undoOperation } from './undo.js';

/**
 * The registry: every operation a device can send, by the name of the
 * function it runs. Sync sends an operation as its name and one input object,
 * and the server and every copy run it through here, so each entry takes the
 * same three things: the database, the context, and the input object.
 *
 * Most functions already have that shape. The rest are adapted here without
 * changing their own signatures: `startBatch` takes the actor, device, time,
 * and operation id from the context and only `{ summary }` as input;
 * `undoBatch` takes `{ batchId }`, `undoOperation` `{ opId }` (the operation
 * to undo; the undo's own id is the context's `opId`).
 * These are the shapes the HTTP API already accepts.
 *
 * Each entry also says what an agent must be allowed to see before it runs,
 * as the HTTP routes do before they call core: the paths in its input that
 * name nodes, thoughts, steps, links, lists, batches, or operations
 * (`refs`), and whether only the user may run it (`userOnly`). An id in the
 * input that is not checked here is listed in `unchecked` with the reason,
 * so every id an input can hold is accounted for.
 *
 * Left out on purpose: `createDevice` and `revokeDevice`, which only the
 * command line on the server runs, and the seed, which every copy runs for
 * itself when it opens.
 */

/** Dotted paths into an input object (`as.topicId`, `rule.linkedTo`), by the kind of thing they name. */
export type OperationRefs = { readonly [K in keyof VisibilityRefs]?: readonly string[] };

export interface OperationDefinition<S extends z.ZodType = z.ZodType, R = unknown> {
  /** The input object's schema. `runOperation` validates against it first. */
  readonly input: S;
  /** Runs the operation. The function it calls validates the input again, as it does for any caller. */
  run(db: AtlasDb, ctx: OperationContext, input: z.input<S>): R;
  /** The exported function behind this entry. */
  readonly fn: (...args: never[]) => unknown;
  /** The ids in the input an agent must be able to see, as paths into it. */
  readonly refs: OperationRefs;
  /** Ids the input names in a way paths cannot say, such as a link's target, which is a node id only for some kinds of link. */
  readonly moreRefs?: (input: z.output<S>) => VisibilityRefs;
  /** Paths to ids in the input that are not checked here, each with the reason. */
  readonly unchecked: Readonly<Record<string, string>>;
  /** Refused for an agent, whatever it may see. */
  readonly userOnly: boolean;
}

interface Access<S extends z.ZodType> {
  readonly refs?: OperationRefs;
  readonly moreRefs?: (input: z.output<S>) => VisibilityRefs;
  readonly unchecked?: Readonly<Record<string, string>>;
  readonly userOnly?: boolean;
}

function definition<S extends z.ZodType, R>(
  input: S,
  fn: (...args: never[]) => unknown,
  run: (db: AtlasDb, ctx: OperationContext, input: z.input<S>) => R,
  access: Access<S>,
): OperationDefinition<S, R> {
  return {
    input,
    run,
    fn,
    refs: access.refs ?? {},
    ...(access.moreRefs ? { moreRefs: access.moreRefs } : {}),
    unchecked: access.unchecked ?? {},
    userOnly: access.userOnly ?? false,
  };
}

/** An entry for a function that already takes `(db, ctx, input)`. */
function direct<S extends z.ZodType, R>(
  input: S,
  fn: (db: AtlasDb, ctx: OperationContext, input: z.input<S>) => R,
  access: Access<S> = {},
): OperationDefinition<S, R> {
  return definition(input, fn, (db, ctx, value) => fn(db, ctx, value), access);
}

/** An entry whose function takes its arguments another way. */
function adapted<S extends z.ZodType, R>(
  input: S,
  fn: (...args: never[]) => unknown,
  run: (db: AtlasDb, ctx: OperationContext, input: z.input<S>) => R,
  access: Access<S> = {},
): OperationDefinition<S, R> {
  return definition(input, fn, run, access);
}

/** A sibling to place next to: the operation refuses one hidden from the reader in the words it uses for a missing one. */
const PLACE = {
  'place.before': 'checked by the operation against the siblings the reader may see',
  'place.after': 'checked by the operation against the siblings the reader may see',
} as const;
const PERIOD = 'periods are not private';

const startBatchOperationInputSchema = z.object({ summary: startBatchInputSchema.shape.summary });
const undoBatchInputSchema = z.object({ batchId: idSchema });
const undoOperationInputSchema = z.object({ opId: idSchema });

const thought = { refs: { thoughts: ['thoughtId'] } } as const;
const node = { refs: { nodes: ['nodeId'] } } as const;
const step = { refs: { steps: ['stepId'] } } as const;
const list = { refs: { lists: ['listId'] } } as const;

export const operations = {
  // Capture
  captureThought: direct(captureThoughtInputSchema, captureThought),
  editThought: direct(editThoughtInputSchema, editThought, thought),
  resolveAsSame: direct(resolveAsSameInputSchema, resolveAsSame, { refs: { thoughts: ['thoughtId'], nodes: ['nodeId'] } }),
  resolveAsPart: direct(resolveAsPartInputSchema, resolveAsPart, { refs: { thoughts: ['thoughtId'], nodes: ['nodeId'] } }),
  resolveAsRelated: direct(resolveAsRelatedInputSchema, resolveAsRelated, {
    refs: { thoughts: ['thoughtId'], nodes: ['relatedNodeId', 'topicId'] },
  }),
  resolveAsNew: direct(resolveAsNewInputSchema, resolveAsNew, {
    refs: { thoughts: ['thoughtId'], nodes: ['as.topicId', 'as.areaId'] },
  }),
  trashThought: direct(thoughtIdInputSchema, trashThought, thought),
  scrubThought: direct(scrubThoughtInputSchema, scrubThought, {
    refs: { thoughts: ['thoughtId'] },
    unchecked: {
      'also.id': 'a place by kind; only the user may scrub, so no agent reaches it',
      'also.listId': 'a list entry to scrub; only the user may scrub, so no agent reaches it',
      'also.nodeId': 'a list entry to scrub; only the user may scrub, so no agent reaches it',
    },
    userOnly: true,
  }),
  setThoughtPrivacy: direct(setThoughtPrivacyInputSchema, setThoughtPrivacy, thought),
  returnThoughtToInbox: direct(thoughtIdInputSchema, returnThoughtToInbox, thought),
  doAgain: direct(doAgainInputSchema, doAgain, { refs: { nodes: ['nodeId'], thoughts: ['thoughtId'] } }),
  // Tree
  createArea: direct(createAreaInputSchema, createArea, { unchecked: PLACE }),
  createTopic: direct(createTopicInputSchema, createTopic, { refs: { nodes: ['areaId'] }, unchecked: PLACE }),
  createItem: direct(createItemInputSchema, createItem, { refs: { nodes: ['topicId'] }, unchecked: PLACE }),
  renameNode: direct(renameNodeInputSchema, renameNode, node),
  editNode: direct(editNodeInputSchema, editNode, node),
  setAreaState: direct(setAreaStateInputSchema, setAreaState, { refs: { nodes: ['areaId'] } }),
  setProject: direct(setProjectInputSchema, setProject, { refs: { nodes: ['topicId'] } }),
  moveNode: direct(moveNodeInputSchema, moveNode, { refs: { nodes: ['nodeId', 'parentId'] }, unchecked: PLACE }),
  reorderNode: direct(reorderNodeInputSchema, reorderNode, { ...node, unchecked: PLACE }),
  changeItemType: direct(changeItemTypeInputSchema, changeItemType, { refs: { nodes: ['itemId'] } }),
  promoteItem: direct(promoteItemInputSchema, promoteItem, { refs: { nodes: ['itemId'] } }),
  demoteTopic: direct(demoteTopicInputSchema, demoteTopic, { refs: { nodes: ['topicId', 'intoTopicId'] }, unchecked: PLACE }),
  promoteTopic: direct(promoteTopicInputSchema, promoteTopic, { refs: { nodes: ['topicId'] }, unchecked: PLACE }),
  demoteArea: direct(demoteAreaInputSchema, demoteArea, { refs: { nodes: ['areaId', 'intoAreaId'] }, unchecked: PLACE }),
  mergeNodes: direct(mergeNodesInputSchema, mergeNodes, { refs: { nodes: ['loserId', 'survivorId'] } }),
  archiveNode: direct(nodeIdInputSchema, archiveNode, node),
  restoreNode: direct(restoreNodeInputSchema, restoreNode, node),
  trashNode: direct(nodeIdInputSchema, trashNode, node),
  emptyTrash: direct(emptyTrashInputSchema, emptyTrash, {
    refs: { nodes: ['nodeIds'], steps: ['stepIds'], thoughts: ['thoughtIds'] },
    userOnly: true,
  }),
  // Steps
  addStep: direct(addStepInputSchema, addStep, { refs: { nodes: ['itemId'] }, unchecked: PLACE }),
  editStep: direct(editStepInputSchema, editStep, step),
  tickStep: direct(tickStepInputSchema, tickStep, step),
  reorderStep: direct(reorderStepInputSchema, reorderStep, { ...step, unchecked: PLACE }),
  removeStep: direct(stepIdInputSchema, removeStep, step),
  restoreStep: direct(stepIdInputSchema, restoreStep, step),
  // Doing
  markDone: direct(markDoneInputSchema, markDone, node),
  reopen: direct(reopenInputSchema, reopen, node),
  logRoutine: direct(logRoutineInputSchema, logRoutine, { refs: { nodes: ['itemId'] } }),
  setWaiting: direct(setWaitingInputSchema, setWaiting, node),
  // Time
  setWindow: direct(setWindowInputSchema, setWindow, {
    refs: { nodes: ['nodeId', 'window.nodeId'] },
    unchecked: { 'window.periodId': PERIOD },
  }),
  clearWindow: direct(clearWindowInputSchema, clearWindow, node),
  setDeadline: direct(setDeadlineInputSchema, setDeadline, node),
  clearDeadline: direct(clearWindowInputSchema, clearDeadline, node),
  createPeriod: direct(createPeriodInputSchema, createPeriod),
  editPeriod: direct(editPeriodInputSchema, editPeriod, { unchecked: { periodId: PERIOD } }),
  archivePeriod: direct(periodIdInputSchema, archivePeriod, { unchecked: { periodId: PERIOD } }),
  restorePeriod: direct(periodIdInputSchema, restorePeriod, { unchecked: { periodId: PERIOD } }),
  carryPeriod: direct(carryPeriodInputSchema, carryPeriod, {
    refs: { nodes: ['nodeIds'] },
    unchecked: { fromPeriodId: PERIOD, toPeriodId: PERIOD },
  }),
  resolveSlip: direct(resolveSlipInputSchema, resolveSlip, {
    refs: { nodes: ['nodeId', 'decision.window.nodeId'] },
    unchecked: { 'decision.window.periodId': PERIOD },
  }),
  // Lists
  createList: direct(createListInputSchema, createList, {
    refs: { nodes: ['areaId', 'nodeIds', 'rule.areaId', 'rule.topicId', 'rule.linkedTo'] },
    unchecked: { 'rule.periodId': PERIOD },
  }),
  renameList: direct(renameListInputSchema, renameList, list),
  pinList: direct(pinListInputSchema, pinList, { refs: { lists: ['listId'], nodes: ['areaId'] } }),
  archiveList: direct(listIdInputSchema, archiveList, list),
  restoreList: direct(listIdInputSchema, restoreList, list),
  addListEntry: direct(addListEntryInputSchema, addListEntry, { refs: { lists: ['listId'], nodes: ['nodeId'] }, unchecked: PLACE }),
  removeListEntry: direct(listEntryInputSchema, removeListEntry, { refs: { lists: ['listId'], nodes: ['nodeId'] } }),
  reorderListEntry: direct(reorderListEntryInputSchema, reorderListEntry, {
    refs: { lists: ['listId'], nodes: ['nodeId'] },
    unchecked: PLACE,
  }),
  addToDoNext: direct(addToDoNextInputSchema, addToDoNext, { ...node, unchecked: PLACE }),
  removeFromDoNext: direct(removeFromDoNextInputSchema, removeFromDoNext, node),
  // Links, files, history, settings, shorthand
  addLink: direct(addLinkInputSchema, addLink, {
    refs: { nodes: ['fromNode'] },
    // The target is a node only for a node or person link; otherwise it is a URL, a folder, and so on.
    moreRefs: (input) => ({ nodes: input.toKind === 'node' || input.toKind === 'person' ? [input.toRef] : [] }),
  }),
  linkRelated: direct(linkRelatedInputSchema, linkRelated, { refs: { nodes: ['nodeId', 'otherId'] } }),
  removeLink: direct(removeLinkInputSchema, removeLink, { refs: { links: ['linkId'] } }),
  addAttachment: direct(addAttachmentInputSchema, addAttachment, { refs: { thoughts: ['thoughtId'], nodes: ['nodeId'] } }),
  startBatch: adapted(startBatchOperationInputSchema, startBatch, (db, ctx, input) => {
    if (ctx.batchId !== undefined) {
      throw new RuleError('invalid_input', 'A batch is started on its own, not as part of another batch.', {
        batchId: ctx.batchId,
      });
    }
    return startBatch(db, {
      actor: ctx.actor,
      summary: input.summary,
      ...(ctx.deviceId !== undefined ? { deviceId: ctx.deviceId } : {}),
      ...(ctx.now !== undefined ? { now: ctx.now } : {}),
      ...(ctx.opId !== undefined ? { opId: ctx.opId } : {}),
    });
  }),
  undoBatch: adapted(undoBatchInputSchema, undoBatch, (db, ctx, input) => undoBatch(db, ctx, input.batchId), {
    refs: { batches: ['batchId'] },
  }),
  undoOperation: adapted(undoOperationInputSchema, undoOperation, (db, ctx, input) => undoOperation(db, ctx, input.opId), {
    refs: { operations: ['opId'] },
  }),
  setSetting: direct(setSettingInputSchema, setSetting),
  addAlias: direct(aliasInputSchema, addAlias),
  removeAlias: direct(aliasInputSchema, removeAlias),
} as const;

export type OperationName = keyof typeof operations;
export type OperationInput<N extends OperationName> = z.input<(typeof operations)[N]['input']>;
export type OperationResult<N extends OperationName> = ReturnType<(typeof operations)[N]['run']>;

/** Every operation name in the registry. */
export const operationNames: readonly OperationName[] = Object.freeze(Object.keys(operations) as OperationName[]);

/** Operations that had another name in an earlier version of Atlas. They take the same input. */
const RENAMED: Readonly<Record<string, OperationName>> = { archiveThought: 'trashThought' };

/**
 * The name an operation has now, for one queued or sent under an earlier
 * name. A queued change must not be lost to a new name, so what reads a
 * queue written before (the sync path, the Android journal) asks here first.
 */
export function currentOperationName(name: string): string {
  return Object.hasOwn(RENAMED, name) ? (RENAMED[name] ?? name) : name;
}

export function isOperationName(name: string): name is OperationName {
  return Object.hasOwn(operations, name);
}

/** The values at a dotted path into an input, arrays flattened, keeping the strings. */
function valuesAt(value: unknown, path: readonly string[]): string[] {
  if (Array.isArray(value)) return value.flatMap((entry) => valuesAt(entry, path));
  if (path.length === 0) return typeof value === 'string' ? [value] : [];
  if (typeof value !== 'object' || value === null) return [];
  const [head, ...rest] = path;
  return head === undefined ? [] : valuesAt((value as Record<string, unknown>)[head], rest);
}

/** What a zod schema exposes about its own shape, as far as `inputIdPaths` needs. */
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

function idPathsIn(schema: SchemaNode, path: string): string[] {
  if ((schema as unknown) === idSchema) return [path];
  const def = schema._zod.def;
  const at = (key: string): string => (path === '' ? key : `${path}.${key}`);
  switch (def.type) {
    case 'object':
      return Object.entries(def.shape ?? {}).flatMap(([key, inner]) => idPathsIn(inner, at(key)));
    case 'array':
      return def.element ? idPathsIn(def.element, path) : [];
    case 'union':
      return [...new Set((def.options ?? []).flatMap((option) => idPathsIn(option, path)))];
    case 'intersection':
      return [def.left, def.right].flatMap((side) => (side ? idPathsIn(side, path) : []));
    case 'pipe':
      return def.in ? idPathsIn(def.in, path) : [];
    default:
      return def.innerType ? idPathsIn(def.innerType, path) : [];
  }
}

/**
 * Every dotted path in an input schema that holds an id (`idSchema`), found
 * by walking the schema: into objects, optional and default values, arrays
 * (the array's own path), and every option of a union.
 */
export function inputIdPaths(schema: z.ZodType): string[] {
  return [...new Set(idPathsIn(schema as unknown as SchemaNode, ''))];
}

/** One registry entry's access rules, for a sweep driven from the registry (the server's privacy tests). */
export interface OperationAccess {
  readonly name: OperationName;
  /** Every id path its input can hold. */
  readonly idPaths: readonly string[];
  readonly refs: OperationRefs;
  /** Whether ids beyond `refs` are found by a function of the input (a link's target). */
  readonly hasMoreRefs: boolean;
  readonly unchecked: Readonly<Record<string, string>>;
  readonly userOnly: boolean;
}

/** The access rules of every registry entry, in registry order. */
export function operationAccess(): OperationAccess[] {
  return operationNames.map((name) => {
    const entry: OperationDefinition = operations[name];
    return {
      name,
      idPaths: inputIdPaths(entry.input),
      refs: entry.refs,
      hasMoreRefs: entry.moreRefs !== undefined,
      unchecked: entry.unchecked,
      userOnly: entry.userOnly,
    };
  });
}

/** Every id an entry's input names, by kind, for `assertCanSeeAll`. */
export function operationRefs(definition: OperationDefinition, input: unknown): VisibilityRefs {
  const out: { -readonly [K in keyof VisibilityRefs]: string[] } = {};
  for (const [kind, paths] of Object.entries(definition.refs) as [keyof VisibilityRefs, readonly string[]][]) {
    out[kind] = paths.flatMap((path) => valuesAt(input, path.split('.')));
  }
  const more = definition.moreRefs?.(input) ?? {};
  for (const [kind, ids] of Object.entries(more) as [keyof VisibilityRefs, readonly string[]][]) {
    out[kind] = [...(out[kind] ?? []), ...ids];
  }
  return out;
}

/**
 * Runs an operation by name: validates the input object against the entry's
 * schema, then runs it with the context, and returns what the operation
 * returns. An unknown name is refused with `invalid_input`.
 *
 * For a context that reads as an agent, it first makes the checks the HTTP
 * routes make, so this is no way around them: the batch the context names
 * must be one the agent may see, a user-only operation is `forbidden`, and
 * every id the input names must be visible to the agent. A hidden thing is
 * refused with `not_found`, in the words an unknown id gets.
 */
export function runOperation<N extends OperationName>(
  db: AtlasDb,
  ctx: OperationContext,
  name: N,
  input: OperationInput<N>,
): OperationResult<N>;
export function runOperation(db: AtlasDb, ctx: OperationContext, name: string, input: unknown): unknown;
export function runOperation(db: AtlasDb, ctx: OperationContext, name: string, input: unknown): unknown {
  if (!isOperationName(name)) {
    throw new RuleError('invalid_input', `There is no operation named "${name}".`, { name });
  }
  const entry: OperationDefinition = operations[name];
  const agent = contextViewer(ctx) === 'agent';
  if (agent) {
    if (ctx.batchId !== undefined) assertCanSeeBatch(db, 'agent', parseInput(idSchema, ctx.batchId));
    if (entry.userOnly) throw new RuleError('forbidden', 'This is not open to agents.', { operation: name });
  }
  const parsed = parseInput(entry.input, input);
  if (agent) assertCanSeeAll(db, 'agent', operationRefs(entry, parsed));
  return entry.run(db, ctx, input);
}
