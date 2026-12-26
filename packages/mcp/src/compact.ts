import type { AtlasEvent, Link, List, NodeView, Period, Step, Thought } from '@atlas/core';

/**
 * Compact shapes for tool results. A node always carries `id`, `kind`,
 * `title`, and `address` (where it lives: `Area › Topic` for an item, the
 * area for a topic, empty for an area), then only what applies to it.
 */

export type Compact = Record<string, unknown>;

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function homeAddress(node: NodeView): string {
  if (node.kind === 'area') return '';
  if (node.kind === 'topic') return node.areaTitle;
  return `${node.areaTitle} › ${node.topicTitle ?? ''}`;
}

function windowOf(node: NodeView): Compact | undefined {
  if (node.windowKind === null) {
    const inherited = node.inheritedWindow;
    return inherited ? { kind: 'inherited', start: inherited.start, end: inherited.end, fromTopic: inherited.topicId } : undefined;
  }
  return {
    kind: node.windowKind,
    ...(node.effectiveStart !== null ? { start: node.effectiveStart } : {}),
    ...(node.effectiveEnd !== null ? { end: node.effectiveEnd } : {}),
    ...(node.periodId !== null ? { periodId: node.periodId } : {}),
    ...(node.relativeTo !== null ? { before: node.relativeTo, days: node.relativeDays } : {}),
  };
}

export function compactNode(node: NodeView): Compact {
  const window = windowOf(node);
  const waitingOn = node.fields?.['waitingOn'];
  return {
    id: node.id,
    kind: node.kind,
    title: node.title,
    address: homeAddress(node),
    ...(node.itemType !== null ? { type: node.itemType } : {}),
    ...(node.areaState !== null ? { areaState: node.areaState } : {}),
    ...(node.areaKind !== null ? { areaKind: node.areaKind } : {}),
    ...(node.isProject === true ? { project: true } : {}),
    ...(node.defaultType !== null ? { defaultType: node.defaultType } : {}),
    ...(node.status !== null ? { status: node.status } : {}),
    ...(node.doneAt !== null ? { doneAt: node.doneAt.slice(0, 10) } : {}),
    ...(node.status === 'waiting' && typeof waitingOn === 'string' ? { waitingOn } : {}),
    ...(window ? { window } : {}),
    ...(node.deadline !== null ? { deadline: node.deadline } : {}),
    ...(node.itemType === 'date' && typeof node.fields?.['date'] === 'string' ? { date: node.fields['date'] } : {}),
    ...(node.dated?.repeats ? { yearly: true, nextDate: node.dated.next } : {}),
    ...(node.slipped ? { slipped: true } : {}),
    ...(node.overdue ? { overdue: true } : {}),
    ...(node.repeatCount > 0 ? { repeats: node.repeatCount } : {}),
    ...(node.slipCount > 0 ? { slips: node.slipCount } : {}),
    ...(node.isArchived ? { archived: true } : {}),
    ...(node.isTrashed ? { trashed: true } : {}),
  };
}

export type Page<T> = {
  readonly total: number;
  readonly items: T[];
  /** Present when the list was cut: how to get the rest. */
  readonly more?: string;
};

export function page<T>(all: readonly T[], limit: number, hint: string, offset = 0): Page<T> {
  const items = all.slice(offset, offset + limit);
  const left = all.length - offset - items.length;
  return { total: all.length, items, ...(left > 0 ? { more: `${left} more. ${hint}` } : {}) };
}

export function nodePage(nodes: readonly NodeView[], limit: number, hint: string, offset = 0): Page<Compact> {
  const cut = page(nodes, limit, hint, offset);
  return { ...cut, items: cut.items.map(compactNode) };
}

export function compactThought(thought: Thought, maxText = 400): Compact {
  return {
    id: thought.id,
    text: clip(thought.text, maxText),
    capturedAt: thought.capturedAt,
    status: thought.status,
    ...(thought.resolution !== null ? { resolution: thought.resolution } : {}),
    ...(thought.nodeId !== null ? { nodeId: thought.nodeId } : {}),
  };
}

export interface Match {
  readonly node: NodeView;
  readonly reason: string;
  readonly score: number;
}

export function compactMatch(match: Match): Compact {
  return { ...compactNode(match.node), reason: match.reason, score: Math.round(match.score * 100) / 100 };
}

export function compactStep(step: Step): Compact {
  return { id: step.id, title: step.title, done: step.doneAt !== null };
}

export function compactPeriod(period: Period, today?: string): Compact {
  return {
    id: period.id,
    title: period.title,
    start: period.startDate,
    end: period.endDate,
    ...(today !== undefined && period.startDate <= today && period.endDate >= today ? { current: true } : {}),
    ...(today !== undefined && period.endDate < today ? { ended: true } : {}),
    ...(period.archivedAt !== null ? { archived: true } : {}),
  };
}

export function compactList(list: List): Compact {
  return {
    id: list.id,
    title: list.title,
    kind: list.kind,
    ...(list.rule !== null ? { rule: list.rule } : {}),
    ...(list.areaId !== null ? { areaId: list.areaId } : {}),
    ...(list.periodId !== null ? { periodId: list.periodId } : {}),
    ...(list.archivedAt !== null ? { archived: true } : {}),
  };
}

export function compactLink(link: Link): Compact {
  return { id: link.id, to: link.toKind, ref: link.toRef, ...(link.label !== null ? { label: link.label } : {}) };
}

const QUIET_COLUMNS = new Set(['updated_at', 'created_at', 'position', 'id']);

function show(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '∅';
  return clip(String(value), 60);
}

/** One history line: when, who and from which device, which operation, and what changed. */
export function compactEvent(event: AtlasEvent): Compact {
  let change: string;
  if (event.before === null && event.after !== null) {
    const label = event.after['title'] ?? event.after['text'] ?? event.after['to_ref'] ?? event.after['done_at'] ?? '';
    change = `added ${event.entity}${label === '' ? '' : `: ${show(label)}`}`;
  } else if (event.after === null) {
    change = `removed ${event.entity}`;
  } else {
    const before = event.before ?? {};
    const after = event.after;
    const changed = Object.keys(after).filter((column) => !QUIET_COLUMNS.has(column) && after[column] !== before[column]);
    change = changed.length === 0 ? `reordered ${event.entity}` : changed.map((column) => `${column}: ${show(before[column])} → ${show(after[column])}`).join('; ');
  }
  return {
    at: event.at,
    actor: event.actor,
    ...(event.device !== null ? { device: event.device.name } : {}),
    op: event.op,
    change: clip(change, 300),
    ...(event.batchId !== null ? { batchId: event.batchId } : {}),
  };
}
