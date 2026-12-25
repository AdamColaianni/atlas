import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runCli, type CliResult } from './cli-main.js';
import { getSettings, recordSyncOp, ulid } from '@atlas/core';
import { loadConfig } from './config.js';
import { openConfiguredDatabase } from './serve.js';

let dir: string;
let env: Record<string, string>;
let lines: string[];
let errors: string[];
const io = { out: (line: string) => lines.push(line), err: (line: string) => errors.push(line) };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'atlas-cli-'));
  env = { ATLAS_DB: join(dir, 'nested', 'atlas.db'), ATLAS_PORT: '0', ATLAS_LOG_LEVEL: 'silent' };
  lines = [];
  errors = [];
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function run(...argv: string[]): Promise<CliResult> {
  lines = [];
  errors = [];
  return runCli(argv, env, io);
}

function tokenFrom(output: string[]): string {
  return output.find((line) => line.startsWith('Token: '))?.slice('Token: '.length) ?? '';
}

describe('atlas device', () => {
  test('add prints the token once; list and revoke manage it', async () => {
    expect(await run('device', 'add', 'Laptop', '--kind', 'desktop')).toEqual({ code: 0 });
    const token = tokenFrom(lines);
    expect(token).toMatch(/^atlas_[0-9A-Z]{26}_[A-Za-z0-9_-]{43}$/);
    expect(lines.join('\n')).toContain('shown once');
    expect(lines.join('\n')).toContain('acts as the user');
    expect(await run('device', 'add', 'pocket', '--kind', 'phone')).toEqual({ code: 0 });
    expect(lines.join('\n')).toContain('acts as the user');

    expect(await run('device', 'list')).toEqual({ code: 0 });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/laptop\s+desktop\s+last seen never/);
    expect(lines[1]).toMatch(/pocket\s+phone\s+last seen never/);
    expect(lines.join('\n')).not.toContain(token);

    expect(await run('device', 'revoke', 'laptop')).toEqual({ code: 0 });
    expect(await run('device', 'list')).toEqual({ code: 0 });
    expect(lines[0]).toMatch(/laptop.*revoked/);
  });

  test('mistakes are explained and change nothing', async () => {
    expect(await run('device', 'add', 'laptop', '--kind', 'toaster')).toEqual({ code: 1 });
    expect(errors.join('\n')).toMatch(/kind/);
    expect(await run('device', 'add', 'laptop')).toEqual({ code: 1 });
    expect(await run('device', 'add', 'laptop', '--kind', 'desktop', '--viewer', 'agent')).toEqual({ code: 1 });
    // An agent has no device of its own: it acts through the desktop.
    expect(await run('device', 'add', 'claude', '--kind', 'agent')).toEqual({ code: 1 });
    expect(await run('device', 'add', 'laptop', '--colour', 'red')).toEqual({ code: 1 });
    expect(await run('device', 'revoke', 'nobody')).toEqual({ code: 1 });
    expect(errors.join('\n')).toMatch(/No device/);
    expect(await run('device')).toEqual({ code: 2 });
    expect(await run('frobnicate')).toEqual({ code: 2 });
    expect(errors.join('\n')).toContain('Usage:');
    expect(await run('device', 'list')).toEqual({ code: 0 });
    expect(lines.join('\n')).toContain('No devices yet');
    expect(await run('help')).toEqual({ code: 0 });
  });
});

