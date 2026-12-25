/**
 * The hidden page's one script. The app's screens are native; this page is
 * never seen and shows nothing. It starts the Worker that holds the copy,
 * with a small one beside it that makes SQLite quick (`worker/warm.ts`),
 * and carries messages two ways, since a Worker can call neither side:
 *
 * - between the Worker and the native screens, over `atlasNative`, the
 *   object the app puts into this page alone (`EnginePage.kt`: this origin,
 *   the main frame). Both ways it is text, and is not read here.
 * - between the Worker and the Rust side, over Tauri's commands.
 *
 * It is the first script to run, so it takes the key of the seal from where
 * the shell put it and gives it to the Worker (`worker/seal.ts`) before a
 * script that should not have it can look. What the server says, what is
 * said to it, and the journal's messages are sealed with it: here they are
 * bytes to pass on.
 *
 * It decides nothing: which commands the page may call is in
 * `src-tauri/capabilities/page.json`, and what they allow is in the Rust
 * code behind them.
 */
import { Channel, invoke } from '@tauri-apps/api/core';
import type { FromWorker, ToWorker } from '../worker/shell.ts';
import type { WarmUp } from '../worker/warm.ts';

const native = (globalThis as unknown as { atlasNative: { postMessage(text: string): void; onmessage: ((event: { readonly data: string }) => void) | null } }).atlasNative;

const worker = new Worker('/shell/atlas-worker.js', { type: 'module', name: 'atlas-copy' });
const tell = (message: ToWorker): void => worker.postMessage(message);

const opened = globalThis as { __ATLAS_SEAL__?: string };
tell({ to: 'seal', key: opened.__ATLAS_SEAL__ ?? null });
delete opened.__ATLAS_SEAL__;

// The Worker's thread is busy reading its script for a while, and this one has nothing to do. The threads share what is
// compiled. Nothing that takes long may run here: a Worker's script and its first messages wait for this thread.
const warm = new Worker('/shell/atlas-warm.js', { type: 'module', name: 'atlas-warm' });
const statements = fetch('/shell/warm-up.json').then((answer) => answer.json() as Promise<WarmUp['statements']>);
const sqlite = WebAssembly.compileStreaming(fetch('/shell/sqlite3.wasm'));
sqlite.then(
  (module) => tell({ to: 'sqlite', module }),
  () => tell({ to: 'sqlite', module: null }),
);
Promise.all([sqlite, statements])
  .then(([module, all]) => warm.postMessage({ module, statements: all } satisfies WarmUp))
  // The start goes on without it.
  .catch(() => warm.terminate());

function carry({ id, command, args }: Extract<FromWorker, { to: 'shell' }>): void {
  const withEvents = command === 'sync_open' || command === 'server_snapshot';
  const channel = withEvents ? { onEvent: new Channel<unknown>((event) => tell({ to: 'event', id, event })) } : {};
  invoke(command, { ...args, ...channel }).then(
    (value) => tell({ to: 'answer', id, ok: true, value }),
    (error: unknown) => tell({ to: 'answer', id, ok: false, error }),
  );
}

/** The Worker has said something, so its script was loaded and runs. */
let alive = false;
worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
  alive = true;
  if (data.to === 'shell') return carry(data);
  native.postMessage(data.message);
};
worker.onerror = (event) => {
  console.error(`atlas: the Worker failed: ${event.message}`);
  // An error in a Worker that runs is told of where it happened. One that never started answers nothing.
  if (!alive) native.postMessage(JSON.stringify({ kind: 'failed' }));
};

native.onmessage = ({ data }) => tell({ to: 'copy', message: data });
native.postMessage(JSON.stringify({ kind: 'ready' }));

const wake = (): void => {
  if (document.visibilityState === 'visible') tell({ to: 'wake' });
};
document.addEventListener('visibilitychange', wake);
window.addEventListener('online', wake);

// Asks the webview not to clear the copy when the phone runs low on space. Android's says no (README, "What a confirmed change is worth").
void navigator.storage?.persist?.().then(
  (kept) => console.info(`atlas: storage is ${kept ? 'persistent' : 'best effort'}`),
  () => undefined,
);
