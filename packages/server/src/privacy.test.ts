import { UNKNOWN_ID } from '@atlas/core/fixtures';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createHarness, errorCode, type Client, type Harness } from './test/harness.js';

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  // The user marks the whole Boat area as closed to every agent.
  await h.user.ok('PATCH', `/nodes/${h.f.areas.boat}`, { body: { privacy: 'none' } });
});
afterEach(async () => {
  await h.app.close();
});

async function refused(client: Client, method: string, url: string, body?: unknown): Promise<[string, number, string | null]> {
  const reply = await client.call(method, url, body === undefined ? {} : { body });
  return [`${method} ${url}`, reply.status, errorCode(reply)];
}

/** A refusal in exactly the shape of a missing thing: 404, `not_found`, "No <what> with id <id>." */
async function missing(client: Client, method: string, url: string, body?: unknown): Promise<[string, number, string | null, boolean]> {
  const reply = await client.call(method, url, body === undefined ? {} : { body });
  const message = (reply.body as { error?: { message?: string } } | null)?.error?.message ?? '';
  return [`${method} ${url}`, reply.status, errorCode(reply), /^No [a-z ]+ with id [0-9A-Z]{26}\.$/.test(message)];
}

/** Every string in a reply body that names one of `secrets`. */
function leaks(body: unknown, secrets: readonly string[]): string[] {
  const text = JSON.stringify(body);
  return secrets.filter((secret) => text.includes(secret));
}

