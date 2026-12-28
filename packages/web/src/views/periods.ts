import { timelineMonth, timelineMonthRange, type List, type ListView as CoreListView, type ListViewEntry, type NodeView, type Period } from '@atlas/core/browser';
import { useMemo } from 'react';
import { WAS_MADE } from '../data/form-drafts.js';
import { SKIP, useAtlas, useRead, useReadMany, useRun } from '../data/hooks.js';
import type { RunOutcome } from '../data/runtime.js';
import type { ReadSnapshot } from '../data/store.js';
import { toFacadeError } from '../facade/client.js';
import { isDate, type DateValue } from '../format/dates.js';
import type { Route } from '../routing/routes.js';
import { actionResult, useNodeActions, type ActionResult, type MakeOptions, type NodeActions } from './actions.js';
import { useRowContext } from './context.js';
import { listEntryRows, type ListEntryRow } from './lists.js';
import { missingView, viewModel, type RowContext, type ViewModel } from './shapes.js';
import { countSlips, windowCall } from './slips.js';

/**
 * The user's periods: named spans with a start and an end. The automatic
 * weeks and months are not periods and never appear here; core holds a
 * period only when the user, or an agent, created it.
 */

/** Where a period stands today. Archived wins over the dates. */
export type PeriodStatus = 'current' | 'upcoming' | 'past' | 'archived';

const STATUS_LABELS: Readonly<Record<PeriodStatus, string>> = { current: 'Current', upcoming: 'Upcoming', past: 'Past', archived: 'Archived' };

/**
 * Computed here for want of a core field: a period carries its dates and
 * `archivedAt`, and no status. The dates and "today" are core's.
 */
export function periodStatus(period: Pick<Period, 'startDate' | 'endDate' | 'archivedAt'>, today: string): PeriodStatus {
  if (period.archivedAt !== null) return 'archived';
  if (period.endDate < today) return 'past';
  return period.startDate > today ? 'upcoming' : 'current';
}

export interface PeriodCard {
  readonly id: string;
  readonly title: string;
  readonly start: DateValue;
  readonly end: DateValue;
  /** "Mar 1 – May 30". */
  readonly range: string;
  readonly status: PeriodStatus;
  readonly statusLabel: string;
  readonly archived: boolean;
  /**
   * How many things are scheduled to it (finished ones included, things
   * archived since left out), and how many of those are still to do.
   * Counted here from the entries of the period's own list (`getList`), for
   * want of a count on `listPeriods`.
   */
  readonly scheduled: number;
  readonly left: number;
  /** "4 scheduled · 3 left", or "0 scheduled". */
  readonly countsLabel: string;
  /** For the edit form: "Changing the dates moves 4 scheduled entries." */
  readonly moveNote: string;
  /** The period's list page: Left to do and Finished. */
  readonly to: Route;
  /** The id of the list core keeps for the period. Null when it cannot be seen. */
  readonly listId: string | null;
  readonly period: Period;
}

export interface PeriodsData {
  /** Today falls inside them. Earliest first. */
  readonly current: readonly PeriodCard[];
  /** Not begun yet. Earliest first. */
  readonly upcoming: readonly PeriodCard[];
  /** Ended. Most recent first. */
  readonly past: readonly PeriodCard[];
  /** Archived, whatever their dates. Most recent first. */
  readonly archived: readonly PeriodCard[];
  /** The four groups in that order, for the keyboard. */
  readonly order: readonly string[];
  /** Today, for the form's checks. */
  readonly today: string;
}

/** What the New period and Edit period forms hold. Dates are `YYYY-MM-DD`. */
export interface PeriodForm {
  readonly title: string;
  readonly startDate: string;
  readonly endDate: string;
}

