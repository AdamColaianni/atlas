# @atlas/core

The domain rules of Atlas: the SQLite schema, the event log, and every operation. The HTTP API, the agent tools, and the screens call these functions and never write to the database themselves. The specification is [docs/data-model.md](../../docs/data-model.md).

## Opening a database

```ts
import { openDatabase } from '@atlas/core';

const db = openDatabase('data/atlas.db', { timeZone: 'America/Sao_Paulo' }); // or ':memory:'
```

`openDatabase` opens the file with `node:sqlite`, creating it if needed, and sets it up with `setUpDatabase`: foreign keys on, a busy timeout, WAL where the engine has it, any migrations newer than the file's `user_version` (all in one transaction, so a failure leaves the file as it was), and the Do next seed. With its `backups` option, which only the server sets, it first copies a file it is about to migrate, and does not migrate without the copy (`backups.ts`). The apps' copies are migrated without one: the server has what it confirmed to them, and no backup files appear in their folders. There is no other state: everything goes through the handle. `closeDatabase(db)` closes a handle and forgets the statements core kept for it.

### Other SQLite engines

Core is written against a small synchronous interface, `AtlasDb` (`sqlite.ts`): `exec(sql)`, `prepare(sql)` returning a statement with `all`, `get`, and `run` (named parameters by bare key, or positional values), `isTransaction`, `close()`, and optionally `isOpen`. `node:sqlite`'s `DatabaseSync` satisfies it as it is. `db.ts` is the only file that names `node:sqlite`, and only to open a file.

