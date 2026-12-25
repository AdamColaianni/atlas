import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as createTcpServer, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { closeDatabase, createDevice, listEvents, listInbox, openDatabase, revokeDevice, type AtlasDb } from '@atlas/core';
import { buildApp, defaultConfig } from '@atlas/server';
import { cleanUp, home, onCleanUp, page, scratchDirectory, start, until, type Home, type Page } from './testing.ts';
import type { SidecarOptions } from './sidecar.ts';

/**
 * The sidecar against the real Atlas server (`packages/server`), over real
 * sockets on this machine: pairing, syncing both ways, coming back after
 * the server was away, a revoked token, a new token, a wrong address, and
 * where the token is and is not. Everything typed here is made up.
 */

afterEach(cleanUp);

const FAST = { backoff: { initialMs: 20, maxMs: 80, factor: 2 } } satisfies Partial<SidecarOptions>;

interface TestServer {
  readonly url: string;
  /** The server's database as it is open now (`loseEverythingSince` opens it again). */
  readonly db: AtlasDb;
  /** Keeps the database file as it is at this moment. */
  keep(): string;
  /** Stops the server, puts the kept file back, and starts it again on the same address: it has lost every commit since. */
  loseEverythingSince(kept: string): Promise<void>;
  /** Adds a device and returns its token. */
  device(name: string): { id: string; token: string };
  revoke(name: string): void;
  /** Stops answering; the database stays. */
  down(): Promise<void>;
  /** Answers again, on the same address. */
  up(): Promise<void>;
  /** The thoughts the server holds, with the device each came from. */
  thoughts(): { text: string; device: string | null }[];
}

async function server(): Promise<TestServer> {
  const file = join(scratchDirectory(), 'server.db');
  let db = openDatabase(file, { timeZone: 'UTC' });
  const config = { ...defaultConfig, port: 0, logLevel: 'silent' as const, streamPollMs: 25 };
  let app = buildApp({ db, config });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const port = Number(new URL(url).port);
  let listening = true;
  onCleanUp(() => {
    void (listening ? app.close() : Promise.resolve()).then(() => closeDatabase(db));
  });
  const down = async (): Promise<void> => {
    listening = false;
    await app.close();
  };
  const up = async (): Promise<void> => {
    app = buildApp({ db, config });
    await app.listen({ host: '127.0.0.1', port });
    listening = true;
  };
  return {
    url,
    get db() {
      return db;
    },
    keep: () => {
      // Everything committed so far goes into the main file, which is then copied.
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      const kept = `${file}.kept`;
      copyFileSync(file, kept);
      return kept;
    },
    loseEverythingSince: async (kept) => {
      await down();
      closeDatabase(db);
      for (const suffix of ['-wal', '-shm']) rmSync(file + suffix, { force: true });
      copyFileSync(kept, file);
      db = openDatabase(file, { timeZone: 'UTC' });
      await up();
    },
    device: (name) => {
      const made = createDevice(db, { actor: 'system' }, { name, kind: 'desktop' });
      return { id: made.device.id, token: made.token };
    },
    revoke: (name) => void revokeDevice(db, { actor: 'system' }, { device: name }),
    down,
    up,
    thoughts: () =>
      listEvents(db, { entity: 'thoughts', limit: 5000 })
        .filter((event) => event.before === null)
        .map((event) => ({ text: String(event.after?.['text']), device: event.device?.id ?? null })),
  };
}

/** A sidecar already told its server and token, as a later launch finds them: in the file. */
function configured(at: Home, settings: Record<string, unknown>): void {
  mkdirSync(dirname(at.configFile), { recursive: true, mode: 0o700 });
  writeFileSync(at.configFile, JSON.stringify(settings), { mode: 0o600 });
}

