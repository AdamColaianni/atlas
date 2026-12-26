# Sync: the operation table

Every core operation, against everything that could have happened to its target on the other device first. [sync.md](sync.md) has the summary; this file has every case. The code that carries it out is `packages/core/src/sync-policy.ts`, and each row has a test in `sync-policy.test.ts`.

## How to read this

**The setting.** A device applies an operation to its local copy at once, then sends the server the operation's name and its input object. The server runs the same core function, in the order operations reach it. A conflict is an operation that was valid on the device when it was made and reaches the server after the other device changed its target. The server then applies it as sent, applies a changed form of it (a redirect), or drops it.

**A direct call.** What the core function does in that state when it is called directly, as the HTTP API and the command line do: it succeeds (and with what effect), or it throws a `RuleError` with the code given.

**On the sync path.** What the server does with the same operation when a device sent it. The rules have tags, used in the tables and in the code. R1 to R9 and SD are the rows of the summary table in sync.md:

| Tag | Rule |
|---|---|
| **R1** | The same field edited on both devices: the later edit wins. The other stays in history. |
| **R2** | An edit to something archived or trashed on the other device: the edit applies. The thing stays archived or trashed. |
| **R3** | A new item added under something that was trashed, removed, or turned into an item on the other device: the new item goes to the Inbox with a note naming where it was aimed. |
| **R4** | The same item moved to two different places: the later move wins. |
| **R5** | The same Inbox thought resolved two different ways: the first to reach the server stands. If the second created a new item, that item is kept and marked as a possible duplicate. Trashing the thought does not count as resolving it: a filing that arrives later takes the thought out of the trash and applies in full. A trashing that arrives after a filing is dropped. |
| **R6** | Counts, such as repeats: they add up. Neither overwrites the other. |
| **R7** | Do next goes over its limit: both additions are kept and the list shows it is over. |
| **R8** | Two items inserted at the same spot: a fixed tie-break by id, so both devices show the same order. |
| **R9** | Undo of a batch whose rows changed on the other device: the undo is refused (`undo_conflict`). |
| **SD** | The safe default: if a change cannot be applied and no other rule covers it, its content goes to the Inbox with a note saying where it was aimed. |

**What SD keeps.** "Its content" is the text the operation carries that someone typed: a title, a body, a step, a note, a URL, a label, a list title, a file. An operation that carries no typed text and cannot be applied leaves nothing to save; it is dropped, and the device takes the server's state. When the refusal means the target is already in the state the operation asked for (marked done twice, added to a list twice), dropping it loses nothing, and the device ends where it expected. What the device shows for any other dropped operation is U9.

U1 to U13 are the rules for cases the summary does not settle. They are in section 3.

### Facts about the code that decide most cells

These hold for every operation that looks up a node, and the tables below rely on them.

1. **`requireNode` follows merges.** Every node id an operation names goes through `resolveNodeId`, which follows `merged_into` to the survivor. So a direct call aimed at a merged-away node acts on the survivor, silently: rename, edit, trash, archive, promote and the rest all land on the survivor. The conflict policy therefore reads the row before it runs the operation, and applies U5.
2. **`requireNode` refuses the trash.** A node that is trashed, itself or through its topic or area (`isTrashed` from `node_view`), is refused with `is_trashed` unless the operation passes `allowTrashed`. In a direct call only `restoreNode`, `trashNode`, `returnThoughtToInbox` (for the node it decrements), a relative window's anchor, a rule list's ids, `removeListEntry`, `reorderListEntry`, and the level changes' internal lookups pass it. On the sync path the operations U1 names pass it too (`sync-replay.ts`).
3. **Archived is not refused.** `requireNode` does not check `archived_at`. Edits, moves, and creating under an archived node all succeed in a direct call; only `archiveNode` (`is_archived`) and adding to Do next (`is_archived`) refuse it.
4. **Removed is missing.** After `emptyTrash` the row is gone and every lookup throws `not_found`.
5. **A node that changes level keeps its id.** Operations that check the kind then refuse with `wrong_kind` (a kind they require) or `bad_parent` (a parent of the wrong kind). Operations that do not check the kind (rename, body, window, deadline, done, archive, trash) succeed at the new level.
6. **An item that becomes a step leaves `nodes`.** When its topic is demoted (`demoteTopic`, or `demoteArea` with several topics), each item's row is deleted and a step with the same id is inserted. Every node operation on it throws `not_found`; `tickStep` and the other step operations work on the same id. The reverse holds for `promoteItem`: each step's row is deleted and an item with the same id is inserted.
7. **A refused resolution leaves the thought in the Inbox.** Every `resolveAs*`, `trashThought`, and `doAgain` with a `thoughtId` runs in one transaction, so when it is refused the thought is untouched and still in the Inbox with its text. On the sync path it also gets a note (4.3).

## 1. The operation list

Every mutating operation in `packages/core`, the `op` string it passes to `mutate`, the ids its input names, and the typed text it carries. No exported function calls `mutate` more than once; the helpers they share (`createItemIn`, `addStepIn`, `addListEntryIn`, `linkRelatedIn`, `archiveNodeIn`, `demoteTopicIn`, `mergeNodesIn`) run inside the caller's single transaction. 71 exported functions write; `clearDeadline` has no `mutate` of its own (it calls `setDeadline`), and `openDatabase` adds one more call site (`seed`).

### Capture (10)

| Function | `op` | Targets | Typed text |
|---|---|---|---|
| `captureThought` | `thought.capture` | none | `text` |
| `editThought` | `thought.edit` | thought | `text` |
| `resolveAsSame` | `thought.resolve.same` | thought, node | none (the thought holds it) |
| `resolveAsPart` | `thought.resolve.part` | thought, node (an item when `as: 'step'`) | optional `title` for the step |
| `resolveAsRelated` | `thought.resolve.related` | thought, related node, optional topic | optional `title` |
| `resolveAsNew` | `thought.resolve.new` | thought; `as.topicId` or `as.areaId` (none for an area) | optional `as.title` |
| `trashThought` | `thought.trash` | thought | none |
| `setThoughtPrivacy` | `thought.privacy` | thought | none |
| `returnThoughtToInbox` | `thought.reopen` | thought (and the node a `same` resolution counted on) | none |
| `doAgain` | `node.again` | finished item, optional thought | none (copies the old title) |

### Tree (19)

| Function | `op` | Targets | Typed text |
|---|---|---|---|
| `createArea` | `node.create` | optional `place` sibling | `title`, `body` |
| `createTopic` | `node.create` | area, optional `place` sibling | `title`, `body` |
| `createItem` | `node.create` | topic, optional `place` sibling | `title`, `body`, `fields` |
| `renameNode` | `node.rename` | node | `title` |
| `editNode` | `node.edit` | node | `body`, `fields` (also `defaultType`, `areaKind`, `privacy`) |
| `setAreaState` | `area.state` | area | none |
| `setProject` | `topic.project` | topic | none |
| `moveNode` | `node.move` | node, new parent, optional `place` sibling | none |
| `reorderNode` | `node.reorder` | node, `place` sibling | none |
| `changeItemType` | `node.type` | item | `fields` |
| `promoteItem` | `node.promote` | item | none |
| `demoteTopic` | `node.demote` | topic, optional destination topic | none |
| `promoteTopic` | `topic.promote` | topic, optional `place` sibling | none |
| `demoteArea` | `area.demote` | area, optional destination area | none |
| `mergeNodes` | `node.merge` | loser, survivor | none |
| `archiveNode` | `node.archive` | node | none |
| `restoreNode` | `node.restore` | node | none |
| `trashNode` | `node.trash` | node | none |
| `emptyTrash` | `trash.empty` | the nodes and steps it names, or everything in the trash | none |

`createArea`, `createTopic`, and `createItem` share the one `op` string `node.create`.

### Steps (6)

