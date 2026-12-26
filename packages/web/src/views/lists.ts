import type { ItemType, List, ListKind, ListRule, ListView as CoreListView, ListViewEntry, Status } from '@atlas/core/browser';
import type { ReadResult } from '@atlas/sync/client';
import { useMemo, useRef, type RefObject } from 'react';
import { ITEM_TYPES } from '../core-values.js';
import { formKey } from '../data/form-drafts.js';
import { useRead, useReadMany, useRun } from '../data/hooks.js';
import type { RunOutcome } from '../data/runtime.js';
import type { InstantValue } from '../format/dates.js';
import { planListDrop, planListStep, type StepDirection } from '../interaction/drop.js';
import { useDropRunner, type DropResult } from '../interaction/use-drop.js';
import type { Route } from '../routing/routes.js';
import { actionResult, useNodeActions, type ActionResult, type MakeOptions, type NodeActions } from './actions.js';
import { useRowContext } from './context.js';
import { rowOf, viewModel, type NodeRow, type RowContext, type ViewModel } from './shapes.js';

/** Saved lists. An entry is a pointer: ticking it here finishes the thing everywhere. Do next has its own screen. */

export interface ListCard {
  readonly id: string;
  readonly title: string;
  /** `manual`: made by hand. `rule`: everything a rule matches. `period`: everything scheduled to a period. */
  readonly kind: ListKind;
  /** Its entries are worked out, so they cannot be added, removed, or reordered by hand. */
  readonly computed: boolean;
  /** For a rule list. */
  readonly rule: ListRule | null;
  /** The area it is pinned inside, or null for a global list. */
  readonly pinnedTo: { readonly id: string; readonly title: string | null; readonly route: Route } | null;
  /** For a period list. */
  readonly period: { readonly id: string; readonly title: string; readonly start: string; readonly end: string } | null;
  readonly archived: boolean;
  readonly to: Route;
  /** "By hand", "Person · Maria", "Type · task", "State · waiting", "Period · Spring 2027": how its entries come about. */
  readonly ruleLabel: string;
  /** "Global", or "Pinned to Garden". */
  readonly placeLabel: string;
  readonly list: List;
}

/**
 * What a new list can be made from. By hand and from a selection are
 * `actions.create`; a rule is `actions.createRule` with one of these: a person, a type, a state, or a period.
 */
export interface ListRuleChoices {
  /** Everything linked to one person: `{ linkedTo: person.id }`. Core's rule follows links only; see `usePeopleView` for the wider "involves". */
  readonly people: readonly { readonly id: string; readonly title: string; readonly address: string; readonly rule: ListRule }[];
  /** Every item of one type: `{ itemType }`. */
  readonly types: readonly { readonly type: ItemType; readonly rule: ListRule }[];
  /** Kept items have no task status. */
  readonly states: readonly { readonly status?: Status; readonly label: string; readonly rule: ListRule }[];
  /**
   * What belongs to one period: `{ periodId }`, the same things as the list
   * core keeps for the period by itself. `to` is the period's own page.
   */
  readonly periods: readonly { readonly id: string; readonly title: string; readonly to: Route; readonly rule: ListRule }[];
}

const STATE_LABELS: Readonly<Record<Status, string>> = { open: 'Open', waiting: 'Waiting', done: 'Finished' };

export interface ListEntryRow extends NodeRow {
  /** Left to do, finished, or archived (kept as the list's history). */
  readonly bucket: 'left' | 'finished' | 'archived';
  readonly addedAt: InstantValue | null;
  /** In a period list: an item that takes the period from its project topic. */
  readonly inherited: boolean;
  readonly inheritedFrom: string | null;
  /** For a topic: how many of its tasks are done. Only a project topic has a checkbox. */
  readonly progress: { readonly done: number; readonly total: number } | null;
}

export interface ListDetail extends ListCard {
  /** How many entries it shows, archived targets included. */
  readonly entryCount: number;
  /** Still to do, and things that are only kept (a fact on a list has no box to tick). */
  readonly left: readonly ListEntryRow[];
  readonly finished: readonly ListEntryRow[];
  /** Archived targets, kept visible as the list's history. */
  readonly archivedEntries: readonly ListEntryRow[];
  /** Entry ids in the order shown, for selection and the keyboard. */
  readonly order: readonly string[];
}

