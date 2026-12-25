import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const source = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/**
 * Bundles the Worker that holds the local copy into `build/worker/`: core,
 * the sync engine, zod, and SQLite's WebAssembly build beside it. The
 * packages are taken from their source, as the tests take them. Paths in
 * the output are relative, so SQLite finds its `.wasm` next to the script.
 */
export default defineConfig({
  base: './',
  plugins: [
    {
      // SQLite's layer makes a file and deletes it at every start, to see that the browser's file handles close at
      // once. `worker/copy.ts` sees to that without a write (`handlesAreSync`).
      name: 'atlas-no-file-at-start',
      transform(code, id) {
        if (!id.includes('/sqlite-wasm/dist/sqlite3-bundler-friendly')) return null;
        const check = 'initPromises[vfsName] = apiVersionCheck()';
        if (code.split(check).length !== 2) throw new Error("SQLite's layer has changed. Look at how it opens its files, and at `handlesAreSync` in worker/copy.ts.");
        return { code: code.replace(check, 'initPromises[vfsName] = Promise.resolve()'), map: null };
      },
    },
  ],
  resolve: {
    alias: [
      { find: /^@atlas\/core\/browser$/, replacement: source('../core/src/browser.ts') },
      { find: /^@atlas\/sync$/, replacement: source('../sync/src/index.ts') },
      { find: /^@atlas\/sync\/client$/, replacement: source('../sync/src/facade-client.ts') },
    ],
  },
  build: {
    outDir: 'build/worker',
    emptyOutDir: true,
    target: 'es2023',
    minify: true,
    // A `.wasm` or a script inlined as a data URL would be refused by the page's content security policy.
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: { 'atlas-worker': source('worker/main.ts'), 'atlas-warm': source('worker/warm-main.ts') },
      output: { format: 'es', entryFileNames: '[name].js', assetFileNames: '[name][extname]', chunkFileNames: '[name].js' },
    },
  },
});
