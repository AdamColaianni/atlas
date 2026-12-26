import type { AreaCounts, AreaKind, AreaState, AreaTree, ItemInTree, ItemType, NodeView, StructureWarnings, TopicInTree } from '@atlas/core/browser';
import { useCallback, useMemo, useRef } from 'react';
import { useDeviceIdSet } from '../data/device.js';
import { AREA_KINDS, AREA_STATES, STARTER_TOPICS } from '../core-values.js';
import { SKIP, useRead } from '../data/hooks.js';
import { planTreeDrop, planTreeStep, type StepDirection, type TreeDropTarget, type TreeNodeRef } from '../interaction/drop.js';
import { useDropRunner, type DropResult } from '../interaction/use-drop.js';
import type { Route } from '../routing/routes.js';
import type { RunOutcome } from '../data/runtime.js';
import { useNodeActions, type NodeActions } from './actions.js';
import { useRowContext } from './context.js';
import { fieldRows, linkRows, schedulingOf, type FieldRow, type LinkRows, type SchedulingData, type SchedulingReads } from './detail.js';
import { useRoutineStates, type RoutineState } from './routines.js';
import { missingView, privacyOf, rowOf, viewModel, type NodeRow, type PrivacyValue, type RowContext, type ViewModel } from './shapes.js';

// ----------------------------------------------------------- all areas

export interface AreaCard {
  readonly id: string;
  readonly title: string;
  /** The area's own text, shown under its name. */
  readonly summary: string | null;
  readonly kind: AreaKind | null;
  readonly state: AreaState;
  readonly archived: boolean;
  /** Core's counts. They leave out archived topics and items. `open` counts waiting things too. */
  readonly counts: AreaCounts;
  /** Things to do, open or waiting, that have dates (core's `counts.scheduled`). Someday is not a date. */
  readonly scheduled: number;
  /** Set when the area has more topics than the warning threshold. */
  readonly crowded: { readonly topics: number; readonly threshold: number } | null;
  readonly page: Route;
  readonly tree: Route;
  /** The "AI agents can read" switch. An area has no parent, so it is always its own. */
  readonly privacy: PrivacyValue;
  readonly row: NodeRow;
}

/** One kind an area can be, with the topics an area of that kind starts with. */
export interface AreaKindChoice {
  readonly kind: AreaKind;
  readonly starters: readonly string[];
  /** "Starts with People, Schedule, Admin links, Money, Ideas, To-dos." */
  readonly preview: string;
}

/** What the New area form offers: the kinds with their starting topics (core's), and the two states. */
export interface NewAreaForm {
  readonly kinds: readonly AreaKindChoice[];
  readonly states: readonly AreaState[];
}

export const NEW_AREA_FORM: NewAreaForm = {
  kinds: AREA_KINDS.map((kind): AreaKindChoice => {
    const starters = STARTER_TOPICS[kind].map((topic) => topic.title);
    return { kind, starters, preview: starters.length === 0 ? 'Starts with no topics.' : `Starts with ${starters.join(', ')}.` };
  }),
  states: AREA_STATES,
};

export interface AreasData {
  readonly current: readonly AreaCard[];
  readonly reference: readonly AreaCard[];
  readonly archived: readonly AreaCard[];
  /** Every area id in the order shown, for selection and keyboard moves. */
  readonly order: readonly string[];
  /** For the New area form (`actions.newArea`). */
  readonly newArea: NewAreaForm;
}

export type AreasView = ViewModel<
  AreasData,
  Pick<NodeActions, 'createArea' | 'newArea' | 'rename' | 'setAreaState' | 'setAreaKind' | 'setPrivate' | 'archive' | 'restore' | 'trash' | 'reorder' | 'demote' | 'merge'>
>;

export function useAreasView(): AreasView {
  const { context, reads } = useRowContext();
  const areas = useRead('listAreas');
  const warnings = useRead('getWarnings');
  const actions = useNodeActions();
  return useMemo(
    () =>
      viewModel([...reads, areas, warnings], actions, (): AreasData | null => {
        if (context === null || areas.data === undefined || warnings.data === undefined) return null;
        const crowded = new Map(warnings.data.crowdedAreas.map((entry) => [entry.area.id, entry.topics]));
        const cards = areas.data.map(({ area, counts }): AreaCard => {
          const topics = crowded.get(area.id);
          return {
            id: area.id,
            title: area.title,
            summary: area.body,
            kind: area.areaKind,
            state: area.areaState ?? 'current',
            archived: area.archivedAt !== null,
            counts,
            scheduled: counts.scheduled,
            crowded: topics === undefined ? null : { topics, threshold: warnings.data?.topicWarningThreshold ?? 0 },
            page: { name: 'area', areaId: area.id },
            tree: { name: 'tree', areaId: area.id },
            privacy: privacyOf(area),
            row: rowOf(area, context),
          };
        });
        const current = cards.filter((card) => !card.archived && card.state === 'current');
        const reference = cards.filter((card) => !card.archived && card.state === 'reference');
        const archived = cards.filter((card) => card.archived);
        return { current, reference, archived, order: [...current, ...reference, ...archived].map((card) => card.id), newArea: NEW_AREA_FORM };
      }),
    [reads, context, areas, warnings, actions],
  );
}

