/**
 * The development host: a small Node script that holds a local copy and
 * serves the facade to the page over a WebSocket on this machine.
 *
 * This is a development tool. It is NOT the Linux app's sidecar: it has no
 * packaging, no keychain, no single-instance lock, and no place of its own
 * for the database. It exists so the screens can be built and tried in a
 * browser against the real core and the real sync engine.
 *
 * - It binds 127.0.0.1 only.
 * - It prints a page key (`<secret>@ws://127.0.0.1:<port>`) in the terminal.
 *   The developer pastes it into the page. The secret is in no URL, in no
 *   environment variable a build reads, and nothing serves it over HTTP.
 * - A page must offer that secret as the socket opens, as a subprotocol
 *   beside `atlas.facade` (`src/facade/websocket-channel.ts`). A request
 *   that does not is answered 401 and never becomes a socket, as in the
 *   Linux sidecar, so nothing without the secret can hold a socket here. A
 *   browser cannot read that answer: a page with an old key sees a copy it
 *   cannot reach, and is given the new key by hand.
 * - At most 8 sockets are open at once.
 * - A request whose Host header is not this host's own loopback address is
 *   refused (a name that was made to resolve here is not this host), and so
 *   is one whose Origin is not a page on this machine, or, when the origins
 *   are given (`pageOrigins`), not one of them.
 * - Every request is served as `viewer: 'user'`.
 *
 * Three ways to run it (see `--help`):
 *
 *   node dev/host.ts --seed        an offline copy filled with made-up data
 *   node dev/host.ts               an offline copy, empty
 *   ATLAS_SERVER_URL=http://127.0.0.1:4317 ATLAS_DEVICE_TOKEN=atlas_… node dev/host.ts
 *                                  a copy synced with a local Atlas server (`npm run server`)
 *
 * The page's side of the protocol is `src/facade/websocket-channel.ts`.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { pathToFileURL } from 'node:url';
import { closeDatabase, getDeviceId, openDatabase, prepareDeviceCopy, ulid, type AtlasDb } from '@atlas/core';
import { MemoryTransport, SyncClient, serveFacade, webSocketTransport, type FacadeHost, type FacadeOutbound } from '@atlas/sync';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { seed } from './seed.ts';

/** The close code for a refused page. The page's channel stops retrying on it. */
const REFUSED = 4401;
/** The subprotocol this host picks. The page offers the secret beside it; the secret is never sent back. */
const FACADE_PROTOCOL = 'atlas.facade';
/** How long a refused socket has to close before it is cut off. */
const REFUSED_LINGER_MS = 1000;
/** How long a page has to say hello. */
const HELLO_MS = 5000;
/** How long a page's remembered operations are kept after it disconnects. */
const SESSION_MS = 5 * 60_000;
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** Sockets open at once: a page, and a few more for reloads that overlap. */
export const MAX_SOCKETS = 8;

export interface HostOptions {
  /** Default 4318. Zero picks a free port. */
  readonly port?: number;
  /** The copy's file. Default `:memory:`, gone when the host stops. */
  readonly dbPath?: string;
  /** Fill a new offline copy with made-up data. */
  readonly seed?: boolean;
  /** A local Atlas server to sync with, such as `http://127.0.0.1:4317`. Left out, the copy stays offline. */
  readonly serverUrl?: string;
  /** This device's token (`npm run atlas -- device add <name> --kind desktop`). Needed with `serverUrl`. */
  readonly deviceToken?: string;
  /** Default: 24 random bytes. */
  readonly secret?: string;
  /**
   * The only pages that may connect, as origins such as `http://localhost:5173`.
   * Left out, any page served from this machine may (it still needs the secret).
   */
  readonly pageOrigins?: readonly string[];
  readonly log?: (line: string) => void;
}

export interface RunningHost {
  /** `ws://127.0.0.1:<port>` */
  readonly url: string;
  readonly secret: string;
  readonly mode: 'seeded' | 'offline' | 'synced';
  stop(): Promise<void>;
}

