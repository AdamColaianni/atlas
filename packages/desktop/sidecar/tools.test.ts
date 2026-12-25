import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, test } from 'vitest';
import { closeDatabase, createDevice, listEvents, openDatabase, revokeDevice } from '@atlas/core';
import { buildApp, defaultConfig } from '@atlas/server';
import { connectAgent, type Agent } from '../../mcp/src/test/harness.ts';
import { run } from './run.ts';
import { COPY_EVERY_MS, type RunningSidecar, type SidecarOptions } from './sidecar.ts';
import { cleanUp, home, onCleanUp, page, scratchDirectory, start, until, type Home } from './testing.ts';

/**
 * The agent tools as the app hosts them: over the sidecar's own copy, with
 * a real MCP client on their port and the real server on the other side of
 * the sync. Everything typed here is made up.
 */

afterEach(cleanUp);

const HOSTED = { backoff: { initialMs: 20, maxMs: 80, factor: 2 }, agentTools: { port: 0 } } satisfies Partial<SidecarOptions>;
const configured = (at: Home): { agentTools?: { secret?: string } } & Record<string, unknown> => JSON.parse(readFileSync(at.configFile, 'utf8'));
const localSecret = (at: Home): string => configured(at).agentTools?.secret ?? '';

async function server() {
  const db = openDatabase(join(scratchDirectory(), 'server.db'), { timeZone: 'UTC' });
  const config = { ...defaultConfig, port: 0, logLevel: 'silent' as const, streamPollMs: 25 };
  let app = buildApp({ db, config });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  onCleanUp(() => void app.close().then(() => closeDatabase(db)));
  return {
    url,
    db,
    down: () => app.close(),
    up: async () => {
      app = buildApp({ db, config });
      await app.listen({ host: '127.0.0.1', port: Number(new URL(url).port) });
    },
  };
}

function write(at: Home, settings: Record<string, unknown>): void {
  mkdirSync(dirname(at.configFile), { recursive: true, mode: 0o700 });
  writeFileSync(at.configFile, JSON.stringify(settings), { mode: 0o600 });
}

async function agentOf(sidecar: RunningSidecar, at: Home): Promise<Agent> {
  const agent = await connectAgent({ url: sidecar.toolsUrl ?? '' }, 'Claude Code', localSecret(at));
  onCleanUp(() => void agent.client.close());
  return agent;
}

/** A sidecar that has synced once with a server that has a laptop and holds one area. */
async function synced(more: Partial<SidecarOptions> = {}) {
  const hub = await server();
  const { token } = createDevice(hub.db, { actor: 'system' }, { name: 'laptop', kind: 'desktop' });
  const at = home();
  write(at, { serverUrl: hub.url, token });
  const sidecar = await start(at, { ...HOSTED, ...more });
  await until('the copy is live', () => sidecar.status() === 'live');
  return { hub, at, sidecar, agent: await agentOf(sidecar, at) };
}

