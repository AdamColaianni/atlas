import * as core from '@atlas/core';
import { z } from 'zod';
import { bare, route, type RouteDef } from './types.js';

/** Search, warnings, settings, shorthand, and the operations the sync server kept. */

const setSetting = z.object({ key: core.setSettingInputSchema.shape.key, value: core.setSettingInputSchema.shape.value });

export const miscRoutes: readonly RouteDef[] = [
  route('GET', '/search', {
    group: 'search',
    op: 'search',
    summary: 'Full-text search over node titles, node bodies, and thought text. `limit` (30, at most 200) and `offset` page through the hits.',
    input: core.searchInputSchema,
    query: { q: { kind: 'string', as: 'query' }, limit: 'int', offset: 'int', includeTrashed: 'bool' },
    run: (c, i) => core.search(c.db, i, c.read),
  }),
  bare('GET', '/warnings', {
    group: 'warnings',
    op: 'getWarnings',
    summary: 'Structure warnings: one-item topics, crowded areas, and tasks that could be routines.',
    run: (c) => core.getWarnings(c.db, c.read),
  }),
  bare('GET', '/settings', {
    group: 'settings',
    op: 'getSettings',
    summary: 'Every setting, with defaults filled in, plus `today` and `timezoneSource`.',
    run: (c) => core.getSettings(c.db, c.read),
  }),
  route('PUT', '/settings/:key', {
    group: 'settings',
    op: 'setSetting',
    summary: 'Set one setting. A null value clears it back to its default.',
    input: setSetting,
    params: { key: 'key' },
    run: (c, i) => {
      core.setSetting(c.db, c.ctx, i);
      return core.getSettings(c.db, c.read);
    },
  }),
  bare('GET', '/aliases', {
    group: 'aliases',
    op: 'listAliases',
    summary: 'The shorthand the matcher understands.',
    run: (c) => core.listAliases(c.db),
  }),
  route('POST', '/aliases', {
    group: 'aliases',
    op: 'addAlias',
    summary: 'Teach the matcher a shorthand term.',
    input: core.aliasInputSchema,
    run: (c, i) => core.addAlias(c.db, c.ctx, i),
  }),
  route('DELETE', '/aliases', {
    group: 'aliases',
    op: 'removeAlias',
    summary: 'Forget a shorthand term.',
    input: core.aliasInputSchema,
    query: { term: 'string', expansion: 'string' },
    run: (c, i) => core.removeAlias(c.db, c.ctx, i),
  }),
  // What a device typed and the server could not run. An input is kept as sent, whatever it names, so it is the user's alone.
  bare('GET', '/sync/kept', {
    group: 'sync',
    op: 'listKeptOperations',
    summary:
      'The operations the server could not run and kept, with the name and input each carried, the device, and the time. The user only.',
    userOnly: true,
    run: (c) => core.listKeptOperations(c.db, c.read),
  }),
  route('DELETE', '/sync/kept/:opId', {
    group: 'sync',
    op: 'forgetKeptOperation',
    summary: 'Delete what the server kept of one operation, once it has been dealt with. The user only.',
    input: core.forgetKeptOperationInputSchema,
    params: { opId: 'opId' },
    userOnly: true,
    run: (c, i) => core.forgetKeptOperation(c.db, c.ctx, i),
  }),
];
