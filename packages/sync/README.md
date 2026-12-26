# @atlas/sync

The engine a device runs to keep its local copy in step with the server: the queue of changes made here, the WebSocket, catch-up, rebase, and change notices for the screens. The design is in [docs/sync-design.md](../../docs/sync-design.md); what sync does for the user is in [docs/sync.md](../../docs/sync.md).

It runs in two places: a Node process beside the Linux app, and a Worker inside the Android app's hidden webview with SQLite compiled to WebAssembly. So it uses nothing from Node. The database handle, the transport, the clock, the timers, and the snapshot fetcher are all passed in by the host. Its only runtime dependencies are `@atlas/core` and `zod`, and it imports core only through `@atlas/core/browser`, the entry with no Node in it. The build compiles the source without Node's types, and a test fails if a source file imports a `node:` module in any form (including a bare `import 'node:x'` and `require`) or names `process`, `Buffer`, `setImmediate`, or `require`.

Every change to data still happens inside core: the engine calls `runLocalOperation`, `rebase`, and `importSnapshot`, and writes nothing itself.

## Start it

```ts
import { openDatabase } from '@atlas/core/node'; // in the Worker: setUpDatabase from '@atlas/core/browser', on a WebAssembly handle
import { SyncClient, webSocketTransport } from '@atlas/sync';

const db = openDatabase('data/copy.db');
const sync = new SyncClient({
  db,
  transport: webSocketTransport({
    create: () => new WebSocket('wss://atlas.example.com/sync', { headers: { Authorization: `Bearer ${token}` } }),
  }),
  fetchSnapshot: async () => fetchSnapshotLines(), // the lines of GET /sync/snapshot
});
sync.start();

const { thought } = sync.run('captureThought', { text: 'sand the oars' });
```

| Option | Meaning |
|---|---|
| `db` | The local copy, already set up by `openDatabase` or `setUpDatabase`. A new, empty database is fine: it takes its first snapshot on its first connection. |
| `transport` | How to reach `GET /sync`. See Transports below. |
| `fetchSnapshot` | Fetches `GET /sync/snapshot`. Returns the lines as an array, or an async iterable of them; each line is a parsed object or its JSON text (a chunk with several lines is split). The host authenticates it as it does the socket. |
| `clock` | The time each operation is made at. Default: the system clock. |
| `timers` | `{ set(fn, ms), clear(handle), time() }`. Default: `globalThis.setTimeout`, `clearTimeout`, and `Date.now`. |
| `random` | A number in [0, 1) for the backoff's jitter. Default: `Math.random`. |
| `checkAccess` | Optional. Makes an authenticated `GET /me` and resolves `{ status, code?, retryAfterSeconds? }`, where `code` is `error.code` of the JSON body when there is one. Called after a socket failed to open, since the server refuses a socket before the upgrade and a WebSocket cannot read why: on 401 with code `unauthorized` (Atlas's own answer) the engine stops as `signed-out`; a 401 without that code came from something else, such as a proxy, and is treated as any failed connection; on 429 it waits at least `Retry-After` (five minutes at most), never less than its backoff. Without it a device with a wrong or revoked token keeps retrying. |
| `backoff` | `{ initialMs, maxMs, factor }`. Default 1 s, 60 s, 2. |
| `heartbeat` | `{ intervalMs, timeoutMs, staleMs }`. Default: a `ping` every 25 s; a connection silent for 60 s is dropped; on `online()`, one silent for more than 5 s is replaced. |
| `serverId` | The server this copy belongs to, such as its URL. The first `welcome` records it in `sync_state`; a later connection with another `serverId` stops with `error`, code `wrong_server`. |
| `snapshotTimeoutMs` | How long a snapshot fetch may take before it is aborted and tried again. Default 120 s. |
| `haltRetryMs` | After `needs-update` or `error`, the engine tries again on its own after between half and all of this. Default 10 minutes. |
| `stableMs` | How long a connection must stay live before the copy counts as stable (see Faults). Default 30 s. |
| `maxMessageBytes` | The largest `op` message sent. A larger operation is held back. Default 1 MiB, the hub's limit. |
| `maxFaults` | Faults in a row before the engine changes course (see Faults). Default 3. |
| `onError` | Hears errors thrown by `subscribe` and `onChange` listeners. Without it they are kept as `lastError`, code `listener`. Either way they never reach the caller of `run`. |

## Running operations

`run(name, input, options?)` runs a registry operation (`operations` in core) on the local copy and queues it, and returns its result at once, as core does. It makes the operation id (a ULID) unless `options.opId` gives one, and takes the time from the clock. An `opId` already used on this copy is refused with `SyncClientError` code `duplicate_operation`. Once the operation is stored, `run` throws nothing more: a socket that fails while sending it is dropped and made again, and a listener that throws is reported as above. When the connection is live the operation is sent straight away; otherwise it waits in the queue (`sync_pending`) for the next catch-up. A refusal by core is thrown as a `RuleError`, and nothing is queued.

Each queued operation is stored with its base: the last server `seq` this copy had applied when the operation was made. It goes to the server in the `op` message, the same on every resend, and tells the server what the device had seen ([docs/sync-operations.md](../../docs/sync-operations.md), "Rules that use the device's base").

`options.agent` names the agent an operation is made for (`claude` makes the actor `agent:claude`). Only a desktop runs operations for an agent; on any other device, and on any device before its first sync (when its kind is not yet known here), `run` refuses with `forbidden`. `options.batchId` ties the operation to a batch.

A copy prepared with core's `prepareDeviceCopy(db, token)` knows its device id and runs operations before it has ever connected; they wait in the queue and survive the first snapshot. A copy that was neither prepared nor ever welcomed has no device id, so `run` refuses with `SyncClientError` code `not_synced`.

## The connection

1. **Connect.** The engine opens a connection and sends `hello` with the protocol, its schema version, and the last `seq` it applied.
2. **Welcome.** It checks the server (`serverId`), stores the device id and the server's time zone (the copy's fallback while the `timezone` setting is unset). A copy that has never synced takes a snapshot at once; one that stands past the server stops (`ahead_of_server`) and takes none; see "A server behind the copy".
3. **Catch-up.** Each `commit` goes through core's `rebase`. Operations made meanwhile are queued, not sent.
4. **Caught up.** The `seq` in `caught-up` must be the copy's own last `seq`; otherwise the connection is dropped as a protocol fault. The whole queue is sent, in order. Then the copy is live: each new operation is sent as it is made, each `commit` goes through `rebase`, and each `result` that answers its operation takes it off the queue (a dropped or duplicate one has no events, so the `result` is what removes it). See Results for the answers that do not.
5. **Last-heard times.** After the queue the engine sends `last-seen-wanted`, once per connection. A server that knows it answers with `last-seen`, and sends more as the times move. Core's `takeLastSeen` writes them into the copy's device rows, with no event and nothing queued. A list that is malformed or too long, or one that cannot be written, is ignored and the connection goes on. From a server that does not know the question nothing comes, and the copy keeps the times of its last snapshot.