Withdrawn. `addStep`, `resolveAsPart` as a step, and a `demoteTopic` or `demoteArea` that would turn items into steps are refused when called directly, for the user and for agents. The sync path still takes them, since a device of an earlier version, or a queue filled by one, may hold them; so does a device running its own queue again (`withdrawn` in `sync-replay.ts`). What this document says of making steps holds there.

| Function | `op` | Targets | Typed text |
|---|---|---|---|
| `addStep` | `step.add` | item, optional `place` step | `title` |
| `editStep` | `step.edit` | step (and its item) | `title` |
| `tickStep` | `step.tick` or `step.untick` (by `done`) | step | none |
| `reorderStep` | `step.reorder` | step, `place` step | none |
| `removeStep` | `step.remove` | step | none |
| `restoreStep` | `step.restore` | step | none |

### Doing (4)

| Function | `op` | Targets | Typed text |
|---|---|---|---|
| `markDone` | `node.done` | node | none |
| `reopen` | `node.reopen` | node | none |
| `logRoutine` | `routine.log` | routine item | none |
| `setWaiting` | `node.waiting` | node | `waitingOn` |

### Time (10)

| Function | `op` | Targets | Typed text |
|---|---|---|---|
| `setWindow` | `node.window.set` | node; a period or an anchor node by window kind | none |
| `clearWindow` | `node.window.clear` | node | none |
| `setDeadline` | `node.deadline.set`, or `node.deadline.clear` when `deadline` is null | node | none |
| `clearDeadline` | `node.deadline.clear` (through `setDeadline`) | node | none |
| `createPeriod` | `period.create` | none | `title` |
| `editPeriod` | `period.edit` | period | `title` |
| `archivePeriod` | `period.archive` | period | none |
| `restorePeriod` | `period.restore` | period | none |
| `carryPeriod` | `period.carry` | two periods, optional node ids | none |
| `resolveSlip` | `slip.resolve.do_now`, `.new_window`, `.someday`, or `.archive` (by decision) | node; a period or anchor for `new_window` | none |

### Lists (10)

| Function | `op` | Targets | Typed text |
|---|---|---|---|
| `createList` | `list.create` | optional area, rule ids (nodes, and a period for a period rule), starting nodes | `title` |
| `renameList` | `list.rename` | list | `title` |
| `pinList` | `list.pin` | list, an area or none | optional `title`, a new name saved with the pin |
| `archiveList` | `list.archive` | list | none |
| `restoreList` | `list.restore` | list | none |
| `addListEntry` | `list.entry.add` | list, node, optional `place` entry | optional `note` |
| `removeListEntry` | `list.entry.remove` | list, node | none |
| `reorderListEntry` | `list.entry.reorder` | list, node, `place` entry | none |
| `addToDoNext` | `do_next.add` | node, optional `place` entry | none |
| `removeFromDoNext` | `do_next.remove` | node | none |

The `note` of `addListEntry` is withdrawn: a direct call with one is refused, for the user and for agents. As with steps, the sync path and a device running its own queue again still take it (`withdrawn` in `sync-replay.ts`), and what this document says of an entry's note holds there.

### Links, files, history, settings, shorthand, devices (12)

| Function | `op` | Targets | Typed text |
|---|---|---|---|
| `addLink` | `link.add` | from node; a node for `node` and `person` links | `toRef` (a URL, folder, repo, thread), `label` |
| `linkRelated` | `link.related` | two nodes | optional `label` |
| `removeLink` | `link.remove` | link | none |
| `addAttachment` (withdrawn: refused when called directly, still taken on the sync path) | `attachment.add` | a thought or a node | `filename` |
| `startBatch` | `batch.start` | none | `summary` |
| `undoBatch` | `batch.undo` | batch | none |
| `undoOperation` | `operation.undo` | operation (`opId`) | none |
| `setSetting` | `setting.set` | setting key | `value` |
| `addAlias` | `alias.add` | the `(term, expansion)` pair | `term`, `expansion` |
| `removeAlias` | `alias.remove` | the pair | none |
| `createDevice` | `device.add` | none | `name` |
| `revokeDevice` | `device.revoke` | device | none |

### What a device never sends

- **`createDevice` and `revokeDevice`.** The server exposes no route for them; only the command line on the machine that holds the database calls them (`packages/server/src/cli-main.ts`). They write the `devices` table through `recordEvent`, outside the row helpers, and the token hash must never leave the server. A device receives their events (to show device names in history) but never sends them.
- **`seed`.** `openDatabase` runs it as `system` to create Do next with its fixed id, so every copy seeds itself and the ids already agree. It is never sent.
- **`noteDeviceHeard`** (called by `authenticateDevice` and for each sync message) writes `last_seen_at` on the server without an event, and **`takeLastSeen`** writes the server's times on a copy the same way. Neither is an operation.

Every other operation above has a server route and is sent by a device, including `emptyTrash`, both undos, and `setSetting`. An agent's operations come through the desktop's local copy (sync.md, point 7), so they are sent too.

## 2. The full table

The states down the left side are what happened on the other device first. "Self or parent" means the node itself or the topic or area it lives in. "Duplicate" means the other device already did the same operation to the same target.

### 2.1 Editing a node's own row

`renameNode`, `editNode` (body, fields, default type, area kind, privacy), `changeItemType`, `setWindow`, `clearWindow`, `setDeadline`, `clearDeadline`, `setAreaState`, `setProject`, `markDone`, `reopen`, `setWaiting`, `logRoutine`.

| Other device first | A direct call | On the sync path |
|---|---|---|
| Edited the same field | Succeeds and overwrites: the later call wins. | R1: later wins. |
| Edited a different field | Succeeds; both edits stand, because each operation writes only the columns its input names, and `editNode` changes only the keys of `fields` it is sent (U13). `changeItemType` keeps the fields there are and sets the ones it is given over them, key by key. | R1 for each column, and for each key of `fields`. |
| Moved | Succeeds on the node in its new place. | Applies as sent. |
| Item became a topic | Rename, body, fields, privacy, window, deadline, `markDone`, `reopen`, `setWaiting` succeed on the topic (a doable item becomes a project topic, so it keeps a status). `changeItemType` throws `wrong_kind`; `logRoutine` cannot reach this state (a routine cannot be promoted). | Applies where it succeeds. `changeItemType`: SD (`fields` text goes to the Inbox; without any it is dropped). |
| Topic became an item, or an area | Rename, body, window, deadline, privacy succeed. `editNode` `defaultType` and `setProject` throw `wrong_kind`. | Applies where it succeeds; an `editNode` applies without the part that no longer fits. The rest is dropped. |
| Area became a topic | Rename succeeds; `setAreaState` and `editNode` `areaKind` throw `wrong_kind`. | The same. |
| Item became a step | `not_found` for every one. | U4: redirected to the step with the same id where there is a matching operation, else SD. |
| Merged away | Succeeds on the survivor: a rename or a body edit aimed at the loser overwrites the survivor's title or its merged body. `reopen` and `doAgain` aimed at a loser that was done can throw `not_done` because the survivor is open. | U5: status, windows, and deadlines follow to the survivor; typed text goes to the Inbox; structural changes are dropped. |
| Archived, self or parent | Succeeds; it stays archived. | R2: the edit applies, it stays archived. |
| Trashed, self or parent | `is_trashed` for all of them. | R2 (U1): the edit applies, it stays trashed. |
| Removed for good | `not_found`. | SD: typed text (a title, a body, `fields`, `waitingOn`) goes to the Inbox with a note naming the old address; the rest is dropped. |
| Duplicate | `markDone` throws `already_done`; `reopen` throws `not_done`; `setWaiting` on a done node throws `already_done`. The others succeed and write nothing when nothing differs. `logRoutine` twice writes two log rows. | Already in that state: dropped. `logRoutine`: R6, both rows kept, and one deadline (below). |
| Type changed (a task became a routine or a fact) | `markDone` throws `use_routine_log` or `not_doable`; `logRoutine` on a task throws `wrong_type`. | Dropped: no typed text. |

