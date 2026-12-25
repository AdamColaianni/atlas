import {
  areaKindSchema,
  areaStateSchema,
  itemTypeSchema,
  jsonObjectSchema,
  linkKindSchema,
  type DemoteAreaResult,
  type Link,
  type NodeView,
  type PromoteTopicResult,
  type Step,
} from '@atlas/core';
import { z } from 'zod';
import { path } from '../atlas.js';
import { compactLink, compactNode, compactStep, type Compact } from '../compact.js';
import { defineTool, fail, type Tool } from '../tool.js';
import { each, id, ids, nodeOf, placeText, placement, single } from './common.js';

/** Structure: create, edit, move, reshape, archive, steps, links. No tool here sets privacy. */

const title = z.string().trim().min(1).max(500);

const create = defineTool({
  name: 'create',
  description:
    'Creates an area, a topic in an area, or an item in a topic, with no thought behind it; for what the owner said, use capture. children adds topics to a new area or items to a new topic in the same call.',
  kind: 'write',
  input: z.object({
    kind: z.enum(['area', 'topic', 'item']),
    title,
    parentId: id.optional().describe('topic: its area; item: its topic'),
    areaKind: areaKindSchema.optional().describe('area only'),
    isProject: z.boolean().optional(),
    itemType: itemTypeSchema.optional().describe("item: its type; topic: new items' default type"),
    body: z.string().max(100_000).optional(),
    fields: jsonObjectSchema.optional(),
    children: z.array(title).max(100).optional(),
    place: placeText,
  }),
  async run(call, input) {
    const place = placement(input.place);
    let node: NodeView;
    if (input.kind === 'area') {
      node = await call.write<NodeView>('POST', '/areas', { title: input.title, areaKind: input.areaKind ?? 'area', body: input.body, place });
    } else if (input.kind === 'topic') {
      if (input.parentId === undefined) throw fail('invalid_input', 'A topic needs parentId: the area it goes in.');
      node = await call.write<NodeView>('POST', '/topics', {
        areaId: input.parentId,
        title: input.title,
        isProject: input.isProject,
        defaultType: input.itemType,
        body: input.body,
        place,
      });
    } else {
      if (input.parentId === undefined) throw fail('invalid_input', 'An item needs parentId: the topic it goes in.');
      node = await call.write<NodeView>('POST', '/items', {
        topicId: input.parentId,
        title: input.title,
        itemType: input.itemType,
        body: input.body,
        fields: input.fields,
        place,
      });
    }
    if (!input.children?.length) return { created: compactNode(node) };
    if (node.kind === 'item') throw fail('invalid_input', 'An item has steps, not children; use steps.');
    const children: Compact[] = [];
    for (const child of input.children) {
      const made =
        node.kind === 'area'
          ? await call.write<NodeView>('POST', '/topics', { areaId: node.id, title: child })
          : await call.write<NodeView>('POST', '/items', { topicId: node.id, title: child });
      children.push({ id: made.id, title: made.title });
    }
    return { created: compactNode(node), children };
  },
});

const edit = defineTool({
  name: 'edit',
  description:
    "Changes a node: title, body, fields (only the keys sent change; null deletes a key), an item's type (a new type drops the old fields; send the ones to keep), a topic's default type or project flag, an area's kind or state (current or reference). To archive an area, use archive.",
  kind: 'write',
  input: z.object({
    nodeId: id,
    title: title.optional(),
    body: z.string().max(100_000).nullable().optional(),
    fields: jsonObjectSchema.optional(),
    itemType: itemTypeSchema.optional(),
    defaultType: itemTypeSchema.nullable().optional(),
    isProject: z.boolean().optional(),
    areaKind: areaKindSchema.optional(),
    areaState: areaStateSchema.optional(),
  }),
  async run(call, input) {
    const nodeId = input.nodeId;
    let node: NodeView | null = null;
    if (input.title !== undefined) node = await call.write<NodeView>('PUT', path('nodes', nodeId, 'title'), { title: input.title });
    // The type route replaces fields whole, so fields go through the edit below, which changes them key by key.
    if (input.itemType !== undefined) node = await call.write<NodeView>('PUT', path('items', nodeId, 'type'), { itemType: input.itemType });
    if (input.body !== undefined || input.fields !== undefined || input.defaultType !== undefined || input.areaKind !== undefined) {
      node = await call.write<NodeView>('PATCH', path('nodes', nodeId), {
        body: input.body,
        fields: input.fields,
        defaultType: input.defaultType,
        areaKind: input.areaKind,
      });
    }
    if (input.isProject !== undefined) node = await call.write<NodeView>('PUT', path('topics', nodeId, 'project'), { isProject: input.isProject });
    if (input.areaState !== undefined) node = await call.write<NodeView>('PUT', path('areas', nodeId, 'state'), { areaState: input.areaState });
    if (node === null) throw fail('invalid_input', 'Nothing to change: give at least one field.');
    return { edited: compactNode(node) };
  },
});

