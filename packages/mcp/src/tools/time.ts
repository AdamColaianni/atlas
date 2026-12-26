import { dateSchema, type NodeView, type Period } from '@atlas/core';
import { z } from 'zod';
import { path } from '../atlas.js';
import { compactNode, compactPeriod, nodePage } from '../compact.js';
import { defineTool, fail, type Tool } from '../tool.js';
import { WINDOW_FORMS, archivedPeriodId, parseWindow, periodId, windowText } from '../windows.js';
import { each, id, ids, lookup, placeText, placement, single } from './common.js';

/** Scheduling and doing: windows, deadlines, slips, status, Do next, periods. */

const schedule = defineTool({
  name: 'schedule',
  description: `Sets or clears (null) the window (when the owner plans to work on it) and/or the deadline (fixed due date) of up to 100 nodes. A routine's deadline is the date it is next due. Window forms: ${WINDOW_FORMS}.`,
  kind: 'write',
  input: z.object({
    nodeIds: ids(100),
    window: windowText.nullable().optional(),
    deadline: dateSchema.nullable().optional(),
  }),
  async run(call, input) {
    if (input.window === undefined && input.deadline === undefined) throw fail('invalid_input', 'Give window, deadline, or both (null clears).');
    const window = input.window === undefined || input.window === null ? input.window : await parseWindow(call, input.window);
    const report = await each(
      input.nodeIds,
      async (nodeId) => {
        let node: NodeView | undefined;
        let warnings: string[] = [];
        if (window === null) node = await call.write<NodeView>('DELETE', path('nodes', nodeId, 'window'));
        else if (window !== undefined) {
          const result = await call.write<{ node: NodeView; warnings: { message: string }[] }>('PUT', path('nodes', nodeId, 'window'), { window });
          node = result.node;
          warnings = result.warnings.map((warning) => warning.message);
        }
        if (input.deadline !== undefined) node = await call.write<NodeView>('PUT', path('nodes', nodeId, 'deadline'), { deadline: input.deadline });
        return { node: compactNode(node as NodeView), ...(warnings.length > 0 ? { warnings } : {}) };
      },
      (nodeId) => ({ nodeId }),
    );
    return input.nodeIds.length === 1 ? single(report) : report;
  },
});

const slip = defineTool({
  name: 'slip',
  description:
    'The one decision a slipped node needs (window ended, work unfinished): do_now (today, onto Do next if room), new_window, someday, or archive. After 3 slips ask the owner if it is real.',
  kind: 'write',
  input: z.object({
    nodeId: id,
    decision: z.enum(['do_now', 'new_window', 'someday', 'archive']),
    window: windowText.optional().describe('new_window: same forms as schedule'),
  }),
  async run(call, input) {
    let decision: Record<string, unknown> = { kind: input.decision };
    if (input.decision === 'new_window') {
      if (input.window === undefined) throw fail('invalid_input', 'new_window needs window.');
      decision = { kind: 'new_window', window: await parseWindow(call, input.window) };
    }
    const result = await call.write<{ node: NodeView; addedToDoNext: boolean }>('POST', path('nodes', input.nodeId, 'slip'), { decision });
    return { node: compactNode(result.node), ...(input.decision === 'do_now' ? { onDoNext: result.addedToDoNext } : {}) };
  },
});