interface Session {
  readonly host: FacadeHost;
  socket: ServerSocket | null;
  expiry: ReturnType<typeof setTimeout> | null;
}

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

const LOOPBACK_NAMES = ['127.0.0.1', 'localhost', '[::1]'];

/** A page served from this machine, or a client that is not a browser (no Origin). With `allowed`, one of those pages only. */
export function localOrigin(origin: string | undefined, allowed: readonly string[] | undefined): boolean {
  if (origin === undefined) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!LOOPBACK_NAMES.includes(parsed.hostname)) return false;
    return allowed === undefined || allowed.includes(parsed.origin);
  } catch {
    return false;
  }
}

/**
 * The Host header names this host's own loopback address and port. A page
 * that reached this port through a name made to resolve to 127.0.0.1 sends
 * that name here, and is refused.
 */
export function ownHost(header: string | undefined, port: number): boolean {
  if (header === undefined) return false;
  return LOOPBACK_NAMES.some((name) => header.toLowerCase() === `${name}:${port}`);
}

function loopback(url: URL): boolean {
  return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
}

/** A well-formed device token for a copy that will never reach a server. */
function offlineToken(): string {
  return `atlas_${ulid()}_${randomBytes(18).toString('base64url')}`;
}

function openCopy(options: HostOptions, log: (line: string) => void): { db: AtlasDb; engine: SyncClient; mode: RunningHost['mode'] } {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const db = openDatabase(options.dbPath ?? ':memory:', { timeZone });
  try {
    const fresh = getDeviceId(db) === null;
    if (options.serverUrl !== undefined) {
      const token = options.deviceToken;
      if (token === undefined || token === '') throw new Error('ATLAS_DEVICE_TOKEN is needed with ATLAS_SERVER_URL.');
      const server = new URL(options.serverUrl);
      // A development copy holds whatever the server holds; it is not sent anywhere but this machine.
      if (!loopback(server)) throw new Error('The development host syncs with a server on this machine only.');
      if (fresh) prepareDeviceCopy(db, token, { kind: 'desktop' });
      const socketUrl = new URL('/sync', server);
      socketUrl.protocol = server.protocol === 'https:' ? 'wss:' : 'ws:';
      const engine = new SyncClient({
        db,
        // The server takes the token from the opening request's header and nowhere else. Node's own WebSocket
        // sets headers through its second argument, which the browser's type for it does not show.
        transport: webSocketTransport({
          create: () =>
            new (WebSocket as unknown as new (url: URL, options: { headers: Record<string, string> }) => ReturnType<Parameters<typeof webSocketTransport>[0]['create']>)(
              socketUrl,
              { headers: { authorization: `Bearer ${token}` } },
            ),
        }),
        serverId: server.origin,
        // The server refuses a socket before it opens, which a WebSocket cannot read; this asks it why.
        checkAccess: async () => {
          const response = await fetch(new URL('/me', server), { headers: { authorization: `Bearer ${token}` } });
          const retryAfter = Number(response.headers.get('retry-after'));
          // The code is Atlas's own; an answer from anything else (a proxy's page) has none, and is not believed about the token.
          const body = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
          const code = typeof body?.error?.code === 'string' ? body.error.code : undefined;
          return {
            status: response.status,
            ...(code === undefined ? {} : { code }),
            ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
          };
        },
        fetchSnapshot: async ({ signal }) => {
          const response = await fetch(new URL('/sync/snapshot', server), { headers: { authorization: `Bearer ${token}` }, ...(signal instanceof AbortSignal ? { signal } : {}) });
          if (!response.ok) throw new Error(`The server answered the snapshot request with ${response.status}.`);
          return (await response.text()).split('\n').filter((line) => line !== '');
        },
        onError: (error) => log(`sync: ${error instanceof Error ? error.message : String(error)}`),
      });
      engine.start();
      return { db, engine, mode: 'synced' };
    }
    if (fresh) prepareDeviceCopy(db, offlineToken(), { kind: 'desktop' });
    const engine = new SyncClient({
      db,
      // Never started: an offline copy runs operations and queues them, as a device with no network does.
      transport: new MemoryTransport(),
      fetchSnapshot: () => Promise.reject(new Error('This copy is offline.')),
    });
    if (options.seed === true && fresh) {
      const today = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      seed((name, input) => engine.run(name, input), today);
      return { db, engine, mode: 'seeded' };
    }
    return { db, engine, mode: options.seed === true ? 'seeded' : 'offline' };
  } catch (error) {
    closeDatabase(db);
    throw error;
  }
}

