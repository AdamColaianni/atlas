import { listRuleSchema, type List, type ListView } from '@atlas/core';
import { z } from 'zod';
import { path } from '../atlas.js';
import { compactList, compactNode, page } from '../compact.js';
import { defineTool, fail, type Tool } from '../tool.js';
import { each, id, single } from './common.js';

const lists = defineTool({
  name: 'lists',
  description:
    'Without listId: every list (Do next, one per period, manual, rule). With listId: its entries, each left, finished, or archived; a period list includes items inherited from a project topic.',
  kind: 'read',
  input: z.object({
    listId: id.optional(),
    bucket: z.enum(['left', 'finished', 'archived']).optional(),
    includeArchived: z.boolean().default(false),
    limit: z.number().int().min(1).max(200).default(50),
    offset: z.number().int().min(0).default(0),
  }),
  async run(call, input) {
    if (input.listId === undefined) {
      const all = await call.read<List[]>('/lists', input.includeArchived ? { includeArchived: true } : undefined);
      return { lists: all.map(compactList) };
    }
    const view = await call.read<ListView>(path('lists', input.listId));
    const entries = input.bucket === undefined ? view.entries : view.entries.filter((entry) => entry.bucket === input.bucket);
    const cut = page(entries, input.limit, `Call again with offset ${input.offset + input.limit}.`, input.offset);
    const count = (bucket: string): number => view.entries.filter((entry) => entry.bucket === bucket).length;
    return {
      list: compactList(view.list),
      counts: { left: count('left'), finished: count('finished'), archived: count('archived') },
      entries: {
        ...cut,
        items: cut.items.map((entry) => ({
          ...compactNode(entry.node),
          bucket: entry.bucket,
          ...(entry.inherited ? { inherited: true, inheritedFrom: entry.inheritedFrom } : {}),
          ...(entry.note !== null ? { note: entry.note } : {}),
          ...(entry.progress ? { progress: `${entry.progress.done}/${entry.progress.total}` } : {}),
        })),
      },
    };
  },
});

const listEdit = defineTool({
  name: 'list_edit',
  description:
    'create: a manual list (start it with nodeIds) or, with rule, a list that gathers matching items by itself. add/remove: nodeIds on a manual list. rename, archive, restore.',
  kind: 'write',
  input: z.object({
    action: z.enum(['create', 'add', 'remove', 'rename', 'archive', 'restore']),
    listId: id.optional(),
    title: z.string().trim().min(1).max(500).optional(),
    nodeIds: z.array(id).max(200).optional(),
    rule: listRuleSchema.optional(),
    areaId: id.optional().describe('create: pin the list inside an area'),
  }),
  async run(call, input) {
    if (input.action === 'create') {
      if (input.title === undefined) throw fail('invalid_input', 'create needs title.');
      const made = await call.write<List>('POST', '/lists', {
        title: input.title,
        kind: input.rule ? 'rule' : 'manual',
        rule: input.rule,
        areaId: input.areaId,
        ...(input.rule ? {} : { nodeIds: input.nodeIds ?? [] }),
      });
      return { list: compactList(made) };
    }
    const listId = input.listId;
    if (listId === undefined) throw fail('invalid_input', `${input.action} needs listId.`);
    if (input.action === 'rename') {
      if (input.title === undefined) throw fail('invalid_input', 'rename needs title.');
      return { list: compactList(await call.write<List>('PUT', path('lists', listId, 'title'), { title: input.title })) };
    }
    if (input.action === 'archive' || input.action === 'restore') {
      return { list: compactList(await call.write<List>('POST', path('lists', listId, input.action), {})) };
    }
    if (!input.nodeIds?.length) throw fail('invalid_input', `${input.action} needs nodeIds.`);
    const report = await each(
      input.nodeIds,
      async (nodeId) => {
        if (input.action === 'add') await call.write('POST', path('lists', listId, 'entries'), { nodeId });
        else await call.write('DELETE', path('lists', listId, 'entries', nodeId));
        return { [input.action === 'add' ? 'added' : 'removed']: true };
      },
      (nodeId) => ({ nodeId }),
    );
    return input.nodeIds.length === 1 ? single(report) : report;
  },
});

export const listTools: Tool[] = [lists, listEdit];
