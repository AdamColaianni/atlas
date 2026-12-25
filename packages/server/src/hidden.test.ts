import { DO_NEXT_LIST_ID, captureThought, ulid } from '@atlas/core';
import { buildHiddenWorld, UNKNOWN_ID, type HiddenWorld } from '@atlas/core/fixtures';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { routes } from './routes/index.js';
import { createHarness, errorCode, type Harness, type Reply } from './test/harness.js';

/**
 * An agent must learn nothing about what is hidden from it. These tests build
 * hidden things of every kind, each carrying a marker string, then call every
 * read as an agent and look for the marker, the hidden ids, and the hidden dates.
 */

let h: Harness;
let w: HiddenWorld;
let today: string;
beforeEach(async () => {
  h = createHarness();
  today = (await h.user.ok<{ today: string }>('GET', '/settings')).today;
  w = buildHiddenWorld(h.f, today);
});
afterEach(async () => {
  await h.app.close();
});

const NOT_FOUND = /^No [a-z ]+ with id [0-9A-Z]{26}\.$/;

function hiddenIds(): string[] {
  return Object.values(w.hidden).flat();
}

/** The marker, hidden ids, and hidden dates found in a reply, apart from an id the caller sent itself. */
function leaks(reply: Reply, sent: string | null = null): string[] {
  const text = JSON.stringify(reply.body);
  return [w.marker, w.hiddenMonth, ...hiddenIds()].filter((secret) => secret !== sent && text.includes(secret));
}

/** A refusal shaped exactly like a missing thing. */
function isMissing(reply: Reply): boolean {
  const message = (reply.body as { error?: { message?: string } } | null)?.error?.message ?? '';
  return reply.status === 404 && errorCode(reply) === 'not_found' && NOT_FOUND.test(message);
}

/** Query strings for every GET route. A new GET route fails the sweep until it is listed here. */
function queriesFor(path: string): string[] {
  const ids = (key: string, values: readonly string[]): string[] => values.map((id) => `?${key}=${id}`);
  const table: Record<string, string[]> = {
    '/areas': [''],
    '/areas/:id/tree': [''],
    '/items': ['?includeArchived=true&includeDone=true', '?type=task&includeArchived=true&includeDone=true'],
    '/nodes/:id': [''],
    '/nodes/:id/events': ['?limit=5000'],
    '/waiting': [''],
    '/trash': [''],
    '/inbox': [''],
    '/inbox/matches': ['', '?offset=1&limit=200'],
    '/thoughts/:id': [''],
    '/thoughts/:id/scrub-targets': [''],
    '/sync/kept': [''],
    '/slipped': [''],
    '/overdue': [''],
    '/repeats': ['', '?minimum=1'],
    '/timeline': [`?from=${addMonths(today, -2)}&to=${addMonths(today, 6)}`, `?from=${addMonths(`${w.hiddenMonth}-15`, -1)}&to=${addMonths(`${w.hiddenMonth}-15`, 1)}`],
    '/periods': ['?includeArchived=true'],
    '/do-next': [''],
    '/lists': ['?includeArchived=true'],
    '/lists/:id': [''],
    '/batches': ['?limit=500'],
    '/batches/:id': [''],
    '/events': [
      '?limit=5000',
      ...['nodes', 'thoughts', 'steps', 'links', 'lists', 'list_entries', 'batches', 'attachments', 'devices'].map((entity) => `?entity=${entity}&limit=5000`),
      ...ids('entityId', [...hiddenIds(), ...Object.values(w.visible).flat()]),
      ...ids('batchId', [...w.hidden.batches, ...w.visible.batches]),
      ...ids('opId', w.hidden.ops),
      ...ids('deviceId', [h.user.device.id, h.phone.device.id, h.desk2.device.id, UNKNOWN_ID]),
    ],
    '/search': [`?q=${w.marker}&includeTrashed=true`, '?q=varnish&includeTrashed=true', '?q=valuation', '?q=papers', '?q=brush'],
    '/warnings': [''],
    '/settings': [''],
    '/aliases': [''],
  };
  const queries = table[path];
  if (queries === undefined) throw new Error(`Add ${path} to the hidden-world sweep.`);
  return queries;
}

