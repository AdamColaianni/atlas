import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { AtlasClient, AtlasError, type AtlasApi, type Me } from './atlas.js';
import { DEFAULT_PORT } from './config.js';
import { createMcpServer } from './mcp.js';
import { Session } from './session.js';
import type { Tool } from './tool.js';

/**
 * The agent tools as a localhost MCP server over Streamable HTTP. The
 * desktop app's sidecar calls `startAgentTools` with its local copy
 * (`atlas`); the standalone `main.ts` calls it with a server and a token.
 * It listens on 127.0.0.1 only, answers only requests that carry the local
 * secret, and refuses browser pages and foreign Host names.
 */

export const MCP_PATH = '/mcp';
const BODY_LIMIT = 4 * 1024 * 1024;
/** Connections open at once. Far more than the sessions need; one more drops the oldest that has not shown the secret. */
export const MAX_CONNECTIONS = 128;
/** How long a connection has to send its first request with the secret. */
export const AUTHORIZE_MS = 2000;

/** Start-up failed for a reason a person can fix. The message says what to do. */
export class StartupError extends Error {
  override readonly name = 'StartupError';
}

/** The tools in front of a server, over HTTP: the standalone program. */
export interface AgentToolsOptions extends HostingOptions {
  readonly serverUrl: string;
  /** The desktop device's token. */
  readonly token: string;
  /** Per request to the Atlas server, in milliseconds. */
  readonly requestTimeoutMs?: number;
}

/** The tools in front of the desktop's own copy: the desktop app (`localAtlas`). */
export interface LocalAgentToolsOptions extends HostingOptions {
  readonly atlas: AtlasApi;
}

export interface HostingOptions {
  /** The local secret every MCP request must carry as `Authorization: Bearer <secret>`. */
  readonly secret: string;
  /** Default 4318. 0 picks a free port. */
  readonly port?: number;
  readonly autoBatchQuietMs?: number;
  readonly batchIdleMs?: number;
  /** A session unused this long is closed; the client starts a new one. Default 12 hours. */
  readonly sessionIdleMs?: number;
  /** Most sessions at once; the least recently used goes first. Default 32. */
  readonly maxSessions?: number;
  /** Milliseconds. Tests inject a clock for batch timeouts. */
  readonly now?: () => number;
  /** Tools to serve. Defaults to every tool. */
  readonly tools?: readonly Tool[];
}

export interface RunningAgentTools {
  /** For example `http://127.0.0.1:4318/mcp`. */
  readonly url: string;
  readonly port: number;
  /** The desktop device the changes are made from, as it was at the start. */
  readonly device: Me;
  /** How many client sessions are open. */
  sessions(): number;
  close(): Promise<void>;
}

interface Entry {
  readonly transport: StreamableHTTPServerTransport;
  readonly close: () => Promise<void>;
  lastSeen: number;
}

const TOKEN_HELP = 'Make one on the machine that holds the database: npm run atlas -- device add <name> --kind desktop';

