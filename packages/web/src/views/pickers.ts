import type { NodeKind, NodeView } from '@atlas/core/browser';
import { useMemo } from 'react';
import { useRead, useReadMany } from '../data/hooks.js';
import { useRowContext } from './context.js';
import { rowOf, viewModel, type NodeRow, type ViewModel } from './shapes.js';

/**
 * The rows a picker chooses among: where to move something, what to merge
 * it into, what to link it to, which topic or area a changed level lands
 * in, which entries a list starts with. One hook reads the current areas
 * with their topics and items; the functions below cut it to each use, and
 * `filterPicks` is the "filter by name or address" field.
 */

export interface PickRow {
  readonly id: string;
  readonly kind: NodeKind;
  readonly title: string;
  /** "Area", "Topic", "Item". */
  readonly kindLabel: string;
  /** Where it lives: "All areas" for an area, the area for a topic, `Area › Topic` for an item. */
  readonly address: string;
  /** The complete address, itself included: what a move's confirm step shows as the destination. */
  readonly fullAddress: string;
  /** Hidden from agents: the lock beside it. */
  readonly private: boolean;
  /** Its parent's id: the area of a topic, the topic of an item. */
  readonly parentId: string | null;
  readonly row: NodeRow;
}

export interface PickerData {
  /** Current areas (not archived), in the navigation's order. */
  readonly areas: readonly PickRow[];
  /** Their current topics, area by area, in order. */
  readonly topics: readonly PickRow[];
  /** Their current items, topic by topic, in order. */
  readonly items: readonly PickRow[];
  /** All three, areas first. */
  readonly all: readonly PickRow[];
}

export type PickerView = ViewModel<PickerData, Record<never, never>>;

const NO_ACTIONS = Object.freeze({});
const KIND_LABELS: Readonly<Record<NodeKind, string>> = { area: 'Area', topic: 'Topic', item: 'Item' };

function pickRow(row: NodeRow): PickRow {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    kindLabel: KIND_LABELS[row.kind],
    address: row.kind === 'area' ? 'All areas' : row.homeLabel,
    fullAddress: row.addressLabel,
    private: row.flags.private,
    parentId: row.node.parentId,
    row,
  };
}

/**
 * Every current area, topic, and item, for a picker. Pass `enabled: false`
 * while no picker is open, and nothing is read.
 */
export function useNodePicker(enabled = true): PickerView {
  const { context, reads } = useRowContext();
  const areas = useRead('listAreas');
  const inputs = useMemo(
    () => (enabled ? (areas.data ?? []).filter((entry) => entry.area.archivedAt === null).map((entry) => ({ areaId: entry.area.id })) : []),
    [areas.data, enabled],
  );
  const trees = useReadMany('getAreaTree', inputs);
  return useMemo(
    () =>
      viewModel([...reads, areas, ...trees], NO_ACTIONS, (): PickerData | null => {
        if (context === null || areas.data === undefined) return null;
        const areaRows: PickRow[] = [];
        const topicRows: PickRow[] = [];
        const itemRows: PickRow[] = [];
        for (const tree of trees) {
          if (tree.data === undefined) return null;
          areaRows.push(pickRow(rowOf(tree.data.area, context)));
          for (const topic of tree.data.topics) {
            topicRows.push(pickRow(rowOf(topic.topic, context)));
            for (const item of topic.items) itemRows.push(pickRow(rowOf(item.node, context)));
          }
        }
        return { areas: areaRows, topics: topicRows, items: itemRows, all: [...areaRows, ...topicRows, ...itemRows] };
      }),
    [reads, context, areas, trees],
  );
}

/** The filter field: rows whose name, kind, or address holds the text, whatever its case. An empty filter keeps every row. */
export function filterPicks<T extends Pick<PickRow, 'title' | 'kindLabel' | 'address'>>(rows: readonly T[], filter: string): T[] {
  const wanted = filter.trim().toLowerCase();
  if (wanted === '') return [...rows];
  return rows.filter((row) => `${row.title} ${row.kindLabel} · ${row.address}`.toLowerCase().includes(wanted));
}

/** Where items can move: every current topic, without the one all of them are in already. */
export function moveDestinations(data: PickerData, moving: readonly { readonly parentId: string | null }[]): PickRow[] {
  return data.topics.filter((topic) => moving.some((item) => item.parentId !== topic.id));
}

export interface MoveTarget extends PickRow {
  /**
   * Moving there makes something readable by AI agents that is not now: the
   * node is private only through where it is, and the destination is open. For
   * a topic that is everything in it that is not private by itself: items,
   * thoughts, and history. Say so before the move is confirmed.
   */
  readonly exposes: boolean;
}

/** Whether a node would become readable by agents under this destination. Its own privacy goes with it; what it inherits does not. */
export function moveExposes(moving: Pick<NodeView, 'privacy' | 'effectivePrivacy'>, destination: Pick<NodeView, 'effectivePrivacy'>): boolean {
  return moving.effectivePrivacy === 'none' && moving.privacy !== 'none' && destination.effectivePrivacy !== 'none';
}

/**
 * Where these can move, each with what the move would expose: areas for
 * topics, topics for items, without the one all of them are in already.
 */
export function moveTargets(data: PickerData, moving: readonly NodeRow[]): MoveTarget[] {
  const places = moving[0]?.kind === 'topic' ? data.areas : data.topics;
  return places
    .filter((place) => moving.some((row) => row.node.parentId !== place.id))
    .map((place) => ({ ...place, exposes: moving.some((row) => moveExposes(row.node, place.row.node)) }));
}

/** What a node can be merged with: the others of its own kind. Whichever of the two is kept is the survivor (`actions.merge(loserId, survivorId)`). */
export function mergeCandidates(data: PickerData, node: { readonly id: string; readonly kind: NodeKind }): PickRow[] {
  const peers = node.kind === 'area' ? data.areas : node.kind === 'topic' ? data.topics : data.items;
  return peers.filter((peer) => peer.id !== node.id);
}

/** What an item or a project can be linked to as related: every current item but itself. */
export function linkCandidates(data: PickerData, nodeId: string): PickRow[] {
  return data.items.filter((item) => item.id !== nodeId);
}

/** Where a node lands when it goes down a level: a topic for a topic that becomes an item, an area for an area that becomes a topic. Never itself. */
export function levelDestinations(data: PickerData, node: { readonly id: string; readonly kind: NodeKind }): PickRow[] {
  if (node.kind === 'topic') return data.topics.filter((topic) => topic.id !== node.id);
  return node.kind === 'area' ? data.areas.filter((area) => area.id !== node.id) : [];
}

/** What a hand-made list can hold: anything current that is not on it already. */
export function listCandidates(data: PickerData, onList: readonly string[]): PickRow[] {
  const held = new Set(onList);
  return data.all.filter((row) => !held.has(row.id));
}
