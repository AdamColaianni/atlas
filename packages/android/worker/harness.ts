import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import type { AtlasDb } from '@atlas/core';
import type { WebSocketLike } from '@atlas/sync';
import { FacadeClient } from '@atlas/sync/client';
import { openCopy } from './copy.ts';
import { JournalFile } from './fake-journal.ts';
import type { FakeStorage } from './fake-opfs.ts';
import { startCopyHost, type CopyHost } from './host.ts';
import { seal, sealedJournal, unseal } from './seal.ts';
import { messageShell, type Shell, type ShellCommand } from './shell.ts';

/**
 * The app as `main.ts` starts it, for tests: everything the Worker runs, on
 * stand-ins for the webview's storage and the Rust side. Test support only.
 */

/** The browser's build of SQLite: the package gives Node another one, which has no such layer. */
const dist = join(dirname(createRequire(import.meta.url).resolve('@sqlite.org/sqlite-wasm/package.json')), 'dist');
const wasmBinary = readFileSync(join(dist, 'sqlite3.wasm'));
export async function sqlite(): Promise<Sqlite3Static> {
  const file = readdirSync(dist).find((name) => name.startsWith('sqlite3-bundler-friendly'));
  const module = (await import(/* @vite-ignore */ pathToFileURL(join(dist, String(file))).href)) as Record<string, (options: object) => Promise<Sqlite3Static>>;
  const init = Object.values(module).find((value) => typeof value === 'function');
  // The webview fetches the `.wasm`; Node cannot fetch a file, so it is handed over.
  const instantiateWasm = (imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance) => void): void => void WebAssembly.instantiate(wasmBinary, imports).then((made) => done(made.instance));
  return init!({ instantiateWasm });
}

export const closers: (() => unknown)[] = [];
/** For each test file's `afterEach`. */
export async function closeAll(): Promise<void> {
  for (const close of closers.splice(0).reverse()) await close();
}

export interface Settings {
  serverUrl: string | null;
  token: string | null;
}

/** A script in the page that stands between the two. `honest` does what the bridge does; null leaves the command to it. */
export type Between = (command: ShellCommand, tell: (event: unknown) => void, honest: (tell: (event: unknown) => void) => Promise<unknown>) => Promise<unknown> | null;

interface Said {
  readonly line: string;
  readonly n: number;
  readonly ask: string;
  readonly text?: string;
  readonly code?: number;
  readonly reason?: string;
}

/**
 * The shell as the Worker reaches it: the real messages of `shell.ts`, copied as the page's bridge copies them, with
 * a stand-in for the Rust side behind them, which follows `src-tauri/src/line.rs`. Its own rules are tested in Rust.
 * `said` keeps what the Worker sent out, as the page saw it, and `spoken` what it said to the server.
 */
