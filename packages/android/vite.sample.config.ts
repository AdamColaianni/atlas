import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const source = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/** Bundles `scripts/sample-engine.ts` for Node, for the Kotlin tests and the pictures of the screens. Nothing of it is in the app. */
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@atlas\/core$/, replacement: source('../core/src/index.ts') },
      { find: /^@atlas\/core\/browser$/, replacement: source('../core/src/browser.ts') },
      { find: /^@atlas\/sync$/, replacement: source('../sync/src/index.ts') },
      { find: /^@atlas\/sync\/client$/, replacement: source('../sync/src/facade-client.ts') },
    ],
  },
  build: { outDir: 'build/sample', emptyOutDir: true, target: 'node24', ssr: source('scripts/sample-engine.ts') },
});
