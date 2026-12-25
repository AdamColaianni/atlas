# Restoring the server from a backup

What happens when the server comes back holding less than the devices do, and how to restore it. It adds to [sync.md](sync.md). How the code does it is in [sync-design.md](sync-design.md), "Restoring the server", and the command is in [the server's README](../packages/server/README.md).

## The case

An example, used throughout:

1. The server's disk dies on Tuesday. Sunday's backup is put in place and the server is started.
2. The server's record of changes now ends on Sunday. The laptop's copy still holds Monday and Tuesday, because a device keeps every change the server confirmed to it, with its number and its full contents.
3. The server gets Monday and Tuesday back from the laptop, every device carries on, nothing is lost, and nothing is typed again.

The same case arises if a power cut takes the last changes the server had confirmed. The server forces each change to disk before confirming it, so that should not happen, but the answer is the same if it does.

## What to do

1. Stop the server. Put the backup in place.
2. With the server still stopped, turn off any device you do not hold any more (`atlas device revoke old-phone`), and add any that needs a new token (`atlas device add laptop --kind desktop`).
3. Still with the server stopped, name the devices to take the missing changes from:

   ```
   atlas restored laptop phone
   ```

4. Start the server and open Atlas on those devices. Each one shows "Bringing the server up to date" in its header, then syncs as usual.
5. Run `atlas restored --status`. When the restore is done it lists every device that can still connect. Revoke any you do not hold.

Name every device you still use and hold. Nothing is written until all of them have connected. If one cannot come online, run the command again without it.

**The command comes before the start.** It also works with the server running, but until it is run the server is open, and what it hands out then cannot be taken back. A device added or revoked after the command is always safe: other devices hear of it when the restore is done.

## The backups the server makes itself

Before a new version migrates the database, the server copies it beside the file, as `atlas.db.before-v<schema version>-<UTC time>.bak`, and keeps the newest three ([the server's README](../packages/server/README.md), "Before a new version changes the database"). One of them can be the backup in the steps above:

1. Stop the server. Keep a copy of the present `atlas.db` if it opens: it may hold changes no device has.
2. Copy the backup over the database (`cp atlas.db.before-v10-….bak atlas.db`), and remove `atlas.db-wal` and `atlas.db-shm`. The file has to belong to the user the server runs as.
3. Choose the version of Atlas to start. The one that ran before the update opens the backup as it is. The newer one makes a backup and migrates again.
4. If any device has synced since the backup was made, name the devices with `atlas restored` before the server starts, as above, with the version chosen in step 3. If none has, start the server.

An older version of Atlas may not be able to take changes back from an app that is newer than itself. When the update was not the fault, restore with the newer version.

These backups are on the server's own disk, so they do not help when that disk dies. That takes a copy kept somewhere else.

## What the server does

**While it waits.** From the command until it has caught up, the server takes no new changes from anyone: not from devices, not from the HTTP API, not from the command line. Devices keep working and keep their changes queued, as they do offline. A device that is not named shows "The server is being restored" and waits.

**Adding and revoking a device still work meanwhile,** because a laptop may need a new token before it can give anything, and a lost device must be turned off at once. History gets those events after the changes that came back, so they do not take a lost change's number. For the same reason the command moves such events aside when they are already at the end of the server's history and no device has been sent them. A new device whose name turns out to belong to one that comes back is renamed, for example to `laptop-2`.

**Comparing first.** Each named device that connects says how far its record goes, and sends a digest (a short fingerprint) of every change it holds past the backup's last one. The server checks that the device holds the backup's last change too, and compares the digests with its own changes and with every other named device's, over the numbers both hold. Text that one of them has scrubbed is not compared, since it is gone there. If any two differ, the server writes nothing, `--status` says which two and from which change on, and the server stays closed until the command names fewer.

**Taking the changes back.** When every named device has connected and none differ:

1. The device that holds the most sends every confirmed change after the server's last, in order, in bounded batches. The others hold the front part of the same record.
2. The server checks that each change is the one the device showed, that none is past the newest it said it holds, and that a change to a device only adds one or revokes one. A revoked device is never turned on again this way.
3. The server writes each change as the device holds it, under its original number, the same way a device applies changes from the server. The rules are not run again. Text scrubbed since is already gone from it, and a token never comes with a device.
4. The server rebuilds its list of answered operations from those changes, so a device that sends one of them again is told it was already done.

**When it is done.** Once every named device has connected and has nothing more to give, the server takes changes again. A named device that turns out to be revoked in the record that came back is not waited for. Devices send their queues, and everything syncs as usual. `atlas restored --status` shows where it stands: which named devices have connected, which disagree, how many changes each gave, and at the end which devices can still connect.

## If the command is forgotten

The server notices when a device connects that holds more than the server has. It does not take the device's word for it: it asks for a change it lacks that follows one it holds. When the device shows one, the server stops taking new changes from everyone, and every device shows "Server is behind this device · Sync stopped", also one that holds nothing more. Nothing is deleted anywhere. It stays that way until the command is run. After the command each device notices within about 30 seconds, or at once when Atlas is opened on it.

An app older than the server cannot show this, so it does not stop the server. Update the apps with the server.

If the server had already made changes of its own by then (a phone sent its queue, or a device was added and a connected phone heard of it), `--status` says so. The lost changes can then only go to the backup: see "When the records disagree".

A device that a restore was finished without does not stop the server again: the restore went on without what only that device holds, and one device that can never be reconciled would otherwise stop everyone each time it connects. It is like any other again once its newest change is one the server holds too.

The server stops at once because, if it kept taking changes, its record and the laptop's would grow apart from Sunday on, and nothing could join them.

## What does not come back

The devices hold the changes. A few things live only on the server, and what was made of them after the backup is gone:

- **Device tokens.** A device added after the backup comes back in the list, but its token does not, since no device ever holds one. Revoke the old entry, add the device again (`atlas device add`), and enter the new token in its settings; the app keeps its copy and its queued changes. If the laptop itself was added after the backup, add it again first and name the new device in the command.
- **Changes the server could not run and kept aside** (the `atlas kept` list), for those kept after the backup.
- **Changes no device ever received.** If every device was offline when a change was made through the HTTP API, only the server had it.

## Scrubbed text and the emptied trash

A backup made before a scrub holds the scrubbed text. The backups the server makes before a migration are therefore removed by a scrub or an emptied trash when they still hold what it erased. A copy you made and keep anywhere else holds the text until you delete it.

- **A scrub made after the backup is made again.** The laptop's record holds the scrub, with the text already gone from the laptop's own copy of every change. When the server takes that record back, it reaches the scrub and erases the text from its own rows and its own history, as a device does when a scrub reaches it. A device that has the scrub never sends the scrubbed text. The server takes the changes from the device that holds the most, so an older copy that still has the text does not send it either.
- **The trash emptied after the backup is emptied again**, the same way.
- **If no device gives its record back,** a scrub made after the backup is undone on the server by the restore, as in any restore. The command's status says how far the server caught up.
- **A scrub still in a device's queue** when it gives its record: the server never learns the scrubbed wording, so it cannot tell which part of a chosen place held it. It erases the whole of each chosen place, with its history, and a private Inbox thought says so. A place another device changed since is kept, and the Inbox thought says to check it.

## A device revoked after the backup

On the restored server that device is not revoked yet, because the revocation happened after Sunday. Its token works until the server takes the revocation back, or until you revoke it again. If no named device had heard of the revocation, it does not come back at all.

- This is why the command names devices. While the server is being restored it talks only to the named ones, so a lost phone revoked on Monday cannot connect, hand the server anything, or read anything.
- If the command is forgotten, the server stops taking changes as soon as a device shows it is ahead, but a revoked device could read until then. Running the command before the server starts closes that gap.
- When the restore is done, the command and `--status` list every device that can connect, with when it was added and last seen. Revoke any you do not hold.

## When the records disagree

This happens when the restored server made changes before a device that was ahead connected. For example the phone, last synced on Saturday, sent its queue first, or a device was added on the running server and the phone heard of it. Then the server's Monday is not the laptop's Monday. It also happens when a copy was changed by something other than Atlas, or a device is not what it seems.

The server takes nothing. The device keeps everything, and its header says "Server and this device disagree · Sync stopped". It asks again three times within about a minute and a half, then every ten minutes, or at once when Atlas is opened on it. Atlas does not join the two records. The server stays closed until you choose:

- **Restore the backup again and run the command before any device connects,** naming the laptop and leaving out the phone. This gets the laptop's changes back. What the phone had sent to the restored server is then only on the phone and in the database file being replaced, so keep a copy of that file. The phone's queue no longer holds those changes, since the server had answered them. The phone shows "Server and this device disagree · Sync stopped" and keeps everything; type those few changes again from what it shows.
- **Run the command again without the laptop.** The server goes on with what it has, and the laptop stays stopped with everything it holds.

## Why a command, and why named devices

Taking changes back skips the rules: the server writes what the device says happened. That is right for a device giving back what the server itself once confirmed, and wrong at any other time. So the door is closed unless the command opens it on the server, it opens only for the devices named, and it closes by itself when they are done. An agent cannot open it or use it: it is not an operation, and the agent tools have no part in it.

A named device's word is taken for what happened after the backup: a change it gives under another device's or an agent's name is written as such. So name only devices you hold.

## Limits

- **A stopped device cannot be given a fresh copy from the app.** After "Server and this device disagree", its copy has to be removed by hand.
- **A server that is missing changes takes changes until a device shows that it holds more.** It cannot know. Running the command before it starts closes that gap.
- **A device left out by mistake.** If the restore is finished without a device that held more than the others, what only it holds does not come back. It keeps it and says that it disagrees.
- **A phone that heard of a device added on the running server before the command.** The restore can finish without it, but the phone then disagrees for good and needs a fresh copy. Running the command before the server starts avoids it.

## Tests

The tests are in `packages/sync/src/restore.test.ts` and `packages/server/src/sync/restore.test.ts`.

1. **The random test, cut short.** Two devices make hundreds of random changes and sync. The server's database is then cut back to a random earlier point and restored from one device, then from both in either order. The server must hold the same rows and the same record as a server that was never cut.
2. **Scrub and trash.** Text scrubbed after the cut point is on the server in the backup and nowhere after the restore: not in rows, history, search, or the file's free space.
3. **Refusals.** A device that is not named; a device whose record does not match the server's or another named device's; changes out of order, with a gap, past the newest one claimed, or other than those shown; a device event that turns a revoked device on; a token hash in the record; a record offered when no restore is open; a revoked device; an agent.
4. **Stops.** No change is taken from any route while the restore is open or after the server has seen a device ahead of it. Queues survive and go out afterward.
5. **A kill between any two batches** of the restore, on the server and on the device, then a second try. That a batch is written whole or not at all is tested by refusing one at its last event.
