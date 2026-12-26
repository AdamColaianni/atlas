import * as core from '@atlas/core';
import { z } from 'zod';
import { bare, refs, route, type Input, type RouteDef } from './types.js';

/** Thoughts: capture, the Inbox, matching, and the ways a thought is resolved. */

const thought = { params: { id: 'thoughtId' } } as const;

/**
 * What a capture request may send. The device a thought was captured on is
 * not among it: it is always the device whose token the request carries.
 */
const captureInput = core.captureThoughtInputSchema.omit({ device: true });

/**
 * The text of a thought placed inside a node goes to the node's notes. Core
 * keeps another way, as a checklist step, for replaying what was made before
 * steps were withdrawn; it cannot be asked for here.
 */
const partInput = core.resolveAsPartInputSchema.omit({ title: true }).extend({ as: z.literal('note').default('note') });

/** Where a new node goes, when a thought is resolved as new. */
function newNodeParents(input: Input): string[] {
  const target = input['as'];
  if (typeof target !== 'object' || target === null) return [];
  const { topicId, areaId } = target as { topicId?: unknown; areaId?: unknown };
  return [topicId, areaId].filter((id): id is string => typeof id === 'string');
}

export const captureRoutes: readonly RouteDef[] = [
  route('POST', '/thoughts', {
    group: 'thoughts',
    op: 'captureThought',
    summary: 'Capture a thought as typed. Returns it with the nodes it may repeat.',
    input: captureInput,
    run: (c, i) => core.captureThought(c.db, c.ctx, { ...i, device: c.device.name }),
  }),
  bare('GET', '/inbox', {
    group: 'thoughts',
    op: 'listInbox',
    summary: 'Thoughts waiting to be resolved, oldest first.',
    run: (c) => core.listInbox(c.db, c.read),
  }),
  route('GET', '/inbox/matches', {
    group: 'thoughts',
    op: 'findInboxMatches',
    summary:
      "The closest match of each thought in the Inbox, in the Inbox's order: `{ thoughtId, closest }`, with `closest` null when nothing matches. At most 200 thoughts a call; `offset` reaches the rest.",
    input: core.findInboxMatchesInputSchema,
    query: { offset: 'int', limit: 'int' },
    run: (c, i) => core.findInboxMatches(c.db, i, c.read),
  }),
  route('POST', '/matches', {
    group: 'thoughts',
    op: 'findMatches',
    summary: 'Find the nodes a piece of text, or a stored thought, may repeat, without capturing it.',
    input: core.findMatchesInputSchema,
    refs: refs({ thoughts: ['thoughtId'], nodes: ['excludeNodeIds'] }),
    run: (c, i) => core.findMatches(c.db, i, c.read),
  }),
  route('GET', '/thoughts/:id', {
    group: 'thoughts',
    op: 'getThought',
    summary: 'One thought.',
    input: core.thoughtIdInputSchema,
    ...thought,
    run: (c, i) => core.getThought(c.db, i.thoughtId, c.read),
  }),
  route('PATCH', '/thoughts/:id', {
    group: 'thoughts',
    op: 'editThought',
    summary: "Change a thought's wording. The earlier wording stays in history.",
    input: core.editThoughtInputSchema,
    ...thought,
    refs: refs({ thoughts: ['thoughtId'] }),
    run: (c, i) => core.editThought(c.db, c.ctx, i),
  }),
  route('PUT', '/thoughts/:id/privacy', {
    group: 'thoughts',
    op: 'setThoughtPrivacy',
    summary: "Set a thought's own privacy. Null takes its node's. Only a user may.",
    input: core.setThoughtPrivacyInputSchema,
    ...thought,
    refs: refs({ thoughts: ['thoughtId'] }),
    run: (c, i) => core.setThoughtPrivacy(c.db, c.ctx, i),
  }),
  route('POST', '/thoughts/:id/resolve/same', {
    group: 'thoughts',
    op: 'resolveAsSame',
    summary: 'The thought repeats an existing node: attach it and count the repeat.',
    input: core.resolveAsSameInputSchema,
    ...thought,
    refs: refs({ thoughts: ['thoughtId'], nodes: ['nodeId'] }),
    run: (c, i) => core.resolveAsSame(c.db, c.ctx, i),
  }),
  route('POST', '/thoughts/:id/resolve/part', {
    group: 'thoughts',
    op: 'resolveAsPart',
    summary: "The thought belongs inside an existing node: its text is added to the node's notes.",
    input: partInput,
    ...thought,
    refs: refs({ thoughts: ['thoughtId'], nodes: ['nodeId'] }),
    run: (c, i) => core.resolveAsPart(c.db, c.ctx, i),
  }),
  route('POST', '/thoughts/:id/resolve/related', {
    group: 'thoughts',
    op: 'resolveAsRelated',
    summary: 'The thought is its own item, related to an existing node.',
    input: core.resolveAsRelatedInputSchema,
    ...thought,
    refs: refs({ thoughts: ['thoughtId'], nodes: ['relatedNodeId', 'topicId'] }),
    run: (c, i) => core.resolveAsRelated(c.db, c.ctx, i),
  }),
  route('POST', '/thoughts/:id/resolve/new', {
    group: 'thoughts',
    op: 'resolveAsNew',
    summary: 'The thought is something new: an item, a topic, or an area.',
    input: core.resolveAsNewInputSchema,
    ...thought,
    refs: (i) => ({ ...refs({ thoughts: ['thoughtId'] })(i), nodes: newNodeParents(i) }),
    run: (c, i) => core.resolveAsNew(c.db, c.ctx, i),
  }),
  route('POST', '/thoughts/:id/trash', {
    group: 'thoughts',
    op: 'trashThought',
    summary: 'Move a thought from the Inbox to the trash. Returning it to the Inbox restores it.',
    input: core.thoughtIdInputSchema,
    ...thought,
    refs: refs({ thoughts: ['thoughtId'] }),
    run: (c, i) => core.trashThought(c.db, c.ctx, i),
  }),
  route('POST', '/thoughts/:id/return', {
    group: 'thoughts',
    op: 'returnThoughtToInbox',
    summary: 'Put a resolved or trashed thought back in the Inbox.',
    input: core.thoughtIdInputSchema,
    ...thought,
    refs: refs({ thoughts: ['thoughtId'] }),
    run: (c, i) => core.returnThoughtToInbox(c.db, c.ctx, i),
  }),
  // Scrubbing removes text from the log for good, so it is the user's alone, like emptying the trash.
  route('GET', '/thoughts/:id/scrub-targets', {
    group: 'thoughts',
    op: 'findScrubTargets',
    summary: "The node titles, node bodies, and step titles that also hold a thought's text, to choose from before scrubbing. The user only.",
    input: core.findScrubTargetsInputSchema,
    ...thought,
    userOnly: true,
    run: (c, i) => core.findScrubTargets(c.db, i, c.read),
  }),
  route('POST', '/thoughts/:id/scrub', {
    group: 'thoughts',
    op: 'scrubThought',
    summary:
      "Scrub a thought: its text, and the places chosen in `also`, become a scrubbed mark, here and in every stored event. Cannot be undone. The user only.",
    input: core.scrubThoughtInputSchema,
    ...thought,
    userOnly: true,
    run: (c, i) => core.scrubThought(c.db, c.ctx, i),
  }),
];