// ------------------------------------------------------------- one area

export interface ItemRow extends NodeRow {
  /** For a routine whose log has been read: when it was last done. Null for anything else. */
  readonly routine: RoutineState | null;
}

export interface TopicSection {
  readonly id: string;
  readonly title: string;
  /** The topic's notes: what was written for it, what an item it was made from held, and what "Add to notes" added. */
  readonly prose: string | null;
  /** The fields a topic made from an item kept (a link's URL, a fact's value). Only those with a value. */
  readonly fields: readonly FieldRow[];
  /** The topic's own links, both ways. */
  readonly links: LinkRows;
  readonly isProject: boolean;
  /** The type a new item gets here unless another is chosen. */
  readonly defaultType: ItemType | null;
  readonly archived: boolean;
  /** Current items in order, as core returned them: open and done together. */
  readonly items: readonly ItemRow[];
  /**
   * The rows the area page lists under the topic: `items` without the
   * routines, which the page gathers in its own Routines section
   * (`AreaPageData.routines`). Reordering works on `items`.
   */
  readonly listed: readonly ItemRow[];
  /** Archived items, for the folded row at the bottom ("Archived · 2"). */
  readonly archivedItems: readonly ItemRow[];
  /**
   * `items`: every current item. `open`: things to do that are open or
   * waiting, as core's area counts mean it (a fact or a link is neither open
   * nor done). `done`: things to do that are finished.
   */
  readonly counts: { readonly items: number; readonly open: number; readonly done: number };
  /**
   * The count beside the topic's name, over the rows listed under it: those
   * not finished, then how many are. "2 items · 1 done". A fact or a link is
   * never finished, so it counts among the first.
   */
  readonly countLabel: string;
  /** The topic holds exactly one item: the app suggests merging it into another topic. */
  readonly singleItem: boolean;
  /** The "AI agents can read" switch (`actions.setPrivate`). A private area holds it off. */
  readonly privacy: PrivacyValue;
  /** For a project topic that is not finished: its window choices, single date, and deadline. Else null. Switching Project off keeps the dates. */
  readonly scheduling: SchedulingData | null;
  /** For a project topic: whether it waits, and on whom or what. */
  readonly waiting: { readonly isWaiting: boolean; readonly on: string | null; readonly canMark: boolean } | null;
  /**
   * "All tasks are done. Is “…” finished?": core's `mayBeFinished`, until it
   * was answered once on this device (`actions.finishProject`,
   * `actions.keepProjectOpen`). Only the area page asks.
   */
  readonly finishOffer: boolean;
  readonly row: NodeRow;
}

export function itemRow(item: ItemInTree, context: RowContext, routines?: ReadonlyMap<string, RoutineState>): ItemRow {
  return { ...rowOf(item.node, context), routine: routines?.get(item.node.id) ?? null };
}

/** What the projects' scheduling forms read besides the tree: what a window can count back from, and what theirs do now. */
export function useProjectAnchors(tree: AreaTree | undefined): (topic: NodeView) => SchedulingReads {
  const { some, ids } = useMemo(() => {
    const projects = [...(tree?.topics ?? []), ...(tree?.archivedTopics ?? [])].map((entry) => entry.topic).filter((topic) => topic.isProject === true);
    return { some: projects.length > 0, ids: [...new Set(projects.flatMap((topic) => topic.relativeTo ?? []))] };
  }, [tree]);
  const anchors = useRead('listWindowAnchors', some ? undefined : SKIP).data;
  const nodes = useRead('getNodes', ids.length === 0 ? SKIP : { ids }).data;
  return useCallback((topic) => ({ anchors, anchor: (topic.relativeTo === null ? undefined : nodes?.[topic.relativeTo]) ?? null }), [anchors, nodes]);
}

