import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { closeDatabase, createDevice, listInbox, openDatabase, openRestore, restoreStatus, runOperation, type AtlasDb } from '@atlas/core';
import { getDeviceId } from '@atlas/core/browser';
import { buildApp, defaultConfig } from '@atlas/server';
import { MADE } from './copy.ts';
import { FakeStorage } from './fake-opfs.ts';
import { nativeScreens } from './native.ts';
import { capture, closeAll, closers, inbox, launch, until, type Settings } from './harness.ts';

/**
 * The copy as the app keeps it: the real SQLite WebAssembly build with its
 * `opfs-sahpool` layer, core, the sync engine, and the facade, on a stand-in
 * for the webview's storage that can lose what was not flushed. Only the
 * webview's storage and the Rust side are stand-ins. Words here are made up.
 */

afterEach(closeAll);

describe('the copy in the webview', () => {
  test('a change the page was told of is there after the power is cut', async () => {
    const storage = new FakeStorage();
    let app = await launch(storage);
    const device = getDeviceId(app.db);
    for (let round = 1; round <= 5; round++) {
      await capture(app, `thought ${round}`);
      // No close, and nothing written but not flushed survives.
      app.host.stop();
      storage.end('power');
      app = await launch(storage);
      expect(await inbox(app)).toEqual(Array.from({ length: round }, (_, at) => `thought ${at + 1}`));
      expect(await app.facade.state()).toMatchObject({ status: 'offline', pending: round });
    }
    expect(getDeviceId(app.db)).toBe(device);
    expect(app.db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    // Numbers of unanswered events lie above 2^50; they must come back exact.
    expect(app.db.prepare('SELECT typeof(max(seq)) AS kind, max(seq) > 1125899906842624 AS above FROM events').get()).toEqual({ kind: 'integer', above: 1 });
  });

  test('a copy that another Worker still holds is refused, waited for, and never deleted', async () => {
    const storage = new FakeStorage();
    const first = await launch(storage);
    await capture(first, 'kept');
    await expect(launch(storage)).rejects.toThrow();
    // The worst case: all but one of the files are free, so nothing but the setting stops the layer from deleting them.
    first.host.stop();
    storage.end('killed');
    const one = [...storage.files].filter(([path]) => path.startsWith('/atlas-copy/')).at(-1)![1];
    one.held = true;
    await expect(launch(storage)).rejects.toThrow();
    setTimeout(() => (one.held = false), 300);
    expect(await inbox(await launch(storage, undefined, 3000))).toEqual(['kept']);
  });

  // The layer empties a file whose header it cannot read, and SQLite makes a new database where there is none.
  const damage: [string, (storage: FakeStorage, copy: string) => void][] = [
    ['whose header was zeroed', (storage, copy) => void storage.files.get(copy)!.written.fill(0, 0, 4096)],
    ['whose name was damaged', (storage, copy) => void (storage.files.get(copy)!.written[0] = 0)],
    ['whose flags say to delete it', (storage, copy) => void (storage.files.get(copy)!.written[515]! |= 0x8)],
    ['that was cut down to its header', (storage, copy) => void (storage.files.get(copy)!.written = storage.files.get(copy)!.written.slice(0, 4096))],
    ['whose file is gone', (storage, copy) => void storage.files.delete(copy)],
    ['whose SQLite header was damaged', (storage, copy) => void storage.files.get(copy)!.written.fill(7, 4096, 4196)],
  ];
  test.each(damage)('a copy %s is refused, and nothing in it is changed', async (_, harm) => {
    const storage = new FakeStorage();
    const app = await launch(storage);
    await capture(app, 'kept');
    app.host.stop();
    storage.end('killed');
    const copy = [...storage.files].find(([, file]) => Buffer.from(file.written.subarray(0, 10)).toString() === '/atlas.db\0')![0];
    harm(storage, copy);
    const before = [...storage.files].map(([path, file]) => [path, Buffer.from(file.written).toString('base64')]);
    await expect(launch(storage)).rejects.toThrow();
    storage.end('killed');
    const after = [...storage.files].map(([path, file]) => [path, Buffer.from(file.written).toString('base64')]);
    expect(after).toEqual(before);
  });

  test('a damaged copy is refused also where nothing says one was made, and a first start cut short is not', async () => {
    const storage = new FakeStorage();
    const app = await launch(storage);
    app.host.stop();
    storage.end('killed');
    storage.files.delete(`/${MADE}`);
    const copy = [...storage.files.values()].find((file) => Buffer.from(file.written.subarray(0, 10)).toString() === '/atlas.db\0')!;
    const [whole, size] = [copy.written.slice(), copy.written.length];
    copy.written.fill(0, 0, 4096);
    await expect(launch(storage)).rejects.toThrow(/damaged/);
    expect(copy.written.length).toBe(size);
    // Named, nothing written to it yet, and a journal beside it: there was never a copy to lose.
    copy.written = whole.slice(0, 4096);
    storage.end('killed');
    expect(await inbox(await launch(storage))).toEqual([]);
  });

  test('the host answers the page about its agent tools: there are none', async () => {
    const app = await launch(new FakeStorage(), { serverUrl: 'https://atlas.example', token: null });
    await expect(app.facade.host('getAgentTools', undefined)).rejects.toMatchObject({ code: 'unsupported' });
    await expect(app.facade.host('copyAgentToolsSecret', undefined)).rejects.toMatchObject({ code: 'unsupported' });
    expect(await app.facade.host('getConnection', undefined)).toEqual({ serverUrl: 'https://atlas.example', tokenSet: false });
  });
});

describe('with a server', () => {
  test('a copy made offline is paired, syncs both ways, and the token never reaches the page or the copy', async () => {
    const server = openDatabase(':memory:', { timeZone: 'UTC' });
    const web = buildApp({ db: server, config: { ...defaultConfig, port: 0, logLevel: 'silent', streamPollMs: 25 } });
    const url = await web.listen({ host: '127.0.0.1', port: 0 });
    closers.push(async () => {
      await web.close();
      closeDatabase(server);
    });
    const { token, device } = createDevice(server, { actor: 'system' }, { name: 'phone', kind: 'phone' });
    const other = createDevice(server, { actor: 'system' }, { name: 'laptop', kind: 'desktop' });

    const storage = new FakeStorage();
    const settings: Settings = { serverUrl: null, token: null };
    let app = await launch(storage, settings);
    await capture(app, 'made with no server');
    expect(await app.facade.host('setServerUrl', { url })).toEqual({ serverUrl: url, tokenSet: false });
    expect(await app.facade.host('replaceDeviceToken', { token })).toEqual({ serverUrl: url, tokenSet: true });
    await until('the change reached the server', () => listInbox(server, { viewer: 'user' }).some((thought) => thought.text === 'made with no server'));
    await until('nothing waits', async () => (await app.facade.state()).pending === 0);
    expect(getDeviceId(app.db)).toBe(device.id);

    const sent = await fetch(`${url}/thoughts`, { method: 'POST', headers: { authorization: `Bearer ${other.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'from the laptop' }) });
    expect(sent.ok).toBe(true);
    await until('the other change arrived', async () => (await inbox(app)).includes('from the laptop'));

    // Stopped by force and started again: it goes on where it was.
    app.host.stop();
    storage.end('killed');
    const heard = app.heard;
    app = await launch(storage, settings);
    await until('it is live again', async () => (await app.facade.state()).status === 'live');
    expect(await inbox(app)).toEqual(['from the laptop', 'made with no server']);

    const secret = token.split('_').slice(2).join('_');
    expect([...heard, ...app.heard].join('\n')).not.toContain(secret);
    for (const file of storage.files.values()) expect(Buffer.from(file.written).includes(secret)).toBe(false);
  });

  test('the phone has when the server last heard from another device after it connects, and the screens hear of it as news and not as a change', async () => {
    const db = openDatabase(':memory:');
    const web = buildApp({ db, config: { ...defaultConfig, logLevel: 'silent' } });
    const url = await web.listen({ host: '127.0.0.1', port: 0 });
    closers.push(async () => {
      await web.close();
      closeDatabase(db);
    });
    const phone = createDevice(db, { actor: 'system' }, { name: 'phone', kind: 'phone' });
    const laptop = createDevice(db, { actor: 'system' }, { name: 'laptop', kind: 'desktop' });
    const app = await launch(new FakeStorage(), { serverUrl: url, token: phone.token });
    const live = async (): Promise<boolean> => (await app.facade.state()).status === 'live';
    const seen = async (): Promise<string | null | undefined> => (await app.facade.read('listDevices')).find((one) => one.id === laptop.device.id)?.lastSeenAt;
    await until('the phone is in step', live);
    expect(await seen()).toBeNull();

    const me = (await (await fetch(`${url}/me`, { headers: { authorization: `Bearer ${laptop.token}` } })).json()) as { lastSeenAt: string };
    const told: string[] = [];
    const screens = nativeScreens();
    app.facade.onChange((notice) => told.push(screens.told({ kind: 'change', notice })));
    // Connects again, with the copy it has.
    await app.facade.host('replaceDeviceToken', { token: phone.token });
    await until('the phone has the time', async () => (await seen()) === me.lastSeenAt);
    expect(told.map((text) => JSON.parse(text) as unknown)).toContainEqual({ kind: 'again', reads: ['listDevices'] });
    expect(told.filter((text) => text.includes('"wrote":true'))).toEqual([]);
    expect(await app.facade.state()).toMatchObject({ status: 'live', pending: 0, lastError: null });
  });

  test('a server put back from a backup stops the phone, which keeps everything and gives back what the server lacks', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'atlas-android-'));
    closers.push(() => rmSync(directory, { recursive: true, force: true }));
    const start = async (file: string, port: number) => {
      const db = openDatabase(join(directory, file), { timeZone: 'UTC' });
      const web = buildApp({ db, config: { ...defaultConfig, port, logLevel: 'silent', streamPollMs: 25 } });
      const url = await web.listen({ host: '127.0.0.1', port });
      let open = true;
      const stop = async (): Promise<void> => {
        if (!open) return;
        open = false;
        await web.close();
        closeDatabase(db);
      };
      closers.push(stop);
      return { db, url, stop };
    };
    const texts = (db: AtlasDb): string[] => listInbox(db, { viewer: 'user' }).map((thought) => thought.text).sort();

    const first = await start('server.db', 0);
    const { token } = createDevice(first.db, { actor: 'system' }, { name: 'phone', kind: 'phone' });
    runOperation(first.db, { actor: 'user' }, 'captureThought', { text: 'in the backup' });
    first.db.prepare('VACUUM INTO :file').run({ file: join(directory, 'backup.db') });
    const large = 'x'.repeat(90_000);
    const app = await launch(new FakeStorage(), { serverUrl: first.url, token });
    await capture(app, 'after the backup');
    await capture(app, large);
    await until('the server has both', async () => (await app.facade.state()).pending === 0 && texts(first.db).length === 3);
    await first.stop();

    const restored = await start('backup.db', Number(new URL(first.url).port));
    await capture(app, 'made while it was away');
    await until('the phone sees that the server is behind', async () => (await app.facade.state()).lastError?.code === 'ahead_of_server');
    const all = ['after the backup', 'in the backup', 'made while it was away', large];
    expect(await inbox(app)).toEqual(all);
    expect(texts(restored.db)).toEqual(['in the backup']);

    openRestore(restored.db, ['phone']);
    // Opening the settings again asks the server at once, as opening the app does.
    await app.facade.host('replaceDeviceToken', { token });
    await until('the server has everything', () => texts(restored.db).length === 4);
    await until('the phone is in step', async () => (await app.facade.state()).status === 'live' && (await app.facade.state()).pending === 0);
    expect(restoreStatus(restored.db)?.finishedAt).toEqual(expect.any(String));
    expect(texts(restored.db)).toEqual(all);
    expect(await inbox(app)).toEqual(all);
    expect(app.spoken.some((message) => message.includes('"type":"record"') && message.length > large.length)).toBe(true);
  });
});
