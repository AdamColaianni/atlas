import type { FastifyInstance } from 'fastify';
import { createDevice, type AtlasDb, type Device, type OperationContext } from '@atlas/core';
import { buildFixture, type Fixture } from '@atlas/core/fixtures';
import { buildApp } from '../app.js';
import type { ServerConfig } from '../config.js';
import type { RouteDef } from '../routes/types.js';

/**
 * A server over the core's made-up fixture, with two desktops and a phone.
 * The agent client is the desktop's token with `X-Atlas-Agent: claude`, which
 * is how the agent tools call the server. Nothing listens on a port.
 */

const SYSTEM: OperationContext = { actor: 'system' };

/** The Host header a client on the same machine sends. */
export const HOST = '127.0.0.1:4317';

export interface Reply<T = unknown> {
  readonly status: number;
  readonly body: T;
  readonly headers: Readonly<Record<string, unknown>>;
}

export interface CallOptions {
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /** A batch to join. */
  readonly batch?: string;
}

export interface Client {
  readonly device: Device;
  readonly token: string;
  call<T = unknown>(method: string, url: string, options?: CallOptions): Promise<Reply<T>>;
  /** The body of a call that must succeed. */
  ok<T = unknown>(method: string, url: string, options?: CallOptions): Promise<T>;
}

export interface Harness {
  readonly app: FastifyInstance;
  readonly db: AtlasDb;
  readonly f: Fixture;
  /** The desktop device: the user. */
  readonly user: Client;
  /** The same desktop token, marked as acting for the agent `claude`. */
  readonly agent: Client;
  /** The same desktop token, marked as acting for another agent, `helper`. */
  readonly helper: Client;
  /** A phone device: also the user. */
  readonly phone: Client;
  /** A second desktop, `loft`: also the user, recorded as another device. */
  readonly desk2: Client;
  /** The second desktop's token marked for `claude`: the same agent name, on another device. */
  readonly agentOnDesk2: Client;
  /** A call with no token and only the headers given. */
  raw(method: string, url: string, headers?: Readonly<Record<string, string>>, body?: unknown): Promise<Reply>;
}

export function createHarness(
  options: { config?: Partial<ServerConfig>; routes?: readonly RouteDef[]; logStream?: { write(line: string): void } } = {},
): Harness {
  const f = buildFixture();
  const app = buildApp({
    db: f.db,
    config: { logLevel: 'silent', ...options.config },
    ...(options.routes ? { routes: options.routes } : {}),
    ...(options.logStream ? { logStream: options.logStream } : {}),
  });

  const raw: Harness['raw'] = async (method, url, headers = { host: HOST }, body) => {
    const response = await app.inject({
      method: method as 'GET',
      url,
      headers,
      ...(body === undefined ? {} : { payload: body as object }),
    });
    const text = response.body;
    let parsed: unknown = text;
    try {
      parsed = text === '' ? null : JSON.parse(text);
    } catch {
      // Not JSON: leave the text as it is.
    }
    return { status: response.statusCode, body: parsed, headers: response.headers };
  };

  const client = (created: { device: Device; token: string }, agent?: string): Client => {
    const { device, token } = created;
    const call: Client['call'] = async <T>(method: string, url: string, callOptions: CallOptions = {}) => {
      const headers: Record<string, string> = {
        host: HOST,
        authorization: `Bearer ${token}`,
        ...(agent === undefined ? {} : { 'x-atlas-agent': agent }),
        ...callOptions.headers,
      };
      if (callOptions.batch !== undefined) headers['x-atlas-batch'] = callOptions.batch;
      return (await raw(method, url, headers, callOptions.body)) as Reply<T>;
    };
    const ok: Client['ok'] = async <T>(method: string, url: string, callOptions: CallOptions = {}) => {
      const reply = await call<T>(method, url, callOptions);
      if (reply.status !== 200) {
        throw new Error(`${method} ${url} answered ${reply.status}: ${JSON.stringify(reply.body)}`);
      }
      return reply.body;
    };
    return { device, token, call, ok };
  };

  const desktop = createDevice(f.db, SYSTEM, { name: 'laptop', kind: 'desktop' });
  const phone = createDevice(f.db, SYSTEM, { name: 'pocket', kind: 'phone' });
  const second = createDevice(f.db, SYSTEM, { name: 'loft', kind: 'desktop' });
  return {
    app,
    db: f.db,
    f,
    user: client(desktop),
    agent: client(desktop, 'claude'),
    helper: client(desktop, 'helper'),
    phone: client(phone),
    desk2: client(second),
    agentOnDesk2: client(second, 'claude'),
    raw,
  };
}

/** The error code of a reply, or null when it is not an error body. */
export function errorCode(reply: Reply): string | null {
  const body = reply.body;
  if (typeof body !== 'object' || body === null || !('error' in body)) return null;
  const error = (body as { error: { code?: unknown } }).error;
  return typeof error.code === 'string' ? error.code : null;
}
