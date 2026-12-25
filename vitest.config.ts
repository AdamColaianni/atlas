import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const source = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  // Tests run against the packages' source, not their last build. Every entry
  // of a package that another package imports is here, so all of them lead to
  // the same copy of each module: one missing would come from `dist` and bring
  // a second one. `packages/core/src/entries.test.ts` holds this list to the
  // packages' `exports`.
  resolve: {
    alias: [
      { find: /^@atlas\/core$/, replacement: source('./packages/core/src/index.ts') },
      { find: /^@atlas\/core\/browser$/, replacement: source('./packages/core/src/browser.ts') },
      { find: /^@atlas\/core\/node$/, replacement: source('./packages/core/src/node.ts') },
      { find: /^@atlas\/core\/fixtures$/, replacement: source('./packages/core/src/fixtures.ts') },
      { find: /^@atlas\/server$/, replacement: source('./packages/server/src/index.ts') },
      { find: /^@atlas\/mcp$/, replacement: source('./packages/mcp/src/index.ts') },
      { find: /^@atlas\/mcp\/config$/, replacement: source('./packages/mcp/src/config.ts') },
      { find: /^@atlas\/sync$/, replacement: source('./packages/sync/src/index.ts') },
      { find: /^@atlas\/sync\/client$/, replacement: source('./packages/sync/src/facade-client.ts') },
    ],
  },
  test: {
    // The desktop's sidecar keeps its code, and so its tests, in `sidecar/`, and the Android app's Worker in `worker/`; their `src-tauri` is Rust.
    include: ['packages/*/src/**/*.test.ts', 'packages/*/src/**/*.test.tsx', 'packages/desktop/sidecar/**/*.test.ts', 'packages/android/worker/**/*.test.ts'],
    environment: 'node',
  },
});
