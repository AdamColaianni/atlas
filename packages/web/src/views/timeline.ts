import { plannedMonthOf, type KnownSettings, type NodeView, type WindowKind } from '@atlas/core/browser';
import { useCallback, useMemo, useState } from 'react';
import { SKIP, useAtlas, useRead } from '../data/hooks.js';
import { toFacadeError } from '../facade/client.js';
import { addMonths, monthBounds, monthOf, type DateValue, type MonthValue } from '../format/dates.js';
import { planTimelineDrop, planWindowShift, planWindowStep, type DropPlan, type TimelineDrop, type WindowRef } from '../interaction/drop.js';
import { useDropRunner, type DropResult } from '../interaction/use-drop.js';
import type { Route } from '../routing/routes.js';
import { useNodeActions, type NodeActions } from './actions.js';
import { useRowContext } from './context.js';
import { periodStatus, usePeriodCards, type PeriodStatus } from './periods.js';
import { rowOf, viewModel, type Destination, type NodeRow, type ViewModel } from './shapes.js';
import { countSlips } from './slips.js';

/**
 * The timeline as data with no geometry in it: what spans which dates, what
 * is due when, what was finished, grouped by area. Where a bar sits, how
 * wide a day is, and which lane it takes are the layout's.
 */

// ----------------------------------------------------------------- range

export interface TimelineRange {
  /** `YYYY-MM-DD`, the first day shown. */
  readonly from: string;
  readonly to: string;
}

/** Two months back and eight ahead, as the timeline opens: whole months around today. */
export function rangeAround(today: string, back = 2, ahead = 8): TimelineRange {
  const month = monthOf(today);
  return { from: monthBounds(addMonths(month, -back)).start, to: monthBounds(addMonths(month, ahead)).end };
}

export function panRange(range: TimelineRange, months: number): TimelineRange {
  return { from: monthBounds(addMonths(monthOf(range.from), months)).start, to: monthBounds(addMonths(monthOf(range.to), months)).end };
}

const RANGE_KEY = 'atlas.timeline.range';

function storedRange(): TimelineRange | null {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(RANGE_KEY) ?? 'null');
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { from, to } = parsed as { from?: unknown; to?: unknown };
    const shaped = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
    return shaped(from) && shaped(to) && from <= to ? { from, to } : null;
  } catch {
    return null;
  }
}

function storeRange(range: TimelineRange): void {
  try {
    globalThis.localStorage?.setItem(RANGE_KEY, JSON.stringify(range));
  } catch {
    // Storage may be off; the timeline then opens around today.
  }
}

export interface TimelineRangeControl {
  /** Null until the settings are in. */
  readonly range: TimelineRange | null;
  /** Earlier (negative) or later, by whole months. */
  pan(months: number): void;
  toToday(): void;
  set(range: TimelineRange): void;
}

/**
 * The dates the timeline shows. It opens around today, or where it was left
 * on this device, as the `timeline_opens` setting says. Where it was left is
 * kept on the device, not synced.
 */
export function useTimelineRange(): TimelineRangeControl {
  const settings = useRead('getSettings');
  const today = settings.data?.today ?? null;
  const opens: KnownSettings['timeline_opens'] | null = settings.data?.timeline_opens ?? null;
  const [chosen, setChosen] = useState<TimelineRange | null>(null);
  const range = useMemo((): TimelineRange | null => {
    if (chosen !== null) return chosen;
    if (today === null) return null;
    return (opens === 'last' ? storedRange() : null) ?? rangeAround(today);
  }, [chosen, today, opens]);
  const set = useCallback((next: TimelineRange) => {
    storeRange(next);
    setChosen(next);
  }, []);
  const pan = useCallback(
    (months: number) => {
      if (range !== null) set(panRange(range, months));
    },
    [range, set],
  );
  const toToday = useCallback(() => {
    if (today !== null) set(rangeAround(today));
  }, [today, set]);
  return useMemo(() => ({ range, pan, toToday, set }), [range, pan, toToday, set]);
}

// ------------------------------------------------------------------ data

/** Something planned, with the dates it spans. */
export interface TimelineSpan {
  readonly row: NodeRow;
  /** The dates in effect, which may reach outside the range shown. */
  readonly start: string;
  readonly end: string;
  /** `inherited`: an item with no window of its own, shown inside its project topic's span. */
  readonly kind: WindowKind | 'inherited';
  /** For a period window: the period, so spans can be drawn as one group. */
  readonly periodId: string | null;
  /** For an inherited span: the project topic whose bar it sits in. */
  readonly insideTopicId: string | null;
  readonly slipped: boolean;
  /** Dragging can move it: it has dates of its own (a day, a week, or a month). */
  readonly movable: boolean;
}