Messages are handled strictly in the order they arrive, one at a time. Each operation is sent at most once per connection; after a reconnect the whole queue is sent again, and the server answers repeats from its record. A message that fails its schema is never applied: the engine drops the connection and reconnects.

**Reconnecting.** A lost connection is tried again after an exponential backoff with jitter (the wait is between half and all of `initialMs × factor^attempt`, capped at `maxMs`). The backoff starts again from its first wait only once the copy is live and stable: a `commit` applied while live, a `pong` after catch-up, or `stableMs` live. A `welcome` alone does not reset it, so a server that welcomes and then closes is not hammered. The host can call `online()` to try at once (and replace a connection silent for more than `staleMs`) and `offline()` to drop a connection it knows is dead. `stop()` cancels every timer, abandons a snapshot on its way, and closes the connection; `start()` begins again.

**Refusals.** `upgrade-needed` and `protocol` stop the retrying (status `needs-update`); `unauthorized` and `revoked` stop it too (status `signed-out`). In both cases the copy and its queue are kept and `run` keeps working offline. `start()` tries again at once. `needs-update` and `error` also try again on their own after `haltRetryMs` (with jitter), in case the server was updated or the fault has passed; `signed-out` waits for the host, since only a new token helps.

**Snapshots.** A copy that never synced, a `resnapshot` from the server, or a `rebase` that throws `ReplicaDivergedError` leads to a new snapshot through `fetchSnapshot`, loaded by `importSnapshot`, which keeps the queue and runs it again on top. The first sync fetches at once; any later snapshot waits out the backoff first. Operations the server answered in the message that could not be applied (and those core names in the error, for a dropped scrub) are passed to `importSnapshot` as `answered`, so they leave the queue instead of running twice. Then the engine connects with the snapshot's `seq`. If another snapshot is needed before the copy has been stable since the last one, the engine stops with status `error` and code `snapshot_loop` rather than fetch forever.

