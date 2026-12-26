# Sync and offline

How the desktop app, the Android app, and the server stay the same. How the code does it is in [sync-design.md](sync-design.md), and the rule for every operation is in [sync-operations.md](sync-operations.md).

## What it gives

- With no connection, on a computer or a phone, the app still opens, shows everything, and takes changes. This holds after restarting the app.
- Changes made offline stay on the device until a connection returns, then go out on their own.
- With both apps open and online, an edit on one shows on the other almost instantly.
- Sync stays under the hood. A change shows as made, on that device, at once. The app never shows a queue or a list of pending changes. It shows a small mark when the device is offline or sync has stopped.

## How it works

1. **A local copy on each device.** Each app keeps a full copy of the data and reads and writes only that copy. It opens and works with no connection.
2. **Changes apply locally first.** A change is applied to the local copy at once and remembered for sending.
3. **A WebSocket while online.** Each change goes to the server as one small message the moment it is made. The server applies it and pushes it to every other connected device.
4. **Catch-up by number.** The server gives every change it accepts the next number in one counter (the `seq` column of the event log). Each device remembers the last number it received. On reconnect it asks for everything after that number and sends what it made.
5. **The server is the only judge.** A device sends "do this operation", not "set this row". The server runs it through the same `packages/core` rules as any other change, so a synced change cannot break the three-level tree or the privacy rules. The server's order is the order.
6. **Each change names its device.** The server records the device a change came from, taken from the connection's token as it is for an HTTP request, beside the actor (`user` or `agent:<name>`). Every event carries it as `device: { id, name }` (null only for the system's own changes and those made at the command line). A device cannot name another device.
7. **The desktop's agent tools use the desktop's local copy**, so an agent's changes sync like the user's and work offline too. See [agent-tools.md](agent-tools.md).
8. **Each device knows when the others were last heard from.** The server notes when it last heard from each device and tells every connected device, for the list in Settings. This is no change: it has no number, is not in history, and cannot be undone.

A device holds everything. Privacy hides things from agents, not from the user's own devices.

## Speed

- **On the device in use:** instant. The change is applied locally and does not wait for the network.
- **On the other device:** one trip from the first device to the server and back out.
- **A large batch:** compressed messages of bounded size. Events on the wire carry only the fields that changed, not a full copy of the row before and after.

## When two devices disagree

"Later" means the change the server receives later. No conflict ever opens a dialog. Anything the server had to redirect appears as an ordinary Inbox entry and in history.

| Conflict | Rule |
|---|---|
| The same field edited on both devices | The later edit wins. The other stays in history. |
| An edit to something archived or trashed on the other device | The edit applies. The thing stays archived or trashed. |
| A new item added under something that was trashed, removed, or turned into an item on the other device | The new item goes to the Inbox with a note naming where it was aimed. |
| The same item moved to two different places | The later move wins. |
| The same Inbox thought resolved two different ways | The first to reach the server stands. If the second created a new item, that item is kept and marked as a possible duplicate. Moving the thought to the trash is not such a way: a filing that arrives later takes it out of the trash and applies in full. |
| Counts, such as repeats | They add up. Neither overwrites the other. |
| Do next goes over its limit | Both additions are kept and the list shows it is over. |
| Two items inserted at the same spot | A fixed tie-break by id, so both devices show the same order. |
| Undo of a batch whose rows changed on the other device | The undo is refused (`undo_conflict`). The user may undo any batch from any device. An agent may undo only its own batch, and only from the desktop it ran on. |

**The safe default.** If a change cannot be applied and no rule above covers it, its content goes to the Inbox with a note saying where it was aimed. An unplanned case costs one extra thing to sort, never a lost thought.

A change with no typed text that cannot be applied is dropped, and the device takes the server's state. When the user would notice, it shows as a quiet line under What changed.

## Scrubbing a secret

- **What it does.** If a password or key is captured by mistake, the user can scrub it. A scrub replaces the text in the thought, and in every copy of it in the history log, with a "scrubbed" mark. It records that a scrub happened, so history shows that something was removed. Other places that hold the same text (a title, a body, a step) are offered, and the ones chosen are scrubbed too.
- **The user's only.** An agent can never scrub.
- **It reaches every copy.** The text is in the server's log and in the local copy on each device. A scrub is carried to all of them, including a device that was offline when the scrub happened and catches up later.
- **It breaks append-only on purpose.** The log is otherwise never changed, except when the trash is emptied, which removes text in the same way.
- **Backups.** A scrub removes the backups the server made before a migration, when they still hold the text. Any other copy of the database made before the scrub holds it until that copy is deleted. When such a backup is put back and a device gives the server the record it lost, the scrub is carried out again ([restore.md](restore.md)).

## When the server is put back from a backup

The server then holds less than the devices do. One command on it, `atlas restored <device name>...`, names the devices to take the missing changes from, and Atlas is opened on those devices. The server compares what they hold, takes back the changes it lacks once they agree, and then everything syncs as usual. Until that is done the server takes no change from anyone, and each device keeps its own in its queue. If the command is forgotten, the server stops by itself when a device shows that it holds more. Running it before the server starts is the safe order. All of it is in [restore.md](restore.md).

## How every case gets covered

1. **A finite table.** Core has a fixed list of operations. [sync-operations.md](sync-operations.md) sets each of them against each thing that could have happened to its target on the other device: edited, moved, changed level, merged, archived, trashed, or removed for good.
2. **A test for each cell.** Each rule in the table has a test.
3. **A random test.** Two simulated devices make random changes while apart, then sync. The test fails unless both devices end up identical, no rule of the tree is broken, and no text that was typed has disappeared.
4. **The safe default above**, for anything else.