/**
 * One bar in an area's row. A project topic, and anything with dates of its
 * own, is a bar by itself. Items scheduled to one period are drawn together
 * as one bar, "4 items · Spring 2027". An item that takes its window from
 * its project topic is no bar: it sits inside the topic's.
 */
export type TimelineBar =
  | { readonly kind: 'single'; readonly key: string; readonly title: string; readonly start: string; readonly end: string; /** "Mar 8 – 14". */ readonly range: string; readonly slipped: boolean; readonly span: TimelineSpan; readonly to: Destination }
  | {
      readonly kind: 'period-group';
      readonly key: string;
      /** "4 items · Spring 2027". */
      readonly title: string;
      readonly start: string;
      readonly end: string;
      readonly range: string;
      /** Some of them are open past the period's end. */
      readonly slipped: boolean;
      readonly periodId: string;
      readonly count: number;
      readonly spans: readonly TimelineSpan[];
      /** The area's page, where each of them carries the period's badge. */
      readonly to: Destination;
    };

export interface TimelineGroup {
  readonly area: { readonly id: string; readonly title: string; readonly route: Route; /** Hidden from agents. */ readonly private: boolean };
  /** The bars to draw, earliest first. */
  readonly bars: readonly TimelineBar[];
  /** "3 scheduled · 2 done", under the area's name. */
  readonly label: string;
  /** Everything planned in this area that overlaps the range, earliest first. */
  readonly spans: readonly TimelineSpan[];
  /** The same spans that follow a period, gathered by period, for drawing "4 items · Spring 2027" as one bar. */
  readonly byPeriod: readonly { readonly periodId: string; readonly title: string; readonly spans: readonly TimelineSpan[] }[];
  /** Finished in the range, oldest first. */
  readonly finished: readonly { readonly row: NodeRow; readonly day: DateValue }[];
  /** Due in the range. */
  readonly deadlines: readonly { readonly row: NodeRow; readonly date: DateValue; readonly overdue: boolean }[];
  readonly counts: { readonly planned: number; readonly finished: number };
}

export interface TimelineFlagValue {
  /** `deadline`: the node is due that day. `date`: a date item falls on it, or a person's birthday does (`row.itemType` is `person`). */
  readonly kind: 'deadline' | 'date';
  /** The day it falls on. The date stored is in `row.dated`. */
  readonly date: DateValue;
  /** It falls on this day every year: one node then has a mark for each year in the range. */
  readonly yearly: boolean;
  readonly nodeId: string;
  readonly title: string;
  readonly address: string;
  /** What its lock says, as a row's does (`NodeRow.privateLabel`). Null when agents can read it. */
  readonly privateLabel: string | null;
  /** The thing that is due, or the date item. */
  readonly row: NodeRow | null;
  readonly to: Destination;
}

export interface TimelineData {
  readonly range: TimelineRange;
  readonly today: DateValue;
  readonly todayInRange: boolean;
  /** Every month the range touches. */
  readonly months: readonly MonthValue[];
  /**
   * The period row: periods that overlap the range, as bands, earliest
   * first. A band opens the period's list (`to`); editing is in Manage
   * periods (`managePeriods`).
   */
  readonly periods: readonly {
    readonly id: string;
    readonly title: string;
    /** The title, with " · Archived" for an archived one. */
    readonly label: string;
    readonly start: string;
    readonly end: string;
    /** "Mar 1 – May 30". */
    readonly range: string;
    readonly current: boolean;
    readonly archived: boolean;
    readonly status: PeriodStatus;
    readonly to: Route;
  }[];
  readonly managePeriods: Route;
  /** The dated-items lane: every day in the range that a date item or a birthday falls on, earliest first. Each opens its item. */
  readonly datedItems: readonly TimelineFlagValue[];
  /** Dated marks: deadlines, date items' dates, and birthdays. */
  readonly flags: readonly TimelineFlagValue[];
  /** One group per area that has something in the range, in the sidebar's order. */
  readonly groups: readonly TimelineGroup[];
  /** Everything open whose window has ended, most slipped first, whether or not it is in the range. */
  readonly slipped: readonly NodeRow[];
  /** Open tasks with no window at all. */
  readonly unscheduled: number;
  /** "12 tasks without a window". */
  readonly unscheduledLabel: string;
  /** The slipped jump: how many things are slipped, and the first to scroll to and open. Count 0: no control. */
  readonly slippedJump: { readonly count: number; readonly first: NodeRow | null };
  /** The overdue shortcut: things past their deadline (core's `listOverdue`), and the first to open. Count 0: no control. */
  readonly overdue: { readonly count: number; readonly first: NodeRow | null };
  /** All of them, earliest first: the phone's Overdue section. Empty: no section. */
  readonly overdueRows: readonly NodeRow[];
  /**
   * The phone's layout, month by month from this month on: the periods that
   * begin (or are running) in it, its deadlines and dated items by date,
   * and what is scheduled in it (core's `plannedMonthOf`). An earlier month
   * is there only for what was planned in it and is over without having
   * slipped, such as something waiting. Slipped things are in `slipped`, above.
   */
  readonly agenda: readonly {
    readonly month: MonthValue;
    /** `countsLabel`: "4 scheduled · 3 left", when the view was asked for them (`periodCounts`). */
    readonly periods: readonly { readonly id: string; readonly title: string; readonly range: string; readonly status: PeriodStatus; readonly countsLabel: string | null; readonly to: Route }[];
    readonly events: readonly TimelineFlagValue[];
    readonly rows: readonly NodeRow[];
  }[];
  /** Finished in the range, newest first: the phone's folded "Finished since…" list. */
  readonly finishedRecently: readonly NodeRow[];
}

