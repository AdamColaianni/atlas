import type { AtlasEvent, DeviceRef, ItemType, NodeKind, NodeView, Period, RhythmStep, Thought, WindowKind } from '@atlas/core/browser';
import { PULLED_FORWARD, SCRUBBED_MARK, isRhythm, type Rhythm } from '../core-values.js';
import type { ReadSnapshot } from '../data/store.js';
import { facadeError, type FacadeError } from '../facade/client.js';
import type { DateValue, Formatter, InstantValue } from '../format/dates.js';
import type { Route } from '../routing/routes.js';
import { plainError } from './refusals.js';

/**
 * The shapes every view model speaks: a node as a row, an address as parts,
 * a window, a thought, a history entry. Everything here is built from what
 * core returned, with no rule of its own: states and flags are core's, read
 * off the node; only labels and groupings are made here.
 */

// ----------------------------------------------------------- view models

/**
 * What a view-model hook returns: the data once it is there, and the
 * actions always. `refreshing` is true while a newer copy of the data is
 * on its way; the data shown is still the last one.
 *
 * When a read behind a ready view fails later, the view stays `ready` with
 * the last good data, and `error` says what went wrong with the newest try.
 * `retry` runs the failed reads again now (they are also tried again on
 * their own when the failure is one that can pass).
 */
export type ViewModel<Data, Actions> = (
  | { readonly status: 'loading'; readonly data: null; readonly error: null; readonly refreshing: false }
  | { readonly status: 'error'; readonly data: null; readonly error: FacadeError; readonly refreshing: false }
  | { readonly status: 'ready'; readonly data: Data; readonly error: FacadeError | null; readonly refreshing: boolean }
) & { readonly actions: Actions; readonly retry: () => void };

type AnySnapshot = ReadSnapshot<unknown>;

const UNKNOWN_FAILURE = (): FacadeError => facadeError('internal', 'The read failed.');

/**
 * The state of several reads taken together: an error if one failed with
 * nothing to show, loading until all are in, and otherwise ready, with the
 * error of a read that failed after it had data.
 */
export function readsState(snapshots: readonly AnySnapshot[]): { status: 'loading' | 'error' | 'ready'; error: FacadeError | null; refreshing: boolean } {
  const failed = snapshots.find((snapshot) => snapshot.status === 'error' && snapshot.data === undefined);
  if (failed !== undefined) return { status: 'error', error: failed.error ?? UNKNOWN_FAILURE(), refreshing: false };
  if (snapshots.some((snapshot) => snapshot.status === 'loading')) return { status: 'loading', error: null, refreshing: false };
  const stale = snapshots.find((snapshot) => snapshot.status === 'error');
  return { status: 'ready', error: stale === undefined ? null : (stale.error ?? UNKNOWN_FAILURE()), refreshing: snapshots.some((snapshot) => snapshot.refreshing) };
}

/** Builds a view model from its reads. `build` runs only when every read has data. */
export function viewModel<Data, Actions>(snapshots: readonly AnySnapshot[], actions: Actions, build: () => Data | null): ViewModel<Data, Actions> {
  const state = readsState(snapshots);
  const retry = (): void => {
    for (const snapshot of snapshots) if (snapshot.status === 'error') snapshot.retry();
  };
  if (state.status === 'error' && state.error !== null) return { status: 'error', data: null, error: state.error, refreshing: false, actions, retry };
  if (state.status !== 'ready') return { status: 'loading', data: null, error: null, refreshing: false, actions, retry };
  const data = build();
  if (data === null) return { status: 'loading', data: null, error: null, refreshing: false, actions, retry };
  return { status: 'ready', data, error: state.error, refreshing: state.refreshing, actions, retry };
}

/** A view that has nothing to show because what the address names is not there. */
export function missingView<Data, Actions>(actions: Actions, message: string, details: Readonly<Record<string, unknown>> = {}): ViewModel<Data, Actions> {
  return { status: 'error', data: null, error: plainError('not_found', message, details), refreshing: false, actions, retry: () => undefined };
}

