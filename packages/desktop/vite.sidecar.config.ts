import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const source = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/**
 * Bundles the sidecar into one JavaScript file, `dist/sidecar.mjs`, with
 * core, the sync engine, the agent tools with the MCP SDK, zod, and the
 * WebSocket server inside it. The shell
 * carries that file in its binary and runs it with the system's Node, so
 * nothing is read from `node_modules` at run time. Only Node's own modules
 * stay as imports.
 *
 * The packages are taken from their source, as the tests take them, so this
 * needs no build of core or sync first.
 */
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@atlas\/core$/, replacement: source('../core/src/index.ts') },
      { find: /^@atlas\/core\/browser$/, replacement: source('../core/src/browser.ts') },
      { find: /^@atlas\/core\/node$/, replacement: source('../core/src/node.ts') },
      { find: /^@atlas\/sync$/, replacement: source('../sync/src/index.ts') },
      { find: /^@atlas\/mcp$/, replacement: source('../mcp/src/index.ts') },
      { find: /^@atlas\/mcp\/config$/, replacement: source('../mcp/src/config.ts') },
    ],
  },
  ssr: { noExternal: true, target: 'node' },
  build: {
    ssr: 'sidecar/main.ts',
    outDir: 'dist',
    emptyOutDir: true,
    target: 'node24',
    // Left readable: a stack trace from the sidecar names real functions, and the size is small either way.
    minify: false,
    sourcemap: false,
    rolldownOptions: {
      output: { format: 'es', entryFileNames: 'sidecar.mjs', codeSplitting: false },
    },
  },
});
