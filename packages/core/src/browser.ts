/**
 * @atlas/core/browser: all of core that needs nothing from Node. The schema,
 * the event log, every operation, every read, the types, the zod schemas,
 * the constants, and the ids. It runs wherever a database handle can be had
 * (`setUpDatabase` takes one opened by any SQLite engine), so the Android
 * app's Worker runs core from here on SQLite compiled to WebAssembly, and
 * the screens' bundle takes its values and types from here.
 *
 * Not here, because they name `node:sqlite` and `node:crypto`: `openDatabase`
 * and the device token functions (`createDevice`, `classifyDeviceToken`,
 * `authenticateDevice`). Those are in `@atlas/core/node`, and `@atlas/core`
 * exports both. A test (`entries.test.ts`) fails if anything this file
 * reaches imports a `node:` module or names `process`, `Buffer`, or `require`.
 */

export * from './errors.js';
export * from './types.js';
export { ulid, isUlid } from './ids.js';
export { positionBetween, positionsAfter } from './position.js';
export { addDays, dateInTimeZone, isDateString, isTimeZone, monthBounds } from './dates.js';
export { RHYTHMS, RHYTHM_STEPS, isRhythm, type Rhythm } from './rhythm.js';
export { YEARLY } from './yearly.js';
export { effectiveTimeZone, fallbackTimeZone, type EffectiveTimeZone, type TimeZoneSource } from './clock.js';

export {
  setUpDatabase,
  closeDatabase,
  migrate,
  currentSchemaVersion,
  DO_NEXT_LIST_ID,
  type OpenOptions,
  type SetUpOptions,
} from './database.js';
export type { AtlasStatement, SqlParams, SqlRunResult, SqlValue } from './sqlite.js';
export { migrations, type Migration } from './schema.js';

// History
export {
  startBatch,
  getBatch,
  listBatches,
  listEvents,
  listEventsForNode,
  latestEventSeq,
  parseInput,
  startBatchInputSchema,
  listEventsInputSchema,
  PRIMARY_KEYS,
  isTableName,
  type AtlasDb,
  type StartBatchInput,
  type ListEventsInput,
  type TableName,
} from './events.js';
export { undoBatch, undoOperation, type UndoResult } from './undo.js';

// The registry of every operation a device can send, by name.
export {
  operations,
  operationNames,
  isOperationName,
  currentOperationName,
  runOperation,
  operationRefs,
  operationAccess,
  inputIdPaths,
  type OperationAccess,
  type OperationDefinition,
  type OperationRefs,
  type OperationName,
  type OperationInput,
  type OperationResult,
} from './operations.js';

// The conflict policy the server runs each operation a device sends through.
export { applyForSync, type SyncOutcome, type SyncResult } from './sync-policy.js';
export { typedTextOf, editedPlacesOf, type TypedText, type TextPlace } from './sync-text.js';
export type { Seen } from './sync-seen.js';