export interface ListsData {
  /** Every current list with its entries, in core's order. */
  readonly lists: readonly ListDetail[];
  readonly archivedLists: readonly ListCard[];
  /** The list the address names, current or archived (an archived one opens with Restore), or null. */
  readonly chosen: ListDetail | null;
  /** The hand-made and rule lists, without the period lists: the Lists page's first section. */
  readonly own: readonly ListDetail[];
  /** The lists core keeps for the periods that are not archived, each with Left to do and Finished. */
  readonly periodLists: readonly ListDetail[];
  /** For the New list form. */
  readonly ruleChoices: ListRuleChoices;
  /** Areas a list can be pinned to when it is made. */
  readonly pinChoices: readonly { readonly id: string; readonly title: string }[];
}

export interface ListsActions extends NodeActions {
  create(title: string, options?: { areaId?: string; nodeIds?: readonly string[] } & MakeOptions): Promise<RunOutcome<'createList'>>;
  createRule(title: string, rule: ListRule, options?: { areaId?: string } & MakeOptions): Promise<RunOutcome<'createList'>>;
  renameList(listId: string, title: string): Promise<RunOutcome<'renameList'>>;
  archiveList(listId: string): Promise<RunOutcome<'archiveList'>>;
  /** Brings an archived list back. A period's list brings its archived period back too. */
  restoreList(listId: string): Promise<RunOutcome<'restoreList'>>;
  addEntry(listId: string, nodeId: string): Promise<RunOutcome<'addListEntry'>>;
  /** "Add entries…": several at once, one batch. */
  addEntries(listId: string, nodeIds: readonly string[]): Promise<ActionResult>;
  /** Pins a list that exists to an area, or makes it global (`null`). */
  pin(listId: string, areaId: string | null): Promise<RunOutcome<'pinList'>>;
  /** The settings form: a new name, a new pin, or both as one operation, so the name is never saved without the pin. */
  changeList(listId: string, changes: { readonly title?: string; readonly areaId?: string | null }): Promise<ActionResult>;
  removeEntry(listId: string, nodeId: string): Promise<RunOutcome<'removeListEntry'>>;
  /** Dragging an entry before or after another, in a hand-made list. */
  drop(listId: string, nodeId: string, target: { readonly at: 'before' | 'after'; readonly nodeId: string }): Promise<DropResult>;
  step(list: Pick<ListDetail, 'id' | 'order'>, nodeId: string, direction: StepDirection): Promise<DropResult>;
}

export type ListsView = ViewModel<ListsData, ListsActions>;

/** What the New list and Make list forms choose from. */
export type ListFormData = Pick<ListsData, 'ruleChoices' | 'pinChoices'>;
export type ListFormView = ViewModel<ListFormData, ListsActions>;

function ruleLabel(list: List, context: RowContext, titles: ReadonlyMap<string, string>): string {
  if (list.kind === 'period') return `Period · ${(list.periodId === null ? undefined : context.periods.get(list.periodId))?.title ?? list.title}`;
  const rule = list.rule;
  if (list.kind !== 'rule' || rule === null) return 'By hand';
  const parts: string[] = [];
  if (rule.periodId !== undefined) parts.push(`Period · ${context.periods.get(rule.periodId)?.title ?? 'a period'}`);
  if (rule.linkedTo !== undefined) parts.push(`Person · ${titles.get(rule.linkedTo) ?? 'someone'}`);
  if (rule.itemType !== undefined) parts.push(`Type · ${rule.itemType}`);
  if (rule.status !== undefined) parts.push(`State · ${STATE_LABELS[rule.status].toLowerCase()}`);
  if (rule.kept) parts.push('State · kept');
  if (rule.areaId !== undefined) parts.push(`Area · ${titles.get(rule.areaId) ?? 'an area'}`);
  if (rule.topicId !== undefined) parts.push(`Topic · ${titles.get(rule.topicId) ?? 'a topic'}`);
  return parts.length === 0 ? 'Rule' : parts.join(', ');
}

function listCard(list: List, context: RowContext, areaTitles: ReadonlyMap<string, string>, titles: ReadonlyMap<string, string> = areaTitles): ListCard {
  const period = list.periodId === null ? undefined : context.periods.get(list.periodId);
  const pinned = list.areaId === null ? null : (areaTitles.get(list.areaId) ?? null);
  return {
    ruleLabel: ruleLabel(list, context, titles),
    placeLabel: list.areaId === null ? 'Global' : `Pinned to ${pinned ?? 'an area'}`,
    id: list.id,
    title: list.title,
    kind: list.kind,
    computed: list.kind === 'rule' || list.kind === 'period',
    rule: list.rule,
    pinnedTo: list.areaId === null ? null : { id: list.areaId, title: areaTitles.get(list.areaId) ?? null, route: { name: 'area', areaId: list.areaId } },
    period: period === undefined ? null : { id: period.id, title: period.title, start: period.startDate, end: period.endDate },
    archived: list.archivedAt !== null,
    to: { name: 'lists', listId: list.id },
    list,
  };
}

