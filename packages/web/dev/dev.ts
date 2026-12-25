/**
 * `npm run dev -w @atlas/web`: starts the development host and Vite
 * together. The host prints a page key in this terminal; the developer
 * pastes it into the page. Nothing here hands the secret to Vite: not its
 * environment, not a file it serves, not a URL. The host accepts only the
 * page Vite serves. Takes the host's flags (`--seed`, `--port`, `--db`).
 * A development tool; see `host.ts`.
 */
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { announce, optionsFromCommandLine, startHost } from './host.ts';

const options = optionsFromCommandLine(process.argv.slice(2), process.env);
if (options === 'help') {
  console.log('npm run dev -w @atlas/web -- [--seed] [--port <n>] [--db <file>]\nSee dev/host.ts for syncing with a local server.');
  process.exit(0);
}

const vite = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)) });
await vite.listen();
const address = vite.httpServer?.address();
const vitePort = typeof address === 'object' && address !== null ? address.port : vite.config.server.port;
/** The page as the browser may name it: Vite's port on each loopback name. */
const pageOrigins = ['localhost', '127.0.0.1', '[::1]'].map((name) => `http://${name}:${vitePort}`);

let host;
try {
  host = await startHost({ ...options, pageOrigins });
} catch (error) {
  await vite.close();
  throw error;
}
vite.printUrls();
announce(host);

let stopping = false;
const stop = (): void => {
  if (stopping) return;
  stopping = true;
  void Promise.allSettled([vite.close(), host.stop()]).then(() => process.exit(0));
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