const move = defineTool({
  name: 'move',
  description:
    'Moves nodes (an item to a topic, a topic to an area) and/or reorders them among siblings, up to 200 per call; each succeeds or fails alone. History, lists, and windows follow.',
  kind: 'write',
  input: z.object({
    moves: z.array(z.object({ nodeId: id, parentId: id.optional().describe('New parent; omit to only reorder'), place: placeText })).min(1).max(200),
  }),
  async run(call, input) {
    const report = await each(
      input.moves,
      async (entry) => {
        const place = placement(entry.place);
        if (entry.parentId !== undefined) {
          return { moved: compactNode(await call.write<NodeView>('POST', path('nodes', entry.nodeId, 'move'), { parentId: entry.parentId, place })) };
        }
        if (place === undefined) throw fail('invalid_input', 'Give parentId to move, or place to reorder.');
        return { reordered: compactNode(await call.write<NodeView>('POST', path('nodes', entry.nodeId, 'reorder'), { place })) };
      },
      (entry) => ({ nodeId: entry.nodeId }),
    );
    return input.moves.length === 1 ? single(report) : report;
  },
});

const reshape = defineTool({
  name: 'reshape',
  description:
    'promote: item→topic (steps become items), or topic→area (its items move, unchanged, into a new topic "General" in the new area). demote: topic→item in targetId (its items become steps) or area→topic in targetId. merge: nodeId into targetId, a duplicate of the same level; thoughts, repeats, and list entries move to the survivor.',
  kind: 'write',
  input: z.object({
    action: z.enum(['promote', 'demote', 'merge']),
    nodeId: id,
    targetId: id.optional(),
    itemType: itemTypeSchema.optional().describe('demote to item: its type'),
    areaKind: areaKindSchema.optional().describe('promote to area: its kind'),
  }),
  async run(call, input) {
    if (input.action === 'merge') {
      if (input.targetId === undefined) throw fail('invalid_input', 'merge needs targetId: the node that stays.');
      return { survivor: compactNode(await call.write<NodeView>('POST', path('nodes', input.nodeId, 'merge'), { survivorId: input.targetId })) };
    }
    const node = await nodeOf(call, input.nodeId);
    if (input.action === 'promote') {
      if (node.kind === 'item') return { topic: compactNode(await call.write<NodeView>('POST', path('items', node.id, 'promote'), {})) };
      if (node.kind === 'topic') {
        const result = await call.write<PromoteTopicResult>('POST', path('topics', node.id, 'promote'), { areaKind: input.areaKind });
        const moved = result.movedToGeneral.length;
        return {
          area: compactNode(result.area),
          general: result.generalTopic === null ? null : { id: result.generalTopic.id, title: result.generalTopic.title },
          itemsMoved: moved,
          note:
            result.generalTopic === null
              ? 'The topic held no items, so the new area has no topics.'
              : `All ${moved} item${moved === 1 ? '' : 's'} moved, unchanged, into "${result.generalTopic.title}", the new area's only topic.`,
        };
      }
      throw fail('invalid_input', 'An area is the top level; it cannot be promoted.');
    }
    if (node.kind === 'topic') {
      return { item: compactNode(await call.write<NodeView>('POST', path('topics', node.id, 'demote'), { intoTopicId: input.targetId, itemType: input.itemType })) };
    }
    if (node.kind === 'area') {
      const result = await call.write<DemoteAreaResult>('POST', path('areas', node.id, 'demote'), { intoAreaId: input.targetId });
      return {
        topic: compactNode(result.topic),
        ...(result.mergedTopicId !== null ? { mergedTopicId: result.mergedTopicId } : {}),
        ...(result.becameItems.length > 0 ? { topicsBecameItems: result.becameItems.length } : {}),
        ...(result.listsRepinned > 0 ? { listsRepinned: result.listsRepinned } : {}),
      };
    }
    throw fail('invalid_input', 'An item is the bottom level; to fold it into another item, merge it or capture it as a step.');
  },
});