**The date a routine is next due.** `logRoutine` also moves the routine's deadline: to today plus one step for a log of today, where today is the day the operation was made, and otherwise to one step after the newest day in its log, if that is later. The server works it out from its own rows and its own time zone setting, and a device sends no date. So two devices that logged the same routine while apart end on one date, counted from the newer of the two days, whichever reached the server first. A deadline set by hand and a log are two edits of one field: R1, the one that reaches the server later wins, except that a log for a day before the one it was made on, or before the newest one, never moves the date earlier. A log for a day after today, which only an app of an earlier version sends, is taken (`futureLog` in `sync-replay.ts`) and moves nothing. A device whose app does not move the date shows it unmoved until the server's answer, then takes the server's rows as it does for any operation whose effect differs there. Nothing is dropped or refused. A log undone after another log or an edit moved the date, or after another log that left it where this one had put it, is refused with `undo_conflict` (R9). An agent's log that would move the dates of something hidden from it is dropped with `private`, as its `setDeadline` would be.

A relative window's anchor, named by `setWindow` with `kind: 'relative'`: anchor merged, the window counts back from the survivor; anchor trashed or without a date, `invalid_input`; anchor removed, `not_found`. The two refusals are dropped on the sync path, since a window carries no text. A period named by `setWindow` that was archived: succeeds, R2.

### 2.2 Moving and ordering nodes

`moveNode`, `reorderNode`. The order inside a parent is worked out in section 4.5.

| Other device first | A direct call | On the sync path |
|---|---|---|
| Moved it elsewhere | Succeeds. | R4: the move that reaches the server later wins. |
| Edited | Succeeds. | Applies. |
| The node changed level | An item that became a topic, or a topic that became an item or an area, gives `bad_parent` from `moveNode`. `reorderNode` succeeds among its new siblings. | Dropped; it stays where the other device put it. For `reorderNode` this depends on what the device had seen: see "Rules that use the device's base". |
| The new parent changed level | Into a topic that became an area or an item: `bad_parent`. Into an area that became a topic: `bad_parent`. Into a topic that was merged into its area when that area was demoted: lands in the demoted area, now a topic. | U3: an item aimed at a topic that became an area goes to its General topic. The rest is dropped. |
| The new parent was merged away | Lands in the survivor. | Follows the merge. |
| The node was merged away | Moves the survivor. | U5: dropped. |
| Archived, the node or the new parent | Succeeds; a node moved out of an archived area is no longer archived, and a node moved into an archived topic becomes archived. | Applies (R2). |
| Trashed, the node | `is_trashed`. | R2 (U1): applies, and it stays trashed. |
| Trashed, the new parent | `is_trashed`. | Dropped; the node stays where it was. |
| Removed, the node or the new parent | `not_found`. | Dropped. |
| The `place` sibling moved away or is gone | `not_found`, "The item to place next to is not among the siblings". A trashed sibling is still a sibling, so placing next to it works. | U8: placed at the end. |

### 2.3 Creating under a parent

`createItem`, `createTopic`, `resolveAsNew` (item or topic), `resolveAsRelated` with `topicId` (or the related node's topic), `doAgain` (under the finished item's topic), and `demoteTopic`'s destination. `createArea` and `resolveAsNew` as an area name no parent, so only their `place` sibling can conflict (2.2, last row).

| Other device first | A direct call | On the sync path |
|---|---|---|
| Parent renamed, moved, or edited | Succeeds under the parent where it now is. | Applies. |
| Parent trashed (topic, or its area) | `is_trashed`. | R3: the typed text goes to the Inbox with a note naming where it was aimed. For a `resolveAs*`, the thought is already in the Inbox and gets the note. |
| Parent removed for good | `not_found`. | R3. |
| Topic became an item | `bad_parent`; `demoteTopic` into it gives `wrong_kind`. | R3. |
| Topic was in an area demoted with several topics, so it became an item | `bad_parent`. | R3. |
| Topic was the only topic of an area that was demoted | The topic was merged into the demoted area, now a topic; the new item lands there. | Applies: the merge redirect does what was meant. |
| Topic became an area | `bad_parent`. | U3: into its General topic, or the Inbox when there is none. |
| Area became a topic (for `createTopic`, `resolveAsNew` as a topic) | `bad_parent`. | U3: the Inbox. |
| Parent merged away | Created under the survivor. | Follows the merge. |
| Parent archived, itself or its area | Created, and hidden by the archive. | U2: the Inbox. |
| `place` sibling gone | `not_found`. | U8: placed at the end. |

For `doAgain`, the parent comes from the finished item, so its own states matter too: item became a topic, `wrong_kind`; item merged into an open survivor, `not_done`; item trashed, `is_trashed`; item removed, `not_found`. It carries no typed text, so SD drops it; a `thoughtId` it named stays in the Inbox and gets a note.

### 2.4 Adding to a node

`addStep`, `addLink`, `linkRelated`, `addListEntry`, `addToDoNext`, `addAttachment` (to a node), `resolveAsSame`, `resolveAsPart` (step or note).

| Other device first | A direct call | On the sync path |
|---|---|---|
| Edited or moved | Succeeds. | Applies. |
| Item became a topic | `addStep` and `resolveAsPart` as a step: `wrong_kind`. The others succeed on the topic. | U4: `addStep` and part-as-step make an item in that topic. The rest apply. |
| Item became a step | `not_found`. | U4: a thought resolved as the same or as a part is filed under the item that holds the step. The rest is SD. |
| Merged away | Lands on the survivor. | Follows the merge (U5). |
| Archived | Succeeds, except `addToDoNext`, `is_archived`. | R2 (adding to an archived node is an edit of it). `addToDoNext` is dropped. |
| Trashed, self or parent | `is_trashed`. | U1: links, list entries, and files apply. A new step or a thought goes to the Inbox, or stays there, with a note. `addToDoNext` is dropped. |
| Removed | `not_found`. | SD: a step title, a URL and its label, a file go to the Inbox with a note. `resolveAs*` leave the thought in the Inbox with a note. |
| Duplicate | `addLink` and `linkRelated`: `duplicate`. `addListEntry` and `addToDoNext`: `already_listed`. A second resolution of the same thought: see 2.8. | Already in that state: dropped. A label or a note that differs from the one there goes to the Inbox. |
| Done (`addToDoNext`) | `already_done`. | Dropped. |
| Do next full | `do_next_full`. | R7: kept, over the limit. |
| The two ends of a `linkRelated` merged into each other | `invalid_input`, a node cannot link to itself. | Dropped. |

`addAttachment` to a thought succeeds in every state but one: when emptying the trash deleted the thought, the file is dropped.

### 2.5 Archive, restore, trash, empty the trash

| Other device first | A direct call | On the sync path |
|---|---|---|
| `archiveNode` on something archived | `is_archived`. | Duplicate: dropped. |
| `archiveNode` on something trashed, self or parent | `is_trashed`. | U1: applies, and it stays trashed. |
| `archiveNode` under an archived parent | Succeeds; sets its own flag. | Applies. |
| `trashNode` on something trashed | `is_trashed`. | Duplicate: dropped. |
| `trashNode` under a trashed parent | Succeeds; sets its own flag. | Applies. |
| `restoreNode` on something neither archived nor trashed | `not_archived`, including a node whose parent is trashed while its own flag is clear. | Duplicate: dropped. |
| `restoreNode` on something both archived and trashed | Takes it out of the trash only; it stays archived. | Applies. |
| Any of the three, after a change of level | Succeed at the new level. | Applies. After an item became a step, `trashNode` becomes `removeStep` and `restoreNode` becomes `restoreStep` (U4). |
| Any of the three, on a merged-away node | Acts on the survivor: trashing a loser trashes the survivor with everything merged into it. | U5: dropped. |
| Any of the three, after the node was removed | `not_found`. | Dropped. |
| `emptyTrash` twice | The second succeeds and removes nothing. | Applies. |
| `emptyTrash` after the other device restored something | Succeeds; the restored node survives. | Applies. |
| `emptyTrash` after the other device returned a trashed thought to the Inbox, or placed it | Succeeds; the thought survives. | Applies. |
| `emptyTrash` after the other device trashed something new | Succeeds; with no ids it removes the newly trashed node or thought too. | U10: only what the device had seen goes. |