/**
 * A typed stub for something a view needs and core or the host does not offer. It
 * holds no data, only what is missing, so a screen can leave the space and
 * nobody mistakes a guess for a fact.
 */
export interface Missing {
  readonly missing: true;
  /** What core or the facade would have to offer. */
  readonly need: string;
}

export function missing(need: string): Missing {
  return { missing: true, need };
}

// --------------------------------------------------------------- address

/** Where an address part, or a row, leads: a screen, and the item open beside it. */
export interface Destination {
  readonly route: Route;
  readonly selected: string | null;
}

/** One part of `Area › Topic › Item`. */
export interface AddressPart {
  readonly id: string;
  readonly kind: NodeKind;
  readonly title: string;
  readonly to: Destination;
}

/** The full address of a node, itself included, each part with where it leads. */
export function addressOf(node: NodeView): AddressPart[] {
  const area: Route = { name: 'area', areaId: node.areaId };
  const parts: AddressPart[] = [{ id: node.areaId, kind: 'area', title: node.areaTitle, to: { route: area, selected: null } }];
  if (node.topicId !== null && node.topicTitle !== null) {
    parts.push({ id: node.topicId, kind: 'topic', title: node.topicTitle, to: { route: area, selected: node.topicId } });
  }
  if (node.kind === 'item') parts.push({ id: node.id, kind: 'item', title: node.title, to: { route: area, selected: node.id } });
  return parts;
}

// ---------------------------------------------------------------- window

export interface WindowValue {
  /** The node's own kind of window, or `inherited` when it takes the dates of its project topic. */
  readonly kind: WindowKind | 'inherited';
  /** The dates in effect, after following a period or an anchor. Null for someday, and for a relative window whose anchor has no date. */
  readonly start: DateValue | null;
  readonly end: DateValue | null;
  /** "Wed, Mar 10", "Week of Mar 8", "March 2027", "Spring 2027", "21 days before Trip" ("before a date" when what it counts back from cannot be named), "Someday". */
  readonly label: string;
  /** "Mar 8 – 14", or null when there are no dates. */
  readonly range: string | null;
  /** For a period window. */
  readonly period: { readonly id: string; readonly title: string } | null;
  /** For a relative window: how many days, and the node it counts back from, with its title and its date. Both are null until they are read, and when it is gone or has no date. */
  readonly relative: { readonly days: number; readonly anchorId: string | null; readonly title: string | null; readonly date: DateValue | null } | null;
  /** For an inherited window: the project topic it comes from. */
  readonly fromTopicId: string | null;
  /** Today falls inside it. */
  readonly open: boolean;
  /** It ended before today. */
  readonly ended: boolean;
}

export interface DeadlineValue extends DateValue {
  /** Past, and the node is not done (core's `overdue`). */
  readonly overdue: boolean;
}

/**
 * Where a node stands, for one badge. From core's own fields, in this
 * order: done, waiting, slipped, someday, scheduled (a window with dates,
 * its own or its topic's), unscheduled. `kept` is anything that is not a
 * thing to do.
 */
export type NodeState = 'done' | 'waiting' | 'slipped' | 'someday' | 'scheduled' | 'unscheduled' | 'kept';

export interface RowContext {
  readonly format: Formatter;
  readonly periods: ReadonlyMap<string, Period>;
  /** Node ids on Do next, each with its pulled-forward mark, or null. */
  readonly doNext: ReadonlyMap<string, typeof PULLED_FORWARD | null>;
  /** Areas hidden from agents, for naming what a row is private through. Null until they are read. */
  readonly privateAreas: ReadonlySet<string> | null;
  /** What the relative windows there are count back from, by id, for naming it. Null until it is read. */
  readonly anchors?: ReadonlyMap<string, { readonly title: string; readonly date: string }> | null;
}

/** "5 days before Trip". */
export const beforeLabel = (days: number, title: string | null | undefined): string => `${days} ${days === 1 ? 'day' : 'days'} before ${title ?? 'a date'}`;

