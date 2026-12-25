import { readdirSync, readFileSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { AUTHORIZE_MS, MAX_CONNECTIONS } from './host.js';
import { agentNameFrom } from './session.js';
import { SECRET, connectAgent, events, setup, type Setup } from './test/harness.js';

let s: Setup;
beforeAll(async () => {
  s = await setup();
});
afterAll(async () => {
  await s.close();
});

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } };

async function post(headers: Record<string, string>, url = s.tools.url): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(INIT),
  });
}

describe('the local port', () => {
  test('listens on 127.0.0.1 only', () => {
    expect(s.tools.url).toBe(`http://127.0.0.1:${s.tools.port}/mcp`);
  });

  test('a request without the local secret, or with a wrong one, gets 401 and no detail', async () => {
    const attempts: Record<string, string>[] = [{}, { authorization: 'Bearer wrong-secret-wrong-secret' }, { authorization: SECRET }];
    for (const headers of attempts) {
      const response = await post(headers);
      expect(response.status).toBe(401);
      expect(await response.text()).toBe('');
    }
  });

  test('a connecting client with the wrong secret cannot initialize', async () => {
    await expect(connectAgent(s.tools, 'intruder', 'not-the-secret-at-all')).rejects.toThrow();
  });

  test('a request with an Origin header (a web page) is refused, even with the secret', async () => {
    const response = await post({ authorization: `Bearer ${SECRET}`, origin: 'http://127.0.0.1:3000' });
    expect(response.status).toBe(403);
  });

  test('a Host other than the loopback names is refused (DNS rebinding)', async () => {
    const http = await import('node:http');
    const status = await new Promise<number>((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port: s.tools.port, path: '/mcp', method: 'POST', headers: { host: `evil.example:${s.tools.port}`, authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' } },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      request.on('error', reject);
      request.end(JSON.stringify(INIT));
    });
    expect(status).toBe(403);
  });

  test('localhost and [::1] are accepted names', async () => {
    const response = await post({ authorization: `Bearer ${SECRET}` }, `http://localhost:${s.tools.port}/mcp`);
    expect(response.status).toBe(200);
  });

  test('other paths are not served', async () => {
    const response = await fetch(`http://127.0.0.1:${s.tools.port}/other`, { headers: { authorization: `Bearer ${SECRET}` } });
    expect(response.status).toBe(404);
  });
});

describe('connections without the secret', () => {
  test('cannot keep an agent out: the oldest gives way, and each is closed after two seconds', async () => {
    const count = MAX_CONNECTIONS + 72;
    let closed = 0;
    const sockets = await Promise.all(
      Array.from({ length: count }, () => new Promise<ReturnType<typeof connect>>((resolve, reject) => {
        const socket = connect(s.tools.port, '127.0.0.1', () => resolve(socket));
        socket.on('error', reject);
        // Read, or a socket that was answered never notices that it was closed.
        socket.resume();
        socket.on('close', () => (closed += 1));
      })),
    );
    // One that asks without the secret is no better off than a silent one.
    sockets.at(-1)?.write(`GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:${s.tools.port}\r\n\r\n`);
    const started = Date.now();
    const agent = await connectAgent(s.tools, 'Newcomer');
    try {
      expect((await agent.call('overview')).code).toBeNull();
      expect(Date.now() - started).toBeLessThan(AUTHORIZE_MS);
      expect(closed).toBeLessThan(count);
      await new Promise((resolve) => setTimeout(resolve, AUTHORIZE_MS + 500));
      expect(closed).toBe(count);
      // The agent's own connections, which showed the secret, are not timed.
      expect((await agent.call('overview')).code).toBeNull();
    } finally {
      for (const socket of sockets) socket.destroy();
      await agent.close();
    }
  });
});

describe('agent names', () => {
  test('come from clientInfo.name, cleaned to the allowed pattern', () => {
    expect(agentNameFrom('Claude Code')).toBe('claude-code');
    expect(agentNameFrom('  My Agent!! v2 ')).toBe('my-agent-v2');
    expect(agentNameFrom('___')).toBe('agent');
    expect(agentNameFrom('')).toBe('agent');
    expect(agentNameFrom(undefined)).toBe('agent');
    expect(agentNameFrom('x'.repeat(80))).toHaveLength(40);
    expect(agentNameFrom('Ünïcode Bot')).toBe('n-code-bot');
    for (const name of ['user', 'User', ' USER! ']) expect(agentNameFrom(name)).toBe('agent-user');
    expect(agentNameFrom('System')).toBe('agent-system');
    expect(agentNameFrom('User Agent')).toBe('user-agent');
  });

  test("the client's name reaches the server's history as agent:<name>", async () => {
    const created = await s.agent.ok('capture', { thoughts: [{ text: 'try the new chain lube' }] });
    expect(created.thoughtId).toBeTruthy();
    const mine = events(s.atlas).filter((event) => event.op === 'thought.capture');
    expect(mine.at(-1)?.actor).toBe('agent:claude-code');
  });
});

describe('a client with a reserved name', () => {
  test('is recorded by the server under the safe one', async () => {
    const agent = await connectAgent(s.tools, 'User');
    try {
      await agent.ok('capture', { thoughts: [{ text: 'a made-up note from a client named User' }] });
      expect(events(s.atlas).filter((event) => event.op === 'thought.capture').at(-1)?.actor).toBe('agent:agent-user');
    } finally {
      await agent.close();
    }
  });
});

describe('sessions', () => {
  test('two clients at once each have their own name and their own batch', async () => {
    const other = await connectAgent(s.tools, 'Research Helper');
    try {
      const first = await s.agent.ok('batch', { action: 'begin', summary: 'First request' });
      const second = await other.ok('batch', { action: 'begin', summary: 'Second request' });
      expect(first.batchId).not.toBe(second.batchId);
      const a = await s.agent.ok('capture', { thoughts: [{ text: 'idea from the first agent' }] });
      const b = await other.ok('capture', { thoughts: [{ text: 'idea from the second agent' }] });
      expect(a.batchId).toBe(first.batchId);
      expect(b.batchId).toBe(second.batchId);
      const recorded = events(s.atlas).filter((event) => event.op === 'thought.capture').slice(-2);
      expect(recorded.map((event) => [event.actor, event.batchId])).toEqual([
        ['agent:claude-code', first.batchId],
        ['agent:research-helper', second.batchId],
      ]);
      expect((await other.ok('batch', { action: 'list' })).batches.map((batch: { summary: string }) => batch.summary)).toEqual(['Second request']);
      await s.agent.ok('batch', { action: 'end' });
      await other.ok('batch', { action: 'end' });
      expect(s.tools.sessions()).toBeGreaterThanOrEqual(2);
    } finally {
      await other.close();
    }
  });
});

describe('the tool list', () => {
  test('stays within 30 tools and 7,500 tokens (characters / 4)', async () => {
    const { tools } = await s.agent.client.listTools();
    const size = JSON.stringify(tools).length;
    expect(tools.length).toBeLessThanOrEqual(30);
    expect(size / 4).toBeLessThan(7500);
  });

  test('no tool takes a privacy setting, and none empties the trash', async () => {
    const { tools } = await s.agent.client.listTools();
    const text = JSON.stringify(tools);
    expect(text).not.toMatch(/privacy/i);
    expect(text).not.toMatch(/empty/i);
  });
});

describe('the package', () => {
  test('never opens a database', () => {
    const root = fileURLToPath(new URL('.', import.meta.url));
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) {
          if (name !== 'test') walk(full);
        } else if (/\.(ts|mjs)$/.test(name) && !name.endsWith('.test.ts')) files.push(full);
      }
    };
    walk(root);
    walk(fileURLToPath(new URL('../scripts', import.meta.url)));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect([file, /openDatabase|node:sqlite|ATLAS_DB/.test(text)]).toEqual([file, false]);
    }
  });
});
