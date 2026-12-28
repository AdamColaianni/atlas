import { addDays, anchorDateOf, monthBounds, type Attachment, type ItemType, type LinkKind, type NodeDetail, type NodeLinks, type NodeView, type Period, type WindowAnchor, type WindowInput } from '@atlas/core/browser';
import { useMemo, useRef } from 'react';
import { ITEM_TYPES, RHYTHMS, YEARLY, type Rhythm } from '../core-values.js';
import { useDeviceIdSet } from '../data/device.js';
import { SKIP, useRead, useRun } from '../data/hooks.js';
import type { RunOutcome } from '../data/runtime.js';
import { addMonths, monthOf, weekStart, type DateValue, type InstantValue } from '../format/dates.js';
import type { Route } from '../routing/routes.js';
import { actionResult, useNodeActions, type ActionResult, type MakeOptions, type NodeActions } from './actions.js';
import { useRowContext } from './context.js';
import {
  DEFAULT_RHYTHM,
  LEVEL_FIELDS,
  RHYTHM_LABELS,
  beforeLabel,
  canGoOnDoNext,
  historyOf,
  privacyOf,
  rowOf,
  thoughtCard,
  viewModel,
  windowOf,
  type DeadlineValue,
  type Destination,
  type HistoryEntry,
  type NextDueValue,
  type NodeRow,
  type PrivacyValue,
  type RhythmValue,
  type RowContext,
  type ThoughtCard,
  type ViewModel,
} from './shapes.js';
import { scrubTimes, useThoughtActions, type ThoughtActions } from './thoughts.js';

/** One node with everything that hangs off it, for the panel that opens beside any view. */

export interface LinkRow {
  readonly id: string;
  /** `node` and `person` point at a node; `url`, `folder`, `repo`, and `thread` at something outside. */
  readonly kind: LinkKind;
  readonly label: string | null;
  /** The target as stored: a URL, a path, or a node's id. */
  readonly ref: string;
  /** The node at the other end, for a node or person link. */
  readonly node: NodeRow | null;
  /**
   * The same two nodes are linked the other way too (linked as related), so
   * this link is in `outgoing` and its twin in `incoming`: a screen that
   * shows both lists together shows one of them.
   */
  readonly mutual: boolean;
  /** What to show for it: the label, else the other node's title, else the target as stored. */
  readonly text: string;
  /**
   * What opening it means. `node`: another Atlas item, at `to`. `url`: a web
   * address (`href` is set only for http and https; anything else is shown,
   * not linked). `folder`: a path on this machine. `other`: a repo or a
   * thread, shown as text.
   */
  readonly open:
    | { readonly kind: 'node'; readonly to: Destination }
    | { readonly kind: 'url'; readonly href: string | null }
    | { readonly kind: 'folder'; readonly path: string }
    | { readonly kind: 'other' };
}

/** A node's links both ways: `outgoing` lead from it, `incoming` come from another node (`node`). */
export interface LinkRows {
  readonly outgoing: readonly LinkRow[];
  readonly incoming: readonly LinkRow[];
}

/** One answer to "when will you get to it?". */
export interface WindowChoice {
  readonly key: string;
  readonly label: string;
  /** For a period whose name another period on offer shares: its dates, to tell them apart ("Mar 1 – May 30, 2027"). Else null. */
  readonly detail: string | null;
  /** What `actions.schedule` takes. */
  readonly window: WindowInput;
  /** The node's window is this one now. */
  readonly current: boolean;
}

/** A thing whose date a window can count back from: "5 days before Trip". */
export interface AnchorChoice {
  readonly id: string;
  readonly title: string;
  readonly date: DateValue;
  /** `next-due`: a routine's next due date. `deadline`: any other deadline. `date`: a date item's own date. */
  readonly kind: 'deadline' | 'next-due' | 'date';
  /** "Deadline Mar 10", "Next due Mar 10", or "Mar 10": what a row says of the date, before `row.homeLabel`. */
  readonly dateLabel: string;
  /** For its lock, its address, and whether it comes round every year (`row.dated.yearly`). */
  readonly row: NodeRow;
}