/** Something that listens where a server would, and keeps what it is sent: the request lines and their `Authorization`. */
async function listener(): Promise<{ readonly url: string; readonly heard: { line: string; authorization: string | null }[] }> {
  const heard: { line: string; authorization: string | null }[] = [];
  const keep = (request: { method?: string; url?: string; headers: Record<string, unknown> }): void => {
    heard.push({ line: `${request.method} ${request.url}`, authorization: typeof request.headers['authorization'] === 'string' ? request.headers['authorization'] : null });
  };
  const http = createServer((request, response) => {
    keep(request);
    response.writeHead(404).end();
  });
  http.on('upgrade', (request, socket) => {
    keep(request);
    socket.destroy();
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  onCleanUp(() => {
    http.closeAllConnections();
    http.close();
  });
  const address = http.address();
  return { url: `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`, heard };
}

const status = async (one: Page): Promise<string> => (await one.facade.state()).status;
const pending = async (one: Page): Promise<number> => (await one.facade.state()).pending;
const inbox = async (one: Page): Promise<string[]> => (await one.facade.read('listInbox')).map((thought) => thought.text).sort();
const capture = (one: Page, text: string): Promise<unknown> => one.facade.run('captureThought', { text, matchLimit: 0 });
const mode = (path: string): number => statSync(path).mode & 0o777;

describe('pairing', () => {
  test('a copy made offline is told its server and token by the page, and what it held is sent as that device', async () => {
    const hub = await server();
    const laptop = hub.device('laptop');
    const at = home();
    const sidecar = await start(at, FAST);
    const mine = await page(sidecar);
    await capture(mine, 'written before there was a server');
    expect(await mine.facade.state()).toMatchObject({ status: 'offline', pending: 1 });
    expect(existsSync(at.configFile)).toBe(false);

    // The address alone changes nothing: there is no token yet.
    expect(await mine.facade.host('setServerUrl', { url: `${hub.url}/` })).toEqual({ serverUrl: hub.url, tokenSet: false });
    expect(await status(mine)).toBe('offline');
    expect(await mine.facade.host('replaceDeviceToken', { token: `  ${laptop.token}\n` })).toEqual({ serverUrl: hub.url, tokenSet: true });
    await until('the copy is live with nothing waiting', async () => (await status(mine)) === 'live' && (await pending(mine)) === 0);

    // The server has the thought, under the real device, and knows no made-up one.
    expect(hub.thoughts()).toEqual([{ text: 'written before there was a server', device: laptop.id }]);
    expect(hub.db.prepare('SELECT id FROM devices').all().map((row) => row['id'])).toEqual([laptop.id]);
    // And the copy shows the device as the server names it.
    expect((await mine.facade.read('listDevices', { includeRevoked: true })).map((device) => [device.name, device.thisDevice])).toEqual([['laptop', true]]);
    expect(await inbox(mine)).toEqual(['written before there was a server']);

    // The next launch finds both in the file and connects by itself.
    await sidecar.stop();
    const again = await start(at, FAST);
    const later = await page(again);
    expect(await later.facade.host('getConnection')).toEqual({ serverUrl: hub.url, tokenSet: true });
    await until('the next launch is live', async () => (await status(later)) === 'live');
  });

  test('two devices: a change on one appears on the other, both ways', async () => {
    const hub = await server();
    const homes = [home(), home()] as const;
    configured(homes[0], { serverUrl: hub.url, token: hub.device('laptop').token });
    configured(homes[1], { serverUrl: hub.url, token: hub.device('desk').token });
    const laptop = await page(await start(homes[0], FAST));
    const desk = await page(await start(homes[1], FAST));
    await until('both are live', async () => (await status(laptop)) === 'live' && (await status(desk)) === 'live');

    await capture(laptop, 'from the laptop');
    await until('the desk has it', async () => (await inbox(desk)).includes('from the laptop'));
    await capture(desk, 'from the desk');
    await until('the laptop has it', async () => (await inbox(laptop)).includes('from the desk'));
    expect(await inbox(laptop)).toEqual(await inbox(desk));
    expect(await pending(laptop)).toBe(0);
    // The page was told of the change the other device made, without asking.
    expect(laptop.heard.some((line) => line.includes('"kind":"change"') && line.includes('"source":"server"'))).toBe(true);
  });

  test('changes made while the server is away are sent when it is back', async () => {
    const hub = await server();
    const homes = [home(), home()] as const;
    configured(homes[0], { serverUrl: hub.url, token: hub.device('laptop').token });
    configured(homes[1], { serverUrl: hub.url, token: hub.device('desk').token });
    const laptop = await page(await start(homes[0], FAST));
    const desk = await page(await start(homes[1], FAST));
    await until('both are live', async () => (await status(laptop)) === 'live' && (await status(desk)) === 'live');

    await hub.down();
    await until('the laptop knows it is not connected', async () => (await status(laptop)) !== 'live');
    await capture(laptop, 'made while away, one');
    await capture(laptop, 'made while away, two');
    expect(await pending(laptop)).toBe(2);
    expect(await inbox(laptop)).toEqual(['made while away, one', 'made while away, two']);

    await hub.up();
    await until('the laptop has sent them', async () => (await status(laptop)) === 'live' && (await pending(laptop)) === 0, 10_000);
    await until('the desk has them', async () => (await inbox(desk)).length === 2, 10_000);
    expect(hub.thoughts().map((thought) => thought.text).sort()).toEqual(['made while away, one', 'made while away, two']);
  });
});

describe('a token the server no longer takes', () => {
  test('a revoked token ends as signed-out with the queue kept, and a new token sends the queue as the new device', async () => {
    const hub = await server();
    const first = hub.device('laptop');
    const at = home();
    configured(at, { serverUrl: hub.url, token: first.token });
    const sidecar = await start(at, FAST);
    const mine = await page(sidecar);
    await until('it is live', async () => (await status(mine)) === 'live');
    await capture(mine, 'sent as the first device');
    await until('it is sent', async () => (await pending(mine)) === 0);

    hub.revoke('laptop');
    await until('the copy knows its token is refused', async () => (await status(mine)) === 'signed-out');
    await capture(mine, 'made after the token was revoked');
    expect(await mine.facade.state()).toMatchObject({ status: 'signed-out', pending: 1 });
    expect(hub.thoughts()).toHaveLength(1);

    // It does not keep knocking: signed out waits for a new token. And the queue outlasts a restart.
    await sidecar.stop();
    const again = await start(at, FAST);
    const back = await page(again);
    await until('the next launch is signed out too', async () => (await status(back)) === 'signed-out');
    expect(await pending(back)).toBe(1);
    expect(await inbox(back)).toEqual(['made after the token was revoked', 'sent as the first device']);

    // A new token names a new device. The copy goes to it, and what was waiting is sent as that device.
    const second = hub.device('laptop');
    expect(second.id).not.toBe(first.id);
    expect(await back.facade.host('replaceDeviceToken', { token: second.token })).toEqual({ serverUrl: hub.url, tokenSet: true });
    await until('it is live again with nothing waiting', async () => (await status(back)) === 'live' && (await pending(back)) === 0);
    expect(hub.thoughts()).toEqual([
      { text: 'sent as the first device', device: first.id },
      { text: 'made after the token was revoked', device: second.id },
    ]);
    expect(await inbox(back)).toEqual(['made after the token was revoked', 'sent as the first device']);
    await capture(back, 'made as the second device');
    await until('that is sent too', async () => (await pending(back)) === 0);
    expect(hub.thoughts().at(-1)).toEqual({ text: 'made as the second device', device: second.id });
  });

  test('a token the server never issued ends as signed-out, and the copy still works', async () => {
    const hub = await server();
    const at = home();
    configured(at, { serverUrl: hub.url, token: `atlas_${hub.device('laptop').id}_${'w'.repeat(43)}` });
    const mine = await page(await start(at, FAST));
    await until('it is signed out', async () => (await status(mine)) === 'signed-out');
    await capture(mine, 'kept here');
    expect(await mine.facade.state()).toMatchObject({ status: 'signed-out', pending: 1 });
  });
});

describe('an address that does not answer', () => {
  test('the copy stays offline, keeps trying with longer waits, and takes changes meanwhile', async () => {
    const hub = await server();
    const token = hub.device('laptop').token;
    await hub.down();
    const at = home();
    configured(at, { serverUrl: hub.url, token });
    const lines: string[] = [];
    const mine = await page(await start(at, { ...FAST, debug: (line) => lines.push(line) }));
    const seen = new Set<string>();
    const tries = (): number => lines.filter((line) => line.startsWith('sync: connecting')).length;
    await until('it has tried four times', async () => (seen.add(await status(mine)), tries() >= 4), 10_000);
    expect([...seen].every((one) => one === 'offline' || one === 'connecting')).toBe(true);
    await capture(mine, 'made with no server to be found');
    expect(await pending(mine)).toBe(1);
    // It is found again when it answers.
    await hub.up();
    await until('it is live', async () => (await status(mine)) === 'live' && (await pending(mine)) === 0, 10_000);
  });
});

describe('the settings the page may change', () => {
  test('an address that is not https, or not an address, is refused and nothing is written', async () => {
    const at = home();
    const mine = await page(await start(at, FAST));
    for (const url of [
      'http://atlas.example.com',
      'ftp://atlas.example.com',
      'atlas.example.com',
      'https://someone:secret@atlas.example.com',
      'ws://127.0.0.1:4317',
      // Nothing after the server's own address: a path, a query, or a fragment could carry text out.
      'https://atlas.example.com/carried/out',
      'https://atlas.example.com//',
      'https://atlas.example.com/?q=carried',
      'https://atlas.example.com/?',
      'https://atlas.example.com/#carried',
      'https://atlas.example.com/%2e%2e/x',
      // A name too long to be read whole in the box that asks about it.
      `https://atlas.example.com.${'a'.repeat(83)}.evil.example`,
      `https://${'a'.repeat(63)}.${'b'.repeat(37)}`,
    ]) {
      await expect(mine.facade.host('setServerUrl', { url }), url).rejects.toMatchObject({ code: 'invalid_server_url' });
    }
    expect(existsSync(at.configFile)).toBe(false);
    // https anywhere, and http on this machine, are taken, and tidied.
    expect(await mine.facade.host('setServerUrl', { url: ' HTTPS://Atlas.Example.com/ ' })).toEqual({ serverUrl: 'https://atlas.example.com', tokenSet: false });
    // A hundred characters is the longest name taken.
    const longest = `https://${'a'.repeat(63)}.${'b'.repeat(36)}`;
    expect(await mine.facade.host('setServerUrl', { url: longest })).toEqual({ serverUrl: longest, tokenSet: false });
    expect(await mine.facade.host('setServerUrl', { url: 'http://127.0.0.1:4317' })).toEqual({ serverUrl: 'http://127.0.0.1:4317', tokenSet: false });
    // Emptied, it is removed.
    expect(await mine.facade.host('setServerUrl', { url: '' })).toEqual({ serverUrl: null, tokenSet: false });
    expect(JSON.parse(readFileSync(at.configFile, 'utf8'))).toEqual({});
  });

  test('text that is not a device token is refused without being repeated, and nothing is written', async () => {
    const at = home();
    const lines: string[] = [];
    const mine = await page(await start(at, { ...FAST, debug: (line) => lines.push(line), complain: (line) => lines.push(line) }));
    for (const token of ['not-a-token-at-all-but-long-enough', 'atlas_short_secretsecretsecret', 'Bearer atlas_01JB0000000000000000000009_secretsecretsecret']) {
      const refused = await mine.facade.host('replaceDeviceToken', { token }).catch((error: unknown) => error as { code: string; message: string });
      expect(refused).toMatchObject({ code: 'invalid_token' });
      expect((refused as { message: string }).message).not.toContain(token.slice(8));
    }
    expect(existsSync(at.configFile)).toBe(false);
    expect(await mine.facade.host('getConnection')).toEqual({ serverUrl: null, tokenSet: false });
    expect(lines.join('\n')).not.toContain('secretsecret');
  });

  test('the file is the owner’s alone, is replaced whole, and keeps what else it holds', async () => {
    const hub = await server();
    const laptop = hub.device('laptop');
    const at = home();
    mkdirSync(dirname(at.configFile), { recursive: true, mode: 0o755 });
    writeFileSync(at.configFile, JSON.stringify({ agentTools: { port: 4400, secret: 'the-agent-tools-own-secret' }, somethingElse: [1, 2] }), { mode: 0o644 });
    chmodSync(dirname(at.configFile), 0o755);
    const complaints: string[] = [];
    const mine = await page(await start(at, { ...FAST, complain: (line) => complaints.push(line) }));
    // Reading it was enough to make it the owner's alone, and each change was said once.
    expect(mode(dirname(at.configFile))).toBe(0o700);
    expect(mode(at.configFile)).toBe(0o600);
    expect(complaints).toEqual([expect.stringContaining('config.json could be read by other users'), expect.stringContaining('atlas could be read by other users')]);
    await mine.facade.host('setServerUrl', { url: hub.url });
    await mine.facade.host('replaceDeviceToken', { token: laptop.token });
    expect(mode(dirname(at.configFile))).toBe(0o700);
    expect(mode(at.configFile)).toBe(0o600);
    expect(readdirSync(dirname(at.configFile))).toEqual(['config.json']);
    expect(JSON.parse(readFileSync(at.configFile, 'utf8'))).toEqual({
      agentTools: { port: 4400, secret: 'the-agent-tools-own-secret' },
      somethingElse: [1, 2],
      serverUrl: hub.url,
      token: laptop.token,
      tokenOrigin: hub.url,
    });
  });

  test('a directory named by ATLAS_CONFIG is never made private: only the file is', async () => {
    const shared = scratchDirectory();
    chmodSync(shared, 0o755);
    writeFileSync(join(shared, 'something-else.txt'), 'not ours');
    const file = join(shared, 'atlas.json');
    writeFileSync(file, JSON.stringify({ serverUrl: 'https://atlas.example.com' }), { mode: 0o644 });
    chmodSync(file, 0o644);
    const at = home();
    const mine = await page(await start(at, { ...FAST, env: { ...at.env, ATLAS_CONFIG: file } }));
    expect(mode(file)).toBe(0o600);
    expect(await mine.facade.host('setServerUrl', { url: 'https://other.example.com' })).toEqual({ serverUrl: 'https://other.example.com', tokenSet: false });
    expect(mode(shared)).toBe(0o755);
    expect(mode(file)).toBe(0o600);
    expect(readdirSync(shared).sort()).toEqual(['atlas.json', 'something-else.txt']);
  });

  test('a config file that is a symbolic link is refused, and neither the link nor what it names is touched', async () => {
    const at = home();
    const elsewhere = join(scratchDirectory(), 'kept-elsewhere.json');
    const linked = JSON.stringify({ serverUrl: 'https://atlas.example.com', keep: 1 });
    writeFileSync(elsewhere, linked, { mode: 0o600 });
    mkdirSync(dirname(at.configFile), { recursive: true, mode: 0o700 });
    symlinkSync(elsewhere, at.configFile);
    const complaints: string[] = [];
    const mine = await page(await start(at, { ...FAST, complain: (line) => complaints.push(line) }));
    expect(complaints).toEqual([expect.stringContaining('is a symbolic link')]);
    expect(await mine.facade.host('getConnection')).toEqual({ serverUrl: null, tokenSet: false });
    expect(await status(mine)).toBe('offline');
    await expect(mine.facade.host('setServerUrl', { url: 'https://other.example.com' })).rejects.toMatchObject({ code: 'config_unreadable' });
    expect(lstatSync(at.configFile).isSymbolicLink()).toBe(true);
    expect(readFileSync(elsewhere, 'utf8')).toBe(linked);
  });

  test('a file that cannot be read leaves the copy offline, says so, and is not overwritten', async () => {
    const at = home();
    mkdirSync(dirname(at.configFile), { recursive: true });
    const broken = '{ "serverUrl": "https://atlas.example.com", "token": "atlas_01JB0000000000000000000009_secretsecretsecret';
    writeFileSync(at.configFile, broken);
    const complaints: string[] = [];
    const mine = await page(await start(at, { ...FAST, complain: (line) => complaints.push(line) }));
    expect(complaints).toHaveLength(1);
    expect(complaints[0]).toContain('stays offline until it is put right');
    // The parser's own words would quote the file, token and all.
    expect(complaints[0]).not.toContain('secretsecret');
    expect(await mine.facade.state()).toMatchObject({ status: 'offline' });
    await capture(mine, 'the copy still works');
    const refused = await mine.facade.host('setServerUrl', { url: 'https://atlas.example.com' }).catch((error: unknown) => error as { code: string; message: string });
    expect(refused).toMatchObject({ code: 'config_unreadable' });
    expect((refused as { message: string }).message).not.toContain('secretsecret');
    expect(readFileSync(at.configFile, 'utf8')).toBe(broken);
  });

  test('a token or an address written by hand that is not one leaves the copy offline, and the token is not repeated', async () => {
    const at = home();
    configured(at, { serverUrl: 'http://atlas.example.com', token: 'atlas_but-not-really-a-token-secretsecret' });
    const complaints: string[] = [];
    const mine = await page(await start(at, { ...FAST, complain: (line) => complaints.push(line) }));
    expect(complaints).toHaveLength(2);
    expect(complaints.join('\n')).not.toContain('secretsecret');
    // The address is shown as it is written, so it can be put right; whether a token is set says no.
    expect(await mine.facade.host('getConnection')).toEqual({ serverUrl: 'http://atlas.example.com', tokenSet: false });
    expect(await status(mine)).toBe('offline');
  });
});

/**
 * Stands between a device and its server, at an address of its own. While
 * `deaf`, what the server answers is thrown away: the device's messages
 * still arrive, and it hears nothing back. `hear` cuts those connections
 * and passes everything again.
 */
async function lossyLink(to: string): Promise<{ readonly url: string; deafen(): void; hear(): void }> {
  const target = Number(new URL(to).port);
  let deaf = false;
  const open = new Set<Socket>();
  const tcp = createTcpServer((client) => {
    const upstream = connect(target, '127.0.0.1');
    for (const one of [client, upstream]) {
      open.add(one);
      one.on('error', () => undefined);
      one.on('close', () => {
        open.delete(one);
        (one === client ? upstream : client).destroy();
      });
    }
    client.on('data', (data) => upstream.write(data));
    upstream.on('data', (data) => {
      if (!deaf) client.write(data);
    });
  });
  await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve));
  onCleanUp(() => {
    for (const one of open) one.destroy();
    tcp.close();
  });
  const address = tcp.address();
  return {
    url: `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`,
    deafen: () => {
      deaf = true;
    },
    hear: () => {
      for (const one of open) one.destroy();
      deaf = false;
    },
  };
}