### 2.6 Promote, demote, merge

| Other device first | A direct call | On the sync path |
|---|---|---|
| Duplicate (the same promote, demote, or merge) | `wrong_kind` for a second promote or demote; `cannot_merge` for a second merge, since the loser now leads to the survivor. | Dropped. |
| `promoteItem` after the item became a routine | `cannot_promote`. | Dropped. |
| `demoteTopic` or `demoteArea` after the other device added something a step cannot hold | `not_simple`. | Dropped; the topic or area stays as it is. |
| `demoteTopic` or `demoteArea` into a destination that was trashed | `is_trashed`. | Dropped. |
| `mergeNodes` with a survivor that was trashed | `is_trashed`. | Dropped. |
| `mergeNodes` with a survivor that changed level | `cannot_merge`. | Dropped. |
| `mergeNodes` with a survivor that was itself merged into a third node | Merges into the third node. | The same. |
| Any of them on a target that is trashed | `is_trashed`. | Not an edit (U1): dropped. |
| Any of them on a merged-away target | Acts on the survivor: promoting a loser promotes the survivor. | U5: dropped. |
| Any of them on a removed target | `not_found`. | Dropped. |
| Any of them on an archived target | Succeeds; it stays archived at the new level. | Applies. |

### 2.7 Steps

`editStep`, `tickStep` (and untick), `reorderStep`, `removeStep`, `restoreStep`, and `addStep` for its item's states (2.4).