A handle from another engine (SQLite compiled to WebAssembly in a webview, for one) is made ready with `setUpDatabase(db, { timeZone?, now? })`, which takes the same options as `openDatabase` and returns the handle. On an engine without WAL, asking for it leaves the journal as it was, and opening still succeeds; `synchronous = NORMAL` is set only when WAL took, or `FULL` when the caller passes `synchronous: 'full'` (a device's copy does: every commit is then synced to disk, so a change that was answered survives a power cut). The engine must start every call on a statement from fresh bindings, leave a statement reset after each `all`, `get`, and `run` (core keeps statements and runs them again), return rows as plain objects, and throw SQLite's own error messages. A statement may have a `finalize()`, which core calls when it drops the statement. Close such a handle with `closeDatabase`, unless it reports `isOpen`. A handle that is closed and opened again must go through `setUpDatabase` again before core uses it.

Core keeps its prepared statements per handle (`statements.ts`): up to 256, keyed by SQL text, dropping (and finalizing, where the statement can be) the one used longest ago. The cache is cleared after a migration runs, when a handle is set up, and when it is closed through `closeDatabase`; a handle whose `isOpen` is false keeps none. Ids come from `crypto.getRandomValues`, which every runtime has; only `devices.ts` (token hashing, needed on the server) uses `node:crypto`.

`timeZone` is the zone "today" is counted in while the `timezone` setting is unset. It must be an IANA name; without it the machine's zone is used. Core never reads environment variables: the server passes `ATLAS_TIMEZONE` here. `getSetting(db, 'timezone')` and `getSettings` report the zone in effect, and `effectiveTimeZone(db)` also says whether it came from the setting or the default. `getSettings(db, { now? })` also reports `today` (the date in that zone) and `timezoneSource` (`setting` or `default`); those two names are not settings, and `setSetting` refuses them with `invalid_input`. `setSetting` refuses a zone that is not an IANA name with `invalid_input`.

## The shape of an operation

Every mutating operation is a plain function of the database, a context, and one input object:

```ts
import { captureThought, resolveAsNew, setWindow, RuleError } from '@atlas/core';

const ctx = { actor: 'user', deviceId }; // also: batchId, now, viewer, opId

const { thought, matches } = captureThought(db, ctx, { text: 'sand the oars' });
const { node } = resolveAsNew(db, ctx, { thoughtId: thought.id, as: { kind: 'item', topicId } });
setWindow(db, ctx, { nodeId: node.id, window: { kind: 'period', periodId } });
```

- **Context.** `actor` is `user`, `agent:<name>`, or `system`. An agent name is 1 to 40 lowercase letters, digits, `-` and `_`, starting with a letter or digit (`agentNameSchema`). `deviceId` is the device the change is made from; every event records it beside the actor (see History below). The server sets it from the token. It is left out for `system` (a context that pairs `system` with a device is `invalid_input`) and for changes made at the command line, and it must name a row in `devices` (`constraint` otherwise). `batchId` ties the call to a batch. `now` is a `Date` and defaults to the current time; tests inject it. `opId` (a ULID) is the operation's id, chosen by the device that made the change (see "Operation ids" below); left out, a random one is made. `viewer` (`user` or `agent`) is who the caller reads as. An `agent:*` actor always reads as `agent`; a context that pairs it with `viewer: 'user'` is refused with `invalid_input`. Anyone else reads as `user` unless the context says `agent`, so a viewer can only narrow what a caller sees. Operations use it for the container rule and for anything they look up on the caller's behalf (a relative window's anchor, the items `carryPeriod` moves).
- **Input.** Each operation exports its zod schema next to it (`setWindowInputSchema`) and the input type (`SetWindowInput`). The operation validates its own input, so callers can pass external data straight in.
- **One transaction.** An operation either happens whole or not at all. Each row it changes writes one event with the row before and after.
- **Errors.** A broken rule throws a `RuleError` with a `code` (`bad_parent`, `do_next_full`, `not_slipped`, `invalid_input`, `not_found`, `private`, `forbidden`, `duplicate_operation`, ...) and a message fit to show.
- **Results.** Nodes come back as `NodeView`: the stored node plus its address, effective window dates, effective privacy, the window an item takes from its project topic (`inheritedWindow`), `windowOutsideTopic`, the computed `slipped`, `overdue`, `isArchived`, and `isTrashed`, and for a routine `lastDoneAt`: when it was last done, the newest `doneAt` in its log, null when it was never logged and for everything that is not a routine. It is read with the node (`NODE_VIEW_SELECT` in `rows.ts`), so every read that returns the routine carries it and a reader who may not see the routine does not get it.

Read queries take the database, their input, and `{ now?, viewer? }`. `viewer` hides what privacy does not allow that reader. An option that asks for a viewer is combined with the context's, and the stricter wins (`captureThought`'s matches, `carryPeriod`).

### Operation ids

Every event an operation writes carries the operation's `opId`. When the context gives one, the operation's ids are derived from it alone, so the same operation with the same `opId` and input, run on two copies in the same state, writes the same rows and the same events (apart from `seq`, and apart from times, if the server runs it at another `now` than the device did):

- **Row ids** (`tx.newId()`, every key of a row the operation creates) take their time part from the `opId`'s own first ten characters. Their 80-bit part starts from the `opId`'s 80 bits passed through a fixed one-to-one scramble (multiplications by odd constants and xor-shifts, modulo 2^80), with the top bit cleared, and counts up by one for each id, starting one above. The scramble puts neighbouring `opId`s (R and R + 1 in one millisecond, as a monotonic ULID generator makes them) far apart, so they never hand out the same ids.
- **Event ids** come from a second count, derived the same way with the top bit set, so the number of events written never shifts a row id.
- An `opId` that already has events in the log is refused with `duplicate_operation`, before anything is written.
- `startBatch` takes `opId` in its input, so a batch gets the same id everywhere. `undoBatch` and `undoOperation` take it in the context like any operation.

Without an `opId`, a random one is made and the ids are derived from it the same way.

### The operation registry

`operations` (`operations.ts`) is one table of every operation a device can send, keyed by the exported function's name (`createItem`, `tickStep`, `undoBatch`, `startBatch`, ...). Each entry holds the input schema (`input`), a uniform runner (`run(db, ctx, input)`), and the function itself (`fn`). `runOperation(db, ctx, name, input)` validates the input against the entry's schema, runs it, and returns the operation's result; an unknown name is `invalid_input`. `operationNames` lists the names and `OperationName` is their type; `OperationInput<N>` and `OperationResult<N>` type one entry.

Every entry takes one input object. The functions that take their arguments another way keep their own signatures and are adapted: `startBatch` takes `{ summary }` and the actor, device, time, and `opId` from the context, and refuses a context that already names a batch (`invalid_input`); `undoBatch` takes `{ batchId }`; `undoOperation` takes `{ opId }` (the operation to undo; the undo's own id is the context's). `emptyTrash` takes `{ nodeIds?, stepIds? }` (see "Emptying the trash"). `createDevice`, `revokeDevice`, and the seed are not in it: only the server runs them.

`runOperation` is no way around the checks the HTTP routes make before they call core. Each entry declares the paths in its input that name nodes, thoughts, steps, links, lists, batches, or operations (`refs`, such as `as.topicId` or `decision.window.nodeId`), a function for ids that paths cannot describe (`moreRefs`: a link's target is a node only for a node or person link), the id paths it leaves unchecked with the reason (`unchecked`: periods, which are not private, and `place` siblings, which the operation checks itself), and whether only the user may run it (`userOnly`, for `emptyTrash` and `scrubThought`). For a context that reads as an agent, `runOperation` first refuses a `batchId` the agent may not see (`assertCanSeeBatch`), then a user-only operation (`forbidden`), then validates the input and checks every id it names (`assertCanSeeAll`). A hidden thing is `not_found`, worded as for an unknown id. A test walks each entry's input schema and fails if an id path is neither in `refs` nor in `unchecked`.

### Order

A read that lists things gives the same order on every copy holding the same rows and log. Siblings sort by position, then id. A read that sorts nodes from different parents ends on the id after the position. Thoughts (the Inbox, a node's thoughts) sort by `captured_at`; links, attachments, and a routine's log (newest first) by when they were made; ties in all of these go by the `seq` of the event that created the row, then the id, never by where a row sits in one file. Batches started in the same millisecond list in the order they were started, by the `seq` of the event that recorded each start.

Two siblings can hold the same position: undoing a move puts a node back at its old position, which something placed there since may hold too. Placing something next to a member of such a pair puts it at the edge of the pair (after both for `after`, before both for `before`), so the new position is distinct from its neighbors. A placement with no room left is refused with `constraint`.

### Privacy

- **Two levels.** Privacy is `any` (an agent may read it) or `none` (only the user). Null means inherit, and counts as `any` at the top. There are two readers: `user` sees everything, `agent` sees only what is `any`.
- **Effective privacy** of a node is `none` when its own value or any ancestor's is `none`. A thought's is the stricter of its own and its node's.
- **Reads** leave hidden nodes and thoughts out of every list, count, search, match, timeline flag, list entry, and history.
- **A list has no privacy setting of its own.** It is hidden because the area it is pinned to is. When `emptyTrash` removes that area or `demoteArea` makes it a topic of an area agents can read, the list is unpinned, archived, and marked `lists.hidden_from_agents` in the same operation (`movePinnedLists`; schema version 10). The mark means exactly "agents cannot read this list": `canSeeList` reads it, and an event holding a row with it set is hidden from agents for good. `pinList` to an area clears it; nothing else does, and undo and redo restore it with the row. `demoteArea` returns the count as `listsArchived`.
- **Hidden reads as missing.** Naming a hidden thing directly is refused with `not_found` and the same message an unknown id gets ("No node with id ..."). That holds for nodes, thoughts, steps, links, lists, batches, operations, a placement's `before` or `after` sibling, a relative window's anchor, and a list rule's ids. So an agent cannot tell a hidden thing from one that does not exist. `private` is left for the container rule and the dates rule, where the agent names something it can see; those messages name nothing hidden.
- **Masked dates.** A visible node whose relative window counts back from a hidden anchor shows an agent no anchor and no dates: `relativeTo`, `effectiveStart`, and `effectiveEnd` are null and `slipped` is false. It is never slipped, never a window open now, and never on the timeline. A visible item whose dates come from a hidden project topic shows `inheritedWindow` as null. `markDone`'s `projectMayBeFinished` counts only the open tasks the actor can see.
- **Stored ids.** `fields` keys `wasTopic`, `wasArea`, `promotedFromTopic`, and `promotedFromType` are kept by promote and demote. Nobody sets them through `editNode` or `createItem` (`invalid_input`); an edit that leaves them out keeps them. A node shown to an agent leaves them out, and an event whose copy of the row names a hidden node is hidden. A default demote follows a remembered destination only when the actor can see it; otherwise it asks for one (`cannot_demote`).
- **Ids** are ULIDs (`idSchema`); anything else is `invalid_input`. The fixed Do next list id fits the same pattern.
- **Container rule.** An operation by an agent that changes, moves, hides, removes, or re-levels a node's contents is refused with `private` when anything inside is hidden (a node or a thought). Archive, restore, trash, move, merge (the absorbed node), promote, demote, `setProject`, and `setAreaState` check it. Edits to the node's own row (rename, body, its own window, its own deadline) are allowed unless the dates rule below refuses them. `editPeriod` checks the period's contents when its dates change. `carryPeriod` carries only what the viewer sees.
- **Dates rule.** An agent's operation that would change the effective window of a node hidden from it is refused, whole, with `private`. That covers a hidden relative window whose visible anchor gets a new or cleared deadline, a new `fields.date`, a new item type, or is trashed or merged away (a merge that would re-point a hidden node's anchor is refused even when the dates stay the same), and a hidden item that takes its dates from a visible project topic whose window changes. `mutate` checks it after every agent operation, undo included, by comparing those windows before and after. The refusal names nothing hidden. Hidden nodes in the trash count too, since restoring one brings back whatever its anchor or topic says by then. The comparison covers hidden nodes with a relative or period window and hidden items with no window under a project topic; it reads plain `nodes` rows to find them and computes dates only for those, so its cost stays small on a large tree.
- **Do next.** For an agent, `getDoNext`'s `room` counts only the entries it sees, so it never reveals hidden ones. `over` is how many visible entries are past the limit (above zero only when entries synced from two devices together went over it). The real limit still holds: `addToDoNext` by an agent can be refused with `do_next_full` while `room` is above zero, and the refusal's details then carry `limit` but not `count`.
- **Privacy is the user's.** Setting privacy on a node or thought, creating one with privacy, undoing a privacy change, and `emptyTrash` need the `user` actor; an agent or the system gets `forbidden`.
- **Settings and aliases.** An agent may set only the `timezone` setting; any other key is `forbidden`. An agent may add an alias but not remove one (`forbidden`).
- **Merge.** When the user merges a node hidden from agents into one they can see, the survivor becomes `none`. Its new thoughts, children, links, and history would otherwise show an agent what was hidden. Merging two visible nodes changes no privacy.
- **History.** An agent reads an event only when every node and thought it belongs to is visible, and when the copies of the row it holds do not show it hidden: a node or thought row whose own privacy was `none`, or a node row under a parent that is hidden now, keeps the event hidden even when the thing is visible today. A node that no longer exists (an item that became a step when its topic was demoted, a node whose creation was undone, a node removed by emptying the trash) is judged by its last row, the `before` of the event that removed it: its own privacy then, and its parent as it is now (or, if that is gone too, by the same rule). So an agent's batch stays readable, writable, and undoable after its own operations removed rows, and history about what was hidden stays hidden. A batch or operation is visible when all its events are, and an event in a batch is visible only when the whole batch is. A row privacy other than `any` or null in an old event (such as the retired `local`) counts as hidden.
- **A thought returned to the Inbox** keeps the stricter of its own privacy and its former node's, so detaching never reveals it. Undo does the same.

Operations check the container rule themselves. A caller that acts for an agent still checks the ids the request names first:

```ts
assertCanSeeAll(db, 'agent', { nodes: [nodeId, parentId], thoughts: [thoughtId] });
moveNode(db, ctx, { nodeId, parentId });
```

Each check throws a `RuleError` with the code `not_found` for a hidden thing, worded as for an unknown id. For `user`, or with no viewer, they all pass at once.

### Batches and undo

```ts
const batch = startBatch(db, { actor: 'agent:claude', deviceId, summary: 'Move the Inbox to where it belongs' });
const agent = { actor: 'agent:claude', deviceId, batchId: batch.id };
moveNode(db, agent, { nodeId, parentId });
renameNode(db, agent, { nodeId, title: 'New name' });

undoBatch(db, { actor: 'user', deviceId: phoneId }, batch.id);
```

A batch takes changes only from the writer that started it; a call with another writer's `batchId` is refused with `forbidden`, so undoing a batch undoes one writer's work and nobody else's. Who counts as the same writer:

- **An agent** is the same `agent:<name>` on the same device. `agent:claude` and `agent:helper` are different writers, and so is `agent:claude` on two desktops.
- **The user** is one person: any of the user's devices may add to a batch the user opened on another.
- **The system** is one writer.

The user may undo any batch or operation, from any device. An agent may undo only its own: every event, and the batch itself, must have been written by the same agent name on the same device, or the undo is refused with `forbidden`. A batch or operation it may not read is `not_found` first. `undoBatch` and `undoOperation` check both themselves inside their transaction.

`startBatch(db, { actor, deviceId?, summary, now?, opId? })` records the device that opened the batch; the older form `startBatch(db, actor, summary, now?)` opens one with no device.

Events and batches read back with the device as `device: { id, name } | null`. The name is looked up now, and a revoked device keeps its row, so its name is still there. `listEvents` (and `listVisibleEvents`) take `deviceId` to keep only the changes made from one device; an unknown device id gives an empty list, not an error.

`undoBatch` applies the inverse of each event, newest first, and records the reversal as new events. It restores only the columns the batch changed, so later unrelated edits survive. It is refused, whole, with `undo_conflict` when a later change touched the same columns or depends on something the undo would remove, or when the change was to a table or column Atlas no longer keeps. `undoOperation(db, ctx, opId)` does the same for one call, using the `opId` on its events.

Emptying the trash and a scrub cannot be undone: `undoOperation` of either, and `undoBatch` of a batch that holds either, is refused with `undo_conflict`. Both remove text from the log, so undoing anything earlier can never bring that text back.

## Areas: state and archive

- An area's `areaState` is `current` or `reference`. Whether it is archived is `archivedAt` (and `isArchived` on everything inside it), as for any node. `setAreaState` takes only those two values and does not touch the archive; `archiveNode` and `restoreNode` archive and restore an area like any node and leave its state alone, so it comes back as it was. `restoreNode` takes only `nodeId`; anything else is `invalid_input`. `createArea` and `resolveAsNew` take `areaState` `current` or `reference`.
- `listAreas` returns every area that is not trashed. A client shows three groups from each area's fields: archived (`archivedAt` set), else current or reference by `areaState`. Search, the past side of the timeline, and history include archived things.
- `homeAreaState` on a node is its area's state, `current` or `reference`.

## Changing level

- `promoteTopic` turns a topic into an area. Every item under it, whatever it holds (steps, a routine, archived or trashed), moves unchanged into one new topic named "General" under the new area; no item changes level. A topic with no items becomes an area with no topics. The result is `{ area, generalTopic, movedToGeneral }`: the new area, the General topic (null when there was nothing to move), and the ids of the items now in it, in order. An archived topic stays archived, so it becomes an archived area.
- `demoteArea` on an area with exactly one topic (not archived, not trashed) merges that topic into the new topic, so promote and then demote give back the same topic, the same items in the same order, and the same ids. The General topic stays as a merged-away row whose id leads to the topic. A demoted topic goes to the end of its area unless `place` says otherwise. If the user renamed General in between, the same merge happens and the new name is dropped with the merged-away row. If the user added a second topic, the demote follows the several-topics rule: each topic becomes an item with its items as steps, which is refused whole with `not_simple` when any item holds more than a step can (steps of its own, a type other than task, notes, and so on).
- `promoteTopic` records the General topic's id in the new area's `wasTopic` (`generalTopicId`), so a change synced against the old topic can be sent to General.
- The reserved `fields` keys keep what one level holds and the other cannot: `wasTopic` (the area a topic came from, its project status and default type) and `wasArea` (an area's kind and its state, `current` or `reference`). Archived is not among them: `archivedAt` stays on the node at every level.

## Editing fields

`editNode`'s `fields` changes one key at a time: a key with a value sets it, a key with `null` deletes it, and keys it leaves out stay as they were. A reserved key (`wasTopic` and the rest, above) may appear only with its stored value and cannot be deleted. A key named `__proto__`, `constructor`, or `prototype` is refused with `invalid_input`, in `editNode`, `createItem`, and `changeItemType`. `changeItemType` still replaces the fields whole, since a new type has new fields.

## Sync conflicts

`applyForSync(db, ctx, name, input)` applies an operation that arrived from another device, after the server's log moved on without it. It returns `{ outcome, code?, result? }`:

- `applied`: the operation ran, as it would have on the device. On this path some refusals become allowances: an edit to a trashed node or step applies, something placed next to a sibling that is gone goes to the end (next to the survivor, when the sibling was merged into another sibling), `createList` and `carryPeriod` keep what is left of their nodes, and a list over its limit takes the entry (`getDoNext().over` shows it).
- `redirected`: the operation could not run as sent, so something close to it ran instead: a step operation on what became an item (or the reverse), a creation in a topic that became an area goes to its General topic, a second resolution of the same thought makes a new node marked `possible duplicate` (`POSSIBLE_DUPLICATE_LABEL`, listed in `getWarnings().possibleDuplicates`), or the typed text goes to the Inbox. `code` is the refusal that caused it.
- `dropped`: nothing changed, because it was already done (a second archive), nothing typed would be lost (a move of something merged away, a reorder after a change of level, a setting), or the text was aimed at a place a scrub erased and the device had not seen the scrub (below). `code` says why.

When nothing else fits, the typed text goes to the Inbox as a new thought. Its `note` says what the change was meant to do, where it was aimed as the device knew it, and why it did not apply, in the policy's own words (never a refusal's message). Where emptying the trash scrubbed a name from the log, the note names what is left ("something in Boat › Upkeep"); a note says the trash was emptied only when it was. A resolution whose thought is still in the Inbox gets the note on that thought instead. `noteAbout` (`thoughts.note_about`) is the node or step the note names: the one the operation was aimed at (for a creation, the parent), or the more private of two. `typedTextOf` (in `sync-text.ts`) says, for every operation, which input is typed text; a test checks no operation can lose any.

- **Privacy.** A thought the policy writes or notes is private (`none`) unless agents could read everything the operation names, judged as it is now or by the last row the log holds for what is gone, and the input did not ask for privacy itself. An id nothing records counts as private. A note names a place only on a thought at least as private as that place. A list pinned to a private area that is gone or now sits in a public area goes to the Inbox instead, since a list has no privacy of its own. `pinList` aimed at an area that became a topic pins the list to the area around it; when the area was private and the one around it is not, the list stays where it was. A new name sent with a pin that cannot be made goes to the Inbox, private when the area was, and the list keeps its name.
- **Privacy edits.** `editNode { privacy: 'none' }` aimed at a merged-away node makes the survivor private; aimed at an item that became a step, the item holding the step. Making either public is dropped.
- **A creation that went to the Inbox.** The thought takes the id the device gave the new row, so a later operation naming that id adds what it typed to the thought's note ("A step of it, typed later: ..."); one with nothing typed is dropped.
- **Batches.** A `captureThought`, or a file for a thought, sent into a batch undone on the other device is applied outside the batch, as sent; other operations into it follow the safe default.
- **What the device had seen.** The context of a synced operation carries `baseSeq`: the last server `seq` the device had applied when it made the operation. The device had seen every event up to it and every event of its own operations (`sync-seen.ts`). Only sync sets it; one that leaves it out is taken to have seen nothing. Four rules read it (docs/sync-operations.md, "Rules that use the device's base"), and nothing that decides what an agent may read does: an agent that names something hidden is answered as for a missing thing whatever the base.
- **Scrubbed places.** Text aimed at a place a scrub erased, from a device that had not seen the scrub, is dropped with code `scrubbed` and goes nowhere, since the device's stale copy may be the very text the scrub removed. This is the one exception to "no typed text is lost". The places are the columns the operation writes text into (`editedPlaces`), the text of every thought it names, and a thought standing in for the row it names. It is decided from the scrub records in the log and the base (`staleAfterScrub`), never from what the place holds: the mark typed by hand is only text, and a device that had seen the scrub, or made it, types into the place freely. An agent is given this answer only where it can read everything the operation names (`staleAnswerFor`, which the server and a device's own replay both ask); elsewhere its operation is refused as for a missing thing.
- **Changes of level.** A new order for a node is dropped when the device had not seen the node change level. Device clocks play no part.
- **Emptying the trash.** See "The trash" below: what the device had not seen under what it empties is kept in the Inbox.

An agent's operation is never redirected around privacy: a refusal for something hidden (`private`, `forbidden`, `not_found`) drops it, and its typed text becomes the agent's own thought, whose note names nothing hidden.

It throws only for a malformed operation: an unknown name, an input or context that fails its schema, or a repeated operation id (`duplicate_operation`). The allowances exist only inside `applyForSync`; a direct call refuses as before.

## Devices and thought sources

- A device is a `desktop` or a `phone`. Its requests act as `user`, and the device itself is recorded beside the actor on every change (`deviceId` in the context). There is no agent device: an agent acts through the desktop, which marks its requests (see the server README), and core sees that as an `agent:<name>` actor on that desktop's device.
- A thought's `source` is `app` or `agent`. It defaults to `agent` for an `agent:*` actor and `app` otherwise, and an agent's thought is always `agent`, whatever the input says. `capturedAt` records when a note was written, if not now.

## Exported operations

| Group | Operations |
|---|---|
| Database | `openDatabase`, `setUpDatabase`, `closeDatabase`, `migrate`, `currentSchemaVersion` |
| Registry | `operations`, `operationNames`, `isOperationName`, `runOperation` |
| Sync | `applyForSync`, `typedTextOf`, `editedPlacesOf` |
| Devices | `createDevice`, `listDevices`, `listDeviceSummaries` (as the screens show them, with no token hash), `revokeDevice`, `authenticateDevice`, `noteDeviceHeard` (the server heard from a device), `takeLastSeen` (a copy takes the server's last-heard times) |
| Capture | `captureThought`, `findMatches`, `findInboxMatches`, `resolveAsSame`, `resolveAsPart`, `resolveAsRelated`, `resolveAsNew`, `archiveThought`, `editThought`, `setThoughtPrivacy`, `returnThoughtToInbox`, `doAgain` |
| Tree | `createArea`, `createTopic`, `createItem`, `renameNode`, `editNode`, `setAreaState`, `setProject`, `moveNode`, `reorderNode`, `changeItemType`, `promoteItem`, `demoteTopic`, `promoteTopic`, `demoteArea`, `mergeNodes`, `archiveNode`, `restoreNode`, `trashNode`, `emptyTrash` |
| Scrub | `findScrubTargets`, `scrubThought`, `scrubTargetRef`, `KEPT_NOTICE` |
| Sync | `prepareDeviceCopy`, `pairDeviceCopy`, `runLocalOperation`, `applyServerEvents`, `rebase`, `exportSnapshot`, `importSnapshot`, `toWireEvent`, `toCommitMessages`, `commitMessagesAfter`, `wireEventsAfter`, `findSyncOp`, `recordSyncOp`, `listKeptOperations`, `forgetKeptOperation`, `recordDroppedOperation`, `listDropped` (the changes the server dropped that this device had shown), `classifyDeviceToken`, `operationAccess`, and the state helpers (see "Sync") |
| Steps | `addStep`, `editStep`, `tickStep`, `reorderStep`, `removeStep`, `restoreStep` |
| Doing | `markDone`, `reopen`, `logRoutine`, `setWaiting` |
| Time | `setWindow`, `clearWindow`, `setDeadline`, `clearDeadline`, `createPeriod`, `editPeriod`, `archivePeriod`, `carryPeriod`, `resolveSlip` |
| Lists | `createList`, `renameList`, `pinList`, `archiveList`, `restoreList`, `addListEntry`, `removeListEntry`, `reorderListEntry`, `addToDoNext`, `removeFromDoNext` |
| Links | `addLink`, `linkRelated`, `removeLink` |
| History | `startBatch`, `undoBatch`, `undoOperation`, `getBatch`, `listBatches`, `listEvents`, `listVisibleEvents`, `listEventsForNode`, `listVisibleEventsForNode`, `listVisibleBatches`, `filterVisibleEvents`, `latestEventSeq` |
| Privacy | `assertCanSee`, `assertCanSeeThought`, `assertCanSeeStep`, `assertCanSeeLink`, `assertCanSeeList`, `assertCanSeeBatch`, `assertCanSeeOperation`, `assertCanSeeContents`, `assertCanSeePeriodContents`, `assertCanSeeAll`, `canSeeList` |
| Read | `listAreas`, `getAreaTree`, `getNode`, `getNodes`, `listInbox`, `getDoNext`, `getTimeline`, `timelineFlags`, `getList`, `listLists`, `listByType`, `search`, `listSlipped`, `listWaiting`, `listOverdue`, `listRepeats`, `listProjects`, `listChangesBetween`, `listTrash`, `listRemovedSteps`, `listPeriods`, `listAliases`, `getThought`, `getWarnings` |
| Settings and shorthand | `getSetting`, `getSettings`, `setSetting`, `effectiveTimeZone`, `addAlias`, `removeAlias` |
| Files | `addAttachment` |

Also exported: every entity type and zod schema (`Node`, `NodeView`, `Thought`, `Step`, `Period`, `List`, `Link`, `AtlasEvent`, ...), the matching pieces (`tokenize`, `editDistance`, `scoreMatch`), and `positionBetween` for fractional ordering.

## Modules

| File | Concern |
|---|---|
| `schema.ts`, `db.ts` | Tables, constraints, triggers, the search index, migrations, opening and setting up a handle |
| `backups.ts` | The copy of the file made before it is migrated, how many stay, and which a scrub removes (the server only) |
| `sqlite.ts`, `statements.ts` | The database interface core is written against; the prepared-statement cache |
| `operations.ts` | The registry of every operation a device sends, and `runOperation` |
| `types.ts` | Entity types and zod schemas |
| `events.ts` | Transactions, the event log, batches, inverting events, history |
| `undo.ts` | `undoBatch` and `undoOperation`, with their visibility check |
| `rows.ts` | Row to entity mapping, shared lookups, placement, privacy tests |
| `tree.ts` | Create, edit, move, reorder, type, promote, demote, merge, archive, trash |
| `capture.ts`, `matching.ts` | Thoughts, resolution, and finding what a thought repeats |
| `sync-policy.ts` | `applyForSync` and the rule for every operation when a synced change conflicts |
| `sync-places.ts`, `sync-text.ts`, `sync-replay.ts` | Where a change was aimed and why it no longer fits; the typed text in each operation and the columns it writes it into; the allowances only sync replay gets |
| `sync-asked.ts` | Whether what a dropped operation asked for is so all the same, for every operation |
| `sync-seen.ts`, `trash-unseen.ts` | What a device had seen when it made an operation (its base); what emptying the trash keeps because the device had not seen it |
| `steps.ts`, `doing.ts`, `time.ts`, `lists.ts`, `links.ts` | One group of operations each |
| `queries.ts`, `warnings.ts` | Read queries; structure warnings |
| `changes.ts` | What changed between two dates: added, finished, slipped, agents' batches |
| `sync/dropped.ts` | A device's records of the changes the server dropped |
| `levels.ts` | A topic becomes an area, an area becomes a topic |
| `privacy.ts` | Checks that a reader may see what a request names, and the event log as an agent sees it |
| `devices.ts` | Devices and their tokens |
| `settings.ts`, `aliases.ts`, `attachments.ts` | Small tables |
| `position.ts`, `ids.ts`, `dates.ts`, `clock.ts` | Fractional positions, ULIDs and ids derived from an operation id, dates, "today" |
| `scrub.ts` | Scrubbing a thought, and the rewrite of the log that scrub and emptying the trash share |
| `sync/` | The wire protocol (`protocol.ts`), the replica functions (`replica.ts`), snapshots (`snapshot.ts`), restoring the server from a backup (`restore.ts`), the sync tables (`state.ts`), and test support (`testing.ts`) |
| `fixtures.ts` | A made-up dataset for tests, exported as `@atlas/core/fixtures` |

## Time

A window is `day`, `week`, `month`, `period`, `relative`, or `someday`. A relative window is `{ kind: 'relative', nodeId, days }`: the `days` days before an anchor node's date, where the date is the anchor's deadline, else a date item's `fields.date` (`YYYY-MM-DD`). Setting one is refused with `invalid_input` when the anchor is the node itself or has no date, and with `not_found` when the viewer cannot see the anchor. The dates follow the anchor: when it gets a new date they move, and when it loses its date or is trashed they become null. A merge points other nodes' anchors at the survivor. An agent may not do any of that to an anchor that a hidden node counts back from (the dates rule above).

An item with no window of its own under a project topic takes the topic's window. `getList` on a period's list includes such items after their topic, with `inherited: true` and `inheritedFrom` set to the topic id; open and done items both appear, each once.

`listWaiting` returns every current, visible node with status `waiting`, longest waiting first (by last change). `listOverdue` returns every current, visible node that is open or waiting with a deadline before today, oldest deadline first; these are the nodes whose `overdue` is set. Current means not archived, not trashed, not merged away.

`getTimeline` returns `flags`: `{ kind: 'deadline' | 'date', nodeId, title, address, date }` for current, visible deadlines and date items in the range, sorted by date.

## Matching

`findMatches(db, { text })` (or `{ thoughtId }`, which matches a stored thought's text and is refused with `not_found` when the viewer cannot see it) returns up to four candidates, best first, each with the node, its address (`Area › Topic`), a reason (`same wording`, `close spelling`, `shares words`, `shorthand`), and whether it is done or archived. Candidates come from the FTS index, the `aliases` table, and the index's vocabulary for near-miss spellings; `scoreMatch` then scores each title. Of a long text only the start is read, up to the last whole word within `MATCH_TEXT_LIMIT` (2,000 characters, four times the longest title), and the same goes for each stored thought it is compared with, so the work does not grow with the length of what was typed; a text within the limit is read whole. Two long texts are the same wording when their starts reduce to the same words and the rest is the same text. A long text with no white space within the limit is cut inside a word, and is the same wording as another only when the two are the same text. Near-miss spellings are looked up for a text's first 100 distinct words of five letters or more (`MATCH_TYPO_WORDS`), by the forms each word takes with one letter left out, so the lookup costs a few steps per indexed word however long the text is. The stored text is never cut. Matching by meaning is not built in: pass an agent's candidates as `extraCandidates: [{ nodeId, score?, reason? }]` and they are merged into the same ranked list with the reason `same meaning`.

`findInboxMatches(db, { offset?, limit? })` returns the closest match of every thought in the Inbox in one call, for the Inbox screen: an array of `{ thoughtId, closest }` in the Inbox's order (oldest first), where `closest` is the first candidate `findMatches({ thoughtId, limit: 1 })` returns for that thought, or null when nothing matches. The shorthand table and the index's vocabulary are read once for the whole call, not once per thought. One call handles at most `INBOX_MATCHES_LIMIT` (200) thoughts, which is also the default `limit`; `offset` reaches the rest of a longer Inbox. It takes no ids: the thoughts are the ones `listInbox` gives the reader and each match comes from the same code as `findMatches`, so an agent gets an entry only for a thought it may read, and never a node hidden from it.

## Emptying the trash

`emptyTrash(db, ctx, { nodeIds?, stepIds? })` is the one operation that removes rows, and only the user may run it. Given `nodeIds` (the trashed nodes the device showed) or `stepIds` (the removed steps it showed), it removes only those still in the trash, with everything under and merged into them; given neither, it removes everything in the trash. With what it removes go the thoughts filed under it: each node's original capture, its repeats, its "part of" captures, and any thought that became a removed step, with their attachments (`thoughtsGoingWith` in `tree.ts` is the one place that decides it). It is the only operation that deletes a thought; undoing a capture still archives. Thoughts in the Inbox and thoughts filed elsewhere stay. It returns `{ nodes, steps, thoughtsDeleted, sentToInbox }`.

When the emptying comes from a device (the context has `baseSeq`), it deletes only what that device had seen (`trash-unseen.ts`). A node that another device made, moved, or merged under the trashed thing after the base, with everything under it, and text typed there after the base (a title, a body, fields, a step's title, a link's label, a list entry's note, a thought's new wording) go to new Inbox thoughts, each with a note that says the trash was emptied on a device that had not seen it. A thought filed there after the base comes back to the Inbox, and a file attached after the base is kept on an Inbox thought named for it. The new thoughts are private unless agents could read everything the text was about (`refsReadable`, the conflict policy's rule): the node it sat on, the thought it reworded or was attached to, both ends of a link, a list and its area; what cannot be judged is private. No note names what was deleted. `sentToInbox` counts them. A node or step that another device put in the trash after the base is not emptied, named or not (`trashedUnseen`): it stays in the trash. A note the server wrote after the base about something emptied is kept, with the place's address replaced by "something no longer there" and a line that says why (`notesKeptUnseen`, `EMPTIED_NOTE_KEPT`), since it may hold typed text that is nowhere else. The result is the same whichever device reaches the server first. With no `baseSeq` (the HTTP API, the command line) everything asked for is deleted, and `sentToInbox` is 0.

It cannot be undone, and the text of everything it removes leaves the event log: every stored event about a removed row keeps its place in history, with its text columns (a node's title, body, and fields; a step's title; a thought's text and note; a link's target and label; an attachment's name and path; a list entry's note) replaced by `SCRUBBED_MARK`. Its own events hold no text either. A thought that stays but whose note was about a removed node or step (`thoughts.note_about`) has its note masked, now and in its history. On the server it also forgets the kept inputs in `sync_ops` that name what it removed. Only the user, reading as the user, may run it: `{ actor: 'user', viewer: 'agent' }` is `forbidden`. On a device the rewrite waits until the server's events arrive, since a device's own run can be taken out and run again before the server answers. Undoing a batch that holds it is refused with a message that says the rest of the batch was left as it was.

## Scrubbing

`findScrubTargets(db, { thoughtId }, { viewer? })` lists the places a thought's text also sits, now or in an earlier version, for the user to choose from. It searches the rows and the event log. The kinds are `node_title`, `node_body`, `node_fields`, `step_title`, `thought_text` and `thought_note` (another thought), `link_label`, `link_ref`, `list_entry_note`, `list_title`, `period_title`, `attachment_filename`, `attachment_path`, `batch_summary`, and `alias` (shorthand whose term or expansion is the text); merged-away nodes count. Every wording the thought has had that is still stored is looked for, in any letter case. A place matches when it is exactly the text or its first line; when it holds the text or its first line and that is at least 8 characters; or when it is held in the text and is at least 60% of the text's length. Each target is `{ kind, id, text, nodeTitle, match: 'exact' | 'contains', where: 'current' | 'history' }`, except that a list entry has `listId` and `nodeId` in place of `id`. `text` is null for a row that is gone. `scrubTargetRef(target)` gives the `{ kind, id }` (or `{ kind, listId, nodeId }`) that `also` takes. Shorthand has no id of its own, since its key is its text: an `alias` target's `id` is the id of the first stored event about it.

`scrubThought(db, ctx, { thoughtId, also? })` (registry name `scrubThought`, operation `thought.scrub`) sets the thought's text, and its note, to `SCRUBBED_MARK`. A place in `also` is accepted only when it, or a stored version of it, matches by the rule above any wording of the thought that is still stored, in any letter case; so a place chosen on a device is still scrubbed when another device reworded the thought, or changed the case of the copy, before the scrub arrived. In an accepted place each copy of the text becomes the mark, and what else it holds stays. A place that no longer holds the text keeps its value, and only its history goes: typed text that is not the secret is never destroyed. Such a place is listed in `keptCurrent` as well as `scrubbed`; when the scrub came from a device that had not seen the change, a private Inbox thought (`KEPT_NOTICE`, listed in `notices`) says a place kept its text, names it by id in `note_about`, and quotes nothing. Shorthand is removed whole. A place that emptying the trash already removed is recorded as erased. A scrub changes what the database says about an attached file; the file itself is the host's to remove. A place that never held the text is skipped as `unverified`, and one with no row and no history as `gone`. When the thought already holds the mark, the text is unknown and every place is skipped as `text_unknown`. A scrubbed node or step title also masks the note of every thought whose `note_about` is that row or a row under it. A thought whose `note_about` is a scrubbed node or step (or a row under it), and whose own text holds a wording of the scrubbed thought, loses those copies too and is listed in `scrubbed` as a `thought_text` place: an edit of the place that went to the Inbox. A thought that emptying the trash removed can still be scrubbed for the places in `also`: with no wording left to compare, each is erased whole, except one another device changed unseen, which keeps its value as above; a thought missing for any other reason is `not_found`. The result is `{ thoughtId, scrubbed, keptCurrent, skipped: [{ ...ref, reason }], notesMasked, notices, eventsRewritten }`. Only the user may scrub or list targets; an agent or the system is `forbidden`. A scrub of a thought already marked is not refused and still records events.

A scrub writes one event per row it touches and, last, a record of what it erased (entity `scrubs`, ids only, never text; hidden from agents). In the same transaction it rewrites the log: for the thought and each accepted place, every stored event about that row loses that column's text (the mark in `before` and `after`), up to the scrub. In the scrub's own events, `before` takes the values of `after`, so taking the scrub back out on a device leaves the row as the scrub left it. Scrubbing a field erases that field's whole history for that row, because earlier wordings may hold the secret too. On the server it also forgets the kept inputs in `sync_ops` that wrote the scrubbed rows, name the thought or a place, or hold the text.

The rewrite is derived from the operation's events alone (`erasuresFor`), so a device that applies a scrub's or an emptied trash's events runs the same rewrite on its own log, live or when it catches up later.

**No trace in the file.** `PRAGMA secure_delete` is on for every handle, the search index uses FTS5's `secure-delete` option and is rebuilt after a rewrite, and the write-ahead log is truncated afterwards (`purgeFreedText`). That holds under these conditions:

- The truncation never waits. When another connection's open read blocks it, `sync_state` records that a purge is owed (`isPurgeOwed`), and it is tried again after every later commit through `mutate` or the sync code, and when the database is set up.
- An engine with a rollback journal, not WAL (SQLite compiled to WebAssembly), deletes its journal after each commit, but the bytes of a deleted journal may stay in the storage below until they are overwritten.
- Emptying the trash on a device keeps the removed text in that device's own queued events until the server's events arrive and the rewrite runs there.
- The backups the server makes before a migration are removed when they still hold the text (`backups.ts`, run by `purgeFreedText`). A copy made by anything else holds it for as long as it is kept.

## Sync

How a device's copy and the server stay the same is in [docs/sync-design.md](../../docs/sync-design.md). Core holds the parts that write data: the replica functions are the only code that writes rows without running an operation.

**The tables (migrations 7 to 9).** `sync_state` (key and value: `device_id`, `last_seq`, `server_time_zone`, `purge_owed`), `sync_pending` (the queue: `op_id`, `ord`, `name`, `input`, `at`, `actor`, `batch_id`, `erased`, the rows a queued scrub erased on this copy, and, from migration 8, `base`, the last server `seq` the copy had applied when the operation was made, `sent`, whether it has gone out on any connection, and `refusals` and `held`, for an operation the server refuses with `conflict_id`; an operation queued before migration 8 takes the copy's `last_seq` at the upgrade as its base, 0 on a copy that never synced, and counts as sent), and `sync_ops` (on the server: `op_id`, `device_id`, `actor`, `outcome`, `code`, `at`, and `name` and `input` when the server kept an operation it could not run). `listKeptOperations(db, { viewer?, limit? })` reads those, for the user only, and `forgetKeptOperation(db, ctx, { opId })` deletes the name and input of one (the user only; the record of the id stays). A scrub and emptying the trash erase the kept inputs that name or hold what they erase. They exist in every database, are never logged, and never synced. `sync_dropped` (migration 9) holds a device's records of the changes the server dropped (`listDropped`; see "Dropped changes" in the design). `thoughts.note` holds the note the server writes when it sends something to the Inbox, and `thoughts.note_about` the node or step it is about.

**Numbering.** On a device (a database with `device_id` set), confirmed events hold the server's `seq`, and every event an operation writes locally is numbered above `PENDING_SEQ_BASE` (2^50), so it sorts after every confirmed event and never takes a number the server will send. So on a device `latestEventSeq` and `listEvents` can give numbers above 2^50 (still safe integers). A device's database file must never be used as a server's database. The event log stays append-only except inside core's sync and rewrite code.

**On a device.**

- A plain operation on a device copy is refused (`mutate` throws): every change goes through the sync code, so it is queued. `setUpDatabase` does not seed a device copy.
- `prepareDeviceCopy(db, token, { kind?, now? })` makes a new, empty database the copy of the device a token names (`atlas_<deviceId>_<secret>`) before it has reached the server: it sets the device id and writes a placeholder `devices` row whose hash matches nothing. The token is never stored, and a malformed one is refused without being repeated. The first sync must be a snapshot, which replaces the placeholder.
- `pairDeviceCopy(db, token, { kind?, now? })` gives a copy to the device a token names, whatever the copy was: an empty database is prepared as above; a copy of that device is left alone; a copy of another device (one an app made before it had a token, or one whose token was replaced) is moved. Moving keeps every row and the queue: the events and batches of unanswered operations are put under the new device, the copy takes the new identity, and its last applied `seq` goes back to 0, so the next connection begins with a snapshot that runs the queue again on top as the new device. Confirmed history stays under the device that sent it. Returns `{ deviceId, was: 'new' | 'same' | 'moved' }`.
- `runLocalOperation(db, { opId, name, input, at, actor, deviceId, batchId? })` runs a registry operation with that id and time and queues it, in one transaction. A refused operation is thrown and not queued. The queued operation records the copy's last `seq` as its base. After a scrub, the text is replaced by the mark in the queued inputs of the operations that wrote a place it erased (the thought's capture and edits take the mark as their whole text), and a queued `addAlias` of shorthand it removed leaves the queue; the device's other queued operations are left as they are. Nothing in the queue is changed when a chosen place has confirmed history, when an operation to be changed has already been sent, or when a copy that was not chosen sits in the queue: the queue then goes out as it is and the server's scrub erases the text there.
- `applyServerEvents(db, { after, events })` applies a `commit` (the message without its `type`). `rebase(db, { after?, events, answered? })` does the same and also takes the operations the server answered off the queue; `after` is required with events. Either one takes the queue out, applies the server's events exactly, and runs the queue again, all in one transaction, with a fast path when the events are just the head of the queue's own. The events must be numbered one after another from `after + 1`; a gap, between commits or inside one, is a `ReplicaDivergedError`. A queued operation that is stale after a scrub now applied here (the rule above) is not run again: it is listed in `failing` with code `scrubbed` (`STALE_AFTER_SCRUB`) until the server answers it. They return `{ changed, failing, answered, fastPath, lastSeq, erased }`; `erased` says a scrub or an emptied trash rewrote history, so the screens should read everything again.
- A commit is applied only when it follows on: `after` equals the last applied `seq`, or the commit overlaps (its events up to the last applied `seq` are ones the copy holds) and the rest follow on from it. Events must rise. Anything else, and any event that cannot be applied exactly, throws `ReplicaDivergedError` and changes nothing.
- A queued scrub stays queued until its record arrives. If the server answers it without one (dropped), or its record leaves out a row whose confirmed history this copy already erased, `rebase` throws `ReplicaDivergedError` with `details.answered`; the client takes a snapshot and passes those ids to `importSnapshot`.
- A queued operation that throws something other than a refusal when it runs again is reported in `failing` with the code `replay_fault` (`REPLAY_FAULT`) and stays queued; the client drops it with `rebase(db, { events: [], answered: [opId] })` or takes a snapshot.
- `importSnapshot(db, lines, { answered? })` replaces the copy from a snapshot, keeping its identity and queue. It takes off the queue the operations in `answered` and those whose events the snapshot holds, runs the rest again, and purges the write-ahead log. It refuses a snapshot whose `seq` is not its newest event's, that holds an event numbered above `PENDING_SEQ_BASE`, that names a column this copy lacks, that is of another schema version, or that does not hold this device. It returns `{ seq, failing, answered, erased: true }`. `exportSnapshot(db)` makes the lines on the server.
- `getDeviceId`, `setDeviceId`, `getLastSeq`, `getServerTimeZone`, `setServerTimeZone` (also the copy's fallback zone, applied again whenever the copy is opened), `listPending`, `getPending`.
- `markPendingSent`, `countPendingRefusal`, `holdPending`, `releaseHeldPending`: the sync client's bookkeeping on a queued operation (it has gone out; the server refused its id on one more connection; it is held; it may be tried again).

**On the server.** `commitMessagesAfter(db, afterSeq, { limit?, maxBytes? })` gives the commit messages for catch-up and live pushes, each with its `after` read from the log. `wireEventsAfter(db, afterSeq, limit?)` gives the events alone, and `toCommitMessages(events, { after, maxBytes? })` bounds them into messages, and throws unless the events are numbered one after another from `after + 1`; `eventSeqBefore(db, seq)` gives the `after` for a first event. `findLogGaps(db)` lists holes in the log (there should be none). `findSyncOp` and `recordSyncOp(db, { opId, deviceId, actor, outcome, code?, at, name?, input? })` read and write `sync_ops`. `classifyDeviceToken(db, token)` says whether a token is `valid`, `revoked`, or `unknown`, in constant time and without logging it. `fallbackTimeZone(db)` is the zone to send in `welcome`. `eventServerTime(db, seq)` is when the server recorded the event with that `seq`, which bounds the time of an operation made after seeing it. `operationAccess()` lists each registry entry's id paths, `refs`, `unchecked`, `userOnly`, and whether it has more refs, for a privacy sweep driven from the registry; `inputIdPaths(schema)` and `operationRefs(definition, input)` are its parts.

**The wire.** `protocol.ts` has a zod schema for every message (`clientMessageSchema`, `serverMessageSchema`), `PROTOCOL_VERSION`, `WIRE_LIMITS` (the bounds the schemas enforce), and `wireEventSchema`: an insert carries the row, an update its key and the changed columns, a delete its key. A scrub's or an emptied trash's own updates always carry their text columns. A non-table event (`devices`, the `scrubs` record) also carries its stored `before` and `after`. A `devices` event never holds a token hash, and a copy drops one if sent. A device's copy of a device row has a token hash that matches no token.

## Tests

`npm test` at the repository root. Tests sit beside the code as `*.test.ts` and use the fixture in `fixtures.ts`. `story.test.ts` follows one thought from capture to undo and checks the event log tells the whole story.