function bridgedShell(settings: Settings, said: string[], spoken: string[], journal: JournalFile, hears: () => boolean, between: Between): Shell {
  const begun = new Set<string>();
  /** The one open line. */
  let open: { readonly line: string; heard: number } | null = null;
  const opened = async (sealed: unknown): Promise<Said | null> => (await unseal(journal.key, 'atlas-sync-ask', String(sealed)).catch(() => null)) as Said | null;
  const begin = async (sealed: unknown, what: string): Promise<{ readonly line: string; readonly answer: (event: unknown) => Promise<string> }> => {
    const first = await opened(sealed);
    if (first === null || first.ask !== what || first.n !== 0 || begun.has(first.line)) throw { code: 'refused', message: 'That is not for the page to ask.' };
    begun.add(first.line);
    let n = 0;
    return { line: first.line, answer: (event) => seal(journal.key, 'atlas-sync-answer', { line: first.line, n: n++, event }) };
  };
  /** Sealing takes a moment, and what is told keeps its order. */
  const inOrder = (answer: (event: unknown) => Promise<string>, tell: (event: unknown) => void): ((event: unknown) => void) => {
    let last: Promise<void> = Promise.resolve();
    return (event) => {
      const sealed = answer(event);
      last = last.then(async () => tell(await sealed));
    };
  };
  let asks: Promise<unknown> = Promise.resolve();
  const headers = (): Record<string, string> => ({ authorization: `Bearer ${settings.token}` });
  let socket: WebSocketLike | null = null;
  const run = async (command: ShellCommand, args: Readonly<Record<string, unknown>>, tell: (event: unknown) => void): Promise<unknown> => {
    switch (command) {
      case 'connection_get':
        return (await begin(args['sealed'], 'connection')).answer({ serverUrl: settings.serverUrl, deviceId: settings.token?.split('_')[1] ?? null });
      case 'connection_set_server':
        return void Object.assign(settings, { serverUrl: args['url'], token: null });
      case 'connection_set_token':
        return void (settings.token = String(args['token']));
      case 'journal_ask':
        return journal.ask(String(args['sealed']));
      case 'server_access':
        return (await begin(args['sealed'], 'access')).answer({ status: (await fetch(`${settings.serverUrl}/me`, { headers: headers() })).status });
      case 'server_snapshot': {
        const say = inOrder((await begin(args['sealed'], 'snapshot')).answer, tell);
        const answer = await fetch(`${settings.serverUrl}/sync/snapshot`, { headers: headers() });
        if (!answer.ok) throw { code: 'unreachable', message: 'No snapshot.' };
        const text = await answer.text();
        for (let at = 0; at < text.length; at += 1000) say(text.slice(at, at + 1000));
        return say(null);
      }
      case 'sync_open': {
        const { line, answer } = await begin(args['sealed'], 'open');
        const say = inOrder(answer, tell);
        open = { line, heard: 0 };
        const Socket = WebSocket as unknown as new (url: string, options: object) => WebSocketLike;
        const opened = new Socket(`${settings.serverUrl?.replace('http', 'ws')}/sync`, { headers: headers() });
        opened.addEventListener('open', () => say({ type: 'open' }));
        opened.addEventListener('message', ({ data }) => hears() && say({ type: 'message', text: data }));
        opened.addEventListener('error', () => say({ type: 'error', message: 'The connection was lost.' }));
        opened.addEventListener('close', ({ code, reason }) => say({ type: 'close', code: code ?? null, reason: reason ?? '' }));
        socket = opened;
        return null;
      }
      case 'sync_send':
      case 'sync_close': {
        const heard = opened(args['sealed']);
        return (asks = asks.then(async () => {
          const one = await heard;
          if (one === null || open === null || one.line !== open.line || one.n <= open.heard) return;
          if (one.n !== open.heard + 1) return socket?.close();
          open.heard = one.n;
          if (one.ask === 'close') return socket?.close(one.code, one.reason);
          spoken.push(String(one.text));
          socket?.send(String(one.text));
        }));
      }
    }
  };
  const shell = messageShell((message) => {
    if (message.to !== 'shell') return;
    const { id, command, args } = structuredClone(message);
    said.push(JSON.stringify(args));
    const tell = (event: unknown): void => shell.receive({ to: 'event', id, event: structuredClone(event) });
    const honest = (heard: (event: unknown) => void): Promise<unknown> => run(command, args, heard);
    void (between(command, tell, honest) ?? honest(tell)).then(
      (value) => shell.receive({ to: 'answer', id, ok: true, value }),
      (error: unknown) => shell.receive({ to: 'answer', id, ok: false, error }),
    );
  }, journal.key);
  return shell;
}

export interface App {
  readonly db: AtlasDb;
  readonly facade: FacadeClient;
  readonly host: CopyHost;
  /** Set to true, nothing the server says is heard any more. */
  deaf: boolean;
  /** Everything the page was sent, as text. */
  readonly heard: string[];
  /** Everything the Worker asked of the shell, as text. */
  readonly said: string[];
  /** Every message the Worker sent to the server. */
  readonly spoken: string[];
}

/** The app started on this storage, as `main.ts` starts it. */
export async function launch(storage: FakeStorage, settings: Settings = { serverUrl: null, token: null }, waitMs = 0, journal = new JournalFile(), between: Between = () => null): Promise<App> {
  storage.install();
  const { db } = await openCopy(await sqlite(), { waitMs });
  const heard: string[] = [];
  const said: string[] = [];
  const spoken: string[] = [];
  const listeners = new Set<(message: unknown) => void>();
  const app = { deaf: false };
  const shell = bridgedShell(settings, said, spoken, journal, () => !app.deaf, between);
  const host = await startCopyHost({
    db,
    shell,
    journal: sealedJournal((sealed) => shell.journal(sealed), journal.key),
    post: (message) => {
      heard.push(JSON.stringify(message));
      const copy: unknown = structuredClone(message);
      queueMicrotask(() => listeners.forEach((listener) => listener(copy)));
    },
    backoff: { initialMs: 20, maxMs: 80, factor: 2 },
  });
  closers.push(() => host.stop());
  const facade = new FacadeClient({
    post: (message) => queueMicrotask(() => host.handle(structuredClone(message))),
    onMessage: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return Object.assign(app, { db, facade, host, heard, said, spoken });
}

export const capture = (app: App, text: string): Promise<unknown> => app.facade.run('captureThought', { text, matchLimit: 0 });
export const inbox = async (app: App): Promise<string[]> => (await app.facade.read('listInbox')).map((thought) => thought.text).sort();
export async function until(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 8000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Timed out waiting until ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