| Other device first | A direct call | On the sync path |
|---|---|---|
| Step edited (same field) | Succeeds; later wins. | R1. |
| Step ticked | `tickStep` again succeeds and writes nothing; the others succeed. | Applies; a duplicate tick changes nothing. |
| Step removed | `is_trashed`, "The step ... was removed", for edit, tick, reorder, remove. | R2 for edit, tick, reorder: they apply and it stays removed (being removed is a step's trash). A second remove is a duplicate, dropped. |
| Step removed for good (`emptyTrash`) | `not_found`. | SD: an `editStep` title goes to the Inbox; the rest is dropped. |
| Item became a topic (the step is now an item) | `not_found`; `markDone` on the same id works. | U4: `editStep` becomes `renameNode`, `tickStep` becomes `markDone` or `reopen`, `removeStep` becomes `trashNode`, `restoreStep` becomes `restoreNode`. `reorderStep` is dropped. |
| Item merged | The step moved with it to the survivor; every step operation works. | Applies. |
| Item archived | Succeeds. | R2. |
| Item trashed | `is_trashed`; `restoreStep` succeeds, since it does not check the item. | R2: applies. |
| Item removed | `not_found`. | SD. |
| `place` step gone | A removed step is still a sibling, so placing next to it works; one removed for good gives `not_found`. | U8: placed at the end. |

### 2.8 Thoughts

| Other device first | A direct call | On the sync path |
|---|---|---|
| Thought edited | Every operation succeeds. | R1: of two `editThought` calls, the later wins. |
| Resolved (same, part, new, related) | Every `resolveAs*`, `trashThought`, and `doAgain` with this `thoughtId` throws `thought_resolved`. `editThought`, `setThoughtPrivacy`, `addAttachment` succeed. | R5: the first stands. A second that created a new item (`resolveAsNew`, `resolveAsRelated`, `doAgain`) keeps that item, marked as a possible duplicate. A second that created a step or a note, or only counted a repeat, and a `trashThought`: U6. |
| Trashed, or its capture undone | The same. | R5: a filing (`resolveAs*`, `doAgain`) takes the thought out of the trash and applies in full, as if it had been in the Inbox. When its target cannot take it, the thought goes back to the Inbox with a note (R3, SD). A second `trashThought` is a duplicate, dropped. |
| Resolved, then returned to the Inbox | Everything succeeds again. | Applies. |
| `returnThoughtToInbox` on a thought already in the Inbox | `invalid_input`. | Duplicate: dropped. |
| `returnThoughtToInbox` after the node it was filed under was merged | Succeeds, and the repeat count comes off the survivor, where the merge had added it. | Applies (R6). |
| The trash was emptied with the thought in it, or with the node it was filed under | `not_found`: the thought was deleted. | An `editThought` sends the new wording to the Inbox as a new thought, and so does a filing with the title typed for it (SD). Everything else on that thought is dropped. A filing carries no copy of the thought's own text, so that text is gone, and the device that filed it records the drop (U9). |
| Target node of a resolution changed (any state in 2.3 and 2.4) | As listed there; when refused, the thought stays in the Inbox (fact 7). | R3 or SD: it stays in the Inbox with a note. |

`captureThought` names no target and always applies.

### 2.9 Lists

Lists can be archived; they cannot be trashed or removed (there is no operation for it).

| Other device first | A direct call | On the sync path |
|---|---|---|
| List renamed | `renameList` again: later wins. | R1. |
| List archived | Adding, removing, and reordering entries and renaming succeed. `archiveList` again: `is_archived`. | R2; a second archive is a duplicate, dropped. |
| List restored | `restoreList` again: `not_archived`. | Duplicate: dropped. |
| `restoreList` on the list of an archived period | Succeeds, and restores the period with it. | Applies. |
| Entry removed | `removeListEntry` and `reorderListEntry`: `not_listed`. | Dropped. |
| Entry added (duplicate) | `already_listed`. | Dropped. |
| Entry's node merged | The entry moved to the survivor, or was dropped where the survivor was already listed; reordering by the loser's id works. | Applies. |
| Entry's node trashed | Do next drops its entry when a node is trashed, archived, or done, so `removeFromDoNext` gives `not_listed`. A manual list keeps it, and `removeListEntry` and `reorderListEntry` accept it. | Dropped where already gone; applies otherwise. |
| Entry's node removed | Its entries were deleted: `not_found`. | Dropped. |
| `place` entry gone | `not_found`. | U8: placed at the end. |
| `createList` pinned to an area that was trashed, removed, or became a topic | `is_trashed`, `not_found`, `wrong_kind`. | U12: made, and pinned where U12 says. |
| `createList` starting nodes: one trashed, removed, or two merged into one | `is_trashed`, `not_found`, `already_listed`; the whole list is refused. | U12: made with what is left. |
| `createList` rule naming a trashed area | Succeeds: the rule lookups pass `allowTrashed`. | Applies. |
| `createList` by a period rule, the period archived | Succeeds; the rule list is not archived with the period, and holds what the period's own list holds. | R2, as for `setWindow` to an archived period (2.1). |
| `createList` by a period rule, the period's creation undone | `not_found`; the period's row is gone. | SD: the typed title goes to the Inbox with a note. |
| `pinList`, the list pinned elsewhere or made global | Succeeds and overwrites. | R1: later wins. |
| `pinList`, the list archived | Succeeds; it stays archived. | R2. |
| `pinList` to an area that was archived, or merged away | Succeeds; a merged area leads to its survivor (facts 3 and 1). | Applies; a destination follows the merge (U5). |
| `pinList` to an area that became a topic | `wrong_kind`. | U3: pinned to the area that topic now sits in, as `demoteArea` re-pins, with the new name if one was sent. Not when the area was private and the one around it is not, since a list has no privacy of its own (the same check `createList` makes on this path): then SD. |
| `pinList` to an area that was trashed | `is_trashed`. | R2: the pin applies and the area stays in the trash, as U12 does for a new list, so a pin to a private area is not lost when that area was trashed. |
| `pinList` to an area that was removed | `not_found`. | SD: the list stays as it was. A new name sent with the pin goes to the Inbox with a note, private when the area was; without one the operation is dropped. |
| `demoteArea` or `emptyTrash` of a private area, after the other device pinned a list to it (with or without a new name) or renamed, restored, or typed on a list pinned there | Succeeds. Each list in the area is unpinned, archived, and marked `hidden_from_agents` in the same operation (`movePinnedLists` in `lists.ts`), and agents still cannot read it. | Applies. |
| `demoteArea` or `emptyTrash` of a private area, after the other device moved the list out of it: pinned to another area, or made global | Succeeds; the list is not in the area and is untouched. It is as readable as the place the user chose: an open area or global is readable, another private area is not. | Applies. |
| `renameList`, `addListEntry`, `restoreList`, sent for a list that was put away first | Each succeeds; the list keeps the mark and stays hidden from agents. | R2: the edit applies, and the list stays as hidden as it was on the device that sent it. |
| `pinList` to an area, sent for a list that was put away first | Succeeds and clears the mark: the list is as readable as that area (an open one shows it, a private one does not), and stays archived. A name sent with it is saved. The names the list had while it was hidden are in no event or batch an agent reads. | R1: later wins. A pin to an area is the user's own choice of place, as it is in a direct call. |
| `pinList` making the list global, from a device that had not seen it put away | Nothing changes and nothing is written, since the list has no pin already. | The list stays hidden (`putAwayUnseen`). Without a name the operation is dropped with the code `private`, and the device records it as a dropped change. With a name, SD: the name goes to a private Inbox thought with a note and the list keeps its name, as for any pin that cannot be made. |
| `pinList` making the list global, from a device that had seen it put away | Succeeds: a name sent with it is saved, the list keeps the mark. | Applies. |

- **A list whose private area goes** is archived and hidden ("put away"). A list has no privacy setting; agents cannot read it because they cannot read the area it is pinned to. Two operations end an area with nobody choosing a new place for its lists: `emptyTrash` removes it, and `demoteArea` makes it a topic. When agents could not read the area and could read the new place (no pin, or the area the topic went into), each list is unpinned and archived by that operation, with an event, instead of being left global or moved, and its row is marked `hidden_from_agents`. Archiving alone would not hide it; the mark does, and means exactly "agents cannot read this list". It is a column of the row, so undo and redo, a snapshot, and the events a device applies carry it like any other: undoing the demote puts the list back exactly, undoing that undo puts it away again, and undoing a later pin brings the mark back. A restore, a rename, a new entry, or a save that names "global" again leaves the mark. Only a pin to an area clears it, and that area then decides. Nothing that happens to the topic the area became changes it: switching that topic's privacy off does not show the list. An event that holds a copy of the row with the mark set stays hidden from agents for good, so the names a list had while it was hidden do not become history an agent reads when the list is later pinned to an open area. Both orders of arrival are in the rows above. A list in an area agents can read stays global or moves with the topic, and so does a list whose area is demoted into another private area.
- **Not covered:** a note typed on an entry while the list was hidden is in a `list_entries` event, which is judged by the list as it is now, so it becomes readable history once the list is pinned to an open area. The same holds for a list that sat in a private area all along and is then moved to an open one.
- **A new name with the pin.** `pinList` takes an optional `title`, and the List settings form sends a new name and a new pin as this one operation, never as a rename and a pin. The reason is privacy: a list has none of its own, so a name typed for a list going into a private area must not be left on the list when the pin cannot be made. Sent as two operations, the rename would apply and the pin be dropped, and agents could read the name. As one operation the two apply or are refused together; when refused, the name is typed text and takes the safe default, a thought in the Inbox with a note, private whenever agents cannot read the area the pin named. The policy keeps no memory of what it dropped earlier in a batch, so it could not drop the rename after the pin.
- **Not covered:** a rename and a pin made as two separate saves, and a note typed on an entry after a pin that was later dropped. Each is an operation of its own and applies as sent.
- **A removed area** leaves the list where it was instead of unpinning it, as U12 does for a new list. A list that exists already has a place, and making it global could show an agent a list that was pinned to a private area before.
- **A period named by a rule list can stop existing** in one way: undoing the operation that created it deletes the period's row. A rule list that names it stays, is not archived, and reads as empty; it can still be renamed, pinned, and archived. `createList` naming a period that is not there is refused with `not_found`, directly and on the sync path, where the typed title goes to the Inbox with a note (SD).

### 2.10 Periods, carrying, slips

Periods can be archived, restored, and edited; they cannot be trashed or removed. `archivePeriod` archives the period's list with it, and leaves alone the date of a list archived already. `restorePeriod` restores the list when its `archived_at` is the period's own, which is when the two were archived together.

| Other device first | A direct call | On the sync path |
|---|---|---|
| Period archived | `editPeriod`, `setWindow` to it, and `carryPeriod` into it succeed. `archivePeriod` again: `is_archived`. | R2; a duplicate is dropped. |
| Period restored | `restorePeriod` again: `not_archived`. `archivePeriod` succeeds. | Duplicate: dropped. A later archive applies (R1). |
| Period restored, by restoring its list | `restorePeriod`: `not_archived`. | Duplicate: dropped. |
| Period dates edited on both devices, different ends | Both stand. | R1. |
| Period dates edited so that the combined result ends before it starts | `invalid_input`. | SD: a typed title goes to the Inbox; the dates are dropped. |
| `carryPeriod` twice | The second carries nothing. | Applies. |
| `carryPeriod` with `nodeIds`, one already carried, done, or gone | `not_found` for the whole call. | The ones still there are carried. |
| `resolveSlip` after the other device resolved the same slip, or moved its window | `not_slipped`. | U7: the later decision applies, and the slip is not counted again. |
| `resolveSlip` `do_now` with Do next full | Succeeds without adding it (`addedToDoNext: false`). | R7: it is added over the limit. |
| `resolveSlip` on a trashed, merged, or removed node | As 2.1. | As 2.1. |

### 2.11 Links

| Other device first | A direct call | On the sync path |
|---|---|---|
| `removeLink` twice | `not_found`. | Dropped. |
| `removeLink` after the link's node was merged and the link moved | Succeeds; the link keeps its id. | Applies. |
| `removeLink` after a merge dropped the link as a repeat of the survivor's | `not_found`. | Dropped. |
| `removeLink` after either end was trashed | Succeeds. | Applies. |
| `removeLink` after either end was removed | `not_found`; `emptyTrash` deletes their links. | Dropped. |

### 2.12 Settings, shorthand, batches, undo

| Operation and state | A direct call | On the sync path |
|---|---|---|
| `setSetting` on both devices | Later wins. Clearing twice succeeds. | R1. |
| `addAlias` twice | `duplicate`. | Dropped. |
| `removeAlias` twice, or after an add was undone | `not_found`. | Dropped. |
| `startBatch` | Names nothing; always applies. | Applies, with the id the device gave it (4.7). |
| A call into a batch the other device undid | `batch_closed`. | SD: its typed text goes to the Inbox, outside the batch; the rest is dropped. A `captureThought`, or a file for a thought, is applied outside the batch as sent. |
| `undoBatch` or `undoOperation` after the other device changed the same columns, or removed, or built on the rows | `undo_conflict`. After a change to a different column it succeeds. | R9: refused, and dropped. |
| The same undo from both devices | `already_undone` for a batch; `undo_conflict` for an operation. | Dropped. |
| Undo of `emptyTrash` or of a scrub | `undo_conflict`. | Dropped. |

## 3. Cases the summary rules leave open

**U1. What counts as an edit of something trashed (R2).** Edits of the node's own row (title, body, fields, type, window, deadline, status, privacy, project, area state), adding to it (links, list entries, files, the routine log), and moving, reordering, or archiving it. They apply and it stays trashed. Promote, demote, and merge are structural changes and are dropped, and so is adding it to Do next, which is for live things. New content under a trashed node (a new item, a new step, a thought resolved into it) goes to the Inbox, as R3 says for items, so what was typed is seen instead of sitting in the trash.

**U2. A new node under something archived** goes to the Inbox with a note, as R3 does for the trash. Archived and trashed both mean out of view, and a typed thought should not disappear into the archive unnoticed. Edits to archived things still apply (R2), and so does moving something there.

**U3. Creating in or moving into something that changed level.** It follows what the level change itself did with the same things. An item aimed at a topic that became an area goes to the "General" topic its items went to, whose id the new area records (it may have been renamed). If the topic had no items there is no General: a new item goes to the Inbox and a move is dropped. A list pinned to an area that became a topic is pinned to the area that topic now sits in. A new topic under an area that became a topic goes to the Inbox.

**U4. A target that changed between item and step.** The id survives the change, so the operation is redirected to the matching one on the same id: rename to `editStep`, done and reopen to tick and untick, trash to `removeStep`, restore to `restoreStep`, and back the other way. `addStep` to an item that became a topic becomes `createItem` in that topic, where its old steps became items. A thought resolved as same as, or part of, an item that became a step is filed as part of the item that holds the step, with `step_id` set, which is what `demoteTopic` does with that item's own thoughts. Edits with no step equivalent (body, fields, window, deadline, links, list entries, files) take the safe default.

**U5. Operations aimed at a merged-away node.** Adding and status follow to the survivor: new children, steps, links, list entries, files, the routine log, resolutions, done, reopen, waiting, window, deadline. Structural changes are dropped with the code `merged`: trash, archive, restore, move, reorder, promote, demote, merge, project, area state. Title, body, and `fields` edits go to the Inbox with a note. A merge says the two were one thing, so additions belong on the survivor. A structural change aimed at the loser would act on more than the device saw, and a text edit aimed at the loser would overwrite text the device never saw. A privacy edit that makes the loser private makes the survivor private; one that makes it public is dropped.

**U6. The second resolution of a thought created a step or a note, or counted a repeat.**
- `resolveAsSame` is dropped: one thought is one repeat, and it is already counted where the first put it.
- `resolveAsPart` keeps its step or its appended note, unmarked, so that what each device made is kept, as R5 does for items. A step cannot carry a link, so it cannot be marked.
- `trashThought` is dropped: the thought stays where the first put it.

**U7. The same slip resolved twice.** The second decision's window (or archive) applies as an ordinary edit, as R1 says for a window, and the slip is not counted again, since a slip is one event. If the second was `do_now`, it also adds the node to Do next, over the limit if need be (R7).

**U8. A `place` that names a sibling no longer there.** The thing is placed at the end, for every operation with a `place`. It lands in the right parent; only the order is off. A sibling that was merged into another sibling is followed to it.

**U9. What the device shows when the server dropped or refused one of its operations.** The device already showed the change as made. There is no popup and no Inbox entry, since there is no typed text to keep. When the server's state already matches what the device meant, nothing is shown. A dropped change the user would notice, a refused undo among them, shows as a quiet line under What changed.

The device keeps one small row for each such drop in `sync_dropped` and the screens read them with `listDropped` ([sync-design.md](sync-design.md), "Dropped changes"). "Would notice" is decided on the device: once the dropped operation's effect is out of the copy and the server's state is in, the device asks whether what the operation asked for is so all the same. `asAskedOf` in `packages/core/src/sync-asked.ts` says for every operation how that is told, and a test fails for an operation with no entry. Where the server has a check of its own for "already done" (4.8), the device asks the same one. For the rest it compares the rows with what was asked: the same link with the same label, a node already on Do next, an entry or a link already gone, a trashed thing the other device has removed for good. A thing trashed here whose creation went to the Inbox is not gone, since the thought standing in for it is still there, so that drop is recorded. For an operation that makes something new, places something among its neighbors, or scrubs, no state answers the question, so its drop is recorded. If what was asked is so, nothing is recorded. A stale edit of a scrubbed place (`scrubbed`) and an operation the server already has (`duplicate_operation`) are never recorded, and neither is a change to a thing that is no longer there. A refused undo is recorded, unless the batch or operation was already undone on the other device or never reached the server's log.

**U10. Emptying the trash removes only what the device had seen in its trash.** It is the one change that removes rows, so what another device trashed or typed meanwhile is kept. See "Rules that use the device's base".

**U11. The Do next limit blocks on one device and never at the server.** `addToDoNext` refuses at the limit on the device, which keeps it a working limit. The server's check could only throw away a change the user already saw made, so on the sync path the addition is kept.

**U12. A new list whose pin or starting nodes are gone** is created anyway. Starting nodes that are removed are skipped, trashed ones are included, and each merged node is taken once. It is pinned to an area that is trashed, to the area a demoted area now sits in (as `demoteArea` re-pins), or to nothing if the area was removed. When that area was private and agents could read the list in its new place, the title goes to a private Inbox thought instead. A list is a set of pointers, and nothing in it is lost by skipping one that points nowhere.

**U13. Each key of `fields` is a field.** `editNode` changes only the keys it is sent, and a key sent as null is deleted. So two devices editing two keys (a person's birthday and how the user knows them) both keep their edit, as R1 says for fields.

## 4. Specific cases

### 4.1 Do next over its limit

A direct call refuses any add to the system list once its entries number `do_next_limit` or more: `do_next_full`. The count includes hidden entries. It also refuses an archived node (`is_archived`), a done node (`already_done`), and one already listed (`already_listed`). Three operations reach it: `addToDoNext`, `addListEntry` with the Do next id, and `resolveSlip` with `do_now`, which catches `do_next_full` and succeeds without adding (`addedToDoNext: false`).

On the sync path the limit is not checked for any of the three. The other refusals stay: a done or archived node never goes on Do next, and `already_listed` is a duplicate.

`getDoNext` reports `room`, never below zero, and `over`, how many entries are past the limit. Lowering `do_next_limit` below the count makes a list that is over as well. For an agent both are counted from the entries it sees, so neither reveals a hidden one.

### 4.2 The same Inbox thought resolved two ways

Every resolution checks that the thought is in the Inbox first, and a resolved or trashed thought gives `thought_resolved`. Each runs in one transaction, so in a direct call the refusal also undoes whatever it had made.

A trashed thought is not a resolved one on the sync path. Emptying the trash deletes, so what another device chose to keep must not be left there: a filing runs on a trashed thought as it does on one in the Inbox (`trashedThought` in `sync-replay.ts`), files it, and counts the repeat. The result is the same whichever arrives first. It does not matter whether the thought was moved to the trash or its capture was undone. A device running its queue again does the same, so the thought does not leave its place on the screen while the server's answer is on its way. Undoing the filing puts the thought back in the trash, where it was.

On the sync path a `resolveAsNew`, `resolveAsRelated`, or `doAgain` that meets `thought_resolved` still creates its node (with its links), leaves the thought as the first resolution left it, and marks the node. `resolveAsSame`, `resolveAsPart`, and `trashThought` follow U6.

**The mark** is a `node` link in both directions, labelled `possible duplicate` (`POSSIBLE_DUPLICATE_LABEL`), between the new node and the node the first resolution filed the thought under. `getWarnings` lists those pairs as `possibleDuplicates`. Merging the two drops a link from the survivor to itself, so the mark goes away with the merge. Removing the link clears it too.

### 4.3 A new thing aimed at a parent that is gone or changed

Under R3 and SD, the server creates an Inbox thought (or, for a resolution, keeps the thought already there) and attaches a note (`thoughts.note`), in the same transaction. The note holds what the operation was meant to make, the address it was aimed at (`Area › Topic › Item`, built from the last stored row even after the target is gone), what happened to that place, and any typed detail the thought's text does not carry. The thought's `source` and `device` are those of the operation. It is private unless agents could read everything the operation names, so a redirect out of a private topic stays private. Agents are never given the note itself, on any thought.

| Operation | Thought text | Note |
|---|---|---|
| `createItem` | its `title`, then its `body` after a blank line if there is one | "A new item (type) for Area › Topic", the reason, and any `fields` as key and value |
| `createTopic` | its `title`, then its `body` | "A new topic for Area", project or not, its default type, the reason |
| `resolveAsNew` (item or topic) | unchanged; the thought is already in the Inbox | the same as above; the `as.title` if one was typed |
| `resolveAsRelated` | unchanged | "A new item related to Area › Topic › Item", the target topic if one was named, the typed `title` |
| `resolveAsPart` | unchanged | "Part of Area › Topic › Item" (as a step or a note), the typed step `title` |
| `resolveAsSame` | unchanged | "Same as Area › Topic › Item" |
| `addStep` | the step `title` | "A step of Area › Topic › Item" |
| `addLink` (URL, folder, repo, thread) | the `toRef` | "A link on Area › Topic › Item", the `label` |
| `addAttachment` to a node | "File: filename" | "Attached to Area › Topic › Item"; the attachment record moves to the new thought |
| `doAgain` with a `thoughtId` | unchanged | "Do again: Area › Topic › Item" |
| `renameNode`, `editNode`, `editStep`, `setWaiting` on a removed target | the new title, body, step title, or `waitingOn` | "A new title for" (or "New notes for") the address, the reason |
| `createList` that still cannot be made | the list `title` | "A new list pinned to Area" |

Creating operations with no typed text to save are dropped when they cannot apply: `doAgain` without a thought (it copies the old title), `linkRelated` without a label, `addToDoNext`, `addListEntry` without a note, `logRoutine`, `promoteItem`, `promoteTopic` (its General topic), `demoteTopic`, `demoteArea`, `mergeNodes`. `createArea`, `createPeriod`, `startBatch`, and `captureThought` name no parent, so they always apply.

### 4.4 Counts

Every counter in the model, and how replaying the operation at the server adds up (R6):

| Counter | Changed by | At the server |
|---|---|---|
| `nodes.repeat_count` | `resolveAsSame` (+1), `returnThoughtToInbox` of a `same` thought (−1, not below 0), `mergeNodes` (adds the loser's to the survivor's) | Each reads the count stored at the server and writes from it, so two repeats on two devices give +2. A device never sends a count. |
| `nodes.slip_count` | `resolveSlip` (+1), `carryPeriod` (+1 for each slipped item it carries) | Read at the server. A second `resolveSlip` on the same slip is not counted (U7); a second carry finds nothing left to carry. One slip counts once. |
| `routine_log` rows | `logRoutine` | Each call inserts a row. The deadline it moves is counted from the newest row, not from the number of them. |
| "Done again" occurrences | `doAgain` | Each call creates an item linked to the finished one, and `getWarnings` counts them. Two devices doing the same finished thing again make two open copies; R6 keeps both. |
| Do next entries | the Do next additions | See 4.1. |

`done_at`, `captured_at`, and the routine log's `done_at` default to the operation's `now` (see 4.7). No counter is computed on the device and sent as a value, so replay never overwrites.

### 4.5 Order

**How positions are made.** A position is a fractional index string (`position.ts`): `positionBetween(a, b)` returns a string strictly between `a` and `b`. Every operation with a `place` input (`start`, `end`, `{ before: id }`, `{ after: id }`) computes the position at the time it runs, from the siblings stored then (`positionFor` in `rows.ts`). Node siblings include trashed, archived, and merged-away rows (`nodeSiblings`), steps include removed ones, and list entries are keyed by node id.

**Replay at the server.** The device sends `place`, not the position, so the server computes the position against its own siblings. Two devices that both append to the same topic get two different positions at the server, in the order the server received them; the device's local positions may differ and are replaced by the server's.

**`place: { after: X }` when X moved or is gone.** A direct call gives `not_found`, "The item to place next to is not among the siblings". A trashed X is still a sibling and works, as does a removed step. The sync path places it at the end (U8).

**Two siblings can have the same position, through undo.** Items A, B, C at `a0`, `a1`, `a2`. B moves to another topic. A new item placed after A gets `a1`, B's old position, because the midpoint between `a0` and `a2` is computed the same way. Undoing B's move restores B's old position, `a1`, and the undo's check passes because B's own row did not change since. The topic now holds two siblings at `a1`. Reads break the tie by id (R8), and placing something next to a member of such a pair puts it at the edge of the pair.

**Every read that lists things gives the same order on every copy.** Siblings sort by position, then id, and a read that sorts nodes from different parents ends on the id after the position. Thoughts, links, attachments, and a routine's log are ordered by time, then by the `seq` of the event that created the row, then by id; none depends on where a row sits in one file.

### 4.6 Undo

`invertEvent` compares the row as it is now with the row the event left, column by column (ignoring `updated_at`), and refuses the whole undo when a column the batch changed has changed since, when a row it created was changed or has gone, when a row it removed exists again, or when the reversal would break a constraint (a child added to a created row). A change to a different column does not block it. A second undo of the same batch gives `already_undone`; a second undo of the same operation gives `undo_conflict`. An agent may undo only work written under its name from the same device.

**A refused undo the device already showed as done.** The device's local copy ran the undo against what it had, which did not yet hold the other device's change, so it succeeded locally. When the server refuses it, the device puts back the server's state: the undone change reappears. It is recorded as a dropped change (U9), and nothing goes to the Inbox, since an undo carries no typed text.

**Emptying the trash and a scrub cannot be undone.** Both remove text from the log, so `undoOperation` of either, and `undoBatch` of a batch that holds either, is refused with `undo_conflict`.

### 4.7 Ids and time

**Ids come from the operation's id.** The device chooses the `opId`, and the ids an operation creates are derived from it, in a count separate from the one for event ids, since the number of events an operation writes can differ between a device and the server. So the same operation gives the same rows on both, and a later operation of the device can name an id an earlier one created (a step on a new item, the batch it opened, an undo of its own operation). The server refuses an operation whose `opId` it has already applied, so a resend after a lost reply applies once. How the ids are derived is in [packages/core/README.md](../packages/core/README.md), "Operation ids".

Row ids each creating operation makes, in order:

| Operation | Ids |
|---|---|
| `createItem`, `createTopic`, `createArea` without starter topics, `captureThought`, `logRoutine`, `addStep`, `addLink`, `addAttachment`, `startBatch` | 1 row id |
| `createArea` with starter topics | the area, then one topic per starter (role 6, asset 4, area 3, others 0) |
| `resolveAsRelated` | the item, then two link ids |
| `resolveAsNew` | as the create it makes |
| `resolveAsPart` as a step | the step id |
| `doAgain` | the item, then two link ids |
| `linkRelated` | two link ids |
| `createPeriod` | the period, then its list |
| `createList` | the list (entries have no id) |
| `promoteTopic` | General's id, when the topic held items |
| `promoteItem`, `demoteTopic`, `demoteArea` | none: rows that change level keep their ids |
| `createDevice` | the device id, and a random token (never synced) |

Every other operation creates no row ids, only event ids.

**Where time enters.**
- `tx.now` (from `ctx.now`, else the wall clock): every `created_at` and `updated_at`, `archived_at`, `trashed_at`, `done_at` (unless `markDone` or `logRoutine` is given one), a step's `done_at` and `removed_at`, `captured_at` (unless given), a list entry's `added_at`, a batch's `started_at` and `undone_at`, and a period's and a list's `archived_at`.
- `tx.today` (the date of `now` in the effective time zone): `resolveSlip` (whether the node has slipped, and the day window `do_now` sets), the "pulled forward" mark on a Do next entry, and `carryPeriod` (which items have slipped).
- So the device sends its `now` with each operation, and the server runs it with that `now`, within the bounds in [sync-design.md](sync-design.md), "Ids and time". Event `at` then records the device's time, while `seq` records the server's order.
- The time zone is the `timezone` setting, which syncs. While it is unset every copy uses the server's default zone, not its own machine's, so "today" is the same day everywhere.

### 4.8 Codes that mean "already done"

These are treated as a dropped duplicate, not an error, when the target is in the state the operation asked for: `already_done`, `not_done` (reopen), `is_archived` (archive), `is_trashed` (trash of something trashed), `not_archived` (restore), `already_listed`, `not_listed`, `duplicate`, `thought_resolved` for `trashThought` and `resolveAsSame` (U6), `invalid_input` from `returnThoughtToInbox` on a thought in the Inbox, `already_undone`, `cannot_merge` when the loser already leads to the survivor, and `wrong_kind` from a repeated promote or demote. The same codes are raised for other reasons too (`is_trashed` on an edit, for example), so the policy checks the target's state and not the code alone.

## Rules that use the device's base

The table above decides each cell by what the server holds when the operation arrives. Four rules also need to know what the sending device had seen when it made the operation.

Each operation carries `base`: the last server `seq` the device had applied when the operation was made, and 0 before its first sync. The device had seen every event up to its base, and every event of its own earlier operations, because its queue goes out in order. Every other event it had not seen. The policy receives the base as `baseSeq` in the operation context. An operation that does not say (the HTTP API cannot) is taken to have seen nothing for rules 1 and 3, and rule 2 does not apply to it.

| # | Rule | Reads | Outcome |
|---|---|---|---|
| 1 | **Text aimed at a place a scrub erased.** The places are the columns the operation writes typed text into, the text of every thought it names, and the text of a thought standing in for a row whose creation went to the Inbox. | The scrub records in the log (`thought.scrub`, which list every row and column erased) that the device had not seen. Never what the place holds: the mark typed by hand is only text. | Not seen: dropped with code `scrubbed`, and its text is kept nowhere. This is the one exception to "no typed text is lost", because the text may be the very text that was scrubbed. Seen: applied like any other operation. |
| 2 | **Emptying the trash** (U10). | Every event the device had not seen that trashed something, or that made, moved, merged, filed, or typed text into something the emptying would delete. | See "What emptying the trash keeps" below. The result is the same whichever device reaches the server first. |
| 3 | **A new order for a node that changed level** (2.2). | Whether an event the device had not seen changed the node's kind. | Not seen: dropped (`wrong_kind`); the node stays where the other device put it. Seen: applied among its new siblings. Device clocks play no part. |
| 4 | **A list made global after it was put away** (2.9). | Whether an event the device had not seen set `hidden_from_agents` on the list. | Not seen: the list stays hidden; the operation is dropped (`private`), or a name sent with it goes to a private Inbox thought. Seen: applied, which saves a name and changes nothing else. Either way agents cannot read the list. |

**What emptying the trash keeps.** It deletes for real what the device had seen in the trash. Everything else is kept:

- **Something another device put in the trash after the base stays in the trash.** This holds whether the emptying names ids or not, and for a removed step and a trashed thought as for a node. The last change that put it there decides: one the device saw trashed, that was then restored and trashed again unseen, stays. One that sits under something the device did see trashed goes with it.
- **Text typed unseen goes to the Inbox.** A node made, moved or merged there unseen, with everything under it, and text typed unseen (titles, notes, fields, step titles, link labels, list-entry notes, a thought's new wording) go to new Inbox thoughts with a note. A thought filed there unseen comes back to the Inbox. A file attached unseen is kept on an Inbox thought named for it.
- **What the server added unseen to the note of a thought that goes is kept** as a new Inbox thought. A thought in the trash can still stand in for something whose creation went to the Inbox, and what is typed for that thing later joins its note. The note the device had seen goes with the thought.
- **A note written unseen is kept.** When the server sent another device's text to the Inbox with a note about something now emptied, and the emptying device had not seen that note, the note stays: it may hold typed text that is nowhere else (a step's title typed with a thought). The address of the emptied place is taken out of it ("something no longer there"), under every title the place and what it sat under have had in the log, so a rename or a move made since does not leave an old title behind. The line that said the place is in the trash is removed, and a line says why the note was kept. The text typed with it, or later for the same thing, is not changed, even where it holds the same words as a title or a whole address. Another place the note names keeps its address while it is still there. A note the device had seen is erased with the place. That holds too for a thought filed there unseen: it comes back to the Inbox, without the old note the device had seen. A note with one part the device had seen and one it had not is kept whole.
- **Privacy.** A kept thought is private unless agents could read everything its text was about. That is the node it sat on; for a thought's new wording or a file, the thought and where it is filed; for a link, both ends; for a list entry, the node, the list, and the list's area. Anything that cannot be judged counts as private. This is the rule the conflict policy uses for the thoughts it writes (`refsReadable`), so both orders of arrival give the same privacy.

**A scrub, and a trash emptied on another device.** These meet rule 2:

- **A copy in the Inbox is scrubbed with its place.** When a scrub erases a node or step place, a thought whose note is about that node or step (or one under it), and whose own text holds a wording of the scrubbed thought, loses those copies too. This is the device's own edit of the place, sent to the Inbox because the place was trashed or emptied meanwhile. The scrub's record lists it, so every device and the rewrite of the log cover it. The notices a scrub writes are not copies: a second scrub of the same place, or emptying it from the trash, leaves their text and explanation as they are.
- **A scrub whose thought the trash took still runs, when the device had not seen the trash emptied.** This does read the base: the emptying that removed the thought must be an event the device had not seen. In every other case the answer is `not_found` and nothing is erased: a scrub with no base (the HTTP API, the command line), one from a device that had seen the emptying, and one from the device that emptied the trash. When it does run, the thought's own text went with the trash. The places chosen with it have not, so the scrub erases them and answers `applied`. No wording of the thought is left to check a place against, so each chosen place is erased whole (the device that chose it had checked it), and a private Inbox thought says that a whole place was erased. It quotes nothing and names the place by its id. There is one for each row, and none for a place that was empty or already erased. A place another device changed unseen keeps what it holds, loses its history, and the user gets the private notice that a place kept its text. Inbox copies are found by comparing with what the chosen places held. When a chosen node or step is gone too, the thought the scrubbing device's own operation made for it is erased whole. A thought that is missing for any other reason is still `not_found`, and the scrub is dropped.
- **The two orders can differ here.** When the scrub reaches the server first, the thought's text is there to compare with: only the copies are erased, the rest of the place stays, and there is no notice. When the emptied trash comes first, the whole place goes and the notice is written. The scrubbed text is gone in both. All copies hold the same in each.

Two limits apply to all four.

- **The base is the device's own word.** The server lowers a base that is ahead of its log. A wrong base makes the server more or less cautious about that device's own operations and nothing else.
- **Nothing an agent may read depends on the base.** An agent's operation that names something it cannot read is answered as for a thing that is missing, whatever the base says and whatever happened to the thing.

The same scrub rule runs on the device when it runs its queue again after new server events: a queued operation that is stale after a scrub the device has now applied is skipped there, and listed as failing with code `scrubbed` until the server's answer removes it. An agent's queued operation follows the second limit there too: where the agent can no longer read what the operation names, it is not listed as `scrubbed`. It is run, and refused as for a thing that is missing, which is what the server answers. Rule 3 does not run on the device at all.

The device also gives each queued operation its stored base when it runs it again. So a queued emptying of the trash leaves what another device trashed or typed unseen, and a queued scrub follows the rules above, as the server will do.

A queue carried through the upgrade that added the base (schema version 8) takes the copy's last applied `seq` as the base of every operation in it. That is the best estimate there is. 0 would mean "had seen nothing": a rename typed after seeing a scrub would be dropped, and a queued emptying of the trash would delete nothing another device had made.

**An operation that has another name now.** Moving a thought to the trash was `archiveThought` up to schema version 10. The upgrade to version 11 renames it in a device's queue, and the Android app renames it when it puts changes back from its journal. An `archiveThought` that still reaches the server is run as `trashThought` (`currentOperationName` in `operations.ts`).