`fetchSnapshot` gets `{ signal }`, which is aborted when the engine gives up on the fetch: after `snapshotTimeoutMs`, or on `stop()`. A fetch that fails or times out is tried again after the backoff. A snapshot from an earlier run (`stop` then `start`) is thrown away when it arrives. Text chunks from an async iterable may split a line anywhere; the engine joins them.

## Results

| `result` | What the engine does |
|---|---|
| `applied`, `redirected`, `duplicate` | Answered: off the queue. |
| `dropped` with a `RuleError` code or `merged` | Answered: off the queue. When the user would notice (the change was shown as made and what it asked for is not so on the server), core keeps a row the screens read with `listDropped`; see "Dropped changes" in the design. A `duplicate` whose `recorded` is `dropped` counts the same. |
| `dropped` with `scrubbed` | Answered: off the queue. The operation was a stale edit of a place a scrub erased, so its text is kept nowhere, and the database is told to overwrite the pages it freed. It is not reported as an error. |
| `dropped` with `malformed`, `internal`, or `forbidden` | Answered, since the server kept the name and input in its record (the user reads them with `atlas kept list` or `GET /sync/kept`); also the last error, code `dropped:<code>`. |
| `dropped` with `conflict_id` | Not answered: the id belongs to another device or actor. The connection is dropped and the operation is sent again on the next one, up to `CONFLICT_CONNECTIONS` (3) connections in all. Then it is held: kept queued, not sent, listed as failing, the last error, and counted in the state's `held`. The hold is stored in the copy, so a restart or `start()` does not send it again. `retryHeld()` releases every held operation for another try and returns how many there were. |
| Any other outcome or code | Not answered. Kept queued; the connection is dropped and made again after the backoff. After `maxFaults` such answers for the same operation, it is held back until the next `start()`. |

A close with 1011 (a passing fault at the server) is an ordinary drop: the queue is kept and sent again after the backoff. A close with 1009 (a message too large) blames the operation at the head of those awaiting an answer; after two in a row for the same one, it is held back (code `too_big`) so the rest of the queue goes. An operation larger than `maxMessageBytes` is held the same way before it is sent.

## Faults

A message the engine cannot handle (out of turn, a wrong `caught-up` seq, an error from core that is not a divergence) drops the connection and tries again after the backoff. After `maxFaults` in a row with no stable stretch between, the copy is replaced by a snapshot; if a snapshot was already taken in that stretch, the engine stops with `error`. A snapshot that arrives and will not import is tried again; after `maxFaults` in a row, the engine stops with `error`, code `snapshot_failed`.

## State and change notices

`getState()` returns `{ status, pending, lastError, held }`. `status` is one of `offline`, `connecting`, `catching-up`, `live`, `needs-update`, `signed-out`, or `error`; `pending` counts the operations the server has not answered; `lastError` is `{ code, message }` or null; `held` counts the queued operations held back from the server: those held for this run (too large, or answered wrongly too often), which `start()` tries again, and those held under `conflict_id`, which wait for `retryHeld()`. `subscribe(listener)` is called on every change of state. These are for a small mark at most: sync is meant to stay invisible, and nothing here is a queue to show.

`onChange(listener)` is called after every local operation, every rebase, and every snapshot, and when the devices' last-heard times moved, with a `ChangeNotice`:

| Field | Meaning |
|---|---|
| `source` | `local`, `server`, or `snapshot`. |
| `changed` | The rows that changed, as `{ entity, entityId }`, each once. The screens read only these again. |
| `everything` | Read everything again: after a snapshot, after a scrub or an emptied trash (here or from the server), which rewrite stored history, and when one operation changed more than 5000 rows. |
| `failing` | Every queued operation that core now refuses on this copy, with its code and message. A queued edit of a place that a scrub since applied here erased is among them, with code `scrubbed`: the copy does not run it again, so the text does not come back while the server's answer is on its way. Its optimistic result is already gone from the rows. It stays queued for the server to settle; the engine never retries or drops it itself. One that failed for a reason other than a rule (a code that is not a `RuleError` code) is also kept as the last error, code `replay_fault`. |
| `answered` | Operation ids the server answered in this change. |
| `fastPath` | True when the server's events were exactly this device's own and were only renumbered; `changed` is then empty. |
| `lastSeen` | `true` when this is no change: only when the server last heard from the devices is new, and only `listDevices` reads differently. Left out otherwise. |

Everything the engine needs survives a restart, because it is in the database (`sync_pending`, `sync_state`). An engine made on an existing copy with a queue resumes where the last one stopped.

