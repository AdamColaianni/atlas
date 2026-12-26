import type { z } from 'zod';
import type { OperationName, operations } from './operations.js';

/**
 * The text someone typed that each operation carries, for the safe default
 * in docs/sync-operations.md: when the server cannot apply an operation, its
 * typed text goes to the Inbox with a note, and an operation with none is
 * dropped. One entry per operation in the registry, so a new operation cannot
 * be added without saying what it carries (the compiler holds the keys to
 * the registry's, and a test checks the same).
 *
 * `text` becomes the Inbox thought's text. `details` is typed detail the text
 * does not carry (a link's label beside its URL, an item's fields), written
 * into the note. For an operation that resolves a thought, the thought itself
 * holds what was typed and stays in the Inbox; `text` is then only what was
 * typed besides it (a title for the new item or step).
 */

export interface TypedText {
  readonly text: string | null;
  readonly details: readonly string[];
}

export type ParsedInput<N extends OperationName> = z.output<(typeof operations)[N]['input']>;

const NONE: TypedText | null = null;

function typed(text: string | null | undefined, details: readonly string[] = []): TypedText | null {
  const kept = text === null || text === undefined || text.trim() === '' ? null : text;
  if (kept === null && details.length === 0) return null;
  return { text: kept, details };
}

/** A title, then a body after a blank line, as section 4.3 asks for a new node. */
function titleAndBody(title: string, body: string | null | undefined): string {
  return body === null || body === undefined || body.trim() === '' ? title : `${title}\n\n${body}`;
}

/** Fields as "key: value" lines, for a note or, when they are all that was typed, a thought. */
export function fieldLines(fields: Readonly<Record<string, unknown>> | undefined): string[] {
  if (fields === undefined) return [];
  return Object.entries(fields).map(([key, value]) =>
    value === null ? `${key}: (removed)` : `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`,
  );
}

type Extractors = { readonly [N in OperationName]: (input: ParsedInput<N>) => TypedText | null };

export const typedTextOf: Extractors = {
  // Capture
  captureThought: (input) => typed(input.text),
  editThought: (input) => typed(input.text),
  resolveAsSame: () => NONE,
  resolveAsPart: (input) => typed(input.title),
  resolveAsRelated: (input) => typed(input.title),
  resolveAsNew: (input) => typed(input.as.title),
  trashThought: () => NONE,
  setThoughtPrivacy: () => NONE,
  returnThoughtToInbox: () => NONE,
  // A scrub removes text; it carries none to keep.
  scrubThought: () => NONE,
  // `doAgain` copies the old title; nothing new was typed.
  doAgain: () => NONE,
  // Tree
  createArea: (input) => typed(titleAndBody(input.title, input.body)),
  createTopic: (input) => typed(titleAndBody(input.title, input.body)),
  createItem: (input) => typed(titleAndBody(input.title, input.body), fieldLines(input.fields).map((line) => `Field ${line}`)),
  renameNode: (input) => typed(input.title),
  editNode: (input) => {
    const fields = fieldLines(input.fields);
    if (typeof input.body === 'string' && input.body.trim() !== '') return typed(input.body, fields.map((line) => `Field ${line}`));
    return fields.length > 0 ? typed(fields.join('\n')) : NONE;
  },
  setAreaState: () => NONE,
  setProject: () => NONE,
  moveNode: () => NONE,
  reorderNode: () => NONE,
  changeItemType: (input) => {
    const fields = fieldLines(input.fields);
    return fields.length > 0 ? typed(fields.join('\n')) : NONE;
  },
  promoteItem: () => NONE,
  demoteTopic: () => NONE,
  promoteTopic: () => NONE,
  demoteArea: () => NONE,
  mergeNodes: () => NONE,
  archiveNode: () => NONE,
  restoreNode: () => NONE,
  trashNode: () => NONE,
  emptyTrash: () => NONE,
  // Steps
  addStep: (input) => typed(input.title),
  editStep: (input) => typed(input.title),
  tickStep: () => NONE,
  reorderStep: () => NONE,
  removeStep: () => NONE,
  restoreStep: () => NONE,
  // Doing
  markDone: () => NONE,
  reopen: () => NONE,
  logRoutine: () => NONE,
  setWaiting: (input) => typed(input.waitingOn),
  // Time
  setWindow: () => NONE,
  clearWindow: () => NONE,
  setDeadline: () => NONE,
  clearDeadline: () => NONE,
  createPeriod: (input) => typed(input.title),
  editPeriod: (input) => typed(input.title),
  archivePeriod: () => NONE,
  restorePeriod: () => NONE,
  carryPeriod: () => NONE,
  resolveSlip: () => NONE,
  // Lists
  createList: (input) => typed(input.title),
  renameList: (input) => typed(input.title),
  pinList: (input) => typed(input.title),
  archiveList: () => NONE,
  restoreList: () => NONE,
  addListEntry: (input) => typed(input.note),
  removeListEntry: () => NONE,
  reorderListEntry: () => NONE,
  addToDoNext: () => NONE,
  removeFromDoNext: () => NONE,
  // Links, files, history, settings, shorthand
  addLink: (input) =>
    // A node or person link's target is an id, not typed text; only its label was typed.
    input.toKind === 'node' || input.toKind === 'person'
      ? typed(input.label)
      : typed(input.toRef, input.label === undefined ? [] : [`Label: ${input.label}`]),
  linkRelated: (input) => typed(input.label),
  removeLink: () => NONE,
  addAttachment: (input) => typed(`File: ${input.filename}`),
  startBatch: (input) => typed(input.summary),
  undoBatch: () => NONE,
  undoOperation: () => NONE,
  // A setting is a choice, not something written: a refused or repeated one is dropped.
  setSetting: () => NONE,
  addAlias: (input) => typed(`${input.term} → ${input.expansion}`),
  removeAlias: () => NONE,
};

