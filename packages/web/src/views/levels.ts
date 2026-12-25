import type { AreaTree, NodeKind, NodeView, TrashedNode } from '@atlas/core/browser';
import { useMemo } from 'react';
import { GENERAL_TOPIC_TITLE } from '../core-values.js';
import { SKIP, useRead } from '../data/hooks.js';
import type { RunOutcome } from '../data/runtime.js';
import { useNodeActions } from './actions.js';
import { useRowContext } from './context.js';
import { rowOf, viewModel, type NodeRow, type ViewModel } from './shapes.js';

/**
 * Changing a node's level: an item to a topic, a topic to an area, and back.
 * Core does the change and decides whether it may happen. What is here is
 * the plain description of what will happen, for the confirm step, and the
 * one case the screens hold back themselves: a change that would turn items
 * into checklist steps, which the screens never show.
 */

export interface DemotionBlock {
  /** "“Order compost” needs a topic. Move it out first." */
  readonly message: string;
  /** The first thing in the way: an item to move out. */
  readonly item: { readonly id: string; readonly title: string };
}

type DemotionInput =
  | { readonly kind: 'topic'; readonly id?: string; readonly title: string; readonly items: readonly NodeView[]; readonly trashed: readonly TrashedNode[] }
  | { readonly kind: 'area'; readonly title: string; readonly tree: AreaTree; readonly trashed: readonly TrashedNode[] };

const block = (item: Pick<NodeView, 'id' | 'title'>, message?: string): DemotionBlock => ({
  message: message ?? `“${item.title}” needs a topic. Move it out first.`,
  item: { id: item.id, title: item.title },
});

/**
 * Whether making a topic an item, or an area a topic, would have core turn
 * items into checklist steps: the first item in the way, or null when none
 * is. Items in the archive and in the trash count too, since core would
 * take them along.
 */
export function blockedDemotion(input: DemotionInput): DemotionBlock | null {
  if (input.kind === 'topic') {
    const first = input.items[0];
    if (first !== undefined) return block(first);
    const topicId = input.id;
    const trashed = topicId === undefined ? undefined : input.trashed.find((node) => node.kind === 'item' && node.parentId === topicId);
    return trashed === undefined ? null : block(trashed, `“${trashed.title}” is in the trash and still belongs to this topic. Restore it and move it out, or empty the trash, first.`);
  }
  const { tree } = input;
  const live = [...tree.topics, ...tree.archivedTopics];
  const trashedTopics = input.trashed.filter((node) => node.kind === 'topic' && node.parentId === tree.area.id);
  // One topic, not archived and not trashed: core folds it into the new topic and its items stay items.
  if (live.length + trashedTopics.length === 1 && tree.topics.length === 1) return null;
  for (const topic of live) {
    const first = topic.items[0] ?? topic.archivedItems[0];
    if (first !== undefined) return block(first.node);
  }
  const topicIds = new Set(live.map((topic) => topic.topic.id));
  const trashedItem = input.trashed.find((node) => node.kind === 'item' && node.parentId !== null && topicIds.has(node.parentId));
  if (trashedItem !== undefined) {
    return block(trashedItem, `“${trashedItem.title}” is in the trash and still belongs to a topic here. Restore it and move it out, or empty the trash, first.`);
  }
  const holding = trashedTopics.find((topic) => topic.under.items > 0);
  return holding === undefined ? null : block(holding, `The topic “${holding.title}” is in the trash and still holds items. Restore it or empty the trash first.`);
}

/** One way a node's level can change, described for the confirm step. */
export interface LevelChange {
  readonly direction: 'up' | 'down';
  /** What the node becomes. */
  readonly to: NodeKind;
  /** The control's words: "Make this a topic", "Make area…", "Make item…", "Make topic…". */
  readonly label: string;
  /** "Make “Tools” an area?" */
  readonly question: string;
  /** What will happen, in plain words. */
  readonly description: string;
  /** What comes along whatever the direction. */
  readonly note: string;
  /** What has to be chosen before it can run: a topic or an area to put it in. Null: nothing. */
  readonly destination: 'topic' | 'area' | null;
  /** The confirm button: "Make topic". */
  readonly submit: string;
  /** Set when the screens will not run it: what to do first. The confirm step shows this and offers no submit. */
  readonly blocked: DemotionBlock | null;
}