describe('a request marked as an agent\'s and a node marked private', () => {
  test('it cannot read the node, directly or through any list of things', async () => {
    const boat = h.f.areas.boat;
    const varnish = h.f.items.refreshVarnish;
    for (const url of [`/nodes/${varnish}`, `/nodes/${boat}`, `/areas/${boat}/tree`, `/nodes/${varnish}/events`]) {
      expect(await missing(h.agent, 'GET', url)).toEqual([`GET ${url}`, 404, 'not_found', true]);
      expect((await h.user.call('GET', url)).status).toBe(200);
    }
    // Everything in the Boat area, by id and by title, with dates and a list so the reads have something to show.
    const hiddenIds = [boat, h.f.topics.boatUpkeep, h.f.topics.boatChandlery, varnish, h.f.items.fenderRopes];
    await h.user.ok('PUT', `/nodes/${varnish}/deadline`, { body: { deadline: '2025-07-01' } });
    await h.user.ok('PUT', `/nodes/${varnish}/window`, { body: { window: { kind: 'day', date: '2025-07-02' } } });
    await h.user.ok('PUT', `/nodes/${h.f.items.fenderRopes}/window`, { body: { window: { kind: 'period', periodId: h.f.periods.summerTour } } });
    await h.user.ok('POST', '/do-next', { body: { nodeId: h.f.items.fenderRopes } });
    const titles = await Promise.all(hiddenIds.map(async (id) => (await h.user.ok<{ node: { title: string } }>('GET', `/nodes/${id}`)).node.title));
    const secrets = [...hiddenIds, ...titles];
    const lists = await h.user.ok<{ id: string }[]>('GET', '/lists?includeArchived=true');
    const reads = [
      '/areas', '/inbox', '/do-next', '/slipped', '/overdue', '/waiting', '/repeats', '/trash', '/warnings', '/batches',
      '/events?limit=5000', '/timeline?from=2025-06-01&to=2026-01-31', '/periods?includeArchived=true',
      '/lists?includeArchived=true', '/search?q=varnish', '/search?q=fender', '/items?type=task&includeDone=true&includeArchived=true',
      ...Object.values(h.f.areas).filter((id) => id !== boat).map((id) => `/areas/${id}/tree`),
      ...lists.map((list) => `/lists/${list.id}`),
    ];
    for (const url of reads) {
      const reply = await h.agent.call('GET', url);
      expect([url, reply.status === 200 || reply.status === 404, leaks(reply.body, secrets)]).toEqual([url, true, []]);
    }
    const captured = await h.agent.ok('POST', '/thoughts', { body: { text: 'varnish refresh fender ropes' } });
    expect(leaks(captured, secrets)).toEqual([]);
    expect(leaks(await h.agent.ok('POST', '/matches', { body: { text: 'varnish refresh' } }), secrets)).toEqual([]);
    expect(await h.agent.ok('POST', '/nodes/lookup', { body: { ids: hiddenIds } })).toEqual({});
    // The user sees all of it.
    expect((await h.user.ok<unknown[]>('GET', '/search?q=varnish')).length).toBeGreaterThan(0);
  });

  test('the waiting and overdue reads leave it out', async () => {
    for (const id of [h.f.items.refreshVarnish, h.f.items.plumber]) {
      await h.user.ok('PUT', `/nodes/${id}/deadline`, { body: { deadline: '2020-01-01' } });
      await h.user.ok('POST', `/nodes/${id}/waiting`, { body: {} });
    }
    for (const url of ['/waiting', '/overdue']) {
      expect((await h.agent.ok<{ id: string }[]>('GET', url)).map((node) => node.id)).toEqual([h.f.items.plumber]);
      expect((await h.user.ok<{ id: string }[]>('GET', url)).map((node) => node.id).sort()).toEqual([h.f.items.plumber, h.f.items.refreshVarnish].sort());
    }
  });

  test('it cannot change the node, or anything that belongs to it', async () => {
    const varnish = h.f.items.refreshVarnish;
    const step = await h.user.ok<{ id: string }>('POST', `/items/${varnish}/steps`, { body: { title: 'Buy a brush' } });
    const link = await h.user.ok<{ id: string }>('POST', `/nodes/${varnish}/links`, { body: { toKind: 'url', toRef: 'https://example.test' } });
    const thought = (await h.user.ok<{ thought: { id: string } }>('POST', '/thoughts', { body: { text: 'varnish again' } })).thought;
    const filed = (await h.user.ok<{ thought: { id: string } }>('POST', '/thoughts', { body: { text: 'the varnish is peeling' } })).thought;
    await h.user.ok('POST', `/thoughts/${filed.id}/resolve/same`, { body: { nodeId: varnish } });
    const before = await h.user.ok('GET', `/nodes/${varnish}`);

    const attempts: [string, string, unknown?][] = [
      ['PUT', `/nodes/${varnish}/title`, { title: 'Hacked' }],
      ['PATCH', `/nodes/${varnish}`, { privacy: 'any' }],
      ['PATCH', `/nodes/${h.f.areas.boat}`, { privacy: null }],
      ['POST', `/nodes/${varnish}/done`],
      ['POST', `/nodes/${varnish}/archive`],
      ['POST', `/nodes/${varnish}/trash`],
      ['PUT', `/nodes/${varnish}/window`, { window: { kind: 'someday' } }],
      ['PUT', `/nodes/${varnish}/deadline`, { deadline: '2025-08-01' }],
      ['POST', `/nodes/${varnish}/move`, { parentId: h.f.topics.houseJobs }],
      ['POST', `/nodes/${h.f.items.plumber}/move`, { parentId: h.f.topics.boatUpkeep }],
      ['POST', `/nodes/${varnish}/merge`, { survivorId: h.f.items.plumber }],
      ['POST', `/nodes/${h.f.items.plumber}/merge`, { survivorId: varnish }],
      ['POST', '/items', { topicId: h.f.topics.boatUpkeep, title: 'Planted' }],
      ['POST', '/topics', { areaId: h.f.areas.boat, title: 'Planted' }],
      ['POST', `/items/${varnish}/steps`, { title: 'Planted' }],
      ['PATCH', `/steps/${step.id}`, { title: 'Changed' }],
      ['DELETE', `/steps/${step.id}`],
      ['DELETE', `/links/${link.id}`],
      ['POST', `/nodes/${h.f.items.plumber}/links`, { toKind: 'node', toRef: varnish }],
      ['POST', `/nodes/${h.f.items.plumber}/related`, { otherId: varnish }],
      ['POST', '/do-next', { nodeId: varnish }],
      ['POST', '/lists', { title: 'Peek', nodeIds: [varnish] }],
      ['POST', `/thoughts/${thought.id}/resolve/same`, { nodeId: varnish }],
      ['POST', `/thoughts/${thought.id}/resolve/part`, { nodeId: varnish }],
      ['POST', `/thoughts/${thought.id}/resolve/related`, { relatedNodeId: varnish }],
      ['POST', `/thoughts/${thought.id}/resolve/new`, { as: { kind: 'item', topicId: h.f.topics.boatUpkeep } }],
      ['GET', `/thoughts/${filed.id}`],
      ['PATCH', `/thoughts/${filed.id}`, { text: 'rewritten' }],
      ['POST', `/thoughts/${filed.id}/return`],
      ['POST', `/areas/${h.f.areas.boat}/demote`, { intoAreaId: h.f.areas.house }],
      ['POST', `/topics/${h.f.topics.boatUpkeep}/promote`, {}],
    ];
    for (const [method, url, body] of attempts) {
      expect(await missing(h.agent, method, url, body)).toEqual([`${method} ${url}`, 404, 'not_found', true]);
    }
    expect(await h.user.ok('GET', `/nodes/${varnish}`)).toEqual(before);
    expect((await h.user.ok<{ status: string }>('GET', `/thoughts/${thought.id}`)).status).toBe('inbox');
    // The same agent works freely on what is not private.
    expect((await h.agent.call('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Plumber' } })).status).toBe(200);
  });

  test("it cannot see or undo the user's work on the node through history", async () => {
    const varnish = h.f.items.refreshVarnish;
    const batch = await h.user.ok<{ id: string }>('POST', '/batches', { body: { summary: 'Boat chores' } });
    await h.user.ok('PUT', `/nodes/${varnish}/title`, { body: { title: 'Refresh the varnish' }, batch: batch.id });
    const renamed = (await h.user.ok<{ opId: string; op: string }[]>('GET', `/events?batchId=${batch.id}`)).at(-1);

    const seen = await h.agent.ok<{ entity: string; entityId: string; after: { title?: string } | null }[]>('GET', '/events?limit=5000');
    expect(seen.length).toBeGreaterThan(10);
    expect(JSON.stringify(seen)).not.toMatch(/Refresh the varnish|Varnish refresh|Fender ropes/);
    expect(seen.some((event) => event.entity === 'devices')).toBe(false);
    expect((await h.user.ok<unknown[]>('GET', '/events?limit=5000')).length).toBeGreaterThan(seen.length);

    expect(await missing(h.agent, 'GET', `/batches/${batch.id}`)).toEqual([`GET /batches/${batch.id}`, 404, 'not_found', true]);
    expect(await missing(h.agent, 'POST', `/batches/${batch.id}/undo`)).toEqual([`POST /batches/${batch.id}/undo`, 404, 'not_found', true]);
    const op = renamed?.opId ?? '';
    expect(await missing(h.agent, 'POST', `/operations/${op}/undo`)).toEqual([`POST /operations/${op}/undo`, 404, 'not_found', true]);
    expect((await h.user.ok<{ node: { title: string } }>('GET', `/nodes/${varnish}`)).node.title).toBe('Refresh the varnish');
  });

  test('privacy is `any` or `none`: there is no middle level', async () => {
    const varnish = h.f.items.refreshVarnish;
    expect(await refused(h.user, 'PATCH', `/nodes/${h.f.areas.boat}`, { privacy: 'local' })).toEqual([
      `PATCH /nodes/${h.f.areas.boat}`,
      400,
      'invalid_input',
    ]);
    expect((await h.agent.call('GET', `/nodes/${varnish}`)).status).toBe(404);
    expect((await h.user.call('GET', `/nodes/${varnish}`)).status).toBe(200);
    await h.user.ok('PATCH', `/nodes/${h.f.areas.boat}`, { body: { privacy: 'any' } });
    expect((await h.agent.call('GET', `/nodes/${varnish}`)).status).toBe(200);
  });

  test('no agent can empty the trash', async () => {
    for (const agent of [h.agent, h.helper]) {
      expect(await refused(agent, 'POST', '/trash/empty')).toEqual(['POST /trash/empty', 403, 'forbidden']);
    }
    expect((await h.user.call('POST', '/trash/empty')).status).toBe(200);
  });
});