/** The typed text an operation's parsed input carries, or null when it carries none. */
export function typedText<N extends OperationName>(name: N, input: ParsedInput<N>): TypedText | null {
  const extract = typedTextOf[name] as (input: ParsedInput<N>) => TypedText | null;
  return extract(input);
}

// ------------------------------------------------------------ edited places

/** One place typed text sits: a column of a row. A list entry's id is `listId|nodeId`. */
export interface TextPlace {
  readonly table: string;
  readonly entityId: string;
  readonly column: string;
}

const NO_PLACES: readonly TextPlace[] = [];

type Placers = { readonly [N in OperationName]: (input: ParsedInput<N>) => readonly TextPlace[] };

const none = (): readonly TextPlace[] => NO_PLACES;
const thoughtText = (thoughtId: string | undefined): readonly TextPlace[] =>
  thoughtId === undefined ? NO_PLACES : [{ table: 'thoughts', entityId: thoughtId, column: 'text' }];

/**
 * The existing places each operation writes its typed text into, for the
 * one rule that drops typed text: an edit of a place a scrub erased, made by
 * a device that had not seen the scrub, may carry the very text the scrub
 * removed (`sync-policy.ts`). An operation that only creates rows names no
 * place here, with one exception: text typed while resolving or adding to a
 * thought counts as aimed at that thought's text, since it is most often the
 * thought's own wording. One entry per operation in the registry, so a new
 * operation cannot be added without saying where its text goes.
 */
export const editedPlacesOf: Placers = {
  // Capture
  captureThought: none,
  editThought: (input) => thoughtText(input.thoughtId),
  resolveAsSame: (input) => thoughtText(input.thoughtId),
  resolveAsPart: (input) => thoughtText(input.thoughtId),
  resolveAsRelated: (input) => thoughtText(input.thoughtId),
  resolveAsNew: (input) => thoughtText(input.thoughtId),
  trashThought: none,
  setThoughtPrivacy: none,
  returnThoughtToInbox: none,
  scrubThought: none,
  doAgain: none,
  // Tree
  createArea: none,
  createTopic: none,
  createItem: none,
  renameNode: (input) => [{ table: 'nodes', entityId: input.nodeId, column: 'title' }],
  editNode: (input) => [
    ...(input.body !== undefined ? [{ table: 'nodes', entityId: input.nodeId, column: 'body' }] : []),
    ...(input.fields !== undefined ? [{ table: 'nodes', entityId: input.nodeId, column: 'fields' }] : []),
  ],
  setAreaState: none,
  setProject: none,
  moveNode: none,
  reorderNode: none,
  changeItemType: (input) => (input.fields !== undefined ? [{ table: 'nodes', entityId: input.itemId, column: 'fields' }] : NO_PLACES),
  promoteItem: none,
  demoteTopic: none,
  promoteTopic: none,
  demoteArea: none,
  mergeNodes: none,
  archiveNode: none,
  restoreNode: none,
  trashNode: none,
  emptyTrash: none,
  // Steps
  addStep: none,
  editStep: (input) => [{ table: 'steps', entityId: input.stepId, column: 'title' }],
  tickStep: none,
  reorderStep: none,
  removeStep: none,
  restoreStep: none,
  // Doing
  markDone: none,
  reopen: none,
  logRoutine: none,
  // "Waiting on" is kept in the node's fields.
  setWaiting: (input) => [{ table: 'nodes', entityId: input.nodeId, column: 'fields' }],
  // Time
  setWindow: none,
  clearWindow: none,
  setDeadline: none,
  clearDeadline: none,
  createPeriod: none,
  editPeriod: (input) => [{ table: 'periods', entityId: input.periodId, column: 'title' }],
  archivePeriod: none,
  restorePeriod: none,
  carryPeriod: none,
  resolveSlip: none,
  // Lists
  createList: none,
  renameList: (input) => [{ table: 'lists', entityId: input.listId, column: 'title' }],
  pinList: (input) => (input.title === undefined ? NO_PLACES : [{ table: 'lists', entityId: input.listId, column: 'title' }]),
  archiveList: none,
  restoreList: none,
  // An entry already on the list takes the note, or the note goes to the Inbox.
  addListEntry: (input) => [{ table: 'list_entries', entityId: `${input.listId}|${input.nodeId}`, column: 'note' }],
  removeListEntry: none,
  reorderListEntry: none,
  addToDoNext: none,
  removeFromDoNext: none,
  // Links, files, history, settings, shorthand
  addLink: none,
  linkRelated: none,
  removeLink: none,
  addAttachment: (input) => thoughtText(input.thoughtId),
  startBatch: none,
  undoBatch: none,
  undoOperation: none,
  setSetting: none,
  addAlias: none,
  removeAlias: none,
};

/** The existing places an operation's typed text is aimed at. */
export function editedPlaces<N extends OperationName>(name: N, input: ParsedInput<N>): readonly TextPlace[] {
  const place = editedPlacesOf[name] as (input: ParsedInput<N>) => readonly TextPlace[];
  return place(input);
}
