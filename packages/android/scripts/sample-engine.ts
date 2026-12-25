/**
 * The real core, sync engine, and facade over made-up data, as a program: a
 * request a line on its input, and what the native screens would be told a
 * line on its output. The Kotlin tests and the pictures of the screens
 * (`scripts/screens.sh`) run against it, so what Kotlin asks and reads is
 * checked against the engine itself and not against a copy of its answers.
 * Only the webview and the shell are missing. The date is fixed, so the
 * pictures stay the same. Nothing here is in the app.
 *
 * `--disk=12,10` makes each change take that long, in milliseconds, to reach
 * the copy's file and then the journal. The numbers are made up: they show
 * what waits for a disk and what does not, and not how fast a phone is.
 *
 * The line `{"kind":"full","full":true}` fills the phone: the journal takes
 * nothing more, until a line with `false` makes room.
 */
import { createInterface } from 'node:readline';
import { openDatabase, prepareDeviceCopy, ulid } from '@atlas/core';
import { serveFacade, SyncClient, type FacadeOutbound } from '@atlas/sync';
import { seed } from '../../web/dev/seed.ts';
import { identityOf } from '../worker/copy.ts';
import { JournalKeeper, READ_AGAIN } from '../worker/journal.ts';
import { madeTeller, type Made } from '../worker/made.ts';
import { nativeScreens } from '../worker/native.ts';

const TODAY = '2026-12-24';
let at = Date.parse(`${TODAY}T15:20:00.000Z`);
const clock = (): Date => new Date((at += 1000));

const db = openDatabase(':memory:', { now: clock(), timeZone: 'UTC' });
prepareDeviceCopy(db, identityOf(ulid()), { kind: 'phone' });
const engine = new SyncClient({
  db,
  clock,
  transport: { connect: () => { throw new Error('No network here.'); } },
  fetchSnapshot: () => Promise.reject(new Error('No network here.')),
});

if (!process.argv.includes('--empty')) {
  const { areas, topics, items, thoughts } = seed((name, input) => engine.run(name, input), TODAY);
  engine.run('addToDoNext', { nodeId: items.oilChain });
  engine.run('setDeadline', { nodeId: items.returnKeys, deadline: '2026-12-20' });
  const cable = engine.run('createItem', { topicId: topics.maintenance, title: 'Compare the two cable locks and send the worse one back before the return window closes' });
  engine.run('setDeadline', { nodeId: cable.id, deadline: '2026-12-21' });
  engine.run('editNode', { nodeId: areas.choir, privacy: 'none' });
  engine.run('setThoughtPrivacy', { thoughtId: thoughts.askMaria, privacy: 'none' });
  engine.run('captureThought', { text: 'Ask at the garden center whether the raised bed needs a liner, and how deep the gravel should be if the ground under it stays wet until April' });
  const secret = engine.run('captureThought', { text: 'shed lock 0000' });
  engine.run('scrubThought', { thoughtId: secret.thought.id, also: [] });
}

const [copyMs = 0, journalMs = 0] = (process.argv.find((one) => one.startsWith('--disk='))?.slice('--disk='.length) ?? '').split(',').map(Number);
const exec = db.exec.bind(db);
db.exec = (sql) => {
  // Not `await`: SQLite holds the Worker until the file is flushed.
  if (sql === 'COMMIT') for (const end = performance.now() + copyMs; performance.now() < end; );
  exec(sql);
};
const screens = nativeScreens();
const post = (message: FacadeOutbound | Made): void => void process.stdout.write(`${screens.told(message)}\n`);
// As `worker/host.ts` puts them together.
const made = madeTeller({ db, clock, tell: post, undone: () => post(READ_AGAIN) });
let full = false;
const keeper = await JournalKeeper.start({
  db,
  journal: {
    open: async () => ({ entries: [], damaged: 0 }),
    write: async () => {
      if (full) throw new Error('No space left.');
      if (journalMs > 0) await new Promise((resolve) => setTimeout(resolve, journalMs));
      return { clean: true, damaged: 0 };
    },
  },
  post,
  complain: (line) => console.error(line),
});
const connection = { serverUrl: 'https://atlas.example.com' as string | null, tokenSet: true };
const host = serveFacade({
  engine,
  db,
  viewer: 'user',
  clock,
  post: (message) => {
    if (message.kind !== 'change' || !made.told(message.notice.opId)) keeper.post(message);
  },
  hostCalls: (name, input) => {
    if (name === 'setServerUrl') Object.assign(connection, { serverUrl: (input as { url: string | null }).url, tokenSet: false });
    if (name === 'replaceDeviceToken') connection.tokenSet = true;
    return connection;
  },
});
for await (const line of createInterface({ input: process.stdin })) {
  const request = screens.asked(line) as { readonly kind: string; readonly id: number; readonly full?: boolean };
  if (request.kind === 'full') full = request.full === true;
  else if (request.kind === 'run') {
    const run = (): void => made.run(request, (bare) => host.handle(bare));
    keeper.hold(request.id, true);
    if (!keeper.behind) run();
    else
      void keeper.flush().then((kept) => {
        if (kept) run();
        else post({ kind: 'reply', id: request.id, ok: false, error: { code: 'not_kept', message: 'Nothing was changed: Atlas cannot save on this phone now.' } });
      });
  } else host.handle(request);
}
