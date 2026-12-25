import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import {
  assertCanSeeAll,
  assertCanSeeBatch,
  authenticateDevice,
  getBatch,
  idSchema,
  listDevices,
  parseInput,
  serverGate,
  type AtlasDb,
  type Device,
  type OperationContext,
  type ReadOptions,
  type Viewer,
} from '@atlas/core';
import { defaultConfig, type ServerConfig } from './config.js';
import { FIXED_HEADERS, HttpError, frameworkBody, toResponse } from './errors.js';
import { AGENT_HEADER, agentFor, assertHostsConfigured, bearerToken, checkHost, checkOrigin } from './guard.js';
import { AuthFailures, DeviceRate, TokenMemory, clientAddress } from './limits.js';
import { buildOpenApi } from './openapi.js';
import { routes as coreRoutes } from './routes/index.js';
import type { QueryParam, RouteContext, RouteDef } from './routes/types.js';
import { EventStream } from './stream.js';
import { SyncHub } from './sync/hub.js';
import { registerSyncRoutes, SYNC_PATH } from './sync/routes.js';

/**
 * The HTTP server. It holds no rules of its own: a request is checked (Host,
 * Origin, token), its input is assembled from the path, the query string, and
 * the body, and one core function does the work.
 *
 * The token is the only gate when the server is on a public address, so the
 * checks around it are made for that: every route but `/health`, the
 * WebSocket upgrade included, is authenticated from the `Authorization`
 * header before anything else runs; failed attempts are counted and, over a
 * budget, answered 429 without a look at the database (limits.ts); and no
 * answer or log line repeats what a request sent.
 */

export interface AppOptions {
  readonly db: AtlasDb;
  readonly config?: Partial<ServerConfig>;
  /** Routes to serve. Defaults to every core route; tests pass extra ones. */
  readonly routes?: readonly RouteDef[];
  /** The server's clock for sync, for tests. Defaults to the real one. */
  readonly now?: () => Date;
  /** Where log lines go, for tests. Defaults to standard output. */
  readonly logStream?: { write(line: string): void };
}

declare module 'fastify' {
  interface FastifyRequest {
    /** The authenticated device. Null only on `/health` and on preflights. */
    device: Device | null;
    /** The agent the desktop marked this request as made for (`X-Atlas-Agent`), or null for the user's own. */
    agent: string | null;
    /** CORS headers for this request, kept for the event stream, which writes its own response. */
    corsHeaders: Readonly<Record<string, string>> | null;
  }
  interface FastifyInstance {
    /** The hub behind `GET /sync`, which every connected device's socket is attached to. */
    syncHub: SyncHub;
  }
}

const PUBLIC_PATHS = new Set(['/health']);
/** What a device not named for a restore may still ask: the socket, which tells it so, and who it is itself. */
const OPEN_WHILE_RESTORING = new Set([SYNC_PATH, '/me']);

/**
 * The route a request matched, as declared (`/nodes/:id`), or null when none
 * did. Checks go by this and never by the raw URL, which can spell the same
 * route other ways (`/%73ync` is `/sync` to the router).
 */
function matchedRoute(request: FastifyRequest): string | null {
  return request.routeOptions.url ?? null;
}

function coerce(value: unknown, param: QueryParam): unknown {
  const kind = typeof param === 'string' ? param : param.kind;
  if (typeof value !== 'string') return value;
  if (kind === 'int') return /^-?\d{1,15}$/.test(value) ? Number(value) : value;
  if (kind === 'bool') return value === 'true' || value === '1' ? true : value === 'false' || value === '0' ? false : value;
  return value;
}

/** One input object from the three places a request carries input. Path parameters win. */
function assembleInput(route: RouteDef, request: FastifyRequest): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  const query = request.query as Record<string, unknown>;
  for (const [name, param] of Object.entries(route.query ?? {})) {
    if (query[name] !== undefined) input[typeof param === 'string' ? name : param.as] = coerce(query[name], param);
  }
  const body: unknown = request.body;
  if (body !== undefined && body !== null) {
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'The request body must be a JSON object.');
    }
    Object.assign(input, body);
  }
  const params = request.params as Record<string, string>;
  for (const [name, key] of Object.entries(route.params ?? {})) input[key] = params[name];
  return input;
}

/** Whether a request announces a body. One that was refused before authentication is not read. */
function carriesBody(request: FastifyRequest): boolean {
  const length = request.headers['content-length'];
  return request.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
}