/** Asks the server who the token belongs to, and refuses anything but a desktop. */
export async function checkDevice(client: AtlasClient): Promise<Me> {
  let me: Me;
  try {
    me = await client.me();
  } catch (error) {
    if (!(error instanceof AtlasError)) throw error;
    if (error.code === 'unreachable' || error.code === 'timeout') {
      throw new StartupError(`${error.message} Is the server running, and is serverUrl (ATLAS_URL) right?`);
    }
    if (error.code === 'unauthorized') {
      throw new StartupError(`The Atlas server at ${client.serverUrl} refused the token (it is wrong or revoked). ${TOKEN_HELP}`);
    }
    throw new StartupError(`The Atlas server at ${client.serverUrl} did not accept the start-up check: ${error.message}`);
  }
  if (me.kind !== 'desktop') {
    throw new StartupError(
      `The token belongs to the ${me.kind} device "${me.name}". The agent tools need the desktop's token. ${TOKEN_HELP}`,
    );
  }
  return me;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (res.headersSent) return;
  res.statusCode = status;
  res.setHeader('cache-control', 'no-store');
  if (status === 401) res.setHeader('www-authenticate', 'Bearer');
  if (body === undefined) {
    res.end();
    return;
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

function rpcError(res: ServerResponse, status: number, message: string): void {
  send(res, status, { jsonrpc: '2.0', error: { code: -32000, message }, id: null });
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > BODY_LIMIT) throw new RangeError('too large');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? undefined : JSON.parse(text);
}

/** The server's client, once the server has said that the token is a desktop's. */
async function overHttp(options: AgentToolsOptions): Promise<{ client: AtlasApi; device: Me }> {
  const client = new AtlasClient({
    serverUrl: options.serverUrl,
    token: options.token,
    ...(options.requestTimeoutMs !== undefined ? { timeoutMs: options.requestTimeoutMs } : {}),
  });
  return { client, device: await checkDevice(client) };
}

export async function startAgentTools(options: AgentToolsOptions | LocalAgentToolsOptions): Promise<RunningAgentTools> {
  const { client, device } = 'atlas' in options ? { client: options.atlas, device: await options.atlas.me() } : await overHttp(options);

  const now = options.now ?? Date.now;
  const secret = digest(options.secret);
  const sessions = new Map<string, Entry>();
  const maxSessions = options.maxSessions ?? 32;
  const sessionIdleMs = options.sessionIdleMs ?? 12 * 60 * 60_000;
  let allowedHosts: string[] = [];
  /** Looks for unused sessions, only while there are any: with no client the tools set no timer. */
  let sweep: ReturnType<typeof setInterval> | null = null;
  const sweepUnused = (): void => {
    for (const [sessionId, entry] of sessions) if (now() - entry.lastSeen > sessionIdleMs) void evict(sessionId);
    if (sessions.size === 0 && sweep !== null) {
      clearInterval(sweep);
      sweep = null;
    }
  };

  const authorized = (header: string | undefined): boolean => {
    const match = header === undefined ? null : /^Bearer (\S+)$/.exec(header.trim());
    return match !== null && timingSafeEqual(digest(match[1] ?? ''), secret);
  };

  const evict = async (sessionId: string): Promise<void> => {
    const entry = sessions.get(sessionId);
    sessions.delete(sessionId);
    await entry?.close().catch(() => undefined);
  };

  const openSession = async (req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> => {
    if (sessions.size >= maxSessions) {
      const oldest = [...sessions.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0];
      if (oldest) await evict(oldest[0]);
    }
    let entry: Entry | null = null;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      // The checks in `handle` come first; the SDK's own are a second line.
      enableDnsRebindingProtection: true,
      allowedHosts,
      onsessioninitialized: (sessionId) => {
        if (entry) sessions.set(sessionId, entry);
        sweep ??= setInterval(sweepUnused, 60_000).unref();
      },
    });
    const mcp = createMcpServer(
      new Session({
        client,
        clientName: () => mcp.server.getClientVersion()?.name,
        now,
        ...(options.autoBatchQuietMs !== undefined ? { autoBatchQuietMs: options.autoBatchQuietMs } : {}),
        ...(options.batchIdleMs !== undefined ? { batchIdleMs: options.batchIdleMs } : {}),
      }),
      options.tools,
    );
    entry = { transport, close: () => mcp.close(), lastSeen: now() };
    transport.onclose = () => {
      if (transport.sessionId !== undefined) sessions.delete(transport.sessionId);
    };
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  };

  /**
   * The connections on which no request has carried the secret yet, oldest first, each with what it has left to
   * send one. A program without the secret can hold a connection for two seconds, and at the cap it loses one
   * for every connection an agent makes, so it cannot keep an agent out.
   */
  const waiting = new Map<Socket, ReturnType<typeof setTimeout>>();
  const settled = (socket: Socket): void => {
    clearTimeout(waiting.get(socket));
    waiting.delete(socket);
  };
  let connections = 0;
  const connected = (socket: Socket): void => {
    connections += 1;
    waiting.set(
      socket,
      setTimeout(() => socket.destroy(), AUTHORIZE_MS),
    );
    socket.once('close', () => {
      connections -= 1;
      settled(socket);
    });
    if (connections <= MAX_CONNECTIONS) return;
    // With every other one an agent's, the oldest that waits is the new one itself.
    const oldest = waiting.keys().next().value;
    if (oldest === undefined) return;
    settled(oldest);
    oldest.destroy();
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // A browser page always sends Origin; nothing legitimate here does.
    if (req.headers.origin !== undefined) return send(res, 403, { error: 'Requests from web pages are refused.' });
    // A DNS name pointed at 127.0.0.1 (DNS rebinding) arrives with its own Host.
    if (!allowedHosts.includes((req.headers.host ?? '').toLowerCase())) return send(res, 403, { error: 'Unknown Host.' });
    if ((req.url ?? '').split('?')[0] !== MCP_PATH) return send(res, 404, { error: `Not found. The MCP endpoint is ${MCP_PATH}.` });
    if (!authorized(req.headers.authorization)) return send(res, 401);
    settled(req.socket);

    let body: unknown;
    if (req.method === 'POST') {
      try {
        body = await readBody(req);
      } catch (error) {
        return rpcError(res, error instanceof RangeError ? 413 : 400, error instanceof RangeError ? 'Request too large.' : 'Parse error: the body is not JSON.');
      }
    }
    const header = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(header) ? header[0] : header;
    if (sessionId !== undefined) {
      const entry = sessions.get(sessionId);
      if (!entry) return rpcError(res, 404, 'Session not found. Start a new session.');
      entry.lastSeen = now();
      return entry.transport.handleRequest(req, res, body);
    }
    if (req.method === 'POST' && isInitializeRequest(body)) return openSession(req, res, body);
    return rpcError(res, 400, 'No session: send initialize first, then the Mcp-Session-Id it returns.');
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => send(res, 500, { error: 'Internal error in the agent tools.' }));
  });
  server.on('connection', connected);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? DEFAULT_PORT, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  }).catch((error: unknown) => {
    const code = (error as { code?: string }).code;
    if (code === 'EADDRINUSE') {
      throw new StartupError(`Port ${options.port ?? DEFAULT_PORT} on 127.0.0.1 is in use. Set agentTools.port in the config file or ATLAS_TOOLS_PORT.`);
    }
    throw error;
  });
  const port = (server.address() as AddressInfo).port;
  allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];

  return {
    url: `http://127.0.0.1:${port}${MCP_PATH}`,
    port,
    device,
    sessions: () => sessions.size,
    async close() {
      if (sweep !== null) clearInterval(sweep);
      await Promise.all([...sessions.keys()].map(evict));
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