const archive = defineTool({
  name: 'archive',
  description:
    'Archives nodes, areas included: out of daily view, still in place, search, and history. Nothing is deleted. restore brings them back; an area keeps its state (current or reference).',
  kind: 'write',
  input: z.object({ nodeIds: ids(), restore: z.boolean().default(false) }),
  async run(call, input) {
    const report = await each(
      input.nodeIds,
      async (nodeId) => ({ node: compactNode(await call.write<NodeView>('POST', path('nodes', nodeId, input.restore ? 'restore' : 'archive'), {})) }),
      (nodeId) => ({ nodeId }),
    );
    return input.nodeIds.length === 1 ? single(report) : report;
  },
});

const steps = defineTool({
  name: 'steps',
  description: "An item's checklist: add lines, tick, untick, or remove steps (ids from get_node). Steps are part of the item, not a level.",
  kind: 'write',
  input: z.object({
    itemId: id.optional().describe('Needed to add'),
    add: z.array(title).max(100).optional(),
    tick: z.array(id).max(100).optional(),
    untick: z.array(id).max(100).optional(),
    remove: z.array(id).max(100).optional(),
  }),
  async run(call, input) {
    const out: Compact[] = [];
    if (input.add?.length) {
      if (input.itemId === undefined) throw fail('invalid_input', 'Give itemId to add steps.');
      for (const line of input.add) out.push({ added: compactStep(await call.write<Step>('POST', path('items', input.itemId, 'steps'), { title: line })) });
    }
    for (const stepId of input.tick ?? []) out.push({ ticked: compactStep(await call.write<Step>('POST', path('steps', stepId, 'tick'), { done: true })) });
    for (const stepId of input.untick ?? []) out.push({ unticked: compactStep(await call.write<Step>('POST', path('steps', stepId, 'tick'), { done: false })) });
    for (const stepId of input.remove ?? []) {
      await call.write('DELETE', path('steps', stepId));
      out.push({ removed: stepId });
    }
    if (out.length === 0) throw fail('invalid_input', 'Nothing to do: give add, tick, untick, or remove.');
    return { steps: out };
  },
});

const link = defineTool({
  name: 'link',
  description:
    'add: points nodeId at a url, folder, repo, thread (to is text) or a node/person (to is its id). related: links nodeId and to both ways. remove: deletes linkId.',
  kind: 'write',
  input: z.object({
    action: z.enum(['add', 'related', 'remove']),
    nodeId: id.optional(),
    kind: linkKindSchema.optional().describe('add only; default url'),
    to: z.string().trim().min(1).max(4000).optional(),
    label: z.string().max(200).optional(),
    linkId: id.optional(),
  }),
  async run(call, input) {
    if (input.action === 'remove') {
      if (input.linkId === undefined) throw fail('invalid_input', 'remove needs linkId (from get_node).');
      await call.write('DELETE', path('links', input.linkId));
      return { removed: input.linkId };
    }
    if (input.nodeId === undefined || input.to === undefined) throw fail('invalid_input', `${input.action} needs nodeId and to.`);
    if (input.action === 'related') {
      const made = await call.write<Link[]>('POST', path('nodes', input.nodeId, 'related'), { otherId: input.to });
      return { links: made.map(compactLink) };
    }
    const made = await call.write<Link>('POST', path('nodes', input.nodeId, 'links'), { toKind: input.kind ?? 'url', toRef: input.to, label: input.label });
    return { link: compactLink(made) };
  },
});

export const structureTools: Tool[] = [create, edit, move, reshape, archive, steps, link];