/** What the log says of a request: its method and the route it matched. Never its address, which can hold search words. */
function loggedRequest(request: FastifyRequest): { method: string; route: string | null } {
  return { method: request.method, route: request.routeOptions?.url ?? null };
}

/**
 * Answers a request Node's parser refused (not HTTP, headers too large, too
 * slow), which no route or hook ever sees: the same headers and body shape as
 * every other error, and nothing of what was sent.
 */
function answerClientError(error: Error & { code?: string }, socket: Socket): void {
  if (error.code === 'ECONNRESET' || !socket.writable) {
    socket.destroy();
    return;
  }
  const [status, reason] =
    error.code === 'HPE_HEADER_OVERFLOW'
      ? [431, 'Request Header Fields Too Large']
      : error.code === 'ERR_HTTP_REQUEST_TIMEOUT'
        ? [408, 'Request Timeout']
        : [400, 'Bad Request'];
  const body = JSON.stringify(frameworkBody(status));
  const headers = [
    `HTTP/1.1 ${status} ${reason}`,
    'content-type: application/json; charset=utf-8',
    `content-length: ${Buffer.byteLength(body)}`,
    ...Object.entries(FIXED_HEADERS).map(([name, value]) => `${name}: ${value}`),
    'connection: close',
  ];
  socket.end(`${headers.join('\r\n')}\r\n\r\n${body}`);
}

function requireDevice(request: FastifyRequest): Device {
  if (request.device === null) throw new HttpError(401, 'unauthorized', 'A device token is required.');
  return request.device;
}

/**
 * Who a request acts as and what it may read. The token decides; an
 * `X-Atlas-Agent` mark, already checked, can only narrow it to an agent.
 */
function identity(request: FastifyRequest): { device: Device; actor: string; viewer: Viewer } {
  const device = requireDevice(request);
  if (request.agent === null) return { device, actor: 'user', viewer: 'user' };
  return { device, actor: `agent:${request.agent}`, viewer: 'agent' };
}

function contextFor(db: AtlasDb, request: FastifyRequest): RouteContext {
  const { device, actor, viewer } = identity(request);
  const batch = request.headers['x-atlas-batch'];
  // The device comes from the token and nowhere else: nothing in the request can name one.
  const ctx: OperationContext = { actor, deviceId: device.id, viewer };
  if (typeof batch === 'string' && batch !== '') {
    // A batch header names a batch like any other id: it must be one, and an agent may not name
    // one it cannot see, which is refused as `not_found` like a batch that does not exist. Only
    // then does the core say `batch_closed` (undone) or `forbidden` (another writer's), so neither
    // answer tells an agent anything about a batch hidden from it.
    parseInput(idSchema, batch);
    assertCanSeeBatch(db, viewer, batch);
    getBatch(db, batch);
    ctx.batchId = batch;
  }
  const read: ReadOptions = { viewer };
  return { db, ctx, read, device, viewer };
}

