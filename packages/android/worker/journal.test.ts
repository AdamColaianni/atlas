import { afterEach, describe, expect, test } from 'vitest';
import { closeDatabase, createDevice, listEvents, listInbox, listTrashedThoughts, openDatabase, runOperation, ulid, type AtlasDb } from '@atlas/core';
import { PROTOCOL_VERSION, currentSchemaVersion, getDeviceId, getLastSeq, holdPending, listPending } from '@atlas/core/browser';
import { buildApp, defaultConfig } from '@atlas/server';
import { JournalFile } from './fake-journal.ts';
import { FakeStorage } from './fake-opfs.ts';
import { capture, closeAll, closers, inbox, launch, until, type App, type Settings } from './harness.ts';
import { seal } from './seal.ts';
import { hostTransaction, withEventsUnlocked } from '../../core/src/events.ts';
import { removePending, setLastSeq } from '../../core/src/sync/state.ts';

/**
 * No change that was confirmed is lost when the webview clears its storage.
 * A cleared copy is a new, empty `FakeStorage` with the same journal, which
 * is what the phone leaves. Words here are made up.
 */
afterEach(closeAll);

interface Server {
  readonly db: AtlasDb;
  readonly settings: Settings;
  close(): Promise<void>;
}
async function serve(): Promise<Server> {
  const db = openDatabase(':memory:', { timeZone: 'UTC' });
  const web = buildApp({ db, config: { ...defaultConfig, port: 0, logLevel: 'silent', streamPollMs: 25 } });
  const serverUrl = await web.listen({ host: '127.0.0.1', port: 0 });
  let open = true;
  const close = async (): Promise<void> => {
    if (!open) return;
    open = false;
    await web.close();
    closeDatabase(db);
  };
  closers.push(close);
  return { db, settings: { serverUrl, token: createDevice(db, { actor: 'system' }, { name: 'phone', kind: 'phone' }).token }, close };
}
const OFFLINE: Settings = { serverUrl: null, token: null };
const texts = (db: AtlasDb): string[] => listInbox(db, { viewer: 'user' }).map((thought) => thought.text).sort();
const settled = (app: App): Promise<void> => until('nothing waits', async () => (await app.facade.state()).status === 'live' && (await app.facade.state()).pending === 0);
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** The phone kills the app, and clears the webview's storage. */
function cleared(app: App): FakeStorage {
  app.host.stop();
  return new FakeStorage();
}
/** The phone kills the app, and leaves its storage. */
function killed(app: App, storage: FakeStorage): void {
  app.host.stop();
  storage.end('killed');
}

