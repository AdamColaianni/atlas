import type { AtlasEvent, Batch } from '@atlas/core';
import { z } from 'zod';
import { AtlasError, path } from '../atlas.js';
import { compactNode, page } from '../compact.js';
import type { Call } from '../session.js';
import { defineTool, fail, type Tool } from '../tool.js';
import { id, lookup } from './common.js';

/** The column that names the node an event's row belongs to, per table. */
const NODE_COLUMN: Readonly<Record<string, string>> = {
  thoughts: 'node_id',
  steps: 'item_id',
  routine_log: 'item_id',
  list_entries: 'node_id',
  links: 'from_node',
  attachments: 'node_id',
};

export function touchedNodeIds(events: readonly AtlasEvent[]): string[] {
  const found = new Set<string>();
  for (const event of events) {
    if (event.entity === 'nodes') {
      found.add(event.entityId);
      continue;
    }
    const column = NODE_COLUMN[event.entity];
    if (column === undefined) continue;
    for (const row of [event.before, event.after]) {
      const value = row?.[column];
      if (typeof value === 'string') found.add(value);
    }
  }
  return [...found];
}

async function batchEvents(call: Call, batchId: string): Promise<AtlasEvent[]> {
  const events = await call.read<AtlasEvent[]>('/events', { batchId, limit: 5000 });
  return events.filter((event) => event.entity !== 'batches');
}

/** Counts by operation and the nodes the batch touched, read back from the server's event log. */
export async function summarize(call: Call, batch: Batch, nodeLimit = 40): Promise<Record<string, unknown>> {
  const events = await batchEvents(call, batch.id);
  const ops = new Map<string, string>();
  const thoughts = new Set<string>();
  for (const event of events) {
    ops.set(event.opId, event.op);
    if (event.entity === 'thoughts') thoughts.add(event.entityId);
  }
  const byOperation: Record<string, number> = {};
  for (const op of ops.values()) byOperation[op] = (byOperation[op] ?? 0) + 1;
  const touched = touchedNodeIds(events);
  const visible = await lookup(call, touched);
  const nodes = touched.flatMap((nodeId) => visible.get(nodeId) ?? []);
  const cut = page(nodes, nodeLimit, 'get_node an id for detail.');
  return {
    batchId: batch.id,
    summary: batch.summary,
    actor: batch.actor,
    ...(batch.device !== null ? { device: batch.device.name } : {}),
    startedAt: batch.startedAt,
    ...(batch.undoneAt !== null ? { undoneAt: batch.undoneAt } : {}),
    operations: ops.size,
    byOperation,
    thoughts: thoughts.size,
    nodes: { ...cut, items: cut.items.map(compactNode) },
    ...(nodes.length < touched.length ? { nodesNotShown: touched.length - nodes.length } : {}),
  };
}

/**
 * Why the server refused to undo a batch, in plain terms. An agent is the same
 * writer only under the same name from the same desktop, so a batch made under
 * this name on another desktop is someone else's too.
 */
async function refusal(call: Call, target: Batch, serverMessage: string): Promise<string> {
  const actor = `agent:${call.agent}`;
  const here = await call.session.device();
  const askOwner = 'Only the owner can undo it, in Atlas.';
  if (target.actor === actor && target.device?.id === here.id) return `${serverMessage} ${askOwner}`;
  const from = target.device === null ? '' : target.device.id === here.id ? ' on this desktop' : ` on the device "${target.device.name}"`;
  return `Batch ${target.id} was made by ${target.actor}${from}. You can undo only batches made as ${actor} from this desktop ("${here.name}"). ${askOwner}`;
}

const batch = defineTool({
  name: 'batch',
  description:
    "Every change joins your current batch: one summary, one undo. begin (summary in the owner's terms) before a request's first change; end after it and relay the summary. list: your recent batches from this desktop. show: what batchId changed. undo: reverse one of yours whole.",
  kind: 'write',
  input: z.object({
    action: z.enum(['begin', 'end', 'list', 'show', 'undo']),
    summary: z.string().trim().min(1).max(2000).optional(),
    batchId: id.optional(),
    limit: z.number().int().min(1).max(50).default(10),
  }),
  async run(call, input) {
    const session = call.session;
    const actor = `agent:${call.agent}`;
    switch (input.action) {
      case 'begin': {
        if (input.summary === undefined) throw fail('invalid_input', 'begin needs summary.');
        const { batch: opened, closed } = await session.begin(input.summary);
        return {
          batchId: opened.id,
          summary: opened.summary,
          ...(closed ? { closedPrevious: { batchId: closed.id, summary: closed.summary, changes: closed.changes } } : {}),
        };
      }
      case 'end': {
        const closed = session.close();
        if (closed === null) throw fail('invalid_input', 'No batch is open. It may have closed after a quiet period; batch list shows it.');
        const full = await call.read<Batch>(path('batches', closed.id));
        return { closed: true, ...(await summarize(call, full)), undo: `batch undo with batchId ${closed.id} reverses all of it.` };
      }
      case 'list': {
        const open = session.current();
        const [all, device] = await Promise.all([call.read<Batch[]>('/batches', { limit: 200 }), session.device()]);
        const shown: Record<string, unknown>[] = [];
        // Yours means the same agent name from the same desktop: the same name on another desktop is another writer.
        const mine = all.filter((candidate) => candidate.actor === actor && candidate.device?.id === device.id);
        for (const entry of mine) {
          if (shown.length >= input.limit) break;
          const events = await batchEvents(call, entry.id);
          const operations = new Set(events.map((event) => event.opId)).size;
          // An automatic batch whose only change failed holds nothing.
          if (operations === 0 && entry.id !== open?.id) continue;
          shown.push({
            batchId: entry.id,
            summary: entry.summary,
            startedAt: entry.startedAt,
            operations,
            nodes: touchedNodeIds(events).length,
            ...(entry.undoneAt !== null ? { undoneAt: entry.undoneAt } : {}),
            ...(entry.id === open?.id ? { open: true } : {}),
          });
        }
        return { batches: shown };
      }
      case 'show': {
        if (input.batchId === undefined) throw fail('invalid_input', 'show needs batchId.');
        return summarize(call, await call.read<Batch>(path('batches', input.batchId)), 100);
      }
      case 'undo': {
        if (input.batchId === undefined) throw fail('invalid_input', 'undo needs batchId.');
        // The server decides: it refuses another writer's batch with forbidden, and one this agent may not see as not_found.
        const target = await call.read<Batch>(path('batches', input.batchId));
        const before = await summarize(call, target);
        let result: { reversed: number };
        try {
          result = await session.request<{ reversed: number }>('POST', path('batches', target.id, 'undo'), { body: {} });
        } catch (error) {
          if (error instanceof AtlasError && error.code === 'forbidden') throw fail('forbidden', await refusal(call, target, error.message));
          throw error;
        }
        session.forget(target.id);
        return { undone: true, batchId: target.id, summary: target.summary, reversedRowChanges: result.reversed, byOperation: before['byOperation'] };
      }
    }
  },
});

export const batchTools: Tool[] = [batch];