export interface LevelChangeData {
  readonly row: NodeRow;
  /** Null when the node cannot go up (an area, or a routine: change its type first). */
  readonly up: LevelChange | null;
  /** Null when the node cannot go down (an item). */
  readonly down: LevelChange | null;
  /** Why `up` is null for an item that could otherwise become a topic. */
  readonly upUnavailable: string | null;
}

export interface LevelChangeActions {
  /** Carries out `up`. */
  promote(): Promise<RunOutcome<'promoteItem'> | RunOutcome<'promoteTopic'> | null>;
  /** Carries out `down` into the topic or area chosen. Resolves with `items_must_move` when it is blocked. */
  demote(intoId?: string): Promise<RunOutcome<'demoteTopic'> | RunOutcome<'demoteArea'> | null>;
}

export type LevelChangeView = ViewModel<LevelChangeData, LevelChangeActions>;

const NOTE = 'History, links and list entries follow it.';
const article = (kind: NodeKind): string => (kind === 'topic' ? 'a topic' : `an ${kind}`);

/** What changing this node's level would do, each way core allows. Destinations come from `useDestinations`. */
export function useLevelChange(nodeId: string | null): LevelChangeView {
  const { context, reads } = useRowContext();
  const detail = useRead('getNode', nodeId === null ? SKIP : { nodeId });
  const areaId = detail.data?.node.kind === 'area' ? detail.data.node.id : null;
  const tree = useRead('getAreaTree', areaId === null ? SKIP : { areaId });
  const trash = useRead('listTrash');
  const nodeActions = useNodeActions();
  const kind = detail.data?.node.kind ?? null;
  const id = detail.data?.node.id ?? null;
  const actions = useMemo(
    (): LevelChangeActions => ({
      promote: () => (id === null || kind === null ? Promise.resolve(null) : nodeActions.promote({ id, kind })),
      demote: (intoId) => (id === null || kind === null ? Promise.resolve(null) : nodeActions.demote({ id, kind }, intoId)),
    }),
    [nodeActions, id, kind],
  );
  return useMemo(
    () =>
      viewModel([...reads, detail, trash, ...(areaId === null ? [] : [tree])], actions, (): LevelChangeData | null => {
        if (context === null || detail.data === undefined || trash.data === undefined) return null;
        const { node, children } = detail.data;
        const change = (direction: 'up' | 'down', to: NodeKind, label: string, description: string, destination: LevelChange['destination'], blocked: DemotionBlock | null): LevelChange => ({
          direction,
          to,
          label,
          question: `Make “${node.title}” ${article(to)}?`,
          description,
          note: NOTE,
          destination,
          submit: `Make ${to}`,
          blocked,
        });
        if (node.kind === 'item') {
          const routine = node.itemType === 'routine';
          return {
            row: rowOf(node, context),
            up: routine ? null : change('up', 'topic', 'Make this a topic', `It stays in ${node.areaTitle}. Its window follows it.`, null, null),
            down: null,
            upUnavailable: routine ? 'A routine cannot become a topic. Change its type first.' : null,
          };
        }
        if (node.kind === 'topic') {
          const count = children.length;
          return {
            row: rowOf(node, context),
            up: change(
              'up',
              'area',
              'Make area…',
              count > 0
                ? `${count === 1 ? 'Its 1 item moves' : `All ${count} items move`} unchanged into one topic called ${GENERAL_TOPIC_TITLE}.`
                : 'The new area starts with no topics.',
              null,
              null,
            ),
            down: change('down', 'item', 'Make item…', 'Choose its new topic.', 'topic', blockedDemotion({ kind: 'topic', id: node.id, title: node.title, items: children, trashed: trash.data })),
            upUnavailable: null,
          };
        }
        if (tree.data === undefined) return null;
        const topics = [...tree.data.topics, ...tree.data.archivedTopics];
        const blocked = blockedDemotion({ kind: 'area', title: node.title, tree: tree.data, trashed: trash.data });
        const only = topics.length === 1 && tree.data.topics.length === 1 ? tree.data.topics[0] : undefined;
        const description =
          only !== undefined && blocked === null
            ? `“${only.topic.title}” folds into the new topic. Its items stay intact and the old topic name goes away. Choose the destination area.`
            : topics.length > 0
              ? 'Each topic becomes an item. Choose the destination area.'
              : 'Choose the destination area for this empty topic.';
        return {
          row: rowOf(node, context),
          up: null,
          down: change('down', 'topic', 'Make topic…', description, 'area', blocked),
          upUnavailable: null,
        };
      }),
    [reads, context, detail, trash, tree, areaId, actions],
  );
}