/** A window that counts back from another thing's date, and moves with it. Set with `actions.scheduleBefore`, cleared like any other window. */
export interface RelativeScheduling {
  /** What it can count back from, soonest first, without the thing itself (core's `listWindowAnchors`, the same on both apps). Null while they are read, or when they cannot be. */
  readonly anchors: readonly AnchorChoice[] | null;
  /** The window the thing has now, when it is such a one. `anchor` is null when what it counts back from cannot be read; it need not be among `anchors` (its date may have passed). */
  readonly current: { readonly days: number; readonly anchorId: string | null; /** "5 days before Trip". */ readonly label: string; readonly anchor: AnchorChoice | null } | null;
}

/** The most days before a date a window can start, core's own limit. */
export const MOST_DAYS_BEFORE = 3660;

/** The number of days as typed, or null when it is not a whole number from 1 to 3,660. */
export function daysBefore(text: string): number | null {
  const typed = text.trim();
  const days = /^\d+$/.test(typed) ? Number(typed) : 0;
  return days >= 1 && days <= MOST_DAYS_BEFORE ? days : null;
}

/** What is wrong with the days as typed, for the field, or null. Nothing typed is nothing wrong. */
export function daysBeforeProblem(text: string): string | null {
  return text.trim() === '' || daysBefore(text) !== null ? null : 'Enter 1 to 3,660 days.';
}

/**
 * Everything the "When will you get to it?" form shows. A window and a
 * single date replace one another; the deadline is separate and can stand
 * alone.
 */
export interface SchedulingData {
  /** This week, next week, the coming months, the user's periods, and Someday, in that order. */
  readonly choices: readonly WindowChoice[];
  readonly later: ReturnType<typeof laterWindows>;
  /** The date when the window is a single day, for the "or a single date" field. Else null. */
  readonly singleDate: string | null;
  /** It has a window of its own, so Clear is offered (`actions.schedule` with null). */
  readonly canClear: boolean;
  readonly deadline: DeadlineValue | null;
  /** "Before an item's date…". */
  readonly relative: RelativeScheduling;
  /** Its own window reaches outside its project topic's: the topic and its dates, for the warning. Null when it does not. */
  readonly outsideTopic: { readonly title: string; /** "Mar 1 – May 30". */ readonly range: string } | null;
}

/** How many months ahead are offered, after this one. */
const MONTHS_AHEAD = 4;

/** Browse by the month a week starts in. Only offer windows beyond the quick buttons. */
function laterWindows(node: NodeView, context: RowContext, choices: readonly WindowChoice[]) {
  const { format } = context;
  const firstWeek = addDays(weekStart(format.today), 14);
  const firstMonth = monthOf(firstWeek);
  return {
    current: (node.windowKind === 'week' || node.windowKind === 'month') && !choices.some((choice) => choice.current)
      ? windowOf(node, context) : null,
    firstMonth,
    months(year: string) {
      return Array.from({ length: 12 }, (_, index) => format.month(addMonths(`${year}-01`, index)));
    },
    inMonth(month: string) {
      const { start, end, label } = format.month(month);
      const weeks = [];
      const first = weekStart(addDays(start, 6));
      for (let index = 0; index < 5; index++) {
        const day = addDays(first, index * 7);
        if (day > end || day > '9999-12-25' || day < start) break;
        if (day >= firstWeek) weeks.push({ start: day, label: `Week of ${format.range(day, day)}` });
      }
      return { label, weeks, whole: month > addMonths(monthOf(format.today), MONTHS_AHEAD) };
    },
  };
}

/**
 * The windows always on offer: this week and next week, the coming months,
 * the user's periods that have not ended (earliest first), and Someday.
 * The weeks and months rotate by themselves; weeks start on Monday.
 * A single date and Clear are separate controls; all of them go
 * through `actions.schedule`.
 */
