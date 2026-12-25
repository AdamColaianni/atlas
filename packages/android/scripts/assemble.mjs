// Puts the page together for the shell, in dist/: the empty page, and in shell/ its bridge, the Worker, SQLite, and
// the empty copy a first start begins with, and what is run to make SQLite quick. No screens: those are native (src-tauri/gen/android/ui).
import { cpSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const at = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));

rmSync(at('dist'), { recursive: true, force: true });
cpSync(at('page/index.html'), at('dist/index.html'));
cpSync(at('build/worker'), at('dist/shell'), { recursive: true });
cpSync(at('build/bridge'), at('dist/shell'), { recursive: true });

for (const needed of ['atlas-bridge.js', 'atlas-worker.js', 'atlas-warm.js', 'sqlite3.wasm', 'empty-copy.bin', 'warm-up.json']) {
  if (!existsSync(at(`dist/shell/${needed}`))) throw new Error(`dist/shell/${needed} is missing.`);
}
