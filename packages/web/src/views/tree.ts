import { useCallback, useMemo, useRef } from 'react';
import { SKIP, useRead } from '../data/hooks.js';
import { planTreeDrop, planTreeReparent, planTreeStep, type DropPlan, type StepDirection, type TreeDropTarget, type TreeNodeRef } from '../interaction/drop.js';
import { useDropRunner, type DropResult } from '../interaction/use-drop.js';
import type { Route } from '../routing/routes.js';
import { useNodeActions, type NodeActions } from './actions.js';
import { topicSection, useProjectAnchors, type ItemRow, type TopicSection } from './areas.js';
import { useRowContext } from './context.js';
import { missingView, rowOf, viewModel, type NodeRow, type ViewModel } from './shapes.js';

/**
 * The whole tree in columns: areas, the chosen area's topics, the chosen
 * topic's items. The chosen item is the address's selected item, and its
 * detail is the fourth column.
 */

export interface TreeAreaRow extends NodeRow {
  readonly topics: number;
  readonly chosen: boolean;
  /** The tree with this area chosen. */
  readonly choose: Route;
}

export interface TreeTopicRow extends TopicSection {
  readonly chosen: boolean;
  readonly choose: Route;
}

export interface TreeData {
  readonly areas: { readonly current: readonly TreeAreaRow[]; readonly reference: readonly TreeAreaRow[]; readonly archived: readonly TreeAreaRow[] };
  /** The chosen area: the one in the address, else the first. Null when there are no areas. */
  readonly area: TreeAreaRow | null;
  readonly topics: readonly TreeTopicRow[];
  readonly archivedTopics: readonly TreeTopicRow[];
  /** The chosen topic: the one in the address, else the area's first. */
  readonly topic: TreeTopicRow | null;
  readonly items: readonly ItemRow[];
  readonly archivedItems: readonly ItemRow[];
  /** Ids in the order shown, column by column, for selection and the keyboard. */
  readonly order: { readonly areas: readonly string[]; readonly topics: readonly string[]; readonly items: readonly string[] };
  /** On a phone the tree is one column at a time: which one the address means. */
  readonly depth: 0 | 1 | 2;
}

export interface TreeActions extends NodeActions {
  /** What a drop would do, without doing it: to show whether the place takes it. */
  planDrop(dragged: readonly TreeNodeRef[], target: TreeDropTarget): DropPlan;
  /**
   * Carries out a drop: reorder, or move to another topic or area. Several rows are one batch.
   * The rows' parents are taken from the tree as it is now, not as it was when the drag began,
   * and a drop that would leave the order as it is runs nothing (`not_offered`, `same_place`).
   */
  drop(dragged: readonly TreeNodeRef[], target: TreeDropTarget): Promise<DropResult>;
  /** The keyboard's reorder: one row up or down, or to either end. */
  step(node: TreeNodeRef, direction: StepDirection): Promise<DropResult>;
  /** The keyboard's move: to the topic or area before or after its own. */
  reparent(node: TreeNodeRef, direction: 'previous' | 'next'): Promise<DropResult>;
}

export type TreeView = ViewModel<TreeData, TreeActions>;

