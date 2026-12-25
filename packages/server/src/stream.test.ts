import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createArea, createDevice, latestEventSeq, revokeDevice } from '@atlas/core';
import { createHarness, type Harness } from './test/harness.js';

/** The event stream needs a real socket, so these tests listen on a free loopback port. */

let h: Harness;
let base: string;
const open: AbortController[] = [];

beforeEach(async () => {
  h = createHarness({ config: { streamPollMs: 20, streamsPerDevice: 3 } });
  base = await h.app.listen({ host: '127.0.0.1', port: 0 });
});
afterEach(async () => {
  for (const controller of open.splice(0)) controller.abort();
  await h.app.close();
});

interface Stream {
  /** The next `seq` message, or a rejection after a second. */
  next(): Promise<number>;
}

async function connect(token: string): Promise<{ status: number; type: string | null; stream: Stream }> {
  const controller = new AbortController();
  open.push(controller);
  const response = await fetch(`${base}/events/stream`, {
    headers: { authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const next = async (): Promise<number> => {
    const deadline = Date.now() + 1000;
    for (;;) {
      const match = /event: seq\nid: (\d+)\ndata: \{"seq":(\d+)\}\n\n/.exec(buffer);
      if (match) {
        buffer = buffer.slice(match.index + match[0].length);
        expect(match[1]).toBe(match[2]);
        return Number(match[2]);
      }
      if (!reader || Date.now() > deadline) throw new Error(`No seq message. Buffer: ${JSON.stringify(buffer)}`);
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('The stream sent nothing for a second.')), 1000)),
      ]);
      if (chunk.done) throw new Error('The stream ended.');
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
  return { status: response.status, type: response.headers.get('content-type'), stream: { next } };
}

describe('GET /events/stream', () => {
  test('needs a token', async () => {
    const response = await fetch(`${base}/events/stream`);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: 'unauthorized' } });
  });

  test('says where the log is on connect, then each time it grows', async () => {
    const { status, type, stream } = await connect(h.user.token);
    expect([status, type]).toEqual([200, 'text/event-stream; charset=utf-8']);
    const start = await stream.next();
    expect(start).toBe(latestEventSeq(h.db));

    // A change made through the API.
    await fetch(`${base}/nodes/${h.f.items.refreshVarnish}/title`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${h.user.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Refresh the varnish' }),
    });
    const afterRename = await stream.next();
    expect(afterRename).toBe(start + 1);

    // A change made behind the server's back, as another process sharing the file would.
    createArea(h.db, { actor: 'user' }, { title: 'Garden', areaKind: 'area', starterTopics: true });
    const afterArea = await stream.next();
    expect(afterArea).toBe(latestEventSeq(h.db));
    expect(afterArea).toBeGreaterThan(afterRename + 1);

    // The number is where to read on from.
    const events = await (
      await fetch(`${base}/events?afterSeq=${start}`, { headers: { authorization: `Bearer ${h.user.token}` } })
    ).json();
    expect((events as { seq: number }[]).at(-1)?.seq).toBe(afterArea);
  });

  test('every connected client hears of a change, and closing the server ends the streams', async () => {
    const first = await connect(h.user.token);
    const second = await connect(h.phone.token);
    const start = await first.stream.next();
    expect(await second.stream.next()).toBe(start);
    createArea(h.db, { actor: 'user' }, { title: 'Garden', areaKind: 'area' });
    expect(await first.stream.next()).toBe(start + 1);
    expect(await second.stream.next()).toBe(start + 1);
    await h.app.close();
    await expect(first.stream.next()).rejects.toThrow(/ended/);
  });

  test('a stream opened before its device was revoked is ended, and hears nothing after', async () => {
    const old = createDevice(h.db, { actor: 'system' }, { name: 'old-phone', kind: 'phone' });
    const revoked = await connect(old.token);
    const kept = await connect(h.user.token);
    const start = await revoked.stream.next();
    expect(await kept.stream.next()).toBe(start);
    // Revoked behind the server's back, as the command line does it. The revocation is itself a change.
    revokeDevice(h.db, { actor: 'system' }, { device: old.device.id });
    await expect(revoked.stream.next()).rejects.toThrow(/ended/);
    expect(await kept.stream.next()).toBe(start + 1);
    expect((await fetch(`${base}/events/stream`, { headers: { authorization: `Bearer ${old.token}` } })).status).toBe(401);
  });

  test('a device holds a bounded number of streams: one more ends its oldest, and no other device\'s', async () => {
    const other = await connect(h.phone.token);
    const mine = [];
    for (let i = 0; i < 5; i++) mine.push(await connect(h.user.token));
    const start = await other.stream.next();
    // The two oldest of the five were ended to make room; they got their first message and then the end.
    for (const ended of mine.slice(0, 2)) {
      expect(await ended.stream.next()).toBe(start);
      await expect(ended.stream.next()).rejects.toThrow(/ended/);
    }
    createArea(h.db, { actor: 'user' }, { title: 'Garden', areaKind: 'area' });
    for (const open of mine.slice(2)) {
      expect(await open.stream.next()).toBe(start);
      expect(await open.stream.next()).toBe(start + 1);
    }
    expect(await other.stream.next()).toBe(start + 1);
  });
});
