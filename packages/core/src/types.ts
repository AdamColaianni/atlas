import { z } from 'zod';
import { isDateString } from './dates.js';

/**
 * Entity shapes, as zod schemas and the types inferred from them. The server,
 * the agent tools, and the screens import these instead of redefining them.
 * Property names are camelCase; the database columns are the snake_case
 * equivalents.
 */

// ---------------------------------------------------------------- scalars

/**
 * An id: a ULID, 26 characters of Crockford base 32 in upper case (the Do
 * next list's fixed id has the same shape). Anything else is refused before
 * it reaches a query or a URL path, so an id can never be `..` or hold a `/`.
 */
export const idSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, 'Expected an id: 26 letters and digits (a ULID).');
export const dateSchema = z.string().refine(isDateString, 'Expected a date as YYYY-MM-DD.');
export const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Expected a month as YYYY-MM.');
export const timestampSchema = z.iso.datetime();
export const titleSchema = z.string().trim().min(1).max(500);
export const jsonObjectSchema = z.record(z.string(), z.unknown());

export const nodeKindSchema = z.enum(['area', 'topic', 'item']);
/** An area is current or reference. Whether it is archived is `archivedAt`, which is separate. */
export const areaStateSchema = z.enum(['current', 'reference']);
export const areaKindSchema = z.enum(['role', 'asset', 'area', 'work', 'reference', 'period']);
export const itemTypeSchema = z.enum([
  'task',
  'routine',
  'fact',
  'link',
  'person',
  'date',
  'idea',
  'keepsake',
  'file',
  'secret_pointer',
]);
export const statusSchema = z.enum(['open', 'waiting', 'done']);
export const windowKindSchema = z.enum(['day', 'week', 'month', 'period', 'relative', 'someday']);
export const privacySchema = z.enum(['any', 'none']);
export const thoughtSourceSchema = z.enum(['app', 'agent']);
export const thoughtStatusSchema = z.enum(['inbox', 'resolved', 'trashed']);
export const resolutionSchema = z.enum(['same', 'part', 'related', 'new']);
export const listKindSchema = z.enum(['manual', 'rule', 'period', 'system']);
export const linkKindSchema = z.enum(['node', 'url', 'folder', 'repo', 'person', 'thread']);

/**
 * The name of an agent acting through the desktop: lowercase letters, digits,
 * "-" and "_", starting with a letter or digit, at most 40 characters.
 */
export const agentNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'An agent name is 1 to 40 lowercase letters, digits, "-" and "_", starting with a letter or digit.');

/**
 * Who made a change: `user` (the one person, on any device), `agent:<name>`,
 * or `system` (the application by itself). The device a change came from is
 * recorded beside the actor, not in it.
 */
export const actorSchema = z
  .string()
  .regex(/^(user|agent:[a-z0-9][a-z0-9_-]{0,39}|system)$/, 'Expected user, agent:<name>, or system.');

/** Who is reading. The user sees everything; an agent sees only what privacy `any` allows. */
export const viewerSchema = z.enum(['user', 'agent']);

export type NodeKind = z.infer<typeof nodeKindSchema>;
export type AreaState = z.infer<typeof areaStateSchema>;
export type AreaKind = z.infer<typeof areaKindSchema>;
export type ItemType = z.infer<typeof itemTypeSchema>;
export type Status = z.infer<typeof statusSchema>;
export type WindowKind = z.infer<typeof windowKindSchema>;
export type Privacy = z.infer<typeof privacySchema>;
export type ThoughtSource = z.infer<typeof thoughtSourceSchema>;
export type ThoughtStatus = z.infer<typeof thoughtStatusSchema>;
export type Resolution = z.infer<typeof resolutionSchema>;
export type ListKind = z.infer<typeof listKindSchema>;
export type LinkKind = z.infer<typeof linkKindSchema>;
export type Actor = z.infer<typeof actorSchema>;
export type Viewer = z.infer<typeof viewerSchema>;
export type JsonObject = z.infer<typeof jsonObjectSchema>;

/** Item types that are things to do and so carry a status. */
export const DOABLE_ITEM_TYPES: readonly ItemType[] = ['task', 'routine'];

// --------------------------------------------------------------- entities