export interface PeriodActions {
  /** Makes a period. Core makes its list with it. */
  create(form: PeriodForm, options?: MakeOptions): Promise<RunOutcome<'createPeriod'>>;
  /**
   * "Create and select": makes the period and schedules the node to it, as
   * one batch undone with one action. When the period is made and the
   * scheduling is refused, the result says so and the period stays (undo
   * takes it back). Tried again with the same `opId`, it goes on with that
   * period. A slipped thing's slip is counted, as by any other choice.
   */
  createAndSelect(nodeId: string, form: PeriodForm, options?: MakeOptions): Promise<ActionResult>;
  /** Renames it or moves its dates. Everything scheduled to it moves with the dates. */
  edit(periodId: string, changes: Partial<PeriodForm>): Promise<RunOutcome<'editPeriod'>>;
  /** Takes it out of the window choices. Its list and its place on the timeline stay. */
  archive(periodId: string): Promise<RunOutcome<'archivePeriod'>>;
  /** Brings an archived period back, with its list unless that was archived by itself before. */
  restore(periodId: string): Promise<RunOutcome<'restorePeriod'>>;
}

/**
 * What is wrong with a period form before it is sent, as a sentence for the
 * field, or null. Core checks the same things and refuses them; this lets
 * the form say it beside the field. `forScheduling`: the form is "create
 * and select", where a period that has already ended would make the thing
 * slipped at once.
 */
export function periodFormProblem(form: PeriodForm, today: string, forScheduling = false): { readonly field: keyof PeriodForm; readonly message: string } | null {
  if (form.title.trim() === '') return { field: 'title', message: 'Give the period a name.' };
  if (!isDate(form.startDate)) return { field: 'startDate', message: 'Choose a start date.' };
  if (!isDate(form.endDate)) return { field: 'endDate', message: 'Choose an end date.' };
  if (form.endDate < form.startDate) return { field: 'endDate', message: 'End date must be on or after the start date.' };
  if (forScheduling && form.endDate < today) return { field: 'endDate', message: 'Choose a period that ends today or later.' };
  return null;
}

export function usePeriodActions(): PeriodActions {
  const { run, runBatchWith } = useRun();
  const runtime = useAtlas();
  return useMemo(
    (): PeriodActions => ({
      create: (form, options) => run('createPeriod', { title: form.title, startDate: form.startDate, endDate: form.endDate }, options),
      createAndSelect: async (nodeId, form, options = {}) => {
        const lost: { result: ActionResult | null } = { result: null };
        let there = false;
        const outcome = await runBatchWith('Make a period and schedule to it', async (step) => {
          const create = { name: 'createPeriod', input: { title: form.title, startDate: form.startDate, endDate: form.endDate } } as const;
          let made = await step(create, options.opId);
          if (!made.ok) return;
          let periodId = (made.value as Period | null)?.id;
          if (periodId === undefined) {
            // Made, now or by an earlier try, and the answer lost on the way: the log says which period it is.
            try {
              [periodId] = await runtime.rowsWrittenBy(made.opId, 'periods');
              if (!(await runtime.read('listPeriods', { includeArchived: true })).some((one) => one.id === periodId)) {
                // Taken back since: this is another one.
                made = await step(create);
                if (!made.ok) return;
                periodId = (made.value as Period | null)?.id;
              }
            } catch (error) {
              lost.result = { ok: false, error: toFacadeError(error), uncertain: true };
              return;
            }
          }
          if (periodId === undefined) return;
          there = true;
          try {
            for (const call of await countSlips(runtime.reads, [windowCall(nodeId, { kind: 'period', periodId })])) await step(call);
          } catch (error) {
            // The period stands; what it was made for could not be read, so nothing was scheduled.
            lost.result = { ok: false, error: toFacadeError(error), uncertain: false };
          }
        });
        const result = lost.result ?? actionResult(outcome);
        return result.ok || !there ? result : { ...result, error: { ...result.error, details: { ...result.error.details, [WAS_MADE]: true } } };
      },
      edit: (periodId, changes) =>
        run('editPeriod', {
          periodId,
          ...(changes.title !== undefined ? { title: changes.title } : {}),
          ...(changes.startDate !== undefined ? { startDate: changes.startDate } : {}),
          ...(changes.endDate !== undefined ? { endDate: changes.endDate } : {}),
        }),
      archive: (periodId) => run('archivePeriod', { periodId }),
      restore: (periodId) => run('restorePeriod', { periodId }),
    }),
    [run, runBatchWith, runtime],
  );
}