## Transports

A transport has one method, `connect(handlers)`, returning `{ send(message), close() }`. The handlers hear `open`, `message` (a server message already checked against core's `serverMessageSchema`), `invalid` (a frame that failed it), `close`, and `error`. No handler is called during `connect` or `send`, and nothing is delivered after `close`.

- `webSocketTransport({ create })` works over anything shaped like the standard `WebSocket` (`readyState`, `send`, `close`, `addEventListener`). The host makes the socket, because only the host can put the device token on the opening request. Node's global `WebSocket` fits as it is; Tauri's WebSocket plugin needs a small wrapper.
- `MemoryTransport` is for tests: each connection is a `MemoryLink`, and the test opens it, delivers each queued message in either direction, and drops it when it likes. Messages cross as JSON text.

## The facade for the screens

The screens reach the copy asynchronously in both apps (a WebSocket on localhost on Linux, messages through the hidden page on Android). The facade defines that once, as plain serialisable messages:

- Requests: `{ kind: 'run', id, name, input, batchId?, opId? }`, `{ kind: 'read', id, name, input }`, `{ kind: 'state', id }`, `{ kind: 'retryHeld', id }`, `{ kind: 'host', id, name, input? }` (see "Host calls" below).
- Replies: `{ kind: 'reply', id, ok: true, value }` or `{ kind: 'reply', id, ok: false, error: { code, message, details? } }`.
- Events: `{ kind: 'state', state }` and `{ kind: 'change', notice }`.

`serveFacade({ engine, db, viewer, agent?, post, clock? })` answers requests on the copy's side; `new FacadeClient(channel)` sends them from the screens' side over a `{ post, onMessage }` channel, with `run`, `read`, `state`, `retryHeld`, `onState`, and `onChange`. `run` and `read` are typed by name: an unknown name or a wrong input fails the typecheck. `runByName` and `readByName` take the name as a plain string and return `unknown`, for a caller that holds names in a table; the copy checks the name and the input either way. The screens import this side from `@atlas/sync/client` (`FacadeClient`, `FacadeError`, the message types, and the read and operation name types), which imports nothing but `zod` at run time. Refusals arrive as a `FacadeError` with the rule's code. A `run` with an `opId` is safe to retry: the host answers a repeat with the first outcome, runs it again when that was `internal` (a commit that failed, say), and one that ran and that it no longer remembers is refused with `duplicate_operation`. After `close()`, every request is refused with code `closed`.

An agent host (`viewer: 'agent'`) tells the agent no more than the HTTP API would: each change notice says only "read everything again", with no row ids; its `failing` lists only the agent's own operations; and the state's `lastError` carries its code without the message, which can name the user's operations. It hears nothing of last-heard times. It may not choose an operation id: a `run` with an `opId` is refused with `invalid_request`, since an id an agent chose could collide with one of the user's on purpose. And it may not ask for held operations to be tried again (`forbidden`).

**A server behind the copy.** When `welcome` says the server's log does not hold what the copy took from it (its `seq` is below the copy's, or `ahead` is set), the engine stops with the error `ahead_of_server` and removes nothing; it asks again after `restoreRetryMs` (30 seconds) and carries on if the server has its log back. It never takes a snapshot here, and no option makes it: a snapshot would remove what only the copy still holds. `hello` carries `last`, the newest event of the server's log the copy holds, for the server to compare. An operation resent by a copy that was given to another device carries `sentAs` (core's `sentAs`). See `docs/sync-design.md`, "Details of the implementation".

**A server being restored** (`docs/restore.md`). `welcome.restore` says what the device is to do. The status is `error` in each case, with a code from `RESTORE_CODES`, or `ahead_of_server` for `behind`:

| `restore` | Code | What the engine does |
|---|---|---|
| `giving` | `giving_record` | Keeps the connection and answers each `record-wanted` with the copy's confirmed events (core's `recordAfter`), never the queue. When the server closes it connects again and goes on as usual. |
| `waiting`, `behind` | `server_restoring`, `ahead_of_server` | Closes, and asks again every `restoreRetryMs`. The status does not change while it asks. |
| `disagree`, or `record-refused` | `server_disagrees` | The same, with everything kept. |

The queue is kept in all of them, and no snapshot is taken. A copy that belongs to another server (`wrong_server`) is stopped before it says `hello`. After a snapshot that could not be fetched, the engine says `hello` before it tries again, so a server that wants the copy's record can say so.