describe('atlas serve', () => {
  test('listens on loopback and serves a device made at the command line', async () => {
    await run('device', 'add', 'laptop', '--kind', 'desktop');
    const token = tokenFrom(lines);
    const result = await run('serve');
    if (!('server' in result)) throw new Error(`serve did not start: ${errors.join('\n')}`);
    try {
      expect(result.server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(lines[0]).toContain(`Atlas is listening on ${result.server.url}`);
      expect(await (await fetch(`${result.server.url}/health`)).json()).toEqual({ ok: true });
      expect((await fetch(`${result.server.url}/areas`)).status).toBe(401);
      const me = await fetch(`${result.server.url}/me`, { headers: { authorization: `Bearer ${token}` } });
      expect(await me.json()).toMatchObject({ name: 'laptop', actor: 'user' });
    } finally {
      await result.server.close();
    }
  });

  test('a bad setting stops it with a readable message', async () => {
    env['ATLAS_PORT'] = 'eighty';
    expect(await run('serve')).toEqual({ code: 1 });
    expect(errors.join('\n')).toMatch(/Bad server configuration[\s\S]*ATLAS_PORT/);
  });

  test('does not start on an address that is not loopback without ATLAS_ALLOWED_HOSTS, and says which variable to set', async () => {
    env['ATLAS_HOST'] = '0.0.0.0';
    env['ATLAS_PORT'] = '0';
    expect(await run('serve')).toEqual({ code: 1 });
    expect(errors.join('\n')).toMatch(/will not listen on 0\.0\.0\.0 without ATLAS_ALLOWED_HOSTS/);
    expect(lines).toEqual([]);
    env['ATLAS_ALLOWED_HOSTS'] = 'atlas.example.com';
    const result = await run('serve');
    if (!('server' in result)) throw new Error(`serve did not start: ${errors.join('\n')}`);
    try {
      const port = new URL(result.server.url).port;
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(403);
    } finally {
      await result.server.close();
    }
  });
});

describe('atlas kept', () => {
  test('list shows what the server kept, and forget deletes one', async () => {
    expect(await run('kept', 'list')).toEqual({ code: 0 });
    expect(lines).toEqual(['The server has kept no operations.']);
    expect(await run('device', 'add', 'pocket', '--kind', 'phone')).toEqual({ code: 0 });
    const db = openConfiguredDatabase(env['ATLAS_DB'] ?? '', null);
    const deviceId = String(db.prepare('SELECT id FROM devices').get()?.['id']);
    const opId = ulid();
    const erased = ulid();
    const record = { deviceId, actor: 'user', outcome: 'dropped', at: '2024-10-01T10:00:00.000Z' } as const;
    recordSyncOp(db, { ...record, opId, code: 'internal', name: 'captureThought', input: { text: 'typed on the phone' } });
    recordSyncOp(db, { ...record, opId: erased, code: 'malformed', name: 'editThought' });
    db.close();

    expect(await run('kept', 'list')).toEqual({ code: 0 });
    const shown = lines.join('\n');
    expect(shown).toContain(opId);
    expect(shown).toMatch(/pocket\s+user\s+captureThought\s+internal/);
    expect(shown).toContain('{"text":"typed on the phone"}');
    expect(shown).toContain('its input was erased');

    expect(await run('kept', 'forget', opId)).toEqual({ code: 0 });
    expect(lines.join('\n')).toContain(opId);
    expect(await run('kept', 'list')).toEqual({ code: 0 });
    expect(lines.join('\n')).not.toContain('typed on the phone');
    // Asking again, or for an id that was never kept, is explained and changes nothing.
    expect(await run('kept', 'forget', opId)).toEqual({ code: 1 });
    expect(errors.join('\n')).toMatch(/kept/i);
    expect(await run('kept')).toEqual({ code: 2 });
    expect(await run('kept', 'forget')).toEqual({ code: 2 });
  });
});

describe('configuration', () => {
  test('defaults are loopback, CORS off, and the data folder', () => {
    expect(loadConfig({})).toMatchObject({
      host: '127.0.0.1',
      port: 4317,
      dbPath: 'data/atlas.db',
      allowedHosts: [],
      corsOrigins: [],
      bodyLimit: 1048576,
    });
    expect(
      loadConfig({ ATLAS_HOST: '0.0.0.0', ATLAS_ALLOWED_HOSTS: 'Atlas.Example.com, ', ATLAS_CORS_ORIGINS: 'https://a.example,https://b.example' }),
    ).toMatchObject({ host: '0.0.0.0', allowedHosts: ['atlas.example.com'], corsOrigins: ['https://a.example', 'https://b.example'] });
    // Off unless it is said: the header it turns on is one any client can write.
    expect(loadConfig({}).behindTunnel).toBe(false);
    expect([loadConfig({ ATLAS_BEHIND_TUNNEL: '1' }).behindTunnel, loadConfig({ ATLAS_BEHIND_TUNNEL: 'true' }).behindTunnel, loadConfig({ ATLAS_BEHIND_TUNNEL: '0' }).behindTunnel]).toEqual([true, true, false]);
    expect(() => loadConfig({ ATLAS_BEHIND_TUNNEL: 'yes please' })).toThrow(/ATLAS_BEHIND_TUNNEL/);
  });

  test('ATLAS_TIMEZONE must be an IANA zone and becomes the default for the timezone setting', () => {
    expect(loadConfig({}).timeZone).toBeNull();
    expect(loadConfig({ ATLAS_TIMEZONE: 'Pacific/Auckland' }).timeZone).toBe('Pacific/Auckland');
    for (const bad of ['+05:00', 'Mars/Olympus']) {
      expect(() => loadConfig({ ATLAS_TIMEZONE: bad })).toThrow(/ATLAS_TIMEZONE/);
    }
    const db = openConfiguredDatabase(':memory:', 'Pacific/Auckland');
    try {
      expect(getSettings(db)).toMatchObject({ timezone: 'Pacific/Auckland' });
    } finally {
      db.close();
    }
  });
});