describe('a token replaced while a change is on its way', () => {
  test('a change the server took, whose answer was never heard, is not sent as a stranger’s: it leaves the queue, and is there once', async () => {
    // The resent change names the device it first went out as (`sentAs`), so the server does not answer `conflict_id`.
    const hub = await server();
    const [first, second] = [hub.device('laptop'), hub.device('laptop-again')];
    const link = await lossyLink(hub.url);
    const at = home();
    const lines: string[] = [];
    const mine = await page(await start(at, { ...FAST, debug: (line) => lines.push(line) }));
    await mine.facade.host('setServerUrl', { url: link.url });
    await mine.facade.host('replaceDeviceToken', { token: first.token });
    await until('it is live', async () => (await status(mine)) === 'live');
    await capture(mine, 'heard and answered');
    await until('it is sent', async () => (await pending(mine)) === 0);

    link.deafen();
    await capture(mine, 'taken by the server, answer lost');
    await until('the server has taken it', () => hub.thoughts().some((thought) => thought.text === 'taken by the server, answer lost'));
    const waiting = await pending(mine);
    expect(waiting).toBeGreaterThanOrEqual(1);

    link.hear();
    await mine.facade.host('replaceDeviceToken', { token: second.token });
    await until('it is live as the new device, with nothing waiting', async () => (await status(mine)) === 'live' && (await pending(mine)) === 0, 10_000);
    expect(await mine.facade.state()).toMatchObject({ status: 'live', pending: 0, held: 0 });
    // Once at the server, under the device that sent it first; once here.
    expect(hub.thoughts().filter((thought) => thought.text === 'taken by the server, answer lost')).toEqual([{ text: 'taken by the server, answer lost', device: first.id }]);
    expect(await inbox(mine)).toEqual(['heard and answered', 'taken by the server, answer lost']);
    expect(lines.join('\n')).not.toContain('conflict_id');
  });
});

