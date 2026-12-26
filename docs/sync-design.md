# Sync: the technical design

[sync.md](sync.md) says what sync does and which rule settles each conflict; this file says how the code does it. The rule for every operation is in [sync-operations.md](sync-operations.md).

## The idea in one paragraph

A device does not send rows. It sends the operation it ran ("move this node there") and the server runs the same `packages/core` function. The server's event log, numbered by `seq`, is the truth. A device's local copy is always "the server's log up to some `seq`, plus my own operations the server has not answered yet". When news arrives from the server, the device takes its unanswered operations back out, applies the server's changes exactly as the server made them, and runs its unanswered operations again on top. So every device ends up with the same rows as the server, and an operation that no longer fits is settled once, by the server, under the rules in [sync-operations.md](sync-operations.md).

## Parts

| Part | Where | What it does |
|---|---|---|
| Operation registry | `packages/core` | One table of every operation by name (`node.move`), with its function and input schema. The server and the devices run operations by name through it. |
| Deterministic ids | `packages/core` | An operation run with a given operation id and time creates the same ids on a device and on the server. |
| Conflict policy | `packages/core` | Runs an operation for sync. When the plain operation is refused, applies the rule for that case: redirect, follow a merge, send the text to the Inbox, or drop. |
| Replica functions | `packages/core` | Apply the server's events to a local copy without re-running rules; take pending operations out and put them back; keep the pending queue. |
| Scrub | `packages/core` | The scrub operation and the rewrite of the log, on the server and on each copy. |
| Wire schemas | `packages/core` | zod schemas for every message. |
| Sync client | `packages/sync` | The engine a device runs: the queue, the connection, catch-up, rebase, change notices for the screens. It takes a database handle and a transport, so it runs the same under Node and inside an app. |
| Sync endpoint | `packages/server` | `GET /sync` (WebSocket) and `GET /sync/snapshot`. Authenticates the device, runs operations in arrival order, and pushes every new event to every connected device. |

All data changes still happen inside core, in one transaction each. The replica functions are core functions for that reason.

## One operation, end to end

1. The screen calls the sync client: `run('node.move', input)`.
2. The client makes an operation id (a ULID) and takes the time. It runs the operation on the local copy through the registry, with that id and time. In the same transaction it writes a row to the pending queue. The screen sees the result at once. If core refuses the operation here, nothing is queued and the screen gets the error, as it would from the server.
3. If the socket is open, the client sends the operation. If not, it stays queued.
4. The server checks it has not seen this operation id, then runs the operation through the conflict policy, with the device from the connection's token and the actor from the message. The events it writes carry the operation id.
5. The server sends the new events to every connected device, the sender included, and then tells the sender the outcome.
6. The sender sees events for an operation in its queue. If they match what it wrote locally, it marks them confirmed and removes the operation from the queue. If they differ, or events from another device came first, it rebases (below).
7. Other devices apply the events to their copies.

## Ids and time

- **Operation id.** Made by the device. It becomes the `op_id` on every event the operation writes, on the device and on the server, so a device can tell its own operations in the stream and the server can refuse a repeat.
- **Row ids.** `mutate` takes an optional operation id in its context. With one, the row ids it hands out are derived from it by counting up from the id's random part, so the first row an operation creates has the same id wherever it runs. Event ids come from a separate counter, because the number of events an operation writes can differ between a device and the server. Without one (the HTTP API, the command line) ids are random.
- **Time.** The message carries the time the device made the change. The server runs the operation with that time, unless it lies in the future by the server's clock, in which case the server's time is used, or before the time of what the device had already seen (see "Details of the implementation"). "Today" inside the operation follows from that time. Order never depends on it: "later" is always the order the server received things.
- A later pending operation can name an id an earlier pending one created (capture a thought, then file it), because both sides derive the same id.

## The local copy

A local copy is the same SQLite schema as the server's, at the same schema version, plus what is in it:

- Every table the server has, filled from a snapshot and kept current from events. The `devices` table has no usable token hashes.
- The `events` table: confirmed events with the server's `seq`, then the events of pending operations with higher numbers. History and undo read it as on the server.
- `sync_state`: the last server `seq` applied, this device's id, and the server it belongs to.
- `sync_pending`: the queue. One row for each unanswered operation: id, order, name, input, time, actor, batch.
- `sync_dropped`: the changes this device showed as made and the server then dropped (schema version 9). See "Dropped changes" below.

