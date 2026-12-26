import * as core from '@atlas/core';
import { z } from 'zod';
import type { VisibilityRefs } from '@atlas/core';
import { bare, refs, route, type Input, type RouteDef } from './types.js';

/** Windows, deadlines, slips, periods, the timeline, and Do next. */

const node = { params: { id: 'nodeId' }, refs: refs({ nodes: ['nodeId'] }) } as const;

/** The anchor a relative window names, if it is one. */
function anchorOf(window: unknown): string[] {
  if (typeof window !== 'object' || window === null) return [];
  const { kind, nodeId } = window as { kind?: unknown; nodeId?: unknown };
  return kind === 'relative' && typeof nodeId === 'string' ? [nodeId] : [];
}

function nodeAndAnchor(input: Input): VisibilityRefs {
  const decision = input['decision'];
  const window = input['window'] ?? (typeof decision === 'object' && decision !== null ? (decision as Input)['window'] : undefined);
  return { nodes: [...refs({ nodes: ['nodeId'] })(input).nodes ?? [], ...anchorOf(window)] };
}
const archivedToo = z.object({ includeArchived: z.boolean().optional() });
const repeats = z.object({ minimum: z.number().int().optional() });

export const timeRoutes: readonly RouteDef[] = [
  // ---------------------------------------------------- windows, deadlines
  route('PUT', '/nodes/:id/window', {
    group: 'time',
    op: 'setWindow',
    summary: 'Schedule a node: give it a window, replacing any it had. A relative window names the node it counts back from.',
    input: core.setWindowInputSchema,
    ...node,
    refs: nodeAndAnchor,
    run: (c, i) => core.setWindow(c.db, c.ctx, i),
  }),
  route('DELETE', '/nodes/:id/window', {
    group: 'time',
    op: 'clearWindow',
    summary: "Clear a node's window.",
    input: core.clearWindowInputSchema,
    ...node,
    run: (c, i) => core.clearWindow(c.db, c.ctx, i),
  }),
  route('PUT', '/nodes/:id/deadline', {
    group: 'time',
    op: 'setDeadline',
    summary: 'Set the date something is due. Null clears it.',
    input: core.setDeadlineInputSchema,
    ...node,
    run: (c, i) => core.setDeadline(c.db, c.ctx, i),
  }),
  route('DELETE', '/nodes/:id/deadline', {
    group: 'time',
    op: 'clearDeadline',
    summary: "Clear a node's deadline.",
    input: core.clearWindowInputSchema,
    ...node,
    run: (c, i) => core.clearDeadline(c.db, c.ctx, i),
  }),
  route('POST', '/nodes/:id/slip', {
    group: 'time',
    op: 'resolveSlip',
    summary: 'Record the one decision a slipped node asks for.',
    input: core.resolveSlipInputSchema,
    ...node,
    refs: nodeAndAnchor,
    run: (c, i) => core.resolveSlip(c.db, c.ctx, i),
  }),
  bare('GET', '/slipped', {
    group: 'time',
    op: 'listSlipped',
    summary: 'Everything open whose window has ended.',
    run: (c) => core.listSlipped(c.db, c.read),
  }),
  bare('GET', '/overdue', {
    group: 'time',
    op: 'listOverdue',
    summary: 'Everything current and not done whose deadline is before today, oldest deadline first.',
    run: (c) => core.listOverdue(c.db, c.read),
  }),
  route('GET', '/repeats', {
    group: 'time',
    op: 'listRepeats',
    summary: 'Current nodes that came back at least `minimum` times.',
    input: repeats,
    query: { minimum: 'int' },
    run: (c, i) => core.listRepeats(c.db, { ...c.read, ...(i.minimum === undefined ? {} : { minimum: i.minimum }) }),
  }),
  route('GET', '/timeline', {
    group: 'time',
    op: 'getTimeline',
    summary: 'What happened and what is planned between two dates, with deadline and date flags.',
    input: core.timelineInputSchema,
    query: { from: 'string', to: 'string' },
    run: (c, i) => core.getTimeline(c.db, i, c.read),
  }),

  // ---------------------------------------------------------------- periods
  route('GET', '/periods', {
    group: 'periods',
    op: 'listPeriods',
    summary: 'Named spans of time, in date order.',
    input: archivedToo,
    query: { includeArchived: 'bool' },
    run: (c, i) => core.listPeriods(c.db, i.includeArchived === undefined ? {} : { includeArchived: i.includeArchived }),
  }),
  route('POST', '/periods', {
    group: 'periods',
    op: 'createPeriod',
    summary: 'Create a period and the list that goes with it.',
    input: core.createPeriodInputSchema,
    run: (c, i) => core.createPeriod(c.db, c.ctx, i),
  }),
  route('PATCH', '/periods/:id', {
    group: 'periods',
    op: 'editPeriod',
    summary: 'Rename a period or move its dates. Everything scheduled to it moves too.',
    input: core.editPeriodInputSchema,
    params: { id: 'periodId' },
    run: (c, i) => core.editPeriod(c.db, c.ctx, i),
  }),
  route('POST', '/periods/:id/archive', {
    group: 'periods',
    op: 'archivePeriod',
    summary: 'Archive a period and its list.',
    input: core.periodIdInputSchema,
    params: { id: 'periodId' },
    run: (c, i) => core.archivePeriod(c.db, c.ctx, i),
  }),
  route('POST', '/periods/:id/restore', {
    group: 'periods',
    op: 'restorePeriod',
    summary: 'Bring back an archived period, and its list when the two were archived together.',
    input: core.periodIdInputSchema,
    params: { id: 'periodId' },
    run: (c, i) => core.restorePeriod(c.db, c.ctx, i),
  }),
  route('POST', '/periods/:id/carry', {
    group: 'periods',
    op: 'carryPeriod',
    summary: "Move a period's unfinished nodes to another period.",
    input: core.carryPeriodInputSchema,
    params: { id: 'fromPeriodId' },
    refs: refs({ nodes: ['nodeIds'] }),
    // The context carries the device's viewer, so only what it can see is carried.
    run: (c, i) => core.carryPeriod(c.db, c.ctx, i),
  }),

  // ---------------------------------------------------------------- do next
  bare('GET', '/do-next', {
    group: 'do-next',
    op: 'getDoNext',
    summary: 'Do next with its limit and the candidates to fill it from.',
    run: (c) => core.getDoNext(c.db, c.read),
  }),
  route('POST', '/do-next', {
    group: 'do-next',
    op: 'addToDoNext',
    summary: 'Put a node on Do next.',
    input: core.addToDoNextInputSchema,
    refs: refs({ nodes: ['nodeId'] }),
    run: (c, i) => core.addToDoNext(c.db, c.ctx, i),
  }),
  route('DELETE', '/do-next/:id', {
    group: 'do-next',
    op: 'removeFromDoNext',
    summary: 'Take a node off Do next.',
    input: core.removeFromDoNextInputSchema,
    ...node,
    run: (c, i) => core.removeFromDoNext(c.db, c.ctx, i),
  }),
];