export function windowOf(node: NodeView, context: RowContext): WindowValue | null {
  const { format } = context;
  const today = format.today;
  const dated = (start: string | null, end: string | null): Pick<WindowValue, 'start' | 'end' | 'range' | 'open' | 'ended'> => ({
    start: start === null ? null : format.date(start),
    end: end === null ? null : format.date(end),
    range: start !== null && end !== null ? format.range(start, end) : null,
    open: start !== null && end !== null && start <= today && end >= today,
    ended: end !== null && end < today,
  });
  if (node.windowKind === null) {
    const inherited = node.inheritedWindow;
    if (inherited === null) return null;
    return {
      kind: 'inherited',
      ...dated(inherited.start, inherited.end),
      label: format.range(inherited.start, inherited.end),
      period: null,
      relative: null,
      fromTopicId: inherited.topicId,
    };
  }
  const base = dated(node.effectiveStart, node.effectiveEnd);
  const period = node.periodId === null ? null : (context.periods.get(node.periodId) ?? null);
  const anchor = node.windowKind !== 'relative' || node.relativeTo === null ? undefined : context.anchors?.get(node.relativeTo);
  let label: string;
  switch (node.windowKind) {
    case 'day':
      label = base.start?.label ?? 'A day';
      break;
    case 'week':
      label = node.effectiveStart === null ? 'A week' : `Week of ${format.range(node.effectiveStart, node.effectiveStart)}`;
      break;
    case 'month':
      label = node.effectiveStart === null ? 'A month' : format.month(node.effectiveStart.slice(0, 7)).label;
      break;
    case 'period':
      label = period?.title ?? 'A period';
      break;
    case 'relative':
      label = beforeLabel(node.relativeDays ?? 0, anchor?.title);
      break;
    case 'someday':
      label = 'Someday';
      break;
  }
  return {
    kind: node.windowKind,
    ...base,
    label,
    period: period === null ? null : { id: period.id, title: period.title },
    relative: node.windowKind === 'relative' ? { days: node.relativeDays ?? 0, anchorId: node.relativeTo, title: anchor?.title ?? null, date: anchor === undefined ? null : format.date(anchor.date) } : null,
    fromTopicId: null,
  };
}

export function stateOf(node: NodeView): NodeState {
  if (node.status === null) return 'kept';
  if (node.status === 'done') return 'done';
  if (node.status === 'waiting') return 'waiting';
  if (node.slipped) return 'slipped';
  if (node.windowKind === 'someday') return 'someday';
  if (node.effectiveStart !== null || node.inheritedWindow !== null) return 'scheduled';
  return 'unscheduled';
}

// ------------------------------------------------------------------- row

/** A node ready to show as one row, anywhere. */
export interface NodeRow {
  readonly id: string;
  readonly kind: NodeKind;
  readonly title: string;
  /** An item's type. Null for a topic or an area. */
  readonly itemType: ItemType | null;
  /** A project topic. */
  readonly isProject: boolean;
  /** `Area › Topic › Item`, each part with where it leads. */
  readonly address: readonly AddressPart[];
  /** The address without the node itself: where it lives. */
  readonly home: readonly AddressPart[];
  /** The same two as text, as core wrote them. */
  readonly addressLabel: string;
  readonly homeLabel: string;
  /** Where the row leads: its area's page with this node open. */
  readonly to: Destination;
  readonly state: NodeState;
  /** It is a thing to do: a task, a routine, or a project topic. Only these can be finished. */
  readonly doable: boolean;
  readonly done: boolean;
  readonly doneAt: InstantValue | null;
  /** Who or what it waits on, when it is waiting and that was said. */
  readonly waitingOn: string | null;
  readonly window: WindowValue | null;
  readonly deadline: DeadlineValue | null;
  /** How many more times the thought came back after the first. */
  readonly repeatCount: number;
  readonly slipCount: number;
  readonly flags: {
    /** Archived itself, or inside something archived. */
    readonly archived: boolean;
    readonly archivedItself: boolean;
    readonly trashed: boolean;
    /** Hidden from agents. */
    readonly private: boolean;
    readonly slipped: boolean;
    readonly overdue: boolean;
    /** Its own window reaches outside its project topic's. A warning. */
    readonly windowOutsideTopic: boolean;
    readonly onDoNext: boolean;
    /** On Do next before its window opened. */
    readonly pulledForward: boolean;
  };
  /** What its lock says: "Private", or "Private through Health". Null when agents can read it. */
  readonly privateLabel: string | null;
  /** For a routine: how often it comes round. Null for anything else. */
  readonly rhythm: RhythmValue | null;
  /** For a routine: when it is next due. Null for anything else. */
  readonly nextDue: NextDueValue | null;
  /** For a date item with a date, and a person with a birthday. Null for anything else. */
  readonly dated: DatedValue | null;
  /** The node as core returned it, for anything not lifted out above. */
  readonly node: NodeView;
}

