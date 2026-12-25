import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { connect, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, test } from 'vitest';
import { ulid } from '@atlas/core';
import { COPY_FILE, CopyInUseError, LOCK_FILE, dataDirectory, openCopy } from './copy.ts';
import { MINIMUM_NODE, run, type Surroundings } from './run.ts';
import { FACADE_PROTOCOL, MAX_CONNECTIONS, MAX_MESSAGE_BYTES, MAX_SOCKETS, PAGE_ORIGIN, REFUSED, startSidecar } from './sidecar.ts';
import { cleanUp, home, onCleanUp, page, raw, scratchDirectory, start, tcpClient, until } from './testing.ts';

/**
 * The sidecar over a real socket on this machine, on a copy in a temporary
 * directory, with no server: what the page meets. `sync.test.ts` holds the
 * server's side. Everything typed here is made up.
 */

afterEach(cleanUp);

const mode = (path: string): number => statSync(path).mode & 0o777;
const HELLO = { kind: 'hello', session: 'a-test-page-0001' };
const refusedBeforeOpening = (attempt: Promise<unknown>, what: string): Promise<void> => expect(attempt, what).rejects.toThrow('HTTP 401');

describe('where the copy lives', () => {
  test('in atlas/ under XDG_DATA_HOME, or under ~/.local/share when that is unset or not absolute', () => {
    expect(dataDirectory({ XDG_DATA_HOME: '/data/x', HOME: '/srv/someone' })).toBe('/data/x/atlas');
    expect(dataDirectory({ HOME: '/srv/someone' })).toBe('/srv/someone/.local/share/atlas');
    expect(dataDirectory({ XDG_DATA_HOME: 'relative/place', HOME: '/srv/someone' })).toBe('/srv/someone/.local/share/atlas');
    expect(dataDirectory({ XDG_DATA_HOME: '', HOME: '/srv/someone' })).toBe('/srv/someone/.local/share/atlas');
  });

  test('the directory is its owner’s alone, and so is every file in it', async () => {
    const at = home();
    const sidecar = await start(at);
    const { facade } = await page(sidecar);
    await facade.run('captureThought', { text: 'a made-up thought', matchLimit: 0 });
    expect(mode(at.dataDir)).toBe(0o700);
    expect(mode(join(at.dataDir, COPY_FILE))).toBe(0o600);
    const files = readdirSync(at.dataDir);
    expect(files).toEqual(expect.arrayContaining([COPY_FILE, LOCK_FILE]));
    for (const file of files) expect(`${file} ${mode(join(at.dataDir, file)).toString(8)}`).toBe(`${file} 600`);
  });

  test('a directory and a file that were there with wider modes are tightened', async () => {
    const at = home();
    mkdirSync(at.dataDir, { recursive: true, mode: 0o755 });
    openCopy(at.dataDir).close();
    chmodSync(at.dataDir, 0o755);
    chmodSync(join(at.dataDir, COPY_FILE), 0o644);
    chmodSync(join(at.dataDir, LOCK_FILE), 0o644);
    await start(at);
    expect(mode(at.dataDir)).toBe(0o700);
    expect(mode(join(at.dataDir, COPY_FILE))).toBe(0o600);
    expect(mode(join(at.dataDir, LOCK_FILE))).toBe(0o600);
  });

  test('every commit is synced to disk', () => {
    const copy = openCopy(home().dataDir);
    onCleanUp(() => copy.close());
    expect(copy.db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    // 2 is FULL: the write-ahead log is synced at each commit, not only at a checkpoint.
    expect(copy.db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
  });
});

describe('the listener', () => {
  test('is on a port the system picked, with a new secret each launch', async () => {
    const one = await start();
    const two = await start();
    expect(one.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
    expect(two.url).not.toBe(one.url);
    expect(one.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(two.secret).not.toBe(one.secret);
  });

  test('is on this machine only: it cannot be reached by another of the machine’s addresses', async () => {
    const sidecar = await start();
    const port = Number(new URL(sidecar.url).port);
    const attempt = (address: string): Promise<string> =>
      new Promise((resolve) => {
        const socket = connect({ port, host: address, timeout: 1500 });
        socket.on('connect', () => (socket.destroy(), resolve('connected')));
        socket.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
        socket.on('timeout', () => (socket.destroy(), resolve('timeout')));
      });
    expect(await attempt('127.0.0.1')).toBe('connected');
    // Every other address this machine has, of either family, and the other loopback names.
    const others = Object.values(networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .map((entry) => entry.address)
      .filter((address) => address !== '127.0.0.1');
    expect(others.length).toBeGreaterThan(0);
    for (const address of [...others, '127.0.0.2']) expect(`${address} ${await attempt(address)}`).not.toBe(`${address} connected`);
  });

  test('opens no socket for a request that does not offer the secret, and never repeats the secret', async () => {
    const sidecar = await start();
    // A process that forges the page's Host and Origin but has no secret: as many tries as it likes, none opens.
    for (let n = 0; n < 12; n++) await refusedBeforeOpening(raw(sidecar.url), 'no secret');
    await refusedBeforeOpening(raw(sidecar.url, { secret: `${sidecar.secret}x` }), 'a wrong secret');
    await refusedBeforeOpening(raw(sidecar.url, { secret: sidecar.secret.slice(0, -1) }), 'most of the secret');
    await refusedBeforeOpening(raw(sidecar.url, { protocols: [FACADE_PROTOCOL] }), 'the name alone');
    // The page still gets in, and the answer to its opening request names the facade, not the secret.
    const good = await raw(sidecar.url, { secret: sidecar.secret, hello: HELLO });
    expect(good.socket.protocol).toBe(FACADE_PROTOCOL);
    expect(await good.next()).toEqual({ kind: 'ready' });
    // Nothing a refusal says holds the secret, whoever asked.
    const answer = await raw(sidecar.url, { secret: `${sidecar.secret}x` }).catch((error: { answer: string }) => error.answer);
    expect(answer).not.toContain(sidecar.secret);
  });

  test('refuses every Origin but the page’s own, and a request with none, even with the secret', async () => {
    const sidecar = await start();
    for (const origin of ['https://example.com', 'http://localhost:5173', 'http://127.0.0.1:5173', 'tauri://localhost.example.com', 'tauri://localhost:1', 'http://tauri.localhost', 'null', null]) {
      await refusedBeforeOpening(raw(sidecar.url, { secret: sidecar.secret, origin }), String(origin));
    }
    const good = await raw(sidecar.url, { secret: sidecar.secret, hello: HELLO, origin: 'tauri://localhost' });
    expect(await good.next()).toEqual({ kind: 'ready' });
  });

  test('refuses a Host that is not its own address, even with the secret', async () => {
    const sidecar = await start();
    const port = new URL(sidecar.url).port;
    // A name made to resolve to this machine, another port, and the other loopback names: the page was given 127.0.0.1.
    for (const host of [`atlas.example.com:${port}`, `127.0.0.1:${Number(port) + 1}`, '127.0.0.1', `localhost:${port}`, `[::1]:${port}`]) {
      await refusedBeforeOpening(raw(sidecar.url, { secret: sidecar.secret, host }), host);
    }
  });

  test('serves nothing over plain HTTP', async () => {
    const sidecar = await start();
    const port = Number(new URL(sidecar.url).port);
    const status = (headers: Record<string, string>): Promise<number> =>
      new Promise((resolve, reject) => {
        const call = request({ host: '127.0.0.1', port, path: '/', headers }, (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        });
        call.on('error', reject);
        call.end();
      });
    expect(await status({})).toBe(403);
    expect(await status({ origin: 'https://example.com' })).toBe(403);
    expect(await status({ origin: PAGE_ORIGIN })).toBe(426);
  });
});

describe('a socket that is the page’s and then misbehaves', () => {
  test('is closed with 4401 for anything but a hello, or for silence', async () => {
    const sidecar = await start(home(), { helloMs: 150 });
    const noSession = await raw(sidecar.url, { secret: sidecar.secret, hello: { kind: 'hello' } });
    expect(await noSession.closed).toBe(REFUSED);
    const badSession = await raw(sidecar.url, { secret: sidecar.secret, hello: { kind: 'hello', session: 'short' } });
    expect(await badSession.closed).toBe(REFUSED);
    // A request before the hello is not answered: the socket is closed.
    const early = await raw(sidecar.url, { secret: sidecar.secret, hello: { kind: 'read', id: 1, name: 'listAreas' } });
    expect(await early.closed).toBe(REFUSED);
    expect(early.heard).toEqual([]);
    // A socket that says nothing is closed when its time is up.
    const before = Date.now();
    const silent = await raw(sidecar.url, { secret: sidecar.secret });
    expect(await silent.closed).toBe(REFUSED);
    expect(Date.now() - before).toBeGreaterThanOrEqual(140);
    // The page still gets in after all of that.
    expect(await (await page(sidecar)).facade.read('listAreas')).toEqual([]);
  });

  test('once refused it is not listened to again, and is cut off within a second though it never answers', async () => {
    const sidecar = await start();
    const port = Number(new URL(sidecar.url).port);
    const stubborn = await tcpClient(port, { secret: sidecar.secret });
    expect(stubborn.status).toBe(101);
    const refusedAt = Date.now();
    stubborn.send(JSON.stringify({ kind: 'read', id: 1, name: 'listAreas' }));
    // It keeps talking, hello included, and never answers the close: none of it is heard.
    await new Promise((resolve) => setTimeout(resolve, 50));
    stubborn.send(JSON.stringify(HELLO));
    stubborn.send(JSON.stringify({ kind: 'read', id: 2, name: 'listAreas' }));
    const ended = await stubborn.ended;
    expect(ended - refusedAt).toBeLessThan(1600);
    // All it was ever sent is the close frame: 0x88, a length, and the code 4401.
    const received = stubborn.received();
    expect(received[0]).toBe(0x88);
    expect(received.readUInt16BE(2)).toBe(REFUSED);
    expect(received.toString('latin1')).not.toContain('ready');
    expect(received.toString('latin1')).not.toContain('reply');
  });

  test('a message over 4 MiB closes that socket alone', async () => {
    const sidecar = await start();
    const greedy = await raw(sidecar.url, { secret: sidecar.secret, hello: { kind: 'hello', session: 'a-greedy-page-01' } });
    expect(await greedy.next()).toEqual({ kind: 'ready' });
    const other = await page(sidecar);
    // Just under the limit is read (and refused as a request, since it is not one); over it, the socket is closed.
    greedy.socket.send(JSON.stringify({ kind: 'read', id: 1, name: 'listAreas', input: 'x'.repeat(MAX_MESSAGE_BYTES - 200) }));
    expect(await greedy.next()).toMatchObject({ kind: 'reply', id: 1 });
    greedy.socket.send('x'.repeat(MAX_MESSAGE_BYTES + 1));
    expect(await greedy.closed).toBe(1009);
    expect(await other.facade.read('listAreas')).toEqual([]);
  });
});

describe('how many may connect', () => {
  test('eight sockets for the page, and the ninth waits for one to close', async () => {
    const sidecar = await start();
    const held = [];
    for (let n = 0; n < MAX_SOCKETS; n++) held.push(await raw(sidecar.url, { secret: sidecar.secret, hello: { kind: 'hello', session: `a-test-page-000${n}` } }));
    for (const one of held) expect(await one.next()).toEqual({ kind: 'ready' });
    await refusedBeforeOpening(raw(sidecar.url, { secret: sidecar.secret, hello: HELLO }), 'the ninth');
    held[0]?.socket.close();
    await held[0]?.closed;
    const ninth = await raw(sidecar.url, { secret: sidecar.secret, hello: { kind: 'hello', session: 'a-test-page-0009' } });
    expect(await ninth.next()).toEqual({ kind: 'ready' });
  });

  test('a connection that does not become the page’s socket is dropped, and there is room for few', async () => {
    const sidecar = await start(home(), { upgradeMs: 300 });
    const port = Number(new URL(sidecar.url).port);
    const { facade, socket } = await page(sidecar);
    const opened = Date.now();
    // Forty connections that send nothing at all, and one that asks for a socket without the secret and then stays.
    const idle = await Promise.all(Array.from({ length: 40 }, () => tcpClient(port, { request: false })));
    const refused = await tcpClient(port);
    expect([0, 401]).toContain(refused.status);
    const ends = await Promise.all([...idle, refused].map((one) => one.ended));
    // None outlives its time, and no more than the cap were ever let stay that long.
    for (const end of ends) expect(end - opened).toBeLessThan(1500);
    expect(ends.filter((end) => end - opened >= 250).length).toBeLessThanOrEqual(MAX_CONNECTIONS);
    // The page's own socket has no such limit: it is still open, and still answered.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(socket.readyState).toBe(1);
    expect(await facade.read('listAreas')).toEqual([]);
    // And once the squatters are gone, a new page gets in.
    expect(await (await page(sidecar, 'another-page-0001')).facade.read('listAreas')).toEqual([]);
  });
});

describe('a process that takes every connection it can', () => {
  test('cannot keep the page out: at the cap, the oldest connection that is not the page’s goes', async () => {
    // Long enough that no squatter is timed out during the test: only the cap makes room.
    const sidecar = await start(home(), { upgradeMs: 20_000 });
    const port = Number(new URL(sidecar.url).port);
    const first = await page(sidecar);
    // Forty connections that say nothing, each opened again the moment it is closed.
    let holding = true;
    let opened = 0;
    const held = new Set<Socket>();
    const hold = (): void => {
      if (!holding) return;
      const one = connect(port, '127.0.0.1');
      opened++;
      held.add(one);
      one.on('error', () => undefined);
      one.on('close', () => {
        held.delete(one);
        setImmediate(hold);
      });
    };
    onCleanUp(() => {
      holding = false;
      for (const one of held) one.destroy();
    });
    for (let i = 0; i < 40; i++) hold();
    await new Promise((resolve) => setTimeout(resolve, 200));
    // Every slot is taken, and stays taken. The page gets in all the same, each time it tries.
    for (let round = 0; round < 6; round++) {
      const again = await page(sidecar, `a-page-that-tries-${round}0`);
      expect(await again.facade.read('listAreas')).toEqual([]);
      again.socket.close();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // The socket that was open before is untouched: an open socket is never the one dropped.
    expect(first.socket.readyState).toBe(1);
    expect(await first.facade.read('listAreas')).toEqual([]);
    // The squatter never held more than the cap for longer than it takes to drop one.
    expect(held.size).toBeLessThanOrEqual(MAX_CONNECTIONS + 8);
    expect(opened).toBeGreaterThan(40);
  });
});

describe('the facade on an empty copy', () => {
  test('a first run has nothing in it, answers reads, and takes a change', async () => {
    const sidecar = await start();
    expect(sidecar.fresh).toBe(true);
    const { facade } = await page(sidecar);
    expect(await facade.read('listAreas')).toEqual([]);
    expect(await facade.read('listInbox')).toEqual([]);
    // Offline: with no server configured the engine is never started.
    expect(await facade.state()).toMatchObject({ status: 'offline', pending: 0 });
    expect(await facade.host('getConnection')).toEqual({ serverUrl: null, tokenSet: false });

    const { thought } = await facade.run('captureThought', { text: 'oil the made-up hinge', matchLimit: 0 });
    expect(thought).toMatchObject({ text: 'oil the made-up hinge', source: 'app' });
    expect((await facade.read('listInbox')).map((entry) => entry.text)).toEqual(['oil the made-up hinge']);
    // The change waits in the queue until there is a server.
    expect(await facade.state()).toMatchObject({ status: 'offline', pending: 1 });
    await expect(facade.runByName('noSuchOperation', {})).rejects.toMatchObject({ name: 'FacadeError' });
  });

  test('what was written is there on the next launch', async () => {
    const at = home();
    const first = await start(at);
    await (await page(first)).facade.run('captureThought', { text: 'kept across a restart', matchLimit: 0 });
    await first.stop();
    const second = await start(at);
    expect(second.fresh).toBe(false);
    expect((await (await page(second)).facade.read('listInbox')).map((entry) => entry.text)).toEqual(['kept across a restart']);
  });
});

describe('a page across sockets', () => {
  test('a newer socket of the same page replaces the older one', async () => {
    const sidecar = await start();
    const older = await page(sidecar, 'the-same-page-0001');
    const newer = await page(sidecar, 'the-same-page-0001');
    expect(await older.closed).toBe(1000);
    expect(await newer.facade.read('listAreas')).toEqual([]);
    // A different page is left alone.
    const other = await page(sidecar, 'another-page-0001');
    await page(sidecar, 'the-same-page-0001');
    expect(await newer.closed).toBe(1000);
    expect(other.socket.readyState).toBe(1);
  });

  test('a page that comes back in time is remembered, and one that stays away is forgotten', async () => {
    const sidecar = await start(home(), { sessionMs: 300 });
    const opId = ulid();
    const first = await page(sidecar, 'a-returning-page1');
    const made = await first.facade.run('captureThought', { text: 'sent once', matchLimit: 0 }, { opId });
    first.socket.close();
    await first.closed;

    // Back within the time: the same request gets the first answer, and nothing runs twice.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await page(sidecar, 'a-returning-page1');
    expect(await second.facade.run('captureThought', { text: 'sent once', matchLimit: 0 }, { opId })).toEqual(made);
    expect(await second.facade.read('listInbox')).toHaveLength(1);
    second.socket.close();
    await second.closed;

    // Away for longer than that: what was remembered for the page is gone, and the copy itself refuses the repeat.
    await new Promise((resolve) => setTimeout(resolve, 450));
    const third = await page(sidecar, 'a-returning-page1');
    await expect(third.facade.run('captureThought', { text: 'sent once', matchLimit: 0 }, { opId })).rejects.toMatchObject({ code: 'duplicate_operation' });
    expect(await third.facade.read('listInbox')).toHaveLength(1);
  });
});

describe('one sidecar for a copy', () => {
  test('a second one on the same copy is refused at once, and the first is unharmed', async () => {
    const at = home();
    const first = await start(at);
    const { facade } = await page(first);
    const before = Date.now();
    await expect(startSidecar({ dataDir: at.dataDir, env: at.env })).rejects.toBeInstanceOf(CopyInUseError);
    expect(() => openCopy(at.dataDir)).toThrow(CopyInUseError);
    expect(Date.now() - before).toBeLessThan(1000);
    await facade.run('captureThought', { text: 'still mine', matchLimit: 0 });
    expect(await facade.read('listInbox')).toHaveLength(1);
  });

  test('the lock is taken before the copy is opened: a second starter never makes or migrates it', () => {
    const directory = join(scratchDirectory(), 'atlas');
    mkdirSync(directory, { mode: 0o700 });
    // Another starter has the lock and has not made the copy yet.
    const lock = new DatabaseSync(join(directory, LOCK_FILE));
    lock.exec('BEGIN EXCLUSIVE');
    try {
      const before = Date.now();
      expect(() => openCopy(directory)).toThrow(CopyInUseError);
      expect(Date.now() - before).toBeLessThan(1000);
      expect(existsSync(join(directory, COPY_FILE))).toBe(false);
    } finally {
      lock.exec('ROLLBACK');
      lock.close();
    }
    // With the lock free, the copy is made.
    const copy = openCopy(directory);
    expect(copy.fresh).toBe(true);
    copy.close();
  });

  test('a copy held by something that does not know the lock is refused in the same words', () => {
    const at = home();
    openCopy(at.dataDir).close();
    const other = new DatabaseSync(join(at.dataDir, COPY_FILE));
    other.exec('PRAGMA locking_mode = EXCLUSIVE');
    other.exec('BEGIN EXCLUSIVE');
    try {
      expect(() => openCopy(at.dataDir)).toThrow(CopyInUseError);
    } finally {
      other.exec('ROLLBACK');
      other.close();
    }
    // Refused, and the lock it took on the way was given back.
    openCopy(at.dataDir).close();
  }, 15_000);

  test('stopping releases the copy', async () => {
    const at = home();
    const first = await start(at);
    await first.stop();
    const second = await start(at);
    expect(second.fresh).toBe(false);
  });
});

describe('the sidecar as a program', () => {
  interface Program {
    readonly lines: string[];
    readonly errors: string[];
    readonly exits: number[];
    readonly exited: Promise<number>;
    readonly stdin: PassThrough;
    readonly signals: EventEmitter;
    readonly around: Surroundings;
  }

  function program(dataHome: string, more: Partial<Surroundings> = {}): Program {
    const lines: string[] = [];
    const errors: string[] = [];
    const exits: number[] = [];
    const stdin = new PassThrough();
    const signals = new EventEmitter();
    let leave: (code: number) => void = () => undefined;
    const exited = new Promise<number>((resolve) => (leave = resolve));
    const around: Surroundings = {
      env: { XDG_DATA_HOME: join(dataHome, 'data'), XDG_CONFIG_HOME: join(dataHome, 'config'), HOME: dataHome },
      nodeVersion: process.versions.node,
      stdin,
      say: (line) => lines.push(line),
      complain: (line) => errors.push(line),
      onSignal: (signal, listener) => void signals.once(signal, listener),
      exit: (code) => {
        exits.push(code);
        leave(code);
      },
      agentTools: false,
      ...more,
    };
    return { lines, errors, exits, exited, stdin, signals, around };
  }
  const copyOf = (dataHome: string): string => join(dataHome, 'data', 'atlas');

  test('says one line with its address and secret, and nothing else', async () => {
    const dataHome = scratchDirectory();
    const { lines, errors, around, stdin, exited } = program(dataHome);
    const sidecar = await run(around);
    expect(sidecar).not.toBeNull();
    expect(lines).toHaveLength(1);
    const said = JSON.parse(lines[0] ?? '') as { url: string; secret: string };
    expect(Object.keys(said).sort()).toEqual(['secret', 'url']);
    expect(said.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
    expect(existsSync(join(copyOf(dataHome), COPY_FILE))).toBe(true);
    // The line is all the page needs.
    const { facade } = await page(said);
    expect(await facade.read('listAreas')).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(errors).toEqual([]);
    stdin.end();
    expect(await exited).toBe(0);
  });

  test('exits when its stdin closes, and the copy is free again', async () => {
    const dataHome = scratchDirectory();
    const { around, stdin, exited, exits } = program(dataHome);
    await run(around);
    expect(() => openCopy(copyOf(dataHome))).toThrow(CopyInUseError);
    stdin.end();
    expect(await exited).toBe(0);
    expect(exits).toEqual([0]);
    openCopy(copyOf(dataHome)).close();
  });

  test.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('exits on %s, closing the copy', async (signal) => {
    const dataHome = scratchDirectory();
    const { around, signals, exited, exits, stdin } = program(dataHome);
    await run(around);
    signals.emit(signal);
    // A second signal, or stdin closing while it stops, changes nothing.
    signals.emit(signal);
    stdin.end();
    expect(await exited).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(exits).toEqual([0]);
    openCopy(copyOf(dataHome)).close();
  });

  describe('asks the shell before the server address changes', () => {
    const configOf = (dataHome: string): string => join(dataHome, 'config', 'atlas', 'config.json');
    const refusal = (call: Promise<unknown>): Promise<{ code: string }> => call.then(() => ({ code: 'ACCEPTED' }), (error: unknown) => error as { code: string });
    async function asking(more: Partial<Surroundings> = {}) {
      const dataHome = scratchDirectory();
      const it = program(dataHome, more);
      await run(it.around);
      const mine = await page(JSON.parse(it.lines[0] ?? '') as { url: string; secret: string });
      onCleanUp(() => it.stdin.end());
      /** The question on stdout, once it is there. */
      const question = async (line: number): Promise<{ ask: string; id: number; next: string; current: string | null }> => {
        await until('the question is on stdout', () => it.lines.length > line);
        return JSON.parse(it.lines[line] ?? '') as { ask: string; id: number; next: string; current: string | null };
      };
      return { ...it, dataHome, mine, question };
    }

    test('a line on stdout asks; yes on stdin saves the address', async () => {
      const { mine, question, stdin, lines, dataHome } = await asking();
      const call = mine.facade.host('setServerUrl', { url: 'https://atlas.example.com/' });
      const asked = await question(1);
      expect(asked).toEqual({ ask: 'server', id: asked.id, next: 'https://atlas.example.com', current: null });
      expect(existsSync(configOf(dataHome))).toBe(false);
      stdin.write(`${JSON.stringify({ answer: asked.id, yes: true })}\n`);
      expect(await call).toEqual({ serverUrl: 'https://atlas.example.com', tokenSet: false });
      expect(lines).toHaveLength(2);
      // The next one names the address there is now.
      const again = refusal(mine.facade.host('setServerUrl', { url: 'https://other.example.com' }));
      const second = await question(2);
      expect(second).toMatchObject({ next: 'https://other.example.com', current: 'https://atlas.example.com' });
      expect(second.id).not.toBe(asked.id);
      stdin.write(`${JSON.stringify({ answer: second.id, yes: false })}\n`);
      expect(await again).toMatchObject({ code: 'not_confirmed' });
      expect(JSON.parse(readFileSync(configOf(dataHome), 'utf8'))).toEqual({ serverUrl: 'https://atlas.example.com' });
    });

    test('only a plain yes to the open question counts, however the lines arrive', async () => {
      const { mine, question, stdin, dataHome } = await asking();
      const call = refusal(mine.facade.host('setServerUrl', { url: 'https://atlas.example.com' }));
      const asked = await question(1);
      // Not answers: another question's number, words, a line too long to be one, half a line.
      stdin.write(`${JSON.stringify({ answer: asked.id + 1, yes: true })}\n`);
      stdin.write('yes\n');
      stdin.write('true\n{"yes":true}\n[]\nnull\n');
      stdin.write(`${JSON.stringify({ answer: asked.id, yes: true, padding: 'x'.repeat(400) })}\n`);
      stdin.write(`{"answer":${asked.id},`);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(existsSync(configOf(dataHome))).toBe(false);
      // A yes that is not `true` is a no.
      stdin.write(`"yes":"true"}\n`);
      expect(await call).toMatchObject({ code: 'not_confirmed' });
      expect(existsSync(configOf(dataHome))).toBe(false);
    });

    test('no answer in time is a no, and an answer that comes later changes nothing', async () => {
      const { mine, question, stdin, dataHome } = await asking({ answerMs: 120 });
      const call = refusal(mine.facade.host('setServerUrl', { url: 'https://atlas.example.com' }));
      const asked = await question(1);
      expect(await call).toMatchObject({ code: 'not_confirmed' });
      stdin.write(`${JSON.stringify({ answer: asked.id, yes: true })}\n`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(existsSync(configOf(dataHome))).toBe(false);
      expect(await mine.facade.host('getConnection')).toEqual({ serverUrl: null, tokenSet: false });
    });

    test('a second request while the box is open is refused without a second question', async () => {
      const { mine, question, stdin, lines } = await asking();
      const first = refusal(mine.facade.host('setServerUrl', { url: 'https://first.example.com' }));
      const asked = await question(1);
      expect(await refusal(mine.facade.host('setServerUrl', { url: 'https://second.example.com' }))).toMatchObject({ code: 'confirmation_open' });
      expect(lines).toHaveLength(2);
      stdin.write(`${JSON.stringify({ answer: asked.id, yes: false })}\n`);
      expect(await first).toMatchObject({ code: 'not_confirmed' });
    });

    test('the shell going away while the box is open saves nothing', async () => {
      const { mine, question, stdin, exited, dataHome } = await asking();
      void refusal(mine.facade.host('setServerUrl', { url: 'https://atlas.example.com' }));
      await question(1);
      stdin.end();
      expect(await exited).toBe(0);
      expect(existsSync(configOf(dataHome))).toBe(false);
    });

    test('what the page sends over its socket is never read as the shell’s answer', async () => {
      const { mine, question, stdin, dataHome } = await asking();
      const call = refusal(mine.facade.host('setServerUrl', { url: 'https://atlas.example.com' }));
      const asked = await question(1);
      mine.socket.send(JSON.stringify({ answer: asked.id, yes: true }));
      mine.socket.send(`${JSON.stringify({ answer: asked.id, yes: true })}\n`);
      mine.socket.send(JSON.stringify({ kind: 'host', id: 77, name: 'answer', input: { answer: asked.id, yes: true } }));
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(existsSync(configOf(dataHome))).toBe(false);
      stdin.write(`${JSON.stringify({ answer: asked.id, yes: false })}\n`);
      expect(await call).toMatchObject({ code: 'not_confirmed' });
    });
  });

  test('a second program on the same copy says why in its one line and exits with 1', async () => {
    const dataHome = scratchDirectory();
    const first = program(dataHome);
    await run(first.around);
    const second = program(dataHome);
    expect(await run(second.around)).toBeNull();
    expect(second.exits).toEqual([1]);
    expect(second.lines).toHaveLength(1);
    expect(JSON.parse(second.lines[0] ?? '')).toMatchObject({ error: { code: 'copy_in_use' } });
    first.stdin.end();
    expect(await first.exited).toBe(0);
  });

  test('a Node that is too old is named in the one line, and the copy is not touched', async () => {
    const dataHome = scratchDirectory();
    const old = program(dataHome, { nodeVersion: `${MINIMUM_NODE - 2}.11.0` });
    expect(await run(old.around)).toBeNull();
    expect(old.exits).toEqual([1]);
    expect(JSON.parse(old.lines[0] ?? '')).toMatchObject({ error: { code: 'node_too_old' } });
    expect(old.lines[0]).toContain(`${MINIMUM_NODE - 2}.11.0`);
    expect(existsSync(copyOf(dataHome))).toBe(false);
  });

  test('with ATLAS_DEBUG it says what it does on stderr, and never the secret or what was typed', async () => {
    const dataHome = scratchDirectory();
    const { around, lines, errors, stdin, exited } = program(dataHome);
    await run({ ...around, env: { ...around.env, ATLAS_DEBUG: '1' } });
    const said = JSON.parse(lines[0] ?? '') as { url: string; secret: string };
    await raw(said.url, { secret: `${said.secret}x` }).catch(() => undefined);
    const { facade } = await page(said);
    await facade.run('captureThought', { text: 'a made-up private line', matchLimit: 0 });
    await facade.read('listInbox');
    stdin.end();
    await exited;
    const log = errors.join('\n');
    expect(log).toContain('read listInbox');
    expect(log).toContain('run captureThought');
    expect(log).toMatch(/request \d+ took \d+\.\d ms/);
    expect(log).toContain(`origin ${PAGE_ORIGIN}`);
    expect(log).toContain('it did not offer the secret');
    expect(log).not.toContain(said.secret);
    expect(log).not.toContain('made-up private line');
    expect(lines).toHaveLength(1);
  });
});
