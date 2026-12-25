/**
 * The Linux app's sidecar: the Node process beside the window. It holds the
 * local copy, keeps it in step with the server when it has been told one,
 * serves the facade to the one page the shell shows, over a WebSocket on
 * this machine, and hosts the agent tools. `packages/web/dev/host.ts` is the development tool this
 * was modelled on; the two share no code.
 *
 * The page's side:
 *
 * - It listens on 127.0.0.1 only, on a port the system picks.
 * - Each launch makes a new secret. A request becomes a socket only when
 *   its Host header is exactly this listener (`127.0.0.1:<port>`, the
 *   address the page was given), its Origin is exactly the page's
 *   (`tauri://localhost`, what WebKitGTK sends for a page Tauri serves from
 *   its bundled files), and it offers the secret as a subprotocol beside
 *   `atlas.facade`. Anything else is answered 401 and never upgraded, so an
 *   open socket is always the page's. Only the fixed name is picked: the
 *   secret is never sent back, logged, or put in an error.
 * - The page then says hello with a name for itself. A socket that says
 *   anything else first, or nothing within `helloMs`, is closed with 4401,
 *   is not listened to again, and is cut off a second later.
 * - At most 8 sockets are open at once. At most 32 connections that are not
 *   yet the page's socket are kept: when one more arrives, the oldest of
 *   them is dropped, so whoever holds them cannot keep the page out. A
 *   connection that has not become the page's socket within two seconds is
 *   dropped.
 * - Every request is served as `viewer: 'user'`.
 *
 * The server's side (`config.ts` holds where and with which token):
 *
 * - With an address and a token, the sync engine is started on a WebSocket
 *   whose opening request carries `Authorization: Bearer <token>`. With
 *   either missing, the engine is made and never started: the copy runs
 *   operations and queues them, as a device with no network does, and its
 *   state says `offline`.
 * - The page changes the two through the facade's host calls and never
 *   reads the token back. A change is written to the file, the copy is given
 *   to the device the token names (`pairDeviceCopy`), and a new engine is
 *   made and started on the same copy, behind the same sockets.
 * - A token goes to the server it was entered for and to no other
 *   (`config.ts`). Setting another server's address removes the token, and
 *   the copy is offline until one is entered for that server; a token is
 *   taken only while an address is set. So a page that sets an address
 *   sends no credential anywhere, and an address carries nothing but the
 *   server's own name.
 * - Before the address is set to another server, or set at all, the person
 *   is asked outside the page (`confirmServer`: the shell shows a box of its
 *   own, see `run.ts`). Only a yes saves it. A no, a closed box, no answer
 *   in time, or no way to ask leaves everything as it was, and the page's
 *   call is refused with `not_confirmed`. One question at a time: a second
 *   call while one is open is refused with `confirmation_open`. Taking the
 *   address away, or setting the same server again, asks nothing.
 * - With `NODE_USE_ENV_PROXY` in its environment the engine is never
 *   started: Node would send the token through the proxy named there.
 * - A copy that has synced with one server is not given to a device of
 *   another: the engine stops with `wrong_server` at its first answer, and
 *   the copy is left as it was.
 * - When the server's log has lost what this copy took from it, the engine
 *   stops with `ahead_of_server` and removes nothing; the copy keeps taking
 *   changes (`docs/sync-design.md`). Nothing here turns that into a
 *   snapshot.
 *
 * The agents' side (`packages/mcp`):
 *
 * - The tools listen on 127.0.0.1, on the port the config file names (4318
 *   when it names none), and every request must carry the local secret of
 *   that file, made and saved at the first launch. It is not the page's
 *   secret: an agent's own settings name it, so it outlives a launch.
 * - They work on this copy through the engine, as an agent (`localAtlas`):
 *   privacy hides what it hides on the server, a change is applied at once
 *   and queued as `agent:<name>`'s, and neither needs a connection.
 * - They start with the sidecar and stop with it. When they cannot start
 *   (the port is taken, the file cannot be read or saved), Atlas runs
 *   without them, stderr says why, and Settings says that they do not run.
 * - The page can learn whether they run and on which port, and can ask for
 *   the secret to be copied. The sidecar has the shell put it on the
 *   clipboard (`copySecret`, see `run.ts`); the page hears only that it was.
 *   It is copied at most once every three seconds (`COPY_EVERY_MS`), however
 *   often the page asks: a request that comes sooner is refused.
 *
 * Timers. Of the sidecar's own, all one-shot, none while nothing happens:
 *   - two seconds for a new connection to become the page's socket;
 *   - `helloMs` (5 s) for a socket to say hello;
 *   - one second for a refused socket to close;
 *   - `sessionMs` (5 min) after the page's socket closes, after which what
 *     was remembered for that page is dropped.
 * The agent tools give a new connection two seconds to show their secret,
 * and look once a minute for client sessions unused for twelve hours, while
 * a client has one open.
 * Node's HTTP server checks its connections on an interval of its own; it
 * is set to its longest (24.8 days), and the two-second timer above does
 * its job. Of the sync engine's, only while a server is configured
 * (`packages/sync/README.md`): a ping every 25 s while connected, with a
 * 60 s silence timer beside it; one backoff timer (1 s doubling to 60 s)
 * while it cannot connect; one retry every ten minutes after a refusal that
 * an update could cure. Offline, with no server configured, there is none.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { getServerId, pairDeviceCopy } from '@atlas/core';
import { StartupError, loadToolsConfig, localAtlas, startAgentTools, type RunningAgentTools } from '@atlas/mcp';
import {
  HostCallError,
  SyncClient,
  serveFacade,
  webSocketTransport,
  type FacadeHost,
  type FacadeOutbound,
  type HostAgentTools,
  type HostCallName,
  type HostConnection,
  type Transport,
} from '@atlas/sync';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { ADDRESS_RULE, ConfigError, checkedServerUrl, isDeviceToken, readConnection, unreadable, writeServerUrl, writeToken, type ConnectionSettings } from './config.ts';
import { openCopy } from './copy.ts';

/** The close code for a refused page. The page's channel stops retrying on it. */
export const REFUSED = 4401;
/** The origin of the page in the Tauri window on Linux. */
export const PAGE_ORIGIN = 'tauri://localhost';
/** The subprotocol picked for the page. The secret is offered beside it and never picked. */
export const FACADE_PROTOCOL = 'atlas.facade';
/** The largest message the page may send. */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** The shell shows one page. A few more sockets are allowed for a reload that overlaps the old one. */
export const MAX_SOCKETS = 8;
/** Connections that are not yet the page's socket, open at once. One more drops the oldest of them. */
export const MAX_CONNECTIONS = 32;
/** The least time between two requests to the shell to copy the agent tools' secret. */
export const COPY_EVERY_MS = 3000;
const HELLO_MS = 5000;
const SESSION_MS = 5 * 60_000;
const UPGRADE_MS = 2000;
const REFUSED_LINGER_MS = 1000;
/** The longest interval Node's timers take: its HTTP server's own check of connections, as good as off. */
const NEVER_MS = 2 ** 31 - 1;