export function topicSection(
  entry: TopicInTree,
  context: RowContext,
  warnings: StructureWarnings | undefined,
  extra: {
    readonly area?: NodeView;
    readonly routines?: ReadonlyMap<string, RoutineState>;
    readonly scheduling: (topic: NodeView) => SchedulingReads;
    /** The projects the user was asked about. Left out: nothing is asked. */
    readonly asked?: ReadonlySet<string>;
  },
): TopicSection {
  const items = entry.items.map((item) => itemRow(item, context, extra.routines));
  // Computed here for want of a core read: `getAreaTree` gives no counts per topic (only `listAreas` counts, per area).
  // The rule is core's own for `AreaCounts.open`: a thing to do (`status` not null) that is open or waiting.
  const done = items.filter((item) => item.node.status === 'done').length;
  const open = items.filter((item) => item.node.status === 'open' || item.node.status === 'waiting').length;
  const row = rowOf(entry.topic, context);
  const isProject = entry.topic.isProject === true;
  const archived = entry.topic.archivedAt !== null;
  const listed = items.filter((item) => item.itemType !== 'routine');
  // An archived topic is outside the page's Routines section, so its routines are listed under it.
  const counted = archived ? items : listed;
  const finished = counted.filter((item) => item.done).length;
  const left = counted.length - finished;
  return {
    id: entry.topic.id,
    title: entry.topic.title,
    prose: entry.topic.body,
    fields: fieldRows(entry.topic, context, false),
    links: linkRows(entry.links, context),
    isProject,
    defaultType: entry.topic.defaultType,
    archived,
    items,
    listed,
    archivedItems: entry.archivedItems.map((item) => itemRow(item, context, extra.routines)),
    counts: { items: items.length, open, done },
    countLabel: `${left} ${left === 1 ? 'item' : 'items'}${finished === 0 ? '' : ` · ${finished} done`}`,
    singleItem: warnings?.singleItemTopics.some((warning) => warning.topic.id === entry.topic.id) ?? false,
    privacy: privacyOf(entry.topic, extra.area === undefined ? [] : [extra.area]),
    scheduling: isProject && !row.done ? schedulingOf(entry.topic, context, extra.scheduling(entry.topic)) : null,
    waiting: isProject ? { isWaiting: entry.topic.status === 'waiting', on: row.waitingOn, canMark: entry.topic.status === 'open' } : null,
    finishOffer: entry.mayBeFinished && extra.asked !== undefined && !extra.asked.has(entry.topic.id),
    row,
  };
}

export interface AreaPageData {
  /** Its notes are `area.summary`. */
  readonly area: AreaCard;
  /** The fields the area kept from when it was a topic made from an item. Only those with a value. */
  readonly fields: readonly FieldRow[];
  /** The area's own links, both ways. */
  readonly links: LinkRows;
  /** Current topics in order. */
  readonly topics: readonly TopicSection[];
  /** Archived topics, for the folded row at the bottom ("Archived · 1"). */
  readonly archivedTopics: readonly TopicSection[];
  /** The area's current routines, from every current topic, for the Routines section at the top. */
  readonly routines: readonly ItemRow[];
  /** Lists pinned to this area, shown above the topics. */
  readonly pinnedLists: readonly { readonly id: string; readonly title: string; readonly to: Route }[];
  /** Every current item id in the order shown, for selection and the keyboard. */
  readonly order: readonly string[];
  /** The current topics' ids in order, for reordering them. */
  readonly topicOrder: readonly string[];
}

export interface AreaPageActions extends NodeActions {
  /**
   * Reordering by drag (the Reorder mode's handles): a topic among the
   * area's topics, or an item among its topic's items, or into another topic
   * of this area. A drop that leaves the order as it is runs nothing.
   */
  drop(dragged: readonly TreeNodeRef[], target: TreeDropTarget): Promise<DropResult>;
  /** Reordering by the up and down buttons, and by the keyboard: one place, or to either end. */
  step(node: TreeNodeRef, direction: StepDirection): Promise<DropResult>;
  /** "Finish project": finishes it, and does not ask again, also when that is undone. */
  finishProject(topicId: string): Promise<RunOutcome<'markDone'>>;
  /** "Keep open": it is not asked again on this device. */
  keepProjectOpen(topicId: string): void;
}

/** Where the projects the user was asked about are kept on the device. */
export const ASKED_PROJECTS = 'project.asked';

export type AreaPageView = ViewModel<AreaPageData, AreaPageActions>;

