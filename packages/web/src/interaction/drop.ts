import type { NodeKind, NodeView, Placement } from '@atlas/core/browser';
import type { OperationCall } from '../data/runtime.js';
import { addDays, addMonths, monthOf, weekStart, type Weekday } from '../format/dates.js';

/**
 * From a drop to the operation to run. These functions know nothing of the
 * DOM or of any drag library: a view tells them what was dragged and where
 * it was let go, as plain values, and gets back the operation calls, or why
 * nothing is offered. The pointer and the keyboard go through the same
 * functions (`planTreeStep` is a drop one row up or down).
 *
 * They choose which operation fits a gesture. They do not check the rules:
 * core does that when the call runs, and its refusal is what the user sees.
 */

export type DropRefusal =
  /** Dropped where it already is. */
  | 'same_place'
  /** The dragged things are of different levels (an item and a topic). */
  | 'mixed_levels'
  /** That kind of thing cannot go there (a topic onto a topic, an area into anything). */
  | 'wrong_level'
  /** An item dropped on an area: it needs a topic. `areaId` says which area, so the view can ask. */
  | 'needs_topic'
  /** The window follows a period or another item's date, so it has no dates of its own to move. */
  | 'follows_period'
  | 'follows_date'
  /** The item takes its window from its project topic; move the topic's, or give the item its own. */
  | 'inherited'
  | 'no_window'
  | 'nothing_dragged';

export type DropPlan =
  | { readonly ok: true; readonly calls: readonly OperationCall[] }
  | { readonly ok: false; readonly reason: DropRefusal; readonly areaId?: string };

const refuse = (reason: DropRefusal, extra: { areaId?: string } = {}): DropPlan => ({ ok: false, reason, ...extra });
const plan = (calls: readonly OperationCall[]): DropPlan => (calls.length === 0 ? refuse('same_place') : { ok: true, calls });

// ------------------------------------------------------------------ tree

/** What the tree logic needs to know of a node. A `NodeView` fits. */
export interface TreeNodeRef {
  readonly id: string;
  readonly kind: NodeKind;
  readonly parentId: string | null;
}

export type TreeDropTarget =
  /** Let go on the line before or after a row. */
  | { readonly at: 'before' | 'after'; readonly node: TreeNodeRef }
  /** Let go on a row, or on a column's empty space: into that topic or area, at its start or (by default) its end. */
  | { readonly at: 'inside'; readonly node: TreeNodeRef; readonly end?: 'start' | 'end' };

/**
 * Whether putting `moving`, in order, just before or after `besideId` leaves
 * `order` exactly as it is. False when the order does not hold them all: the
 * drop is then a move from somewhere else, or not known to be nothing.
 */
function staysPut(order: readonly string[], moving: readonly string[], at: 'before' | 'after', besideId: string): boolean {
  if (moving.length === 0 || !moving.every((id) => order.includes(id))) return false;
  const rest = order.filter((id) => !moving.includes(id));
  const index = rest.indexOf(besideId);
  if (index === -1) return false;
  const cut = at === 'before' ? index : index + 1;
  const next = [...rest.slice(0, cut), ...moving, ...rest.slice(cut)];
  return next.length === order.length && next.every((id, position) => id === order[position]);
}

const CHILD_OF: Readonly<Record<NodeKind, NodeKind | null>> = { area: 'topic', topic: 'item', item: null };

/**
 * Dragging rows in the tree: reorder among siblings, or move an item to
 * another topic or a topic to another area. Several rows dragged together
 * keep their order.
 *
 * `siblings` are the ids of the rows around the target, in the order shown.
 * Given them, a drop that would leave the order as it is offers nothing,
 * so no operation runs for a row let go where it already was.
 */