/** A list's entries as rows. */
export function listEntryRows(entries: readonly ListViewEntry[], context: RowContext): ListEntryRow[] {
  return entries.map(
    (entry): ListEntryRow => ({
      ...rowOf(entry.node, context),
      bucket: entry.bucket,
      addedAt: entry.addedAt === null ? null : context.format.instant(entry.addedAt),
      inherited: entry.inherited,
      inheritedFrom: entry.inheritedFrom,
      progress: entry.progress,
    }),
  );
}

function listDetail(card: ListCard, view: CoreListView, context: RowContext): ListDetail {
  const rows = listEntryRows(view.entries, context);
  return {
    ...card,
    entryCount: rows.length,
    left: rows.filter((row) => row.bucket === 'left'),
    finished: rows.filter((row) => row.bucket === 'finished'),
    archivedEntries: rows.filter((row) => row.bucket === 'archived'),
    order: rows.map((row) => row.id),
  };
}

/** The draft key of the list form, by what it is open for: a list's own settings, a selection, or a new list. */
export function listFormKey(target: { readonly listId?: string | undefined; readonly selected?: readonly string[] | undefined }): string {
  if (target.listId !== undefined) return formKey.listSettings(target.listId);
  return target.selected === undefined ? formKey.list : formKey.listOf(target.selected);
}

/**
 * The entries picked in a form that can still go on a list: those among the
 * candidates (`listCandidates`), in the order picked. A draft can hold one
 * that was trashed or archived since; it could not be unticked, and the list
 * would be refused because of it. Null while the candidates are read.
 */
export function entriesStillThere(chosen: readonly string[], candidates: readonly { readonly id: string }[] | null): readonly string[] | null {
  if (candidates === null) return null;
  const there = new Set(candidates.map((row) => row.id));
  return chosen.filter((id) => there.has(id));
}

const made = ({ opId }: MakeOptions): MakeOptions => (opId === undefined ? {} : { opId });

type Orders = ReadonlyMap<string, readonly string[]>;
const NO_ORDERS: Orders = new Map();

/** `orders`: each list's entries in the order shown now, so a drop that changes nothing runs nothing. */
function useListActions(orders?: RefObject<Orders>): ListsActions {
  const nodeActions = useNodeActions();
  const { run, runBatch } = useRun();
  const dropper = useDropRunner();
  return useMemo(
    (): ListsActions => ({
      ...nodeActions,
      create: (title, options = {}) =>
        run('createList', { title, ...(options.areaId !== undefined ? { areaId: options.areaId } : {}), nodeIds: [...(options.nodeIds ?? [])] }, made(options)),
      createRule: (title, rule, options = {}) => run('createList', { title, kind: 'rule', rule, ...(options.areaId !== undefined ? { areaId: options.areaId } : {}) }, made(options)),
      renameList: (id, title) => run('renameList', { listId: id, title }),
      archiveList: (id) => run('archiveList', { listId: id }),
      restoreList: (id) => run('restoreList', { listId: id }),
      addEntry: (id, nodeId) => run('addListEntry', { listId: id, nodeId }),
      addEntries: async (id, nodeIds) => {
        const [only] = nodeIds;
        if (only === undefined) return { ok: true, batchId: null };
        if (nodeIds.length === 1) return actionResult(await run('addListEntry', { listId: id, nodeId: only }));
        return actionResult(
          await runBatch(
            `Add ${nodeIds.length} entries to a list`,
            nodeIds.map((nodeId) => ({ name: 'addListEntry', input: { listId: id, nodeId } })),
          ),
        );
      },
      pin: (id, areaId) => run('pinList', { listId: id, areaId }),
      changeList: async (id, { title, areaId }) => {
        // Both at once are one operation: the name is saved only if the pin is, here and when it syncs.
        if (title !== undefined && areaId !== undefined) return actionResult(await run('pinList', { listId: id, areaId, title }));
        if (title !== undefined) return actionResult(await run('renameList', { listId: id, title }));
        if (areaId !== undefined) return actionResult(await run('pinList', { listId: id, areaId }));
        return { ok: true, batchId: null };
      },
      removeEntry: (id, nodeId) => run('removeListEntry', { listId: id, nodeId }),
      drop: (id, nodeId, target) => dropper.run(planListDrop(id, nodeId, target, orders?.current.get(id)), 'Reorder a list'),
      step: (list, nodeId, direction) => dropper.run(planListStep(list.id, nodeId, list.order, direction), 'Reorder a list'),
    }),
    [nodeActions, run, runBatch, dropper, orders],
  );
}

