/**
 * Development only: fills a NEW local copy with the made-up data the
 * development host uses (`packages/web/dev/seed.ts`), so the app can be
 * tried and measured with something in it. It is not part of the app: the
 * sidecar bundle does not contain it, and the app has no seed data.
 *
 *   XDG_DATA_HOME=/tmp/atlas-try npm run seed -w @atlas/desktop
 *   XDG_DATA_HOME=/tmp/atlas-try packages/desktop/src-tauri/target/release/atlas
 *
 * It refuses a copy that already exists, so it cannot write made-up data
 * into real data, and it refuses to run without `XDG_DATA_HOME`, so it never
 * touches `~/.local/share/atlas` by default.
 */
import { SyncClient } from '@atlas/sync';
import { seed } from '../../web/dev/seed.ts';
import { dataDirectory, openCopy } from './copy.ts';

if (process.env['XDG_DATA_HOME'] === undefined || process.env['XDG_DATA_HOME'] === '') {
  console.error('Set XDG_DATA_HOME to a scratch directory. The seed is made-up data and is not written into your own copy.');
  process.exit(1);
}

process.umask(0o077);
const directory = dataDirectory(process.env);
const copy = openCopy(directory);
const { db, fresh } = copy;
try {
  if (!fresh) {
    console.error(`${directory} already holds a copy. The seed goes into a new one only.`);
    process.exitCode = 1;
  } else {
    const engine = new SyncClient({
      db,
      transport: {
        connect() {
          throw new Error('This copy is offline.');
        },
      },
      fetchSnapshot: () => Promise.reject(new Error('This copy is offline.')),
    });
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    seed((name, input) => engine.run(name, input), today);
    console.log(`Seeded ${directory} with made-up data.`);
  }
} finally {
  copy.close();
}
