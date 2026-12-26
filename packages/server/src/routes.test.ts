import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as core from '@atlas/core';
import { addStep } from '@atlas/core/fixtures';
import { buildOpenApi } from './openapi.js';
import { routes } from './routes/index.js';
import type { RouteDef } from './routes/types.js';
import { createHarness, errorCode, type CallOptions, type Harness } from './test/harness.js';

/**
 * One happy path for every route, grouped by resource. `go` records which
 * route each call landed on, and the last test fails if any was never called.
 */

type NodeBody = { id: string; kind: string; title: string } & Record<string, unknown>;

let h: Harness;
const called = new Set<RouteDef>();

function routeFor(method: string, url: string): RouteDef | undefined {
  const path = url.split('?')[0] ?? url;
  return routes.find(
    (route) => route.method === method && new RegExp(`^${route.path.replace(/:[A-Za-z]+/g, '[^/]+')}$`).test(path),
  );
}

async function go<T = NodeBody>(method: string, url: string, body?: unknown, options: CallOptions = {}): Promise<T> {
  const result = await h.user.ok<T>(method, url, body === undefined ? options : { ...options, body });
  const route = routeFor(method, url);
  if (route) called.add(route);
  return result;
}

beforeAll(() => {
  h = createHarness();
});
afterAll(async () => {
  await h.app.close();
});

describe('what was withdrawn: checklist steps, attachments, and notes on list entries', () => {
  test('no request makes, changes, or removes one, for the user or for an agent', async () => {
    const own = createHarness();
    try {
      const { f } = own;
      const step = addStep(own.db, f.ctx, { itemId: f.items.fenderRopes, title: 'Measure the old ones' }).id;
      const file = { filename: 'receipt.pdf', mime: 'application/pdf', sha256: 'a'.repeat(64), path: '2026/receipt.pdf' };
      const rows = (): unknown[] => ['steps', 'attachments', 'list_entries'].map((table) => own.db.prepare(`SELECT * FROM ${table}`).all());
      const { id: listId } = await own.user.ok<{ id: string }>('POST', '/lists', { body: { title: 'Before Lampfest' } });
      const before = rows();
      for (const client of [own.user, own.agent]) {
        const { id: thoughtId } = (await client.ok<{ thought: { id: string } }>('POST', '/thoughts', { body: { text: 'splice the ends' } })).thought;
        const requests: [string, string, unknown, number, string][] = [
          ['POST', `/items/${f.items.fenderRopes}/steps`, { title: 'New' }, 404, 'no_route'],
          ['PATCH', `/steps/${step}`, { title: 'New' }, 404, 'no_route'],
          ['POST', `/steps/${step}/tick`, {}, 404, 'no_route'],
          ['POST', `/steps/${step}/reorder`, { place: 'start' }, 404, 'no_route'],
          ['DELETE', `/steps/${step}`, undefined, 404, 'no_route'],
          ['POST', `/steps/${step}/restore`, {}, 404, 'no_route'],
          ['POST', '/attachments', { nodeId: f.items.fenderRopes, ...file }, 404, 'no_route'],
          ['POST', '/attachments', { thoughtId, ...file }, 404, 'no_route'],
          ['POST', `/thoughts/${thoughtId}/resolve/part`, { nodeId: f.items.fenderRopes, as: 'step' }, 400, 'invalid_input'],
          ['POST', `/lists/${listId}/entries`, { nodeId: f.items.fenderRopes, note: 'first' }, 400, 'invalid_input'],
          ['POST', `/topics/${f.topics.houseJobs}/demote`, { intoTopicId: f.topics.workbench }, 409, 'not_simple'],
          ['POST', `/areas/${f.areas.boat}/demote`, { intoAreaId: f.areas.house }, 409, 'not_simple'],
        ];
        for (const [method, url, body, status, code] of requests) {
          const reply = await client.call(method, url, body === undefined ? {} : { body });
          expect([method, url, reply.status, errorCode(reply)]).toEqual([method, url, status, code]);
        }
        const part = await client.ok<{ node: { body: string }; step: unknown }>('POST', `/thoughts/${thoughtId}/resolve/part`, { body: { nodeId: f.items.plumber } });
        expect([part.node.body.endsWith('splice the ends'), part.step]).toEqual([true, null]);
      }
      expect(rows()).toEqual(before);
      // The one made before is still read.
      expect((await own.agent.ok<{ steps: { id: string }[] }>('GET', `/nodes/${f.items.fenderRopes}`)).steps.map((one) => one.id)).toEqual([step]);
    } finally {
      await own.app.close();
    }
  });
});