function periodCard(period: Period, list: List | undefined, view: CoreListView | undefined, context: RowContext): PeriodCard {
  const { format } = context;
  const entries = (view?.entries ?? []).filter((entry) => entry.bucket !== 'archived');
  const scheduled = entries.length;
  const left = entries.filter((entry) => entry.bucket === 'left' && entry.node.status !== null).length;
  const status = periodStatus(period, format.today);
  return {
    id: period.id,
    title: period.title,
    start: format.date(period.startDate),
    end: format.date(period.endDate),
    range: format.range(period.startDate, period.endDate),
    status,
    statusLabel: STATUS_LABELS[status],
    archived: period.archivedAt !== null,
    scheduled,
    left,
    countsLabel: scheduled === 0 ? '0 scheduled' : `${scheduled} scheduled · ${left} left`,
    moveNote: scheduled === 0 ? 'Nothing is scheduled for this period.' : `Changing the dates moves ${scheduled} scheduled ${scheduled === 1 ? 'entry' : 'entries'}.`,
    to: { name: 'periods', periodId: period.id },
    listId: list?.id ?? null,
    period,
  };
}

interface PeriodReads {
  readonly cards: readonly PeriodCard[] | null;
  readonly views: ReadonlyMap<string, CoreListView>;
  readonly reads: readonly ReadSnapshot<unknown>[];
}

/** Every period with its counts, from `listPeriods`, `listLists`, and each period's list. Nothing is read while it is not `enabled`. */
export function usePeriodCards(enabled = true): PeriodReads & { readonly context: RowContext | null } {
  const { context, reads } = useRowContext();
  const periods = useRead('listPeriods', { includeArchived: true });
  const lists = useRead('listLists', enabled ? { includeArchived: true } : SKIP);
  const periodLists = useMemo(() => (lists.data ?? []).filter((list) => list.kind === 'period' && list.periodId !== null), [lists.data]);
  const details = useReadMany(
    'getList',
    useMemo(() => periodLists.map((list) => ({ listId: list.id })), [periodLists]),
  );
  return useMemo(() => {
    const all = enabled ? [...reads, periods, lists, ...details] : [];
    if (context === null || periods.data === undefined || lists.data === undefined) return { cards: null, views: new Map(), reads: all, context };
    const views = new Map<string, CoreListView>();
    const byPeriod = new Map<string, List>();
    periodLists.forEach((list, index) => {
      if (list.periodId === null) return;
      byPeriod.set(list.periodId, list);
      const view = details[index]?.data;
      if (view !== undefined) views.set(list.periodId, view);
    });
    // Until each list is in, its counts are not known, and a zero would be a guess.
    if (views.size !== periodLists.length) return { cards: null, views, reads: all, context };
    return { cards: periods.data.map((period) => periodCard(period, byPeriod.get(period.id), views.get(period.id), context)), views, reads: all, context };
  }, [enabled, context, reads, periods, lists, periodLists, details]);
}

export type PeriodsView = ViewModel<PeriodsData, PeriodActions>;

/** Manage periods: current, upcoming, past, and archived, each with its dates and counts. */
export function usePeriodsView(): PeriodsView {
  const { cards, reads, context } = usePeriodCards();
  const actions = usePeriodActions();
  return useMemo(
    () =>
      viewModel(reads, actions, (): PeriodsData | null => {
        if (cards === null || context === null) return null;
        const byStart = (a: PeriodCard, b: PeriodCard): number => (a.start.date < b.start.date ? -1 : a.start.date > b.start.date ? 1 : 0);
        const group = (status: PeriodStatus, newestFirst: boolean): PeriodCard[] => {
          const sorted = cards.filter((card) => card.status === status).sort(byStart);
          return newestFirst ? sorted.reverse() : sorted;
        };
        const current = group('current', false);
        const upcoming = group('upcoming', false);
        const past = group('past', true);
        const archived = group('archived', true);
        return { current, upcoming, past, archived, order: [...current, ...upcoming, ...past, ...archived].map((card) => card.id), today: context.format.today };
      }),
    [reads, actions, cards, context],
  );
}

