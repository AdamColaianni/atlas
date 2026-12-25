/**
 * @atlas/sync: the engine a device runs to keep its local copy in step with
 * the server (docs/sync-design.md). It uses nothing from Node: the database,
 * the transport, the clock, and the snapshot fetcher come from the host, so
 * it runs the same in the Linux sidecar and in the Android app's Worker. It
 * imports core by `@atlas/core/browser`, the entry with no Node in it.
 *
 * The screens do not need the engine: `@atlas/sync/client` is their side of
 * the facade alone.
 */

export {
  SyncClient,
  SyncClientError,
  DEFAULT_BACKOFF,
  DEFAULT_HEARTBEAT,
  HELD_CODES,
  RESTORE_CODES,
  type AccessAnswer,
  type BackoffOptions,
  type ChangeNotice,
  type HeartbeatOptions,
  type RunOptions,
  type SnapshotFetcher,
  type SnapshotLines,
  type SnapshotSignal,
  type SyncClientOptions,
  type SyncErrorInfo,
  type SyncState,
  type SyncStatus,
} from './client.js';
export {
  ProtocolError,
  parseServerFrame,
  type CloseInfo,
  type Connection,
  type ConnectionHandlers,
  type Transport,
} from './transport.js';
export {
  webSocketTransport,
  PROTOCOL_ERROR_CODE,
  type SocketEvent,
  type WebSocketLike,
  type WebSocketTransportOptions,
} from './websocket.js';
export { MemoryLink, MemoryTransport, type MemoryServerSide, type MemoryTransportOptions } from './memory.js';
export { systemClock, systemTimers, type TimerHandle, type Timers } from './timers.js';
export {
  reads,
  readNames,
  isReadName,
  runRead,
  type ReadContext,
  type ReadDefinition,
  type ReadInput,
  type ReadName,
  type ReadResult,
} from './reads.js';
// `FacadeClient`, `FacadeError`, and the message types are also `@atlas/sync/client`, which is all a browser bundle needs.
export {
  FacadeClient,
  FacadeError,
  HostCallError,
  facadeRequestSchema,
  hostCallSchemas,
  serveFacade,
  type HostAgentTools,
  type HostCallInput,
  type HostCallName,
  type HostCallResult,
  type HostConnection,
  type FacadeChannel,
  type FacadeErrorBody,
  type FacadeEvent,
  type FacadeHost,
  type FacadeHostOptions,
  type FacadeOutbound,
  type FacadeReply,
  type FacadeRequest,
  type FacadeRunOptions,
  type FacadeState,
} from './facade.js';