describe('an agent on the app’s copy', () => {
  test('changes things while the server is away; the window sees them at once, and the server records them as the agent’s from this desktop', async () => {
    const { hub, sidecar, agent } = await synced();
    const { facade } = await page(sidecar);
    await hub.down();
    await until('the copy is offline', () => sidecar.status() !== 'live');

    const begun = await agent.ok('batch', { action: 'begin', summary: 'Set up the garden' });
    const area = await agent.ok('create', { kind: 'area', title: 'Garden', children: ['Beds'] });
    await agent.ok('capture', { thoughts: [{ text: 'order tulip bulbs', place: { how: 'new', parentId: area.children[0].id } }] });
    expect((await facade.read('listAreas')).map(({ area: { title } }) => title)).toEqual(['Garden']);
    // Its own work, undone before anyone else has heard of it.
    const slip = await agent.ok('batch', { action: 'begin', summary: 'A mistake' });
    await agent.ok('edit', { nodeId: area.created.id, title: 'Gradne' });
    await agent.ok('batch', { action: 'undo', batchId: slip.batchId });
    expect((await facade.read('listAreas'))[0]?.area.title).toBe('Garden');
    expect(listEvents(hub.db, { limit: 5000 }).filter((event) => event.actor.startsWith('agent:'))).toEqual([]);

    await hub.up();
    await until('nothing waits', async () => (await facade.state()).status === 'live' && (await facade.state()).pending === 0);
    const events = listEvents(hub.db, { limit: 5000 }).filter((event) => event.actor !== 'system' && event.op !== 'seed');
    expect([...new Set(events.map((event) => `${event.actor} on ${event.device?.name}`))]).toEqual(['agent:claude-code on laptop']);
    expect(events.filter((event) => event.op === 'node.create').every((event) => event.batchId === begun.batchId)).toBe(true);
    expect(events.find((event) => event.entity === 'thoughts')?.after).toMatchObject({ text: 'order tulip bulbs', device: 'laptop', source: 'agent' });
  });

  test('keeps working when the device’s token is revoked, and before any server is set it reads and changes nothing', async () => {
    const { hub, sidecar, agent } = await synced();
    revokeDevice(hub.db, { actor: 'system' }, { device: 'laptop' });
    await until('sync stops', () => sidecar.status() === 'signed-out');
    expect((await agent.call('capture', { thoughts: [{ text: 'still kept' }] })).code).toBeNull();

    const at = home();
    const alone = await start(at, HOSTED);
    const early = await agentOf(alone, at);
    expect((await early.ok('overview')).inbox).toBe(0);
    expect((await early.call('capture', { thoughts: [{ text: 'too early' }] })).code).toBe('forbidden');
    expect((await early.ok('inbox')).items).toEqual([]);
  });

  test('goes on in a batch of the new device when the token is replaced', async () => {
    const { hub, sidecar, agent } = await synced();
    const { facade } = await page(sidecar);
    const first = await agent.ok('capture', { thoughts: [{ text: 'before' }] });
    await until('nothing waits', async () => (await facade.state()).pending === 0);
    const next = createDevice(hub.db, { actor: 'system' }, { name: 'laptop-again', kind: 'desktop' });
    await facade.host('replaceDeviceToken', { token: next.token });
    await until('the server has confirmed the new device', () => sidecar.status() === 'live');
    const second = await agent.ok('capture', { thoughts: [{ text: 'after' }] });
    expect(second.batchId).not.toBe(first.batchId);
    // The first is another device's now.
    expect((await agent.call('batch', { action: 'undo', batchId: first.batchId })).code).toBe('forbidden');
  });
});

describe('a token replaced while the server is away', () => {
  test.each(['desktop', 'phone'] as const)('of a %s: agents read and change nothing until the server has said what it is', async (kind) => {
    const { hub, at, sidecar, agent } = await synced();
    const { facade } = await page(sidecar);
    const next = createDevice(hub.db, { actor: 'system' }, { name: 'another', kind });
    await hub.down();
    await until('the copy is offline', () => sidecar.status() !== 'live');
    // Never replaced, and confirmed long ago: being offline alone refuses nothing.
    await agent.ok('capture', { thoughts: [{ text: 'before' }] });
    await facade.host('replaceDeviceToken', { token: next.token });
    const refused = await agent.call('capture', { thoughts: [{ text: 'too early' }] });
    expect(refused.code).toBe('device_unconfirmed');
    expect(refused.data.error.message).toContain('has not confirmed');
    expect((await agent.ok('inbox')).items).toHaveLength(1);
    // Closing and opening the app in between changes nothing about that.
    await sidecar.stop();
    const again = await start(at, HOSTED);
    const later = await agentOf(again, at);
    expect((await later.call('batch', { action: 'begin', summary: 'Too early' })).code).toBe('device_unconfirmed');

    await hub.up();
    await until('the copy is live', () => again.status() === 'live');
    expect((await later.call('capture', { thoughts: [{ text: 'after' }] })).code).toBe(kind === 'desktop' ? null : 'forbidden');
  });
});

