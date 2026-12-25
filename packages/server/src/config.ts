import { isTimeZone } from '@atlas/core';
import { z } from 'zod';

/**
 * Server settings, read from the environment. Everything has a default that
 * is safe on one machine: loopback only, CORS off.
 */

const list = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ''),
  );

const envSchema = z.object({
  /** Address to listen on. Anything but loopback exposes the API to the network. */
  ATLAS_HOST: z.string().min(1).default('127.0.0.1'),
  ATLAS_PORT: z.coerce.number().int().min(0).max(65535).default(4317),
  /** Database file. `data/` is ignored by git. */
  ATLAS_DB: z.string().min(1).default('data/atlas.db'),
  /** Extra `Host` names to accept, for example the public name a reverse proxy forwards. */
  ATLAS_ALLOWED_HOSTS: list,
  /** Origins a browser client may call from, for example `https://atlas.example.com`. Empty turns CORS off. */
  ATLAS_CORS_ORIGINS: list,
  /** Largest request body, in bytes. */
  ATLAS_BODY_LIMIT: z.coerce.number().int().min(1024).max(64 * 1024 * 1024).default(1024 * 1024),
  ATLAS_LOG_LEVEL: z.enum(['silent', 'error', 'warn', 'info', 'debug']).default('warn'),
  /**
   * Set to 1 when the server sits behind a proxy that sets `CF-Connecting-IP` (Cloudflare's), so that rate limits on
   * failed sign-ins count the client's address. It must stay off when the server can be reached directly: a client
   * could then forge the header.
   */
  ATLAS_BEHIND_TUNNEL: z
    .enum(['', '0', '1', 'false', 'true'])
    .default('')
    .transform((value) => value === '1' || value === 'true'),
  /** IANA zone "today" is counted in while the `timezone` setting is unset. Empty means the machine's zone. */
  ATLAS_TIMEZONE: z
    .string()
    .default('')
    .refine((value) => value === '' || isTimeZone(value), 'Must be an IANA time zone, for example America/Sao_Paulo.'),
});

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly dbPath: string;
  readonly allowedHosts: readonly string[];
  readonly corsOrigins: readonly string[];
  readonly bodyLimit: number;
  readonly logLevel: 'silent' | 'error' | 'warn' | 'info' | 'debug';
  /** The default time zone, or null for the machine's. */
  readonly timeZone: string | null;
  /** How often the event stream looks for changes made by another process. */
  readonly streamPollMs: number;
  /** Whether `CF-Connecting-IP` names the client (the server is behind a proxy that sets it). */
  readonly behindTunnel: boolean;
  /** Requests that fail authentication in one minute, from everyone together, before the rest are answered 429. */
  readonly authFailuresPerMinute: number;
  /** The same for one client address. */
  readonly authFailuresPerClientPerMinute: number;
  /** Client addresses whose failures are counted one by one; the rest share a count. */
  readonly authFailureClients: number;
  /** Requests one device may make per second, on average, over HTTP. */
  readonly deviceRequestsPerSecond: number;
  /** Requests one device may make at once before the rate applies. */
  readonly deviceRequestBurst: number;
  /** Event streams one device may hold open; a new one ends the oldest beyond this. */
  readonly streamsPerDevice: number;
  /** A connection that carries nothing for this long is closed. Streams and sockets send their own heartbeats. */
  readonly connectionTimeoutMs: number;
  /** A new connection that has sent nothing at all by then is closed. A real client sends its request at once. */
  readonly firstByteTimeoutMs: number;
  /** The longest a request's headers may take to arrive, once it has begun. */
  readonly headersTimeoutMs: number;
  /** The longest a request may take to arrive in full. */
  readonly requestTimeoutMs: number;
  /** How long a connection may wait between two requests. */
  readonly keepAliveTimeoutMs: number;
  /**
   * Connections open at once, of every kind. More are closed as they arrive, so this is a backstop for memory and is
   * set far above what silent connections can add up to before `firstByteTimeoutMs` clears them.
   */
  readonly maxConnections: number;
}

export const defaultConfig: ServerConfig = {
  host: '127.0.0.1',
  port: 4317,
  dbPath: 'data/atlas.db',
  allowedHosts: [],
  corsOrigins: [],
  bodyLimit: 1024 * 1024,
  logLevel: 'warn',
  timeZone: null,
  streamPollMs: 1000,
  behindTunnel: false,
  authFailuresPerMinute: 300,
  authFailuresPerClientPerMinute: 30,
  authFailureClients: 4096,
  // As the sync socket allows a connection: far above what a person, an agent, or a catch-up asks for.
  deviceRequestsPerSecond: 100,
  deviceRequestBurst: 2000,
  streamsPerDevice: 8,
  connectionTimeoutMs: 60_000,
  firstByteTimeoutMs: 5_000,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  keepAliveTimeoutMs: 10_000,
  maxConnections: 4096,
};

/** Reads the configuration from environment variables. Throws a readable error on a bad value. */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): ServerConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) throw new Error(`Bad server configuration:\n${z.prettifyError(parsed.error)}`);
  return {
    ...defaultConfig,
    host: parsed.data.ATLAS_HOST,
    port: parsed.data.ATLAS_PORT,
    dbPath: parsed.data.ATLAS_DB,
    allowedHosts: parsed.data.ATLAS_ALLOWED_HOSTS.map((host) => host.toLowerCase()),
    corsOrigins: parsed.data.ATLAS_CORS_ORIGINS,
    bodyLimit: parsed.data.ATLAS_BODY_LIMIT,
    logLevel: parsed.data.ATLAS_LOG_LEVEL,
    behindTunnel: parsed.data.ATLAS_BEHIND_TUNNEL,
    timeZone: parsed.data.ATLAS_TIMEZONE === '' ? null : parsed.data.ATLAS_TIMEZONE,
  };
}