export interface TimelineActions extends NodeActions {
  /** What a drop would do, without doing it. */
  planDrop(nodeIds: readonly string[], drop: TimelineDrop): DropPlan;
  /** Scheduling by dragging: onto a day, a week, a month, a period, someday, or off the timeline. */
  drop(nodeIds: readonly string[], drop: TimelineDrop): Promise<DropResult>;
  /** Dragging a bar along by a number of days. */
  shift(node: WindowRef, days: number): Promise<DropResult>;
  /** The keyboard's scheduling: one unit earlier or later. */
  step(node: WindowRef, direction: 'earlier' | 'later'): Promise<DropResult>;
}

export type TimelineView = ViewModel<TimelineData, TimelineActions>;

function monthsIn(range: TimelineRange): string[] {
  const months: string[] = [];
  for (let month = monthOf(range.from); month <= monthOf(range.to); month = addMonths(month, 1)) months.push(month);
  return months;
}

function spanOf(node: NodeView, row: NodeRow): TimelineSpan | null {
  const inherited = node.windowKind === null ? node.inheritedWindow : null;
  const start = inherited?.start ?? node.effectiveStart;
  const end = inherited?.end ?? node.effectiveEnd;
  if (start === null || end === null) return null;
  const kind = inherited !== null ? 'inherited' : (node.windowKind ?? 'inherited');
  return {
    row,
    start,
    end,
    kind,
    periodId: node.periodId,
    insideTopicId: inherited?.topicId ?? null,
    slipped: node.slipped,
    movable: kind === 'day' || kind === 'week' || kind === 'month',
  };
}

export interface TimelineOptions {
  /** Count what is scheduled to each period, for the phone's list. It reads every period's list, so it is off unless asked for. */
  readonly periodCounts?: boolean;
}

