import {
  addDays,
  itemTypeSchema,
  nodeKindSchema,
  statusSchema,
  type AreaSummary,
  type AreaTree,
  type DoNextView,
  type ItemInTree,
  type NodeDetail,
  type NodeView,
  type Period,
  type SearchHit,
  type Thought,
  type Timeline,
  type TopicInTree,
} from '@atlas/core';
import { z } from 'zod';
import { path } from '../atlas.js';
import { clip, compactEvent, compactLink, compactList, compactNode, compactPeriod, compactStep, compactThought, nodePage, page, type Compact } from '../compact.js';
import { defineTool, type Tool } from '../tool.js';
import { id } from './common.js';

const BODY_LIMIT = 4000;
/** The most hits one search request gives. */
const SEARCH_PAGE = 200;

function doNextOf(view: DoNextView): Compact {
  return {
    limit: view.limit,
    room: view.room,
    items: view.entries.map(({ entry, node }) => ({ ...compactNode(node), ...(entry.note !== null ? { note: entry.note } : {}) })),
  };
}

const current = (periods: readonly Period[], today: string): Compact[] =>
  periods.filter((period) => period.archivedAt === null && period.startDate <= today && period.endDate >= today).map((period) => compactPeriod(period));

const overview = defineTool({
  name: 'overview',
  description:
    'Start here. Today\'s date and time zone, your agent name, every area with counts and areaState (current or reference), Inbox size, Do next, slipped count, current periods, your open batch.',
  kind: 'read',
  input: z.object({ includeArchived: z.boolean().default(false).describe('Also list archived areas (marked archived)') }),
  async run(call, input) {
    const [settings, areas, inbox, doNext, slipped, periods] = await Promise.all([
      call.settings(),
      call.read<AreaSummary[]>('/areas'),
      call.read<Thought[]>('/inbox'),
      call.read<DoNextView>('/do-next'),
      call.read<NodeView[]>('/slipped'),
      call.read<Period[]>('/periods'),
    ]);
    // Archived is its own flag on the area, apart from its state (current or reference).
    const shown = input.includeArchived ? areas : areas.filter((entry) => entry.area.archivedAt === null);
    const batch = call.session.current();
    const { today } = settings;
    return {
      today,
      timezone: settings.timezone,
      agent: `agent:${call.agent}`,
      areas: shown.map(({ area, counts }) => ({
        ...compactNode(area),
        topics: counts.topics,
        items: counts.items,
        open: counts.open,
        ...(counts.waiting > 0 ? { waiting: counts.waiting } : {}),
        ...(counts.slipped > 0 ? { slipped: counts.slipped } : {}),
      })),
      ...(shown.length < areas.length ? { archivedAreas: areas.length - shown.length } : {}),
      inbox: inbox.length,
      doNext: doNextOf(doNext),
      slipped: slipped.length,
      currentPeriods: current(periods, today),
      batch: batch === null ? null : { id: batch.id, summary: batch.summary, auto: batch.auto, changes: batch.changes },
    };
  },
});

function treeItems(items: readonly ItemInTree[], includeDone: boolean, limit: number): Compact {
  const wanted = includeDone ? items : items.filter((item) => item.node.status !== 'done');
  const cut = page(wanted, limit, 'Raise itemLimit, or get_node the topic.');
  return { ...cut, items: cut.items.map(({ node, steps }) => ({ ...compactNode(node), ...(steps.total > 0 ? { steps: `${steps.done}/${steps.total}` } : {}) })) };
}

function treeTopic(entry: TopicInTree, depth: number, includeDone: boolean, itemLimit: number): Compact {
  return {
    ...compactNode(entry.topic),
    items: depth >= 2 ? treeItems(entry.items, includeDone, itemLimit) : entry.items.length,
    ...(entry.archivedItems.length > 0 ? { archivedItems: entry.archivedItems.length } : {}),
  };
}

const tree = defineTool({
  name: 'tree',
  description: 'One area\'s topics and (depth 2) their items, in the owner\'s order. Check it before adding or moving.',
  kind: 'read',
  input: z.object({
    areaId: id,
    depth: z.number().int().min(1).max(2).default(2),
    includeDone: z.boolean().default(true),
    itemLimit: z.number().int().min(1).max(200).default(40).describe('Per topic'),
  }),
  async run(call, input) {
    const result = await call.read<AreaTree>(path('areas', input.areaId, 'tree'));
    const topic = (entry: TopicInTree): Compact => treeTopic(entry, input.depth, input.includeDone, input.itemLimit);
    return {
      area: { ...compactNode(result.area), ...(result.area.body ? { body: clip(result.area.body, 600) } : {}) },
      topics: result.topics.map(topic),
      ...(result.archivedTopics.length > 0 ? { archivedTopics: result.archivedTopics.map((entry) => ({ id: entry.topic.id, title: entry.topic.title })) } : {}),
    };
  },
});