export function windowChoices(today: string, periods: Iterable<Period>, node: NodeDetail['node'] | null, context: RowContext): WindowChoice[] {
  const thisWeek = weekStart(today);
  const week = (start: string, label: string): WindowChoice => ({
    key: `week:${start}`,
    label,
    detail: null,
    window: { kind: 'week', start },
    current: node?.windowKind === 'week' && node.windowStart === start,
  });
  const months = Array.from({ length: MONTHS_AHEAD }, (_, index) => addMonths(monthOf(today), index + 1)).map(
    (month): WindowChoice => ({
      key: `month:${month}`,
      label: context.format.month(month).label,
      detail: null,
      window: { kind: 'month', month },
      current: node?.windowKind === 'month' && node.windowStart === monthBounds(month).start,
    }),
  );
  const open = [...periods].filter((period) => period.archivedAt === null && period.endDate >= today).sort((a, b) => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0));
  const offered = open.map(
    (period): WindowChoice => ({
      key: `period:${period.id}`,
      label: period.title,
      detail: open.some((other) => other.id !== period.id && other.title === period.title) ? context.format.range(period.startDate, period.endDate) : null,
      window: { kind: 'period', periodId: period.id },
      current: node?.windowKind === 'period' && node.periodId === period.id,
    }),
  );
  return [
    week(thisWeek, 'This week'),
    week(addDays(thisWeek, 7), 'Next week'),
    ...months,
    ...offered,
    { key: 'someday', label: 'Someday', detail: null, window: { kind: 'someday' }, current: node?.windowKind === 'someday' },
  ];
}

function anchorChoice(node: NodeView, date: string, context: RowContext): AnchorChoice {
  const value = context.format.date(date);
  const kind = node.deadline === null ? 'date' : node.itemType === 'routine' ? 'next-due' : 'deadline';
  return { id: node.id, title: node.title, date: value, kind, dateLabel: kind === 'date' ? value.label : `${kind === 'deadline' ? 'Deadline' : 'Next due'} ${value.label}`, row: rowOf(node, context) };
}

/** What the form reads besides its node. */
export interface SchedulingReads {
  readonly anchors: readonly WindowAnchor[] | undefined;
  /** The node its window counts back from now, when it can be seen. */
  readonly anchor: NodeView | null;
  /** The project topic it is in, for `outsideTopic`. */
  readonly topic?: NodeView | undefined;
}

/** The scheduling form's data for one node. */
export function schedulingOf(node: NodeView, context: RowContext, { anchors, anchor, topic }: SchedulingReads): SchedulingData {
  const choices = windowChoices(context.format.today, context.periods.values(), node, context);
  const days = node.windowKind === 'relative' ? node.relativeDays : null;
  const anchorDate = anchor === null ? null : anchorDateOf(anchor);
  return {
    relative: {
      anchors: anchors === undefined ? null : anchors.filter((one) => one.node.id !== node.id).map((one) => anchorChoice(one.node, one.date, context)),
      current:
        days === null
          ? null
          : {
              days,
              anchorId: anchor?.id ?? node.relativeTo,
              label: beforeLabel(days, anchor?.title),
              anchor: anchor === null || anchorDate === null ? null : anchorChoice(anchor, anchorDate, context),
            },
    },
    outsideTopic:
      node.windowOutsideTopic && topic !== undefined && topic.effectiveStart !== null && topic.effectiveEnd !== null
        ? { title: topic.title, range: context.format.range(topic.effectiveStart, topic.effectiveEnd) }
        : null,
    choices,
    later: laterWindows(node, context, choices),
    singleDate: node.windowKind === 'day' ? node.windowStart : null,
    canClear: node.windowKind !== null,
    deadline: node.deadline === null ? null : { ...context.format.date(node.deadline), overdue: node.overdue },
  };
}

/** The window choices with no node in mind: for scheduling a selection, or carrying a period's slipped things. */
export function useWindowChoices(): readonly WindowChoice[] {
  const { context } = useRowContext();
  return useMemo(() => (context === null ? [] : windowChoices(context.format.today, context.periods.values(), null, context)), [context]);
}

/**
 * Field names core keeps for itself inside `fields`: who an item waits on
 * (shown elsewhere in the panel), and what a promoted or demoted node was
 * before, which core reads to put it back. Core exports no list of them, so
 * a test reads every name core's source writes to `fields` and checks it is
 * here.
 */
export const INTERNAL_FIELDS: ReadonlySet<string> = new Set(['waitingOn', ...LEVEL_FIELDS]);

/** One of a type's own fields, for showing and for the Edit details form. */
export interface FieldDefinition {
  readonly name: string;
  readonly label: string;
  readonly input: 'text' | 'date' | 'url';
}

/**
 * The fields each type has beyond its title and notes, as Edit
 * details shows them. Core stores `fields` as a free object and knows only a
 * date item's `date`, so this table is the screens' own. A routine's rhythm has its own control and is not edited here.
 */