export function useTimelineView(range: TimelineRange | null, { periodCounts = false }: TimelineOptions = {}): TimelineView {
  const { context, reads } = useRowContext();
  const timeline = useRead('getTimeline', range === null ? SKIP : { from: range.from, to: range.to });
  const areas = useRead('listAreas');
  const slipped = useRead('listSlipped');
  const openTasks = useRead('listByType', { itemType: 'task', includeDone: false });
  const overdue = useRead('listOverdue');
  // Core's dated marks carry a title and an address and nothing of the item itself, so the items are read for their locks.
  const dateItems = useRead('listByType', { itemType: 'date' });
  const people = useRead('listByType', { itemType: 'person' });
  const cards = usePeriodCards(periodCounts);
  const nodeActions = useNodeActions();
  const { run } = useDropRunner();
  const { reads: store } = useAtlas();

  const actions = useMemo((): TimelineActions => {
    // Dragging a slipped bar answers its slip, as choosing a window does.
    const counted = async (plan: DropPlan, summary: string): Promise<DropResult> => {
      if (!plan.ok) return run(plan, summary);
      try {
        return await run({ ok: true, calls: await countSlips(store, plan.calls) }, summary);
      } catch (error) {
        return { status: 'refused', error: toFacadeError(error) };
      }
    };
    return {
      ...nodeActions,
      planDrop: planTimelineDrop,
      drop: (nodeIds, drop) => counted(planTimelineDrop(nodeIds, drop), nodeIds.length === 1 ? 'Schedule 1 thing' : `Schedule ${nodeIds.length} things`),
      shift: (node, days) => counted(planWindowShift(node, days), 'Move a window'),
      step: (node, direction) => counted(planWindowStep(node, direction), 'Move a window'),
    };
  }, [nodeActions, run, store]);

  return useMemo(
    () =>
      viewModel([...reads, timeline, areas, slipped, openTasks, overdue, dateItems, people, ...cards.reads], actions, (): TimelineData | null => {
        if (context === null || range === null || timeline.data === undefined || areas.data === undefined) return null;
        if (slipped.data === undefined || openTasks.data === undefined || overdue.data === undefined || dateItems.data === undefined || people.data === undefined) return null;
        if (periodCounts && cards.cards === null) return null;
        const { format } = context;
        const view = timeline.data;
        const row = (node: NodeView): NodeRow => rowOf(node, context);

        interface Building {
          spans: TimelineSpan[];
          finished: { row: NodeRow; day: DateValue }[];
          deadlines: { row: NodeRow; date: DateValue; overdue: boolean }[];
          title: string;
        }
        const byArea = new Map<string, Building>();
        const group = (node: NodeView): Building => {
          let found = byArea.get(node.areaId);
          if (found === undefined) {
            found = { spans: [], finished: [], deadlines: [], title: node.areaTitle };
            byArea.set(node.areaId, found);
          }
          return found;
        };
        // A routine's window stays off the timeline. Core's `getTimeline` has no such rule, so it is left out here.
        // The date it is next due is a deadline, and is marked with the others below.
        const planned = view.planned.filter((node) => node.itemType !== 'routine');
        for (const node of planned) {
          const span = spanOf(node, row(node));
          if (span !== null) group(node).spans.push(span);
        }
        for (const node of view.finished) {
          if (node.doneAt !== null) group(node).finished.push({ row: row(node), day: format.instant(node.doneAt).day });
        }
        for (const node of view.deadlines) {
          if (node.deadline !== null) group(node).deadlines.push({ row: row(node), date: format.date(node.deadline), overdue: node.overdue });
        }

        // The sidebar's order; an area the list does not hold (none should be missing) goes last.
        const order = areas.data.map((entry) => entry.area.id);
        const privateAreas = new Set(areas.data.filter((entry) => entry.area.effectivePrivacy === 'none').map((entry) => entry.area.id));
        const ids = [...byArea.keys()].sort((a, b) => (order.indexOf(a) === -1 ? Infinity : order.indexOf(a)) - (order.indexOf(b) === -1 ? Infinity : order.indexOf(b)));
        const groups = ids.map((id): TimelineGroup => {
          const built = byArea.get(id) as Building;
          const periods = new Map<string, TimelineSpan[]>();
          for (const span of built.spans) {
            if (span.kind !== 'period' || span.periodId === null) continue;
            periods.set(span.periodId, [...(periods.get(span.periodId) ?? []), span]);
          }
          const areaRoute: Route = { name: 'area', areaId: id };
          const bars: TimelineBar[] = [];
          const grouped = new Map<string, TimelineSpan[]>();
          for (const span of built.spans) {
            if (span.kind === 'inherited') continue;
            // A project is its own bar, even when it follows a period.
            if (span.kind === 'period' && span.periodId !== null && span.row.kind === 'item') {
              grouped.set(span.periodId, [...(grouped.get(span.periodId) ?? []), span]);
              continue;
            }
            bars.push({ kind: 'single', key: span.row.id, title: span.row.title, start: span.start, end: span.end, range: format.range(span.start, span.end), slipped: span.slipped, span, to: { route: { name: 'timeline' }, selected: span.row.id } });
          }
          for (const [periodId, spans] of grouped) {
            const first = spans[0];
            if (first === undefined) continue;
            const title = context.periods.get(periodId)?.title ?? '';
            bars.push({
              kind: 'period-group',
              key: `${id}:${periodId}`,
              title: `${spans.length} ${spans.length === 1 ? 'item' : 'items'} · ${title}`,
              start: first.start,
              end: first.end,
              range: format.range(first.start, first.end),
              slipped: spans.some((span) => span.slipped),
              periodId,
              count: spans.length,
              spans,
              to: { route: areaRoute, selected: null },
            });
          }
          bars.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
          const scheduled = built.spans.filter((span) => span.kind !== 'inherited').length;
          return {
            area: { id, title: built.title, route: areaRoute, private: privateAreas.has(id) },
            bars,
            label: `${scheduled} scheduled · ${built.finished.length} done`,
            spans: built.spans,
            byPeriod: [...periods].map(([periodId, spans]) => ({ periodId, title: context.periods.get(periodId)?.title ?? '', spans })),
            finished: built.finished,
            deadlines: built.deadlines,
            counts: { planned: built.spans.length, finished: built.finished.length },
          };
        });

        const marked = new Map([...view.deadlines, ...dateItems.data, ...people.data].map((node) => [node.id, node]));
        const flags = view.flags.map((flag): TimelineFlagValue => {
          const node = marked.get(flag.nodeId);
          const of = node === undefined ? null : row(node);
          return {
            kind: flag.kind,
            date: format.date(flag.date),
            yearly: flag.repeats === 'yearly',
            nodeId: flag.nodeId,
            title: flag.title,
            address: flag.address,
            privateLabel: of?.privateLabel ?? null,
            row: of,
            to: { route: { name: 'timeline' }, selected: flag.nodeId },
          };
        });
        const byStart = <T extends { startDate: string }>(a: T, b: T): number => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0);
        const periods = [...view.periods].sort(byStart).map((period) => ({
          id: period.id,
          title: period.title,
          label: period.archivedAt === null ? period.title : `${period.title} · Archived`,
          start: period.startDate,
          end: period.endDate,
          range: format.range(period.startDate, period.endDate),
          // Computed here for want of a core field: a period carries no `current` flag. The dates and "today" are core's.
          current: period.archivedAt === null && period.startDate <= view.today && period.endDate >= view.today,
          archived: period.archivedAt !== null,
          status: periodStatus(period, view.today),
          to: { name: 'periods', periodId: period.id } as Route,
        }));

        // The phone's month list. Core says which month planned work is under; a period is under the month it starts in, or this month when it is already running.
        const monthKey = (date: string): string => monthOf(date < view.today ? view.today : date);
        const months = new Map<string, { periods: (typeof periods)[number][]; events: TimelineFlagValue[]; rows: NodeRow[] }>();
        const inMonth = (key: string): { periods: (typeof periods)[number][]; events: TimelineFlagValue[]; rows: NodeRow[] } => {
          let found = months.get(key);
          if (found === undefined) {
            found = { periods: [], events: [], rows: [] };
            months.set(key, found);
          }
          return found;
        };
        for (const node of planned) {
          const month = plannedMonthOf(node, view.today);
          if (month !== null) inMonth(month).rows.push(row(node));
        }
        for (const flag of flags) if (flag.date.date >= view.today) inMonth(monthOf(flag.date.date)).events.push(flag);
        for (const period of periods) if (!period.archived && period.end >= view.today) inMonth(monthKey(period.start)).periods.push(period);
        const agenda = [...months.keys()].sort().map((key) => {
          const month = months.get(key) as { periods: (typeof periods)[number][]; events: TimelineFlagValue[]; rows: NodeRow[] };
          return {
            month: format.month(key),
            periods: month.periods.map((period) => ({
              id: period.id,
              title: period.title,
              range: period.range,
              status: period.status,
              countsLabel: cards.cards?.find((card) => card.id === period.id)?.countsLabel ?? null,
              to: period.to,
            })),
            events: [...month.events].sort((a, b) => (a.date.date < b.date.date ? -1 : a.date.date > b.date.date ? 1 : 0)),
            rows: month.rows,
          };
        });

        // Computed here for want of a core read: nothing counts open tasks with no window at all across the tree.
        // (`AreaCounts.scheduled` is per area, counts routines and project topics too, and treats someday as no date.)
        const unscheduled = openTasks.data.filter((node) => node.windowKind === null && node.inheritedWindow === null).length;
        const slippedRows = slipped.data.map(row);
        const overdueRows = overdue.data.map(row);
        return {
          range,
          today: format.date(view.today),
          todayInRange: view.today >= range.from && view.today <= range.to,
          months: monthsIn(range).map((month) => format.month(month)),
          periods,
          managePeriods: { name: 'periods' },
          datedItems: flags.filter((flag) => flag.kind === 'date'),
          flags,
          groups,
          slipped: slippedRows,
          unscheduled,
          unscheduledLabel: `${unscheduled} ${unscheduled === 1 ? 'task' : 'tasks'} without a window`,
          slippedJump: { count: slippedRows.length, first: slippedRows[0] ?? null },
          overdue: { count: overdueRows.length, first: overdueRows[0] ?? null },
          overdueRows,
          agenda,
          finishedRecently: view.finished
            .filter((node) => node.doneAt !== null)
            .sort((a, b) => ((a.doneAt ?? '') > (b.doneAt ?? '') ? -1 : 1))
            .map(row),
        };
      }),
    [reads, context, range, timeline, areas, slipped, openTasks, overdue, dateItems, people, cards, periodCounts, actions],
  );
}
