/**
 * The Worker's entry. It opens the copy, then serves the native screens
 * (`native.ts`). What they ask before the copy is open waits; if it cannot
 * be opened, everything asked is refused with `cannot_open`, and nothing is
 * written anywhere.
 *
 * The slow parts of a start go side by side. The page compiles SQLite while
 * this script is read (`page/bridge.ts`). The shell is asked for the journal
 * and the settings, and the copy's files are looked at, while SQLite is made
 * ready. The first requests are answered before anything that can wait.
 * Nothing waits for the network.
 */
import sqlite3InitModule, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import type { FacadeOutbound } from '@atlas/sync';
import { lookAtCopy, openCopy } from './copy.ts';
import { startCopyHost, type CopyHost } from './host.ts';
import type { Made } from './made.ts';
import { sealedJournal } from './seal.ts';
import { nativeScreens } from './native.ts';
import { early, messageShell, type FromWorker, type ToWorker } from './shell.ts';

const worker = globalThis as unknown as {
  postMessage(message: FromWorker): void;
  onmessage: ((event: { readonly data: ToWorker }) => void) | null;
};

/** How long after this Worker began each step of a start was done, for the app's log (`Timing.kt`). */
const ms: Record<string, number> = {};
const mark = (step: string): void => void (ms[step] = Math.round(performance.now()));
mark('script');

const complain = (line: string): void => console.error(`atlas: ${line}`);
/** Made once its key is here. */
let shell: ReturnType<typeof messageShell> | null = null;
const screens = nativeScreens();
const toPage = (message: FacadeOutbound | Made): void => worker.postMessage({ to: 'page', message: screens.told(message) });

let host: CopyHost | null = null;
let failed: string | null = null;
let waiting: unknown[] = [];

let giveKey: (key: string | null) => void;
/** The first key counts. A later one could only come from a script in the page. */
const key = new Promise<string | null>((resolve) => (giveKey = resolve));
let giveSqlite: (module: WebAssembly.Module | null) => void;
const fromPage = new Promise<WebAssembly.Module | null>((resolve) => (giveSqlite = resolve));

const refuse = (request: unknown): void => {
  const id = (request as { id?: unknown } | null)?.id;
  if (typeof id === 'number') toPage({ kind: 'reply', id, ok: false, error: { code: 'cannot_open', message: failed ?? '' } });
};

worker.onmessage = ({ data }) => {
  if (data.to === 'answer' || data.to === 'event') shell?.receive(data);
  else if (data.to === 'seal') giveKey(data.key);
  else if (data.to === 'sqlite') giveSqlite(data.module);
  else if (data.to === 'wake') host?.wake();
  else {
    const request = screens.asked(data.message);
    if (host !== null) host.handle(request);
    else if (failed !== null) refuse(request);
    else waiting.push(request);
  }
};

const beside = (name: string): URL => new URL(name, (globalThis as unknown as { location: { href: string } }).location.href);

// The other ways SQLite can keep a file in a browser. The copy uses none of them, and each takes time to set up.
Object.assign(globalThis, { sqlite3ApiConfig: { disable: { vfs: { kvvfs: true, opfs: true, 'opfs-vfs': true, 'opfs-wl': true } } } });
const compiled = new Promise<Sqlite3Static>((resolve, reject) => {
  const instantiateWasm = (imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance) => void): object => {
    const made = fromPage.then(async (module) => WebAssembly.instantiate(module ?? (await WebAssembly.compileStreaming(fetch(beside('sqlite3.wasm')))), imports));
    // SQLite's own code hears only of success.
    made.then(done).catch(reject);
    return {};
  };
  // The package's types do not list the option.
  (sqlite3InitModule as (options: object) => Promise<Sqlite3Static>)({ instantiateWasm }).then(resolve, reject);
});
const looked = lookAtCopy();
// `start` hears of a failure.
compiled.catch(() => undefined);
looked.catch(() => undefined);

async function fetchEmpty(): Promise<Uint8Array> {
  const answer = await fetch(beside('empty-copy.bin'));
  if (!answer.ok) throw new Error(`empty-copy.bin: ${answer.status}`);
  return new Uint8Array(await answer.arrayBuffer());
}
/** Fetched while SQLite is made ready, when it is seen that there is no copy yet. */
const emptySoon = looked.then(({ made }) => (made ? null : fetchEmpty()));
emptySoon.catch(() => undefined);
const emptyCopy = async (): Promise<Uint8Array> => (await emptySoon.catch(() => null)) ?? fetchEmpty();

async function start(): Promise<void> {
  const seal = await key;
  if (seal === null) throw new Error('Android System WebView is too old for Atlas. Update it in the Play Store, then open Atlas again. Nothing was changed.');
  const reached = (shell = messageShell((message) => worker.postMessage(message), seal));
  const file = sealedJournal((sealed) => reached.journal(sealed), seal);
  const journal = {
    open: early(async () => {
      const opened = await file.open();
      mark('journal');
      return opened;
    }),
    write: file.write,
  };
  const connection = early(() => reached.connection());
  const sqlite3 = await compiled;
  mark('sqlite');
  const { db } = await openCopy(sqlite3, { empty: emptyCopy, complain, looked });
  mark('copy');
  host = await startCopyHost({ db, shell: { ...reached, connection }, journal, post: toPage, complain });
  mark('engine');
  worker.postMessage({ to: 'page', message: JSON.stringify({ kind: 'started', ms }) });
}

start().then(
  () => {
    for (const request of waiting) host?.handle(request);
    waiting = [];
  },
  (error: unknown) => {
    const why = error instanceof Error ? error.message : String(error);
    complain(`the copy could not be opened: ${why}`);
    failed = `Atlas could not open its data on this phone: ${why}`;
    for (const request of waiting) refuse(request);
    waiting = [];
  },
);