describe('the person is asked, outside the page, before the server address changes', () => {
  /** Stands where the shell's box does: keeps each question, and answers when the test says. */
  function asker() {
    const questions: { next: string; current: string | null }[] = [];
    const waiting: ((yes: boolean) => void)[] = [];
    return {
      questions,
      confirmServer: (question: { next: string; current: string | null }): Promise<boolean> => {
        questions.push(question);
        return new Promise<boolean>((resolve) => waiting.push(resolve));
      },
      answer: (yes: boolean): void => waiting.shift()?.(yes),
      open: (): number => waiting.length,
    };
  }
  const refusal = (call: Promise<unknown>): Promise<{ code: string; message: string }> => call.then(() => ({ code: 'ACCEPTED', message: '' }), (error: unknown) => error as { code: string; message: string });

  test('a first address is asked about, and saved only on yes', async () => {
    const box = asker();
    const at = home();
    const mine = await page(await start(at, { ...FAST, confirmServer: box.confirmServer }));
    const call = mine.facade.host('setServerUrl', { url: 'https://Atlas.Example.com/' });
    await until('the question is asked', () => box.questions.length === 1);
    // The question holds the two addresses as servers' own addresses, and nothing else.
    expect(box.questions).toEqual([{ next: 'https://atlas.example.com', current: null }]);
    // Until it is answered nothing is saved, and the copy says what it said before.
    expect(existsSync(at.configFile)).toBe(false);
    expect(await mine.facade.host('getConnection')).toEqual({ serverUrl: null, tokenSet: false });
    box.answer(true);
    expect(await call).toEqual({ serverUrl: 'https://atlas.example.com', tokenSet: false });
    expect(JSON.parse(readFileSync(at.configFile, 'utf8'))).toEqual({ serverUrl: 'https://atlas.example.com' });
  });

  test('no, a box that fails, and a host with no way to ask all change nothing, and nothing is sent to the new address', async () => {
    const hub = await server();
    const laptop = hub.device('laptop');
    const other = await listener();
    const box = asker();
    const at = home();
    configured(at, { serverUrl: hub.url, token: laptop.token });
    const sidecar = await start(at, { ...FAST, confirmServer: box.confirmServer });
    const mine = await page(sidecar);
    await until('it is live', async () => (await status(mine)) === 'live');
    const before = readFileSync(at.configFile, 'utf8');

    const refused = refusal(mine.facade.host('setServerUrl', { url: other.url }));
    await until('the question is asked', () => box.questions.length === 1);
    expect(box.questions).toEqual([{ next: other.url, current: hub.url }]);
    box.answer(false);
    expect(await refused).toMatchObject({ code: 'not_confirmed', message: 'The server address was not changed.' });
    expect(await mine.facade.host('getConnection')).toEqual({ serverUrl: hub.url, tokenSet: true });
    expect(readFileSync(at.configFile, 'utf8')).toBe(before);
    expect(await status(mine)).toBe('live');
    expect(other.heard).toEqual([]);
    await sidecar.stop();

    // A box that breaks is a no.
    const broken = await page(await start(at, { ...FAST, confirmServer: () => Promise.reject(new Error('the box broke')) }));
    expect(await refusal(broken.facade.host('setServerUrl', { url: other.url }))).toMatchObject({ code: 'not_confirmed' });
    // So is anything but a plain yes.
    const odd = await page(await start(home(), { ...FAST, confirmServer: () => Promise.resolve('yes' as unknown as boolean) }));
    expect(await refusal(odd.facade.host('setServerUrl', { url: other.url }))).toMatchObject({ code: 'not_confirmed' });
    // And with no one to ask, no address can be set at all.
    const { startSidecar } = await import('./sidecar.ts');
    const alone = home();
    const unasked = await startSidecar({ dataDir: alone.dataDir, env: alone.env, agentTools: false });
    onCleanUp(() => void unasked.stop());
    expect(await refusal((await page(unasked)).facade.host('setServerUrl', { url: other.url }))).toMatchObject({ code: 'not_confirmed' });
    expect(existsSync(alone.configFile)).toBe(false);
    expect(other.heard).toEqual([]);
  });

  test('one question at a time: a second request while one is open is refused, and asks nothing', async () => {
    const box = asker();
    const at = home();
    const sidecar = await start(at, { ...FAST, confirmServer: box.confirmServer });
    const mine = await page(sidecar);
    const first = refusal(mine.facade.host('setServerUrl', { url: 'https://first.example.com' }));
    await until('the question is asked', () => box.questions.length === 1);
    // The same page again, another address, and another page: none of them opens a second box.
    expect(await refusal(mine.facade.host('setServerUrl', { url: 'https://first.example.com' }))).toMatchObject({ code: 'confirmation_open' });
    expect(await refusal(mine.facade.host('setServerUrl', { url: 'https://second.example.com' }))).toMatchObject({ code: 'confirmation_open' });
    const other = await page(sidecar, 'another-page-0001');
    expect(await refusal(other.facade.host('setServerUrl', { url: 'https://third.example.com' }))).toMatchObject({ code: 'confirmation_open' });
    expect(box.questions).toHaveLength(1);
    expect(box.open()).toBe(1);
    box.answer(false);
    expect(await first).toMatchObject({ code: 'not_confirmed' });
    // Once it is answered, the next request is asked about again.
    const next = mine.facade.host('setServerUrl', { url: 'https://second.example.com' });
    await until('the next question is asked', () => box.questions.length === 2);
    box.answer(true);
    expect(await next).toEqual({ serverUrl: 'https://second.example.com', tokenSet: false });
  });

  test('nothing the page can send answers the question', async () => {
    const box = asker();
    const at = home();
    const mine = await page(await start(at, { ...FAST, confirmServer: box.confirmServer }));
    const call = refusal(mine.facade.host('setServerUrl', { url: 'https://atlas.example.com' }));
    await until('the question is asked', () => box.questions.length === 1);
    // What the shell writes on the sidecar's stdin, and guesses at a call that might answer: over the page's socket they are nothing.
    for (const forged of [
      { answer: 1, yes: true },
      { kind: 'answer', id: 905, answer: 1, yes: true },
      { kind: 'host', id: 901, name: 'confirmServer', input: { yes: true } },
      { kind: 'host', id: 902, name: 'answer', input: { answer: 1, yes: true } },
      { kind: 'host', id: 903, name: 'setServerUrl', input: { url: 'https://atlas.example.com', confirmed: true } },
      { kind: 'host', id: 904, name: 'getConnection', input: { answer: 1, yes: true } },
    ]) {
      mine.socket.send(JSON.stringify(forged));
    }
    mine.socket.send('{"answer":1,"yes":true}\n');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(box.open()).toBe(1);
    expect(existsSync(at.configFile)).toBe(false);
    expect(await mine.facade.host('getConnection')).toEqual({ serverUrl: null, tokenSet: false });
    box.answer(false);
    expect(await call).toMatchObject({ code: 'not_confirmed' });
    expect(existsSync(at.configFile)).toBe(false);
  });

  test('taking the address away, and the same server again, ask nothing', async () => {
    const hub = await server();
    const laptop = hub.device('laptop');
    const box = asker();
    const at = home();
    configured(at, { serverUrl: hub.url, token: laptop.token });
    const mine = await page(await start(at, { ...FAST, confirmServer: box.confirmServer }));
    expect(await mine.facade.host('setServerUrl', { url: `${hub.url}/` })).toEqual({ serverUrl: hub.url, tokenSet: true });
    expect(await mine.facade.host('setServerUrl', { url: '' })).toEqual({ serverUrl: null, tokenSet: false });
    expect(box.questions).toEqual([]);
    // With none stored, the same address is a first address again, and is asked about.
    const back = mine.facade.host('setServerUrl', { url: hub.url });
    await until('the question is asked', () => box.questions.length === 1);
    expect(box.questions).toEqual([{ next: hub.url, current: null }]);
    box.answer(true);
    expect(await back).toEqual({ serverUrl: hub.url, tokenSet: true });
  });
});

