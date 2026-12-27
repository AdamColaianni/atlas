import type { NodeView, Placement, WindowInput } from '@atlas/core/browser';
import { useCallback, useMemo, useRef } from 'react';
import { useDeviceIdSet } from '../data/device.js';
import { useRead, useRun } from '../data/hooks.js';
import type { OperationCall } from '../data/runtime.js';
import { facadeError } from '../facade/client.js';
import type { DateValue } from '../format/dates.js';
import { planListDrop, planListStep, type StepDirection } from '../interaction/drop.js';
import { useDropRunner, type DropResult } from '../interaction/use-drop.js';
import { actionResult, useNodeActions, type ActionResult, type NodeActions } from './actions.js';
import type { ItemRow } from './areas.js';
import { useRowContext } from './context.js';
import { DECLINED_ROUTINES, windowChoices, type WindowChoice } from './detail.js';
import { routineState } from './routines.js';
import { rowOf, viewModel, type NodeRow, type RowContext, type ViewModel } from './shapes.js';

/** Today's list and what could go on it next. */

/**
 * Slipped things that share one ended period: "Carry 3 from Fall 2026 to…".
 * Offered only when two or more do. Each row keeps its own four actions.
 */
export interface CarryGroup {
  readonly period: { readonly id: string; readonly title: string; /** "Sep 1 – Dec 12", to tell two periods of one name apart. */ readonly range: string };
  readonly count: number;
  readonly rows: readonly NodeRow[];
  /** "Carry 3 from Fall 2026 to…" */
  readonly label: string;
  /** Where they can go: the window choices, without the period they come from. */
  readonly choices: readonly WindowChoice[];
}

/**
 * The slipped candidates gathered by the period they were scheduled to, for
 * the periods that have ended and hold two or more of them. A slipped thing
 * with dates of its own belongs to no group and stays on its own.
 */
export function carryGroups(slipped: readonly NodeView[], context: RowContext): CarryGroup[] {
  const today = context.format.today;
  const byPeriod = new Map<string, NodeView[]>();
  for (const node of slipped) {
    if (node.windowKind !== 'period' || node.periodId === null) continue;
    byPeriod.set(node.periodId, [...(byPeriod.get(node.periodId) ?? []), node]);
  }
  const groups: CarryGroup[] = [];
  for (const [periodId, nodes] of byPeriod) {
    const period = context.periods.get(periodId);
    if (period === undefined || period.endDate >= today || nodes.length < 2) continue;
    groups.push({
      period: { id: period.id, title: period.title, range: context.format.range(period.startDate, period.endDate) },
      count: nodes.length,
      rows: nodes.map((node) => rowOf(node, context)),
      label: `Carry ${nodes.length} from ${period.title} to…`,
      choices: windowChoices(today, context.periods.values(), null, context).filter((choice) => choice.key !== `period:${period.id}`),
    });
  }
  return groups;
}

/** Soonest next due first, none last. Of one day, the order given stays. */
export function byNextDue(a: Pick<NodeView, 'deadline'>, b: Pick<NodeView, 'deadline'>): number {
  if (a.deadline === b.deadline) return 0;
  if (a.deadline === null || b.deadline === null) return a.deadline === null ? 1 : -1;
  return a.deadline < b.deadline ? -1 : 1;
}

/** A slipped candidate, with how often it has slipped. */
export interface SlippedRow extends NodeRow {
  readonly slips: {
    /** How many times, the slip now open counted: `slipCount` counts only those already decided. */
    readonly times: number;
    /** It slipped often enough for the line "Slipped 3 times. Still worth doing?" (core's `slipsBeforeAsking`). */
    readonly ask: boolean;
  };
}

export interface DoNextData {
  readonly today: DateValue;
  /** The Do next list's own id, for reordering its entries. */
  readonly listId: string;
  readonly limit: number;
  /** How many more fit. */
  readonly room: number;
  /** How many entries are beyond the limit. Above zero, the list shows that it is over; nothing is blocked. */
  readonly over: number;
  /** One per slot up to the limit: true when filled. */
  readonly slots: readonly boolean[];
  /** Today's entries in order. `flags.pulledForward` marks one whose window has not opened. */
  readonly entries: readonly NodeRow[];
  readonly candidates: {
    /** Open, and the window has ended. Each asks for one decision (`actions.resolveSlip`). */
    readonly slipped: readonly SlippedRow[];
    /** Open, and today falls inside the window. */
    readonly openWindows: readonly NodeRow[];
    /** Came back often and still has no window. Most repeated first. */
    readonly oftenRepeated: readonly NodeRow[];
  };
  /**
   * Things to do whose deadline has passed (core's `listOverdue`), earliest
   * first: the Overdue section, separate from Slipped. Empty: no section.
   */
  readonly overdue: readonly NodeRow[];
  /**
   * The Routines section: every routine that is not archived or in the trash,
   * the one due soonest first and those with no next due date last. The rows
   * are those of the area page, logged with `actions.logRoutine`. One that is
   * overdue or on today's list is there as well.
   */
  readonly routines: readonly ItemRow[];
  /** The groups "Carry all to…" offers in the Slipped header. Empty: the control is not shown. */
  readonly carry: readonly CarryGroup[];
  /**
   * "Done three times. Make it a routine?": what core offers
   * (`getWarnings().routineCandidates`), without those declined on this
   * device. Accept with `useDetailView(row.id).actions.makeRoutine`, decline
   * with `actions.keepAsTask`.
   */
  readonly routineOffers: readonly { readonly row: NodeRow; readonly times: number }[];
  /** Entry ids in order, for selection and the keyboard. */
  readonly order: readonly string[];
}