export * from './settings.js';
export * from './aliases.js';
export * from './attachments.js';
export * from './matching.js';
// Capture. The `...In` helpers the conflict policy runs inside its transaction stay internal.
export {
  captureThoughtInputSchema,
  captureThought,
  editThoughtInputSchema,
  editThought,
  resolveAsSameInputSchema,
  resolveAsSame,
  resolveAsPartInputSchema,
  resolveAsPart,
  resolveAsRelatedInputSchema,
  resolveAsRelated,
  newNodeTargetSchema,
  resolveAsNewInputSchema,
  resolveAsNew,
  thoughtIdInputSchema,
  trashThought,
  setThoughtPrivacyInputSchema,
  setThoughtPrivacy,
  returnThoughtToInbox,
  DONE_AGAIN_LABEL,
  POSSIBLE_DUPLICATE_LABEL,
  doAgainInputSchema,
  doAgain,
  type CaptureThoughtInput,
  type CaptureResult,
  type EditThoughtInput,
  type ResolveAsSameInput,
  type ResolveAsSameResult,
  type ResolveAsPartInput,
  type ResolveAsPartResult,
  type ResolveAsRelatedInput,
  type ResolveAsNodeResult,
  type NewNodeTarget,
  type ResolveAsNewInput,
  type ThoughtIdInput,
  type SetThoughtPrivacyInput,
  type DoAgainInput,
  type DoAgainResult,
} from './capture.js';
export {
  addStep,
  editStep,
  tickStep,
  reorderStep,
  removeStep,
  restoreStep,
  addStepInputSchema,
  editStepInputSchema,
  tickStepInputSchema,
  reorderStepInputSchema,
  stepIdInputSchema,
  type AddStepInput,
  type EditStepInput,
  type TickStepInput,
  type ReorderStepInput,
  type StepIdInput,
} from './steps.js';
export * from './doing.js';
export {
  windowInputSchema,
  anchorDateOf,
  setWindowInputSchema,
  setWindow,
  clearWindowInputSchema,
  clearWindow,
  setDeadlineInputSchema,
  setDeadline,
  clearDeadline,
  createPeriodInputSchema,
  createPeriod,
  editPeriodInputSchema,
  editPeriod,
  periodIdInputSchema,
  archivePeriod,
  restorePeriod,
  carryPeriodInputSchema,
  carryPeriod,
  slipDecisionSchema,
  resolveSlipInputSchema,
  resolveSlip,
  type WindowInput,
  type WindowWarning,
  type SetWindowResult,
  type SetWindowInput,
  type ClearWindowInput,
  type SetDeadlineInput,
  type CreatePeriodInput,
  type EditPeriodInput,
  type PeriodIdInput,
  type CarryPeriodInput,
  type CarryPeriodResult,
  type SlipDecision,
  type ResolveSlipInput,
  type ResolveSlipResult,
} from './time.js';
export {
  addLink,
  linkRelated,
  removeLink,
  addLinkInputSchema,
  linkRelatedInputSchema,
  removeLinkInputSchema,
  type AddLinkInput,
  type LinkRelatedInput,
  type RemoveLinkInput,
} from './links.js';
export * from './queries.js';
export {
  listChangesBetween,
  changesBetweenInputSchema,
  type ChangeRow,
  type ChangesBetween,
  type ChangesBetweenInput,
  type SlippedRow,
} from './changes.js';
export * from './warnings.js';
export {
  assertCanSee,
  assertCanSeeAll,
  assertCanSeeBatch,
  assertCanSeeContents,
  assertCanSeeLink,
  assertCanSeeList,
  assertCanSeeOperation,
  assertCanSeePeriodContents,
  assertCanSeeStep,
  assertCanSeeThought,
  canSeeList,
  filterVisibleBatches,
  filterVisibleEvents,
  listVisibleBatches,
  listVisibleEvents,
  listVisibleEventsForNode,
  type VisibilityRefs,
} from './privacy.js';
// Devices, without the token functions (`@atlas/core/node`).
export {
  createDeviceInputSchema,
  deviceNameSchema,
  LAST_SEEN_GRANULARITY_MS,
  noteDeviceHeard,
  takeLastSeen,
  listDeviceSummaries,
  listDeviceSummariesInputSchema,
  listDevices,
  revokeDevice,
  revokeDeviceInputSchema,
  type CreateDeviceInput,
  type CreatedDevice,
  type DeviceSummary,
  type DeviceTokenStatus,
  type ListDeviceSummariesInput,
  type RevokeDeviceInput,
} from './device-list.js';
export {
  GENERAL_TOPIC_TITLE,
  promoteTopicInputSchema,
  promoteTopic,
  demoteAreaInputSchema,
  demoteArea,
  type PromoteTopicInput,
  type PromoteTopicResult,
  type DemoteAreaInput,
  type DemoteAreaResult,
} from './levels.js';

// Tree. The `...In` variants take an open transaction and stay internal.
export {
  STARTER_TOPICS,
  createArea,
  createTopic,
  createItem,
  renameNode,
  editNode,
  setAreaState,
  setProject,
  moveNode,
  reorderNode,
  changeItemType,
  promoteItem,
  demoteTopic,
  mergeNodes,
  archiveNode,
  restoreNode,
  trashNode,
  emptyTrash,
  createAreaInputSchema,
  createTopicInputSchema,
  createItemInputSchema,
  renameNodeInputSchema,
  editNodeInputSchema,
  setAreaStateInputSchema,
  setProjectInputSchema,
  moveNodeInputSchema,
  reorderNodeInputSchema,
  changeItemTypeInputSchema,
  promoteItemInputSchema,
  demoteTopicInputSchema,
  mergeNodesInputSchema,
  nodeIdInputSchema,
  restoreNodeInputSchema,
  type CreateAreaInput,
  type CreateTopicInput,
  type CreateItemInput,
  type RenameNodeInput,
  type EditNodeInput,
  type SetAreaStateInput,
  type SetProjectInput,
  type MoveNodeInput,
  type ReorderNodeInput,
  type ChangeItemTypeInput,
  type PromoteItemInput,
  type DemoteTopicInput,
  type MergeNodesInput,
  type NodeIdInput,
  type RestoreNodeInput,
  emptyTrashInputSchema,
  type EmptyTrashInput,
  type EmptyTrashResult,
} from './tree.js';

