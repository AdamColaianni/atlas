import * as core from '@atlas/core';
import { z } from 'zod';
import { refs, route, type RouteDef } from './types.js';

/** Batches, undo, and the event log. The live stream of new events is registered by the app itself. */

const startBatch = z.object({ summary: core.startBatchInputSchema.shape.summary });
const batchRef = z.object({ batchId: core.idSchema });
const operationRef = z.object({ opId: core.idSchema });
const page = z.object({ limit: z.number().int().optional() });
const batch = { params: { id: 'batchId' }, refs: refs({ batches: ['batchId'] }) } as const;

export const historyRoutes: readonly RouteDef[] = [
  route('POST', '/batches', {
    group: 'batches',
    op: 'startBatch',
    summary: 'Open a batch. Send its id as `X-Atlas-Batch` on each request that belongs to it.',
    input: startBatch,
    run: (c, i) => core.startBatch(c.db, { actor: c.ctx.actor, deviceId: c.device.id, summary: i.summary }),
  }),
  route('GET', '/batches', {
    group: 'batches',
    op: 'listVisibleBatches',
    summary: 'Batches, newest first. An agent sees only batches whose changes it may read.',
    input: page,
    query: { limit: 'int' },
    run: (c, i) => core.listVisibleBatches(c.db, i.limit === undefined ? {} : { limit: i.limit }, c.read),
  }),
  route('GET', '/batches/:id', {
    group: 'batches',
    op: 'getBatch',
    summary: 'One batch.',
    input: batchRef,
    ...batch,
    run: (c, i) => core.getBatch(c.db, i.batchId),
  }),
  route('POST', '/batches/:id/undo', {
    group: 'batches',
    op: 'undoBatch',
    summary: 'Reverse everything a batch did, as one step.',
    input: batchRef,
    ...batch,
    run: (c, i) => core.undoBatch(c.db, c.ctx, i.batchId),
  }),
  route('POST', '/operations/:id/undo', {
    group: 'batches',
    op: 'undoOperation',
    summary: 'Reverse one operation call, named by the `opId` on its events. Undoing an undo redoes it.',
    input: operationRef,
    params: { id: 'opId' },
    refs: refs({ operations: ['opId'] }),
    run: (c, i) => core.undoOperation(c.db, c.ctx, i.opId),
  }),
  route('GET', '/events', {
    group: 'events',
    op: 'listVisibleEvents',
    summary:
      'Events in the order they happened, each with its `actor` and its `device` (`{ id, name }`, or null). Page with `afterSeq`; `deviceId` keeps only the changes made from one device.',
    input: core.listEventsInputSchema,
    query: {
      batchId: 'string',
      opId: 'string',
      entity: 'string',
      entityId: 'string',
      deviceId: 'string',
      afterSeq: 'int',
      limit: 'int',
    },
    run: (c, i) => core.listVisibleEvents(c.db, i, c.read),
  }),
];