export const TYPE_FIELDS: Readonly<Partial<Record<ItemType, readonly FieldDefinition[]>>> = {
  person: [
    { name: 'birthday', label: 'Birthday', input: 'date' },
    { name: 'contact', label: 'Contact pointer', input: 'text' },
    { name: 'knownFrom', label: 'How you know them', input: 'text' },
  ],
  fact: [
    { name: 'value', label: 'Value', input: 'text' },
    { name: 'source', label: 'Source', input: 'text' },
  ],
  link: [
    { name: 'url', label: 'URL', input: 'url' },
    { name: 'purpose', label: 'What it’s for', input: 'text' },
  ],
  date: [{ name: 'date', label: 'Date', input: 'date' }],
  keepsake: [
    { name: 'saidBy', label: 'Who said it', input: 'text' },
    { name: 'saidOn', label: 'When', input: 'date' },
  ],
};

/** Every type's fields by name. A name means the same in every type that has it. */
const FIELD_BY_NAME: ReadonlyMap<string, FieldDefinition> = new Map(Object.values(TYPE_FIELDS).flatMap((fields) => fields.map((field) => [field.name, field] as const)));

/** Whether a field has a control of its own, and is left out of the plain list: a routine's rhythm, and the yearly repeat of a date item. Kept from an earlier type, they are fields like any other. */
const hasOwnControl = (name: string, node: Pick<NodeView, 'itemType' | 'fields'>): boolean =>
  (name === 'rhythm' && node.itemType === 'routine') || (name === 'repeats' && node.itemType === 'date' && node.fields[name] === YEARLY);

export interface FieldRow extends FieldDefinition {
  /** The value as stored. */
  readonly value: unknown;
  /** The value as text, for a form field. Empty when there is none. */
  readonly text: string;
  /** The value ready to show: a date as "Mar 10", anything else as its text. */
  readonly display: string;
}

/** A web address that is safe to make a link of: http or https, nothing else. */
export function safeHref(value: string): string | null {
  return /^https?:\/\//i.test(value.trim()) ? value.trim() : null;
}

/**
 * What is wrong with an address before it is linked (`actions.addUrl`,
 * `actions.addFolder`), as a sentence for the form, or null. A URL has to be
 * one the panel can open; a folder has to be named from the root.
 */
export function linkAddressProblem(kind: 'url' | 'folder', address: string): string | null {
  const text = address.trim();
  if (kind === 'url') return safeHref(text) === null || /^https?:\/\/$/i.test(text) ? 'Enter a web address that starts with http:// or https://.' : null;
  return text.startsWith('/') && text.length > 1 ? null : 'Enter the folder’s full path, starting with /.';
}

/** A node that was merged into the one shown. */
export interface MergedRow {
  /** Its name, type, window, and deadline (`row.title`, `row.itemType`, `row.window`, `row.deadline`), and where it was (`row.homeLabel`). Its address leads to the survivor. */
  readonly row: NodeRow;
  /** Its notes. They were also added to the survivor's. */
  readonly body: string | null;
  readonly fields: readonly FieldRow[];
  /** Null when the log does not say. */
  readonly mergedAt: InstantValue | null;
  /** Its links to nodes the survivor also linked to: the merge kept the survivor's link and dropped these. `other` is null when that node is gone or hidden. */
  readonly droppedLinks: readonly { readonly label: string | null; readonly other: NodeRow | null }[];
}

