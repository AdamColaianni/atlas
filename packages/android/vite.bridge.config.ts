import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

/**
 * Bundles the page's bridge into one plain script, `build/bridge/atlas-bridge.js`.
 * It is a classic script in the page's head, and the page has no other.
 */
export default defineConfig({
  build: {
    outDir: 'build/bridge',
    emptyOutDir: true,
    target: 'es2023',
    minify: true,
    lib: {
      entry: fileURLToPath(new URL('page/bridge.ts', import.meta.url)),
      formats: ['iife'],
      name: 'atlasBridge',
      fileName: () => 'atlas-bridge.js',
    },
  },
});