export interface DoNextActions extends NodeActions {
  /** Dragging an entry before or after another. */
  drop(nodeId: string, target: { readonly at: 'before' | 'after'; readonly nodeId: string }): Promise<DropResult>;
  /** The keyboard's reorder. */
  step(nodeId: string, direction: StepDirection): Promise<DropResult>;
  /** Adds a candidate at a place among today's entries (dragging it in). */
  addAt(nodeId: string, place: Placement): ReturnType<NodeActions['addToDoNext']>;
  /**
   * Moves every slipped thing of one ended period at once, undone with one
   * action. To another period it is core's `carryPeriod`, for exactly the
   * rows shown; to a week, a month, a date, or Someday it is one batch of
   * `resolveSlip`, so each slip is counted as it would be one by one.
   */
  carryAll(periodId: string, window: WindowInput): Promise<ActionResult>;
  /** Declines a routine offer, on this device. */
  keepAsTask(itemId: string): void;
}

export type DoNextView = ViewModel<DoNextData, DoNextActions>;

export function useDoNextView(): DoNextView {
  const { context, reads } = useRowContext();
  const doNext = useRead('getDoNext');
  const nodeActions = useNodeActions();
  const { run } = useDropRunner();
  const listId = doNext.data?.list.id ?? null;
  const order = useMemo(() => doNext.data?.entries.map(({ node }) => node.id) ?? [], [doNext.data]);

  const drop = useCallback(
    (nodeId: string, target: { readonly at: 'before' | 'after'; readonly nodeId: string }) =>
      run(listId === null ? { ok: false, reason: 'nothing_dragged' } : planListDrop(listId, nodeId, target, order), 'Reorder Do next'),
    [run, listId, order],
  );
  const step = useCallback(
    (nodeId: string, direction: StepDirection) =>
      run(listId === null ? { ok: false, reason: 'nothing_dragged' } : planListStep(listId, nodeId, order, direction), 'Reorder Do next'),
    [run, listId, order],
  );
  const { run: runOne, runBatch } = useRun();
  const declined = useDeviceIdSet(DECLINED_ROUTINES);
  const decline = declined.add;
  /** The groups as shown now: what "carry all" moves is what the screen listed, nothing that slipped since. */
  const shown = useRef<readonly CarryGroup[]>([]);
  const carryAll = useCallback(
    async (periodId: string, window: WindowInput): Promise<ActionResult> => {
      const group = shown.current.find((one) => one.period.id === periodId);
      if (group === undefined) return { ok: false, error: facadeError('not_found', 'Nothing from that period is slipped here now.', { periodId }), uncertain: false };
      const nodeIds = group.rows.map((row) => row.id);
      if (window.kind === 'period') return actionResult(await runOne('carryPeriod', { fromPeriodId: periodId, toPeriodId: window.periodId, nodeIds }));
      const calls = nodeIds.map(
        (nodeId): OperationCall => ({ name: 'resolveSlip', input: { nodeId, decision: window.kind === 'someday' ? { kind: 'someday' } : { kind: 'new_window', window } } }),
      );
      return actionResult(await runBatch(`Carry ${nodeIds.length} from ${group.period.title}`, calls));
    },
    [runOne, runBatch],
  );
  const actions = useMemo(
    (): DoNextActions => ({ ...nodeActions, drop, step, addAt: (nodeId, place) => nodeActions.addToDoNext(nodeId, place), carryAll, keepAsTask: (itemId) => decline(itemId) }),
    [nodeActions, drop, step, carryAll, decline],
  );
  const overdue = useRead('listOverdue');
  const warnings = useRead('getWarnings');
  const routines = useRead('listByType', { itemType: 'routine' });
  const carry = useMemo(() => (context === null || doNext.data === undefined ? [] : carryGroups(doNext.data.candidates.slipped, context)), [context, doNext.data]);
  shown.current = carry;

  return useMemo(
    () =>
      viewModel([...reads, doNext, overdue, warnings, routines], actions, (): DoNextData | null => {
        if (context === null || doNext.data === undefined || overdue.data === undefined || warnings.data === undefined || routines.data === undefined) return null;
        const view = doNext.data;
        const rows = (nodes: typeof view.candidates.slipped): NodeRow[] => nodes.map((node) => rowOf(node, context));
        return {
          today: context.format.date(context.format.today),
          listId: view.list.id,
          limit: view.limit,
          room: view.room,
          over: view.over,
          slots: Array.from({ length: view.limit }, (_, index) => index < view.entries.length),
          entries: view.entries.map(({ node }) => rowOf(node, context)),
          candidates: {
            slipped: view.candidates.slipped.map((node) => {
              const times = node.slipCount + 1;
              return { ...rowOf(node, context), slips: { times, ask: times >= view.slipsBeforeAsking } };
            }),
            openWindows: rows(view.candidates.openWindows),
            oftenRepeated: rows(view.candidates.oftenRepeated),
          },
          overdue: rows(overdue.data),
          routines: [...routines.data].sort(byNextDue).map((node) => ({ ...rowOf(node, context), routine: routineState(node, context) })),
          carry,
          routineOffers: warnings.data.routineCandidates
            .filter((entry) => !declined.ids.has(entry.node.id) && entry.node.itemType !== 'routine')
            .map((entry) => ({ row: rowOf(entry.node, context), times: entry.timesDoneAgain })),
          order,
        };
      }),
    [reads, context, doNext, overdue, warnings, routines, carry, declined.ids, actions, order],
  );
}
