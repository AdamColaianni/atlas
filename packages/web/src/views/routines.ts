import type { NodeView } from '@atlas/core/browser';
import { useMemo } from 'react';
import type { InstantValue } from '../format/dates.js';
import { useRowContext } from './context.js';
import { viewModel, type RowContext, type ViewModel } from './shapes.js';

/** When a routine was last done, for its row: "Weekly · Last done Mar 3", and whether Done is still on offer today. */
export interface RoutineState {
  readonly lastDone: InstantValue | null;
  readonly doneToday: boolean;
}

export interface RoutineStates {
  /** By item id: every routine among the nodes given. */
  readonly byId: ReadonlyMap<string, RoutineState>;
}

type Routine = Pick<NodeView, 'id' | 'itemType' | 'lastDoneAt'>;

/** From the node itself: core puts a routine's last-done date on it (`NodeView.lastDoneAt`), so nothing is read here. */
export function routineState(node: Routine, context: RowContext): RoutineState {
  const lastDone = node.lastDoneAt === null ? null : context.format.instant(node.lastDoneAt);
  return { lastDone, doneToday: lastDone?.day.date === context.format.today };
}

const NO_ACTIONS = Object.freeze({});

/** The same for one routine, for a row in a view that does not carry it. Null while there is no routine to ask about. */
export function useRoutineState(node: Routine | null): ViewModel<RoutineState, Record<never, never>> {
  const { context, reads } = useRowContext();
  return useMemo(() => viewModel(reads, NO_ACTIONS, () => (context === null || node === null ? null : routineState(node, context))), [reads, node, context]);
}

/** The last time each routine among `nodes` was done. */
export function useRoutineStates(nodes: readonly Routine[], context: RowContext | null): RoutineStates {
  return useMemo(() => {
    const byId = new Map<string, RoutineState>();
    if (context !== null) for (const node of nodes) if (node.itemType === 'routine') byId.set(node.id, routineState(node, context));
    return { byId };
  }, [nodes, context]);
}