// Lists
export {
  PULLED_FORWARD,
  createList,
  renameList,
  pinList,
  archiveList,
  restoreList,
  addListEntry,
  removeListEntry,
  reorderListEntry,
  addToDoNext,
  removeFromDoNext,
  createListInputSchema,
  renameListInputSchema,
  pinListInputSchema,
  listIdInputSchema,
  addListEntryInputSchema,
  listEntryInputSchema,
  reorderListEntryInputSchema,
  addToDoNextInputSchema,
  removeFromDoNextInputSchema,
  type CreateListInput,
  type RenameListInput,
  type PinListInput,
  type ListIdInput,
  type AddListEntryInput,
  type ListEntryInput,
  type ReorderListEntryInput,
  type AddToDoNextInput,
  type RemoveFromDoNextInput,
} from './lists.js';

// Scrub: removing a thought's text from the rows and the log. User only.
export {
  SCRUBBED_MARK,
  ERASED_NOTICE,
  KEPT_NOTICE,
  findScrubTargets,
  holdsErased,
  scrubThought,
  scrubTargetRef,
  findScrubTargetsInputSchema,
  scrubThoughtInputSchema,
  scrubTargetSchema,
  type FindScrubTargetsInput,
  type ScrubThoughtInput,
  type ScrubResult,
  type ScrubTarget,
  type ScrubTargetKind,
  type ScrubTargetRef,
  type ScrubSkipReason,
} from './scrub.js';

// Sync: the wire protocol, and the replica functions a device's copy runs.
export * from './sync/protocol.js';
export { RecordRefusedError, ReplicaDivergedError, SnapshotBehindError, isReplicaDivergedError } from './sync/errors.js';
export {
  isLeftOut,
  meetDevice,
  noLongerLeftOut,
  noticeServerBehind,
  openRestore,
  recordAfter,
  restoreStatus,
  serverGate,
  takeRecord,
  type DeviceStanding,
  type Restore,
  type RestoreDevice,
  type ServerGate,
} from './sync/restore.js';
export {
  applyServerEvents,
  rebase,
  runLocalOperation,
  prepareDeviceCopy,
  pairDeviceCopy,
  PLACEHOLDER_DEVICE_NAME,
  REPLAY_FAULT,
  REPLICA_TOKEN_HASH,
  STALE_AFTER_SCRUB,
  type ChangedEntity,
  type CommitInput,
  type LocalFailure,
  type LocalOperationInput,
  type RebaseInput,
  type ReplicaResult,
} from './sync/replica.js';
export {
  exportSnapshot,
  importSnapshot,
  SNAPSHOT_TABLES,
  snapshotLineSchema,
  snapshotHeaderSchema,
  type ImportOptions,
  type ImportResult,
  type SnapshotHeader,
  type SnapshotLine,
} from './sync/snapshot.js';
export {
  getDeviceId,
  setDeviceId,
  getLastSeq,
  getServerId,
  setServerId,
  getServerTimeZone,
  setServerTimeZone,
  listPending,
  getPending,
  markPendingSent,
  countPendingRefusal,
  holdPending,
  releaseHeldPending,
  findSyncOp,
  recordSyncOp,
  listKeptOperations,
  forgetKeptOperation,
  forgetKeptOperationInputSchema,
  wireEventsAfter,
  commitMessagesAfter,
  eventSeqBefore,
  eventServerTime,
  eventIdAt,
  newestConfirmedEvent,
  snapshotWanted,
  sentAs,
  findLogGaps,
  DEVICE_TOKEN_PREFIX,
  syncOpRecordSchema,
  type PendingOperation,
  type KeptOperation,
  type ForgetKeptOperationInput,
  type SyncOpRecord,
  type SyncOpRecordInput,
} from './sync/state.js';
export {
  listDropped,
  listDroppedInputSchema,
  recordDroppedOperation,
  recordDroppedInputSchema,
  type DroppedChange,
  type DroppedTarget,
  type DroppedTargetKind,
  type ListDroppedInput,
  type ListDroppedOptions,
  type RecordDroppedInput,
} from './sync/dropped.js';
export { PENDING_SEQ_BASE, isPurgeOwed, purgeFreedText } from './events.js';