const getNode = defineTool({
  name: 'get_node',
  description: 'Everything about one node: body, fields, original thoughts, children, links both ways, lists, nodes merged into it (absorbed), recent history. steps and attachments are old records, read-only.',
  kind: 'read',
  input: z.object({ id, history: z.number().int().min(0).max(200).default(10).describe('Recent history entries') }),
  async run(call, input) {
    const detail = await call.read<NodeDetail>(path('nodes', input.id));
    const { node } = detail;
    const history = detail.history.slice(-input.history).reverse();
    return {
      node: {
        ...compactNode(node),
        ...(node.body ? { body: clip(node.body, BODY_LIMIT) } : {}),
        ...(node.body && node.body.length > BODY_LIMIT ? { bodyCut: `${node.body.length} characters in all` } : {}),
        ...(Object.keys(node.fields).length > 0 ? { fields: node.fields } : {}),
        created: node.createdAt.slice(0, 10),
        updated: node.updatedAt.slice(0, 10),
      },
      ...(detail.redirectedFrom !== null ? { mergedFrom: detail.redirectedFrom } : {}),
      ...(detail.thoughts.length > 0
        ? { thoughts: page(detail.thoughts.map((thought) => ({ id: thought.id, text: clip(thought.text, 2000), capturedAt: thought.capturedAt })), 20, 'Search the wording for older ones.') }
        : {}),
      ...(detail.steps.length > 0 ? { steps: detail.steps.map(compactStep) } : {}),
      ...(detail.children.length > 0 ? { children: nodePage(detail.children, 100, 'Use tree for the whole area.') } : {}),
      ...(detail.links.outgoing.length > 0
        ? { links: detail.links.outgoing.map(({ link, target }) => ({ ...compactLink(link), ...(target ? { node: compactNode(target) } : {}) })) }
        : {}),
      ...(detail.links.incoming.length > 0
        ? { linkedFrom: detail.links.incoming.map(({ link, source }) => ({ id: link.id, ...(link.label !== null ? { label: link.label } : {}), node: compactNode(source) })) }
        : {}),
      ...(detail.lists.length > 0 ? { lists: detail.lists.map(({ list }) => compactList(list)) } : {}),
      ...(detail.period ? { period: compactPeriod(detail.period) } : {}),
      ...(detail.anchor ? { windowBefore: compactNode(detail.anchor) } : {}),
      ...(detail.routineLog.length > 0 ? { routineLog: { total: detail.routineLog.length, recent: detail.routineLog.slice(0, 5).map((entry) => entry.doneAt) } } : {}),
      ...(detail.mergedFrom.length > 0
        ? {
            absorbed: detail.mergedFrom.map(({ node: gone, mergedAt }) => ({
              ...compactNode(gone),
              ...(Object.keys(gone.fields).length > 0 ? { fields: gone.fields } : {}),
              ...(mergedAt !== null ? { mergedAt: mergedAt.slice(0, 10) } : {}),
            })),
          }
        : {}),
      ...(detail.attachments.length > 0 ? { attachments: detail.attachments.map((file) => ({ id: file.id, filename: file.filename, mime: file.mime })) } : {}),
      history: { total: detail.history.length, recent: history.map(compactEvent) },
    };
  },
});

const search = defineTool({
  name: 'search',
  description: 'Full-text search over titles, bodies, and thought wording; every word must appear, the last may be a prefix. Includes done and archived.',
  kind: 'read',
  input: z.object({
    query: z.string().min(1).max(1000),
    kinds: z.array(nodeKindSchema).optional(),
    itemType: itemTypeSchema.optional(),
    status: statusSchema.optional(),
    areaId: id.optional(),
    includeArchived: z.boolean().default(true),
    thoughts: z.boolean().default(true).describe('Include hits on thought wording'),
    limit: z.number().int().min(1).max(50).default(20),
  }),
  async run(call, input) {
    const narrowed = input.kinds !== undefined || input.itemType !== undefined || input.status !== undefined || input.areaId !== undefined;
    const keep = (hit: SearchHit): boolean => {
      if (hit.kind === 'thought' && !input.thoughts) return false;
      const node = hit.node;
      if (node === null) return !narrowed;
      if (!input.includeArchived && node.isArchived) return false;
      if (input.kinds !== undefined && !input.kinds.includes(node.kind)) return false;
      if (input.itemType !== undefined && node.itemType !== input.itemType) return false;
      if (input.status !== undefined && node.status !== input.status) return false;
      if (input.areaId !== undefined && node.areaId !== input.areaId) return false;
      return true;
    };
    // The filters here run on what the search gives, so it is read on until one more than asked for passes, or it ends.
    const filtered = narrowed || !input.includeArchived || !input.thoughts;
    const size = filtered ? SEARCH_PAGE : input.limit + 1;
    const kept: SearchHit[] = [];
    for (let offset = 0; kept.length <= input.limit; offset += size) {
      const hits = await call.read<SearchHit[]>('/search', { q: input.query, limit: size, offset });
      kept.push(...hits.filter(keep));
      if (hits.length < size) break;
    }
    const cut = page(kept, input.limit, 'Narrow the query or add filters.');
    return {
      ...cut,
      items: cut.items.map((hit) =>
        hit.kind === 'node'
          ? { match: 'node', ...compactNode(hit.node), snippet: clip(hit.snippet, 160) }
          : { match: 'thought', thought: compactThought(hit.thought, 300), ...(hit.node ? { node: compactNode(hit.node) } : {}) },
      ),
    };
  },
});