function areaCard(tree: AreaTree, counts: AreaCounts, warnings: StructureWarnings | undefined, context: RowContext): AreaCard {
  const { area } = tree;
  const crowded = warnings?.crowdedAreas.find((entry) => entry.area.id === area.id);
  return {
    id: area.id,
    title: area.title,
    summary: area.body,
    kind: area.areaKind,
    state: area.areaState ?? 'current',
    archived: area.archivedAt !== null,
    counts,
    scheduled: counts.scheduled,
    crowded: crowded === undefined ? null : { topics: crowded.topics, threshold: warnings?.topicWarningThreshold ?? 0 },
    page: { name: 'area', areaId: area.id },
    tree: { name: 'tree', areaId: area.id },
    privacy: privacyOf(area),
    row: rowOf(area, context),
  };
}

/** One area laid out as topics with their items in order. */
export function useAreaPage(areaId: string | null): AreaPageView {
  const { context, reads } = useRowContext();
  const tree = useRead('getAreaTree', areaId === null ? SKIP : { areaId });
  const areas = useRead('listAreas');
  const warnings = useRead('getWarnings');
  const lists = useRead('listLists');
  const nodeActions = useNodeActions();
  const dropper = useDropRunner();
  const everyItem = useMemo(
    () => [...(tree.data?.topics ?? []), ...(tree.data?.archivedTopics ?? [])].flatMap((topic) => [...topic.items, ...topic.archivedItems].map((item) => item.node)),
    [tree.data],
  );
  const routineStates = useRoutineStates(everyItem, context);

  // The tree as it is now, so a row let go where it already was runs nothing.
  const latest = useRef<AreaTree | undefined>(undefined);
  latest.current = tree.data;
  const siblingsOf = (node: TreeNodeRef): readonly string[] | undefined => {
    const now = latest.current;
    if (now === undefined) return undefined;
    if (node.kind === 'topic') return now.topics.map((topic) => topic.topic.id);
    return now.topics.find((topic) => topic.topic.id === node.parentId)?.items.map((item) => item.node.id);
  };
  const run = dropper.run;
  const drop = useCallback(
    (dragged: readonly TreeNodeRef[], target: TreeDropTarget) =>
      run(planTreeDrop(dragged, target, target.at === 'inside' ? undefined : siblingsOf(target.node)), dragged.length === 1 ? 'Reorder' : `Reorder ${dragged.length} things`),
    [run],
  );
  const step = useCallback((node: TreeNodeRef, direction: StepDirection) => run(planTreeStep(node, siblingsOf(node) ?? [], direction), 'Reorder'), [run]);
  const asked = useDeviceIdSet(ASKED_PROJECTS);
  const answered = asked.add;
  const scheduling = useProjectAnchors(tree.data);
  const actions = useMemo(
    (): AreaPageActions => ({
      ...nodeActions,
      drop,
      step,
      finishProject: async (topicId) => {
        const outcome = await nodeActions.finish(topicId);
        if (outcome.ok) answered(topicId);
        return outcome;
      },
      keepProjectOpen: answered,
    }),
    [nodeActions, drop, step, answered],
  );

  return useMemo(() => {
    // The area's counts are core's, from `listAreas`. An area that list does not hold (it is in the trash) has no page.
    const areaCounts = tree.data === undefined ? undefined : areas.data?.find((entry) => entry.area.id === tree.data?.area.id)?.counts;
    if (context !== null && tree.data !== undefined && tree.status === 'ready' && !tree.refreshing && areas.status === 'ready' && !areas.refreshing && areaCounts === undefined) {
      return missingView<AreaPageData, AreaPageActions>(actions, 'That area is not among the areas.', { areaId: tree.data.area.id });
    }
    return viewModel([...reads, tree, areas, warnings, lists], actions, (): AreaPageData | null => {
      if (context === null || tree.data === undefined || areaCounts === undefined || lists.data === undefined) return null;
      const extra = { area: tree.data.area, routines: routineStates.byId, scheduling, asked: asked.ids };
      const topics = tree.data.topics.map((topic) => topicSection(topic, context, warnings.data, extra));
      const area = tree.data.area;
      return {
        area: areaCard(tree.data, areaCounts, warnings.data, context),
        fields: fieldRows(area, context, false),
        links: linkRows(tree.data.links, context),
        topics,
        archivedTopics: tree.data.archivedTopics.map((topic) => topicSection(topic, context, warnings.data, extra)),
        routines: topics.flatMap((topic) => topic.items.filter((item) => item.itemType === 'routine')),
        pinnedLists: lists.data
          .filter((list) => list.areaId === area.id && list.kind !== 'system')
          .map((list) => ({ id: list.id, title: list.title, to: { name: 'lists', listId: list.id } })),
        order: topics.flatMap((topic) => topic.items.map((item) => item.id)),
        topicOrder: topics.map((topic) => topic.id),
      };
    });
  }, [reads, context, tree, areas, warnings, lists, routineStates.byId, scheduling, asked.ids, actions]);
}