describe('privacy rules over HTTP', () => {
  test('an item under a private topic is hidden from an agent, though the area is open', async () => {
    const topic = await h.user.ok<{ id: string }>('POST', '/topics', { body: { areaId: h.f.areas.house, title: 'Papers', privacy: 'none' } });
    const item = await h.user.ok<{ id: string }>('POST', '/items', { body: { topicId: topic.id, title: 'Read the survey report' } });
    expect(await missing(h.agent, 'GET', `/nodes/${item.id}`)).toEqual([`GET /nodes/${item.id}`, 404, 'not_found', true]);
    const tree = await h.agent.ok<{ topics: { topic: { id: string } }[] }>('GET', `/areas/${h.f.areas.house}/tree`);
    expect(tree.topics.map((entry) => entry.topic.id)).not.toContain(topic.id);
    expect(await h.agent.ok('POST', '/nodes/lookup', { body: { ids: [item.id, h.f.items.plumber] } })).toEqual({
      [h.f.items.plumber]: expect.objectContaining({ id: h.f.items.plumber }),
    });
    expect((await h.user.ok<Record<string, unknown>>('POST', '/nodes/lookup', { body: { ids: [item.id] } }))[item.id]).toBeDefined();
  });

  test('only a user sets privacy: an agent gets forbidden even on a node it can see', async () => {
    const plumber = h.f.items.plumber;
    const thought = (await h.user.ok<{ thought: { id: string } }>('POST', '/thoughts', { body: { text: 'call the depot' } })).thought;
    const attempts: [string, string, unknown][] = [
      ['PATCH', `/nodes/${plumber}`, { privacy: 'none' }],
      ['POST', '/items', { topicId: h.f.topics.houseJobs, title: 'Hidden', privacy: 'none' }],
      ['POST', '/thoughts', { text: 'secret', privacy: 'none' }],
      ['PUT', `/thoughts/${thought.id}/privacy`, { privacy: 'none' }],
    ];
    for (const agent of [h.agent, h.helper]) {
      for (const [method, url, body] of attempts) {
        expect(await refused(agent, method, url, body)).toEqual([`${method} ${url}`, 403, 'forbidden']);
      }
    }
    expect((await h.user.call('PUT', `/thoughts/${thought.id}/privacy`, { body: { privacy: 'none' } })).status).toBe(200);
    expect(await missing(h.agent, 'GET', `/thoughts/${thought.id}`)).toEqual([`GET /thoughts/${thought.id}`, 404, 'not_found', true]);
    expect((await h.agent.ok<{ id: string }[]>('GET', '/inbox')).map((entry) => entry.id)).not.toContain(thought.id);
    expect(await missing(h.agent, 'POST', '/matches', { thoughtId: thought.id })).toEqual(['POST /matches', 404, 'not_found', true]);
  });

  test('an agent cannot rearrange a topic that holds something hidden, but can edit its own row', async () => {
    const hidden = await h.user.ok<{ id: string }>('POST', '/items', {
      body: { topicId: h.f.topics.houseJobs, title: 'Valuation visit', privacy: 'none' },
    });
    const topic = h.f.topics.houseJobs;
    for (const [method, url, body] of [
      ['POST', `/nodes/${topic}/archive`, undefined],
      ['POST', `/nodes/${topic}/move`, { parentId: h.f.areas.theater }],
      ['POST', `/topics/${topic}/promote`, {}],
      ['POST', `/nodes/${h.f.areas.house}/trash`, undefined],
    ] as [string, string, unknown][]) {
      expect(await refused(h.agent, method, url, body)).toEqual([`${method} ${url}`, 403, 'private']);
    }
    expect((await h.agent.call('PUT', `/nodes/${topic}/title`, { body: { title: 'Appointments' } })).status).toBe(200);
    expect((await h.agent.call('PUT', `/nodes/${topic}/window`, { body: { window: { kind: 'someday' } } })).status).toBe(200);
    expect((await h.user.ok<{ node: { parentId: string } }>('GET', `/nodes/${hidden.id}`)).node.parentId).toBe(topic);
  });

  test('a list\'s pin: a private area is missing to an agent, and a list pinned there leaves its sight', async () => {
    const boat = h.f.areas.boat;
    const list = await h.user.ok<{ id: string }>('POST', '/lists', { body: { title: 'Errands', nodeIds: [h.f.items.plumber] } });
    const pin = `/lists/${list.id}/pin`;
    expect(await missing(h.agent, 'PUT', pin, { areaId: boat })).toEqual([`PUT ${pin}`, 404, 'not_found', true]);
    expect(await h.agent.ok('PUT', pin, { body: { areaId: h.f.areas.house } })).toMatchObject({ areaId: h.f.areas.house });
    expect(await h.agent.ok('PUT', pin, { body: { areaId: null } })).toMatchObject({ areaId: null });
    // The user pins it to the private area: the agent no longer reads it, moves it, or unpins it.
    expect(await h.user.ok('PUT', pin, { body: { areaId: boat } })).toMatchObject({ areaId: boat });
    expect((await h.agent.ok<{ id: string }[]>('GET', '/lists?includeArchived=true')).map((entry) => entry.id)).not.toContain(list.id);
    expect(await missing(h.agent, 'GET', `/lists/${list.id}`)).toEqual([`GET /lists/${list.id}`, 404, 'not_found', true]);
    expect(await missing(h.agent, 'PUT', pin, { areaId: null })).toEqual([`PUT ${pin}`, 404, 'not_found', true]);
    expect(await missing(h.agent, 'PUT', pin, { areaId: h.f.areas.house })).toEqual([`PUT ${pin}`, 404, 'not_found', true]);
    expect(leaks(await h.agent.ok('GET', '/events?limit=5000'), [boat])).toEqual([]);
    expect(await h.user.ok('GET', `/lists/${list.id}`)).toMatchObject({ list: { areaId: boat } });
  });

  test('a list by a period rule shows an agent only what it may read', async () => {
    const period = h.f.periods.summerTour;
    for (const nodeId of [h.f.items.refreshVarnish, h.f.items.plumber]) {
      await h.user.ok('PUT', `/nodes/${nodeId}/window`, { body: { window: { kind: 'period', periodId: period } } });
    }
    const made = await h.agent.ok<{ id: string }>('POST', '/lists', { body: { title: 'Tour jobs', kind: 'rule', rule: { periodId: period } } });
    const ids = async (client: Client): Promise<string[]> =>
      (await client.ok<{ entries: { node: { id: string } }[] }>('GET', `/lists/${made.id}`)).entries.map((entry) => entry.node.id);
    expect(await ids(h.agent)).toEqual([h.f.items.plumber]);
    expect((await ids(h.user)).sort()).toEqual([h.f.items.refreshVarnish, h.f.items.plumber].sort());
    const unknown = await h.agent.call('POST', '/lists', { body: { title: 'No period', kind: 'rule', rule: { periodId: UNKNOWN_ID } } });
    expect([unknown.status, errorCode(unknown)]).toEqual([404, 'not_found']);
  });

  test('ids in a relative window, a list rule, and the batch header are checked', async () => {
    const varnish = h.f.items.refreshVarnish;
    await h.user.ok('PUT', `/nodes/${varnish}/deadline`, { body: { deadline: '2025-10-01' } });
    expect(
      await missing(h.agent, 'PUT', `/nodes/${h.f.items.plumber}/window`, { window: { kind: 'relative', nodeId: varnish, days: 7 } }),
    ).toEqual([`PUT /nodes/${h.f.items.plumber}/window`, 404, 'not_found', true]);
    expect(await missing(h.agent, 'POST', '/lists', { title: 'Peek', kind: 'rule', rule: { areaId: h.f.areas.boat } })).toEqual([
      'POST /lists',
      404,
      'not_found',
      true,
    ]);
    const batch = await h.user.ok<{ id: string }>('POST', '/batches', { body: { summary: 'Boat chores' } });
    await h.user.ok('PUT', `/nodes/${varnish}/title`, { body: { title: 'Refresh the varnish' }, batch: batch.id });
    const joined = await h.agent.call('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Plumber' }, batch: batch.id });
    expect([joined.status, errorCode(joined)]).toEqual([404, 'not_found']);
    // Undone or not, a hidden batch named in the header is missing to an agent, never `batch_closed`.
    await h.user.ok('POST', `/batches/${batch.id}/undo`);
    const closed = await h.agent.call('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Plumber' }, batch: batch.id });
    expect([closed.status, errorCode(closed)]).toEqual([404, 'not_found']);
    const malformed = await h.agent.call('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Plumber' }, batch: '..' });
    expect([malformed.status, errorCode(malformed)]).toEqual([400, 'invalid_input']);
  });

  test('the settings report the effective time zone, and /me names the device', async () => {
    expect(await h.agent.ok('GET', '/settings')).toMatchObject({ timezone: 'UTC' });
    expect(await refused(h.user, 'PUT', '/settings/timezone', { value: '+05:00' })).toEqual(['PUT /settings/timezone', 400, 'invalid_input']);
    expect(await h.user.ok('PUT', '/settings/timezone', { body: { value: 'America/Sao_Paulo' } })).toMatchObject({ timezone: 'America/Sao_Paulo' });
    expect(await h.agent.ok('GET', '/me')).toMatchObject({ kind: 'desktop', actor: 'agent:claude', viewer: 'agent' });
  });
});