export interface DetailData {
  readonly row: NodeRow;
  /** Set when the id asked for was merged into this node. */
  readonly redirectedFrom: string | null;
  /** The notes. */
  readonly body: string | null;
  /**
   * The type's own fields that hold a value (a link's URL, a person's
   * birthday), with their labels, and any other field something stored.
   */
  readonly fields: readonly FieldRow[];
  /**
   * What "Edit details" edits together: the name, the notes, and the fields
   * (`actions.editDetails`). An item offers every field of its type, set or
   * not, and those it kept from an earlier type. A topic or an area has no
   * type, so it offers the fields it kept from
   * when it was an item, under the labels that type gives them; one that is
   * cleared (sent as null) is gone.
   */
  readonly editable: { readonly title: string; readonly notes: string; readonly fields: readonly FieldRow[] };
  /** "Waiting · the shop", "Done Wed, Mar 10", "Slipped", "Scheduled", "Not scheduled", "Open" (a routine), "Kept". */
  readonly stateLabel: string;
  /** Marking it waiting, and whom or what it waits on. */
  readonly waiting: {
    readonly isWaiting: boolean;
    readonly on: string | null;
    /** It can be marked waiting: a thing to do that is open. */
    readonly canMark: boolean;
    /** The people in Atlas by name, to offer while typing whom it waits on. */
    readonly suggestions: readonly string[];
  };
  /** The "AI agents can read" switch (`actions.setPrivate`). */
  readonly privacy: PrivacyValue;
  /** Archived through a topic or an area that is archived, not by itself. Null otherwise. */
  readonly archivedThrough: { readonly id: string; readonly title: string } | null;
  /** The window choices, the single date, and the deadline. Null when the node is finished. */
  readonly scheduling: SchedulingData | null;
  /** It can go on Do next from here: a task that is open, not waiting, and not archived. */
  readonly canDoNext: boolean;
  /** For a routine: its rhythm, when it was last done, whether that was today, and when it is next due (`actions.setDeadline` sets and clears that). */
  readonly routine: {
    readonly rhythm: RhythmValue;
    readonly rhythmChoices: readonly { readonly value: Rhythm; readonly label: string; readonly current: boolean }[];
    readonly lastDone: InstantValue | null;
    readonly doneToday: boolean;
    /** The latest day `actions.logRoutine` takes, today, as `YYYY-MM-DD`: the end of the field for when it was last done. */
    readonly latestLogDay: string;
    readonly nextDue: NextDueValue;
  } | null;
  /**
   * "Done three times. Make it a routine?" Core offers it once something was
   * done again three times (`getWarnings().routineCandidates`). Null when it
   * is not offered, or was declined on this device.
   */
  readonly routineOffer: { readonly times: number } | null;
  /** Direct children: a topic's items, or an area's topics. */
  readonly children: readonly NodeRow[];
  readonly links: LinkRows;
  /** Lists it is on, Do next among them. */
  readonly lists: readonly { readonly id: string; readonly title: string; readonly isDoNext: boolean; readonly to: Route }[];
  /** For a relative window: the node it counts back from, when it can be seen. */
  readonly anchor: NodeRow | null;
  /** Every time it was done as a routine, newest first. Kept, and here, when the item is no longer a routine. */
  readonly routineLog: readonly InstantValue[];
  readonly attachments: readonly Attachment[];
  /** What was merged into it, latest first, as it was left: the name, fields, window, and deadline it had are nowhere else. */
  readonly mergedFrom: readonly MergedRow[];
  /** The thoughts it came from, oldest first: the original, each repeat, each "part of". */
  readonly thoughts: readonly ThoughtCard[];
  /**
   * Erasing a secret. With one thought left to erase, `only` is its id and
   * the confirm step goes straight to its matches (`useScrubView(only)`).
   * With several, the confirm step lists `choices` by their words, number,
   * and time, and nothing starts chosen.
   */
  readonly erase: {
    /** Some original thought still has text. */
    readonly available: boolean;
    readonly choices: readonly { readonly thought: ThoughtCard; /** Its place among the originals, from 1. */ readonly number: number }[];
    readonly only: string | null;
  };
  /** How often the thought came back after the first, and since when. */
  readonly cameBack: { readonly times: number; readonly since: InstantValue | null };
  /** Newest first, one entry per operation. */
  readonly history: readonly HistoryEntry[];
  /** The same choices as `scheduling.choices`; empty when the node is finished. */
  readonly windowChoices: readonly WindowChoice[];
  /** The types an item can be changed to. */
  readonly typeChoices: readonly ItemType[];
}