export function buildApp(options: AppOptions): FastifyInstance {
  const { db } = options;
  const config: ServerConfig = { ...defaultConfig, ...options.config };
  assertHostsConfigured(config);
  const routes = options.routes ?? coreRoutes;
  const stream = new EventStream(db, config.streamPollMs, config.streamsPerDevice);
  const openApi = buildOpenApi(routes);

  const app = Fastify({
    bodyLimit: config.bodyLimit,
    // Limits for one person's devices, on a server that may be on a public address: nothing holds a connection that is not using it.
    connectionTimeout: config.connectionTimeoutMs,
    requestTimeout: config.requestTimeoutMs,
    keepAliveTimeout: config.keepAliveTimeoutMs,
    // Node looks for requests past their time this often; its default of 30 seconds would stretch every timeout by as much.
    http: { connectionsCheckingInterval: Math.min(2_000, config.headersTimeoutMs) },
    logger:
      config.logLevel === 'silent'
        ? false
        : { level: config.logLevel, serializers: { req: loggedRequest }, ...(options.logStream ? { stream: options.logStream } : {}) },
    // The framework's own refusals (an address it cannot decode) and Node's (a request it cannot parse) skip every hook.
    frameworkErrors: (_error, _request, reply) => {
      void (reply as FastifyReply).code(400).headers(FIXED_HEADERS).send(frameworkBody(400));
    },
    clientErrorHandler: answerClientError,
  });
  app.server.maxConnections = config.maxConnections;
  app.server.headersTimeout = Math.min(config.requestTimeoutMs, config.headersTimeoutMs);
  // A connection that sends nothing holds a place for nothing. Node's own timeouts start with the first byte or
  // wait a minute; this one closes a connection that has not sent a byte within a few seconds of opening.
  app.server.on('connection', (socket: Socket) => {
    const timer = setTimeout(() => {
      if (socket.bytesRead === 0) socket.destroy();
    }, config.firstByteTimeoutMs);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
  });

  const failures = new AuthFailures({
    globalPerMinute: config.authFailuresPerMinute,
    clientPerMinute: config.authFailuresPerClientPerMinute,
    maxClients: config.authFailureClients,
    report: (summary) => app.log.warn({ ...summary }, 'authentication failed: requests without a valid device token in the last minute'),
  });
  const liveDeviceIds = (): string[] =>
    listDevices(db)
      .filter((device) => device.revokedAt === null)
      .map((device) => device.id);
  const tokens = new TokenMemory(liveDeviceIds);
  const deviceRate = new DeviceRate(config.deviceRequestsPerSecond, config.deviceRequestBurst);

  /**
   * The device a request's token belongs to. A request that fails is counted,
   * as a whole and for its client address; once either count is over its
   * budget, a request that cannot be a real device's is answered 429 with no
   * look at the database. A valid token is never held up by any of this:
   * whether a token can be valid is told first, from memory.
   */
  const authenticate = (request: FastifyRequest, reply: FastifyReply): Device => {
    const token = bearerToken(request.headers.authorization);
    const client = clientAddress(config.behindTunnel, request.headers['cf-connecting-ip'], request.raw.socket.remoteAddress);
    if (failures.over(client) && !tokens.mayBeValid(token)) {
      failures.refused();
      reply.header('retry-after', '60');
      throw new HttpError(429, 'rate_limited', 'Too many requests without a valid device token. Try again in a minute.');
    }
    const device = token === null ? null : authenticateDevice(db, token, options.now?.());
    if (device === null || token === null) {
      if (token !== null) tokens.forget(token);
      failures.failed(client);
      reply.header('www-authenticate', 'Bearer');
      throw new HttpError(401, 'unauthorized', 'A valid device token is required: Authorization: Bearer <token>.');
    }
    tokens.remember(device.id, token);
    return device;
  };
  const hub = new SyncHub(db, {
    pollMs: config.streamPollMs,
    maxMessageBytes: config.bodyLimit,
    ...(options.now ? { now: options.now } : {}),
    log: (level, message, details) => app.log[level](details ?? {}, message),
  });
  app.decorate('syncHub', hub);
  app.decorateRequest('device', null);
  app.decorateRequest('agent', null);
  app.decorateRequest('corsHeaders', null);

  // An upgrade sent on a connection whose earlier request is still being answered. No client does this. The
  // WebSocket plugin cannot take such a socket and would log a stack for it, at `warn`, for anyone who asks. So it
  // is ended here, before the plugin sees it, and counted with the failed sign-ins of its minute.
  const answering = new WeakMap<Socket, ServerResponse>();
  const droppedUpgrades = new WeakSet<IncomingMessage>();
  app.server.prependListener('upgrade', (rawRequest: IncomingMessage, socket: Socket) => {
    const earlier = answering.get(socket);
    if (earlier === undefined || earlier.socket !== socket) return;
    droppedUpgrades.add(rawRequest);
    failures.failed(clientAddress(config.behindTunnel, rawRequest.headers['cf-connecting-ip'], socket.remoteAddress));
    earlier.detachSocket(socket);
    socket.destroy();
  });

  app.addHook('onRequest', async (request, reply) => {
    // The upgrade ended just above still reaches the router through the plugin: nothing is checked, read, or written for it.
    if (droppedUpgrades.has(request.raw)) {
      reply.hijack();
      return reply;
    }
    answering.set(request.raw.socket, reply.raw);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'no-store');
    checkHost(config, request.headers.host);
    const cors = checkOrigin(config, request.method, request.headers);
    request.corsHeaders = cors.headers;
    reply.headers(cors.headers);
    if (cors.preflight) return reply.code(204).send();
    const route = matchedRoute(request);
    // Only /sync upgrades. Any other upgrade is refused before a route runs; the socket is then ended in onResponse.
    if (request.headers.upgrade !== undefined && route !== SYNC_PATH) {
      throw new HttpError(400, 'bad_request', 'Only GET /sync upgrades to a WebSocket.');
    }
    if (route !== null && PUBLIC_PATHS.has(route)) return;
    // Every other route, the WebSocket upgrade included: no token, no upgrade.
    const device = authenticate(request, reply);
    request.device = device;
    if (!deviceRate.take(device.id)) {
      reply.header('retry-after', String(deviceRate.retryAfterSeconds()));
      throw new HttpError(429, 'rate_limited', 'This device is sending requests too fast. Slow down.');
    }
    // While the server is being restored it talks only to the devices named for it: a device that was revoked after
    // the backup was made is not revoked here yet. (Changes are refused to everyone, by core.)
    if (route === null || !OPEN_WHILE_RESTORING.has(route)) {
      const restore = serverGate(db).restore;
      if (restore !== null && !restore.devices.some((named) => named.id === device.id)) {
        throw new HttpError(503, 'restoring', 'The server is being restored from a backup, and not from this device. Try again when that is done.');
      }
    }
    if (route === SYNC_PATH) {
      // A connection is never made for an agent: the mark belongs on each operation, and a connection receives every event.
      if (request.headers[AGENT_HEADER] !== undefined) {
        throw new HttpError(403, 'forbidden', 'A sync connection is never made for an agent. Mark each operation instead.');
      }
      if (request.url.includes('?')) {
        throw new HttpError(400, 'bad_request', 'GET /sync takes no query string. Send the token in the Authorization header.');
      }
      // The standard has a client that offers subprotocols fail unless the server picks one of them, and picking one
      // means sending back a value the client chose, which this server never does (it has been a token). No Atlas
      // client offers one, so such a request is told so plainly, where it would otherwise open and fail with no reason.
      if (request.headers['sec-websocket-protocol'] !== undefined) {
        throw new HttpError(400, 'bad_request', 'GET /sync takes no WebSocket subprotocol. Open the socket without one.');
      }
      return;
    }
    request.agent = agentFor(device, request.headers);
  });

  // After a request that may have changed something, tell the stream to look.
  app.addHook('onResponse', async (request) => {
    if (request.method !== 'GET') {
      stream.poke();
      hub.flush();
    }
    // An upgrade answered with an ordinary response (refused before the WebSocket plugin saw it)
    // leaves a socket that no HTTP parser owns any more; end it, or it would hold the server open.
    if (request.headers.upgrade !== undefined) request.raw.socket.destroy();
  });
  // Before the server waits for open requests to finish, since a stream never finishes by itself.
  app.addHook('preClose', async () => {
    stream.close();
    hub.close();
    failures.close();
  });

  app.setErrorHandler((error, request, reply) => {
    const { status, body, unexpected } = toResponse(error);
    if (unexpected) request.log.error({ err: error }, 'request failed');
    // Refused before it was authenticated: its body is not read, and the connection ends with the answer.
    if (request.device === null && carriesBody(request)) reply.header('connection', 'close');
    return reply.code(status).send(body);
  });
  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ error: { code: 'no_route', message: 'No such route. See /openapi.json for the list.' } }),
  );

  app.get('/health', async () => ({ ok: true }));
  app.get('/me', async (request) => {
    const { device, actor, viewer } = identity(request);
    const { id, name, kind, createdAt, lastSeenAt, revokedAt } = device;
    return { id, name, kind, createdAt, lastSeenAt, revokedAt, actor, viewer };
  });
  app.get('/openapi.json', async () => openApi);
  app.get('/events/stream', (request, reply) => {
    const device = requireDevice(request);
    reply.hijack();
    stream.add(reply.raw, device.id, request.corsHeaders ?? {});
  });
  registerSyncRoutes(app, { db, hub, maxMessageBytes: config.bodyLimit });

  for (const route of routes) {
    app.route({
      method: route.method,
      url: route.path,
      handler: async (request) => {
        const context = contextFor(db, request);
        if (route.userOnly && context.viewer !== 'user') {
          throw new HttpError(403, 'forbidden', 'This is not open to agents.');
        }
        const raw = assembleInput(route, request);
        const input: unknown = route.input ? parseInput(route.input, raw) : undefined;
        if (route.refs && input !== undefined) {
          assertCanSeeAll(db, context.viewer, route.refs(input as Record<string, unknown>));
        }
        const result = (route.run as (context: RouteContext, input: unknown) => unknown)(context, input);
        // A core function that returns nothing still answers with JSON.
        return result === undefined ? { ok: true } : result;
      },
    });
  }
  return app;
}
