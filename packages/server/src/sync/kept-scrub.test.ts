import { PROTOCOL_VERSION, currentSchemaVersion, listKeptOperations, ulid, type OpMessage, type ResultMessage } from '@atlas/core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createHarness, type Harness } from '../test/harness.js';
import { SyncHub } from './hub.js';
import { connectMemory, type MemoryClient } from './memory.js';

/**
 * A scrub must remove the text everywhere, the inputs the server kept of
 * refused operations included. The server keeps such an input whole, so the
 * scrub sees all of it; these tests run the real scrub
 * (`POST /thoughts/:id/scrub`) against inputs as large as the socket takes.
 */

let h: Harness;
let hub: SyncHub;
let device: MemoryClient;

beforeEach(async () => {
  h = createHarness();
  hub = new SyncHub(h.db);
  device = connectMemory(hub, { device: h.phone.device });
  device.send({ type: 'hello', protocol: PROTOCOL_VERSION, schemaVersion: currentSchemaVersion(h.db), lastSeq: 0 });
  await device.waitFor((message) => message.type === 'caught-up');
});
afterEach(async () => {
  hub.close();
  await h.app.close();
});

/** Sends an operation the server refuses (its node id is not an id) and keeps. Returns its id. */
async function refused(fields: Record<string, unknown>): Promise<string> {
  const op: OpMessage = { type: 'op', opId: ulid(), name: 'renameNode', input: { nodeId: 'not-an-id', ...fields }, at: new Date().toISOString(), base: 0 };
  device.send(op);
  const result = (await device.waitFor((message) => message.type === 'result' && message.opId === op.opId)) as ResultMessage;
  expect(result).toMatchObject({ outcome: 'dropped', code: 'malformed' });
  return op.opId;
}

const keptInput = (opId: string): unknown => listKeptOperations(h.db, { limit: 1000 }).find((entry) => entry.opId === opId)?.input;

/** Made-up words that no filler holds, a few to a line. */
function secretOf(lines: number, seed: number): string {
  let state = seed;
  const word = (): string => {
    let out = 'q';
    for (let i = 0; i < 9; i++) {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      out += 'bcdfghjklmnpqrstvwxz'[state % 20];
    }
    return out;
  };
  return Array.from({ length: lines }, () => Array.from({ length: 6 }, word).join(' ')).join('\n');
}

const filler = (chars: number): string => 'filler filler filler\n'.repeat(Math.ceil(chars / 21)).slice(0, chars - 1) + '\n';

describe('a scrub and the inputs the server kept of refused operations', () => {
  test('a copy of the secret in an input just under 1 MiB is erased: whole, without its first line, and with its first line edited', async () => {
    const secret = secretOf(40, 7);
    const rest = secret.split('\n').slice(1).join('\n');
    const copies = {
      whole: secret,
      'without its first line': rest,
      'with its first line edited': `changed ${secret.split(' ').slice(1).join(' ')}`,
    };
    // Each copy sits far into a text of about a million characters, where a cut would lose it.
    const ops = new Map<string, string>();
    for (const [name, copy] of Object.entries(copies)) {
      const input = { title: `${filler(600_000)}${copy}\n${filler(390_000)}` };
      const opId = await refused(input);
      expect(keptInput(opId), name).toEqual({ nodeId: 'not-an-id', ...input });
      ops.set(name, opId);
    }
    // One that holds none of it is left alone.
    const unrelated = await refused({ title: filler(1000) });
    const captured = await h.user.ok<{ thought: { id: string } }>('POST', '/thoughts', { body: { text: secret } });
    await h.user.ok('POST', `/thoughts/${captured.thought.id}/scrub`, { body: {} });
    for (const [name, opId] of ops) expect(keptInput(opId), name).toBeNull();
    expect(keptInput(unrelated)).toEqual({ nodeId: 'not-an-id', title: filler(1000) });
    // Nothing the server keeps holds a word of the secret any more.
    const left = JSON.stringify(listKeptOperations(h.db, { limit: 1000 }));
    expect((secret.match(/q[a-z]{9}/g) ?? []).filter((word) => left.includes(word))).toEqual([]);
  }, 120_000);

  test('once a device\'s share is used up, what is stored for a refused input holds none of its text, so there is nothing for a scrub to miss', async () => {
    hub.close();
    hub = new SyncHub(h.db, { keptCharsPerDevice: 10_000 });
    device = connectMemory(hub, { device: h.phone.device });
    device.send({ type: 'hello', protocol: PROTOCOL_VERSION, schemaVersion: currentSchemaVersion(h.db), lastSeq: 0 });
    await device.waitFor((message) => message.type === 'caught-up');
    const secret = secretOf(40, 11);
    await refused({ title: filler(9000) });
    const over = await refused({ title: `${filler(5000)}${secret}` });
    const after = await refused({ title: secret.split('\n')[0] });
    expect(keptInput(over)).toEqual({ notKeptByServer: { chars: expect.any(Number) as number, why: expect.any(String) as string } });
    expect(Object.keys(keptInput(after) as object)).toEqual(['notKeptByServer']);
    const stored = JSON.stringify(listKeptOperations(h.db, { limit: 1000 }));
    expect((secret.match(/q[a-z]{9}/g) ?? []).filter((word) => stored.includes(word))).toEqual([]);
  });
});