// --------------------------------------------------------------- routine

/**
 * How often a routine comes round, kept in the item's `fields.rhythm`. The
 * six values are core's (`RHYTHMS`), and the words are the screens' own; a
 * value stored by anything else is shown as it is.
 */
export const RHYTHM_LABELS: Readonly<Record<Rhythm, string>> = {
  daily: 'Daily',
  weekly: 'Weekly',
  'every-two-weeks': 'Every two weeks',
  monthly: 'Monthly',
  'every-six-months': 'Every six months',
  yearly: 'Yearly',
};

/** The rhythm a task gets when it is made a routine. */
export const DEFAULT_RHYTHM: Rhythm = 'weekly';

export interface RhythmValue {
  /** One of `RHYTHMS`, or null when none is set or the stored value is not one of them. */
  readonly value: Rhythm | null;
  /** "Weekly"; the stored text when it is not one of the six; "No rhythm set" when there is none. */
  readonly label: string;
}

export function rhythmOf(node: Pick<NodeView, 'itemType' | 'fields'>): RhythmValue | null {
  if (node.itemType !== 'routine') return null;
  const stored = node.fields['rhythm'];
  if (typeof stored !== 'string' || stored === '') return { value: null, label: 'No rhythm set' };
  return isRhythm(stored) ? { value: stored, label: RHYTHM_LABELS[stored] } : { value: null, label: stored };
}

/** When a routine is next due: its deadline, which logging it moves on. `actions.setDeadline` sets it and clears it. */
export interface NextDueValue {
  /** Null when none is set. Logging the routine then sets none. */
  readonly date: DateValue | null;
  /** The date is before today. */
  readonly overdue: boolean;
  /** How far logging it moves the date. Null when its rhythm is unset or not one of `RHYTHMS`: the date then stays. */
  readonly step: RhythmStep | null;
}

export function nextDueOf(node: Pick<NodeView, 'itemType' | 'deadline' | 'overdue' | 'rhythmStep'>, context: Pick<RowContext, 'format'>): NextDueValue | null {
  if (node.itemType !== 'routine') return null;
  return { date: node.deadline === null ? null : context.format.date(node.deadline), overdue: node.overdue, step: node.rhythmStep };
}

// ----------------------------------------------------------------- dates

/** The date of a date item, or a person's birthday. Reading never changes the one stored. */
export interface DatedValue {
  /** As stored: a birthday with the year it was given. */
  readonly stored: DateValue;
  /** It falls on its month and day every year. Always true of a birthday; a date item's is set with `actions.setYearly`. */
  readonly yearly: boolean;
  /** The first day it falls on, today included. Null for a single date that has passed. */
  readonly next: DateValue | null;
}

export function datedOf(node: Pick<NodeView, 'dated'>, context: Pick<RowContext, 'format'>): DatedValue | null {
  const { dated } = node;
  if (dated === null) return null;
  return { stored: context.format.date(dated.date), yearly: dated.repeats === 'yearly', next: dated.next === null ? null : context.format.date(dated.next) };
}

// --------------------------------------------------------------- privacy

/**
 * The "AI agents can read" switch of one node. Off means private. A private
 * parent holds the switch off and is named; the node's own setting survives
 * whatever the parent does.
 */