export interface SidecarOptions {
  /** The directory that holds the copy (`dataDirectory` in `copy.ts`). */
  readonly dataDir: string;
  /**
   * The environment the config file's place and the address rule are read from (`XDG_CONFIG_HOME`, `HOME`,
   * `ATLAS_CONFIG`, `ATLAS_ALLOW_INSECURE`).
   */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The only origin that may connect. Default `tauri://localhost`. */
  readonly pageOrigin?: string;
  /** How long a socket has to say hello. Default 5 s. */
  readonly helloMs?: number;
  /** How long a page that went away is remembered. Default 5 min. */
  readonly sessionMs?: number;
  /** How long a connection has to become the page's socket. Default 2 s. */
  readonly upgradeMs?: number;
  /**
   * Asks the person at this machine, outside the page, whether to sync with the server at `next` in place of
   * `current` (null: no server now). Resolves true only for a yes. Without it no address can be set: there is
   * no one to ask.
   */
  readonly confirmServer?: (question: ServerQuestion) => Promise<boolean>;
  /**
   * Has the shell put the agent tools' local secret on the system's clipboard. Resolves true once it is there.
   * Without it the secret cannot be copied from Settings.
   */
  readonly copySecret?: (secret: string) => Promise<boolean>;
  /** The least time between two copies of that secret, for a test. Default 3 s. */
  readonly copyEveryMs?: number;
  /** For a test: `false` hosts no agent tools; a port to use in place of the config file's (0 picks a free one). */
  readonly agentTools?: false | { readonly port: number };
  /** The sync engine's waits, for a test that cannot wait a second. */
  readonly backoff?: { readonly initialMs: number; readonly maxMs: number; readonly factor: number };
  /** Hears what the sidecar is doing, one line each. Names only: never a secret, a token, or anything typed. */
  readonly debug?: (line: string) => void;
  /** Hears what is wrong, one line each, for stderr. */
  readonly complain?: (line: string) => void;
}

