import type { IncomingHttpHeaders } from 'node:http';
import { agentNameSchema, type Device } from '@atlas/core';
import type { ServerConfig } from './config.js';
import { HttpError } from './errors.js';

/**
 * Checks made on every request before anything else: the `Host` header, the
 * `Origin` header, and the bearer token's shape. None of them touches data.
 */

const LOOPBACK_NAMES = ['127.0.0.1', 'localhost', '::1'];

export function isLoopback(host: string): boolean {
  return LOOPBACK_NAMES.includes(host.toLowerCase()) || host.startsWith('127.');
}

/** The name part of a `Host` header: no port, no brackets, lowercase. */
export function hostName(header: string): string {
  const value = header.trim().toLowerCase();
  if (value.startsWith('[')) return value.slice(1, value.indexOf(']') === -1 ? undefined : value.indexOf(']'));
  const colon = value.lastIndexOf(':');
  return colon === -1 ? value : value.slice(0, colon);
}

/**
 * Refuses a request whose `Host` is not a name this server answers to. Bound
 * to loopback, that is the loopback names plus `ATLAS_ALLOWED_HOSTS`; this is
 * what stops a web page from reaching the API through a DNS name it points at
 * 127.0.0.1 (DNS rebinding). Bound to anything else, only the names in
 * `ATLAS_ALLOWED_HOSTS` are answered, and the server does not start without
 * any (`assertHostsConfigured`).
 */
export function checkHost(config: ServerConfig, header: string | undefined): void {
  const loopback = isLoopback(config.host);
  const name = header === undefined ? '' : hostName(header);
  const allowed = [...(loopback ? LOOPBACK_NAMES : []), ...config.allowedHosts];
  if (name === '' || !allowed.includes(name)) {
    throw new HttpError(403, 'bad_host', 'This server does not answer to that Host.');
  }
}

/**
 * Refuses a configuration that would answer to any `Host`: an address other
 * than loopback with no names listed. There is no setting that turns this
 * off; a server reached by its address on a home network lists that address.
 */
export function assertHostsConfigured(config: ServerConfig): void {
  if (isLoopback(config.host) || config.allowedHosts.length > 0) return;
  throw new Error(
    `Atlas will not listen on ${config.host} without ATLAS_ALLOWED_HOSTS. Set ATLAS_ALLOWED_HOSTS to the names or addresses ` +
      'clients reach this server by, separated by commas (for example ATLAS_ALLOWED_HOSTS=atlas.example.com), or listen on 127.0.0.1.',
  );
}

export interface CorsDecision {
  /** Headers to add to the response. Empty when the request is not cross-origin. */
  readonly headers: Readonly<Record<string, string>>;
  /** The request is a preflight and should be answered now, with no body. */
  readonly preflight: boolean;
}

/**
 * CORS is off unless `ATLAS_CORS_ORIGINS` lists origins. A browser request
 * from an origin that is not listed is refused outright, so a page cannot
 * even send a blind write. Requests with no `Origin` (curl, the apps, agents)
 * are not cross-origin and pass.
 */
export function checkOrigin(config: ServerConfig, method: string, headers: IncomingHttpHeaders): CorsDecision {
  const origin = headers.origin;
  if (origin === undefined) return { headers: {}, preflight: false };
  if (!config.corsOrigins.includes(origin)) {
    throw new HttpError(403, 'bad_origin', 'Requests from this origin are not allowed.');
  }
  return {
    headers: {
      'access-control-allow-origin': origin,
      vary: 'Origin',
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE',
      'access-control-allow-headers': 'Authorization, Content-Type, X-Atlas-Batch, X-Atlas-Agent, Last-Event-ID',
      'access-control-max-age': '600',
    },
    preflight: method === 'OPTIONS' && headers['access-control-request-method'] !== undefined,
  };
}

/** The token from `Authorization: Bearer <token>`, or null when the header is missing or malformed. */
export function bearerToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  const match = /^Bearer ([A-Za-z0-9_-]{1,512})$/.exec(header.trim());
  return match?.[1] ?? null;
}

/** The request header the desktop sends on a request it makes for an agent. */
export const AGENT_HEADER = 'x-atlas-agent';

/** Names no agent may take: `agent:user` and `agent:system` would read as the two actors that are not agents. */
const RESERVED_AGENT_NAMES = new Set(['user', 'system']);

/**
 * The agent a request is marked as acting for, or null when it is the
 * user's own. The mark can only take rights away: with it, the request acts
 * as `agent:<name>` and reads as an agent. Only a desktop may send it,
 * since the desktop is what hosts the agent tools; from a phone it is
 * refused rather than ignored, so a misconfigured client finds out.
 */
export function agentFor(device: Device, headers: IncomingHttpHeaders): string | null {
  const value = headers[AGENT_HEADER];
  if (value === undefined) return null;
  const parsed = agentNameSchema.safeParse(value);
  if (!parsed.success || RESERVED_AGENT_NAMES.has(parsed.data)) {
    throw new HttpError(
      400,
      'bad_request',
      'X-Atlas-Agent must be one agent name: 1 to 40 lowercase letters, digits, "-" and "_", starting with a letter or digit, and not "user" or "system".',
    );
  }
  if (device.kind !== 'desktop') {
    throw new HttpError(403, 'forbidden', 'Only the desktop may mark a request as made for an agent.');
  }
  return parsed.data;
}