export const nodeSchema = z.object({
  id: idSchema,
  kind: nodeKindSchema,
  parentId: idSchema.nullable(),
  title: z.string(),
  body: z.string().nullable(),
  position: z.string(),
  areaState: areaStateSchema.nullable(),
  areaKind: areaKindSchema.nullable(),
  isProject: z.boolean().nullable(),
  defaultType: itemTypeSchema.nullable(),
  itemType: itemTypeSchema.nullable(),
  fields: jsonObjectSchema,
  status: statusSchema.nullable(),
  doneAt: z.string().nullable(),
  windowKind: windowKindSchema.nullable(),
  windowStart: z.string().nullable(),
  windowEnd: z.string().nullable(),
  periodId: idSchema.nullable(),
  /** For a relative window: the node whose date the window counts back from. */
  relativeTo: idSchema.nullable(),
  relativeDays: z.number().int().nullable(),
  deadline: z.string().nullable(),
  repeatCount: z.number().int(),
  slipCount: z.number().int(),
  privacy: privacySchema.nullable(),
  archivedAt: z.string().nullable(),
  trashedAt: z.string().nullable(),
  mergedInto: idSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Node = z.infer<typeof nodeSchema>;

/** One turn of a routine's rhythm: so many days, or so many calendar months. */
export const rhythmStepSchema = z.object({ unit: z.enum(['day', 'month']), count: z.number().int().min(1) });
export type RhythmStep = z.infer<typeof rhythmStepSchema>;

/** The date of a date item, or a person's birthday. */
export const datedSchema = z.object({
  /** As stored. */
  date: z.string(),
  /** `yearly` for a birthday, and for a date item whose `fields.repeats` says so. Null for a single date. */
  repeats: z.literal('yearly').nullable(),
  /** The first day it falls on, today included. Null for a single date that has passed. */
  next: z.string().nullable(),
});
export type Dated = z.infer<typeof datedSchema>;

/**
 * A node together with what it inherits from its place in the tree. Every
 * operation and read query returns nodes in this shape.
 */
export const nodeViewSchema = nodeSchema.extend({
  areaId: idSchema,
  topicId: idSchema.nullable(),
  areaTitle: z.string(),
  topicTitle: z.string().nullable(),
  /** `Area › Topic › Item`, as far down as this node goes. */
  address: z.string(),
  /** The state of the area this node lives in. */
  homeAreaState: areaStateSchema,
  /** Archived itself, or inside an archived topic or area. */
  isArchived: z.boolean(),
  /** Trashed itself, or inside a trashed topic or area. */
  isTrashed: z.boolean(),
  /** The strictest of the node's own privacy and every ancestor's: `none` when any of them is `none`, else `any`. */
  effectivePrivacy: privacySchema,
  /**
   * Window dates after following a period or an anchor node. Null when there
   * are none, including a relative window whose anchor has no date or is in
   * the trash. For an agent, also null when the anchor is hidden from it; its
   * `relativeTo` is then null too, and it is never `slipped`.
   */
  effectiveStart: z.string().nullable(),
  effectiveEnd: z.string().nullable(),
  /** Open, and its window ended before today. */
  slipped: z.boolean(),
  /** Its deadline has passed and it is not done. */
  overdue: z.boolean(),
  /**
   * The window an item takes from its project topic: set when the item is
   * open or waiting, has no window of its own, and the topic has dates. The
   * item's own window columns stay null.
   */
  inheritedWindow: z.object({ start: z.string(), end: z.string(), topicId: idSchema }).nullable(),
  /** The item's own window reaches outside its topic's window. A warning, not an error. */
  windowOutsideTopic: z.boolean(),
  /**
   * For a routine: when it was last done, the newest `doneAt` in its log
   * (the first entry of `getNode`'s `routineLog`). Null when it was never
   * logged, and for everything that is not a routine.
   */
  lastDoneAt: z.string().nullable(),
  /**
   * For a routine: how far one turn of its rhythm goes, which is how far
   * logging it moves its `deadline`, the date it is next due. Null when its
   * rhythm is unset or not one of `RHYTHMS`, and for everything that is not
   * a routine.
   */
  rhythmStep: rhythmStepSchema.nullable(),
  /** For a date item with a date, and a person with a birthday. Null for everything else. */
  dated: datedSchema.nullable(),
});
export type NodeView = z.infer<typeof nodeViewSchema>;

export const stepSchema = z.object({
  id: idSchema,
  itemId: idSchema,
  title: z.string(),
  doneAt: z.string().nullable(),
  position: z.string(),
  removedAt: z.string().nullable(),
});
export type Step = z.infer<typeof stepSchema>;

export const thoughtSchema = z.object({
  id: idSchema,
  text: z.string(),
  capturedAt: z.string(),
  device: z.string().nullable(),
  source: thoughtSourceSchema,
  status: thoughtStatusSchema,
  resolution: resolutionSchema.nullable(),
  nodeId: idSchema.nullable(),
  stepId: idSchema.nullable(),
  /**
   * The thought's own privacy; null means `any`. What a reader may see is the
   * stricter of this and the effective privacy of the node it is filed under.
   */
  privacy: privacySchema.nullable(),
  /**
   * Written by sync when something typed on a device could not go where it
   * was aimed and came to the Inbox instead: what it was meant to be, the
   * address it was aimed at, and what happened to that place. Null otherwise,
   * and always null for an agent (`thoughtFor`).
   */
  note: z.string().nullable(),
  /**
   * The id of the node or step the note is about: what the operation was
   * aimed at, or for a create, the parent it was aimed under. Emptying the
   * trash or scrubbing a title masks a note about what it removes or scrubs.
   * Always null for an agent.
   */
  noteAbout: z.string().nullable(),
});
export type Thought = z.infer<typeof thoughtSchema>;

export const periodSchema = z.object({
  id: idSchema,
  title: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  archivedAt: z.string().nullable(),
});
export type Period = z.infer<typeof periodSchema>;

export const routineLogEntrySchema = z.object({
  id: idSchema,
  itemId: idSchema,
  doneAt: z.string(),
});
export type RoutineLogEntry = z.infer<typeof routineLogEntrySchema>;

/**
 * A rule list gathers every live item that passes all the given tests. With
 * `periodId` it starts from what belongs to that period instead, the same
 * things the period's own list holds (so a topic scheduled to the period is
 * in it too), and the other tests narrow that.
 */
export const listRuleSchema = z
  .object({
    itemType: itemTypeSchema.optional(),
    status: statusSchema.optional(),
    /**
     * The state "Kept": items that are not things to do, so have no status.
     * A key of its own and not a value of `status`: a web app from before it
     * looks up a label for the status, and its Lists screen fails on one it
     * does not know. A key it does not know it ignores.
     */
    kept: z.literal(true).optional(),
    areaId: idSchema.optional(),
    topicId: idSchema.optional(),
    /** Items with a `node` or `person` link to this node. */
    linkedTo: idSchema.optional(),
    /** What belongs to this period, as the period's own list has it. */
    periodId: idSchema.optional(),
  })
  .strict()
  .refine((rule) => rule.kept === undefined || rule.status === undefined, 'A rule names one state: a status, or kept.');
export type ListRule = z.infer<typeof listRuleSchema>;

export const listSchema = z.object({
  id: idSchema,
  title: z.string(),
  kind: listKindSchema,
  rule: listRuleSchema.nullable(),
  areaId: idSchema.nullable(),
  periodId: idSchema.nullable(),
  settings: jsonObjectSchema,
  archivedAt: z.string().nullable(),
});
export type List = z.infer<typeof listSchema>;

export const listEntrySchema = z.object({
  listId: idSchema,
  nodeId: idSchema,
  position: z.string(),
  addedAt: z.string(),
  note: z.string().nullable(),
});
export type ListEntry = z.infer<typeof listEntrySchema>;

export const linkSchema = z.object({
  id: idSchema,
  fromNode: idSchema,
  toKind: linkKindSchema,
  toRef: z.string(),
  label: z.string().nullable(),
});
export type Link = z.infer<typeof linkSchema>;

export const attachmentSchema = z.object({
  id: idSchema,
  thoughtId: idSchema.nullable(),
  nodeId: idSchema.nullable(),
  filename: z.string(),
  mime: z.string(),
  sha256: z.string(),
  path: z.string(),
});
export type Attachment = z.infer<typeof attachmentSchema>;

/** A database row as stored: snake_case columns, JSON columns still text. */
export const rowSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));
export type Row = z.infer<typeof rowSchema>;