const whatsNext = defineTool({
  name: 'whats_next',
  description:
    'For "what do I do next?": Do next, windows open now, slipped items, overdue and coming deadlines, flags (dated marks) ahead, what starts soon, repeats with no window, waiting. Read all of it; say what was planned, what is coming, what looks forgotten.',
  kind: 'read',
  input: z.object({
    days: z.number().int().min(1).max(120).default(14).describe('How far ahead'),
    limit: z.number().int().min(1).max(50).default(10).describe('Per section'),
  }),
  async run(call, input) {
    const today = await call.today();
    const until = addDays(today, input.days);
    const [doNext, ahead, overdue, repeats, waiting] = await Promise.all([
      call.read<DoNextView>('/do-next'),
      call.read<Timeline>('/timeline', { from: today, to: until }),
      call.read<NodeView[]>('/overdue'),
      call.read<NodeView[]>('/repeats'),
      call.read<NodeView[]>('/waiting'),
    ]);
    const section = (nodes: readonly NodeView[]): Compact => nodePage(nodes, input.limit, 'Raise limit.');
    const listed = new Set([...doNext.candidates.oftenRepeated.map((node) => node.id)]);
    return {
      today,
      through: until,
      currentPeriods: current(ahead.periods, today),
      doNext: doNextOf(doNext),
      openNow: section(doNext.candidates.openWindows),
      slipped: section(doNext.candidates.slipped),
      overdue: section(overdue),
      deadlines: section(ahead.deadlines.filter((node) => node.status !== 'done')),
      flags: page(ahead.flags, input.limit, 'Raise limit, or use timeline.'),
      startingSoon: section(ahead.planned.filter((node) => node.effectiveStart !== null && node.effectiveStart > today && node.status !== 'waiting')),
      oftenRepeated: section(doNext.candidates.oftenRepeated),
      repeats: section(repeats.filter((node) => !listed.has(node.id))),
      waiting: section(waiting),
    };
  },
});

const timeline = defineTool({
  name: 'timeline',
  description: 'Between two dates: periods, flags (deadlines, date items, and birthdays, on each day they fall), planned unfinished nodes, finished nodes, deadlines.',
  kind: 'read',
  input: z.object({ from: z.string().describe('YYYY-MM-DD'), to: z.string().describe('YYYY-MM-DD'), limit: z.number().int().min(1).max(200).default(50).describe('Per section') }),
  async run(call, input) {
    const result = await call.read<Timeline>('/timeline', { from: input.from, to: input.to });
    const hint = 'Narrow the range or raise limit.';
    return {
      from: result.from,
      to: result.to,
      today: result.today,
      periods: result.periods.map((period) => compactPeriod(period, result.today)),
      flags: page(result.flags, input.limit, hint),
      planned: nodePage(result.planned, input.limit, hint),
      finished: nodePage(result.finished, input.limit, hint),
      deadlines: nodePage(result.deadlines, input.limit, hint),
    };
  },
});

const settings = defineTool({
  name: 'settings',
  description: 'Reads every setting. Pass timezone (IANA, e.g. Europe/Berlin) to set the zone "today" is counted in.',
  kind: 'write',
  input: z.object({ timezone: z.string().min(1).max(100).optional() }),
  async run(call, input) {
    if (input.timezone === undefined) return { settings: await call.settings() };
    return { settings: await call.write('PUT', path('settings', 'timezone'), { value: input.timezone }) };
  },
});

export const readTools: Tool[] = [overview, whatsNext, tree, getNode, search, timeline, settings];
