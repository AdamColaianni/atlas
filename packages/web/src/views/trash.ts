import { useEffect, useMemo, useState } from 'react';
import { useAtlas, useRead, useRun } from '../data/hooks.js';
import type { BatchOutcome, RunOutcome } from '../data/runtime.js';
import type { InstantValue } from '../format/dates.js';
import { useRowContext } from './context.js';
import { rowOf, thoughtCard, viewModel, type NodeRow, type ThoughtCard, type ViewModel } from './shapes.js';

/**
 * What is in the trash. Emptying it is the one change that cannot be undone.
 *
 * It lists nodes and thoughts. The screens show no checklist, so a removed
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

/** A thought moved to the trash from the Inbox: its words, its privacy, and when it was trashed. */
export interface TrashedThoughtRow extends ThoughtCard {
  readonly trashedAt: InstantValue;
}

export interface TrashData {
  /** Nodes trashed themselves, most recent first. What sits under a trashed topic or area goes with it and is counted in `under`. */
  readonly nodes: readonly TrashRow[];
  /** Thoughts in the trash themselves, most recent first. One filed under a trashed node goes with the node and is not here. */
  readonly thoughts: readonly TrashedThoughtRow[];
  /** Nodes and thoughts together. */
  readonly count: number;
  /** For the confirm step: "The listed entry" or "All 3 listed entries", which "and everything inside will be permanently deleted" follows. Null when the trash is empty and there is nothing to confirm. */
  readonly emptyLabel: string | null;
  /** False after an emptying that got no answer, until the trash has been read again: what is listed may be gone already. */
  readonly canEmpty: boolean;
}

export interface TrashActions {
  restore(nodeId: string): Promise<RunOutcome<'restoreNode'>>;
  restoreMany(nodeIds: readonly string[]): Promise<BatchOutcome>;
  /** Puts a trashed thought back in the Inbox. */
  restoreThought(thoughtId: string): Promise<RunOutcome<'returnThoughtToInbox'>>;
  /**
   * Deletes for good the nodes and thoughts given, which must be the ones shown, so that
   * something another device trashed a moment ago is not swept along. With
   * the nodes go everything inside, the thoughts filed there, and their text in
   * history. Cannot be undone.
   */
  empty(shown: { readonly nodeIds: readonly string[]; readonly thoughtIds: readonly string[] }): Promise<RunOutcome<'emptyTrash'>>;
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
  const trashedThoughts = useRead('listTrashedThoughts');
  const { run, runBatch } = useRun();
  const { reads: store } = useAtlas();
  const [unsure, setUnsure] = useState(false);
  const readAgain = [trash, trashedThoughts].every((read) => read.status === 'ready' && !read.refreshing);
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
      restoreThought: (thoughtId) => run('returnThoughtToInbox', { thoughtId }),
      // No removed step is named, so none is removed: the screens never showed one.
      empty: async (shown) => {
        const outcome = await run('emptyTrash', { nodeIds: [...shown.nodeIds], stepIds: [], thoughtIds: [...shown.thoughtIds] });
        if (!outcome.ok && outcome.uncertain) {
          setUnsure(true);
          store.refresh(['listTrash', 'listTrashedThoughts']);
        }
        return outcome;
      },
    }),
    [run, runBatch, store],
  );
  return useMemo(
    () =>
      viewModel([...reads, trash, trashedThoughts], actions, (): TrashData | null => {
        if (context === null || trash.data === undefined || trashedThoughts.data === undefined) return null;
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
        const thoughts = trashedThoughts.data.map(
          (thought): TrashedThoughtRow => ({ ...thoughtCard(thought, context), trashedAt: context.format.instant(thought.trashedAt) }),
        );
        const count = nodes.length + thoughts.length;
        return { nodes, thoughts, count, emptyLabel: emptyTrashLabel(count), canEmpty: !unsure };
      }),
    [reads, context, trash, trashedThoughts, unsure, actions],
  );
}