/**
 * The device a change or a batch came from, with its name as it is now (a
 * revoked device keeps its row, so its name is still there).
 */
export const deviceRefSchema = z.object({ id: idSchema, name: z.string() });
export type DeviceRef = z.infer<typeof deviceRefSchema>;

export const eventSchema = z.object({
  seq: z.number().int(),
  id: idSchema,
  at: z.string(),
  actor: z.string(),
  /** The device the change was made from. Null for `system` and for changes made at the command line. */
  device: deviceRefSchema.nullable(),
  batchId: idSchema.nullable(),
  /** Shared by every row one operation call wrote. */
  opId: idSchema,
  /** The operation, for example `node.move` or `thought.resolve.same`. */
  op: z.string(),
  /** The table the row belongs to. */
  entity: z.string(),
  entityId: z.string(),
  /** The row before the change, or null when the row was created. */
  before: rowSchema.nullable(),
  /** The row after the change, or null when the row was removed. */
  after: rowSchema.nullable(),
});
export type AtlasEvent = z.infer<typeof eventSchema>;

export const batchSchema = z.object({
  id: idSchema,
  actor: z.string(),
  /** The device that opened the batch, or null. */
  device: deviceRefSchema.nullable(),
  summary: z.string(),
  startedAt: z.string(),
  undoneAt: z.string().nullable(),
});
export type Batch = z.infer<typeof batchSchema>;