describe('the webview clears the copy', () => {
  test('before it ever synced: ten changes are back at once, with no server, and reach one once', async () => {
    const journal = new JournalFile();
    let app = await launch(new FakeStorage(), OFFLINE, 0, journal);
    for (let n = 0; n < 8; n++) await capture(app, `thought ${n}`);
    // Two that need an earlier one: they come back only in order.
    const first = (await app.facade.read('listInbox')).find((thought) => thought.text === 'thought 0')!;
    await app.facade.run('editThought', { thoughtId: first.id, text: 'thought 0, reworded' });
    await app.facade.run('trashThought', { thoughtId: (await app.facade.read('listInbox')).find((thought) => thought.text === 'thought 1')!.id });
    const before = await inbox(app);
    const queue = listPending(app.db);

    const storage = cleared(app);
    app = await launch(storage, OFFLINE, 0, journal);
    expect(await inbox(app)).toEqual(before);
    expect(await app.facade.state()).toMatchObject({ status: 'offline', pending: 10 });
    expect(listPending(app.db).map(({ sent: _, ...op }) => op)).toEqual(queue.map(({ sent: _, ...op }) => op));

    killed(app, storage);
    const server = await serve();
    app = await launch(storage, server.settings, 0, journal);
    await settled(app);
    expect(texts(server.db)).toEqual(before);
    expect(await inbox(app)).toEqual(before);
    await until('the journal is empty', () => journal.text() === '');
  });

  test('a file written before thoughts could be trashed: a change queued under the old name comes back under the new one, and arrives', async () => {
    const journal = new JournalFile();
    let app = await launch(new FakeStorage(), OFFLINE, 0, journal);
    await capture(app, 'not this one');
    await app.facade.run('trashThought', { thoughtId: (await app.facade.read('listInbox'))[0]!.id });
    cleared(app);
    // As that version wrote it. The stand-in keeps the file as lines; the shell's own file cannot be edited here.
    const file = journal as unknown as { lines: (readonly [string, string])[] };
    file.lines = file.lines.map(([id, text]) => [id, text.replace('"trashThought"', '"archiveThought"')] as const);
    app = await launch(new FakeStorage(), OFFLINE, 0, journal);
    expect(listPending(app.db).map((op) => op.name)).toEqual(['captureThought', 'trashThought']);
    expect(await inbox(app)).toEqual([]);
    expect((await app.facade.read('listTrashedThoughts')).map((thought) => thought.text)).toEqual(['not this one']);
    expect(journal.text()).not.toContain('archiveThought');

    const server = await serve();
    app = await launch(cleared(app), server.settings, 0, journal);
    await settled(app);
    expect(texts(server.db)).toEqual([]);
    expect(listTrashedThoughts(server.db).map((thought) => thought.text)).toEqual(['not this one']);
  });

  test('after it synced: five changes made offline are back, also those that need what only the server has', async () => {
    const journal = new JournalFile();
    const server = await serve();
    runOperation(server.db, { actor: 'user' }, 'captureThought', { text: 'the server has this' });
    const storage = new FakeStorage();
    let app = await launch(storage, server.settings, 0, journal);
    await settled(app);
    const theirs = (await app.facade.read('listInbox'))[0]!;
    const away: Settings = { serverUrl: 'http://127.0.0.1:9', token: server.settings.token };
    killed(app, storage);
    app = await launch(storage, away, 0, journal);
    for (let n = 0; n < 4; n++) await capture(app, `offline ${n}`);
    await app.facade.run('editThought', { thoughtId: theirs.id, text: 'the server has this, reworded' });
    const queue = listPending(app.db);
    expect(queue.map((op) => op.base > 0)).toEqual(Array(5).fill(true));

    // Still no connection: what can be shown is shown, and the edit waits for the thought it is about.
    let empty = cleared(app);
    app = await launch(empty, away, 0, journal);
    expect(await inbox(app)).toEqual(['offline 0', 'offline 1', 'offline 2', 'offline 3']);
    expect(listPending(app.db).map(({ opId, base, at }) => ({ opId, base, at }))).toEqual(queue.map(({ opId, base, at }) => ({ opId, base, at })));
    // And cleared once more, before anything came of it.
    empty = cleared(app);
    app = await launch(empty, server.settings, 0, journal);
    await settled(app);
    const all = ['offline 0', 'offline 1', 'offline 2', 'offline 3', 'the server has this, reworded'];
    expect(texts(server.db)).toEqual(all);
    expect(await inbox(app)).toEqual(all);
  });

  test('while changes were on their way: what the server took is not made twice, and the rest arrives', async () => {
    const journal = new JournalFile();
    const server = await serve();
    let app = await launch(new FakeStorage(), server.settings, 0, journal);
    await settled(app);
    // The server takes the first one, and the app is killed before the copy hears of it.
    app.deaf = true;
    await capture(app, 'taken, not heard');
    await until('the server has it', () => texts(server.db).length === 1);
    await capture(app, 'taken too');
    await until('the server has both', () => texts(server.db).length === 2);
    const sent = cleared(app);
    app = await launch(sent, { serverUrl: 'http://127.0.0.1:9', token: server.settings.token }, 0, journal);
    await capture(app, 'made after');
    expect(await inbox(app)).toEqual(['made after', 'taken too', 'taken, not heard']);
    app = await launch(cleared(app), server.settings, 0, journal);
    await settled(app);
    expect(texts(server.db)).toEqual(['made after', 'taken too', 'taken, not heard']);
    expect(await inbox(app)).toEqual(texts(server.db));
    await until('the journal is empty', () => journal.text() === '');
  });

  test('a copy of one server does not give its changes to another after it was cleared', async () => {
    const journal = new JournalFile();
    const [mine, other] = [await serve(), await serve()];
    const storage = new FakeStorage();
    let app = await launch(storage, mine.settings, 0, journal);
    await settled(app);
    killed(app, storage);
    app = await launch(storage, OFFLINE, 0, journal);
    await capture(app, 'for my server');
    app = await launch(cleared(app), other.settings, 0, journal);
    await until('it stops', async () => (await app.facade.state()).lastError?.code === 'wrong_server');
    expect(texts(other.db)).toEqual([]);
    expect(await inbox(app)).toEqual(['for my server']);
  });
});