export interface DetailActions extends NodeActions {
  readonly thought: ThoughtActions;
  addLink(fromNode: string, toKind: LinkKind, toRef: string, label?: string): Promise<RunOutcome<'addLink'>>;
  /** A link to a web address. */
  addUrl(fromNode: string, url: string, label?: string, options?: MakeOptions): Promise<RunOutcome<'addLink'>>;
  /** A link to a folder on this machine, by its absolute path. */
  addFolder(fromNode: string, path: string, label?: string, options?: MakeOptions): Promise<RunOutcome<'addLink'>>;
  /** Links two items as related: each shows the other. */
  linkRelated(nodeId: string, otherId: string): Promise<RunOutcome<'linkRelated'>>;
  /** Removes one link by its id, and nothing else. */
  removeLink(linkId: string): Promise<RunOutcome<'removeLink'>>;
  /**
   * The row's remove button. A related item is linked both ways, so both
   * links go, as one batch; anything else is the one link.
   */
  unlink(linkId: string): Promise<ActionResult>;
  /** Sets a routine's rhythm. */
  setRhythm(itemId: string, rhythm: Rhythm): Promise<RunOutcome<'editNode'>>;
  /** Sets a date item's own date, `YYYY-MM-DD`, or clears it with null. Its yearly repeat stays as it is. */
  setDate(itemId: string, date: string | null): Promise<RunOutcome<'editNode'>>;
  /** Has a date item come round every year (`row.dated.yearly`), or only on its one date. */
  setYearly(itemId: string, yearly: boolean): Promise<RunOutcome<'editNode'>>;
  /**
   * Accepts the routine offer: the item becomes a weekly routine, and when it
   * was finished, that finish is its first log entry. One batch.
   */
  makeRoutine(itemId: string): Promise<ActionResult>;
  /** Declines the routine offer for this item, on this device. */
  keepAsTask(itemId: string): void;
}

export type DetailView = ViewModel<DetailData, DetailActions>;

/** Where the declined routine offers are kept on the device. */
export const DECLINED_ROUTINES = 'routine.declined';

function fieldRow(definition: FieldDefinition, value: unknown, context: RowContext): FieldRow {
  const text = value === null || value === undefined ? '' : typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : JSON.stringify(value);
  return { ...definition, value: value ?? null, text, display: definition.input === 'date' && text !== '' ? context.format.date(text).label : text };
}

/**
 * The type's fields in the type's order, then whatever else is stored. `all`:
 * fields with no value too. A topic that was an item keeps the fields its
 * type had, and so does an item whose type was changed; they go by the
 * labels that type gives them.
 */
export function fieldRows(node: Pick<NodeView, 'itemType' | 'fields'>, context: RowContext, all: boolean): FieldRow[] {
  const type = node.itemType ?? node.fields['promotedFromType'];
  const defined = typeof type === 'string' && Object.hasOwn(TYPE_FIELDS, type) ? (TYPE_FIELDS[type as ItemType] ?? []) : [];
  const names = new Set(defined.map((one) => one.name));
  const extra = Object.keys(node.fields)
    .filter((name) => !names.has(name) && !INTERNAL_FIELDS.has(name) && !hasOwnControl(name, node))
    .map((name): FieldDefinition => FIELD_BY_NAME.get(name) ?? { name, label: name, input: 'text' });
  return [...defined, ...extra].map((definition) => fieldRow(definition, node.fields[definition.name], context)).filter((row) => all || row.text !== '');
}

function linkRow(link: { readonly id: string; readonly toKind: LinkKind; readonly label: string | null }, ref: string, other: NodeView | null, mutual: boolean, context: RowContext): LinkRow {
  const node = other === null ? null : rowOf(other, context);
  const kind = link.toKind;
  return {
    id: link.id,
    kind,
    label: link.label,
    ref,
    node,
    mutual,
    text: link.label ?? node?.title ?? ref,
    open:
      node !== null
        ? { kind: 'node', to: node.to }
        : kind === 'url'
          ? { kind: 'url', href: safeHref(ref) }
          : kind === 'folder'
            ? { kind: 'folder', path: ref }
            : { kind: 'other' },
  };
}

/** A node's links as rows, for the detail, and for an area and its topics on the area page. */
export function linkRows(links: NodeLinks, context: RowContext): LinkRows {
  const to = new Set(links.outgoing.filter(({ link }) => link.toKind === 'node').map(({ target }) => target?.id));
  const from = new Set(links.incoming.filter(({ link }) => link.toKind === 'node').map(({ source }) => source.id));
  return {
    outgoing: links.outgoing.map(({ link, target }) => linkRow(link, link.toRef, target, link.toKind === 'node' && target !== null && from.has(target.id), context)),
    incoming: links.incoming.map(({ link, source }) => linkRow(link, link.fromNode, source, link.toKind === 'node' && to.has(source.id), context)),
  };
}