export const deviceKindSchema = z.enum(['desktop', 'phone']);
export type DeviceKind = z.infer<typeof deviceKindSchema>;

/** A client allowed to call the server. The token hash is never part of this shape. */
export const deviceSchema = z.object({
  id: idSchema,
  name: z.string(),
  kind: deviceKindSchema,
  createdAt: z.string(),
  lastSeenAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
});
export type Device = z.infer<typeof deviceSchema>;

export const aliasSchema = z.object({ term: z.string(), expansion: z.string() });
export type Alias = z.infer<typeof aliasSchema>;

// ---------------------------------------------------------------- context

/**
 * Passed to every mutating operation. `now` is injected so tests are
 * deterministic; it defaults to the current time.
 */
export const contextSchema = z
  .object({
    actor: actorSchema,
    /**
     * The device the change is made from, recorded on every event beside the
     * actor. The server sets it from the token. Left out for `system` and for
     * changes made at the command line.
     */
    deviceId: idSchema.optional(),
    batchId: idSchema.optional(),
    now: z.date().optional(),
    /**
     * The operation's id, chosen by the device that made the change, so the
     * same operation run on a copy and on the server writes the same ids:
     * its events carry it as `op_id`, and the ids of rows it creates are
     * derived from it alone. Left out, a random one is made. An id that
     * already has events in the log is refused with `duplicate_operation`.
     */
    opId: idSchema.optional(),
    /**
     * For an operation a device sent: the last server `seq` that device had
     * applied when it made the change (0 when it had synced nothing yet).
     * Only the sync endpoint sets it, from the device's `op` message; the
     * HTTP API and the command line never do. It tells the conflict policy
     * what the device had seen, and nothing else: it makes the policy more or
     * less cautious about that device's own operation, and no check of what
     * the actor may read depends on it. Left out, an operation that reads it
     * behaves as it always did.
     */
    baseSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    /**
     * What the actor may read. Operations use it to refuse a change that would
     * reach something hidden from it (a private item inside a topic it moves).
     * An `agent:` actor always reads as `agent`; anyone else defaults to `user`.
     */
    viewer: viewerSchema.optional(),
  })
  .refine((ctx) => !(ctx.actor.startsWith('agent:') && ctx.viewer === 'user'), {
    message: 'An agent reads as an agent.',
    path: ['viewer'],
  })
  .refine((ctx) => !(ctx.actor === 'system' && ctx.deviceId !== undefined), {
    message: 'The system acts by itself, from no device.',
    path: ['deviceId'],
  });
export type OperationContext = z.infer<typeof contextSchema>;

/** Passed to every read query. */
export const readOptionsSchema = z.object({
  now: z.date().optional(),
  viewer: viewerSchema.optional(),
});
export type ReadOptions = z.infer<typeof readOptionsSchema>;

/** Where to put something among its siblings. */
export const placementSchema = z.union([
  z.literal('start'),
  z.literal('end'),
  z.object({ before: idSchema }).strict(),
  z.object({ after: idSchema }).strict(),
]);
export type Placement = z.infer<typeof placementSchema>;