export async function startHost(options: HostOptions = {}): Promise<RunningHost> {
  const log = options.log ?? ((line: string) => console.log(line));
  const secret = options.secret ?? randomBytes(24).toString('base64url');
  const wanted = digest(secret);
  const { db, engine, mode } = openCopy(options, log);
  const sessions = new Map<string, Session>();

  let listeningOn = 0;
  const allowed = (request: IncomingMessage): boolean => ownHost(request.headers.host, listeningOn) && localOrigin(request.headers.origin, options.pageOrigins);
  const http = createServer((request, response) => {
    if (!allowed(request)) {
      response.writeHead(403, { 'content-type': 'text/plain' });
      response.end('Refused.\n');
      return;
    }
    response.writeHead(426, { 'content-type': 'text/plain' });
    response.end('This is the Atlas development host. It speaks WebSocket only.\n');
  });
  /** The opening request offered the secret. Each offer is compared in the same time, whatever it holds. */
  const offeredSecret = (request: IncomingMessage): boolean =>
    String(request.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((offer) => timingSafeEqual(digest(offer.trim()), wanted))
      .includes(true);
  const sockets = new WebSocketServer({
    server: http,
    maxPayload: MAX_MESSAGE_BYTES,
    // Decided before the upgrade: a request without the secret, or one too many, is answered 401 and holds nothing.
    verifyClient: ({ req }: { req: IncomingMessage }) => allowed(req) && offeredSecret(req) && sockets.clients.size < MAX_SOCKETS,
    // Only the fixed name is ever picked, so the answer never repeats the secret.
    handleProtocols: (offered: Set<string>) => (offered.has(FACADE_PROTOCOL) ? FACADE_PROTOCOL : false),
  });
  /**
   * Says no and ends the socket: nothing it sends afterwards is listened to,
   * and it is cut off after a second if it has not closed by then (long
   * enough for the page to read why).
   */
  const refuse = (socket: ServerSocket, why: string): void => {
    socket.removeAllListeners('message');
    socket.close(REFUSED, why);
    const cut = setTimeout(() => socket.terminate(), REFUSED_LINGER_MS);
    socket.once('close', () => clearTimeout(cut));
  };

  const sessionFor = (name: string): Session => {
    const known = sessions.get(name);
    if (known !== undefined) return known;
    const session: Session = {
      socket: null,
      expiry: null,
      host: serveFacade({
        engine,
        db,
        viewer: 'user',
        // Events sent while the page is away are dropped; the page reads everything again when it is back.
        post: (message: FacadeOutbound) => {
          if (session.socket?.readyState === 1) session.socket.send(JSON.stringify(message));
        },
      }),
    };
    sessions.set(name, session);
    return session;
  };

  sockets.on('connection', (socket) => {
    socket.on('error', () => socket.terminate());
    let session: Session | null = null;
    const late = setTimeout(() => refuse(socket, 'No hello.'), HELLO_MS);
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      let message: unknown;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (session !== null) {
        session.host.handle(message);
        return;
      }
      const hello = message as { kind?: unknown; session?: unknown } | null;
      const name = typeof hello?.session === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(hello.session) ? hello.session : null;
      if (hello?.kind !== 'hello' || name === null) {
        clearTimeout(late);
        refuse(socket, 'Refused.');
        return;
      }
      clearTimeout(late);
      session = sessionFor(name);
      // One page, one socket: a newer one replaces the old.
      if (session.socket !== null && session.socket !== socket) session.socket.close(1000, 'Replaced.');
      if (session.expiry !== null) clearTimeout(session.expiry);
      session.expiry = null;
      session.socket = socket;
      socket.send(JSON.stringify({ kind: 'ready' }));
    });
    socket.on('close', () => {
      clearTimeout(late);
      const mine = session;
      if (mine === null || mine.socket !== socket) return;
      mine.socket = null;
      mine.expiry = setTimeout(() => {
        mine.host.close();
        for (const [name, one] of sessions) if (one === mine) sessions.delete(name);
      }, SESSION_MS);
    });
  });

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    // This machine only.
    http.listen(options.port ?? 4318, '127.0.0.1', resolve);
  });
  const address = http.address();
  const port = typeof address === 'object' && address !== null ? address.port : (options.port ?? 4318);
  listeningOn = port;
  const url = `ws://127.0.0.1:${port}`;

  return {
    url,
    secret,
    mode,
    stop: async () => {
      for (const session of sessions.values()) {
        if (session.expiry !== null) clearTimeout(session.expiry);
        session.host.close();
        session.socket?.terminate();
      }
      sessions.clear();
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await new Promise<void>((resolve) => http.close(() => resolve()));
      engine.stop();
      closeDatabase(db);
    },
  };
}