export interface SchedulePageData {
  readonly period: Pick<PeriodCard, 'title' | 'range' | 'statusLabel'>;
  /** Things to do that are still open or waiting. On a month's page, its dates and birthdays too. */
  readonly left: readonly ListEntryRow[];
  readonly finished: readonly ListEntryRow[];
  /** Scheduled to the period and not things to do: facts, links, notes ("lines kept as written"). Empty: no such section. */
  readonly kept: readonly ListEntryRow[];
  /** Every row's id in the order shown, for selection and the keyboard. */
  readonly order: readonly string[];
}

export interface PeriodPageData extends SchedulePageData {
  readonly period: PeriodCard;
}

function sections(entries: readonly ListViewEntry[], context: RowContext, toDo = (row: ListEntryRow) => row.doable) {
  const rows = listEntryRows(entries, context);
  const open = rows.filter((row) => row.bucket === 'left');
  const left = open.filter(toDo);
  const kept = open.filter((row) => !toDo(row));
  const finished = rows.filter((row) => row.bucket === 'finished');
  return { left, finished, kept, order: [...left, ...finished, ...kept].map((row) => row.id) };
}

export interface PeriodPageActions extends NodeActions {
  /** Editing and archiving the period itself. */
  readonly period: PeriodActions;
}

export type PeriodPageView = ViewModel<PeriodPageData, PeriodPageActions>;

/** One period's list: Left to do, and Finished. Opened from the period's name on the timeline and from Manage periods. */
export function usePeriodPage(periodId: string | null): PeriodPageView {
  const { cards, views, reads, context } = usePeriodCards();
  const nodeActions = useNodeActions();
  const periodActions = usePeriodActions();
  const actions = useMemo((): PeriodPageActions => ({ ...nodeActions, period: periodActions }), [nodeActions, periodActions]);
  return useMemo(() => {
    if (cards !== null && periodId !== null && !cards.some((card) => card.id === periodId)) {
      return missingView<PeriodPageData, PeriodPageActions>(actions, 'That period is not among the periods.', { periodId });
    }
    return viewModel(reads, actions, (): PeriodPageData | null => {
      if (cards === null || context === null || periodId === null) return null;
      const period = cards.find((card) => card.id === periodId);
      if (period === undefined) return null;
      return { period, ...sections(views.get(periodId)?.entries ?? [], context) };
    });
  }, [cards, views, reads, context, periodId, actions]);
}

/** One month as the timeline lists it (core's `timelineMonth`): what is planned, due, or dated in it, and what was finished in it. */
export function useMonthPage(month: string): ViewModel<SchedulePageData, NodeActions> {
  const { context, reads } = useRowContext();
  const actions = useNodeActions();
  const timeline = useRead('getTimeline', timelineMonthRange(month));
  // As for the timeline itself: a dated mark names its item and holds nothing else of it.
  const dateItems = useRead('listByType', { itemType: 'date' });
  const people = useRead('listByType', { itemType: 'person' });
  return useMemo(() => viewModel([...reads, timeline, dateItems, people], actions, () => {
    if (context === null || timeline.data === undefined || dateItems.data === undefined || people.data === undefined) return null;
    const { format } = context;
    const { start, end, label } = format.month(month);
    const status = periodStatus({ startDate: start, endDate: end, archivedAt: null }, format.today);
    const { left, finished } = timelineMonth(timeline.data, month, format.timeZone, [...dateItems.data, ...people.data]);
    const entry = (bucket: ListViewEntry['bucket']) => (node: NodeView): ListViewEntry => ({ node, bucket, inherited: false, inheritedFrom: null, progress: null, addedAt: null, note: null });
    return {
      period: { title: label, range: format.range(start, end), statusLabel: STATUS_LABELS[status] },
      // A date to come is one of the things the month still holds, though there is nothing to tick.
      ...sections([...left.map(entry('left')), ...finished.map(entry('finished'))], context, (row) => row.doable || row.dated !== null),
    };
  }), [reads, timeline, dateItems, people, actions, context, month]);
}