export function planTreeDrop(dragged: readonly TreeNodeRef[], target: TreeDropTarget, siblings?: readonly string[]): DropPlan {
  const first = dragged[0];
  if (first === undefined) return refuse('nothing_dragged');
  if (dragged.some((node) => node.kind !== first.kind)) return refuse('mixed_levels');
  const kind = first.kind;

  if (target.at === 'inside') {
    if (kind === 'item' && target.node.kind === 'area') return refuse('needs_topic', { areaId: target.node.id });
    if (CHILD_OF[target.node.kind] !== kind) return refuse('wrong_level');
    const parentId = target.node.id;
    const end = target.end ?? 'end';
    const moving = dragged.filter((node) => node.parentId !== parentId);
    // At the start, the last one dragged goes in first, so the first ends up on top.
    const ordered = end === 'start' ? [...moving].reverse() : moving;
    return plan(ordered.map((node): OperationCall => ({ name: 'moveNode', input: { nodeId: node.id, parentId, place: end } })));
  }

  const beside = target.node;
  if (beside.kind !== kind) return refuse('wrong_level');
  const moving = dragged.filter((node) => node.id !== beside.id);
  if (moving.length === 0) return refuse('same_place');
  if (
    siblings !== undefined &&
    moving.every((node) => node.parentId === beside.parentId) &&
    staysPut(siblings, moving.map((node) => node.id), target.at, beside.id)
  ) {
    return refuse('same_place');
  }
  const calls: OperationCall[] = [];
  // Before: each goes just before the row, in order. After: each goes after the one before it.
  let anchor = beside.id;
  for (const node of moving) {
    const place: Placement = target.at === 'before' ? { before: beside.id } : { after: anchor };
    if (node.parentId === beside.parentId) calls.push({ name: 'reorderNode', input: { nodeId: node.id, place } });
    else if (beside.parentId === null) return refuse('wrong_level');
    else calls.push({ name: 'moveNode', input: { nodeId: node.id, parentId: beside.parentId, place } });
    anchor = node.id;
  }
  return plan(calls);
}

export type StepDirection = 'up' | 'down' | 'first' | 'last';

/** The place among `order` that a step in `direction` leads to, or null when already there. */
function stepPlace(id: string, order: readonly string[], direction: StepDirection): Placement | null {
  const index = order.indexOf(id);
  if (index === -1 || order.length < 2) return null;
  switch (direction) {
    case 'up': {
      const above = order[index - 1];
      return above === undefined ? null : { before: above };
    }
    case 'down': {
      const below = order[index + 1];
      return below === undefined ? null : { after: below };
    }
    case 'first':
      return index === 0 ? null : 'start';
    case 'last':
      return index === order.length - 1 ? null : 'end';
  }
}

/** The keyboard's reorder: one row up or down among its siblings, or to either end. `siblings` are the ids in the order shown. */
export function planTreeStep(node: TreeNodeRef, siblings: readonly string[], direction: StepDirection): DropPlan {
  const place = stepPlace(node.id, siblings, direction);
  return place === null ? refuse('same_place') : plan([{ name: 'reorderNode', input: { nodeId: node.id, place } }]);
}

/**
 * The keyboard's move: to the topic (for an item) or area (for a topic)
 * before or after its own. `parents` are the possible parents' ids in the
 * order shown. Going back it lands at the end; going on, at the start, so
 * the row stays next to where it was.
 */
export function planTreeReparent(node: TreeNodeRef, parents: readonly string[], direction: 'previous' | 'next'): DropPlan {
  if (node.kind === 'area' || node.parentId === null) return refuse('wrong_level');
  const index = parents.indexOf(node.parentId);
  const parentId = index === -1 ? undefined : parents[index + (direction === 'next' ? 1 : -1)];
  if (parentId === undefined) return refuse('same_place');
  return plan([{ name: 'moveNode', input: { nodeId: node.id, parentId, place: direction === 'next' ? 'start' : 'end' } }]);
}

// ----------------------------------------------------------------- lists

/** Dragging an entry within a hand-made list or Do next. Given the entries' `order`, a drop that changes nothing offers nothing. */
export function planListDrop(
  listId: string,
  nodeId: string,
  target: { readonly at: 'before' | 'after'; readonly nodeId: string },
  order?: readonly string[],
): DropPlan {
  if (target.nodeId === nodeId) return refuse('same_place');
  if (order !== undefined && staysPut(order, [nodeId], target.at, target.nodeId)) return refuse('same_place');
  const place: Placement = target.at === 'before' ? { before: target.nodeId } : { after: target.nodeId };
  return plan([{ name: 'reorderListEntry', input: { listId, nodeId, place } }]);
}

export function planListStep(listId: string, nodeId: string, order: readonly string[], direction: StepDirection): DropPlan {
  const place = stepPlace(nodeId, order, direction);
  return place === null ? refuse('same_place') : plan([{ name: 'reorderListEntry', input: { listId, nodeId, place } }]);
}

// -------------------------------------------------------------- timeline

/**
 * Where on the timeline something was let go. The view decides what its
 * columns mean (a day, a week, a month) and says so; nothing here knows
 * about pixels.
 */
