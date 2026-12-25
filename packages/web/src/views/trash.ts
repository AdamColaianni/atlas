import { useEffect, useMemo, useState } from 'react';
import { useAtlas, useRead, useRun } from '../data/hooks.js';
import type { BatchOutcome, RunOutcome } from '../data/runtime.js';
import type { InstantValue } from '../format/dates.js';
import { useRowContext } from './context.js';
import { rowOf, viewModel, type NodeRow, type ViewModel } from './shapes.js';

/**
 * What is in the trash. Emptying it is the one change that cannot be undone.
 *
 * The screens show no checklist, so the trash lists nodes only: a removed
 * checklist step (one an agent's tool removed) is neither shown, restored,
 * nor emptied from here.
 */

export interface TrashRow extends NodeRow {
  readonly trashedAt: InstantValue | null;
  /** "Area", "Topic", or "Item". */
  readonly kindLabel: string;
  /** Where it was: the address above it, or "All areas" for an area. */
  readonly where: string;
  /** How much sits under it and goes with it: core's counts (`listTrash`). */
  readonly under: { readonly topics: number; readonly items: number };
}

export interface TrashData {
  /** Nodes trashed themselves, most recent first. What sits under a trashed topic or area goes with it and is counted in `under`. */
  readonly nodes: readonly TrashRow[];
  readonly count: number;
  /** For the confirm step: "The listed entry" or "All 3 listed entries", which "and everything inside will be permanently deleted" follows. Null when the trash is empty and there is nothing to confirm. */
  readonly emptyLabel: string | null;
  /** False after an emptying that got no answer, until the trash has been read again: what is listed may be gone already. */
  readonly canEmpty: boolean;
}

export interface TrashActions {
  restore(nodeId: string): Promise<RunOutcome<'restoreNode'>>;
  restoreMany(nodeIds: readonly string[]): Promise<BatchOutcome>;
  /**
   * Deletes for good the nodes given, which must be the ones shown, so that
   * something another device trashed a moment ago is not swept along. With
   * them go everything inside, the thoughts filed there, and their text in
   * history. Cannot be undone.
   */
  empty(shown: { readonly nodeIds: readonly string[] }): Promise<RunOutcome<'emptyTrash'>>;
}

export type TrashView = ViewModel<TrashData, TrashActions>;

/** What the confirm step says of so many entries: see `TrashData.emptyLabel`. */
export function emptyTrashLabel(count: number): string | null {
  if (count === 0) return null;
  return count === 1 ? 'The listed entry' : `All ${count} listed entries`;
}

const KIND_LABELS = { area: 'Area', topic: 'Topic', item: 'Item' } as const;

export function useTrashView(): TrashView {
  const { context, reads } = useRowContext();
  const trash = useRead('listTrash');
  const { run, runBatch } = useRun();
  const { reads: store } = useAtlas();
  const [unsure, setUnsure] = useState(false);
  const readAgain = trash.status === 'ready' && !trash.refreshing;
  useEffect(() => {
    if (unsure && readAgain) setUnsure(false);
  }, [unsure, readAgain]);
  const actions = useMemo(
    (): TrashActions => ({
      restore: (nodeId) => run('restoreNode', { nodeId }),
      restoreMany: (nodeIds) =>
        runBatch(
          `Restore ${nodeIds.length} from the trash`,
          nodeIds.map((nodeId) => ({ name: 'restoreNode', input: { nodeId } })),
        ),
      // No removed step is named, so none is removed: the screens never showed one.
      empty: async (shown) => {
        const outcome = await run('emptyTrash', { nodeIds: [...shown.nodeIds], stepIds: [] });
        if (!outcome.ok && outcome.uncertain) {
          setUnsure(true);
          store.refresh(['listTrash']);
        }
        return outcome;
      },
    }),
    [run, runBatch, store],
  );
  return useMemo(
    () =>
      viewModel([...reads, trash], actions, (): TrashData | null => {
        if (context === null || trash.data === undefined) return null;
        const nodes = trash.data.map((node): TrashRow => {
          const row = rowOf(node, context);
          return {
            ...row,
            trashedAt: node.trashedAt === null ? null : context.format.instant(node.trashedAt),
            kindLabel: KIND_LABELS[node.kind],
            where: node.kind === 'area' ? 'All areas' : row.homeLabel,
            under: { topics: node.under.topics, items: node.under.items },
          };
        });
        return { nodes, count: nodes.length, emptyLabel: emptyTrashLabel(nodes.length), canEmpty: !unsure };
      }),
    [reads, context, trash, unsure, actions],
  );
}