**Host calls.** Where the copy syncs to, and with which device token, is not data in the copy: the host of the copy holds it (the Linux sidecar in a file; the Android Worker in its own way). The screens ask the host through one more kind of request, `{ kind: 'host', id, name, input? }`, sent with `client.host(name, input)`. The names, their inputs, and their results are fixed in `facade-client.ts`, the same for every host. `getConnection`, `setServerUrl({ url })` (null or `''` clears it), and `replaceDeviceToken({ token })` each answer `{ serverUrl, tokenSet }`. `getAgentTools` answers `{ running, port }`, and `copyAgentToolsSecret` has the host put the desktop's local secret on the clipboard and answers `{ copied: true }`; a host with no agent tools refuses both with `unsupported`. The token goes one way: a screen sets one and learns whether one is set. The local secret does not reach a screen at all. `serveFacade` cuts every answer down to those fields before it posts it, whatever the host returned. A host answers them with the function it gives as `hostCalls: (name, input) => …` (the name is a known one and the input has passed its schema; it returns the result at once or later, or throws a `HostCallError(code, message)`). Without `hostCalls` every host call is refused with `unsupported`; an agent host refuses them all with `forbidden`; an input that is not the call's is refused with `invalid_input`, in words that do not repeat it. How the connection is doing is not a host call: it is the sync state. A host call may take as long as its host needs: the Linux sidecar asks the person, outside the page, before it answers `setServerUrl` (refusals `not_confirmed`, `confirmation_open`), and refuses a token while no address is set (`server_needed`).

`read(name, input)` calls one of core's read queries from a table written out by hand (`reads`: `listAreas`, `getAreaTree`, `getNode`, `getNodes`, `listByType`, `listTrash`, `listTrashedThoughts`, `search`, `searchPage`, `getWarnings`, `listInbox`, `getThought`, `findMatches`, `findInboxMatches`, `findScrubTargets`, `getDoNext`, `listSlipped`, `listWaiting`, `listOverdue`, `listRepeats`, `getTimeline`, `timelineFlags`, `listWindowAnchors`, `getDueDays`, `listPeriods`, `getList`, `listLists`, `listVisibleEvents`, `listVisibleEventsForNode`, `listVisibleBatches`, `getBatch`, `getSettings`, `listAliases`, `listRemovedSteps`, `listProjects`, `listChangesBetween`, `listDropped`, `listDevices`). Each entry has its own input schema. `listDropped` gives an agent host only that agent's own dropped changes on things it can read, and `listDevices` gives it only the device it acts through; neither ever holds a token or its hash. A dropped change writes no row a change notice names, so the screens read `listDropped` again on any notice whose `answered` is not empty. The reader is fixed by the host: `viewer: 'user'` for the app's screens, or `viewer: 'agent'` with the agent's name for an agent's tools, in which case every `run` is made for that agent too. A request cannot change it: a `viewer` beside the request is refused, and one inside an input is not one of the query's fields and is dropped.

## Tests

The tests run the engine against a server built from core's functions alone (`src/test/server.ts`: `applyForSync`, `recordSyncOp`, `findSyncOp`, `wireEventsAfter`, `toCommitMessages`, `exportSnapshot`), speaking the real wire messages over `MemoryTransport`, on a fake clock. `src/hub.test.ts` and `src/base.test.ts` run the engine against the real `SyncHub` from `packages/server`, which is a dev dependency used by those tests alone (`src/test/hub-world.ts` builds the server and the devices). `last-seen.test.ts` holds the last-heard times: against the hub, against a server that sends none, and against lists that are not ones. `dropped.test.ts` holds the dropped changes: a dropped move and a refused undo in both orders of arrival, drops that are not recorded, a record removed by a scrub and by an emptied trash from either device, and what an agent reads. `reads-hidden.test.ts` calls every read in the table as an agent over a world with hidden things of every kind and fails on any hidden title, id, or date; a read added to the table fails it until it is listed there. `base.test.ts` holds the cases that depend on what a device had seen: a scrub against stale and new text, a scrub and the device's own queue, emptying the trash, and wrong device clocks, each in both orders of arrival where the order matters. The random test runs two devices and the server through random operations, deliveries, drops, and restarts, with the device clocks skewed, and checks that all three copies end identical; that every typed text reached the server; that applied text is still visible in its row unless a later change replaced it or the row was removed on purpose; and that the run met at least one redirect, drop, snapshot after the first sync, and fast path. It is seeded and short by default; `SYNC_RANDOM_SEEDS=20 SYNC_RANDOM_OPS=4000 npx vitest run packages/sync/src/random.test.ts` runs it long.