describe('a kill between the two writes', () => {
  test('the copy has it and the journal does not: the page was not told that it is kept, and the next start writes it', async () => {
    const journal = new JournalFile();
    const storage = new FakeStorage();
    let app = await launch(storage, OFFLINE, 0, journal);
    await capture(app, 'first');
    journal.lost = () => 'before';
    let told = false;
    void capture(app, 'cut off').then(() => (told = true));
    await pause(50);
    expect(told).toBe(false);
    // It may show it, though, and a read does not wait for the journal.
    expect(app.heard.filter((message) => message.includes('"kind":"change"')).length).toBe(2);
    expect(await inbox(app)).toEqual(['cut off', 'first']);
    expect(listPending(app.db).length).toBe(2);
    killed(app, storage);
    journal.lost = null;
    app = await launch(storage, OFFLINE, 0, journal);
    app = await launch(cleared(app), OFFLINE, 0, journal);
    expect(await inbox(app)).toEqual(['cut off', 'first']);
  });

  test('the journal has it and its answer was lost: it is there once', async () => {
    const journal = new JournalFile();
    const storage = new FakeStorage();
    let app = await launch(storage, OFFLINE, 0, journal);
    journal.lost = () => 'after';
    void capture(app, 'written');
    await until('it was written', () => journal.text().includes('written'));
    killed(app, storage);
    journal.lost = null;
    app = await launch(storage, OFFLINE, 0, journal);
    expect(await inbox(app)).toEqual(['written']);
    expect(listPending(app.db).length).toBe(1);
  });

  test('the copy has the answer and the journal still has the change: running it again changes nothing', async () => {
    const journal = new JournalFile();
    const server = await serve();
    const storage = new FakeStorage();
    let app = await launch(storage, server.settings, 0, journal);
    await settled(app);
    await capture(app, 'to archive');
    await settled(app);
    const thoughtId = (await app.facade.read('listInbox'))[0]!.id;
    killed(app, storage);
    app = await launch(storage, { serverUrl: 'http://127.0.0.1:9', token: server.settings.token }, 0, journal);
    await capture(app, 'applied');
    // This one the server drops: the thought is trashed there meanwhile. A drop leaves no event in the copy.
    await app.facade.run('trashThought', { thoughtId });
    runOperation(server.db, { actor: 'user' }, 'trashThought', { thoughtId });
    killed(app, storage);
    journal.lost = (write) => (write.remove.length > 0 ? 'before' : null);
    app = await launch(storage, server.settings, 0, journal);
    await until('the copy has the answers', () => listPending(app.db).length === 0);
    expect(journal.text()).toContain('applied');
    expect(server.db.prepare(`SELECT count(*) AS n FROM sync_ops WHERE outcome = 'dropped'`).get()).toEqual({ n: 1 });
    const events = listEvents(server.db, { limit: 1000 }).length;
    killed(app, storage);
    journal.lost = null;
    app = await launch(storage, server.settings, 0, journal);
    await settled(app);
    expect(texts(server.db)).toEqual(['applied']);
    expect(await inbox(app)).toEqual(['applied']);
    expect(listEvents(server.db, { limit: 1000 }).length).toBe(events);
    await until('the journal is empty', () => journal.text() === '');
  });
});