function addMonths(date: string, months: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

describe('every read, as an agent, over a world with hidden things of every kind', () => {
  test('every GET route answers without a marker, a hidden id, or a hidden date', async () => {
    const visible = [...Object.values(w.visible).flat(), DO_NEXT_LIST_ID];
    const hidden = hiddenIds();
    const problems: string[] = [];
    const gets = [...routes.filter((route) => route.method === 'GET').map((route) => route.path), '/me', '/health'];
    const userOnly = new Set(routes.filter((route) => route.method === 'GET' && route.userOnly === true).map((route) => route.path));
    let calls = 0;
    for (const path of gets) {
      const queries = path === '/me' || path === '/health' ? [''] : queriesFor(path);
      const params = path.match(/:[a-z]+/g) ?? [];
      if (params.some((param) => param !== ':id')) throw new Error(`Fill ${path} in the hidden-world sweep.`);
      const fills = params.length === 0 ? [{ id: null, hidden: false }] : [
        ...visible.map((id) => ({ id, hidden: false })),
        ...hidden.map((id) => ({ id, hidden: true })),
      ];
      for (const fill of fills) {
        for (const query of queries) {
          const url = (fill.id === null ? path : path.replace(':id', fill.id)) + query;
          const reply = await h.agent.call('GET', url);
          calls += 1;
          // A route only the user may call refuses an agent the same way for every id, hidden or not.
          if (userOnly.has(path)) {
            if (reply.status !== 403 || errorCode(reply) !== 'forbidden') problems.push(`${url}: ${reply.status}, expected forbidden`);
          } else if (fill.hidden && !isMissing(reply)) problems.push(`${url}: ${reply.status} ${JSON.stringify(reply.body).slice(0, 200)}`);
          if (reply.status >= 500) problems.push(`${url}: ${reply.status}`);
          const found = leaks(reply, fill.id);
          if (found.length > 0) problems.push(`${url}: leaks ${found.join(', ')}`);
        }
      }
    }
    expect(problems).toEqual([]);
    expect(calls).toBeGreaterThan(300);
  });

  test("the Inbox's matches: the user is matched to hidden nodes, an agent to none of them", async () => {
    // Readable by the agent, and worded like nodes it may not read.
    const thought = captureThought(h.f.db, h.f.ctx, { text: 'varnish refresh', matchLimit: 0 }).thought.id;
    type Matches = { thoughtId: string; closest: { node: { id: string } } | null }[];
    const user = await h.user.ok<Matches>('GET', '/inbox/matches');
    expect(hiddenIds()).toContain(user.find((entry) => entry.thoughtId === thought)?.closest?.node.id);
    expect(JSON.stringify(user)).toContain(w.marker);

    const reply = await h.agent.call('GET', '/inbox/matches');
    expect([reply.status, leaks(reply)]).toEqual([200, []]);
    const agent = reply.body as Matches;
    expect(agent.find((entry) => entry.thoughtId === thought)).toEqual({ thoughtId: thought, closest: null });
    // The agent's answer covers its own Inbox: the private thought is not in it.
    expect(agent.map((entry) => entry.thoughtId)).toEqual((await h.agent.ok<{ id: string }[]>('GET', '/inbox')).map((one) => one.id));
    expect(user.length).toBeGreaterThan(agent.length);
    expect((await h.agent.call('GET', '/inbox/matches?limit=201')).status).toBe(400);
  });

  test('the reads that take a body leak nothing either', async () => {
    const replies = [
      await h.agent.call('POST', '/nodes/lookup', { body: { ids: [...hiddenIds(), ...w.visible.items] } }),
      await h.agent.call('POST', '/matches', { body: { text: `${w.marker} varnish refresh fender valuation papers survey report` } }),
      await h.agent.call('POST', '/thoughts', { body: { text: `${w.marker} varnish refresh fender valuation`, matchLimit: 50 } }),
    ];
    for (const reply of replies) expect([reply.status, leaks(reply).filter((found) => found !== w.marker || reply.status !== 200)]).toEqual([200, []]);
    // The thought just captured echoes its own text, which is the agent's; nothing else carries the marker.
    const captured = replies[2]?.body as { matches: unknown[] };
    expect(JSON.stringify(captured.matches)).not.toContain(w.marker);
    expect(leaks(replies[0] as Reply)).toEqual([]);
    expect(leaks(replies[1] as Reply)).toEqual([]);
  });

  test('the user sees the same world in full, so the sweep has something to miss', async () => {
    const reads = ['/events?limit=5000', `/search?q=${w.marker}&includeTrashed=true`, '/lists?includeArchived=true', `/nodes/${w.anchored.future}`];
    const text = JSON.stringify(await Promise.all(reads.map((url) => h.user.ok('GET', url))));
    expect(text).toContain(w.marker);
    expect(text).toContain(w.hiddenMonth);
    for (const id of [h.f.areas.boat, ...w.hidden.batches]) expect(text).toContain(id);
  });
});

describe('stored ids cannot be forged or followed into hidden places', () => {
  test('the reserved keys in fields cannot be set or changed through edit or create', async () => {
    const forged = [
      { wasTopic: { areaId: h.f.areas.boat } },
      { wasArea: { areaKind: 'asset' } },
      { promotedFromTopic: h.f.topics.boatUpkeep },
      { promotedFromType: 'task' },
    ];
    for (const fields of forged) {
      for (const client of [h.agent, h.user]) {
        const edit = await client.call('PATCH', `/nodes/${w.promoted}`, { body: { fields } });
        expect([JSON.stringify(fields), edit.status, errorCode(edit)]).toEqual([JSON.stringify(fields), 400, 'invalid_input']);
        const made = await client.call('POST', '/items', { body: { topicId: h.f.topics.houseJobs, title: 'Planted', fields } });
        expect([made.status, errorCode(made)]).toEqual([400, 'invalid_input']);
      }
    }
    // Ordinary fields still work, and the stored reserved keys survive an edit that leaves them out.
    await h.user.ok('PATCH', `/nodes/${w.promoted}`, { body: { fields: { color: 'blue' } } });
    const raw = h.db.prepare('SELECT fields FROM nodes WHERE id = ?').get(w.promoted) as { fields: string };
    expect(JSON.parse(raw.fields)).toMatchObject({ color: 'blue', wasTopic: { areaId: h.f.areas.boat } });
  });

  test('an agent never sees a remembered id, and a default demote does not follow it into a hidden area', async () => {
    const node = await h.agent.ok<{ node: { fields: Record<string, unknown> } }>('GET', `/nodes/${w.promoted}`);
    expect(node.node.fields).toEqual({});
    const demoted = await h.agent.call('POST', `/areas/${w.promoted}/demote`, { body: {} });
    expect([demoted.status, errorCode(demoted), leaks(demoted)]).toEqual([409, 'cannot_demote', []]);
    expect(JSON.stringify(demoted.body)).not.toContain('Boat');
    const user = await h.user.ok<{ node: { parentId: string } }>('POST', `/areas/${w.promoted}/demote`, { body: {} });
    expect(JSON.stringify(user)).toContain(h.f.areas.boat);
  });

  test('a demote whose remembered destination is hidden names nothing hidden', async () => {
    // The user promotes an item out of a hidden-from-agents topic's sibling, then hides where it came from.
    const topic = await h.user.ok<{ id: string }>('POST', '/topics', { body: { areaId: h.f.areas.house, title: `${w.marker} Secret plans` } });
    const item = await h.user.ok<{ id: string }>('POST', '/items', { body: { topicId: topic.id, title: 'Plan the trip' } });
    await h.user.ok('POST', `/items/${item.id}/promote`);
    await h.user.ok('POST', `/nodes/${item.id}/move`, { body: { parentId: h.f.areas.theater } });
    await h.user.ok('PATCH', `/nodes/${topic.id}`, { body: { privacy: 'none' } });
    const demoted = await h.agent.call('POST', `/topics/${item.id}/demote`, { body: {} });
    expect([demoted.status, errorCode(demoted)]).toEqual([409, 'cannot_demote']);
    expect(JSON.stringify(demoted.body)).not.toMatch(new RegExp(`${w.marker}|${topic.id}`));
    expect((await h.agent.ok<{ node: { fields: Record<string, unknown> } }>('GET', `/nodes/${item.id}`)).node.fields).toEqual({});
  });
});

describe('the event log leaves out what is hidden', () => {
  test('a batch that touched anything hidden is hidden whole, with its summary', async () => {
    const events = await h.agent.ok<{ entity: string; entityId: string; batchId: string | null }[]>('GET', '/events?entity=batches&limit=5000');
    expect(events.map((event) => event.entityId)).toContain(w.visible.batches[0]);
    for (const batch of w.hidden.batches) {
      expect(events.some((event) => event.entityId === batch || event.batchId === batch)).toBe(false);
      expect(isMissing(await h.agent.call('GET', `/batches/${batch}`))).toBe(true);
      // Asked by batch, a hidden batch has no events to show, exactly like an unknown one.
      expect(await h.agent.ok('GET', `/events?batchId=${batch}`)).toEqual(await h.agent.ok('GET', `/events?batchId=${UNKNOWN_ID}`));
    }
    const listed = await h.agent.ok<{ id: string }[]>('GET', '/batches?limit=500');
    expect(listed.map((batch) => batch.id)).toEqual(expect.arrayContaining([...w.visible.batches]));
    for (const batch of w.hidden.batches) expect(listed.map((entry) => entry.id)).not.toContain(batch);
  });

  test('list and list entry events follow the list and every node they name', async () => {
    const events = await h.agent.ok<{ entity: string; entityId: string }[]>('GET', '/events?limit=5000');
    for (const list of w.hidden.lists) expect(events.some((event) => event.entityId === list)).toBe(false);
    const entries = events.filter((event) => event.entity === 'list_entries');
    expect(entries.length).toBeGreaterThan(0);
    expect(JSON.stringify(entries)).not.toMatch(new RegExp(hiddenIds().join('|')));
  });

  test('an old event with the retired `local` privacy is hidden', async () => {
    const events = await h.agent.ok<unknown[]>('GET', `/events?entityId=${h.f.items.walnutLoaf}`);
    expect(JSON.stringify(events)).not.toContain(w.marker);
    expect(JSON.stringify(await h.user.ok('GET', `/events?entityId=${h.f.items.walnutLoaf}`))).toContain(w.marker);
  });
});

describe('the device on events and batches', () => {
  test('an agent learns nothing new through the device field or the device filter', async () => {
    // The second desktop, "loft", changes only hidden things, inside and outside a batch.
    const hiddenItem = w.hidden.items[0] ?? '';
    await h.desk2.ok('PUT', `/nodes/${hiddenItem}/title`, { body: { title: 'Quiet rename' } });
    const batch = await h.desk2.ok<{ id: string }>('POST', '/batches', { body: { summary: 'Loft work' } });
    await h.desk2.ok('PUT', `/nodes/${hiddenItem}/title`, { body: { title: 'Quieter rename' }, batch: batch.id });
    const loft = h.desk2.device.id;

    // Asked by that device, the agent gets what it gets for a device that does not exist: nothing.
    const byLoft = await h.agent.call('GET', `/events?deviceId=${loft}`);
    expect([byLoft.status, byLoft.body]).toEqual([200, []]);
    expect(byLoft.body).toEqual(await h.agent.ok('GET', `/events?deviceId=${UNKNOWN_ID}`));
    // Nowhere in the agent's history or batches does the device that only touched hidden things appear.
    for (const url of ['/events?limit=5000', '/batches?limit=500', `/nodes/${h.f.items.plumber}/events`]) {
      const text = JSON.stringify(await h.agent.ok('GET', url));
      expect([url, text.includes(loft), text.includes('loft'), text.includes(batch.id)]).toEqual([url, false, false, false]);
    }
    expect(isMissing(await h.agent.call('GET', `/batches/${batch.id}`))).toBe(true);
    // The user sees all of it, with the device.
    const userView = await h.user.ok<{ device: { id: string; name: string } | null }[]>('GET', `/events?deviceId=${loft}`);
    expect(userView.map((event) => event.device)).toEqual(userView.map(() => ({ id: loft, name: 'loft' })));
    expect(userView.length).toBe(3);

    // A visible change from the same device shows the agent that device, and only on that change.
    await h.desk2.ok('PUT', `/nodes/${h.f.items.watering}/title`, { body: { title: 'Watering, upstairs' } });
    const seen = await h.agent.ok<{ entityId: string; device: { id: string; name: string } | null }[]>('GET', `/events?deviceId=${loft}`);
    expect(seen.map((event) => [event.entityId, event.device])).toEqual([[h.f.items.watering, { id: loft, name: 'loft' }]]);
    // Events about devices stay hidden, whoever asks for them by entity or by device.
    expect(await h.agent.ok('GET', '/events?entity=devices&limit=5000')).toEqual([]);
    expect(JSON.stringify(await h.agent.ok('GET', '/events?limit=5000'))).not.toContain('"entity":"devices"');
  });
});

describe('a visible window counted from a hidden anchor', () => {
  test('shows no anchor and no dates, and is never slipped or a candidate', async () => {
    const { future, ended, open } = w.anchored;
    for (const id of [future, ended, open]) {
      const { node } = await h.agent.ok<{ node: Record<string, unknown> }>('GET', `/nodes/${id}`);
      expect([id, node['relativeTo'], node['effectiveStart'], node['effectiveEnd'], node['slipped']]).toEqual([id, null, null, null, false]);
    }
    const user = await h.user.ok<{ node: Record<string, unknown> }>('GET', `/nodes/${ended}`);
    expect(user.node['slipped']).toBe(true);
    expect((await h.user.ok<{ id: string }[]>('GET', '/slipped')).map((node) => node.id)).toContain(ended);
    expect((await h.agent.ok<{ id: string }[]>('GET', '/slipped')).map((node) => node.id)).not.toContain(ended);
    expect(JSON.stringify(await h.user.ok('GET', '/do-next'))).toContain(open);
    expect(JSON.stringify(await h.agent.ok('GET', '/do-next'))).not.toContain(open);
    const slip = await h.agent.call('POST', `/nodes/${ended}/slip`, { body: { decision: { kind: 'new_window', window: { kind: 'someday' } } } });
    expect([slip.status, errorCode(slip)]).toEqual([409, 'not_slipped']);
    const added = await h.agent.ok<{ note: string | null }>('POST', '/do-next', { body: { nodeId: future } });
    expect(added.note).toBeNull();
  });
});

describe('undo across actors', () => {
  test("an agent undoes only its own work; the user undoes anyone's", async () => {
    const userBatch = w.visible.batches[0] ?? '';
    const refused = await h.agent.call('POST', `/batches/${userBatch}/undo`);
    expect([refused.status, errorCode(refused)]).toEqual([403, 'forbidden']);
    const userOp = (await h.user.ok<{ opId: string }[]>('GET', `/events?batchId=${userBatch}`))[0]?.opId ?? '';
    const refusedOp = await h.agent.call('POST', `/operations/${userOp}/undo`);
    expect([refusedOp.status, errorCode(refusedOp)]).toEqual([403, 'forbidden']);

    const helperBatch = await h.helper.ok<{ id: string }>('POST', '/batches', { body: { summary: 'Helper work' } });
    await h.helper.ok('PUT', `/nodes/${h.f.items.watering}/title`, { body: { title: 'Watering day' }, batch: helperBatch.id });
    expect(errorCode(await h.agent.call('POST', `/batches/${helperBatch.id}/undo`))).toBe('forbidden');

    const own = await h.agent.ok<{ id: string }>('POST', '/batches', { body: { summary: 'Mine' } });
    await h.agent.ok('PUT', `/nodes/${h.f.items.watering}/title`, { body: { title: 'Watering, upstairs' }, batch: own.id });
    expect((await h.agent.call('POST', `/batches/${own.id}/undo`)).status).toBe(200);
    expect((await h.user.call('POST', `/batches/${helperBatch.id}/undo`)).status).toBe(200);
    expect((await h.user.call('POST', `/batches/${userBatch}/undo`)).status).toBe(200);
  });
});

describe('an answer does not tell whether a hidden thing exists', () => {
  test('finishing the last visible task says the project may be finished, whatever is hidden in it', async () => {
    const project = await h.user.ok<{ id: string }>('POST', '/topics', { body: { areaId: h.f.areas.theater, title: 'Ship the poster', isProject: true } });
    const last = await h.user.ok<{ id: string }>('POST', '/items', { body: { topicId: project.id, title: 'Print it', itemType: 'task' } });
    await h.user.ok('POST', '/items', { body: { topicId: project.id, title: `${w.marker} quiet task`, itemType: 'task', privacy: 'none' } });
    const done = await h.agent.ok<{ projectMayBeFinished: string | null }>('POST', `/nodes/${last.id}/done`);
    expect(done.projectMayBeFinished).toBe(project.id);
  });

  test('placing before a hidden sibling answers as placing before an unknown one', async () => {
    const hiddenSibling = w.hidden.items.find((id) => id !== h.f.items.refreshVarnish && id !== h.f.items.fenderRopes) ?? '';
    const valuation = w.hidden.items[3] ?? hiddenSibling;
    const answer = async (before: string): Promise<[number, string | null, string]> => {
      const reply = await h.agent.call('POST', `/nodes/${h.f.items.plumber}/reorder`, { body: { place: { before } } });
      return [reply.status, errorCode(reply), ((reply.body as { error: { message: string } }).error.message).replace(before, 'ID')];
    };
    expect(await answer(valuation)).toEqual(await answer(UNKNOWN_ID));
    const entry = async (before: string): Promise<[number, string | null]> => {
      const reply = await h.agent.call('POST', `/lists/${w.visible.lists[0]}/entries`, { body: { nodeId: h.f.items.watering, place: { before } } });
      return [reply.status, errorCode(reply)];
    };
    expect(await entry(h.f.items.refreshVarnish)).toEqual(await entry(UNKNOWN_ID));
  });

  test('every kind of hidden thing reads as missing, with the message an unknown id gets', async () => {
    const asks: [string, string, (id: string) => string, unknown?][] = [
      ['node', w.hidden.items[0] ?? '', (id) => `/nodes/${id}`],
      ['thought', w.hidden.thoughts[0] ?? '', (id) => `/thoughts/${id}`],
      ['filed thought', w.hidden.thoughts[1] ?? '', (id) => `/thoughts/${id}`],
      ['step', w.hidden.steps[0] ?? '', (id) => `/steps/${id}`, { title: 'x' }],
      ['link', w.hidden.links[0] ?? '', (id) => `/links/${id}`],
      ['list', w.hidden.lists[0] ?? '', (id) => `/lists/${id}`],
      ['batch', w.hidden.batches[0] ?? '', (id) => `/batches/${id}`],
      ['operation', w.hidden.ops[0] ?? '', (id) => `/operations/${id}/undo`],
    ];
    for (const [what, id, url, body] of asks) {
      const method = what === 'step' ? 'PATCH' : what === 'link' ? 'DELETE' : what === 'operation' ? 'POST' : 'GET';
      const call = (target: string): Promise<Reply> => h.agent.call(method, url(target), body === undefined ? {} : { body });
      const hidden = await call(id);
      const unknown = await call(UNKNOWN_ID);
      const shape = (reply: Reply, target: string): unknown[] => [
        reply.status,
        errorCode(reply),
        (reply.body as { error: { message: string } }).error.message.replace(target, 'ID'),
      ];
      expect([what, ...shape(hidden, id)]).toEqual([what, ...shape(unknown, UNKNOWN_ID)]);
      expect([what, isMissing(hidden)]).toEqual([what, true]);
    }
    const header = await h.agent.call('PUT', `/nodes/${h.f.items.watering}/title`, { body: { title: 'Watering' }, batch: w.hidden.batches[0] ?? '' });
    const unknownHeader = await h.agent.call('PUT', `/nodes/${h.f.items.watering}/title`, { body: { title: 'Watering' }, batch: UNKNOWN_ID });
    expect([header.status, errorCode(header)]).toEqual([unknownHeader.status, errorCode(unknownHeader)]);
  });
});

describe('ids in paths', () => {
  test('a malformed id is refused before anything reads it', async () => {
    for (const url of ['/nodes/not-an-id', '/nodes/%2E%2E', '/thoughts/abc', '/lists/..%2Fevents', `/batches/${'0'.repeat(25)}`]) {
      const reply = await h.agent.call('GET', url);
      expect([url, reply.status < 500, reply.status === 200]).toEqual([url, true, false]);
    }
    expect(errorCode(await h.agent.call('GET', '/nodes/not-an-id'))).toBe('invalid_input');
    expect((await h.agent.call('GET', `/lists/${DO_NEXT_LIST_ID}`)).status).toBe(200);
  });
});

describe('the device a thought came from', () => {
  test('is the device whose token sent it, whatever the body says', async () => {
    const sent = await h.agent.ok<{ thought: { device: string } }>('POST', '/thoughts', { body: { text: 'oar balance', device: 'pocket' } });
    expect(sent.thought.device).toBe('laptop');
    const phone = await h.phone.ok<{ thought: { device: string } }>('POST', '/thoughts', { body: { text: 'oar balance', device: 'laptop' } });
    expect(phone.thought.device).toBe('pocket');
  });
});

describe('undoing a change to something Atlas no longer keeps', () => {
  test('is a clean conflict, not a server error', async () => {
    const op = ulid();
    h.db
      .prepare(
        `INSERT INTO events (id, at, actor, op_id, op, entity, entity_id, before, after)
         VALUES (?, ?, 'user', ?, 'marker.add', 'markers', ?, NULL, ?)`,
      )
      .run(ulid(), new Date().toISOString(), op, ulid(), JSON.stringify({ title: 'Old marker' }));
    const reply = await h.user.call('POST', `/operations/${op}/undo`);
    expect([reply.status, errorCode(reply)]).toEqual([409, 'undo_conflict']);
  });
});

describe('settings and aliases', () => {
  test('an agent sets only the time zone, and adds aliases but never removes them', async () => {
    const limit = await h.agent.call('PUT', '/settings/do_next_limit', { body: { value: 50 } });
    expect([limit.status, errorCode(limit)]).toEqual([403, 'forbidden']);
    expect((await h.agent.call('PUT', '/settings/timezone', { body: { value: 'America/Sao_Paulo' } })).status).toBe(200);
    expect((await h.user.call('PUT', '/settings/do_next_limit', { body: { value: 7 } })).status).toBe(200);
    expect((await h.agent.call('POST', '/aliases', { body: { term: 'zq', expansion: 'zero quota' } })).status).toBe(200);
    const removed = await h.agent.call('DELETE', '/aliases', { body: { term: 'mn', expansion: 'marionette' } });
    expect([removed.status, errorCode(removed)]).toEqual([403, 'forbidden']);
    expect((await h.user.call('DELETE', '/aliases', { body: { term: 'mn', expansion: 'marionette' } })).status).toBe(200);
  });
});

describe('the merge rule', () => {
  test('merging a private node into an open one makes the survivor private', async () => {
    const survivor = h.f.items.watering;
    await h.user.ok('POST', `/nodes/${h.f.items.refreshVarnish}/merge`, { body: { survivorId: survivor } });
    expect((await h.user.ok<{ node: { privacy: string | null } }>('GET', `/nodes/${survivor}`)).node.privacy).toBe('none');
    expect(isMissing(await h.agent.call('GET', `/nodes/${survivor}`))).toBe(true);
    expect(isMissing(await h.agent.call('GET', `/nodes/${h.f.items.refreshVarnish}`))).toBe(true);
    const events = await h.agent.ok('GET', '/events?limit=5000');
    expect(JSON.stringify(events)).not.toContain(w.marker);
    // Merging two open nodes leaves the survivor open.
    await h.user.ok('POST', `/nodes/${w.anchored.open}/merge`, { body: { survivorId: w.anchored.ended } });
    expect((await h.agent.call('GET', `/nodes/${w.anchored.ended}`)).status).toBe(200);
  });
});

test('the fixture world names hidden things of every kind', () => {
  for (const [kind, ids] of Object.entries(w.hidden)) expect([kind, ids.length > 0]).toEqual([kind, true]);
});