const status = defineTool({
  name: 'status',
  description:
    'done: finish tasks or project topics (only when the owner says so). reopen: back to open. waiting: on someone (waitingOn). log: a routine was done once (never mark routines done); a deadline it has moves to that day plus one step of its rhythm (an earlier day never moves it closer). again: a new open occurrence of a finished item.',
  kind: 'write',
  input: z.object({
    action: z.enum(['done', 'reopen', 'waiting', 'log', 'again']),
    nodeIds: ids(100),
    waitingOn: z.string().trim().min(1).max(500).optional(),
    at: z.iso.datetime({ offset: true }).optional().describe('done/log: when, if not now'),
  }),
  async run(call, input) {
    const report = await each(
      input.nodeIds,
      async (nodeId) => {
        switch (input.action) {
          case 'done': {
            const result = await call.write<{ node: NodeView; projectMayBeFinished: string | null }>('POST', path('nodes', nodeId, 'done'), { doneAt: input.at });
            const project = result.projectMayBeFinished === null ? undefined : (await lookup(call, [result.projectMayBeFinished])).get(result.projectMayBeFinished);
            return { node: compactNode(result.node), ...(project ? { ask: `Every task in "${project.title}" is done. Ask the owner whether the project is finished.` } : {}) };
          }
          case 'reopen':
            return { node: compactNode(await call.write<NodeView>('POST', path('nodes', nodeId, 'reopen'), {})) };
          case 'waiting':
            return { node: compactNode(await call.write<NodeView>('POST', path('nodes', nodeId, 'waiting'), { waitingOn: input.waitingOn })) };
          case 'log': {
            const entry = await call.write<{ doneAt: string }>('POST', path('items', nodeId, 'routine-log'), { doneAt: input.at });
            return { logged: entry.doneAt };
          }
          case 'again': {
            const result = await call.write<{ node: NodeView }>('POST', path('items', nodeId, 'again'), {});
            return { created: compactNode(result.node) };
          }
        }
      },
      (nodeId) => ({ nodeId }),
    );
    return input.nodeIds.length === 1 ? single(report) : report;
  },
});

const doNext = defineTool({
  name: 'do_next',
  description: "Adds a node to or removes it from Do next, the owner's short list for today. It has a limit; add only when asked.",
  kind: 'write',
  input: z.object({ action: z.enum(['add', 'remove']), nodeId: id, place: placeText }),
  async run(call, input) {
    if (input.action === 'remove') {
      await call.write('DELETE', path('do-next', input.nodeId));
      return { removed: input.nodeId };
    }
    await call.write('POST', '/do-next', { nodeId: input.nodeId, place: placement(input.place) });
    return { added: input.nodeId };
  },
});

const periods = defineTool({
  name: 'periods',
  description:
    'Named spans of time. list; create (title, start, end); edit (period, new title/start/end: what is scheduled to it moves too); carry (unfinished items of period to period "to", or only nodeIds); archive; restore (an archived one, with its list).',
  kind: 'write',
  input: z.object({
    action: z.enum(['list', 'create', 'edit', 'carry', 'archive', 'restore']),
    period: z.string().trim().min(1).max(500).optional().describe('Id or exact title'),
    title: z.string().trim().min(1).max(500).optional(),
    start: dateSchema.optional(),
    end: dateSchema.optional(),
    to: z.string().trim().min(1).max(500).optional().describe('carry: target period id or title'),
    nodeIds: z.array(id).max(500).optional(),
    includeArchived: z.boolean().default(false),
  }),
  async run(call, input) {
    const today = await call.today();
    if (input.action === 'list') {
      const all = await call.read<Period[]>('/periods', input.includeArchived ? { includeArchived: true } : undefined);
      return { today, periods: all.map((period) => compactPeriod(period, today)) };
    }
    if (input.action === 'create') {
      if (input.title === undefined || input.start === undefined || input.end === undefined) throw fail('invalid_input', 'create needs title, start, and end.');
      return { period: compactPeriod(await call.write<Period>('POST', '/periods', { title: input.title, startDate: input.start, endDate: input.end }), today) };
    }
    if (input.period === undefined) throw fail('invalid_input', `${input.action} needs period (id or title).`);
    if (input.action === 'restore') {
      const archived = await archivedPeriodId(call, input.period);
      return { period: compactPeriod(await call.write<Period>('POST', path('periods', archived, 'restore'), {}), today) };
    }
    const from = await periodId(call, input.period);
    if (input.action === 'edit') {
      const body = { title: input.title, startDate: input.start, endDate: input.end };
      return { period: compactPeriod(await call.write<Period>('PATCH', path('periods', from), body), today) };
    }
    if (input.action === 'archive') return { period: compactPeriod(await call.write<Period>('POST', path('periods', from, 'archive'), {}), today) };
    if (input.to === undefined) throw fail('invalid_input', 'carry needs to: the period to carry into.');
    const result = await call.write<{ from: Period; to: Period; carried: NodeView[] }>('POST', path('periods', from, 'carry'), {
      toPeriodId: await periodId(call, input.to),
      nodeIds: input.nodeIds,
    });
    return { from: compactPeriod(result.from), to: compactPeriod(result.to), carried: nodePage(result.carried, 50, 'Use timeline for the rest.') };
  },
});

export const timeTools: Tool[] = [schedule, slip, status, doNext, periods];
