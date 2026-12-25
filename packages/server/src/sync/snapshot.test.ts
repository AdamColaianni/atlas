import { gunzipSync } from 'node:zlib';
import { exportSnapshot, revokeDevice, snapshotLineSchema } from '@atlas/core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createHarness, errorCode, HOST, type Harness } from '../test/harness.js';
import { acceptsGzip } from './routes.js';

/** `GET /sync/snapshot`: who may take one, and that it is exactly `exportSnapshot`. */

let h: Harness;
beforeEach(() => {
  h = createHarness();
});
afterEach(async () => {
  await h.app.close();
});

function lines(text: string): unknown[] {
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as unknown);
}

describe('GET /sync/snapshot', () => {
  test('is the same lines exportSnapshot gives, one consistent point of the log', async () => {
    await h.user.ok('POST', '/thoughts', { body: { text: 'measure the oar blades' } });
    const reply = await h.app.inject({ method: 'GET', url: '/sync/snapshot', headers: { host: HOST, authorization: `Bearer ${h.user.token}` } });
    expect(reply.statusCode).toBe(200);
    expect(reply.headers['content-type']).toBe('application/x-ndjson; charset=utf-8');
    expect(reply.headers['content-encoding']).toBeUndefined();
    const served = lines(reply.body);
    expect(served).toEqual(JSON.parse(JSON.stringify(exportSnapshot(h.db))));
    for (const line of served) snapshotLineSchema.parse(line);
    const header = served[0] as { type: string; seq: number };
    const events = served.filter((line) => (line as { table?: string }).table === 'events') as { row: { seq: number } }[];
    expect(header.type).toBe('header');
    expect(Math.max(...events.map((line) => line.row.seq))).toBe(header.seq);
    expect(reply.body).not.toContain('token_hash');
    expect(served.at(-1)).toEqual({ type: 'end', rows: served.length - 2 });
  });

  test('is gzip-compressed when the client accepts it', async () => {
    const reply = await h.app.inject({
      method: 'GET',
      url: '/sync/snapshot',
      headers: { host: HOST, authorization: `Bearer ${h.phone.token}`, 'accept-encoding': 'br;q=1, gzip;q=0.8' },
    });
    expect(reply.statusCode).toBe(200);
    expect(reply.headers['content-encoding']).toBe('gzip');
    expect(String(reply.headers['vary'])).toContain('Accept-Encoding');
    const text = gunzipSync(reply.rawPayload).toString('utf8');
    expect(lines(text)).toEqual(JSON.parse(JSON.stringify(exportSnapshot(h.db))));
    expect(reply.rawPayload.length).toBeLessThan(text.length);
  });

  test('needs a valid, unrevoked device token', async () => {
    expect((await h.raw('GET', '/sync/snapshot')).status).toBe(401);
    revokeDevice(h.db, { actor: 'system' }, { device: h.phone.device.id });
    const revoked = await h.phone.call('GET', '/sync/snapshot');
    expect([revoked.status, errorCode(revoked)]).toEqual([401, 'unauthorized']);
  });

  test('is never served to a request marked for an agent', async () => {
    for (const client of [h.agent, h.helper, h.agentOnDesk2]) {
      const reply = await client.call('GET', '/sync/snapshot');
      expect([reply.status, errorCode(reply)]).toEqual([403, 'forbidden']);
      expect(JSON.stringify(reply.body)).not.toContain('"row"');
    }
    // A phone may not mark a request at all.
    const phone = await h.phone.call('GET', '/sync/snapshot', { headers: { 'x-atlas-agent': 'claude' } });
    expect([phone.status, errorCode(phone)]).toEqual([403, 'forbidden']);
  });

  test('Accept-Encoding is read by token and weight', () => {
    expect(acceptsGzip('gzip')).toBe(true);
    expect(acceptsGzip('deflate, gzip;q=0.5')).toBe(true);
    expect(acceptsGzip(['br', 'GZIP'])).toBe(true);
    expect(acceptsGzip('gzip;q=0')).toBe(false);
    expect(acceptsGzip('identity')).toBe(false);
    expect(acceptsGzip(undefined)).toBe(false);
  });
});