describe('the route list', () => {
  test('no two routes share a method and path, and each names a real core function', () => {
    const keys = routes.map((route) => `${route.method} ${route.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const route of routes) {
      expect([route.op, typeof (core as Record<string, unknown>)[route.op]]).toEqual([route.op, 'function']);
    }
  });

  test('every core operation and read has a route, or a stated reason not to', () => {
    const notExposed: Record<string, string> = {
      // Opening and migrating the database is the server's own start-up.
      openDatabase: 'start-up',
      migrate: 'start-up',
      currentSchemaVersion: 'start-up',
      setUpDatabase: 'start-up',
      closeDatabase: 'shut-down',
      // Sync runs operations by name; the HTTP routes call each one directly.
      runOperation: 'sync',
      // The part of a text the matcher reads; matching itself is behind /matches.
      matchText: 'a helper',
      withinOneEdit: 'a helper',
      isOperationName: 'sync',
      currentOperationName: 'sync',
      // Devices are managed at the command line, never over HTTP.
      createDevice: 'cli',
      listDevices: 'cli',
      revokeDevice: 'cli',
      authenticateDevice: 'used on every request',
      noteDeviceHeard: 'used on every request and on every message of GET /sync',
      // The server calls these around the routes.
      assertCanSee: 'privacy check',
      assertCanSeeAll: 'privacy check',
      assertCanSeeBatch: 'privacy check',
      assertCanSeeLink: 'privacy check',
      assertCanSeeList: 'privacy check',
      assertCanSeeOperation: 'privacy check',
      assertCanSeeStep: 'privacy check',
      assertCanSeeThought: 'privacy check',
      // The core runs these inside its own operations and reads.
      assertCanSeeContents: 'checked by the core operations',
      assertCanSeePeriodContents: 'checked by the core operations',
      canSeeList: 'used by the core reads',
      filterVisibleEvents: 'used by the visible event reads',
      timelineFlags: 'served inside getTimeline',
      effectiveTimeZone: 'served as the timezone in getSettings',
      parseInput: 'input validation',
      latestEventSeq: '/events/stream',
      listEvents: 'served as listVisibleEvents, which filters for the viewer',
      listEventsForNode: 'served as listVisibleEventsForNode, which filters for the viewer',
      listBatches: 'served as listVisibleBatches, which filters for the viewer',
      getSetting: 'served as getSettings',
      // Pure helpers and error types, of no use over HTTP.
      RuleError: 'error type',
      NotFoundError: 'error type',
      isRuleError: 'helper',
      ulid: 'helper',
      isUlid: 'helper',
      positionBetween: 'helper',
      positionsAfter: 'helper',
      addDays: 'helper',
      dateInTimeZone: 'helper',
      isDateString: 'helper',
      isTimeZone: 'helper',
      isRhythm: 'helper',
      anchorDateOf: 'helper',
      holdsErased: 'helper: what an app asks of its own drafts before a scrub',
      monthBounds: 'helper',
      tokenize: 'helper',
      editDistance: 'helper',
      scoreMatch: 'helper',
      loadAliases: 'helper',
      // Sync. The server side runs inside GET /sync and GET /sync/snapshot, which are not route-table routes.
      applyForSync: 'GET /sync runs each operation a device sends through it',
      findSyncOp: 'GET /sync: answers a repeated operation id',
      recordSyncOp: 'GET /sync: records each outcome',
      wireEventsAfter: 'GET /sync: catch-up and live commits',
      toWireEvent: 'GET /sync: used by wireEventsAfter',
      toCommitMessages: 'GET /sync: splits events into commit messages',
      commitMessagesAfter: 'GET /sync: catch-up and live commits, with their `after`',
      eventSeqBefore: 'GET /sync: the `after` of a commit',
      eventServerTime: 'GET /sync: bounds the time a device gives an operation',
      findLogGaps: 'a health check on the log, used by tests',
      isPurgeOwed: 'file bookkeeping after a scrub or an emptied trash',
      purgeFreedText: 'file bookkeeping after a scrub or an emptied trash',
      scrubTargetRef: 'helper: turns a found place into what scrubThought takes',
      prepareDeviceCopy: 'device copy only',
      pairDeviceCopy: 'device copy only',
      newestConfirmedEvent: 'device copy only: what its hello says',
      snapshotWanted: 'device copy only: whether its next connection takes a snapshot',
      sentAs: 'device copy only: what its op messages say',
      eventIdAt: 'GET /sync: the check of a hello against the log',
      getServerId: 'device copy only',
      setServerId: 'device copy only',
      actorOfOpMessage: 'GET /sync: the actor of an op message',
      classifyDeviceToken: 'GET /sync: the handshake tells a revoked token from an unknown one',
      operationRefs: 'registry introspection, used by runOperation and by tests',
      operationAccess: 'registry introspection, used by the privacy sweeps',
      inputIdPaths: 'registry introspection, used by the privacy sweeps',
      keyColumns: 'wire-event helper',
      exportSnapshot: 'served by GET /sync/snapshot',
      fallbackTimeZone: 'sent in welcome and in the snapshot header',
      // Restoring the server from a backup: the command line opens it, GET /sync carries it out, and nothing else reaches it.
      openRestore: 'atlas restored, at the command line only',
      restoreStatus: 'atlas restored --status, at the command line only',
      serverGate: 'asked before every message on GET /sync and around the routes',
      noticeServerBehind: 'GET /sync: a hello from a device that holds more than the server',
      meetDevice: 'GET /sync: a hello during a restore',
      takeRecord: 'GET /sync: a batch of the record from a device named for the restore; never open over HTTP',
      isLeftOut: 'GET /sync: a hello from a device the last restore went on without',
      noLongerLeftOut: 'GET /sync: the same device in step again',
      ServerClosedError: 'error type',
      RecordRefusedError: 'error type',
      recordAfter: 'device copy only',
      noteHandedOut: 'GET /sync and GET /sync/snapshot: before a device is sent an event of a device added or revoked',
      scrubUncompared: 'GET /sync: a scrub whose wording a restored server never had',
      digestWireEvent: 'GET /sync: compares records during a restore',
      digestEvent: 'device copy, and GET /sync: compares records during a restore',
      sameDigest: 'GET /sync: compares records during a restore',
      erasedInDigest: 'GET /sync: compares records during a restore',
      // A device's own copy runs these; the server never does.
      applyServerEvents: 'device copy only',
      rebase: 'device copy only',
      runLocalOperation: 'device copy only',
      importSnapshot: 'device copy only',
      getDeviceId: 'device copy only',
      setDeviceId: 'device copy only',
      getLastSeq: 'device copy only',
      getServerTimeZone: 'device copy only',
      setServerTimeZone: 'device copy only',
      listPending: 'device copy only',
      getPending: 'device copy only',
      markPendingSent: 'device copy only',
      countPendingRefusal: 'device copy only',
      holdPending: 'device copy only',
      releaseHeldPending: 'device copy only',
      ReplicaDivergedError: 'error type (device copy)',
      SnapshotBehindError: 'error type (device copy)',
      isReplicaDivergedError: 'helper (device copy)',
      recordDroppedOperation: 'device copy only',
      takeLastSeen: 'device copy only: what GET /sync tells it of when each device was last heard from',
      listDropped: 'device copy only: what this device showed and then took back',
      // Reads the screens make through the facade on a device's own copy; no HTTP route yet.
      listChangesBetween: 'facade read; no route yet',
      getDueDays: 'facade read; no route yet',
      listWindowAnchors: 'facade read; no route yet',
      searchPage: 'facade read; over HTTP GET /search takes an offset',
      listRemovedSteps: 'facade read; no route yet',
      listProjects: 'facade read; no route yet',
      listDeviceSummaries: 'facade read; over HTTP a device learns only itself, from GET /me',
      filterVisibleBatches: 'used by the visible batch reads',
      isTableName: 'helper',
      // Withdrawn. Only sync runs these, for what an earlier version made.
      addStep: 'withdrawn',
      editStep: 'withdrawn',
      tickStep: 'withdrawn',
      reorderStep: 'withdrawn',
      removeStep: 'withdrawn',
      restoreStep: 'withdrawn',
      addAttachment: 'withdrawn',
    };
    const functions = Object.entries(core)
      .filter(([, value]) => typeof value === 'function')
      .map(([name]) => name);
    const routed = new Set(routes.map((route) => route.op));
    expect(functions.filter((name) => !routed.has(name) && !(name in notExposed))).toEqual([]);
    // The exclusions are not allowed to rot either.
    expect(Object.keys(notExposed).filter((name) => !functions.includes(name) || routed.has(name))).toEqual([]);
  });

  test('the OpenAPI document lists every route with its input', async () => {
    const served = await h.user.ok<{ paths: Record<string, Record<string, Record<string, unknown>>> }>('GET', '/openapi.json');
    expect(served).toEqual(JSON.parse(JSON.stringify(buildOpenApi(routes))));
    for (const route of routes) {
      const operation = served.paths[route.path.replace(/:([A-Za-z]+)/g, '{$1}')]?.[route.method.toLowerCase()];
      expect([route.path, typeof operation?.['summary']]).toEqual([route.path, 'string']);
    }
    for (const path of ['/health', '/me', '/openapi.json', '/events/stream']) expect(served.paths[path]?.['get']).toBeDefined();

    const window = served.paths['/nodes/{id}/window']?.['put'] as {
      parameters: { name?: string; in?: string; $ref?: string }[];
      requestBody: { content: { 'application/json': { schema: { properties: object; required: string[] } } } };
    };
    expect(window.parameters.map((parameter) => parameter.$ref ?? `${parameter.in}:${parameter.name}`)).toEqual([
      'path:id',
      '#/components/parameters/AgentHeader',
      'header:X-Atlas-Batch',
    ]);
    // Every route that needs a token, and /me and the stream, accept the agent mark.
    for (const [path, methods] of Object.entries(served.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const refs = ((operation['parameters'] ?? []) as { $ref?: string }[]).map((parameter) => parameter.$ref);
        const expected = path === '/health' || path === '/openapi.json' ? false : true;
        expect([method, path, refs.includes('#/components/parameters/AgentHeader')]).toEqual([method, path, expected]);
      }
    }
    const agentHeader = (served as unknown as { components: { parameters: { AgentHeader: { name: string; in: string } } } }).components
      .parameters.AgentHeader;
    expect(agentHeader).toMatchObject({ name: 'X-Atlas-Agent', in: 'header', required: false });
    // The id comes from the path, so the body is only the window.
    expect(Object.keys(window.requestBody.content['application/json'].schema.properties)).toEqual(['window']);
    expect(window.requestBody.content['application/json'].schema.required).toEqual(['window']);
    const search = served.paths['/search']?.['get'] as { parameters: { name?: string; required?: boolean }[]; requestBody?: unknown };
    expect(search.parameters.filter((parameter) => parameter.name !== undefined).map((parameter) => [parameter.name, parameter.required])).toEqual([
      ['q', true],
      ['limit', false],
      ['offset', false],
      ['includeTrashed', false],
    ]);
    expect(search.requestBody).toBeUndefined();
    // Every $ref in the document points at something in it.
    const text = JSON.stringify(served);
    const components = (served as unknown as { components: Record<string, Record<string, unknown>> }).components;
    for (const [, section, name] of text.matchAll(/"#\/components\/(\w+)\/([^"]+)"/g)) {
      expect([name, components[section ?? '']?.[name ?? ''] !== undefined]).toEqual([name, true]);
    }
  });
});

describe('happy paths', () => {
  test('areas', async () => {
    const areas = await go<{ area: NodeBody; counts: { topics: number } }[]>('GET', '/areas');
    expect(areas.map((entry) => entry.area.title)).toEqual(['Puppet theater', 'Boat', 'House', 'Cookbook']);
    const made = await go('POST', '/areas', { title: 'Side projects', areaKind: 'work', starterTopics: true });
    expect(made).toMatchObject({ kind: 'area', areaState: 'current' });
    const tree = await go<{ topics: { topic: NodeBody; items: unknown[] }[] }>('GET', `/areas/${h.f.areas.boat}/tree`);
    expect(tree.topics.map((entry) => entry.topic.title)).toEqual(['Upkeep', 'Chandlery']);
    expect(await go('PUT', `/areas/${made.id}/state`, { areaState: 'reference' })).toMatchObject({ areaState: 'reference' });
    // Archive is its own flag: archiving and restoring leave the state alone, and `archive` is no state.
    expect(await go('POST', `/nodes/${made.id}/archive`)).toMatchObject({ areaState: 'reference', isArchived: true });
    const listed = (await go<{ area: NodeBody & { areaState: string; archivedAt: string | null } }[]>('GET', '/areas')).find((entry) => entry.area.id === made.id);
    expect(listed?.area).toMatchObject({ areaState: 'reference' });
    expect(listed?.area.archivedAt).not.toBeNull();
    expect(await go('POST', `/nodes/${made.id}/restore`, {})).toMatchObject({ areaState: 'reference', archivedAt: null });
    for (const [method, url, body] of [
      ['PUT', `/areas/${made.id}/state`, { areaState: 'archive' }],
      ['POST', '/areas', { title: 'Old things', areaKind: 'area', areaState: 'archive' }],
      ['POST', `/nodes/${made.id}/restore`, { areaState: 'current' }],
    ] as const) {
      const reply = await h.user.call(method, url, { body });
      expect([url, reply.status, errorCode(reply)]).toEqual([url, 400, 'invalid_input']);
    }
    const demoted = await go<{ topic: NodeBody; mergedTopicId: string }>('POST', `/areas/${h.f.areas.cookbook}/demote`, {
      intoAreaId: h.f.areas.house,
    });
    expect(demoted).toMatchObject({ topic: { kind: 'topic', parentId: h.f.areas.house }, mergedTopicId: h.f.topics.untriedRecipes });
  });

  test('topics', async () => {
    const topic = await go('POST', '/topics', { areaId: h.f.areas.boat, title: 'River trip' });
    expect(topic).toMatchObject({ kind: 'topic', isProject: false, address: 'Boat › River trip' });
    expect(await go('PUT', `/topics/${topic.id}/project`, { isProject: true })).toMatchObject({ isProject: true, status: 'open' });
    const item = await go('POST', '/items', { topicId: topic.id, title: 'Pick a route' });
    const promoted = await go<{ area: NodeBody; movedToGeneral: string[] }>('POST', `/topics/${topic.id}/promote`, {});
    expect(promoted).toMatchObject({ area: { id: topic.id, kind: 'area' }, movedToGeneral: [item.id] });
    const small = await go('POST', '/topics', { areaId: h.f.areas.boat, title: 'Oar sanding' });
    const asItem = await go('POST', `/topics/${small.id}/demote`, { intoTopicId: h.f.topics.boatUpkeep });
    expect(asItem).toMatchObject({ id: small.id, kind: 'item', parentId: h.f.topics.boatUpkeep });
  });

  test('items', async () => {
    const item = await go('POST', '/items', { topicId: h.f.topics.boatChandlery, title: 'Seat cushions' });
    expect(item).toMatchObject({ kind: 'item', itemType: 'task', status: 'open' });
    const tasks = await go<NodeBody[]>('GET', '/items?type=task&includeDone=false');
    expect(tasks.map((node) => node.id)).toContain(item.id);
    expect(await go('PUT', `/items/${item.id}/type`, { itemType: 'idea' })).toMatchObject({ itemType: 'idea', status: null });

    const promoted = await go('POST', `/items/${h.f.items.refreshVarnish}/promote`);
    expect(promoted).toMatchObject({ id: h.f.items.refreshVarnish, kind: 'topic' });
    expect((await go<{ id: string }>('POST', `/items/${h.f.items.watering}/routine-log`, {})).id).toBeTruthy();
    await go('POST', `/nodes/${h.f.items.fenderRopes}/done`, {});
    const again = await go<{ node: NodeBody; previous: NodeBody }>('POST', `/items/${h.f.items.fenderRopes}/again`, {});
    expect(again).toMatchObject({ node: { status: 'open', title: 'Fender ropes' }, previous: { id: h.f.items.fenderRopes } });
  });

  test('nodes and doing', async () => {
    const id = h.f.items.plumber;
    expect((await go<{ node: NodeBody }>('GET', `/nodes/${id}`)).node.title).toBe('Book the plumber');
    const looked = await go<Record<string, NodeBody>>('POST', '/nodes/lookup', { ids: [id, h.f.items.refreshVarnish, h.f.items.refreshVarnish] });
    expect(Object.keys(looked).sort()).toEqual([id, h.f.items.refreshVarnish].sort());
    expect(await go('PATCH', `/nodes/${id}`, { body: 'Ask about the cracked pipe.' })).toMatchObject({ body: 'Ask about the cracked pipe.' });
    expect(await go('PUT', `/nodes/${id}/title`, { title: 'Book a plumber visit' })).toMatchObject({ title: 'Book a plumber visit' });
    const other = await go('POST', '/topics', { areaId: h.f.areas.house, title: 'Drains' });
    expect(await go('POST', `/nodes/${id}/move`, { parentId: other.id })).toMatchObject({ parentId: other.id });
    await go('POST', `/nodes/${other.id}/reorder`, { place: 'start' });

    expect(await go('POST', `/nodes/${id}/waiting`, { waitingOn: 'the office to open' })).toMatchObject({ status: 'waiting' });
    expect(await go('POST', `/nodes/${id}/reopen`)).toMatchObject({ status: 'open' });
    expect((await go<{ node: NodeBody }>('POST', `/nodes/${id}/done`)).node).toMatchObject({ status: 'done' });

    const twin = await go('POST', '/items', { topicId: other.id, title: 'Plumber appointment' });
    expect(await go('POST', `/nodes/${twin.id}/merge`, { survivorId: id })).toMatchObject({ id });
    expect((await go<{ redirectedFrom: string }>('GET', `/nodes/${twin.id}`)).redirectedFrom).toBe(twin.id);

    expect((await go<{ archivedAt: string | null }>('POST', `/nodes/${id}/archive`)).archivedAt).not.toBeNull();
    expect((await go<{ archivedAt: string | null }>('POST', `/nodes/${id}/restore`, {})).archivedAt).toBeNull();
    expect((await go<{ trashedAt: string | null }>('POST', `/nodes/${id}/trash`)).trashedAt).not.toBeNull();
    expect((await go<NodeBody[]>('GET', '/trash')).map((node) => node.id)).toEqual([id]);
    const history = await go<{ op: string }[]>('GET', `/nodes/${id}/events?limit=500`);
    expect(history.map((event) => event.op)).toEqual(expect.arrayContaining(['node.create', 'node.rename', 'node.move', 'node.done', 'node.trash']));
    expect(await go<{ nodes: number }>('POST', '/trash/empty', { nodeIds: [id] })).toMatchObject({ nodes: 2 });
    expect((await h.user.call('GET', `/nodes/${id}`)).status).toBe(404);
  });

  test('emptying the trash deletes only what is named, and nothing when nothing is', async () => {
    const trashed = async (text: string): Promise<string> => {
      const { id } = (await go<{ thought: { id: string } }>('POST', '/thoughts', { text })).thought;
      await go('POST', `/thoughts/${id}/trash`);
      return id;
    };
    const [first, second] = [await trashed('a passing musing'), await trashed('another musing')];
    const items: string[] = [];
    for (const title of ['An item to delete', 'An item to keep']) {
      const { id } = await go('POST', '/items', { topicId: h.f.topics.boatChandlery, title });
      await go('POST', `/nodes/${id}/trash`);
      items.push(id);
    }
    const [doomed, spared] = items as [string, string];
    const listed = async (): Promise<string[]> => (await go<{ id: string; trashedAt: string }[]>('GET', '/trash/thoughts')).map((thought) => thought.id).sort();
    expect(await listed()).toEqual([first, second].sort());

    for (const body of [undefined, {}]) {
      const refused = await h.user.call('POST', '/trash/empty', body === undefined ? {} : { body });
      expect([refused.status, errorCode(refused)]).toEqual([400, 'invalid_input']);
    }
    expect(await listed()).toHaveLength(2);
    expect(await go<NodeBody[]>('GET', '/trash')).toHaveLength(2);

    expect(await go('POST', '/trash/empty', { nodeIds: [doomed] })).toMatchObject({ nodes: 1, thoughtsDeleted: 0 });
    expect(await listed()).toHaveLength(2);
    expect(await go('POST', '/trash/empty', { thoughtIds: [first] })).toMatchObject({ nodes: 0, thoughtsDeleted: 1 });
    expect(await listed()).toEqual([second]);
    expect((await go<NodeBody[]>('GET', '/trash')).map((node) => node.id)).toEqual([spared]);

    // An agent reads the same list, less what is private, and can empty nothing, named or not.
    const kept = await trashed('ZQPRIVATE musing');
    await go('PUT', `/thoughts/${kept}/privacy`, { privacy: 'none' });
    const read = await h.agent.call<{ id: string }[]>('GET', '/trash/thoughts');
    expect([read.status, read.body.map((thought) => thought.id)]).toEqual([200, [second]]);
    for (const body of [{}, { thoughtIds: [second] }]) {
      const refused = await h.agent.call('POST', '/trash/empty', { body });
      expect([refused.status, errorCode(refused)]).toEqual([403, 'forbidden']);
    }
    expect(await listed()).toEqual([second, kept].sort());
  });

  test('links', async () => {
    const from = h.f.items.mendMarionette;
    const link = await go<{ id: string; toKind: string }>('POST', `/nodes/${from}/links`, {
      toKind: 'url',
      toRef: 'https://example.test/marionette-guide',
      label: 'guide',
    });
    expect(link.toKind).toBe('url');
    const pair = await go<{ id: string }[]>('POST', `/nodes/${from}/related`, { otherId: h.f.items.readCues });
    expect(pair).toHaveLength(2);
    expect(await go('DELETE', `/links/${link.id}`)).toEqual({ ok: true });
    const detail = await go<{ links: { outgoing: unknown[]; incoming: unknown[] } }>('GET', `/nodes/${from}`);
    expect([detail.links.outgoing.length, detail.links.incoming.length]).toEqual([1, 1]);
  });

  test('thoughts', async () => {
    const capture = async (text: string): Promise<string> =>
      (await go<{ thought: { id: string; device: string } }>('POST', '/thoughts', { text })).thought.id;
    const captured = await go<{ thought: { id: string; device: string; status: string }; matches: { node: NodeBody; reason: string }[] }>(
      'POST',
      '/thoughts',
      { text: 'mend the marionett' },
    );
    expect(captured.thought).toMatchObject({ status: 'inbox', device: 'laptop' });
    expect(captured.matches[0]?.node.id).toBe(h.f.items.mendMarionette);
    const same = captured.thought.id;
    expect((await go<{ id: string }[]>('GET', '/inbox')).map((thought) => thought.id)).toEqual([same]);
    expect(await go<{ thoughtId: string; closest: { node: NodeBody } | null }[]>('GET', '/inbox/matches?limit=5')).toMatchObject([
      { thoughtId: same, closest: { node: { id: h.f.items.mendMarionette } } },
    ]);
    expect((await go<{ node: NodeBody }[]>('POST', '/matches', { text: 'sea witch cues' }))[0]?.node.id).toBe(h.f.items.readCues);
    expect((await go<{ node: NodeBody }[]>('POST', '/matches', { thoughtId: same }))[0]?.node.id).toBe(h.f.items.mendMarionette);
    expect(await go('GET', `/thoughts/${same}`)).toMatchObject({ id: same, text: 'mend the marionett', privacy: null });
    expect(await go('PUT', `/thoughts/${same}/privacy`, { privacy: 'none' })).toMatchObject({ privacy: 'none' });
    expect(await go('PUT', `/thoughts/${same}/privacy`, { privacy: null })).toMatchObject({ privacy: null });
    expect(await go('PATCH', `/thoughts/${same}`, { text: 'mend the marionette' })).toMatchObject({ text: 'mend the marionette' });

    const resolved = await go<{ node: { repeatCount: number }; wasDone: boolean }>('POST', `/thoughts/${same}/resolve/same`, {
      nodeId: h.f.items.mendMarionette,
    });
    expect(resolved).toMatchObject({ node: { repeatCount: 1 }, wasDone: false });
    const part = await go<{ node: { body: string }; step: unknown }>('POST', `/thoughts/${await capture('print the topology map')}/resolve/part`, {
      nodeId: h.f.items.mendMarionette,
    });
    expect([part.node.body, part.step]).toEqual(['print the topology map', null]);
    const related = await go<{ node: NodeBody }>('POST', `/thoughts/${await capture('ask the prompter about the cues')}/resolve/related`, {
      relatedNodeId: h.f.items.mendMarionette,
    });
    expect(related.node).toMatchObject({ kind: 'item', parentId: h.f.topics.workbench });
    const fresh = await go<{ node: NodeBody; thought: { resolution: string } }>(
      'POST',
      `/thoughts/${await capture('renew the passport')}/resolve/new`,
      { as: { kind: 'topic', areaId: h.f.areas.house, title: 'Passport' } },
    );
    expect(fresh).toMatchObject({ node: { kind: 'topic', title: 'Passport' }, thought: { resolution: 'new' } });

    const stray = await capture('never mind this one');
    expect(await go('POST', `/thoughts/${stray}/trash`)).toMatchObject({ status: 'trashed' });
    expect(await go('POST', `/thoughts/${stray}/return`)).toMatchObject({ status: 'inbox' });

    // Scrubbing: the user finds where the text was copied, then scrubs it there too.
    const secret = await capture('wifi password hunter2-made-up');
    const filed = await go<{ node: NodeBody }>('POST', `/thoughts/${secret}/resolve/new`, {
      as: { kind: 'item', topicId: h.f.topics.workbench },
    });
    const targets = await go<{ kind: string; id: string; match: string }[]>('GET', `/thoughts/${secret}/scrub-targets`);
    expect(targets).toContainEqual(expect.objectContaining({ kind: 'node_title', id: filed.node.id, match: 'exact' }));
    const scrubbed = await go<{ thoughtId: string; scrubbed: unknown[]; eventsRewritten: number }>('POST', `/thoughts/${secret}/scrub`, {
      also: [{ kind: 'node_title', id: filed.node.id }],
    });
    expect(scrubbed).toMatchObject({ thoughtId: secret, scrubbed: [{ kind: 'node_title', id: filed.node.id }] });
    expect(scrubbed.eventsRewritten).toBeGreaterThan(0);
    expect(await go('GET', `/thoughts/${secret}`)).toMatchObject({ text: core.SCRUBBED_MARK });
    const history = JSON.stringify(await go('GET', '/events?limit=5000'));
    expect(history).not.toContain('hunter2-made-up');
    for (const [method, url] of [
      ['GET', `/thoughts/${secret}/scrub-targets`],
      ['POST', `/thoughts/${stray}/scrub`],
    ] as const) {
      const refused = await h.agent.call(method, url, { body: method === 'POST' ? {} : undefined });
      expect([url, refused.status, errorCode(refused)]).toEqual([url, 403, 'forbidden']);
    }
  });

  test('time: windows, deadlines, slips, periods, the timeline', async () => {
    const id = h.f.items.hangCurtain;
    const set = await go<{ node: NodeBody; warnings: unknown[] }>('PUT', `/nodes/${id}/window`, {
      window: { kind: 'week', start: '2025-08-04' },
    });
    expect(set).toMatchObject({ node: { windowStart: '2025-08-04', windowEnd: '2025-08-10' }, warnings: [] });
    expect(await go('PUT', `/nodes/${id}/deadline`, { deadline: '2025-08-15' })).toMatchObject({ deadline: '2025-08-15' });
    const timeline = await go<{ planned: NodeBody[]; deadlines: NodeBody[]; periods: { title: string }[]; flags: { kind: string; nodeId: string }[] }>(
      'GET',
      '/timeline?from=2025-08-01&to=2025-08-31',
    );
    expect(timeline.planned.map((node) => node.id)).toEqual([id]);
    expect(timeline.deadlines.map((node) => node.id)).toEqual([id]);
    expect(timeline.flags.map((flag) => [flag.kind, flag.nodeId])).toEqual([['deadline', id]]);
    expect(timeline.periods.map((period) => period.title)).toEqual(['Summer tour 2025', 'Autumn 2025']);
    expect(await go('DELETE', `/nodes/${id}/deadline`)).toMatchObject({ deadline: null });
    expect(await go('DELETE', `/nodes/${id}/window`)).toMatchObject({ windowKind: null });

    await go('PUT', `/nodes/${id}/window`, { window: { kind: 'day', date: '2020-01-01' } });
    expect((await go<NodeBody[]>('GET', '/slipped')).map((node) => node.id)).toContain(id);
    const decided = await go<{ node: NodeBody }>('POST', `/nodes/${id}/slip`, { decision: { kind: 'someday' } });
    expect(decided.node).toMatchObject({ windowKind: 'someday', slipCount: 1, slipped: false });
    expect((await go<NodeBody[]>('GET', '/repeats?minimum=1')).map((node) => node.id)).toContain(h.f.items.mendMarionette);
    await go('PUT', `/nodes/${id}/deadline`, { deadline: '2020-01-01' });
    expect((await go<NodeBody[]>('GET', '/overdue')).find((node) => node.id === id)).toMatchObject({ overdue: true });
    await go('POST', `/nodes/${id}/waiting`, { waitingOn: 'the parts store' });
    expect((await go<NodeBody[]>('GET', '/waiting')).map((node) => node.id)).toContain(id);
    await go('POST', `/nodes/${id}/reopen`, {});
    await go('DELETE', `/nodes/${id}/deadline`);

    const period = await go<{ id: string; title: string }>('POST', '/periods', {
      title: 'Winter 2026',
      startDate: '2025-12-08',
      endDate: '2026-03-20',
    });
    expect((await go<{ id: string }[]>('GET', '/periods?includeArchived=true')).map((entry) => entry.id)).toContain(period.id);
    expect(await go('PATCH', `/periods/${period.id}`, { endDate: '2026-03-27' })).toMatchObject({ endDate: '2026-03-27' });
    await go('PUT', `/nodes/${id}/window`, { window: { kind: 'period', periodId: h.f.periods.summerTour } });
    const carried = await go<{ carried: NodeBody[] }>('POST', `/periods/${h.f.periods.summerTour}/carry`, {
      toPeriodId: h.f.periods.autumn,
    });
    expect(carried.carried.map((node) => node.id)).toEqual([id]);
    expect((await go<{ archivedAt: string | null }>('POST', `/periods/${period.id}/archive`)).archivedAt).not.toBeNull();
    expect((await go<{ archivedAt: string | null }>('POST', `/periods/${period.id}/restore`)).archivedAt).toBeNull();

    // A relative window counts back from a date item.
    const relative = await go<{ node: NodeBody }>('PUT', `/nodes/${h.f.items.mendMarionette}/window`, {
      window: { kind: 'relative', nodeId: h.f.items.lampfest, days: 14 },
    });
    expect(relative.node).toMatchObject({ windowKind: 'relative', relativeTo: h.f.items.lampfest, effectiveStart: '2025-09-06', effectiveEnd: '2025-09-19' });
    const september = await go<{ flags: { kind: string; nodeId: string; date: string }[] }>('GET', '/timeline?from=2025-09-01&to=2025-09-30');
    expect(september.flags).toContainEqual(expect.objectContaining({ kind: 'date', nodeId: h.f.items.lampfest, date: '2025-09-20' }));
  });

  test('do next', async () => {
    const id = h.f.items.readCues;
    expect(await go('POST', '/do-next', { nodeId: id })).toMatchObject({ nodeId: id });
    const view = await go<{ limit: number; room: number; entries: { node: NodeBody }[]; candidates: object }>('GET', '/do-next');
    expect(view).toMatchObject({ limit: 5, room: 4 });
    expect(view.entries.map((entry) => entry.node.id)).toEqual([id]);
    expect(Object.keys(view.candidates)).toEqual(['openWindows', 'slipped', 'oftenRepeated']);
    expect(await go('DELETE', `/do-next/${id}`)).toEqual({ ok: true });
    expect((await go<{ entries: unknown[] }>('GET', '/do-next')).entries).toEqual([]);
  });

  test('lists', async () => {
    const list = await go<{ id: string; kind: string }>('POST', '/lists', { title: 'Before Lampfest', nodeIds: [h.f.items.readCues] });
    expect(list.kind).toBe('manual');
    expect((await go<{ title: string }[]>('GET', '/lists')).map((entry) => entry.title)).toContain('Before Lampfest');
    await go('POST', `/lists/${list.id}/entries`, { nodeId: h.f.items.mendMarionette });
    await go('POST', `/lists/${list.id}/entries/${h.f.items.mendMarionette}/reorder`, { place: 'start' });
    const view = await go<{ entries: { node: NodeBody; note: string | null; bucket: string }[] }>('GET', `/lists/${list.id}`);
    expect(view.entries.map((entry) => [entry.node.id, entry.note, entry.bucket])).toEqual([
      [h.f.items.mendMarionette, null, 'left'],
      [h.f.items.readCues, null, 'left'],
    ]);
    expect(await go('DELETE', `/lists/${list.id}/entries/${h.f.items.readCues}`)).toEqual({ ok: true });
    expect(await go('PUT', `/lists/${list.id}/title`, { title: 'Lampfest prep' })).toMatchObject({ title: 'Lampfest prep' });
    expect(await go('PUT', `/lists/${list.id}/pin`, { areaId: h.f.areas.theater })).toMatchObject({ areaId: h.f.areas.theater });
    expect(await go('PUT', `/lists/${list.id}/pin`, { areaId: null, title: 'Lampfest' })).toMatchObject({ areaId: null, title: 'Lampfest' });
    const refusedPin = await h.user.call('PUT', `/lists/${list.id}/pin`, { body: { areaId: h.f.topics.workbench, title: 'Not saved' } });
    expect([refusedPin.status, (await go<{ title: string }[]>('GET', '/lists')).map((entry) => entry.title).includes('Not saved')]).toEqual([409, false]);
    await go('PUT', `/nodes/${h.f.items.readCues}/window`, { window: { kind: 'period', periodId: h.f.periods.autumn } });
    const byPeriod = await go<{ id: string; rule: unknown }>('POST', '/lists', { title: 'Autumn jobs', kind: 'rule', rule: { periodId: h.f.periods.autumn } });
    expect(byPeriod.rule).toEqual({ periodId: h.f.periods.autumn });
    expect((await go<{ entries: { node: NodeBody }[] }>('GET', `/lists/${byPeriod.id}`)).entries.map((entry) => entry.node.id)).toContain(h.f.items.readCues);
    expect((await go<{ archivedAt: string | null }>('POST', `/lists/${list.id}/archive`)).archivedAt).not.toBeNull();
    expect((await go<{ id: string }[]>('GET', '/lists?includeArchived=false')).map((entry) => entry.id)).not.toContain(list.id);
    expect((await go<{ archivedAt: string | null }>('POST', `/lists/${list.id}/restore`)).archivedAt).toBeNull();
  });

  test('history: batches, undo, events', async () => {
    const batch = await go<{ id: string; actor: string; summary: string }>('POST', '/batches', { summary: 'Rename one thing' });
    expect(batch).toMatchObject({ actor: 'user', summary: 'Rename one thing' });
    await go('PUT', `/nodes/${h.f.items.prompterNotes}/title`, { title: 'Notes from the prompter' }, { batch: batch.id });
    expect((await go<{ id: string }[]>('GET', '/batches?limit=5')).map((entry) => entry.id)).toContain(batch.id);
    expect(await go('GET', `/batches/${batch.id}`)).toMatchObject({ id: batch.id, undoneAt: null });
    const events = await go<{ seq: number; op: string; opId: string }[]>('GET', `/events?batchId=${batch.id}`);
    expect(events.map((event) => event.op)).toEqual(['batch.start', 'node.rename']);
    const after = await go<{ seq: number }[]>('GET', `/events?afterSeq=${events[0]?.seq ?? 0}&limit=1`);
    expect(after).toHaveLength(1);
    expect(after[0]?.seq).toBeGreaterThan(events[0]?.seq ?? 0);

    const undone = await go<{ reversed: number; opId: string }>('POST', `/batches/${batch.id}/undo`);
    expect(undone.reversed).toBe(1);
    expect((await go<{ node: NodeBody }>('GET', `/nodes/${h.f.items.prompterNotes}`)).node.title).toBe("Prompter's notes on tangled strings");
    // Undoing the undo redoes the rename.
    await go('POST', `/operations/${undone.opId}/undo`);
    expect((await go<{ node: NodeBody }>('GET', `/nodes/${h.f.items.prompterNotes}`)).node.title).toBe('Notes from the prompter');
  });

  test('search, warnings, settings, shorthand', async () => {
    const hits = await go<{ kind: string; node: NodeBody | null }[]>('GET', '/search?q=marionette&limit=5');
    expect(hits.some((hit) => hit.kind === 'node' && hit.node?.id === h.f.items.mendMarionette)).toBe(true);
    const warnings = await go<{ topicWarningThreshold: number; singleItemTopics: unknown[]; crowdedAreas: unknown[]; routineCandidates: unknown[] }>(
      'GET',
      '/warnings',
    );
    expect(warnings.topicWarningThreshold).toBe(10);
    expect(warnings.singleItemTopics.length).toBeGreaterThan(0);

    expect(await go('GET', '/settings')).toMatchObject({
      do_next_limit: 5,
      timezone: 'UTC',
      timezoneSource: 'default',
      today: core.dateInTimeZone(new Date(), 'UTC'),
    });
    expect(await go('PUT', '/settings/do_next_limit', { value: 3 })).toMatchObject({ do_next_limit: 3 });
    expect((await go<{ limit: number }>('GET', '/do-next')).limit).toBe(3);
    expect(await go('PUT', '/settings/do_next_limit', { value: null })).toMatchObject({ do_next_limit: 5 });

    expect(await go('POST', '/aliases', { term: 'pp', expansion: 'passport' })).toEqual({ term: 'pp', expansion: 'passport' });
    expect((await go<{ term: string }[]>('GET', '/aliases')).map((alias) => alias.term)).toEqual(['mn', 'pp', 'sw']);
    expect(await go('DELETE', '/aliases?term=pp&expansion=passport')).toEqual({ ok: true });
    expect((await go<{ term: string }[]>('GET', '/aliases')).map((alias) => alias.term)).toEqual(['mn', 'sw']);
  });

  test('sync: what the server kept of operations it could not run, for the user only', async () => {
    const deviceId = String(h.db.prepare(`SELECT id FROM devices WHERE kind = 'phone'`).get()?.['id']);
    const opId = core.ulid();
    core.recordSyncOp(h.db, {
      opId,
      deviceId,
      actor: 'user',
      outcome: 'dropped',
      code: 'malformed',
      at: '2024-10-01T10:00:00.000Z',
      name: 'captureThought',
      input: { text: 'typed and not runnable' },
    });
    const kept = await go<core.KeptOperation[]>('GET', '/sync/kept');
    expect(kept).toMatchObject([
      { opId, code: 'malformed', name: 'captureThought', input: { text: 'typed and not runnable' }, device: { id: deviceId }, actor: 'user' },
    ]);
    for (const [method, url] of [
      ['GET', '/sync/kept'],
      ['DELETE', `/sync/kept/${opId}`],
    ] as const) {
      const refused = await h.agent.call(method, url);
      expect([url, refused.status, errorCode(refused)]).toEqual([url, 403, 'forbidden']);
    }
    await go('DELETE', `/sync/kept/${opId}`);
    expect(await go('GET', '/sync/kept')).toEqual([]);
    // The record itself stays, so a repeat of the operation is still answered; only what was typed is gone.
    expect(h.db.prepare('SELECT name, input FROM sync_ops WHERE op_id = :id').get({ id: opId })).toEqual({ name: null, input: null });
    const again = await h.user.call('DELETE', `/sync/kept/${opId}`);
    expect([again.status, errorCode(again)]).toEqual([404, 'not_found']);
  });

  test('what a device had seen cannot be said over HTTP: the base belongs to sync alone', async () => {
    const topic = h.f.topics.boatChandlery;
    const item = await go<NodeBody>('POST', '/items', { topicId: topic, title: 'made-up item for the trash' });
    addStep(h.db, { actor: 'user' }, { itemId: item.id, title: 'a step typed on it' });
    await go('POST', `/nodes/${item.id}/trash`);
    const inbox = (await go<unknown[]>('GET', '/inbox')).length;
    // In the query and in a header it is not read: what is named goes whole, with nothing kept as unseen.
    const emptied = await h.user.ok<{ nodes: number; sentToInbox: number }>('POST', '/trash/empty?baseSeq=0', {
      body: { nodeIds: [item.id] },
      headers: { 'x-atlas-base': '0', 'x-atlas-base-seq': '0' },
    });
    expect(emptied).toMatchObject({ nodes: 1, sentToInbox: 0 });
    expect((await go<unknown[]>('GET', '/inbox')).length).toBe(inbox);
    // In a body it is a field no operation has, and the context is made by the server from the token alone.
    const withBase = await h.user.call<{ thought: { id: string } }>('POST', '/thoughts', { body: { text: 'with a base', baseSeq: 0 } });
    expect(withBase.status).toBe(200);
    expect(JSON.stringify(withBase.body)).not.toContain('baseSeq');
  });

  test('the README lists every route', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const missing = routes.filter((route) => !readme.includes(`| \`${route.method} ${route.path}\` | \`${route.op}\` |`));
    expect(missing.map((route) => `${route.method} ${route.path}`)).toEqual([]);
    const listed = [...readme.matchAll(/^\| `(GET|POST|PUT|PATCH|DELETE) (\S+)` \|/gm)].map((match) => `${match[1]} ${match[2]}`);
    expect(listed.filter((key) => !routes.some((route) => `${route.method} ${route.path}` === key))).toEqual([]);
  });

  test('every route was called', () => {
    const missed = routes.filter((route) => !called.has(route)).map((route) => `${route.method} ${route.path}`);
    expect(missed).toEqual([]);
  });
});