export type TimelineDrop =
  | { readonly onto: 'day'; readonly date: string }
  /** `date` is any day of the week. `startsOn` is the weekday weeks begin on; Monday when left out. */
  | { readonly onto: 'week'; readonly date: string; readonly startsOn?: Weekday }
  /** `date` is any day of the month. */
  | { readonly onto: 'month'; readonly date: string }
  /** A period's band. */
  | { readonly onto: 'period'; readonly periodId: string }
  | { readonly onto: 'someday' }
  /** Off the timeline: no window. */
  | { readonly onto: 'unscheduled' }
  /** The deadline mark, dragged to a date, or off (null). */
  | { readonly onto: 'deadline'; readonly date: string | null };

/** Scheduling by dragging: gives the node a window, clears it, or moves its deadline. */
export function planTimelineDrop(nodeIds: readonly string[], drop: TimelineDrop): DropPlan {
  if (nodeIds.length === 0) return refuse('nothing_dragged');
  const call = (nodeId: string): OperationCall => {
    switch (drop.onto) {
      case 'day':
        return { name: 'setWindow', input: { nodeId, window: { kind: 'day', date: drop.date } } };
      case 'week':
        return { name: 'setWindow', input: { nodeId, window: { kind: 'week', start: weekStart(drop.date, drop.startsOn ?? 1) } } };
      case 'month':
        return { name: 'setWindow', input: { nodeId, window: { kind: 'month', month: monthOf(drop.date) } } };
      case 'period':
        return { name: 'setWindow', input: { nodeId, window: { kind: 'period', periodId: drop.periodId } } };
      case 'someday':
        return { name: 'setWindow', input: { nodeId, window: { kind: 'someday' } } };
      case 'unscheduled':
        return { name: 'clearWindow', input: { nodeId } };
      case 'deadline':
        return { name: 'setDeadline', input: { nodeId, deadline: drop.date } };
    }
  };
  return plan(nodeIds.map(call));
}

/** What moving a window needs to know of a node. A `NodeView` fits. */
export type WindowRef = Pick<NodeView, 'id' | 'windowKind' | 'windowStart' | 'inheritedWindow'>;

function unmovable(node: WindowRef): DropRefusal | null {
  switch (node.windowKind) {
    case 'day':
    case 'week':
    case 'month':
      return node.windowStart === null ? 'no_window' : null;
    case 'period':
      return 'follows_period';
    case 'relative':
      return 'follows_date';
    case 'someday':
      return 'no_window';
    case null:
      return node.inheritedWindow !== null ? 'inherited' : 'no_window';
  }
}

/**
 * Dragging a bar along the timeline by a number of days. The window keeps
 * its kind: a day stays a day, a week stays seven days, a month moves by
 * whole months (the month the bar's start lands in).
 */
export function planWindowShift(node: WindowRef, days: number): DropPlan {
  const reason = unmovable(node);
  if (reason !== null) return refuse(reason);
  const start = node.windowStart;
  if (start === null) return refuse('no_window');
  if (days === 0) return refuse('same_place');
  const nodeId = node.id;
  if (node.windowKind === 'day') return plan([{ name: 'setWindow', input: { nodeId, window: { kind: 'day', date: addDays(start, days) } } }]);
  if (node.windowKind === 'week') return plan([{ name: 'setWindow', input: { nodeId, window: { kind: 'week', start: addDays(start, days) } } }]);
  const month = monthOf(addDays(start, days));
  if (month === monthOf(start)) return refuse('same_place');
  return plan([{ name: 'setWindow', input: { nodeId, window: { kind: 'month', month } } }]);
}

/** The keyboard's scheduling: one unit earlier or later. A day moves a day, a week a week, a month a month. */
export function planWindowStep(node: WindowRef, direction: 'earlier' | 'later'): DropPlan {
  const reason = unmovable(node);
  if (reason !== null) return refuse(reason);
  const start = node.windowStart;
  if (start === null) return refuse('no_window');
  const sign = direction === 'later' ? 1 : -1;
  const nodeId = node.id;
  if (node.windowKind === 'day') return plan([{ name: 'setWindow', input: { nodeId, window: { kind: 'day', date: addDays(start, sign) } } }]);
  if (node.windowKind === 'week') return plan([{ name: 'setWindow', input: { nodeId, window: { kind: 'week', start: addDays(start, 7 * sign) } } }]);
  return plan([{ name: 'setWindow', input: { nodeId, window: { kind: 'month', month: addMonths(monthOf(start), sign) } } }]);
}
