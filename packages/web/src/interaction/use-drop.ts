import { useCallback, useMemo } from 'react';
import { useRun, type UncertainChange } from '../data/hooks.js';
import type { BatchOutcome, RunOutcome } from '../data/runtime.js';
import type { FacadeError } from '../facade/client.js';
import type { DropPlan, DropRefusal } from './drop.js';

/**
 * What became of a drop: it ran, the plan offered nothing, the copy refused
 * it, or no answer came and it may have applied (`uncertain`: say so, and do
 * not invite a blind repeat).
 */
export type DropResult =
  | { readonly status: 'done'; readonly outcome: RunOutcome | BatchOutcome }
  | { readonly status: 'not_offered'; readonly reason: DropRefusal; readonly areaId?: string }
  | { readonly status: 'refused'; readonly error: FacadeError }
  | { readonly status: 'uncertain'; readonly error: FacadeError };

export interface DropRunner {
  /**
   * Runs a plan from `drop.ts`. One call runs as one operation; several run
   * as one batch, named by `summary`, so one undo takes the whole drop back.
   */
  run(plan: DropPlan, summary: string): Promise<DropResult>;
  readonly busy: boolean;
  readonly refusal: FacadeError | null;
  /** The last drop whose outcome is not known. */
  readonly uncertain: UncertainChange | null;
}

/** Carries out what the drop logic worked out, for the pointer and the keyboard alike. */
export function useDropRunner(): DropRunner {
  const { runCall, runBatch, busy, refusal, uncertain } = useRun();
  const run = useCallback(
    async (plan: DropPlan, summary: string): Promise<DropResult> => {
      if (!plan.ok) return { status: 'not_offered', reason: plan.reason, ...(plan.areaId !== undefined ? { areaId: plan.areaId } : {}) };
      const [only] = plan.calls;
      if (plan.calls.length === 1 && only !== undefined) {
        const outcome = await runCall(only);
        if (outcome.ok) return { status: 'done', outcome };
        return outcome.uncertain ? { status: 'uncertain', error: outcome.error } : { status: 'refused', error: outcome.error };
      }
      const outcome = await runBatch(summary, plan.calls);
      if (!outcome.ok) return { status: 'refused', error: outcome.error };
      const unsure = outcome.outcomes.find((one) => !one.ok && one.uncertain);
      if (unsure !== undefined && !unsure.ok) return { status: 'uncertain', error: unsure.error };
      const failed = outcome.outcomes.find((one) => !one.ok);
      return failed !== undefined && !failed.ok && outcome.refused === outcome.outcomes.length
        ? { status: 'refused', error: failed.error }
        : { status: 'done', outcome };
    },
    [runCall, runBatch],
  );
  return useMemo(() => ({ run, busy, refusal, uncertain }), [run, busy, refusal, uncertain]);
}