/** What the person is asked before the address changes: both are a server's own address and nothing more. */
export interface ServerQuestion {
  readonly next: string;
  readonly current: string | null;
}

export interface RunningSidecar {
  /** `ws://127.0.0.1:<port>` */
  readonly url: string;
  readonly secret: string;
  /** True when this launch made the copy. */
  readonly fresh: boolean;
  /** Where the agent tools listen (`http://127.0.0.1:<port>/mcp`), or null when they do not run. */
  readonly toolsUrl: string | null;
  /** How the sync engine is doing: `offline` when no server is configured. */
  status(): string;
  /** Closes every socket, the listener, the connection to the server, and the database. The lock on the copy goes with the database. */
  stop(): Promise<void>;
}

interface Session {
  host: FacadeHost;
  socket: ServerSocket | null;
  expiry: ReturnType<typeof setTimeout> | null;
  readonly post: (message: FacadeOutbound) => void;
}

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

/** The Host header is this listener's own address, as the page was given it. */
export function ownHost(header: string | undefined, port: number): boolean {
  return header === `127.0.0.1:${port}`;
}

/** For a copy with no server: the engine is never started, so this is never called. */
const noServer: Transport = {
  connect() {
    throw new Error('This copy is offline.');
  },
};

/** Node's own `WebSocket` takes headers in its second argument, which the browser's type for it does not show. */
type HeaderSocket = new (url: string, options: { headers: Record<string, string> }) => ReturnType<Parameters<typeof webSocketTransport>[0]['create']>;