/** What the native screens send: a change with its id, and the reads they show. Resolves with nothing; `heard` has what came. */
const SHOWN = [{ key: 'inbox', name: 'listInbox' }, { key: 'zone', name: 'getSettings' }, { key: 'like', name: 'findMatches', input: { text: 'walnuts' } }];
function tap(app: App, id: number, name: string, input: object, opId = ulid()): string {
  app.host.handle({ kind: 'run', id, name, input, opId, reads: SHOWN });
  return opId;
}
interface Heard {
  readonly kind: string;
  readonly id?: number;
  readonly ok?: boolean;
  readonly error?: { readonly code: string };
  readonly opId?: string;
  readonly wrote?: boolean;
  readonly reads?: readonly string[];
  readonly answers?: { readonly inbox?: readonly { readonly text: string }[] };
  readonly notice?: { readonly everything: boolean };
}
const heardBy = (app: App): Heard[] => app.heard.map((one) => JSON.parse(one) as Heard);
/** In a word each, the messages about changes. */
const told = (app: App, from = 0): string[] =>
  heardBy(app)
    .slice(from)
    .flatMap((one) => (one.kind === 'made' ? ['made'] : one.kind === 'change' ? [one.notice?.everything === true ? 'read again' : 'change'] : one.kind === 'reply' && one.id !== undefined && one.id >= 900 ? [one.ok === true ? 'kept' : String(one.error?.code)] : []));

describe('a change is shown before it is on disk', () => {
  test('the notice carries the new answers, goes before the copy is flushed, and is not the answer', async () => {
    const journal = new JournalFile();
    const storage = new FakeStorage();
    const app = await launch(storage, OFFLINE, 0, journal);
    await capture(app, 'first');
    const from = app.heard.length;
    const flushed = (): string => [...storage.files.values()].map((file) => Buffer.from(file.flushed).toString('latin1')).join();
    let before: boolean | null = null;
    const push = app.heard.push.bind(app.heard);
    app.heard.push = (one) => {
      if (one.includes('"kind":"made"')) before = !flushed().includes('walnuts, unsalted');
      return push(one);
    };
    const opId = tap(app, 900, 'captureThought', { text: 'walnuts, unsalted', matchLimit: 0 });
    // Told in the same turn, while the journal has not heard of it.
    expect(told(app, from)).toEqual(['made']);
    expect(before).toBe(true);
    expect(flushed()).toContain('walnuts, unsalted');
    expect(journal.text()).not.toContain('walnuts');
    const made = heardBy(app).find((one) => one.kind === 'made')!;
    expect(made).toMatchObject({ opId, wrote: true });
    expect(made.reads).toEqual(expect.arrayContaining(['listInbox', 'findMatches']));
    // What it cannot have changed is not there, nor what takes long to work out.
    expect(Object.keys(made.answers!)).toEqual(['inbox']);
    expect(made.answers!.inbox).toEqual(JSON.parse(JSON.stringify(await app.facade.read('listInbox'))));
    await until('it is kept', () => told(app, from).includes('kept'));
    expect(told(app, from)).toEqual(['made', 'kept']);
    expect(journal.text()).toContain('walnuts');
  });

  test('a kill between the notice and the journal: it is there once, also when it is asked for again', async () => {
    const journal = new JournalFile();
    const storage = new FakeStorage();
    let app = await launch(storage, OFFLINE, 0, journal);
    journal.lost = () => 'before';
    const opId = tap(app, 900, 'captureThought', { text: 'shown, then killed', matchLimit: 0 });
    await pause(50);
    expect(told(app)).toEqual(['made']);
    killed(app, storage);
    journal.lost = null;
    app = await launch(storage, OFFLINE, 0, journal);
    expect(journal.text()).toContain('shown, then killed');
    tap(app, 901, 'captureThought', { text: 'shown, then killed', matchLimit: 0 }, opId);
    await until('it is answered', () => told(app).length > 0);
    expect(told(app)).toEqual(['duplicate_operation']);
    app = await launch(cleared(app), OFFLINE, 0, journal);
    expect(await inbox(app)).toEqual(['shown, then killed']);
  });

  test('the journal cannot take it: the screens read again, and then hear that it was not saved', async () => {
    const journal = new JournalFile();
    const app = await launch(new FakeStorage(), OFFLINE, 0, journal);
    journal.full = true;
    tap(app, 900, 'captureThought', { text: 'no room', matchLimit: 0 });
    await until('it is answered', () => told(app).length === 3);
    expect(told(app)).toEqual(['made', 'read again', 'not_saved']);
    // The next is refused before it is made, so nothing is shown.
    tap(app, 901, 'captureThought', { text: 'refused', matchLimit: 0 });
    await until('it is refused', () => told(app).length === 4);
    expect(told(app)[3]).toBe('not_kept');
    expect(await inbox(app)).toEqual(['no room']);
  });

  test('the copy cannot take it: nothing was changed, the screens read again, and the change is an error', async () => {
    const journal = new JournalFile();
    const storage = new FakeStorage();
    const app = await launch(storage, OFFLINE, 0, journal);
    await capture(app, 'first');
    const from = app.heard.length;
    // The first flush is of the rollback journal's name, when the change begins. The rest are the commit's.
    storage.cutAfter = 1;
    tap(app, 900, 'captureThought', { text: 'never there', matchLimit: 0 });
    storage.cutAfter = Infinity;
    expect(told(app, from)).toEqual(['made', 'read again']);
    await until('it is answered', () => told(app, from).length === 3);
    expect(told(app, from)[2]).toBe('internal');
    expect(await inbox(app)).toEqual(['first']);
    expect(listPending(app.db).length).toBe(1);
    expect(journal.text()).not.toContain('never there');
    tap(app, 901, 'captureThought', { text: 'after it', matchLimit: 0 });
    await until('it goes on', () => told(app, from).includes('kept'));
    expect(await inbox(app)).toEqual(['after it', 'first']);
  });

  test('a refused change and a scrub are not told of early', async () => {
    const journal = new JournalFile();
    const app = await launch(new FakeStorage(), OFFLINE, 0, journal);
    await capture(app, 'the secret words');
    const from = app.heard.length;
    tap(app, 900, 'trashThought', { thoughtId: ulid() });
    await until('it is refused', () => told(app, from).length === 1);
    expect(told(app, from)).toEqual(['not_found']);
    tap(app, 901, 'scrubThought', { thoughtId: (await app.facade.read('listInbox'))[0]!.id });
    await until('it is scrubbed', () => told(app, from).includes('kept'));
    expect(told(app, from)).toEqual(['not_found', 'read again', 'kept']);
    expect(journal.text()).not.toContain('secret');
  });
});

