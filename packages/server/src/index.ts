/**
 * @atlas/server: the HTTP API over @atlas/core. `buildApp` returns a Fastify
 * instance for a database handle; `serve` opens the database and listens.
 * `SyncHub` is the server side of `GET /sync` without a socket, and
 * `connectMemory` attaches an in-memory device to it, for tests.
 */

export { buildApp, type AppOptions } from './app.js';
export { defaultConfig, loadConfig, type ServerConfig } from './config.js';
export { HttpError, statusForRule, type ErrorBody, type HttpErrorCode } from './errors.js';
export { buildOpenApi } from './openapi.js';
export { routes, type HttpMethod, type RouteContext, type RouteDef } from './routes/index.js';
export { openConfiguredDatabase, serve, type RunningServer } from './serve.js';
export { runCli, type CliIo, type CliResult } from './cli-main.js';
export {
  SyncHub,
  CLOSE,
  RESULT_CODES,
  type ConnectionState,
  type SyncConnection,
  type SyncHubOptions,
  type SyncTransport,
  type SyncUpgrade,
} from './sync/hub.js';
export { connectMemory, type MemoryClient, type MemoryConnectOptions } from './sync/memory.js';