export interface PrivacyValue {
  /** Agents can read it: nothing above it is private and it is not private itself. The switch's position. */
  readonly agentsCanRead: boolean;
  /** Its own setting is private, whatever its parents are. */
  readonly ownPrivate: boolean;
  /** The parent that makes it private, outermost first, when one does. The switch is then held off. */
  readonly through: { readonly id: string; readonly kind: NodeKind; readonly title: string } | null;
  /** False while a parent holds it private. */
  readonly canChange: boolean;
  /** "Visible to agents.", "Private · only you", "Private through Health". */
  readonly label: string;
}

/** `ancestors`: the node's area, then its topic, as far as they are known. Without them a private parent is reported unnamed. */
export function privacyOf(node: NodeView, ancestors: readonly Pick<NodeView, 'id' | 'kind' | 'title' | 'privacy'>[] = []): PrivacyValue {
  const ownPrivate = node.privacy === 'none';
  const parent = ancestors.find((one) => one.id !== node.id && one.privacy === 'none');
  // Core says a parent is private (`effectivePrivacy`) even when the parents themselves were not passed in.
  const inherited = parent !== undefined || (node.effectivePrivacy === 'none' && !ownPrivate);
  const through = parent === undefined ? null : { id: parent.id, kind: parent.kind, title: parent.title };
  return {
    agentsCanRead: node.effectivePrivacy !== 'none',
    ownPrivate,
    through,
    canChange: !inherited,
    label: inherited ? (through === null ? 'Private through its parent' : `Private through ${through.title}`) : ownPrivate ? 'Private · only you' : 'Visible to agents.',
  };
}

/** The outermost private parent is the one named, as in `privacyOf`. Below a private area nothing else decides; without one, an item that is not private itself takes it from its topic. */
function privateLabel(node: NodeView, privateAreas: ReadonlySet<string> | null): string | null {
  if (node.effectivePrivacy !== 'none') return null;
  if (node.kind !== 'area' && privateAreas?.has(node.areaId) === true) return `Private through ${node.areaTitle}`;
  if (node.privacy === 'none') return 'Private';
  if (privateAreas === null || node.kind !== 'item' || node.topicTitle === null) return 'Private through its parent';
  return `Private through ${node.topicTitle}`;
}

/** Whether it can be added to Do next: an open task that is not archived. */
export const canGoOnDoNext = (node: Pick<NodeView, 'itemType' | 'status' | 'isArchived'>): boolean =>
  node.itemType === 'task' && node.status === 'open' && !node.isArchived;

export function rowOf(node: NodeView, context: RowContext): NodeRow {
  const address = addressOf(node);
  const home = node.kind === 'area' ? [] : address.slice(0, node.kind === 'topic' ? 1 : 2);
  const waitingOn = node.fields['waitingOn'];
  const onDoNext = context.doNext.has(node.id);
  return {
    id: node.id,
    kind: node.kind,
    title: node.title,
    itemType: node.itemType,
    isProject: node.isProject === true,
    address,
    home,
    addressLabel: node.address,
    homeLabel: home.map((part) => part.title).join(' › '),
    to: { route: { name: 'area', areaId: node.areaId }, selected: node.kind === 'area' ? null : node.id },
    state: stateOf(node),
    doable: node.status !== null,
    done: node.status === 'done',
    doneAt: node.doneAt === null ? null : context.format.instant(node.doneAt),
    waitingOn: node.status === 'waiting' && typeof waitingOn === 'string' ? waitingOn : null,
    window: windowOf(node, context),
    deadline: node.deadline === null ? null : { ...context.format.date(node.deadline), overdue: node.overdue },
    repeatCount: node.repeatCount,
    slipCount: node.slipCount,
    flags: {
      archived: node.isArchived,
      archivedItself: node.archivedAt !== null,
      trashed: node.isTrashed,
      private: node.effectivePrivacy === 'none',
      slipped: node.slipped,
      overdue: node.overdue,
      windowOutsideTopic: node.windowOutsideTopic,
      onDoNext,
      pulledForward: onDoNext && context.doNext.get(node.id) === PULLED_FORWARD,
    },
    privateLabel: privateLabel(node, context.privateAreas),
    rhythm: rhythmOf(node),
    nextDue: nextDueOf(node, context),
    dated: datedOf(node, context),
    node,
  };
}