These tables exist in every database so the schema version is one number everywhere; the server leaves the three client tables empty.

### Dropped changes

When a `result` says the server dropped an operation (or a repeat is answered `duplicate` with `recorded: dropped`), the change is taken back out of the copy in the rebase. If the user would notice, core writes one row in `sync_dropped` in the same transaction (case U9 of [sync-operations.md](sync-operations.md)): the operation's id and name, the server's code, when the answer was heard and when the change was made, the actor, what it was aimed at (kind and id), that thing's title as the server held it, the ids of every row the operation named or wrote that is still there, and the device and actor of the newest confirmed change to any of those rows made after the operation's base by someone else, when the copy's log holds one. The server's answer names no one, so the log is the only source of "who".

- **Not recorded:** a drop that lost nothing (what the operation asked for is so all the same, told for each operation by `asAskedOf` in `sync-asked.ts` and asked of the copy once the server's state is in), a stale edit of a scrubbed place (`scrubbed`), and `duplicate_operation`.
- **Only what is there.** A record never names a thing that was removed for good, whichever came first, the removal or the answer. With its target gone nothing is stored. When something else the operation named is gone, such as the topic a move was going to, the record is kept without its id; who the change lost to and whether an agent may read the record are worked out before that, from everything the operation named. A thing whose creation went to the Inbox counts as there, since the thought standing in for it has its id.
- **A dropped scrub** makes the copy diverge and be replaced by a snapshot. The engine has core write the row first (`recordDroppedOperation`), while the operation is still queued.
- **No typed text** is stored beyond the title. The title is read from the server's rows, once every queued operation's effect is out of the copy, so nothing typed only on this device is kept, by this operation or another. When the record is written with the queue still applied (a dropped scrub), it is the title from before the first queued change, and a thing the server does not have yet has none. A thought's text is never kept. Text the policy keeps goes to the Inbox on the server, as before.
- **Device-local bookkeeping**, like the queue: written with no event, never sent to the server, in no snapshot. `importSnapshot` leaves the table in place and checks it against the new rows, before the queue runs again on top: a row whose target is gone is deleted, any other id that is gone is taken off its row, and a title no named row still holds is removed.
- **Erased with what it names.** A scrub or an emptied trash that covers a row a record names deletes the record, on the device that ran it and on a device the events reach (`forgetDropped`, called where kept inputs are forgotten and where the log is rewritten). A list entry is the pair of its list and its node, so erasing its note deletes a record only when the record names both. On the device that ran a scrub, a record also goes when its title gives the scrubbed text away: the title is the text or its first line, is a copy of it by the rule scrubs go by, or holds the whole text as words of its own when that has at least four characters. A shorter piece in common is never a reason.
- **Read** with `listDropped({ from, to })`, by the date the answer was heard in the user's time zone. An agent gets only its own dropped changes, and of those only the ones where it could read everything the operation named when the row was written and can read it all now, target included; who it lost to is left out.
- **Kept:** the newest 500 rows.
- The random sync test compares the synced tables of the three copies. `sync_dropped` is not among them: it differs between devices by design.

## Rebase

Done in one transaction whenever events arrive while operations are pending:

1. Take the pending operations out: for each of their events, newest first, put the row back as its `before` says, with no new event, and delete the event.
2. Apply the server's events in `seq` order: write each row as the event says and store the event under the server's `seq`. No rule is re-checked; the server already checked. Triggers and the search index still run.
3. Remove from the queue every operation the server has answered.
4. Run each remaining pending operation again, in order, with its original id and time. One that core now refuses stays in the queue but changes nothing locally; the server will settle it.

If a server event cannot be applied (a row it updates is missing, a row it inserts exists), the copy is wrong. The client throws it away and takes a new snapshot, keeping its queue.

**Fast path.** When the events that arrive are exactly the head of the queue's own events and nothing else, the client renumbers them to the server's `seq` and skips the rest. This is the usual case.

## The connection

`GET /sync` upgrades to a WebSocket. The device sends its token in the `Authorization` header of the opening request, and nowhere else: the server checks it before the upgrade and answers 401 without one, so a socket that is open is a device's, and no stranger can hold sockets that keep devices out. Every client can set that header: see "Where the local copy runs". Messages are JSON. Compression is the WebSocket's own (permessage-deflate).

Device to server:

| Message | Fields | Meaning |
|---|---|---|
| `hello` | `protocol`, `schemaVersion`, `lastSeq`, `last?` | First message. It has no `token` field: a hello that carries one is not a valid message. `last` is the `seq` and id of the newest event of the server's log the copy holds; the server compares it with its own event of that number. |
| `op` | `opId`, `name`, `input`, `at`, `base`, `agent?`, `batchId?`, `sentAs?` | Run this operation. `base` is the last server `seq` the device had applied when the operation was made (0 before its first sync): what it had seen. `agent` marks it as made for an agent; only a desktop may send it. |
| `ping` | | Keeps the connection open. |
| `last-seen-wanted` | | Sent once, after `caught-up` and the queue. Asks to be told when the server last heard from each device. A server that does not know the message ignores it. |
| `record` | `after`, `afterId`, `events` | One batch of the server's own record, given back to a restored server in answer to `record-wanted`: the copy's confirmed events after `after`, in the form a `commit` has, and the id of the copy's own event at `after`. Its schema has no place for an agent mark. |
| `digests` | `after`, `afterId`, `digests` | In answer to `digests-wanted`: for each confirmed event after `after`, its id, a SHA-256 of all of it but typed text, and one of each typed-text column, or `*` where that text was erased on this copy. |

Server to device:

| Message | Fields | Meaning |
|---|---|---|
| `welcome` | `protocol`, `schemaVersion`, `deviceId`, `seq`, `ahead?`, `restore?` | The device is known. Catch-up follows, unless `ahead` or `restore` is set. `ahead`: the log does not hold what the device said it has. `restore`: the server takes no changes (`behind`, `waiting`, `giving`) or not this device's (`disagree`), or it first asks the device to show that it holds more (`checking`). The server then closes, except after `giving` and `checking`. See "Restoring the server" below. |
| `refused` | `code` | A device revoked since the socket opened, or a schema or protocol version the server cannot serve. The server closes. A bad token is refused earlier, with 401 on the opening request. |
| `commit` | `events` | Events in `seq` order, with no gaps from the last one sent. Catch-up and live changes use the same message. |
| `caught-up` | `seq` | Everything up to `seq` has been sent. |
| `result` | `opId`, `outcome`, `code?` | Sent to the sender after the `commit` that holds its operation's events. `outcome` is `applied`, `redirected`, `dropped`, or `duplicate`. |
| `resnapshot` | | The device must take a new snapshot (it keeps its queue). The server does not send it for a log that went backwards: see `ahead` on `welcome`. |
| `digests-wanted` | `after`, `limit` | Only after `giving` or `checking`: send the digests of the events after this `seq`. |
| `record-wanted` | `after` | Only after `giving` or `checking`: send the next batch of the record after this `seq`. |
| `record-refused` | | The device's record is not a continuation of the server's. Nothing of the batch was kept, and the server closes. |
| `pong` | | |
| `last-seen` | `devices` | Only to a device that sent `last-seen-wanted`: the id of each device and when the server last heard from it (`id`, `at`). First every device that was ever heard from, then those whose time has moved. See "When a device was last heard from" below. |

**Events on the wire carry changed fields only.** An insert carries the row. An update carries the key and the columns that changed. A delete carries the key. The device rebuilds the full before and after from its own copy, and stores them, so history and undo work offline. The server's stored events keep full rows; undo depends on them.

**Catch-up.** After `welcome` the server sends every event after `lastSeq` in `commit` messages of bounded size, then `caught-up`. The device then sends its queue in order. Live changes follow on the same socket.

**Snapshot.** `GET /sync/snapshot` returns the whole database as compressed JSON lines: the `seq` it was taken at, then each table's rows, the event log included. A new device, or one told to `resnapshot`, loads it and then connects with that `seq`.

**Changes made another way.** The HTTP API and the command line still write to the server. After every commit, by whatever route, the server sends the new events to every socket, so devices see those changes too.

**When a device was last heard from.** `devices.last_seen_at` is bookkeeping outside the log, on the server and on every copy.

- The server writes it for any authenticated HTTP request and any message on a sync socket, at most once a minute for each device (`noteDeviceHeard`).
- To a connection that asked, it sends the times when it is asked, and at each `ping` those that have moved since, at most once a minute. The log goes first, so a copy has a new device's row before its time.
- A copy writes the times into its device rows as they are (`takeLastSeen`): the server's clock, no event, nothing queued, no change of `seq`. A time for a device the copy does not hold is passed over. A list that is malformed or names more than 1000 devices is ignored whole, and neither that nor a failed write ends the connection.
- The screens hear of it through a change notice that names no change (`lastSeen`), which makes them read the list of devices again.
- Nothing that compares a copy with the server looks at the column. A `devices` event carries its rows whole for the same reason, and its digest is of the event and not of the row.

**Versions.** The protocol version changes when a message that is sent unasked, or the wire form of an event, changes shape. A message that only answers another one (`last-seen`) leaves it as it is: a device that does not ask is not sent it, and a server that does not know the question ignores it. A device whose schema version differs from the server's is refused with `upgrade-needed`. It keeps working offline and keeps its queue until the app or the server is updated.

## The server side of an operation

1. Refuse it if the device is revoked, or if `agent` is set and the device is not a desktop.
2. If `sync_ops` already has the operation id, answer `duplicate` with the outcome recorded then. A device that lost its connection before the answer can send again safely.
3. Run it through the conflict policy with `{ actor, deviceId, opId, now, batchId, baseSeq }`. `baseSeq` is the message's `base`, never more than the server's latest `seq`.
4. Record the operation id and outcome in `sync_ops`.
5. Send the new events to all sockets and the `result` to the sender.

The conflict policy tries the plain operation first. Only when core refuses it does the policy look up the rule in [sync-operations.md](sync-operations.md). A refusal the table does not cover falls to the safe default: text the operation carried goes to the Inbox with a note naming where it was aimed, and an operation with no text is dropped. An agent's operation goes through the same policy with the agent's rights; the policy never lets an agent reach what privacy hides from it.

## Scrub

- `thought.scrub` is an operation only the user may run. It replaces the thought's text with a fixed mark and writes one event recording that the thought was scrubbed. The event's own `before` holds the mark, not the text.
- In the same transaction it rewrites the log: in every stored event about that thought, the text in `before` and `after` becomes the mark. The search index follows from the row.
- The event reaches other devices like any event. A device that applies an event named `thought.scrub` runs the same rewrite on its own log. A device that was offline does this when it catches up.
- The server never sends the old text again: catch-up and snapshots read the rewritten log.
- After a scrub the database is told to overwrite freed pages and the write-ahead log is truncated, so the text does not sit in free space in the file. This is done on the server and on each copy.
- The backups the server makes before a migration are removed at the same time when they still hold the text: each is kept only while its log has every scrub and emptied trash the database has (`backups.ts` in core). This is asked again at every open. Other copies of the database hold the text until they are deleted.

## Tests

1. **One test per cell** of the table in [sync-operations.md](sync-operations.md): two simulated devices and one server, in memory, connected by a transport the test controls.
2. **The random test.** Two devices make thousands of random operations while apart, then sync in both orders. It fails unless both copies and the server hold identical rows, no rule of the tree is broken, and every text that was typed is still somewhere.
3. **Replica tests.** Rebase puts back exactly what it took out; a snapshot followed by catch-up equals the server; a repeated operation id changes nothing.
4. **Scrub tests.** The text is gone from the thought, from every event, and from the search index, on the server, on a connected device, and on a device that catches up later.

## Details of the implementation

- **Operation names on the wire** are the registry's names (`moveNode`), not the event names (`node.move`).
- **`commit` carries `after`**, the `seq` of the event just before its first one, and its events are numbered one after another from `after + 1`. The server refuses to build a commit from events with a number missing, and a device that sees a gap, between commits or inside one, treats its copy as wrong and takes a snapshot.
- **A device numbers its unanswered events above 2^50**, so they sort after every confirmed event and can never collide with a number the server sends. A device's database file must never be used as a server database.
- **A plain operation on a device copy is refused.** On a device every change goes through the queue.
- **A new copy is prepared from its token**, which contains the device id, so it can take changes before it has ever reached the server. Its first sync is a snapshot.
- **A copy can be given to another device** (`pairDeviceCopy`). The Linux app makes its copy before it has a token, under a made-up identity no server has seen, and a replaced token names a new device. In both cases the copy takes the identity the token names and keeps its queue: the unanswered operations' events and batches are put under the new device, the last applied `seq` goes back to 0, and the next connection begins with a snapshot that runs the queue again on top. The server records each queued operation under the device whose token sent it. Until that snapshot, a change made on the copy carries base 0. A copy still keeps to one server.
- **An operation resent after a copy was given to another device** carries `sentAs`: the devices the copy was when the operation went out before (kept in the copy's `sync_state`, written by `pairDeviceCopy` for the queued operations already marked sent). The server may have run the operation and recorded it under the earlier device while the answer was lost. With that device named, the server answers from the record (`duplicate`) instead of `conflict_id`. An id that another writer used is still refused: the name must be the device on the record, the actor must match, and an operation made or first sent as the new device never carries the field.
- **A server that lost what it acknowledged.** A device drops a change from its queue when the server answers it, so the answer must outlive a power cut: the server opens its database with `synchronous = FULL` (every commit is synced to disk before the answer is sent; `packages/server/src/serve.ts`). If the log goes backwards all the same (a restored backup, a disk that lied), a device notices in one of two ways: its `lastSeq` is beyond the log, or the log's event at the number of the device's newest event has another id (the log grew again past it). The server says so in `welcome` (`ahead`) and closes. The device stops with the error `ahead_of_server` and **removes nothing**: its copy still holds every change, the ones the server lost included, and it keeps taking changes into its queue. It tries again by itself, and carries on by itself if the server's log holds those changes again. It never takes a snapshot on its own here, because a snapshot would delete what only the device still holds. The lost changes cannot be sent again as operations: once one is answered, the copy keeps its events but not its input. They go back as events, and only during a restore.
  **Nothing may replace a copy that stands past the server.** A copy's place in the log is never reset: `pairDeviceCopy` keeps the last applied `seq` and marks the copy as wanting a snapshot (`sync_state.snapshot_wanted`). `hello` always carries the copy's real place and its newest event, read from the events themselves. On `welcome` the engine checks first whether the server is behind the copy (by the copy's number and by its newest event's), and only then takes the snapshot a never-synced or re-paired copy wants. And `importSnapshot`, the one function every snapshot passes through (a first sync, a new token, the server's `resnapshot`, a diverged copy, a restart in any of those states), refuses with `SnapshotBehindError` a snapshot taken before the copy's place, one whose event of a number the copy holds is another event, and one that holds none of the copy's newest 50 events; the engine then stops with `ahead_of_server` as above. So a copy that is ahead stays stopped with everything kept, whatever is tried from Settings: a new token, the same token again, the address taken away and put back.
  **The way out is `atlas restored`** (next item). Until it is run the device stays as described, with everything kept, and asks again every 30 seconds rather than every ten minutes. The screens say "Server is behind this device · Sync stopped". One case is not caught: the server's event at that number was itself removed later (emptying the trash, a scrub), so there is nothing to compare; the device then carries on from its number as before.
- **Restoring the server.** What the user does and sees is in [restore.md](restore.md). Core's `sync/restore.ts` holds the rules, the hub carries them out, and `packages/sync` answers.
  - **The gate.** Two `sync_state` keys close the server: `server_behind`, set by the hub once a device has shown that it holds what the log does not, and `restore_open`, set by `atlas restored <device>...`. While either is there, `mutate` throws `ServerClosedError`, asked inside the operation's own transaction. Every change passes through `mutate`, so every route is shut in one place. It is not a `RuleError`, so the conflict policy cannot turn it into an answer that would make a device drop the operation: a sync operation gets no `result`, the socket closes, and it stays queued. HTTP answers 503 `restoring`; so does `GET /sync/snapshot`. The hub reads the gate before everything it does and closes every connection when it changes, so a command run in another process is noticed within a second.
  - **Showing it.** A number in `hello` shuts nothing. The hub answers `checking`, looks for the newest event both logs hold, by halves, with `digests-wanted`, and then asks for the event after it. Only an event this log does not have under that number closes the gate. A device that cannot show one is told `disagree`. When the log had events of its own after the common one, other than devices added or revoked that nobody was sent, `server_behind` notes that the two grew apart, and the status says to put the backup back.
  - **What a device is told.** `behind`: to every device, before the command. `waiting`: to one that was not named; it is sent nothing else, and over HTTP it may read nothing but `GET /me`. `giving`: to one that was named; its connection stays open until the restore is done. `disagree`: to one whose record is not a continuation of the server's. In all of them the device keeps its copy and its queue and takes no snapshot. In the first three it goes on by itself when the server does.
  - **Comparing.** Every named device sends the digests of its events past the backup's last one, kept in `sync_state` until the restore is done. `compare` in `restore.ts` sets each beside the server's own log and beside every other device's. Erased text matches any text, since copies of one record differ in that alone. Until all named devices have connected and none differ, no device is asked for an event and nothing is written.
  - **Taking the record back.** The server asks the device that holds the most for one batch at a time (`record-wanted`); when two hold as much, what comes second for the same numbers is passed over. A batch is taken when a restore is open, the device was named and is not revoked, each event is the one it showed, a `devices` event only adds or revokes, `after` is the server's newest `seq`, and `afterId` is the id of the server's event there. Core checks all of it in the transaction that writes. It is written by the code a device applies a `commit` with (`applyAll` in `replica.ts`), so a gap, a wrong order, or an event that does not fit the rows refuses the whole batch, and a scrub or an emptied trash erases again: rows, log, search index, and what the server kept of refused operations (`forgetKeptInputsOf`). A device's stored events hold the mark where text was scrubbed, so that text does not travel. Each operation in a batch is entered in `sync_ops` as `applied`.
  - **The end.** When each named device has shown its newest event and the log holds that very event, the server opens in the same transaction. A device that the record itself revokes is not waited for: it was sent nothing after its revocation, so it holds nothing more. All of it is in the database: a restart of either side goes on from the last whole batch.
  - **Devices added or revoked meanwhile.** Both work while the server is closed, since a lost device must be turned off at once and a laptop may need a token before it can give anything. The row changes; the event is kept aside (`restore_aside`) and written after the record, so it does not take the number of a lost event. `atlas restored` does the same with such events already at the end of the log, unless this server has sent them to a device: `noteHandedOut` keeps the newest one sent (`device_events_out`), written before it goes out in a commit or a snapshot. One that a copy holds keeps its number. A new device whose name the record gives to another becomes `<name>-2`.
  - **A device the restore went on without** does not stop the server again when it later shows that it holds more. It is told `disagree`. The mark goes when its newest event is one the log holds; a `hello` with no event does not clear it. A device told `disagree` asks again soon three times and then every ten minutes, and the server warns about it once. Otherwise one lost cause would stop everyone for good.
  - **A copy of another server never says `hello`** (`wrong_server` is checked before it), since the server would take it for a device that holds more.
  - **A scrub whose wording the server never had** (`scrub-uncompared.ts`). A thought that comes back with its text already masked is noted (`restore_unread`). A device's scrub of it erases each chosen place whole and writes the Inbox notice.
  - **Versions.** The protocol version is 4. An app or a server of version 3 or older on either side is refused with `protocol`: the device stops as `needs-update` with its queue kept. It cannot show that it holds more, or give its record back, until it is updated.
  - **An alias removed by an ordinary change and later scrubbed under the same text** has that first removal rewritten too. A copy that still held the alias has to find it, so every removal of an alias is looked up the way a scrub's own removal is, here and in ordinary catch-up.
- **`result` codes the server adds:** `malformed` and `internal` (the server keeps the operation's name and input before the device lets go of it), `conflict_id` (an operation id already used by another writer; the device keeps the operation), `forbidden` (an agent mark from a phone, kept with its name and input like the first two), and `scrubbed` (a stale edit of a scrubbed place). A passing server error closes the socket with no `result`, and the device sends the operation again.
- **A scrub writes one event for each row it changes and a last record event**, and the rewrite of the log is driven by that record. A scrubbed field's whole history is erased. A device whose queued scrub the server changed or dropped takes a snapshot.
- **Notes the server writes on redirected thoughts** record what they are about (`note_about`), so emptying the trash or scrubbing a title also erases the notes that name it. A note that is only the system's own words, quoting nothing and naming no place (the two scrub notices, and the note on a thought sent back from an emptied place), keeps them. The thought keeps `note_about` after the place is removed for good, on purpose: its text may be a copy of what was typed there, and a scrub from a device that had not seen the trash emptied finds the copy by that id.
- **The device's base.** Every `op` carries `base`, the last server `seq` the device had applied when the operation was made. The device stores it with the queued operation (`sync_pending.base`), so it is the same on every resend and survives a snapshot. The server passes it to the conflict policy as `baseSeq` in the operation context, which the HTTP API cannot set. A device had seen every event up to its base and every event of its own operations; everything else it had not seen. Four rules read it, listed in [sync-operations.md](sync-operations.md) under "Rules that use the device's base". The base is the device's own word: the server lowers one that is ahead of its log, and nothing that decides what an agent may read looks at it. A queue carried through the upgrade to schema version 8 takes the copy's last applied `seq` as its base, not 0.
- **A stale edit aimed at a scrubbed place is dropped** and its text is kept nowhere. This is the one exception to "no typed text is lost". Stale means the device had not seen the scrub; it is decided from the scrub records in the log and the device's base, never from what the place holds. Text typed into a scrubbed place by a device that had seen the scrub is new text and is applied. A device asks the same question when it runs its own queue again, so it does not show the text again while the answer is on its way. An agent's queued operation is listed as `scrubbed` there only where the agent can read everything it names, as on the server; elsewhere it is run and refused as for a missing thing.
- **A scrub checks each chosen place against every wording of the thought that is still stored**, in any letter case, in the row and in its history. Where the place holds the text now, exactly the copies become the mark. Where only its history held it, the history is erased, what it holds now stays, the result lists it in `keptCurrent`, and, when another device made that change unseen, a private Inbox thought says a place kept its text (`note_about` names it; the note quotes nothing). The places a scrub can be sent for include list and period titles, the names and paths of attached files, and shorthand, which is removed whole. A scrub changes what the database says about a file; the file itself is the host's to remove.
- **A scrub leaves the device's other queued operations alone**, except the ones that wrote a place it erased: those have the text masked in the queue, so it never leaves the device. When that cannot be done safely (the place has confirmed history, or the operation has already been sent), the queue goes out as it is and the server's scrub erases the text there.
- **Emptying the trash deletes what the device had seen in it.** What another device added or typed under it after the emptying device's base is kept: a node made, moved or merged there unseen, and text typed unseen, go to new Inbox thoughts with a note; a thought filed there unseen comes back to the Inbox. A thought in the trash follows the same rules: one trashed after the base stays in the trash, and a wording or a note added to it unseen goes to a new Inbox thought. The result is the same whichever device reaches the server first. An emptying with no base deletes all it asks for: over the HTTP API that is what the request names. A device that runs its queue again gives each operation its stored base, so it does not delete, even for a moment, what it never saw in the trash.
- **Something another device trashed unseen is not emptied.** A node or step whose last move to the trash the emptying device had not seen stays in the trash, whether the emptying names ids or not. The device sees it there after it syncs and can empty it then.
- **What an emptied trash keeps is as private as what it was about.** A kept thought is private unless agents could read everything its text was about: the node, the thought it reworded or was attached to, both ends of a link, a list and its area. The rule is the conflict policy's own (`refsReadable`), so both orders give the same privacy. What cannot be judged is private.
- **A note the emptying device had not seen is kept.** A note the server wrote on an Inbox thought, about something now emptied, can hold typed text that is nowhere else. When it was written after the emptying device's base it stays, with the address of the emptied place taken out and a line that says why. Every address the place has had in the log is looked for, under every title it and what it sat under have had. A place that is still there keeps its address, even when it shares a title with the emptied one. The line that said it is in the trash goes. Typed text in the note is left as typed, whatever it holds: where each part of a note begins is read from the log, and inside a part every line that can name a place is written before the first typed character, so nothing is guessed from the words (`sync-notes.ts`). Two older forms of a note still need a guess: one about a related item whose topic line comes last, and one an earlier version already kept, which is split at blank lines. A note the device had seen is erased with the place, also when its thought was filed there unseen and comes back to the Inbox.
- **A scrub also erases copies in the Inbox.** A thought whose note is about a scrubbed node or step, and whose text holds a wording of the scrubbed thought, is scrubbed too, and the scrub's record lists it. This covers an edit of the place that went to the Inbox because the place was trashed or emptied on another device.
- **A scrub whose thought the trash took still erases the places chosen with it**, and answers `applied`, but only when it comes from a device that had not seen the trash emptied (by its base). The thought's text already went with the trash. Each chosen place is erased whole, since no wording is left to compare, and a private Inbox thought says so (`ERASED_NOTICE`); one that another device changed unseen keeps what it holds and the user is told that instead. The device does not diverge and takes no snapshot. In every other case, the HTTP API included, the thought is `not_found` and nothing is erased.
- **A change of level is judged by the base, not by clocks.** A new order for a node is dropped when the device had not seen the node change level.
- **Time is bounded on both sides.** A device time ahead of the server's clock becomes the server's time. One earlier than the server time of the event at the device's base is moved up to that time, since the device had seen that event when it made the change. A device that has never synced (base 0) keeps its own time.
- **The operations the server could not run and kept** (`malformed`, `internal`, `forbidden`, and a rule error the policy itself broke on) can be read and deleted by the user: `listKeptOperations` and `forgetKeptOperation` in core, `GET /sync/kept` and `DELETE /sync/kept/:opId`, and `atlas kept list` and `atlas kept forget` at the command line. A scrub and emptying the trash erase the kept inputs that name or hold what they erase.
- **An operation refused with `conflict_id` is sent again on up to three connections**, then held: it stays in the queue, is not sent, and is counted in the client's state as `held` until the host asks for another try. The hold is stored, so a restart does not send it again.
- **The copy remembers its server** and stops if it is pointed at another.
- **The token is read from the opening request's header only.** `GET /sync` without a valid `Authorization` header is answered 401 and never upgraded; `hello` has no token field, so one sent there makes the message invalid. The hub takes a connection together with its device, so it holds authenticated connections only, at most four for a device, and no count of sockets waiting for `hello` exists for a stranger to fill. A device whose token is wrong or revoked therefore sees a socket that fails to open, not a `refused` message; it learns why from an HTTP request. The sync client asks through its optional `checkAccess` (the host's authenticated `GET /me`) after a socket fails to open: Atlas's own 401 (code `unauthorized`) stops it as `signed-out`, 429 makes it wait at least `Retry-After`.
- **What the server keeps of refused operations is bounded for each device**: an input is kept whole, never cut, so a scrub and an emptied trash see all of it; a device is limited to 4,000,000 characters of refused input an hour, after which only an input's size is kept ([the server's README](../packages/server/README.md), "Limits").

## Where the local copy runs

The two apps hold their copy differently, behind the same sync client:

| App | Where core and the local copy run | The socket |
|---|---|---|
| Linux | A Node process the app starts beside the window (a sidecar). It uses `node:sqlite` as the server does, and it is the same process that hosts the agent tools. The screens talk to it over localhost. | Opened by the sidecar, which can set headers. |
| Android | A Worker inside a webview that shows nothing, with SQLite in WebAssembly keeping its file in the webview's storage. The native screens talk to it by message. | Opened by the app's own Rust code, which can set headers. |

Both need a header on the socket's opening request: the device token. A webview's own `WebSocket` cannot set one.

The reason for the difference:

- **Android's webview can keep the file.** Its storage (OPFS, with the `opfs-sahpool` layer) works from a Worker at the address a Tauri app is served from.
- **Linux's webview cannot.** WebKitGTK, which Tauri uses on Linux, refuses the file access SQLite needs in its stable releases.
- Core runs unchanged on the official `@sqlite.org/sqlite-wasm` build. That build has no WAL, so core does not require WAL on a device.

What this asks of the code:

- Core is written against a small database interface (`exec`, `prepare` with `all`, `get`, `run`, `isTransaction`, `close`) that `node:sqlite` and the WebAssembly build both satisfy. Only the function that opens a file names `node:sqlite`.
- Core's ids use the random source every runtime has (`crypto.getRandomValues`), not `node:crypto`.
- The sync client takes its database handle and its transport from whoever starts it, and uses nothing from Node itself.
- The screens reach the copy through one asynchronous interface in both apps, the facade of `packages/sync`.
- The hashing of device tokens in `devices.ts` uses `node:crypto` and is needed only on the server, so it is left out of the entry the Worker loads.

## "Today" on every copy

"Today" inside an operation comes from the operation's time and the time zone. The zone is the `timezone` setting, which syncs like any setting. While it is unset, each copy must use the server's default zone, not its own machine's, or the same instant could be two different days. The server sends its default zone in `welcome` and in the snapshot, and the copy uses it as its fallback.
