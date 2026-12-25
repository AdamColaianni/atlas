import type { ItemType } from '@atlas/core/browser';
import { useMemo } from 'react';
import { useRead, useReadMany } from '../data/hooks.js';
import { ITEM_TYPES } from '../core-values.js';
import { TYPE_FILTERS, type Route, type TypeFilter } from '../routing/routes.js';
import { useNodeActions, type NodeActions } from './actions.js';
import type { ItemRow } from './areas.js';
import { useRowContext } from './context.js';
import { useRoutineStates } from './routines.js';
import { rowOf, viewModel, type NodeRow, type ViewModel } from './shapes.js';

/** Every person, date, link, or open task across the tree; and every project topic. */

export interface TypeTab {
  readonly type: TypeFilter;
  readonly count: number;
  readonly chosen: boolean;
  readonly route: Route;
}

export interface ProjectRow extends NodeRow {
  /** Its things to do: open and waiting together, and done. Core's count (`listProjects`). */
  readonly tasks: { readonly open: number; readonly done: number };
  /** Its items, in order: the project's steps and findings. */
  readonly items: readonly NodeRow[];
}

export interface ByTypeData {
  readonly type: TypeFilter;
  readonly tabs: readonly TypeTab[];
  /** Items of the chosen type, by area and topic. Empty when the chosen type is `project`. A routine carries when it was last done. */
  readonly rows: readonly ItemRow[];
  /** Project topics, when the chosen type is `project`. */
  readonly projects: readonly ProjectRow[];
  /** Ids in the order shown. */
  readonly order: readonly string[];
  readonly showing: { readonly archived: boolean; readonly done: boolean };
}

export interface ByTypeOptions {
  /** Include archived items. Default false. */
  readonly archived?: boolean;
  /** Include finished things. Default true. */
  readonly done?: boolean;
}

export type ByTypeView = ViewModel<ByTypeData, NodeActions>;

/** The type the screen opens on. */
export const DEFAULT_TYPE: TypeFilter = 'person';

export function useByTypeView(type: TypeFilter = DEFAULT_TYPE, options: ByTypeOptions = {}): ByTypeView {
  const includeArchived = options.archived ?? false;
  const includeDone = options.done ?? true;
  const { context, reads } = useRowContext();
  const byType = useReadMany(
    'listByType',
    useMemo(() => ITEM_TYPES.map((itemType: ItemType) => ({ itemType, includeArchived, includeDone })), [includeArchived, includeDone]),
  );
  const projectTopics = useRead('listProjects', { includeArchived, includeDone });
  const actions = useNodeActions();
  const routineNodes = useMemo(() => (type === 'routine' ? (byType[ITEM_TYPES.indexOf('routine')]?.data ?? []) : []), [type, byType]);
  const routineStates = useRoutineStates(routineNodes, context);

  return useMemo(
    () =>
      viewModel([...reads, projectTopics, ...byType], actions, (): ByTypeData | null => {
        if (context === null || projectTopics.data === undefined) return null;
        const lists = new Map<ItemType, ItemRow[]>();
        ITEM_TYPES.forEach((itemType, index) => {
          lists.set(
            itemType,
            (byType[index]?.data ?? []).map((node) => ({ ...rowOf(node, context), routine: routineStates.byId.get(node.id) ?? null })),
          );
        });
        // Which topics are projects, and each one's counts, are core's.
        const projects = projectTopics.data.map(
          (entry): ProjectRow => ({ ...rowOf(entry.topic, context), tasks: entry.tasks, items: entry.items.map((item) => rowOf(item, context)) }),
        );
        const rows = type === 'project' ? [] : (lists.get(type) ?? []);
        return {
          type,
          tabs: TYPE_FILTERS.map((filter) => ({
            type: filter,
            count: filter === 'project' ? projects.length : (lists.get(filter)?.length ?? 0),
            chosen: filter === type,
            route: { name: 'types', type: filter },
          })),
          rows,
          projects: type === 'project' ? projects : [],
          order: (type === 'project' ? projects : rows).map((row) => row.id),
          showing: { archived: includeArchived, done: includeDone },
        };
      }),
    [reads, context, projectTopics, byType, routineStates.byId, actions, type, includeArchived, includeDone],
  );
}