const HELP = `Atlas development host (not the Linux sidecar).

  node dev/host.ts [--seed] [--port <n>] [--db <file>]

  --seed       fill a new offline copy with made-up data
  --port <n>   default 4318 (ATLAS_DEV_PORT)
  --db <file>  keep the copy in a file (ATLAS_DEV_DB); default: in memory

To sync with a local Atlas server (npm run server), set
  ATLAS_SERVER_URL=http://127.0.0.1:4317
  ATLAS_DEVICE_TOKEN=<a desktop device's token>
`;

/** Reads the command line and the environment. The token is read from the environment only, so it stays out of the process list. */
export function optionsFromCommandLine(argv: readonly string[], env: NodeJS.ProcessEnv): HostOptions | 'help' {
  if (argv.includes('--help') || argv.includes('-h')) return 'help';
  const value = (flag: string): string | undefined => {
    const at = argv.indexOf(flag);
    return at === -1 ? undefined : argv[at + 1];
  };
  const port = value('--port') ?? env['ATLAS_DEV_PORT'];
  const dbPath = value('--db') ?? env['ATLAS_DEV_DB'];
  const serverUrl = env['ATLAS_SERVER_URL'];
  const deviceToken = env['ATLAS_DEVICE_TOKEN'];
  return {
    seed: argv.includes('--seed'),
    ...(port !== undefined && port !== '' ? { port: Number(port) } : {}),
    ...(dbPath !== undefined && dbPath !== '' ? { dbPath } : {}),
    ...(serverUrl !== undefined && serverUrl !== '' ? { serverUrl } : {}),
    ...(deviceToken !== undefined && deviceToken !== '' ? { deviceToken } : {}),
  };
}

/** The one line the developer pastes into the page (`src/facade/page-key.ts`). */
export function pageKey(host: Pick<RunningHost, 'url' | 'secret'>): string {
  return `${host.secret}@${host.url}`;
}

/** Prints where the host is and the page key. The key goes to the terminal only: never into a URL. */
export function announce(host: RunningHost, log: (line: string) => void = console.log): void {
  log(`Atlas development host: ${host.url} (${host.mode} copy)`);
  log('Page key (paste it into the page when it asks; it is not part of any address):');
  log(`  ${pageKey(host)}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = optionsFromCommandLine(process.argv.slice(2), process.env);
  if (options === 'help') {
    console.log(HELP);
  } else {
    const host = await startHost(options);
    announce(host);
    console.log('Serve the page with Vite, or use `npm run dev -w @atlas/web` for both.');
    const stop = (): void => void host.stop().then(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }
}