describe('the journal itself', () => {
  test('a scrub takes the text out of the file, whether the change was sent or not', async () => {
    const journal = new JournalFile();
    const server = await serve();
    const storage = new FakeStorage();
    let app = await launch(storage, OFFLINE, 0, journal);
    await capture(app, 'the secret words');
    await capture(app, 'other');
    expect(journal.text()).toContain('secret');
    const thoughtId = (await app.facade.read('listInbox')).find((thought) => thought.text.includes('secret'))!.id;
    await app.facade.run('scrubThought', { thoughtId });
    expect(journal.text()).not.toContain('secret');
    expect(journal.text()).toContain('other');
    expect(listPending(app.db).length).toBe(3);
    // Put back masked, and answered: nothing is left.
    app = await launch(cleared(app), server.settings, 0, journal);
    await settled(app);
    await until('the journal is empty', () => journal.text() === '');
    expect(JSON.stringify(listEvents(server.db, { limit: 1000 }))).not.toContain('secret');
  });

  test('an answered change leaves the file soon, though others still wait', async () => {
    const journal = new JournalFile();
    const server = await serve();
    const storage = new FakeStorage();
    let app = await launch(storage, OFFLINE, 0, journal);
    // The longest text core takes, held back from the server, so the journal is never empty here.
    const large = 'z"\n'.repeat(33_333).trim();
    await capture(app, large);
    holdPending(app.db, listPending(app.db)[0]!.opId, 'conflict_id');
    await capture(app, 'answered soon');
    killed(app, storage);
    app = await launch(storage, server.settings, 0, journal);
    await until('it is answered', async () => (await app.facade.state()).pending === 1 && texts(server.db).length === 1);
    await until('nothing of it is left', () => !journal.text().includes('answered soon'));
    app = await launch(cleared(app), OFFLINE, 0, journal);
    expect(await inbox(app)).toEqual([large]);
  });

  test('after the copy was cleared, a scrub still masks what never went out; and it is written that a change goes out before it does', async () => {
    const journal = new JournalFile();
    let app = await launch(new FakeStorage(), OFFLINE, 0, journal);
    await capture(app, 'the secret words');
    await capture(app, 'other');
    let storage = cleared(app);
    app = await launch(storage, OFFLINE, 0, journal);
    expect(listPending(app.db).map((op) => op.sent)).toEqual([false, false]);
    await app.facade.run('scrubThought', { thoughtId: (await app.facade.read('listInbox')).find((thought) => thought.text.includes('secret'))!.id });
    expect(journal.text()).not.toContain('secret');
    expect(JSON.stringify(listPending(app.db))).not.toContain('secret');
    killed(app, storage);
    // The journal does not say that they went out, so they do not go.
    const server = await serve();
    journal.lost = (write) => (write.put.some(([, text]) => text.includes('"sent":true')) ? 'before' : null);
    app = await launch(storage, server.settings, 0, journal);
    await until('it is live', async () => (await Promise.race([app.facade.state(), pause(50)]))?.status === 'live' || app.spoken.length > 0);
    await pause(200);
    expect(app.spoken.filter((message) => message.startsWith('{"type":"op"'))).toEqual([]);
    expect(texts(server.db)).toEqual([]);
    journal.lost = null;
    storage = cleared(app);
    app = await launch(storage, server.settings, 0, journal);
    await settled(app);
    expect(texts(server.db)).toContain('other');
    expect(JSON.stringify(listEvents(server.db, { limit: 1000 }))).not.toContain('secret');
  });

  test('damaged records, and settings that cannot be read, are told of in the state', async () => {
    const journal = new JournalFile();
    journal.damaged = 2;
    let app = await launch(new FakeStorage(), OFFLINE, 0, journal);
    expect((await app.facade.state()).lastError).toMatchObject({ code: 'journal_damaged', message: expect.stringContaining('2 unsent changes') });
    const unreadable = { code: 'config_unreadable', message: 'Nothing was changed.' };
    app = await launch(cleared(app), OFFLINE, 0, journal, (command) => (command === 'connection_get' ? Promise.reject(unreadable) : null));
    expect((await app.facade.state()).lastError).toEqual(unreadable);
    expect(await app.facade.host('getConnection', undefined)).toEqual({ serverUrl: null, tokenSet: false });
  });

  test('a full phone: the change is not confirmed, the next is refused before it is made, and then it goes on', async () => {
    const journal = new JournalFile();
    const storage = new FakeStorage();
    let app = await launch(storage, OFFLINE, 0, journal);
    journal.full = true;
    await expect(capture(app, 'made, not safe')).rejects.toMatchObject({ code: 'not_saved', message: expect.stringMatching(/not saved.*Free some space/) });
    await expect(capture(app, 'refused')).rejects.toMatchObject({ code: 'not_kept' });
    expect(await inbox(app)).toEqual(['made, not safe']);
    journal.full = false;
    await capture(app, 'made after');
    app = await launch(cleared(app), OFFLINE, 0, journal);
    expect(await inbox(app)).toEqual(['made after', 'made, not safe']);
  });

  test('a script in the page that plays the server is not believed, and a false copy does not empty the journal', async () => {
    const journal = new JournalFile();
    const server = await serve();
    const storage = new FakeStorage();
    // It listens to an honest connection first.
    const overheard: unknown[] = [];
    let app = await launch(storage, server.settings, 0, journal, (command, tell, honest) =>
      command !== 'sync_open'
        ? null
        : honest((event) => {
            overheard.push(event);
            tell(event);
          }),
    );
    await settled(app);
    await capture(app, 'heard once');
    await settled(app);
    expect(overheard.length).toBeGreaterThan(3);
    killed(app, storage);

    // Then it lets nothing through, and answers by itself.
    let say: ((event: unknown) => void) | null = null;
    app = await launch(storage, server.settings, 0, journal, (command, tell) => {
      if (!command.startsWith('sync_')) return null;
      if (command === 'sync_open') say = tell;
      return Promise.resolve(null);
    });
    await capture(app, 'still here');
    await until('a socket is asked for', () => say !== null);
    const { opId } = listPending(app.db)[0]!;
    const seq = getLastSeq(app.db);
    const played = [
      { type: 'open' },
      ...[
        { type: 'welcome', protocol: PROTOCOL_VERSION, schemaVersion: currentSchemaVersion(app.db), deviceId: getDeviceId(app.db), timeZone: 'UTC', seq },
        { type: 'caught-up', seq },
        { type: 'result', opId, outcome: 'applied' },
      ].map((message) => ({ type: 'message', text: JSON.stringify(message) })),
    ];
    for (const [n, event] of played.entries()) {
      say!(event);
      say!(await seal(btoa('k'.repeat(32)), 'atlas-sync-answer', { line: 'guessed', n, event }));
    }
    for (const event of overheard) say!(event);
    await pause(100);
    expect(await app.facade.state()).toMatchObject({ status: 'connecting', pending: 1 });
    expect(app.spoken).toEqual([]);
    expect(journal.text()).toContain('still here');

    // It writes a copy that says the server has answered.
    hostTransaction(app.db, () => {
      withEventsUnlocked(app.db, () => app.db.prepare('UPDATE events SET seq = :seq + (SELECT count(*) FROM events e WHERE e.op_id = :op AND e.seq <= events.seq) WHERE op_id = :op').run({ seq, op: opId }));
      removePending(app.db, [opId]);
      setLastSeq(app.db, seq + listEvents(app.db, { opId, limit: 10 }).length);
    });
    expect(listPending(app.db)).toEqual([]);
    killed(app, storage);
    app = await launch(storage, { serverUrl: 'http://127.0.0.1:9', token: server.settings.token }, 0, journal);
    expect(listPending(app.db).map((op) => op.opId)).toEqual([opId]);
    expect(journal.text()).toContain('still here');
    app = await launch(cleared(app), server.settings, 0, journal);
    await settled(app);
    expect(texts(server.db)).toEqual(['heard once', 'still here']);
    await until('the journal is empty', () => journal.text() === '');
  });

  test('a script in the page can neither read it nor wipe it, nor see it go by', async () => {
    const journal = new JournalFile();
    let app = await launch(new FakeStorage(), OFFLINE, 0, journal);
    await capture(app, 'private words');
    const id = listPending(app.db)[0]!.opId;
    const wipe = { ask: 'write', session: 'guessed', n: 99, put: [], remove: [id], purge: true };
    const refused = async (sealed: string): Promise<unknown> => journal.ask(sealed).then((answer) => (answer === '' ? 'refused' : answer), () => 'refused');
    expect(await refused(JSON.stringify(wipe))).toBe('refused');
    expect(await refused(await seal(btoa('k'.repeat(32)), 'atlas-journal-ask', wipe))).toBe('refused');
    expect(await refused(await seal(btoa('k'.repeat(32)), 'atlas-journal-ask', { ask: 'open', nonce: ulid() }))).toBe('refused');
    // Everything the Worker sent out through the page, repeated in order.
    const seen = app.said.map((one) => JSON.parse(one) as { sealed?: string }).flatMap(({ sealed }) => (sealed === undefined ? [] : [sealed]));
    expect(seen.length).toBeGreaterThan(1);
    expect(app.said.join('\n')).not.toMatch(/private words|captureThought/);
    for (const sealed of seen) expect(await refused(sealed)).not.toContain('private');
    // The Worker finds its session gone, opens another, and nothing is missing.
    await capture(app, 'more');
    app = await launch(cleared(app), OFFLINE, 0, journal);
    expect(await inbox(app)).toEqual(['more', 'private words']);
  });
});