function listChoices(areas: ReadResult<'listAreas'>, people: ReadResult<'listByType'>, context: RowContext): ListFormData {
  return {
    ruleChoices: {
      people: people.map((person) => ({ id: person.id, title: person.title, address: person.address, rule: { linkedTo: person.id } })),
      types: ITEM_TYPES.map((type) => ({ type, rule: { itemType: type } })),
      states: [
        ...(['open', 'waiting', 'done'] as const).map((status) => ({ status, label: STATE_LABELS[status], rule: { status } })),
        { label: 'Kept', rule: { kept: true } },
      ],
      periods: [...context.periods.values()]
        .filter((period) => period.archivedAt === null)
        .sort((a, b) => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0))
        .map((period): ListRuleChoices['periods'][number] => ({
          id: period.id,
          title: period.title,
          to: { name: 'periods', periodId: period.id },
          rule: { periodId: period.id },
        })),
    },
    pinChoices: areas.filter((entry) => entry.area.archivedAt === null).map((entry) => ({ id: entry.area.id, title: entry.area.title })),
  };
}

/** The New list form, a selection's Make list, and a list's own settings. No list's entries are read for it. */
export function useListForm(): ListFormView {
  const { context, reads } = useRowContext();
  const areas = useRead('listAreas');
  const people = useRead('listByType', { itemType: 'person' });
  const actions = useListActions();
  return useMemo(
    () =>
      viewModel([...reads, areas, people], actions, () =>
        context === null || areas.data === undefined || people.data === undefined ? null : listChoices(areas.data, people.data, context),
      ),
    [reads, context, areas, people, actions],
  );
}

export function useListsView(listId?: string): ListsView {
  const { context, reads } = useRowContext();
  const lists = useRead('listLists', { includeArchived: true });
  const areas = useRead('listAreas');
  const people = useRead('listByType', { itemType: 'person' });
  // Every current list, and the archived one the address names, so it can be opened and restored.
  const current = useMemo(
    () => (lists.data ?? []).filter((list) => list.kind !== 'system' && (list.archivedAt === null || list.id === listId)),
    [lists.data, listId],
  );
  const details = useReadMany(
    'getList',
    useMemo(() => current.map((list) => ({ listId: list.id })), [current]),
  );
  /** Each list's entries in the order shown now, so a drop that changes nothing runs nothing. */
  const orders = useRef<Orders>(NO_ORDERS);
  orders.current = useMemo(() => {
    const map = new Map<string, readonly string[]>();
    current.forEach((list, index) => {
      const view = details[index]?.data;
      if (view !== undefined) map.set(list.id, view.entries.map((entry) => entry.node.id));
    });
    return map;
  }, [current, details]);

  const actions = useListActions(orders);

  return useMemo(
    () =>
      viewModel([...reads, lists, areas, people, ...details], actions, (): ListsData | null => {
        if (context === null || lists.data === undefined || areas.data === undefined || people.data === undefined) return null;
        const areaTitles = new Map(areas.data.map((entry) => [entry.area.id, entry.area.title]));
        const titles = new Map<string, string>([...areaTitles, ...people.data.map((person): [string, string] => [person.id, person.title])]);
        const built: ListDetail[] = [];
        current.forEach((list, index) => {
          const view = details[index]?.data;
          if (view !== undefined) built.push(listDetail(listCard(list, context, areaTitles, titles), view, context));
        });
        if (built.length !== current.length) return null;
        const shown = built.filter((list) => !list.archived);
        return {
          lists: shown,
          archivedLists: lists.data.filter((list) => list.archivedAt !== null && list.kind !== 'system').map((list) => listCard(list, context, areaTitles, titles)),
          chosen: built.find((list) => list.id === listId) ?? null,
          own: shown.filter((list) => list.kind !== 'period'),
          periodLists: shown.filter((list) => list.kind === 'period'),
          ...listChoices(areas.data, people.data, context),
        };
      }),
    [reads, context, lists, areas, people, details, current, actions, listId],
  );
}