describe('the local secret', () => {
  test('is made once, kept in the owner’s file, and never told to the page, a log, or an answer', async () => {
    const at = home();
    const said: string[] = [];
    const copied: string[] = [];
    let copying = (secret: string): Promise<boolean> => Promise.resolve(copied.push(secret) > 0);
    const listen = { debug: (line: string) => said.push(line), complain: (line: string) => said.push(line) };
    const sidecar = await start(at, { ...HOSTED, ...listen, copySecret: (secret) => copying(secret), copyEveryMs: 0 });
    const secret = localSecret(at);
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(statSync(at.configFile).mode & 0o777).toBe(0o600);

    const mine = await page(sidecar);
    expect(await mine.facade.host('getAgentTools')).toEqual({ running: true, port: Number(new URL(sidecar.toolsUrl ?? '').port) });
    expect(await mine.facade.host('copyAgentToolsSecret')).toEqual({ copied: true });
    expect(copied).toEqual([secret]);
    // The shell says no, or breaks with the secret in its words: the page hears that it failed, and nothing more.
    for (const broken of [() => Promise.resolve(false), (text: string) => Promise.reject(new Error(`no clipboard for ${text}`))]) {
      copying = broken;
      await expect(mine.facade.host('copyAgentToolsSecret')).rejects.toMatchObject({ code: 'copy_failed', message: 'The local secret could not be copied.' });
    }
    const agent = await agentOf(sidecar, at);
    await agent.call('capture', { thoughts: [{ text: 'x' }] });
    const answers = (await agent.call('settings')).text;

    // Without it, and with the page's secret in its place, the port says nothing.
    for (const authorization of [undefined, `Bearer ${sidecar.secret}`]) {
      const refused = await fetch(sidecar.toolsUrl ?? '', { method: 'POST', body: '{}', headers: authorization === undefined ? {} : { authorization } });
      expect([refused.status, await refused.text()]).toEqual([401, '']);
    }
    expect([...said, ...mine.heard, answers].join('\n')).not.toContain(secret);
    await sidecar.stop();
    await start(at, HOSTED);
    expect(localSecret(at)).toBe(secret);
  });

  test('is copied at most once every three seconds, however often the page asks', async () => {
    let copies = 0;
    const copySecret = (): Promise<boolean> => Promise.resolve(++copies > 0);
    const { facade } = await page(await start(home(), { ...HOSTED, copySecret }));
    const ask = (): Promise<string> => facade.host('copyAgentToolsSecret').then(() => 'copied', (error: unknown) => (error as { code: string }).code);
    expect(await Promise.all([ask(), ask(), ask()])).toEqual(['copied', 'copied_just_now', 'copied_just_now']);
    expect(copies).toBe(1);
    expect(COPY_EVERY_MS).toBe(3000);
    await new Promise((resolve) => setTimeout(resolve, COPY_EVERY_MS + 50));
    expect([await ask(), copies]).toEqual(['copied', 2]);
  });

  test('goes to the shell on the sidecar’s own pipe, and the answer comes back on the other', async () => {
    const directory = scratchDirectory();
    const lines: string[] = [];
    const errors: string[] = [];
    const stdin = new PassThrough();
    await run({
      env: { XDG_DATA_HOME: join(directory, 'data'), XDG_CONFIG_HOME: join(directory, 'config'), HOME: directory, ATLAS_DEBUG: '1' },
      nodeVersion: process.versions.node,
      stdin,
      say: (line) => lines.push(line),
      complain: (line) => errors.push(line),
      onSignal: () => undefined,
      exit: () => undefined,
      agentTools: { port: 0 },
    });
    onCleanUp(() => stdin.end());
    const { secret } = (JSON.parse(readFileSync(join(directory, 'config', 'atlas', 'config.json'), 'utf8')) as { agentTools: { secret: string } }).agentTools;
    const mine = await page(JSON.parse(lines[0] ?? '') as { url: string; secret: string });
    // A question about the server is open: copying does not answer it, and is not kept waiting by it.
    const address = mine.facade.host('setServerUrl', { url: 'https://atlas.example.com' }).catch((error: unknown) => (error as { code: string }).code);
    await until('the shell is asked about the server', () => lines.length === 2);
    const copy = mine.facade.host('copyAgentToolsSecret');
    await until('the shell is asked to copy', () => lines.length === 3);
    const asked = JSON.parse(lines[2] ?? '') as { id: number };
    expect(asked).toEqual({ ask: 'copy', id: asked.id, text: secret });
    stdin.write(`${JSON.stringify({ answer: asked.id, yes: true })}\n`);
    expect(await copy).toEqual({ copied: true });
    stdin.write(`${JSON.stringify({ answer: (JSON.parse(lines[1] ?? '') as { id: number }).id, yes: false })}\n`);
    expect(await address).toBe('not_confirmed');
    expect([lines[0], lines[1], ...errors, ...mine.heard].join('\n')).not.toContain(secret);
  });

  test('when the port is taken or the file is not right, Atlas runs without the tools and says so without the secret', async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    onCleanUp(() => void taken.close());
    const { port } = taken.address() as { port: number };
    for (const agentTools of [{ port, secret: 'a-made-up-local-secret' }, { secret: 'made-up with-spaces' }]) {
      const at = home();
      write(at, { agentTools });
      const said: string[] = [];
      const sidecar = await start(at, { ...HOSTED, agentTools: undefined, complain: (line) => said.push(line) } as Partial<SidecarOptions>);
      expect(sidecar.toolsUrl).toBeNull();
      const { facade } = await page(sidecar);
      expect(await facade.host('getAgentTools')).toEqual({ running: false, port: null });
      await expect(facade.host('copyAgentToolsSecret')).rejects.toMatchObject({ code: 'tools_not_running' });
      expect(await facade.read('listAreas')).toEqual([]);
      expect(said).toEqual([expect.stringContaining('the agent tools are not running')]);
      expect(said.join('\n')).not.toContain('made-up');
      expect(configured(at)).toEqual({ agentTools });
    }
  });
});
