import { areaKindSchema, itemTypeSchema, type MatchCandidate, type NodeView, type Thought } from '@atlas/core';
import { z } from 'zod';
import { path } from '../atlas.js';
import { clip, compactMatch, compactNode, compactStep, page, type Compact } from '../compact.js';
import type { Call } from '../session.js';
import { defineTool, fail, type Tool } from '../tool.js';
import { each, id, single } from './common.js';

/**
 * Where a thought goes, flattened so the schema stays small. The server
 * checks every rule; this only picks the route and assembles its body.
 */
const placeFields = {
  how: z.enum(['same', 'part', 'related', 'new', 'archive', 'inbox']),
  nodeId: id.optional().describe('same/part/related: the existing node'),
  parentId: id.optional().describe("new item: its topic; new topic: its area; related: the new item's topic (default: the node's)"),
  as: z.enum(['item', 'topic', 'area', 'step', 'note']).optional().describe('new: item (default), topic, area; part: step (default), note'),
  title: z.string().trim().min(1).max(500).optional().describe("Default: the thought's first line"),
  itemType: itemTypeSchema.optional(),
  areaKind: areaKindSchema.optional().describe('Needed for a new area'),
  isProject: z.boolean().optional(),
  doAgain: z.boolean().optional().describe('same, node finished: open a new occurrence'),
};
const placeSchema = z.object(placeFields);
type Place = z.output<typeof placeSchema>;

const PLACE_HELP =
  'same: repeats nodeId (counts a repeat). part: inside nodeId as a step or note. related: new item linked to nodeId. ' +
  'new: a new item in parentId (a topic), topic in parentId (an area), or area. archive: keep out of sight. inbox: send a placed thought back.';

function need(value: string | undefined, what: string): string {
  if (value === undefined) throw fail('invalid_input', `Give ${what}.`);
  return value;
}

/** Resolves one thought. */
export async function resolve(call: Call, thoughtId: string, place: Place): Promise<Compact> {
  const thought = (...rest: string[]): string => path('thoughts', thoughtId, ...rest);
  switch (place.how) {
    case 'same': {
      const nodeId = need(place.nodeId, 'nodeId: the node this thought repeats');
      const result = await call.write<{ node: NodeView; wasDone: boolean }>('POST', thought('resolve', 'same'), { nodeId });
      if (result.wasDone && place.doAgain) {
        const again = await call.write<{ node: NodeView }>('POST', path('items', result.node.id, 'again'), {});
        return { resolved: 'same', node: compactNode(result.node), doneAgainAs: compactNode(again.node) };
      }
      return { resolved: 'same', node: compactNode(result.node), ...(result.wasDone ? { note: 'Already finished; repeat counted. doAgain opens a new occurrence.' } : {}) };
    }
    case 'part': {
      if (place.as !== undefined && place.as !== 'step' && place.as !== 'note') throw fail('invalid_input', 'part takes as: step or note.');
      const result = await call.write<{ node: NodeView; step: Parameters<typeof compactStep>[0] | null }>('POST', thought('resolve', 'part'), {
        nodeId: need(place.nodeId, 'nodeId: the node it belongs inside'),
        as: place.as ?? 'step',
        title: place.title,
      });
      return { resolved: 'part', node: compactNode(result.node), ...(result.step ? { step: compactStep(result.step) } : {}) };
    }
    case 'related': {
      const result = await call.write<{ node: NodeView }>('POST', thought('resolve', 'related'), {
        relatedNodeId: need(place.nodeId, 'nodeId: the node it relates to'),
        topicId: place.parentId,
        title: place.title,
        itemType: place.itemType,
      });
      return { resolved: 'related', node: compactNode(result.node) };
    }
    case 'new': {
      const kind = place.as ?? 'item';
      const as =
        kind === 'item'
          ? { kind, topicId: need(place.parentId, 'parentId: the topic for the new item'), title: place.title, itemType: place.itemType }
          : kind === 'topic'
            ? { kind, areaId: need(place.parentId, 'parentId: the area for the new topic'), title: place.title, isProject: place.isProject, defaultType: place.itemType }
            : kind === 'area'
              ? { kind, title: place.title, areaKind: place.areaKind ?? 'area' }
              : null;
      if (as === null) throw fail('invalid_input', 'new takes as: item, topic, or area.');
      const result = await call.write<{ node: NodeView }>('POST', thought('resolve', 'new'), { as });
      return { resolved: 'new', node: compactNode(result.node) };
    }
    case 'archive':
      await call.write('POST', thought('archive'), {});
      return { resolved: 'archived' };
    case 'inbox':
      await call.write('POST', thought('return'), {});
      return { resolved: 'inbox' };
  }
}