// --------------------------------------------------------------- thought

export interface ThoughtCard {
  readonly id: string;
  readonly text: string;
  readonly capturedAt: InstantValue;
  /** The device's name, as recorded. */
  readonly device: string | null;
  readonly fromAgent: boolean;
  readonly status: Thought['status'];
  readonly resolution: Thought['resolution'];
  /** Hidden from agents by its own setting. */
  readonly private: boolean;
  /** Its text was erased as a secret: `text` is the scrubbed mark, and there is no wording left to edit or erase. */
  readonly scrubbed: boolean;
  /** When it was erased. Null when it was not, or when its history was not read. */
  readonly scrubbedAt: InstantValue | null;
  /**
   * Written by sync when something typed on a device could not go where it
   * was aimed and came to the Inbox instead: what it was, where it was
   * aimed, and what happened to that place.
   */
  readonly note: string | null;
  readonly thought: Thought;
}

/** `scrubbedAt`: when its text was erased, from the log (`scrubTimes`). */
export function thoughtCard(thought: Thought, context: RowContext, scrubbedAt?: string): ThoughtCard {
  return {
    id: thought.id,
    text: thought.text,
    capturedAt: context.format.instant(thought.capturedAt),
    device: thought.device,
    fromAgent: thought.source === 'agent',
    status: thought.status,
    resolution: thought.resolution,
    private: thought.privacy === 'none',
    scrubbed: thought.text === SCRUBBED_MARK,
    scrubbedAt: scrubbedAt === undefined ? null : context.format.instant(scrubbedAt),
    note: thought.note,
    thought,
  };
}

// --------------------------------------------------------------- history

export type ActorValue =
  | { readonly kind: 'user'; readonly label: 'You' }
  | { readonly kind: 'agent'; readonly name: string; readonly label: string }
  | { readonly kind: 'system'; readonly label: 'Atlas' };

export function actorOf(actor: string): ActorValue {
  if (actor.startsWith('agent:')) {
    const name = actor.slice('agent:'.length);
    return { kind: 'agent', name, label: name };
  }
  return actor === 'system' ? { kind: 'system', label: 'Atlas' } : { kind: 'user', label: 'You' };
}

/**
 * What each recorded operation is called in history. An operation not
 * listed shows under its own name; a test reads every operation name core
 * writes to the log and fails when one has no label here.
 */