describe('a token goes to the server it was entered for, and to no other', () => {
  test('setting another server’s address removes the token: nothing with it is sent there, and the copy waits offline', async () => {
    const hub = await server();
    const laptop = hub.device('laptop');
    const other = await listener();
    const at = home();
    const mine = await page(await start(at, FAST));
    await mine.facade.host('setServerUrl', { url: hub.url });
    await mine.facade.host('replaceDeviceToken', { token: laptop.token });
    await until('it is live', async () => (await status(mine)) === 'live');
    await capture(mine, 'a private made-up thought');
    await until('it is sent', async () => (await pending(mine)) === 0);

    // One call from the page. The token must not go to the new address.
    expect(await mine.facade.host('setServerUrl', { url: other.url })).toEqual({ serverUrl: other.url, tokenSet: false });
    await capture(mine, 'typed after the address changed');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(other.heard).toEqual([]);
    expect(await mine.facade.state()).toMatchObject({ status: 'offline', pending: 1 });
    expect(JSON.parse(readFileSync(at.configFile, 'utf8'))).toEqual({ serverUrl: other.url });
    expect(readFileSync(at.configFile, 'utf8')).not.toContain('atlas_');

    // Going back does not bring the token back: it is entered again, for that server.
    expect(await mine.facade.host('setServerUrl', { url: hub.url })).toEqual({ serverUrl: hub.url, tokenSet: false });
    expect(await status(mine)).toBe('offline');
    await mine.facade.host('replaceDeviceToken', { token: laptop.token });
    await until('it is live again, with the queue sent', async () => (await status(mine)) === 'live' && (await pending(mine)) === 0);
    expect(hub.thoughts().map((thought) => thought.text).sort()).toEqual(['a private made-up thought', 'typed after the address changed']);
    expect(other.heard).toEqual([]);
  });

  test('the same server written another way keeps its token', async () => {
    const hub = await server();
    const laptop = hub.device('laptop');
    const at = home();
    const mine = await page(await start(at, FAST));
    await mine.facade.host('setServerUrl', { url: hub.url });
    await mine.facade.host('replaceDeviceToken', { token: laptop.token });
    await until('it is live', async () => (await status(mine)) === 'live');
    expect(await mine.facade.host('setServerUrl', { url: `${hub.url.replace('http://', 'HTTP://')}/` })).toEqual({ serverUrl: hub.url, tokenSet: true });
    await until('it is live again', async () => (await status(mine)) === 'live');
    // Taking the address away keeps the token for its server; putting the same one back uses it.
    expect(await mine.facade.host('setServerUrl', { url: '' })).toEqual({ serverUrl: null, tokenSet: false });
    expect(await status(mine)).toBe('offline');
    expect(await mine.facade.host('setServerUrl', { url: hub.url })).toEqual({ serverUrl: hub.url, tokenSet: true });
    await until('it is live once more', async () => (await status(mine)) === 'live');
  });

  test('with NODE_USE_ENV_PROXY in its environment the sidecar stays offline: the token is not sent through a proxy', async () => {
    const hub = await server();
    const laptop = hub.device('laptop');
    const at = home();
    configured(at, { serverUrl: hub.url, token: laptop.token });
    const complaints: string[] = [];
    const mine = await page(await start(at, { ...FAST, env: { ...at.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:9' }, complain: (line) => complaints.push(line) }));
    await capture(mine, 'kept until it is started without the proxy');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await mine.facade.state()).toMatchObject({ status: 'offline', pending: 1 });
    expect(complaints.join('\n')).toContain('NODE_USE_ENV_PROXY is set');
    expect(complaints.join('\n')).not.toContain(laptop.token.slice(-12));
    // The server never saw this device.
    expect(hub.thoughts()).toEqual([]);
  });

  test('a token is taken only while an address is set', async () => {
    const at = home();
    const mine = await page(await start(at, FAST));
    const refused = await mine.facade.host('replaceDeviceToken', { token: 'atlas_01JB0000000000000000000009_secretsecretsecret' }).catch((error: unknown) => error as { code: string; message: string });
    expect(refused).toMatchObject({ code: 'server_needed' });
    expect((refused as { message: string }).message).not.toContain('secretsecret');
    expect(existsSync(at.configFile)).toBe(false);
  });

  test('a file written by hand is bound to the address beside it at the first read, and to no other after', async () => {
    const hub = await server();
    const laptop = hub.device('laptop');
    const other = await listener();
    const at = home();
    configured(at, { serverUrl: hub.url, token: laptop.token, somethingElse: true });
    let sidecar = await start(at, FAST);
    let mine = await page(sidecar);
    await until('it is live', async () => (await status(mine)) === 'live');
    expect(JSON.parse(readFileSync(at.configFile, 'utf8'))).toEqual({ serverUrl: hub.url, token: laptop.token, somethingElse: true, tokenOrigin: hub.url });
    expect(mode(at.configFile)).toBe(0o600);
    await sidecar.stop();

    // The address is changed by hand, the token left as it was. It is not sent to the new address.
    configured(at, { serverUrl: other.url, token: laptop.token, tokenOrigin: hub.url });
    const complaints: string[] = [];
    sidecar = await start(at, { ...FAST, complain: (line) => complaints.push(line) });
    mine = await page(sidecar);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(other.heard).toEqual([]);
    expect(await mine.facade.host('getConnection')).toEqual({ serverUrl: other.url, tokenSet: false });
    expect(await status(mine)).toBe('offline');
    expect(complaints).toEqual([expect.stringContaining('was entered for')]);
    expect(complaints.join('\n')).not.toContain(laptop.token.slice(-12));
    // The file is the owner's to put right: nothing was removed from it.
    expect(JSON.parse(readFileSync(at.configFile, 'utf8'))).toMatchObject({ token: laptop.token, tokenOrigin: hub.url });
  });

  test('a token written by hand with no address beside it is bound to nothing: the page cannot send it anywhere', async () => {
    const other = await listener();
    const at = home();
    configured(at, { token: 'atlas_01JB0000000000000000000009_secretsecretsecret' });
    const mine = await page(await start(at, FAST));
    expect(await mine.facade.host('getConnection')).toEqual({ serverUrl: null, tokenSet: false });
    expect(await mine.facade.host('setServerUrl', { url: other.url })).toEqual({ serverUrl: other.url, tokenSet: false });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(other.heard).toEqual([]);
    expect(readFileSync(at.configFile, 'utf8')).not.toContain('secretsecret');
  });

  test('a copy that never synced keeps its queue from an address its token was not entered for', async () => {
    // Thoughts typed offline, a token for one server in the file, the address set to another.
    const hub = await server();
    const laptop = hub.device('laptop');
    const other = await listener();
    const at = home();
    configured(at, { serverUrl: 'https://not-reachable.example.invalid', token: laptop.token, tokenOrigin: 'https://not-reachable.example.invalid' });
    const mine = await page(await start(at, FAST));
    await capture(mine, 'private, typed before any sync');
    expect(await mine.facade.host('setServerUrl', { url: other.url })).toEqual({ serverUrl: other.url, tokenSet: false });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(other.heard).toEqual([]);
    expect(await mine.facade.state()).toMatchObject({ status: 'offline', pending: 1 });
    expect(await inbox(mine)).toEqual(['private, typed before any sync']);
  });

  test('a copy that has synced with one server is not given to a device of another, and sends it nothing', async () => {
    const first = await server();
    const second = await server();
    const laptop = first.device('laptop');
    const stranger = second.device('laptop');
    const at = home();
    const complaints: string[] = [];
    const mine = await page(await start(at, { ...FAST, complain: (line) => complaints.push(line) }));
    await mine.facade.host('setServerUrl', { url: first.url });
    await mine.facade.host('replaceDeviceToken', { token: laptop.token });
    await until('it is live', async () => (await status(mine)) === 'live');
    await capture(mine, 'belongs to the first server');
    await until('it is sent', async () => (await pending(mine)) === 0);
    await first.down();
    await capture(mine, 'typed while the first server was away');

    // The owner really does enter the second server and a token for it.
    await mine.facade.host('setServerUrl', { url: second.url });
    await mine.facade.host('replaceDeviceToken', { token: stranger.token });
    await until('sync stops, saying why', async () => (await mine.facade.state()).lastError?.code === 'wrong_server');
    expect(await mine.facade.state()).toMatchObject({ status: 'error', pending: 1 });
    expect(complaints.join('\n')).toContain('It is not synced with another server');
    expect(second.thoughts()).toEqual([]);
    expect(await inbox(mine)).toEqual(['belongs to the first server', 'typed while the first server was away']);

    // Back to its own server with its own token: it carries on as the device it was, and the queue arrives there.
    await first.up();
    await mine.facade.host('setServerUrl', { url: first.url });
    await mine.facade.host('replaceDeviceToken', { token: laptop.token });
    await until('it is live with nothing waiting', async () => (await status(mine)) === 'live' && (await pending(mine)) === 0);
    expect(first.thoughts().sort((a, b) => a.text.localeCompare(b.text))).toEqual([
      { text: 'belongs to the first server', device: laptop.id },
      { text: 'typed while the first server was away', device: laptop.id },
    ]);
    expect(second.thoughts()).toEqual([]);
  });
});

describe('a server that has lost what it had acknowledged', () => {
  const error = async (one: Page): Promise<string | undefined> => (await one.facade.state()).lastError?.code;

  test('two devices keep every change, stop syncing, and say why; neither takes a snapshot', async () => {
    // A power cut takes the server's last commits after both devices have them.
    const hub = await server();
    const [laptopToken, deskToken] = [hub.device('laptop'), hub.device('desk')];
    const [laptopHome, deskHome] = [home(), home()];
    configured(laptopHome, { serverUrl: hub.url, token: laptopToken.token });
    configured(deskHome, { serverUrl: hub.url, token: deskToken.token });
    const lines: string[] = [];
    const laptop = await page(await start(laptopHome, { ...FAST, debug: (line) => lines.push(line) }));
    const desk = await page(await start(deskHome, FAST));
    await until('both are live', async () => (await status(laptop)) === 'live' && (await status(desk)) === 'live');
    await capture(laptop, 'on disk at the server');
    await until('it is sent', async () => (await pending(laptop)) === 0);
    await until('the desk has it', async () => (await inbox(desk)).length === 1);
    const kept = hub.keep();
    for (const text of ['acknowledged 1', 'acknowledged 2', 'acknowledged 3']) await capture(laptop, text);
    await until('all are acknowledged', async () => (await pending(laptop)) === 0);
    await until('the desk has all four', async () => (await inbox(desk)).length === 4);
    const all = ['acknowledged 1', 'acknowledged 2', 'acknowledged 3', 'on disk at the server'];

    await hub.loseEverythingSince(kept);
    expect(hub.thoughts().map((thought) => thought.text)).toEqual(['on disk at the server']);
    await until('both have stopped, saying why', async () => (await error(laptop)) === 'ahead_of_server' && (await error(desk)) === 'ahead_of_server' && (await status(laptop)) === 'error' && (await status(desk)) === 'error', 10_000);
    // Nothing was removed from either copy, and neither asked for a snapshot.
    expect(await inbox(laptop)).toEqual(all);
    expect(await inbox(desk)).toEqual(all);
    expect(lines.filter((line) => line.includes('catching-up') && line.includes('ahead_of_server'))).toEqual([]);
    // Both still take changes, and keep them.
    await capture(laptop, 'typed after the server lost its log');
    await capture(desk, 'typed at the desk meanwhile');
    expect(await laptop.facade.state()).toMatchObject({ status: 'error', pending: 1 });
    expect(await inbox(laptop)).toEqual([...all, 'typed after the server lost its log']);
    expect(await inbox(desk)).toEqual([...all.slice(0, 3), 'on disk at the server', 'typed at the desk meanwhile'].sort());
  });

  test('whatever is tried from Settings on a copy that is ahead, it stays stopped with everything kept', async () => {
    // The natural things to try when sync says it has stopped. None of them may erase the copy.
    const hub = await server();
    const tokens = { laptop: hub.device('laptop'), desk: hub.device('desk'), tablet: hub.device('tablet'), spare: hub.device('laptop-new') };
    const [laptopHome, deskHome, tabletHome] = [home(), home(), home()];
    configured(laptopHome, { serverUrl: hub.url, token: tokens.laptop.token });
    configured(deskHome, { serverUrl: hub.url, token: tokens.desk.token });
    let laptopSidecar = await start(laptopHome, FAST);
    let laptop = await page(laptopSidecar);
    const deskSidecar = await start(deskHome, FAST);
    const before = await page(deskSidecar);
    await until('both are live', async () => (await status(laptop)) === 'live' && (await status(before)) === 'live');
    await capture(laptop, 'on disk at the server');
    await until('it is sent', async () => (await pending(laptop)) === 0);
    const kept = hub.keep();
    for (const text of ['acknowledged 1', 'acknowledged 2', 'acknowledged 3']) await capture(laptop, text);
    await until('all are acknowledged', async () => (await pending(laptop)) === 0);
    await until('the desk has all four', async () => (await inbox(before)).length === 4);
    // Another device writes more than was lost before the laptop and the desk are back: the server's log is longer
    // than theirs then. Once one of them has shown that it holds more, the server takes nothing from anyone.
    await laptopSidecar.stop();
    await deskSidecar.stop();
    await hub.loseEverythingSince(kept);
    configured(tabletHome, { serverUrl: hub.url, token: tokens.tablet.token });
    const tablet = await page(await start(tabletHome, FAST));
    await until('the tablet is live', async () => (await status(tablet)) === 'live');
    for (let i = 0; i < 6; i++) await capture(tablet, `from the tablet after the loss ${i}`);
    await until('the tablet’s are sent', async () => (await pending(tablet)) === 0);
    laptopSidecar = await start(laptopHome, FAST);
    laptop = await page(laptopSidecar);
    const desk = await page(await start(deskHome, FAST));
    const stopped = async (one: Page): Promise<boolean> => (await error(one)) === 'ahead_of_server' && (await status(one)) === 'error';
    await until('both have stopped', async () => (await stopped(laptop)) && (await stopped(desk)), 10_000);
    await capture(laptop, 'made while stopped');
    const all = ['acknowledged 1', 'acknowledged 2', 'acknowledged 3', 'made while stopped', 'on disk at the server'];
    const lost = ['acknowledged 1', 'acknowledged 2', 'acknowledged 3'];
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 600));

    // a. A new token for this device, of the same server.
    await laptop.facade.host('replaceDeviceToken', { token: tokens.spare.token });
    await until('the laptop has stopped again', () => stopped(laptop), 10_000);
    await settle();
    expect(await inbox(laptop)).toEqual(all);
    expect(await laptop.facade.state()).toMatchObject({ status: 'error', pending: 1, lastError: { code: 'ahead_of_server' } });
    // b. The same after a restart, and after another token still.
    await laptopSidecar.stop();
    laptopSidecar = await start(laptopHome, FAST);
    laptop = await page(laptopSidecar);
    await until('the laptop has stopped after the restart', () => stopped(laptop), 10_000);
    expect(await inbox(laptop)).toEqual(all);
    await laptop.facade.host('replaceDeviceToken', { token: tokens.laptop.token });
    await until('the laptop has stopped with its first token back', () => stopped(laptop), 10_000);
    await settle();
    expect(await inbox(laptop)).toEqual(all);

    // c. The desk: the address taken away and put back, and the same token entered again.
    await desk.facade.host('setServerUrl', { url: '' });
    await desk.facade.host('setServerUrl', { url: 'https://elsewhere.example.invalid' });
    await desk.facade.host('setServerUrl', { url: hub.url });
    await desk.facade.host('replaceDeviceToken', { token: tokens.desk.token });
    await until('the desk has stopped again', () => stopped(desk), 10_000);
    await settle();
    expect((await inbox(desk)).filter((text) => lost.includes(text))).toEqual(lost);
    // d. The desk, with the token of yet another device.
    await desk.facade.host('replaceDeviceToken', { token: tokens.spare.token });
    await until('the desk has stopped as another device', () => stopped(desk), 10_000);
    await settle();
    expect((await inbox(desk)).filter((text) => lost.includes(text))).toEqual(lost);
    // The server never got them back by any of it, and took nothing from either.
    expect(hub.thoughts().map((thought) => thought.text).filter((text) => lost.includes(text) || text === 'made while stopped')).toEqual([]);
  });

  test('a log that grew again past where a device stands is still not that device’s log', async () => {
    const hub = await server();
    const [laptopToken, phoneToken] = [hub.device('laptop'), hub.device('phone')];
    const laptopHome = home();
    configured(laptopHome, { serverUrl: hub.url, token: laptopToken.token });
    let sidecar = await start(laptopHome, FAST);
    let laptop = await page(sidecar);
    await until('it is live', async () => (await status(laptop)) === 'live');
    await capture(laptop, 'on disk at the server');
    await until('it is sent', async () => (await pending(laptop)) === 0);
    const kept = hub.keep();
    await capture(laptop, 'acknowledged and then lost');
    await until('it is acknowledged', async () => (await pending(laptop)) === 0);
    // The laptop is closed while the server loses its log, and another device writes more than was lost.
    await sidecar.stop();
    await hub.loseEverythingSince(kept);
    const phoneHome = home();
    configured(phoneHome, { serverUrl: hub.url, token: phoneToken.token });
    const phone = await page(await start(phoneHome, FAST));
    await until('the phone is live', async () => (await status(phone)) === 'live');
    for (const text of ['from the phone 1', 'from the phone 2', 'from the phone 3']) await capture(phone, text);
    await until('the phone’s are sent', async () => (await pending(phone)) === 0);

    // The server's log is now longer than the laptop's. Its number alone would let the laptop carry on.
    sidecar = await start(laptopHome, FAST);
    laptop = await page(sidecar);
    await until('it has stopped, saying why', async () => (await error(laptop)) === 'ahead_of_server' && (await status(laptop)) === 'error', 10_000);
    expect(await inbox(laptop)).toEqual(['acknowledged and then lost', 'on disk at the server']);
  });
});

describe('where the token is not', () => {
  test('in no answer to the page, no event, no log line, and no table of the copy', async () => {
    const hub = await server();
    const laptop = hub.device('laptop');
    const secretPart = laptop.token.slice(laptop.token.lastIndexOf('_') + 1);
    const at = home();
    const lines: string[] = [];
    const sidecar = await start(at, { ...FAST, debug: (line) => lines.push(line), complain: (line) => lines.push(line) });
    const mine = await page(sidecar);
    await mine.facade.host('setServerUrl', { url: hub.url });
    await mine.facade.host('replaceDeviceToken', { token: laptop.token });
    await until('it is live', async () => (await status(mine)) === 'live');
    await capture(mine, 'a made-up thought');
    await until('it is sent', async () => (await pending(mine)) === 0);
    // Everything a page can ask that could be about the connection or the device.
    await mine.facade.host('getConnection');
    await mine.facade.state();
    await mine.facade.read('listDevices', { includeRevoked: true });
    await mine.facade.read('getSettings');
    await mine.facade.host('replaceDeviceToken', { token: laptop.token });
    await mine.facade.host('setServerUrl', { url: hub.url });
    await until('it is live again', async () => (await status(mine)) === 'live');
    // A second page, as after a reload, is told no more.
    const other = await page(sidecar, 'another-page-0001');
    await other.facade.host('getConnection');

    const said = [...mine.heard, ...other.heard].join('\n');
    expect(said).toContain('"tokenSet":true');
    expect(said).not.toContain(secretPart);
    expect(said).not.toContain('Bearer');
    const log = lines.join('\n');
    expect(log).toContain('host replaceDeviceToken');
    expect(log).toContain('sync: live');
    expect(log).not.toContain(secretPart);
    expect(log).not.toContain('Bearer');

    // The copy never stores it: only the config file holds it.
    await sidecar.stop();
    const db = openDatabase(join(at.dataDir, 'atlas.db'));
    try {
      const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all().map((row) => String(row['name']));
      for (const table of tables) expect(JSON.stringify(db.prepare(`SELECT * FROM "${table}"`).all()), table).not.toContain(secretPart);
      expect(listInbox(db, { viewer: 'user' })).toHaveLength(1);
    } finally {
      closeDatabase(db);
    }
    expect(readFileSync(at.configFile, 'utf8')).toContain(secretPart);
  });
});