export async function startSidecar(options: SidecarOptions): Promise<RunningSidecar> {
  const debug = options.debug ?? ((): void => undefined);
  const complain = options.complain ?? ((): void => undefined);
  const pageOrigin = options.pageOrigin ?? PAGE_ORIGIN;
  const helloMs = options.helloMs ?? HELLO_MS;
  const sessionMs = options.sessionMs ?? SESSION_MS;
  const upgradeMs = options.upgradeMs ?? UPGRADE_MS;
  const copyEveryMs = options.copyEveryMs ?? COPY_EVERY_MS;
  const secret = randomBytes(32).toString('base64url');
  const wanted = digest(secret);

  const copy = openCopy(options.dataDir);
  const { db, fresh } = copy;
  const sessions = new Map<string, Session>();
  let stopped: Promise<void> | null = null;

  // ------------------------------------------------------------ the server

  let settings: ConnectionSettings = readConnection(options.env);
  for (const problem of settings.problems) complain(problem);

  /** The engine for the settings as they are: started when there is a server and a token, and never otherwise. */
  const makeEngine = (): SyncClient => {
    const { usableUrl, token } = settings;
    if (usableUrl === null || token === null) {
      debug(`sync: off (${usableUrl === null ? 'no server address' : 'no device token'})`);
      return new SyncClient({ db, transport: noServer, fetchSnapshot: () => Promise.reject(new Error('This copy is offline.')) });
    }
    if ((options.env['NODE_USE_ENV_PROXY'] ?? '') !== '') {
      // With it, Node sends every request through the proxy its environment names, a server on this machine's
      // included, and the token with it. The shell never passes it on; a sidecar started with it stays offline.
      complain('atlas sidecar: NODE_USE_ENV_PROXY is set. Atlas does not send its device token through a proxy named in the environment, so it stays offline. Start it without that variable.');
      return new SyncClient({ db, transport: noServer, fetchSnapshot: () => Promise.reject(new Error('This copy is offline.')) });
    }
    const serverId = new URL(usableUrl).origin;
    const belongsTo = getServerId(db);
    if (belongsTo === null || belongsTo === serverId) {
      // The copy is the device the token names from here on; what it queued under another identity goes with it.
      const paired = pairDeviceCopy(db, token, { kind: 'desktop' });
      if (paired.was === 'moved') debug('sync: this copy was given to the device its new token names; its queue is kept');
    } else {
      // It has synced with another server. It is left as it is, and the engine stops with `wrong_server` at the first answer.
      complain(`atlas sidecar: this copy belongs to ${belongsTo}, not ${serverId}. It is not synced with another server.`);
    }
    const authorization = { authorization: `Bearer ${token}` };
    const socketUrl = `${usableUrl.replace(/^http/, 'ws')}/sync`;
    const made = new SyncClient({
      db,
      // The server takes the token from the opening request's header and nowhere else.
      transport: webSocketTransport({ create: () => new (WebSocket as unknown as HeaderSocket)(socketUrl, { headers: authorization }) }),
      serverId,
      ...(options.backoff !== undefined ? { backoff: options.backoff } : {}),
      // The server refuses a socket before it opens, which a WebSocket cannot read; this asks it why.
      checkAccess: async () => {
        const response = await fetch(`${usableUrl}/me`, { headers: authorization, signal: AbortSignal.timeout(15_000) });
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
        const response = await fetch(`${usableUrl}/sync/snapshot`, { headers: authorization, ...(signal instanceof AbortSignal ? { signal } : {}) });
        if (!response.ok) throw new Error(`The server answered the snapshot request with ${response.status}.`);
        return (await response.text()).split('\n').filter((line) => line !== '');
      },
      onError: (error) => debug(`sync: ${error instanceof Error ? error.message : String(error)}`),
    });
    made.subscribe((state) => debug(`sync: ${state.status}${state.lastError !== null ? ` (${state.lastError.code})` : ''}, ${state.pending} waiting`));
    made.start();
    return made;
  };

  let engine: SyncClient;
  try {
    engine = makeEngine();
  } catch (error) {
    copy.close();
    throw error;
  }

  const connection = (): HostConnection => ({ serverUrl: settings.serverUrl, tokenSet: settings.token !== null });

  /** Writes a change to the settings, then makes the engine again on the same copy, behind the same sockets. */
  const change = (write: () => void): HostConnection => {
    try {
      write();
    } catch (error) {
      if (error instanceof ConfigError) throw new HostCallError('config_unreadable', unreadable(settings.path));
      throw new HostCallError('config_unwritable', `Atlas could not save its settings in ${settings.path}.`);
    }
    settings = readConnection(options.env);
    engine.stop();
    let failure: unknown = null;
    try {
      engine = makeEngine();
    } catch (error) {
      // The settings are saved; the copy could not take them. It stays offline, and says why.
      failure = error;
      complain(`atlas sidecar: ${error instanceof Error ? error.message : String(error)}`);
      engine = new SyncClient({ db, transport: noServer, fetchSnapshot: () => Promise.reject(new Error('This copy is offline.')) });
    }
    for (const session of sessions.values()) {
      session.host.close();
      session.host = facadeFor(session);
      // The new engine tells of changes from now on; where it stands at this moment is said once here.
      session.post({ kind: 'state', state: engine.getState() });
    }
    if (failure !== null) throw new HostCallError('pairing_failed', 'The settings were saved, but this copy could not be given to that device. It stays offline.');
    return connection();
  };

  /** A question is open. The page cannot stack a second one behind it. */
  let asking = false;
  /** Sets the address to another server, once the person has said yes outside the page. */
  const askThenSet = async (next: string): Promise<HostConnection> => {
    if (asking) throw new HostCallError('confirmation_open', 'Atlas is already asking about a server address. Answer that first.');
    const confirm = options.confirmServer;
    let yes = false;
    if (confirm !== undefined) {
      asking = true;
      debug('asking outside the page whether to change the server address');
      try {
        yes = (await confirm({ next, current: settings.usableUrl })) === true;
      } catch {
        yes = false;
      } finally {
        asking = false;
      }
    }
    debug(`the server address change was ${yes ? 'confirmed' : 'not confirmed'}`);
    if (!yes || stopped !== null) throw new HostCallError('not_confirmed', 'The server address was not changed.');
    // A token entered for another server is removed by this, never sent to the new one.
    return change(() => writeServerUrl(options.env, next));
  };

  // ------------------------------------------------------ the agent tools

  let tools: { readonly running: RunningAgentTools; readonly secret: string } | null = null;
  let closing = false;
  const startTools = async (): Promise<void> => {
    if (options.agentTools === false) return;
    try {
      const { port, secret: local, notices } = loadToolsConfig(options.env);
      for (const notice of notices) debug(notice);
      const running = await startAgentTools({
        atlas: localAtlas({ db, engine: () => (closing ? null : engine) }),
        secret: local,
        port: options.agentTools?.port ?? port,
      });
      tools = { running, secret: local };
      debug(`the agent tools listen on 127.0.0.1:${running.port}`);
    } catch (error) {
      // Atlas is whole without them. Said in words that hold nothing of the file: a value in it may be the secret.
      const why =
        error instanceof StartupError ? error.message : error instanceof ConfigError ? `the local secret in ${settings.path} could not be read or made.` : 'they could not start.';
      complain(`atlas sidecar: the agent tools are not running: ${why}`);
    }
  };
  const agentTools = (): HostAgentTools => ({ running: tools !== null, port: tools?.running.port ?? null });
  /** When the shell was last asked to copy, on the monotonic clock. */
  let copyAsked = -Infinity;
  const copyToolsSecret = async (): Promise<{ copied: true }> => {
    if (tools === null) throw new HostCallError('tools_not_running', 'The agent tools are not running.');
    // Counted from when it was asked for, whatever came of it: a copy the shell was slow to answer may be there.
    const now = performance.now();
    if (now - copyAsked < copyEveryMs) throw new HostCallError('copied_just_now', 'The local secret was copied a moment ago. Wait a few seconds before copying it again.');
    copyAsked = now;
    // Whatever goes wrong is said in fixed words: nothing here may carry the secret back.
    const copied = await (options.copySecret?.(tools.secret) ?? Promise.resolve(false)).catch(() => false);
    if (copied !== true) throw new HostCallError('copy_failed', 'The local secret could not be copied.');
    return { copied: true };
  };

  const hostCalls = (name: HostCallName, input: unknown): unknown => {
    switch (name) {
      case 'getAgentTools':
        return agentTools();
      case 'copyAgentToolsSecret':
        return copyToolsSecret();
      case 'getConnection':
        return connection();
      case 'setServerUrl': {
        const url = (input as { url: string | null }).url?.trim() ?? '';
        if (url === '') return change(() => writeServerUrl(options.env, null));
        let checked: string;
        try {
          checked = checkedServerUrl(url, options.env);
        } catch {
          throw new HostCallError('invalid_server_url', `That is not an address Atlas can sync with: ${ADDRESS_RULE}`);
        }
        // The same server as now, written another way perhaps: nothing changes hands, so there is nothing to ask.
        if (settings.usableUrl !== null && checked === settings.usableUrl) return change(() => writeServerUrl(options.env, checked));
        return askThenSet(checked);
      }
      case 'replaceDeviceToken': {
        const token = (input as { token: string }).token.trim();
        // Said without the token: a refusal is shown, and may be logged.
        if (!isDeviceToken(token)) throw new HostCallError('invalid_token', 'That is not a device token. A token starts with atlas_ and is made on the server with `atlas device add`.');
        // A token is entered for a server: with no address there is none to keep it for.
        const server = settings.usableUrl;
        if (server === null) throw new HostCallError('server_needed', 'Set the server address first. A token is kept for the server it was entered for.');
        return change(() => writeToken(options.env, token, server));
      }
    }
  };

  // -------------------------------------------------------------- the page

  const facadeFor = (session: Pick<Session, 'post'>): FacadeHost => serveFacade({ engine, db, viewer: 'user', post: session.post, hostCalls });

  let port = 0;
  /** The opening request offered the secret. Each offer is compared in the same time, whatever it holds. */
  const offeredSecret = (request: IncomingMessage): boolean =>
    String(request.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((offer) => timingSafeEqual(digest(offer.trim()), wanted))
      .includes(true);
  const fromThePage = (request: IncomingMessage): boolean => ownHost(request.headers.host, port) && request.headers.origin === pageOrigin;
  const refusal = (request: IncomingMessage): string => `host ${JSON.stringify(request.headers.host ?? null)}, origin ${JSON.stringify(request.headers.origin ?? null)}`;

  const http = createServer({ connectionsCheckingInterval: NEVER_MS }, (request, response) => {
    // Nothing is served over plain HTTP, to the page or to anyone.
    const status = fromThePage(request) ? 426 : 403;
    if (status === 403) debug(`refused a request: ${refusal(request)}`);
    response.writeHead(status, { 'content-type': 'text/plain', connection: 'close' });
    response.end(status === 426 ? 'WebSocket only.\n' : 'Refused.\n');
  });
  /**
   * The connections that are not yet the page's socket, oldest first, each with what it has left to become it.
   * One more than the cap drops the oldest: a process that holds them all loses one for every connection the
   * page makes, so it cannot keep the page out.
   */
  const waiting = new Map<Socket, ReturnType<typeof setTimeout>>();
  const settled = (socket: Socket): void => {
    clearTimeout(waiting.get(socket));
    waiting.delete(socket);
  };
  http.on('connection', (socket: Socket) => {
    waiting.set(
      socket,
      setTimeout(() => socket.destroy(), upgradeMs),
    );
    socket.once('close', () => settled(socket));
    if (waiting.size > MAX_CONNECTIONS) {
      const oldest = waiting.keys().next().value;
      if (oldest !== undefined) {
        settled(oldest);
        oldest.destroy();
      }
    }
  });

  const sockets = new WebSocketServer({
    server: http,
    maxPayload: MAX_MESSAGE_BYTES,
    verifyClient: ({ req }: { req: IncomingMessage }) => {
      if (!fromThePage(req)) {
        debug(`refused a request: ${refusal(req)}`);
        return false;
      }
      if (!offeredSecret(req)) {
        debug('refused a request: it did not offer the secret');
        return false;
      }
      if (sockets.clients.size >= MAX_SOCKETS) {
        debug('refused a request: the page has too many sockets open');
        return false;
      }
      return true;
    },
    // Only the fixed name is ever picked, so the answer never repeats the secret.
    handleProtocols: (offered: Set<string>) => (offered.has(FACADE_PROTOCOL) ? FACADE_PROTOCOL : false),
  });

  /** Says no and ends the socket: nothing it sends afterwards is listened to, and it is cut off if it has not closed in a second. */
  const refuse = (socket: ServerSocket, why: string): void => {
    debug(`refused a socket: ${why}`);
    socket.removeAllListeners('message');
    socket.close(REFUSED, 'Refused.');
    const cut = setTimeout(() => socket.terminate(), REFUSED_LINGER_MS);
    socket.once('close', () => clearTimeout(cut));
  };

  const sessionFor = (name: string): Session => {
    const known = sessions.get(name);
    if (known !== undefined) return known;
    const post = (message: FacadeOutbound): void => {
      if (message.kind === 'reply') debug(`reply ${message.id} ${message.ok ? 'ok' : `refused (${message.error.code})`}`);
      // Events sent while the page is away are dropped; the page reads everything again when it is back.
      if (session.socket?.readyState === 1) session.socket.send(JSON.stringify(message));
    };
    const session: Session = { socket: null, expiry: null, post, host: facadeFor({ post }) };
    sessions.set(name, session);
    return session;
  };

  sockets.on('connection', (socket, request) => {
    // It is the page's socket now: it no longer waits, and is never dropped to make room.
    settled(request.socket);
    socket.on('error', () => socket.terminate());
    let session: Session | null = null;
    debug(`a socket opened from origin ${String(request.headers.origin)}`);
    const late = setTimeout(() => refuse(socket, 'it did not say hello in time'), helloMs);
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      let message: unknown;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (session !== null) {
        const asked = message as { kind?: unknown; id?: unknown; name?: unknown } | null;
        const started = performance.now();
        debug(`request ${String(asked?.id)} ${String(asked?.kind)}${typeof asked?.name === 'string' ? ` ${asked.name}` : ''}`);
        session.host.handle(message);
        if (asked?.kind === 'run') debug(`request ${String(asked.id)} took ${(performance.now() - started).toFixed(1)} ms`);
        return;
      }
      const hello = message as { kind?: unknown; session?: unknown } | null;
      const name = typeof hello?.session === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(hello.session) ? hello.session : null;
      clearTimeout(late);
      if (hello?.kind !== 'hello' || name === null) {
        refuse(socket, 'its first message was not a hello');
        return;
      }
      session = sessionFor(name);
      // One page, one socket: a newer one replaces the old.
      if (session.socket !== null && session.socket !== socket) session.socket.close(1000, 'Replaced.');
      if (session.expiry !== null) clearTimeout(session.expiry);
      session.expiry = null;
      session.socket = socket;
      debug('the page said hello');
      socket.send(JSON.stringify({ kind: 'ready' }));
    });
    socket.on('close', () => {
      clearTimeout(late);
      const mine = session;
      if (mine === null || mine.socket !== socket) return;
      debug('the page went away');
      mine.socket = null;
      mine.expiry = setTimeout(() => {
        mine.host.close();
        for (const [name, one] of sessions) if (one === mine) sessions.delete(name);
        debug('a page that went away was forgotten');
      }, sessionMs);
    });
  });

  const fail = (error: unknown): never => {
    engine.stop();
    copy.close();
    throw error;
  };
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    // This machine only, on a port the system picks.
    http.listen(0, '127.0.0.1', resolve);
  }).catch(fail);
  const address = http.address();
  if (typeof address !== 'object' || address === null) return fail(new Error('The sidecar could not find out its own port.'));
  port = address.port;
  debug(`listening on 127.0.0.1:${port}, ${fresh ? 'a new copy' : 'the copy that was there'}`);

  await startTools();
  const toolsUrl = (tools as { readonly running: RunningAgentTools } | null)?.running.url ?? null;

  return {
    url: `ws://127.0.0.1:${port}`,
    secret,
    toolsUrl,
    fresh,
    status: () => engine.getState().status,
    stop: () =>
      (stopped ??= (async () => {
        // First, so no agent's change is taken by an app that is closing.
        closing = true;
        await tools?.running.close();
        for (const session of sessions.values()) {
          if (session.expiry !== null) clearTimeout(session.expiry);
          session.host.close();
          session.socket?.terminate();
        }
        sessions.clear();
        for (const socket of sockets.clients) socket.terminate();
        await new Promise<void>((resolve) => sockets.close(() => resolve()));
        http.closeAllConnections();
        await new Promise<void>((resolve) => http.close(() => resolve()));
        engine.stop();
        copy.close();
        debug('stopped, and the copy is closed');
      })()),
  };
}
