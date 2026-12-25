import { idSchema, type NodeView, type Placement } from '@atlas/core';
import { z } from 'zod';
import { AtlasError } from '../atlas.js';
import type { Call } from '../session.js';
import { fail } from '../tool.js';

/** Small pieces several tools share. */

/** Every id a tool takes has the real id format (a ULID), so it can never change a request's path. */
export const id = idSchema;
export const ids = (max = 200) => z.array(idSchema).min(1).max(max);

export const placeText = z
  .string()
  .regex(/^(start|end|(before|after):[0-9A-HJKMNP-TV-Z]{26})$/, 'Expected start, end, before:<id>, or after:<id>.')
  .optional()
  .describe('start, end, before:<id>, or after:<id>');

export function placement(text: string | undefined): Placement | undefined {
  if (text === undefined) return undefined;
  if (text === 'start' || text === 'end') return text;
  const [where, target] = [text.slice(0, text.indexOf(':')), text.slice(text.indexOf(':') + 1)];
  return where === 'before' ? { before: target } : { after: target };
}

/** The visible nodes among `ids`, by id. Hidden and missing ids are absent. */
export async function lookup(call: Call, wanted: readonly string[]): Promise<Map<string, NodeView>> {
  const found = new Map<string, NodeView>();
  const unique = [...new Set(wanted)];
  for (let start = 0; start < unique.length; start += 500) {
    const chunk = unique.slice(start, start + 500);
    const map = await call.ask<Record<string, NodeView>>('/nodes/lookup', { ids: chunk });
    for (const [key, node] of Object.entries(map)) found.set(key, node);
  }
  return found;
}

export async function nodeOf(call: Call, nodeId: string): Promise<NodeView> {
  const node = (await lookup(call, [nodeId])).get(nodeId);
  if (!node) throw fail('not_found', `No node with id ${nodeId} is visible. It does not exist, or it is hidden from agents.`);
  return node;
}

export type Report = {
  readonly ok: number;
  readonly failed: number;
  readonly results: Record<string, unknown>[];
  readonly notTried?: number;
};

/**
 * Runs `work` for each entry in turn. A rule error from the server fails that
 * entry alone; a network failure stops the run, since the rest would fail too.
 */
export async function each<T>(
  entries: readonly T[],
  work: (entry: T) => Promise<Record<string, unknown>>,
  key: (entry: T) => Record<string, unknown>,
): Promise<Report> {
  const results: Record<string, unknown>[] = [];
  let failed = 0;
  for (const [index, entry] of entries.entries()) {
    try {
      results.push({ ...key(entry), ...(await work(entry)) });
    } catch (error) {
      const perEntry = error instanceof AtlasError && error.status !== null;
      if (!perEntry && results.length === 0) throw error;
      failed += 1;
      const code = error instanceof AtlasError ? error.code : 'internal';
      results.push({ ...key(entry), error: { code, message: error instanceof Error ? error.message : String(error) } });
      if (!perEntry) return { ok: results.length - failed, failed, results, notTried: entries.length - index - 1 };
    }
  }
  return { ok: results.length - failed, failed, results };
}

/** One result when one entry was given, the per-entry report otherwise. */
export function single(report: Report): Record<string, unknown> {
  if (report.results.length === 1) {
    const only = report.results[0] as Record<string, unknown>;
    if (only['error']) throw new AtlasError((only['error'] as { code: string }).code, (only['error'] as { message: string }).message, 0);
    return only;
  }
  return report;
}