const inbox = defineTool({
  name: 'inbox',
  description: 'Unplaced thoughts, oldest first. matches adds the likely existing nodes for each, which you want before sorting.',
  kind: 'read',
  input: z.object({
    limit: z.number().int().min(1).max(100).default(30),
    offset: z.number().int().min(0).default(0),
    matches: z.boolean().default(false),
  }),
  async run(call, input) {
    const all = await call.read<Thought[]>('/inbox');
    const cut = page(all, input.limit, `Call again with offset ${input.offset + input.limit}.`, input.offset);
    const items = await Promise.all(
      cut.items.map(async (thought) => ({
        id: thought.id,
        text: clip(thought.text, 2000),
        capturedAt: thought.capturedAt,
        ...(input.matches ? { matches: (await call.ask<MatchCandidate[]>('/matches', { thoughtId: thought.id, limit: 3 })).map(compactMatch) } : {}),
      })),
    );
    return { ...cut, items };
  },
});

const match = defineTool({
  name: 'match',
  description: 'Existing nodes a text may repeat, best first, with a reason. Atlas matches wording only; pass ids you judge to mean the same in alsoConsider.',
  kind: 'read',
  input: z.object({
    text: z.string().min(1).max(100_000),
    limit: z.number().int().min(1).max(20).default(5),
    alsoConsider: z.array(id).max(50).optional(),
  }),
  async run(call, input) {
    const found = await call.ask<MatchCandidate[]>('/matches', {
      text: input.text,
      limit: input.limit,
      extraCandidates: (input.alsoConsider ?? []).map((nodeId) => ({ nodeId })),
    });
    return { matches: found.map(compactMatch) };
  },
});

const capture = defineTool({
  name: 'capture',
  description:
    "Stores thoughts in the owner's words, up to 100 per call, and returns likely matches. With place, each is placed at once; without, it waits in the Inbox. " +
    PLACE_HELP,
  kind: 'write',
  input: z.object({
    thoughts: z.array(z.object({ text: z.string().min(1).max(100_000), place: placeSchema.optional() })).min(1).max(100),
    matches: z.number().int().min(0).max(10).default(3).describe('Candidates per thought'),
  }),
  async run(call, input) {
    const report = await each(
      input.thoughts,
      async (entry) => {
        const captured = await call.write<{ thought: Thought; matches: MatchCandidate[] }>('POST', '/thoughts', {
          text: entry.text,
          source: 'agent',
          matchLimit: input.matches,
        });
        const matches = captured.matches.length > 0 ? { matches: captured.matches.map(compactMatch) } : {};
        if (entry.place === undefined) return { thoughtId: captured.thought.id, inInbox: true, ...matches };
        try {
          return { thoughtId: captured.thought.id, ...(await resolve(call, captured.thought.id, entry.place)) };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw Object.assign(error instanceof Error ? error : new Error(message), {
            message: `${message} The thought was captured as ${captured.thought.id} and waits in the Inbox.`,
          });
        }
      },
      (entry) => ({ text: clip(entry.text.split('\n')[0] ?? '', 60) }),
    );
    return input.thoughts.length === 1 ? single(report) : report;
  },
});

const place = defineTool({
  name: 'place',
  description: `Resolves Inbox thoughts, up to 200 per call; each succeeds or fails alone. Leave out any you are unsure of. ${PLACE_HELP}`,
  kind: 'write',
  input: z.object({ placements: z.array(placeSchema.extend({ thoughtId: id })).min(1).max(200) }),
  async run(call, input) {
    const report = await each(
      input.placements,
      (entry) => resolve(call, entry.thoughtId, entry),
      (entry) => ({ thoughtId: entry.thoughtId }),
    );
    return input.placements.length === 1 ? single(report) : report;
  },
});

export const inboxTools: Tool[] = [inbox, match, capture, place];