export const OPERATION_LABELS: Readonly<Record<string, string>> = {
  'alias.add': 'Added shorthand',
  'alias.remove': 'Removed shorthand',
  'area.demote': 'Made the area a topic',
  'area.state': 'Changed current or reference',
  'attachment.add': 'Attached a file',
  'batch.start': 'Started a batch',
  'batch.undo': 'Undid a batch',
  'device.add': 'Added a device',
  'device.revoke': 'Revoked a device',
  'do_next.add': 'Added to Do next',
  'do_next.remove': 'Removed from Do next',
  'link.add': 'Added a link',
  'link.related': 'Linked as related',
  'link.remove': 'Removed a link',
  'list.archive': 'Archived a list',
  'list.create': 'Made a list',
  'list.entry.add': 'Added to a list',
  'list.entry.remove': 'Removed from a list',
  'list.entry.reorder': 'Reordered a list',
  'list.pin': 'Changed a list’s location',
  'list.rename': 'Renamed a list',
  'list.restore': 'Restored a list',
  'node.again': 'Started it again',
  'node.archive': 'Archived',
  'node.create': 'Created',
  'node.deadline.clear': 'Cleared the deadline',
  'node.deadline.set': 'Set a deadline',
  'node.demote': 'Made the topic an item',
  'node.done': 'Finished',
  'node.edit': 'Edited',
  'node.merge': 'Merged',
  'node.move': 'Moved',
  'node.promote': 'Made the item a topic',
  'node.rename': 'Renamed',
  'node.reopen': 'Reopened',
  'node.reorder': 'Reordered',
  'node.restore': 'Restored',
  'node.trash': 'Moved to the trash',
  'node.type': 'Changed type',
  'node.waiting': 'Marked waiting',
  'node.window.clear': 'Cleared the window',
  'node.window.set': 'Scheduled',
  'operation.undo': 'Undid a change',
  'period.archive': 'Archived a period',
  'period.carry': 'Carried a period forward',
  'period.create': 'Made a period',
  'period.edit': 'Changed a period',
  'period.restore': 'Restored a period',
  'routine.log': 'Did the routine',
  'setting.set': 'Changed a setting',
  'slip.resolve.archive': 'Slipped: archived',
  'slip.resolve.do_now': 'Slipped: doing it now',
  'slip.resolve.someday': 'Slipped: moved to someday',
  'slip.resolve.new_window': 'Slipped: given a new window',
  'step.add': 'Added a step',
  'step.edit': 'Edited a step',
  'step.remove': 'Removed a step',
  'step.reorder': 'Reordered a step',
  'step.restore': 'Restored a step',
  'step.tick': 'Ticked a step',
  'step.untick': 'Unticked a step',
  'thought.capture': 'Captured a thought',
  'thought.edit': 'Edited a thought',
  'thought.privacy': 'Changed a thought\'s privacy',
  'thought.reopen': 'Sent a thought back to the Inbox',
  'thought.resolve.again': 'Counted a repeat',
  // Written before thoughts could be trashed. Such a thought is in the trash.
  'thought.resolve.archived': 'Archived a thought',
  'thought.resolve.new': 'Placed a thought as new',
  'thought.resolve.part': 'Filed a thought as part of this',
  'thought.resolve.related': 'Placed a thought as related',
  'thought.resolve.same': 'Counted a repeat',
  'thought.scrub': 'Scrubbed text',
  'thought.trash': 'Moved a thought to the trash',
  'topic.project': 'Changed whether it is a project',
  'topic.promote': 'Made the topic an area',
  'trash.empty': 'Emptied the trash',
  seed: 'Set up',
};

export interface HistoryChange {
  readonly seq: number;
  /** The table: `nodes`, `steps`, `thoughts`, and so on. */
  readonly entity: string;
  readonly entityId: string;
  readonly kind: 'created' | 'changed' | 'removed';
  /** The columns that differ, with both values, as stored. */
  readonly fields: readonly { readonly name: string; readonly before: unknown; readonly after: unknown }[];
}

/**
 * One text an operation reworded, with what it said before. The log no longer
 * holds text that was erased as a secret: where it was, `before` or `after`
 * is the scrubbed mark, and an erased field has no entry.
 */
export interface WordingChange {
  readonly entity: string;
  readonly entityId: string;
  /** What it is the text of. For `field`, `field` names which. */
  readonly what: 'title' | 'notes' | 'field' | 'thought' | 'link';
  /** The key in the node's fields (`url`, `birthday`), for `what: 'field'`. Else null. */
  readonly field: string | null;
  /** Null when there was no text, or there is none now. */
  readonly before: string | null;
  readonly after: string | null;
}

/** One operation in history: everything one call changed. */
export interface HistoryEntry {
  readonly opId: string;
  /** Core's name for it, such as `node.move`. */
  readonly op: string;
  readonly label: string;
  readonly at: InstantValue;
  readonly actor: ActorValue;
  readonly device: DeviceRef | null;
  readonly batchId: string | null;
  readonly changes: readonly HistoryChange[];
  /** The earlier and the later wording of each text it changed: a rename, edited notes or fields, a reworded thought. Empty when it changed none. */
  readonly wording: readonly WordingChange[];
  /** In a node's history: the id of the node merged into it that this happened to. Null for the node's own history and everywhere else. */
  readonly formerNodeId: string | null;
}

/** Columns that change with every write and say nothing. */
const QUIET_COLUMNS = new Set(['updated_at']);