function stateLabel(row: NodeRow): string {
  if (row.state === 'waiting') return row.waitingOn === null ? 'Waiting' : `Waiting · ${row.waitingOn}`;
  if (row.done) return row.doneAt === null ? 'Done' : `Done ${row.doneAt.day.label}`;
  if (row.itemType === 'routine') return 'Open';
  if (row.state === 'kept') return 'Kept';
  if (row.state === 'slipped') return 'Slipped';
  if (row.state === 'someday') return 'Someday';
  return row.state === 'scheduled' ? 'Scheduled' : 'Not scheduled';
}

export function useDetailView(nodeId: string | null): DetailView {
  const { context, reads } = useRowContext();
  const detail = useRead('getNode', nodeId === null ? SKIP : { nodeId });
  const node = detail.data?.node;
  // The area and the topic above it, for naming the parent that makes it private.
  const ancestorIds = useMemo(() => (node === undefined ? [] : [node.areaId, ...(node.topicId === null ? [] : [node.topicId])].filter((id) => id !== node.id)), [node]);
  const ancestors = useRead('getNodes', ancestorIds.length === 0 ? SKIP : { ids: ancestorIds, includeTrashed: true });
  const people = useRead('listByType', nodeId === null ? SKIP : { itemType: 'person' });
  const anchors = useRead('listWindowAnchors', nodeId === null ? SKIP : undefined);
  const warnings = useRead('getWarnings', nodeId === null ? SKIP : undefined);
  const declined = useDeviceIdSet(DECLINED_ROUTINES);
  const nodeActions = useNodeActions();
  const thought = useThoughtActions();
  const { run, runBatch } = useRun();
  /** The links as shown now, so the remove button knows whether a link has a twin the other way. */
  const links = useRef<NodeDetail['links'] | undefined>(undefined);
  links.current = detail.data?.links;
  const latest = useRef<NodeView | undefined>(undefined);
  latest.current = node;
  const decline = declined.add;

  const actions = useMemo(
    (): DetailActions => ({
      ...nodeActions,
      thought,
      addLink: (fromNode, toKind, toRef, label) => run('addLink', { fromNode, toKind, toRef, ...(label !== undefined && label !== '' ? { label } : {}) }),
      addUrl: (fromNode, url, label, options) => run('addLink', { fromNode, toKind: 'url', toRef: url, ...(label !== undefined && label !== '' ? { label } : {}) }, options),
      addFolder: (fromNode, path, label, options) => run('addLink', { fromNode, toKind: 'folder', toRef: path, ...(label !== undefined && label !== '' ? { label } : {}) }, options),
      linkRelated: (id, otherId) => run('linkRelated', { nodeId: id, otherId }),
      removeLink: (linkId) => run('removeLink', { linkId }),
      unlink: async (linkId) => {
        const now = links.current;
        const out = now?.outgoing.find((entry) => entry.link.id === linkId)?.link;
        const twin = out !== undefined && out.toKind === 'node' ? now?.incoming.find((entry) => entry.link.toKind === 'node' && entry.link.fromNode === out.toRef)?.link : undefined;
        if (twin === undefined) return actionResult(await run('removeLink', { linkId }));
        return actionResult(
          await runBatch('Remove a link', [
            { name: 'removeLink', input: { linkId } },
            { name: 'removeLink', input: { linkId: twin.id } },
          ]),
        );
      },
      setRhythm: (itemId, rhythm) => run('editNode', { nodeId: itemId, fields: { rhythm } }),
      setDate: (itemId, date) => run('editNode', { nodeId: itemId, fields: { date } }),
      setYearly: (itemId, yearly) => run('editNode', { nodeId: itemId, fields: { repeats: yearly ? YEARLY : null } }),
      makeRoutine: async (itemId) => {
        const doneAt = latest.current?.id === itemId ? latest.current.doneAt : null;
        const change = { name: 'changeItemType', input: { itemId, itemType: 'routine', fields: { rhythm: DEFAULT_RHYTHM } } } as const;
        if (doneAt === null) return actionResult(await run(change.name, change.input));
        return actionResult(await runBatch('Make a routine', [change, { name: 'logRoutine', input: { itemId, doneAt } }]));
      },
      keepAsTask: (itemId) => decline(itemId),
    }),
    [nodeActions, thought, run, runBatch, decline],
  );

  return useMemo(
    () =>
      viewModel([...reads, detail], actions, (): DetailData | null => {
        if (context === null || detail.data === undefined) return null;
        const view = detail.data;
        const { format } = context;
        const row = rowOf(view.node, context);
        const first = view.thoughts[0];
        const scrubbed = scrubTimes(view.history);
        const cards = view.thoughts.map((one) => thoughtCard(one, context, scrubbed.get(one.id)));
        const erasable = cards.map((card, index) => ({ thought: card, number: index + 1 })).filter((entry) => !entry.thought.scrubbed);
        const above = Object.values(ancestors.data ?? {});
        const archivedAbove = above.filter((one) => one.archivedAt !== null);
        const archivedBy = row.flags.archived && !row.flags.archivedItself ? (archivedAbove.find((one) => one.kind === 'topic') ?? archivedAbove[0]) : undefined;
        const scheduling = row.done ? null : schedulingOf(view.node, context, { anchors: anchors.data, anchor: view.anchor, topic: above.find((one) => one.id === view.node.topicId) });
        const { rhythm, nextDue } = row;
        const lastDoneAt = view.node.lastDoneAt === null ? null : format.instant(view.node.lastDoneAt);
        const candidate = warnings.data?.routineCandidates.find((entry) => entry.node.id === view.node.id);
        return {
          row,
          redirectedFrom: view.redirectedFrom,
          body: view.node.body,
          fields: fieldRows(view.node, context, false),
          editable: { title: view.node.title, notes: view.node.body ?? '', fields: fieldRows(view.node, context, view.node.kind === 'item') },
          stateLabel: stateLabel(row),
          waiting: {
            isWaiting: view.node.status === 'waiting',
            on: row.waitingOn,
            canMark: view.node.status === 'open' && view.node.itemType !== 'routine',
            suggestions: (people.data ?? []).map((person) => person.title),
          },
          privacy: privacyOf(view.node, above),
          archivedThrough: archivedBy === undefined ? null : { id: archivedBy.id, title: archivedBy.title },
          scheduling,
          canDoNext: canGoOnDoNext(view.node),
          routine:
            rhythm === null || nextDue === null
              ? null
              : {
                  rhythm,
                  rhythmChoices: RHYTHMS.map((value) => ({ value, label: RHYTHM_LABELS[value], current: rhythm.value === value })),
                  lastDone: lastDoneAt,
                  doneToday: lastDoneAt?.day.date === format.today,
                  latestLogDay: format.today,
                  nextDue,
                },
          routineOffer: candidate === undefined || declined.ids.has(view.node.id) || view.node.itemType === 'routine' ? null : { times: candidate.timesDoneAgain },
          children: view.children.map((child) => rowOf(child, context)),
          links: linkRows(view.links, context),
          lists: view.lists.map(({ list }) => ({
            id: list.id,
            title: list.title,
            isDoNext: list.kind === 'system',
            to: list.kind === 'system' ? { name: 'next' } : { name: 'lists', listId: list.id },
          })),
          anchor: view.anchor === null ? null : rowOf(view.anchor, context),
          routineLog: view.routineLog.map((entry) => format.instant(entry.doneAt)),
          attachments: view.attachments,
          mergedFrom: view.mergedFrom.map(({ node: gone, mergedAt, droppedLinks }) => ({
            row: rowOf(gone, context),
            body: gone.body,
            fields: fieldRows(gone, context, false),
            mergedAt: mergedAt === null ? null : format.instant(mergedAt),
            droppedLinks: droppedLinks.map(({ link, other }) => ({ label: link.label, other: other === null ? null : rowOf(other, context) })),
          })),
          thoughts: cards,
          erase: { available: erasable.length > 0, choices: erasable, only: cards.length === 1 && erasable.length === 1 ? (erasable[0]?.thought.id ?? null) : null },
          cameBack: { times: view.node.repeatCount, since: first === undefined ? null : format.instant(first.capturedAt) },
          history: historyOf(
            [...view.history].sort((a, b) => b.seq - a.seq),
            context,
          ),
          windowChoices: scheduling?.choices ?? [],
          typeChoices: view.node.kind === 'item' ? ITEM_TYPES : [],
        };
      }),
    [reads, context, detail, ancestors.data, people.data, anchors.data, warnings.data, declined.ids, actions],
  );
}
