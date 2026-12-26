import { addDays, isDateString, monthBounds, type NodeView, type Period, type WindowInput } from '@atlas/core';
import { z } from 'zod';
import { path } from './atlas.js';
import type { Call } from './session.js';
import { fail } from './tool.js';

/**
 * Friendly window forms: an agent says `next_week` or `Summer tour 2025`
 * and this turns it into the window the server stores. Weeks run Monday to
 * Sunday. "Today" is the server's, in the owner's time zone.
 */

export const windowText = z.string().trim().min(1).max(300);

export const WINDOW_FORMS =
  'today, tomorrow, this_week, next_week, this_month, next_month, YYYY-MM, YYYY-MM-DD, ' +
  'a 7-day YYYY-MM-DD..YYYY-MM-DD, someday, a period id or title, or "N days|weeks before <node id or title>" ' +
  '(ends the day before that node\'s deadline or date)';

export function mondayOf(date: string): string {
  const day = new Date(`${date}T00:00:00.000Z`).getUTCDay();
  return addDays(date, -((day + 6) % 7));
}

function monthOf(date: string, offset = 0): string {
  const [year, month] = date.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(year, month - 1 + offset, 1)).toISOString().slice(0, 7);
}

function invalid(message: string): Error {
  return fail('invalid_input', message);
}

function fromRange(start: string, end: string): WindowInput {
  if (!isDateString(start) || !isDateString(end)) throw invalid(`"${start}..${end}" is not a pair of YYYY-MM-DD dates.`);
  if (end < start) throw invalid('The range ends before it starts.');
  if (start === end) return { kind: 'day', date: start };
  if (addDays(start, 6) === end) return { kind: 'week', start };
  const bounds = monthBounds(start.slice(0, 7));
  if (bounds.start === start && bounds.end === end) return { kind: 'month', month: start.slice(0, 7) };
  throw invalid(`A window is a day, 7 days, a calendar month, a period, or a span before a dated node; ${start}..${end} is none. Create a period with those dates and use it.`);
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const RANGE = /^(\d{4}-\d{2}-\d{2})\s*(?:\.\.|\/|\s+to\s+)\s*(\d{4}-\d{2}-\d{2})$/i;
const BEFORE = /^(\d+)\s*(day|days|week|weeks)\s+before\s+(.+)$/i;

/** The node a relative window counts back from: an id, or the exact title of a node with a deadline or a date. */
async function anchorOf(call: Call, ref: string): Promise<string> {
  if (/^[0-9A-Za-z]{10,64}$/.test(ref)) {
    const byId = await call.ask<Record<string, NodeView>>('/nodes/lookup', { ids: [ref] });
    const direct = byId[ref];
    if (direct) return direct.id;
  }
  const hits = await call.read<{ kind: string; node: NodeView | null }[]>('/search', { q: ref, limit: 50 });
  const wanted = ref.toLowerCase();
  const dated = new Map<string, NodeView>();
  for (const hit of hits) {
    const node = hit.node;
    if (hit.kind !== 'node' || node === null || node.title.toLowerCase() !== wanted) continue;
    if (node.deadline !== null || (node.itemType === 'date' && typeof node.fields['date'] === 'string')) dated.set(node.id, node);
  }
  if (dated.size === 1) return [...dated.keys()][0] as string;
  if (dated.size > 1) throw invalid(`${dated.size} dated nodes are titled "${ref}". Use the node id.`);
  throw invalid(`No node with a deadline or date is titled "${ref}". Use the node id of a deadline or a date item.`);
}

async function periodOf(call: Call, text: string): Promise<WindowInput> {
  const periods = await call.read<Period[]>('/periods');
  const byId = periods.find((period) => period.id === text);
  if (byId) return { kind: 'period', periodId: byId.id };
  const byTitle = periods.filter((period) => period.title.toLowerCase() === text.toLowerCase());
  if (byTitle.length > 1) throw invalid(`${byTitle.length} periods are titled "${text}". Use the period id.`);
  if (byTitle[0]) return { kind: 'period', periodId: byTitle[0].id };
  const known = periods.map((period) => `"${period.title}"`).join(', ');
  throw invalid(`Cannot read "${text}" as a window. Use ${WINDOW_FORMS}.${known === '' ? '' : ` Periods: ${known}.`}`);
}

/** Turns a friendly window into the server's form. Throws `invalid_input` with what would work. */
export async function parseWindow(call: Call, input: string): Promise<WindowInput> {
  const text = input.trim();
  const key = text.toLowerCase().replace(/[\s-]+/g, '_');
  switch (key) {
    case 'today':
      return { kind: 'day', date: await call.today() };
    case 'tomorrow':
      return { kind: 'day', date: addDays(await call.today(), 1) };
    case 'this_week':
      return { kind: 'week', start: mondayOf(await call.today()) };
    case 'next_week':
      return { kind: 'week', start: addDays(mondayOf(await call.today()), 7) };
    case 'this_month':
      return { kind: 'month', month: monthOf(await call.today()) };
    case 'next_month':
      return { kind: 'month', month: monthOf(await call.today(), 1) };
    case 'someday':
      return { kind: 'someday' };
  }
  if (MONTH.test(text)) return { kind: 'month', month: text };
  if (isDateString(text)) return { kind: 'day', date: text };
  const range = RANGE.exec(text);
  if (range) return fromRange(range[1] ?? '', range[2] ?? '');
  const before = BEFORE.exec(text);
  if (before) {
    const days = Number(before[1]) * ((before[2] ?? '').toLowerCase().startsWith('week') ? 7 : 1);
    if (days < 1) throw invalid('A span before a node is at least one day.');
    return { kind: 'relative', nodeId: await anchorOf(call, (before[3] ?? '').trim()), days };
  }
  return periodOf(call, text);
}

/** The id of a period named by id or exact title. */
export async function periodId(call: Call, ref: string): Promise<string> {
  const window = await periodOf(call, ref.trim());
  return (window as { periodId: string }).periodId;
}

/** The id of an archived period named by id or exact title, for restoring it. */
export async function archivedPeriodId(call: Call, ref: string): Promise<string> {
  const text = ref.trim();
  const periods = await call.read<Period[]>('/periods', { includeArchived: true });
  if (periods.some((period) => period.id === text)) return text;
  const archived = periods.filter((period) => period.archivedAt !== null && period.title.toLowerCase() === text.toLowerCase());
  if (archived.length > 1) throw invalid(`${archived.length} archived periods are titled "${text}". Use the period id.`);
  if (archived[0]) return archived[0].id;
  throw invalid(`No archived period is titled "${text}". List them with includeArchived.`);
}

export function nodeUrl(id: string, ...rest: string[]): string {
  return path('nodes', id, ...rest);
}