function changeOf(event: AtlasEvent): HistoryChange {
  const before = event.before ?? {};
  const after = event.after ?? {};
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => !QUIET_COLUMNS.has(name));
  return {
    seq: event.seq,
    entity: event.entity,
    entityId: event.entityId,
    kind: event.before === null ? 'created' : event.after === null ? 'removed' : 'changed',
    fields: names
      .filter((name) => (before[name] ?? null) !== (after[name] ?? null))
      .map((name) => ({ name, before: before[name] ?? null, after: after[name] ?? null })),
  };
}

/** The columns that hold what someone wrote, by table. A node's `fields` are taken apart by key. */
const TEXT_COLUMNS: Readonly<Record<string, Readonly<Record<string, WordingChange['what']>>>> = {
  nodes: { title: 'title', body: 'notes' },
  thoughts: { text: 'thought' },
  lists: { title: 'title' },
  periods: { title: 'title' },
  links: { label: 'link' },
};

/** What core keeps in `fields` for itself when a node changes level: ids and old states, never something written. */
export const LEVEL_FIELDS: ReadonlySet<string> = new Set(['wasTopic', 'wasArea', 'promotedFromTopic', 'promotedFromType']);

const wordsOf = (value: unknown): string | null =>
  value === null || value === undefined || value === '' ? null : typeof value === 'string' ? value : JSON.stringify(value);

/** A node's stored `fields`, which the log holds as text. */
function storedFields(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Only what was reworded: a row that was made or removed has no earlier wording to compare. */
function wordingOf(change: HistoryChange): WordingChange[] {
  if (change.kind !== 'changed') return [];
  const { entity, entityId } = change;
  return change.fields.flatMap(({ name, before, after }): WordingChange[] => {
    if (entity === 'nodes' && name === 'fields') {
      const was = storedFields(before);
      const is = storedFields(after);
      return [...new Set([...Object.keys(was), ...Object.keys(is)])]
        .filter((key) => !LEVEL_FIELDS.has(key) && JSON.stringify(was[key]) !== JSON.stringify(is[key]))
        .map((key) => ({ entity, entityId, what: 'field', field: key, before: wordsOf(was[key]), after: wordsOf(is[key]) }));
    }
    const what = TEXT_COLUMNS[entity]?.[name];
    return what === undefined ? [] : [{ entity, entityId, what, field: null, before: wordsOf(before), after: wordsOf(after) }];
  });
}

/** Events grouped into the operations that wrote them, in the order given. */
export function historyOf(events: readonly AtlasEvent[], context: RowContext): HistoryEntry[] {
  const byOp = new Map<string, { first: AtlasEvent; changes: HistoryChange[] }>();
  for (const event of events) {
    const entry = byOp.get(event.opId);
    if (entry === undefined) byOp.set(event.opId, { first: event, changes: [changeOf(event)] });
    else entry.changes.push(changeOf(event));
  }
  return [...byOp.values()].map(({ first, changes }) => ({
    opId: first.opId,
    op: first.op,
    label: OPERATION_LABELS[first.op] ?? first.op,
    at: context.format.instant(first.at),
    actor: actorOf(first.actor),
    device: first.device,
    batchId: first.batchId,
    changes,
    wording: changes.flatMap(wordingOf),
    formerNodeId: (first as { formerNodeId?: string }).formerNodeId ?? null,
  }));
}

// --------------------------------------------------------------- snippet

/** A search snippet in parts, the matched words marked. */
export interface SnippetPart {
  readonly text: string;
  readonly match: boolean;
}

/** Core marks the matched words in a snippet with `[` and `]`. Text that holds those characters itself can be marked wrongly. */
export function snippetParts(snippet: string): SnippetPart[] {
  const parts: SnippetPart[] = [];
  const pattern = /\[([^\]]*)\]/g;
  let last = 0;
  for (let found = pattern.exec(snippet); found !== null; found = pattern.exec(snippet)) {
    if (found.index > last) parts.push({ text: snippet.slice(last, found.index), match: false });
    parts.push({ text: found[1] ?? '', match: true });
    last = found.index + found[0].length;
  }
  if (last < snippet.length) parts.push({ text: snippet.slice(last), match: false });
  return parts;
}