export function useTreeView(route: { readonly areaId?: string; readonly topicId?: string }): TreeView {
  const { context, reads } = useRowContext();
  const areas = useRead('listAreas');
  const warnings = useRead('getWarnings');
  const areaId = route.areaId ?? areas.data?.[0]?.area.id ?? null;
  const tree = useRead('getAreaTree', areaId === null ? SKIP : { areaId });
  const scheduling = useProjectAnchors(tree.data);
  const nodeActions = useNodeActions();
  const dropper = useDropRunner();

  const data = useMemo((): TreeData | null => {
    if (context === null || areas.data === undefined) return null;
    if (areaId !== null && tree.data === undefined) return null;
    const areaRows = areas.data.map(
      ({ area, counts }): TreeAreaRow => ({
        ...rowOf(area, context),
        topics: counts.topics,
        chosen: area.id === areaId,
        choose: { name: 'tree', areaId: area.id },
      }),
    );
    const current = areaRows.filter((row) => !row.flags.archived && row.node.areaState !== 'reference');
    const reference = areaRows.filter((row) => !row.flags.archived && row.node.areaState === 'reference');
    const archived = areaRows.filter((row) => row.flags.archived);
    const chosenTopicId = route.topicId ?? tree.data?.topics[0]?.topic.id ?? null;
    const topicRow = (entry: Parameters<typeof topicSection>[0]): TreeTopicRow => ({
      ...topicSection(entry, context, warnings.data, { scheduling }),
      chosen: entry.topic.id === chosenTopicId,
      choose: { name: 'tree', areaId: entry.topic.areaId, topicId: entry.topic.id },
    });
    const topics = (tree.data?.topics ?? []).map(topicRow);
    const archivedTopics = (tree.data?.archivedTopics ?? []).map(topicRow);
    const topic = [...topics, ...archivedTopics].find((row) => row.chosen) ?? null;
    return {
      areas: { current, reference, archived },
      area: areaRows.find((row) => row.chosen) ?? null,
      topics,
      archivedTopics,
      topic,
      items: topic?.items ?? [],
      archivedItems: topic?.archivedItems ?? [],
      order: {
        areas: [...current, ...reference, ...archived].map((row) => row.id),
        topics: topics.map((row) => row.id),
        items: (topic?.items ?? []).map((row) => row.id),
      },
      depth: route.topicId !== undefined ? 2 : route.areaId !== undefined ? 1 : 0,
    };
  }, [context, areas.data, tree.data, warnings.data, scheduling, areaId, route.areaId, route.topicId]);

  // The tree as it is now, for a drop whose rows were picked up before a change arrived.
  const latest = useRef<{ parents: ReadonlyMap<string, string | null>; data: TreeData | null }>({ parents: new Map(), data: null });
  latest.current = useMemo(() => {
    const parents = new Map<string, string | null>();
    for (const entry of areas.data ?? []) parents.set(entry.area.id, null);
    for (const entry of [...(tree.data?.topics ?? []), ...(tree.data?.archivedTopics ?? [])]) {
      parents.set(entry.topic.id, entry.topic.parentId);
      for (const item of [...entry.items, ...entry.archivedItems]) parents.set(item.node.id, item.node.parentId);
    }
    return { parents, data };
  }, [areas.data, tree.data, data]);

  const run = dropper.run;
  const plan = useCallback((dragged: readonly TreeNodeRef[], target: TreeDropTarget): DropPlan => {
    const { parents, data: now } = latest.current;
    // A row the tree holds takes its parent from the tree; one it does not hold keeps what the caller gave.
    const fresh = <T extends TreeNodeRef>(node: T): T => (parents.has(node.id) ? { ...node, parentId: parents.get(node.id) ?? null } : node);
    const order = now === null ? undefined : target.node.kind === 'area' ? now.order.areas : target.node.kind === 'topic' ? now.order.topics : now.order.items;
    const beside = target.at === 'inside' ? undefined : order?.includes(target.node.id) === true ? order : undefined;
    return planTreeDrop(dragged.map(fresh), { ...target, node: fresh(target.node) }, beside);
  }, []);
  const drop = useCallback(
    (dragged: readonly TreeNodeRef[], target: TreeDropTarget) => run(plan(dragged, target), dragged.length === 1 ? 'Move 1 thing' : `Move ${dragged.length} things`),
    [run, plan],
  );
  const step = useCallback(
    (node: TreeNodeRef, direction: StepDirection) => {
      const order = data === null ? [] : node.kind === 'area' ? data.order.areas : node.kind === 'topic' ? data.order.topics : data.order.items;
      return run(planTreeStep(node, order, direction), 'Reorder');
    },
    [run, data],
  );
  const reparent = useCallback(
    (node: TreeNodeRef, direction: 'previous' | 'next') => {
      const parents = data === null ? [] : node.kind === 'item' ? data.order.topics : data.order.areas;
      return run(planTreeReparent(node, parents, direction), 'Move');
    },
    [run, data],
  );
  const actions = useMemo((): TreeActions => ({ ...nodeActions, planDrop: plan, drop, step, reparent }), [nodeActions, plan, drop, step, reparent]);

  // The columns as last shown, kept while another area's topics are read: the chosen row stays where it is, with its focus.
  const shown = useRef<TreeData | null>(null);
  if (data !== null) shown.current = data;

  return useMemo(() => {
    if (data === null && tree.status === 'loading' && context !== null && shown.current !== null) {
      return { status: 'ready', data: shown.current, error: null, refreshing: true, actions, retry: tree.retry };
    }
    // A topic the address names that this area does not hold is said, not shown as an empty column.
    if (data !== null && route.topicId !== undefined && data.topic === null && tree.status === 'ready' && !tree.refreshing) {
      return missingView<TreeData, TreeActions>(actions, 'That topic is not in this area.', { topicId: route.topicId });
    }
    return viewModel([...reads, areas, warnings, ...(areaId === null ? [] : [tree])], actions, () => data);
  }, [reads, context, areas, warnings, tree, areaId, actions, data, route.topicId]);
}
