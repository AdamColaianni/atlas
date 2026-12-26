import * as core from '@atlas/core';
import { z } from 'zod';
import { bare, refs, route, type RouteDef } from './types.js';

/** Areas, topics, items, and what applies to a node of any level. */

const areaRef = z.object({ areaId: core.idSchema });
const nodeEvents = z.object({ nodeId: core.idSchema, limit: z.number().int().optional() });
/**
 * What `POST /trash/empty` takes: the core input, with at least one list.
 * Core empties the whole trash when it is given none, which over HTTP would
 * delete what the caller was never shown.
 */
const emptyTrashInput = core.emptyTrashInputSchema.refine(
  (input) => input.nodeIds !== undefined || input.stepIds !== undefined || input.thoughtIds !== undefined,
  'Name what to delete for good: nodeIds, stepIds, or thoughtIds.',
);
const node = { params: { id: 'nodeId' }, refs: refs({ nodes: ['nodeId'] }) } as const;

export const treeRoutes: readonly RouteDef[] = [
  // ------------------------------------------------------------------ areas
  bare('GET', '/areas', {
    group: 'areas',
    op: 'listAreas',
    summary: 'Every area in order, with counts.',
    run: (c) => core.listAreas(c.db, c.read),
  }),
  route('POST', '/areas', {
    group: 'areas',
    op: 'createArea',
    summary: 'Create an area.',
    input: core.createAreaInputSchema,
    run: (c, i) => core.createArea(c.db, c.ctx, i),
  }),
  route('GET', '/areas/:id/tree', {
    group: 'areas',
    op: 'getAreaTree',
    summary: 'One area with its topics and their items, and the links of the area and of each topic.',
    input: areaRef,
    params: { id: 'areaId' },
    run: (c, i) => core.getAreaTree(c.db, i.areaId, c.read),
  }),
  route('PUT', '/areas/:id/state', {
    group: 'areas',
    op: 'setAreaState',
    summary: 'Move an area between current and reference.',
    input: core.setAreaStateInputSchema,
    params: { id: 'areaId' },
    refs: refs({ nodes: ['areaId'] }),
    run: (c, i) => core.setAreaState(c.db, c.ctx, i),
  }),
  route('POST', '/areas/:id/demote', {
    group: 'areas',
    op: 'demoteArea',
    summary: 'Turn an area into a topic of another area.',
    input: core.demoteAreaInputSchema,
    params: { id: 'areaId' },
    refs: refs({ nodes: ['areaId', 'intoAreaId'] }),
    run: (c, i) => core.demoteArea(c.db, c.ctx, i),
  }),

  // ----------------------------------------------------------------- topics
  route('POST', '/topics', {
    group: 'topics',
    op: 'createTopic',
    summary: 'Create a topic in an area.',
    input: core.createTopicInputSchema,
    refs: refs({ nodes: ['areaId'] }),
    run: (c, i) => core.createTopic(c.db, c.ctx, i),
  }),
  route('PUT', '/topics/:id/project', {
    group: 'topics',
    op: 'setProject',
    summary: 'Make a topic a project, or stop it being one.',
    input: core.setProjectInputSchema,
    params: { id: 'topicId' },
    refs: refs({ nodes: ['topicId'] }),
    run: (c, i) => core.setProject(c.db, c.ctx, i),
  }),
  route('POST', '/topics/:id/promote', {
    group: 'topics',
    op: 'promoteTopic',
    summary: 'Turn a topic into an area.',
    input: core.promoteTopicInputSchema,
    params: { id: 'topicId' },
    refs: refs({ nodes: ['topicId'] }),
    run: (c, i) => core.promoteTopic(c.db, c.ctx, i),
  }),
  route('POST', '/topics/:id/demote', {
    group: 'topics',
    op: 'demoteTopic',
    summary: 'Turn an empty topic into an item. Refused while it holds any item.',
    input: core.demoteTopicInputSchema,
    params: { id: 'topicId' },
    refs: refs({ nodes: ['topicId', 'intoTopicId'] }),
    run: (c, i) => core.demoteTopic(c.db, c.ctx, i),
  }),

  // ------------------------------------------------------------------ items
  route('GET', '/items', {
    group: 'items',
    op: 'listByType',
    summary: 'Every item of one type, across the whole tree.',
    input: core.listByTypeInputSchema,
    query: { type: { kind: 'string', as: 'itemType' }, includeArchived: 'bool', includeDone: 'bool' },
    run: (c, i) => core.listByType(c.db, i, c.read),
  }),
  route('POST', '/items', {
    group: 'items',
    op: 'createItem',
    summary: 'Create an item in a topic.',
    input: core.createItemInputSchema,
    refs: refs({ nodes: ['topicId'] }),
    run: (c, i) => core.createItem(c.db, c.ctx, i),
  }),
  route('PUT', '/items/:id/type', {
    group: 'items',
    op: 'changeItemType',
    summary: "Change an item's type.",
    input: core.changeItemTypeInputSchema,
    params: { id: 'itemId' },
    refs: refs({ nodes: ['itemId'] }),
    run: (c, i) => core.changeItemType(c.db, c.ctx, i),
  }),
  route('POST', '/items/:id/promote', {
    group: 'items',
    op: 'promoteItem',
    summary: 'Turn an item into a topic; any steps it was given before become items.',
    input: core.promoteItemInputSchema,
    params: { id: 'itemId' },
    refs: refs({ nodes: ['itemId'] }),
    run: (c, i) => core.promoteItem(c.db, c.ctx, i),
  }),
  route('POST', '/items/:id/again', {
    group: 'items',
    op: 'doAgain',
    summary: 'Do a finished item again: a new open occurrence linked to it.',
    input: core.doAgainInputSchema,
    params: { id: 'nodeId' },
    refs: refs({ nodes: ['nodeId'], thoughts: ['thoughtId'] }),
    run: (c, i) => core.doAgain(c.db, c.ctx, i),
  }),
  route('POST', '/items/:id/routine-log', {
    group: 'items',
    op: 'logRoutine',
    summary: 'Record that a routine was done once, and move the date it is next due on by its rhythm.',
    input: core.logRoutineInputSchema,
    params: { id: 'itemId' },
    refs: refs({ nodes: ['itemId'] }),
    run: (c, i) => core.logRoutine(c.db, c.ctx, i),
  }),

  // ------------------------------------------------------------------ nodes
  route('GET', '/nodes/:id', {
    group: 'nodes',
    op: 'getNode',
    summary: 'One node with its thoughts, steps, links both ways, lists, routine log, what was merged into it, and history.',
    input: core.nodeIdInputSchema,
    params: { id: 'nodeId' },
    run: (c, i) => core.getNode(c.db, i.nodeId, c.read),
  }),
  route('POST', '/nodes/lookup', {
    group: 'nodes',
    op: 'getNodes',
    summary: 'Several nodes by id, as a map from each id asked for to its node. Merged ids lead to the survivor; missing, hidden, and trashed ids are left out.',
    input: core.getNodesInputSchema,
    // No privacy check on the ids: hidden ones are left out of the answer, just like missing ones.
    run: (c, i) => core.getNodes(c.db, i, c.read),
  }),
  route('PATCH', '/nodes/:id', {
    group: 'nodes',
    op: 'editNode',
    summary: "Edit a node's body, fields, default type, area kind, or privacy.",
    input: core.editNodeInputSchema,
    ...node,
    run: (c, i) => core.editNode(c.db, c.ctx, i),
  }),
  route('PUT', '/nodes/:id/title', {
    group: 'nodes',
    op: 'renameNode',
    summary: 'Rename a node.',
    input: core.renameNodeInputSchema,
    ...node,
    run: (c, i) => core.renameNode(c.db, c.ctx, i),
  }),
  route('POST', '/nodes/:id/move', {
    group: 'nodes',
    op: 'moveNode',
    summary: 'Move an item to another topic, or a topic to another area.',
    input: core.moveNodeInputSchema,
    params: { id: 'nodeId' },
    refs: refs({ nodes: ['nodeId', 'parentId'] }),
    run: (c, i) => core.moveNode(c.db, c.ctx, i),
  }),
  route('POST', '/nodes/:id/reorder', {
    group: 'nodes',
    op: 'reorderNode',
    summary: 'Change a node\'s place among its siblings.',
    input: core.reorderNodeInputSchema,
    ...node,
    run: (c, i) => core.reorderNode(c.db, c.ctx, i),
  }),
  route('POST', '/nodes/:id/merge', {
    group: 'nodes',
    op: 'mergeNodes',
    summary: 'Merge this node into another of the same level. This node goes away and its id redirects.',
    input: core.mergeNodesInputSchema,
    params: { id: 'loserId' },
    refs: refs({ nodes: ['loserId', 'survivorId'] }),
    run: (c, i) => core.mergeNodes(c.db, c.ctx, i),
  }),
  route('POST', '/nodes/:id/archive', {
    group: 'nodes',
    op: 'archiveNode',
    summary: 'Archive a node. It stays where it lives.',
    input: core.nodeIdInputSchema,
    ...node,
    run: (c, i) => core.archiveNode(c.db, c.ctx, i),
  }),
  route('POST', '/nodes/:id/restore', {
    group: 'nodes',
    op: 'restoreNode',
    summary: 'Take a node out of the trash, or else out of the archive.',
    input: core.restoreNodeInputSchema,
    ...node,
    run: (c, i) => core.restoreNode(c.db, c.ctx, i),
  }),
  route('POST', '/nodes/:id/trash', {
    group: 'nodes',
    op: 'trashNode',
    summary: 'Move a node to the trash.',
    input: core.nodeIdInputSchema,
    ...node,
    run: (c, i) => core.trashNode(c.db, c.ctx, i),
  }),
  route('GET', '/nodes/:id/events', {
    group: 'nodes',
    op: 'listVisibleEventsForNode',
    summary: 'The history of one node, oldest first, without changes the reader may not see.',
    input: nodeEvents,
    params: { id: 'nodeId' },
    query: { limit: 'int' },
    refs: refs({ nodes: ['nodeId'] }),
    run: (c, i) => core.listVisibleEventsForNode(c.db, i.nodeId, i.limit === undefined ? {} : { limit: i.limit }, c.read),
  }),

  // ------------------------------------------------------------------ doing
  route('POST', '/nodes/:id/done', {
    group: 'doing',
    op: 'markDone',
    summary: 'Finish a task or a project topic.',
    input: core.markDoneInputSchema,
    ...node,
    run: (c, i) => core.markDone(c.db, c.ctx, i),
  }),
  route('POST', '/nodes/:id/reopen', {
    group: 'doing',
    op: 'reopen',
    summary: 'Back to open, from done or from waiting.',
    input: core.reopenInputSchema,
    ...node,
    run: (c, i) => core.reopen(c.db, c.ctx, i),
  }),
  route('POST', '/nodes/:id/waiting', {
    group: 'doing',
    op: 'setWaiting',
    summary: 'Mark something to do as waiting on a person or an event.',
    input: core.setWaitingInputSchema,
    ...node,
    run: (c, i) => core.setWaiting(c.db, c.ctx, i),
  }),
  bare('GET', '/waiting', {
    group: 'doing',
    op: 'listWaiting',
    summary: 'Everything current that is waiting on a person or an event, longest waiting first.',
    run: (c) => core.listWaiting(c.db, c.read),
  }),

  // ------------------------------------------------------------------ links
  route('POST', '/nodes/:id/links', {
    group: 'links',
    op: 'addLink',
    summary: 'Link a node to another node, a URL, a folder, a repo, a person, or a thread.',
    input: core.addLinkInputSchema,
    params: { id: 'fromNode' },
    refs: (i) => ({
      nodes: [i['fromNode'], ...(i['toKind'] === 'node' || i['toKind'] === 'person' ? [i['toRef']] : [])].filter(
        (id): id is string => typeof id === 'string',
      ),
    }),
    run: (c, i) => core.addLink(c.db, c.ctx, i),
  }),
  route('POST', '/nodes/:id/related', {
    group: 'links',
    op: 'linkRelated',
    summary: 'Link two nodes as related, in both directions.',
    input: core.linkRelatedInputSchema,
    params: { id: 'nodeId' },
    refs: refs({ nodes: ['nodeId', 'otherId'] }),
    run: (c, i) => core.linkRelated(c.db, c.ctx, i),
  }),
  route('DELETE', '/links/:id', {
    group: 'links',
    op: 'removeLink',
    summary: 'Remove a link.',
    input: core.removeLinkInputSchema,
    params: { id: 'linkId' },
    refs: refs({ links: ['linkId'] }),
    run: (c, i) => core.removeLink(c.db, c.ctx, i),
  }),

  // ------------------------------------------------------------------ trash
  bare('GET', '/trash', {
    group: 'trash',
    op: 'listTrash',
    summary: 'The areas, topics, and items in the trash.',
    run: (c) => core.listTrash(c.db, c.read),
  }),
  bare('GET', '/trash/thoughts', {
    group: 'trash',
    op: 'listTrashedThoughts',
    summary: 'The thoughts in the trash themselves, most recently trashed first, each with when it was put there. One filed under a trashed node goes with the node and is not listed.',
    run: (c) => core.listTrashedThoughts(c.db, c.read),
  }),
  route('POST', '/trash/empty', {
    group: 'trash',
    op: 'emptyTrash',
    summary:
      'Remove what is named, and is still in the trash, for good: nodes with everything under them, steps, and thoughts. At least one of the three lists is needed; a request with none is refused and deletes nothing. The one operation that deletes. Not open to agents.',
    input: emptyTrashInput,
    userOnly: true,
    run: (c, i) => core.emptyTrash(c.db, c.ctx, i),
  }),
];
