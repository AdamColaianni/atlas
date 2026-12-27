# @atlas/android: Atlas for Android

Native screens (Jetpack Compose, Material 3) over the engine every Atlas app runs. The engine (core on SQLite's WebAssembly build, the sync client, the journal of unsent changes) runs in a webview that shows nothing. It works from the first launch with no connection, and syncs once Settings holds a server address and a device token.

## What it is

| Part | Where | What it does |
|---|---|---|
| The screens | `src-tauri/gen/android/ui/` (Kotlin) | Everything you see. A module of its own that needs nothing of Tauri, so it builds and is drawn without it. |
| The window | `src-tauri/gen/android/app/` (Kotlin) | `AtlasApplication.kt` begins what needs no window. `MainActivity.kt` starts the two halves. `WebViewStart.kt` starts the webview. `EnginePage.kt` holds the webview and the way to it. `DraftFile.kt` keeps what is typed in capture and not stored. `CaptureWidget.kt` is the widget, and `Arrival.kt` reads what the widget or a share asks for. `PrivateFile.kt` is one private file: for the last screen, for what is typed in a form, and for the daily notification. `Daily.kt` sets the notification's alarm and posts it. `ConfirmPlugin.kt` is the dialog about another server. |
| The page | `page/` | An empty page and one script, `bridge.ts`, which starts the Worker and carries text between it, the screens, and the shell. It is read from files inside the app at `http://tauri.localhost`, an address the app itself answers. |
| The Worker | `worker/` | Holds the local copy, runs the sync engine, keeps the journal equal to the queue, and serves the facade. `native.ts` says to the screens what it hears. `warm.ts` is a second, small Worker that only makes SQLite quick at a start. |
| The shell | `src-tauri/src/` (Rust) | Keeps the address, the token, and the journal of unsent changes, makes every request to the server, and asks before the server changes. |

`src-tauri/gen/android/` was made by `tauri android init`, then changed by hand. Do not run `init` over it. `packages/web` is not in the app. The Worker's bundle takes three rules from it: which reads a change affects, the sentence for each refusal, and the mark for each sync state.

### How the engine keeps running

The webview is in the window, laid out over all of it, under the native screens, which are opaque. A webview counts itself visible while it is attached to a visible window and is not paused, whatever lies over it (`BrowserViewRenderer::IsClientVisible` in Chromium's source). So Android neither pauses nor slows it while the app is in front. It gets no touch, focus, or keyboard, and a screen reader passes it over.

- **In the background** Tauri pauses the webview, and Android may freeze or end the whole app. Nothing is lost: a change you were told of is on disk, and what is typed is written to a file while you type and when the app leaves the screen: in capture to `shared_prefs/capture.xml`, in a form to `no_backup/form-draft.json` (below).
- **Coming back,** the page wakes the engine, which tries the server at once, and the screens read everything again.
- **If Android ends the webview's own process,** the app starts again by itself when it is in front, or at the next opening when it is not. If the activity is destroyed, the process ends with it: the engine is bound to the first activity of a process.
- **Back** on Do next puts the app away and does not end it.

### The way back

Following something to another screen (a search result, a project, an address, a link, a pinned list) puts the place you came from on a trail (`Trail.kt`), and Android Back returns along it, one place at a press. Choosing a destination in the bar or the menu clears it. What comes before the trail, in order: the menu, a sheet, Select or Reorder, a level you went into yourself, and an open search. With no trail left, Back goes to Do next and then out of the app.

The screens on the trail stay composed and are not measured, drawn, or listened for, so coming back draws what was left in the first frame. The trail is in memory only and holds ids, and the words of a search. A place that is gone (a merged area, a list whose making was undone) gives way to the top of its destination.

### The bridge

The screens send the facade's own requests (`packages/sync/README.md`, "The facade for the screens") as text through `atlasNative`, an object the webview gives to pages of the app's own origin and to no other (`WebViewCompat.addWebMessageListener`). The app also checks the origin and the frame of each message. No port is opened: no other app and nothing on the network can reach it. On a build with webview debugging, a computer allowed to use adb can.

- `Engine.kt` matches answers to requests, off the main thread and in order. A read waits 20 seconds and a change 30.
- `Reads.kt` is the read cache. Each change notice names the reads it can affect, worked out in the Worker by the web's own table (`packages/web/src/data/affects.ts`). What is new without being a change, which is when the server last heard from each device, comes as `again` with the reads to run again.
- **A tap moves the screen before the change is on disk.** The change goes out with the reads that are on screen. Just before core's transaction is committed, the Worker answers those of them it affects and sends the answers in one message (`worker/made.ts`), so the screen waits for no flush, no journal, and no second trip. The answer to the change itself still comes only when it is kept (below). Every read of every screen goes this way but those that take the engine a while: the ones that compare texts, what a whole batch did, and the original thoughts and history of an area and its topics. They are asked for a moment later, so they do not hold up a tap (`Query.late` in `Reads.kt`).
- `Models.kt` has only the fields the screens use. Others are passed over, so a later core does not break the app.
- Several operations made as one change go through `Atlas.batch`, which one Undo takes back. It says "applied" only when every operation was. A refusal says how many others were changed.
- Each change has an id made here. The same change tried again after no answer came goes out under the same id, and a batch that failed goes on under the ids it had: for about a minute, and only while no other change was begun. After that it is a new change. A form keeps the id of what it makes with what is typed in it (below), for as long as it is not known whether it was made: also when the phone is full, the form was closed, or the app was killed. The id of a thought being stored is on disk with its words before it is sent, so the same words are never stored twice, also when the app is killed in between.

### What a start does, in order

1. Before there is a window (`AtlasApplication.kt`; not in the process of the daily notification), other threads load the webview's code and the shell's, and read the last screen and the draft in capture. The shell reads the journal as soon as it runs.
2. The native frame is drawn, with Do next and the Inbox's number as they were last (`LastScreen.kt`), or with "Loading" when there is no last screen. What the widget or a share asks for is done before that, so the capture field is in the first picture, and a shared text is on disk. Only then does the webview do what needs the main thread, in pieces, and load the page (`WebViewStart.kt`). A tap made from here on waits for the engine, for up to 30 seconds, with its control busy.
3. The page starts the Worker. While the Worker reads its script, the page compiles SQLite and hands it over, and a second Worker makes it quick (below).
4. While SQLite is made ready, the shell is asked for the journal and the settings, and the copy's files are looked at. Then the copy is opened. A start that has nothing to change writes nothing. On a first start the copy is filled from `empty-copy.bin`, an empty database that `scripts/empty-copy.ts` makes at build time with core's own migrations; it gets its identity in memory and goes to the file in one transaction. After an update that brings new migrations, those run here.
5. Unsent changes the copy lacks are put back, and what the journal lacks is written to it. Then the screens' requests are answered. The network is not waited for, nor is a journal that has nothing to take.

**Why SQLite is made quick.** V8 compiles each function of WebAssembly when it is first called, and the first statements took several times as long as the same ones a moment later. What is compiled belongs to the module, whichever thread called it. So `worker/warm.ts` runs, in a database in memory, what core is about to ask: its schema, a few made-up rows, and the statements of a start and its first reads, recorded from core when the app is built (`scripts/warm-up.ts`). Nothing waits for it, and it touches no file.

**The webview keeps no compiled code between starts,** neither of the scripts nor of SQLite, and nothing here can make it. Chromium keeps it only for a response with a time, and what an app answers itself has none (`AndroidStreamReaderURLLoader` and `IsolatedCodeCacheFetcher` in Chromium's source). A Worker's own script is never kept. So the files are in the app as they are, not compressed: they would be unpacked at each start.

What still takes time is the webview itself, reading the Worker's script (a good part of it is zod building core's schemas), and SQLite's JavaScript setting itself up.

### The last screen

`no_backup/last-screen.json` (mode 0600, in no backup) holds what Do next was made of, and how many thoughts are in the Inbox, not the thoughts. It is as private as the copy. It is removed as a change goes to the engine and when one arrives, and written again once the engine has answered every read in it. If the app is killed in between, the next start says "Loading". A scrub or an emptied trash made on this phone is sent only once the file is gone. For a scrub or an emptied trash that arrives from another device, the file is removed when the app hears of it, and not before: until this phone has synced, the file can still hold what was erased there. The day at the top and the labels are of the day it is opened; what is slipped or overdue is as it was, until the engine answers. If the engine cannot open the copy, the last screen gives way to the message that says so.

### What is typed in a form

A form closed by a swipe, Back, or a tap beside it opens again with what was typed in it. Only saving it or Cancel ends that. `FormDrafts.kt` keeps these drafts, by form and by what the form is about. In a form that changes something, the draft is only what differs from it, so what changed elsewhere meanwhile shows; and after a save that failed, everything that was sent is sent again, also when the old value was put back, since it may have been saved.

The draft typed in last is in `no_backup/form-draft.json` too (mode 0600, in no backup), so it is there after the app was killed. The others are in memory only. What is typed goes to the file 300 ms after the last key, at once when the app leaves the screen, and before something is made from it, with the id it is made under.

**Neither this file nor the last screen's outlives a scrub or an emptied trash made on this phone:** both are gone before it is sent. If the phone does not remove one, it is emptied; if that fails too, nothing is erased and Atlas says why. After a scrub or an emptied trash, here or from another device, the drafts about what was erased are dropped. A form about something else keeps its words, so a secret typed into one stays there until it is saved or cancelled. The server address and the Do next limit, as typed in Settings, are drafts too; the token is never one.

### The widget and the share target

Both open the app's one activity (`singleTask`: there is never a second copy of it) at the capture field, with the keyboard, and neither waits for the engine. Nothing is stored until you answer, as with any thought.

- **The field comes forward** from wherever you are. What lies over it is closed as by a swipe, so what is typed in a form is kept. What stays until it is done or you close it: a sheet that is storing something, one that comes back with a refusal, and the sheets for the device token (which is kept nowhere) and the theme. The field gets the keyboard after that. A search is ended, and its words are not kept.
- **A share** is plain text (`ACTION_SEND`, `text/plain`), with its subject on a line above it unless the text says that already. It goes after what is typed in the field, on a new line, and is on disk before the first picture. Core refuses more than 100,000 characters when you answer, and the field keeps them.
- **Once.** An intent is spent when it is read, and one that Android gives again when it makes the activity again is passed over (`restored`, the list of recent apps, and after a crash the name of the delivery, which is in the draft file with the words). A share that comes while a thought is being stored, or after one whose answer was lost, stays apart from it, so neither is stored twice.
- **Private.** Tauri's window library copies the text of a share into the shell, and logs an address it cannot read. So the intent is taken before it sees it (`takeArrival`).

### The daily notification

Once a day, at a time you set, one notification for each thing that is due that day, held together in one group. It is off until it is turned on, and while it is off nothing is saved for it and nothing of it runs.

**What it shows.** Deadlines, routines with a deadline, dates, and birthdays of that day; if chosen, windows that start or end that day, and what is overdue or has slipped. Each thing is told once and has a notification of its own: its title, what it is ("Routine due"), and where it lives ("Garden › Herbs"). Opened out, it has its whole title. The group is Android's own (`setGroup`, a summary and its children), so it opens and folds as a mail app's does. Android shows at most eight entries of an opened group at once, and the rest as the first are cleared. The group's title has the full count. Android 10 and 11 keep at most 25 notifications of one app, and later versions 50. Atlas stays within the lower number on all of them: on a day with more than 24 things the last one says how many are left. Things hidden from agents are there like the others: that setting is about agents. Whether a locked phone shows them is Android's own setting for sensitive content. A day with nothing to tell of has no notification.

**What a tap does.** On a thing: Atlas opens on the page of its area, at its topic, with the thing's sheet open, by the way any link goes there (`ThingAsked` in `AtlasApp.kt`), and Back leads to where you were. This works from a cold start too; the engine is waited for. The thing's id is in the intent and nothing else. On the group: Atlas opens as from its icon. There are no buttons on them.

**What it is made from.** While it is on, the engine's answer to one read (`getDueDays`: yesterday to 30 days ahead, and what is overdue and slipped) is written to `no_backup/due.json` (mode 0600, in no backup) after each change and each sync, some moments later, so that no tap or start waits for it. Until the new one is there, the old one stays. The day is the phone's own, whatever zone the file was made in. What was due on a day since the file was written counts as overdue. With no file, or after its last day, a single notification says that Atlas has nothing saved for today and is to be opened.

**What runs.** An alarm starts `DailyReceiver` in a process of its own, `:daily`, which reads the file and the settings, posts the notifications, and sets the next day's alarm. It loads neither the webview, nor the shell, nor the engine, and the app's own process starts as it always does. The receiver also runs when the phone has started, after an update of the app, when the clock or the zone changes, and when exact alarms are allowed again (Android 12): it sets the alarm again, and tells of today if its time has passed while the phone was off. The day last told of is kept in `no_backup/daily-told`, so a clock that goes back does not repeat it. A day on which Android did not allow the notification does not count as told: it comes when notifications are allowed again and Atlas is opened that day. Moving the time to later the same day does: it comes at the new time too. The last day whose time had passed when it was turned on or the time was changed is kept in `no_backup/daily-passed`: it is not made up for. The settings are in `no_backup/daily-settings.json` and not in `SharedPreferences`, which Android does not support across two processes. They do not sync.

**When it comes.** At its time, also while the phone is asleep: it is an exact alarm that Doze lets through (`setExactAndAllowWhileIdle`). Android lets one app have such an alarm at most once in nine minutes while the phone is in Doze, which matters only when the time is moved again and again to try it. An app that was stopped by force gets no alarm until it is opened again; opening Atlas sets it anew. Android also holds the alarm back for an app whose battery use is set to "Restricted", or that a phone maker's battery manager has put to sleep, until the app is opened. After the phone restarts, the notification comes only after the first unlock, because its data is in storage that is readable only after unlock. `setAlarmClock` is not used: it would show an alarm clock in the status bar all day.

**What it needs.** `POST_NOTIFICATIONS`, which Android 13 and newer ask about when it is turned on. `USE_EXACT_ALARM`, which Android 13 and newer grant with the install, without a question, and which cannot be switched off. (Google Play allows it only to calendars and alarm clocks. Atlas is not distributed there.) It also keeps Android from putting the app among the hardly used ones that get one alarm a day. Android 12 has `SCHEDULE_EXACT_ALARM` in its place, which is on at first and can be switched off in Android's settings; Android then drops the alarm, and the next time Atlas is opened it sets one that can come late. Older versions need neither. `RECEIVE_BOOT_COMPLETED`, since Android forgets alarms when the phone is off.

**Erased text.** `due.json` goes before the notification is saved as turned off, and at the next start if it is still there then. It also goes before a scrub or an emptied trash made on this phone is sent, and the notifications that are there go with it, by the rule of the last screen's file: if the phone does not remove it, nothing is erased and Atlas says why. For one from another device, both go when the app hears of it.

**Its limits.** The phone does not sync while Atlas is closed. So something finished or rescheduled on another device can still be announced, and something added there is missing, until Atlas has been open. The same is true of a change made here in the last moment before Atlas was left. A notification that is already there does not go when its thing is done.

## What a confirmed change is worth

The copy is one SQLite file in the webview's private storage (OPFS, SQLite's `opfs-sahpool` layer), with a rollback journal and `synchronous = FULL`. A change is flushed (`FileSystemSyncAccessHandle.flush()`), and then written to the journal below and forced to disk, before the page is told that it is kept.

**The screen shows a change some milliseconds before that.** Shown is not kept. Only the answer to the change says that: Undo, the notice at the foot of the screen, and the emptying of the capture field all wait for it. If the app is killed in those milliseconds, the change may be gone at the next start, though the screen had moved; words typed in capture are not, since they and their id are on disk before they are sent. If the copy or the journal cannot take the change, the screens read everything again and the error is said as before.

- **The app is stopped by force, crashes, or is killed by Android:** the change is there.
- **The phone loses power:** the change is there if the webview's `flush()` reaches the storage chip, which is what it is specified to do.
- **The phone runs low on space: the webview may clear the copy, and nothing you made is lost.** Android System WebView never grants persistent storage (so Chromium's source says), so it may clear the copy without a word when free space falls under about 2 GB. What had synced comes back from the server. What had not comes back from the journal. At the next start the unsent changes are there at once, and the rest once the server is reached. With no connection, a change to something only the server has (an edit of an old thought) shows once the server is reached.
- **The phone is completely full:** the journal keeps a mebibyte in reserve and gives it up for the changes that come then. When that is used up too, a change is not confirmed: Atlas says that it was not saved and to free some space. The first such change is in the copy, and may show on the screen; it goes into the journal once there is room (Atlas tries every 30 seconds), so look before entering it again. Changes after it are refused before they are made, until there is room.
- **"Clear storage" in Android's settings, or uninstalling:** the copy and the settings are gone. What had synced comes back from the server; what had not is lost.

### The journal

`journal.log` (mode 0600) is in the app's own directory beside `connection.json`, where the webview does not reach. It holds every change the server has not answered, with everything needed to run it again. It is as private as the copy: no backup and no transfer takes it, and nothing in it is logged. `src-tauri/src/journal.rs` keeps the file, and `worker/journal.ts` decides what is in it.

- **Order.** The copy first, then the journal, then the answer to the change. (That it was made, the screens hear before all three.) An answer from the server also goes to the copy first, and then the change leaves the journal. A kill in between leaves a change in the copy that the journal lacks, which the next start writes; or one in the journal that was answered, which is sent once more, whatever the copy says of it. The server knows its id and does not run it twice.
- **Putting back.** Changes go back into the queue as they were made, in order, before anything else. One that cannot run yet stays in the queue and in the journal.
- **Sent or not.** Each entry says whether the change may have gone out, and that is on disk before it goes. So a scrub masks a change that was never sent, also after the copy was cleared.
- **Damage.** Each record has a checksum. One that was cut short or damaged is passed over, and the others are read. Before the file is written anew, what could not be read is saved to `journal.damaged` (mode 0600, in no backup), and the connection state's `lastError` says how many changes that was, at every start, until something is scrubbed or the trash is emptied: that removes the file, since it may hold the same text. An end that was cut short is saved and not counted: that change was never confirmed. Changes that could not be put back in the queue stay in the journal and are told of in the same place. A warning floats above the navigation bar. Tap it for the full message. Ordinary connection status is in Settings.
- **Scrubbed text.** The file is written anew at once when a scrub masks a change in the queue, and when a scrub or an emptied trash arrives. Any other answered change leaves the file within about a second, or at the next start. The old file's blocks are freed, not overwritten: flash storage gives no way to do that.
- **Size.** About half a kilobyte for each waiting change, plus its text; empty when nothing waits. Leftovers never outgrow 64 KB or the waiting changes, whichever is more. A rewrite needs room for a second file for a moment. Core's limit on one text is 100,000 characters. The journal has no limit of its own below 4 GB, so a change too large for the server to take is kept too.

If the journal cannot be read at a start, Atlas says so and does not open, since changes may be missing from the copy.

**A damaged copy is never replaced with an empty one.** SQLite's layer empties a file whose header it cannot read, and SQLite makes a new database where it finds none. So `worker/copy.ts` reads the headers first, before the layer opens anything, and once a copy has been made it leaves an empty file beside it (`atlas-copy-made`). If the copy is damaged, cut short, or missing, Atlas says so and touches nothing. The way out is "Clear storage", which starts again from the server and gives up what had not synced; on a build made with `ATLAS_DEBUGGABLE=1` the files can first be copied off with `adb`, or the copy alone cleared as in "Clearing the copy alone", which keeps the unsent changes.

Two settings in `worker/copy.ts` guard the copy as well. SQLite's layer by default **deletes every file it keeps** when it cannot open one of them, which a page reload can cause; `preserveOnInitFailure` turns that off. The names in `POOL` and `COPY_FILE`, the app's identifier (`app.atlas.android`), and Tauri's `useHttpsScheme` (off) decide where the copy is: changing any of them starts an empty copy.

If the copy cannot be opened, every request is refused with `cannot_open` and the reason, and nothing is written.

## Where the token is

In `connection.json` (mode 0600) in the app's data directory, `/data/data/app.atlas.android/`, beside the address and the server the token was entered for. The rules are in `connection.rs`: `https://` only, nothing after the name, a token used only with the server it was entered for, and removed when another address is set. Only a missing file counts as empty. One that the phone does not give is an error that changes nothing. One that is damaged is left as it is until you enter an address again.

The hidden page passes a token on once, when you enter it in Settings. After that a script in the page can learn the address, whether a token is set, and the id of the device it names (which the device list shows as well). It cannot read the token.

**The socket does not use Tauri's WebSocket plugin.** The plugin takes a socket's headers, and its address, from the page, so the token would have to be in the page, and any script there could open a socket to anywhere. `net.rs` uses the library the plugin wraps (`tokio-tungstenite`) and adds the header itself. No redirect is followed.

**Known limit: only certificates from public authorities work.** They are checked against Mozilla's list, which is inside the app. A certificate you signed yourself, or an authority you added to the phone's settings, is not trusted, so a server that uses one cannot be synced with. A certificate that fails is an error every time, and there is no way to go on without the check. An authority that Mozilla adds or drops reaches the app only with a new build.

**Another server is asked about** in an Android dialog the shell raises, in the words of the Linux app. The page cannot answer it. No, Back, a press outside, and two minutes without an answer all mean No.

## What the page may do

The capability file is `src-tauri/capabilities/page.json`. It holds these nine commands, no plugin, and none of Tauri's core permissions.

| Command | Why |
|---|---|
| `connection_get` | Settings shows the address and whether a token is set. |
| `connection_set_server` | Settings changes the address. The shell asks you first. |
| `connection_set_token` | Settings takes a new token. |
| `sync_open`, `sync_send`, `sync_close` | The one sync socket, to the saved server only. |
| `server_access` | `GET /me`, to learn why a socket was refused. |
| `server_snapshot` | `GET /sync/snapshot`, for a new copy. |
| `journal_ask` | One sealed message from the Worker to the journal. |

The page has one script, the bridge, and shows nothing that came from outside. If another script did run in it, it could call them too. With `connection_set_server` and `connection_set_token` it can ask for another server, which you would have to confirm, or replace the token.

**With the other seven such a script can do nothing but be refused.** Everything they carry, both ways, is sealed (AES-256-GCM) with a key made at each start of the app: the journal's messages, what the server says and what is said to it, the snapshot, and the answers about the connection. The shell sets the key before the page loads, and the bridge, the page's first script, gives it to the Worker and deletes it before any other script runs. A webview that cannot run a script before the page gets no key, and Atlas says that it must be updated and does not open. A message made without the key is refused. Every message is numbered on a line or a session of its own, so one that was seen and sent again, or out of order, is refused as well (`seal.rs`, `line.rs`, `worker/seal.ts`). So only the server can say that it has a change, and only that takes the change out of the journal. What a script still can do:

- See how large the sealed messages are and when they go by.
- Hold them back or break them, or say that a request failed. The change is then not confirmed, or sync stops until the app is started again.
- Make changes through the bridge, as the screens do. They are journaled like yours.
- Clear or damage the copy in the webview's storage. The journal puts the unsent changes back, also when a false copy says that the server has answered them. What a false copy can still do is hold an unsent change under its own id with other words: at the next start the queue of the copy is taken as it is, since a scrub changes it in the same way, and the journal follows it.

The app uses these Android permissions: `INTERNET`; `HIDE_OVERLAY_WINDOWS`, which keeps other apps' windows off the dialog about the server's address (Android 12 and newer); and for the daily notification `POST_NOTIFICATIONS`, `RECEIVE_BOOT_COMPLETED`, and `USE_EXACT_ALARM` (Android 12: `SCHEDULE_EXACT_ALARM`). Backups and phone-to-phone transfer are off, plain http is off, and a release build has no webview debugging. The webview's usage figures, crash reports, and Safe Browsing are off, WebRTC is taken out of the page, and nothing typed in the app is offered to the phone's autofill service, so a password manager cannot fill in the token either. **A build made with `ATLAS_DEBUGGABLE=1` has webview debugging on**, which gives a computer you have allowed to use adb on the phone a way into the hidden page. `adb run-as`, which can read the app's files, token included, works only on such a build too (see "Build").

## The icon

The launcher icon is the Atlas mark from the navigation, made from [assets/icon/atlas.svg](../../assets/icon/atlas.svg) by `scripts/make-icons`, which says how to run it. It is an adaptive icon: the mark, inside the safe zone, over the dark theme's background colour. Themed icons use the same mark as their monochrome layer. Do not edit the files in `res/mipmap-*` by hand.

## Build

From the repository root:

```sh
npm install
npm run build:apk -w @atlas/android
```

It makes `packages/android/out/atlas-debug.apk`. The APK is Tauri's release build, shrunk and optimised by R8, and signed with the debug key, from which it has its name. It has no webview debugging, and logs how long things take and nothing else (below). `out/mapping.txt` says what R8 renamed, to read a crash with. `app/src/main/baseline-prof.txt` names what Android should compile ahead; it is written by hand.

For `adb run-as`, webview debugging, and the engine's own log lines, put `ATLAS_DEBUGGABLE=1` before `npm run build:apk`: Tauri's debug build, which Android runs slowly, so do not judge the feel by it. Either one installs over the other and keeps the data.

The APK is for 64-bit ARM phones with Android 8 or newer, and needs Android System WebView 109 or newer.

**What the build needs:** a JDK (21), Node 24 or newer, and Rust with the `aarch64-linux-android` target. In the Android SDK, at `~/android-sdk` unless `ANDROID_HOME` names another place: `cmdline-tools`, `platform-tools`, `platforms;android-37.0`, `build-tools;36.0.0`, and `ndk;28.2.13676358`. `scripts/env.sh` holds the paths; each can be set beforehand.

### The sample app: "Atlas sample"

A second app, beside the real one, full of made-up data, to see what every screen is like with plenty in it:

```sh
npm run build:apk:sample -w @atlas/android
```

It makes `packages/android/out/atlas-sample.apk`. It is the same app from the same build, with three differences, all made by `ATLAS_SAMPLE=1` (`scripts/build-apk.sh`, `app/build.gradle.kts`):

- **Its id is `app.atlas.android.sample`,** so Android keeps its copy, journal, settings, and token apart from the real app's, and both can be installed. Its widget and its place in the share sheet are its own as well.
- **Its name is "Atlas sample"** (`app/src/sample/res`). The icon is the same.
- **Its first start begins with a full copy** in the place of the empty one. `scripts/sample-copy.ts` runs core's operations over `scripts/sample-data.ts`, each at its own time in the past fourteen months, on a server's database, and fills a phone's copy from that server's snapshot. So every row is one core wrote, every event is in the history, and nothing waits to be sent. The build prints how much of everything there is.

**It goes stale.** Every date is counted from the moment of the build: what is on Do next was put there that day, what slipped did so the week before. A few days later more is overdue and nothing was finished today. Build it again to refresh it. Installing it over the last one keeps the old copy, so uninstall "Atlas sample" first. "Today" is counted in UTC; `ATLAS_SAMPLE_TIMEZONE` before the command names another.

**Do not give it a server.** It starts with none and needs none. If an address and a token are entered in it, nothing is uploaded and nothing comes down: the server finds that this copy's history is not its own and refuses it, the server goes on as before, and the app says "Server and this device disagree · Sync stopped". What is typed in the sample app stays there too.

### Pictures of the screens

Every screen and state, dark and light, drawn from the real engine over made-up data, with no phone and no emulator:

```sh
npm run screens -w @atlas/android
```

They are written to `packages/android/out/screens/`.

`ui/src/test/.../ScreensTest.kt` says which pictures there are and presses its way to them. The 390 × 860 dp pictures are of a tall phone with gesture navigation: they simulate a 48 dp status bar, a 24 dp navigation inset and 30 dp side gestures. The form tests send keyboard insets to the window containing the field and check the positions before drawing the simulated keyboard.

### The signing key

Keep it. Android updates an app only with an APK signed by the same key. These builds are signed with `~/.android/debug.keystore` of the machine that builds them. With another key the app must be uninstalled first, which deletes its copy: sync before that.

## In the log

**How long things take** is in the phone's log in every build, under one tag: `adb logcat -s AtlasTiming`. There is one line for each start (`start, ms: window …, picture …, chromium …, webview …, page …, worker.script …, worker.journal …, worker.sqlite …, worker.copy …, worker.engine …, answers …`: since the app's process began, and for `worker.` since the Worker did) and one for each change (`markDone, ms: made …, confirmed …`: since the tap). They hold names of steps and operations and numbers, and nothing of what is in Atlas. The engine's other lines are only in a build made with `ATLAS_DEBUGGABLE=1` (`adb logcat | grep -i atlas`).

## Its token

The token is made on the server with `atlas device add <name> --kind phone`. Settings takes the address first, then the token.

## Tests

- `ui/src/test/`: the Kotlin side against the real core, sync engine, and facade in a Node process (`scripts/sample-engine.ts`): a thought whose answer was lost with the app is stored once; placing, Undo, and a refusal that keeps the words; what a tap waits for, on a made-up slow disk; that the reads of every screen come with the change; where the timeline opens; the last screen, also when it must go; what is typed in a form, through closing it, a refusal, and a kill, and that a thing is made once through the same; what the notifications of a day say, when the next alarm is, and that its file is new after a change and gone before an erasure; a share on top of a draft, through a kill and a lost answer; that the capture field comes forward from every kind of place; that Back returns to where something was followed from; and the presses behind the pictures. `bash packages/android/scripts/screens.sh tests` runs all of it.
- `app/src/test/`: the widget at each size; what is shared: after a draft, given twice, and after a kill, with the app's own draft file; and the daily notification's alarm and what it posts, and that its process begins no part of the engine. After the command above: `cd packages/android && . scripts/env.sh && cd src-tauri/gen/android && ./gradlew :app:testUniversalDebugUnitTest`. It needs the files a build of the APK makes, so build that once before.
- `worker/empty-copy.test.ts`: a first start from the empty copy gives the same database as one that migrates, also after a power cut at every flush, and one that was cut short never passes for a copy that was made. An ordinary start writes nothing.
- `worker/sample-copy.test.ts`: the sample app's first copy opens as a copy does, with nothing in the queue and at least so much of everything, whenever it is built.
- `worker/sqlite.test.ts`: a row comes back from the WebAssembly build as it does under Node, where core is tested.
- `worker/warm-up.test.ts`: SQLite takes everything that was recorded to make it quick.
- `worker/copy.test.ts`: the real SQLite build, core, sync engine, and facade, on a stand-in for the webview's storage. A confirmed change survives a power cut that loses everything not flushed; a copy still held by another Worker is never deleted; an offline copy is paired and syncs both ways with the real server; the token is in no message to the page and in no file of the copy; a damaged copy is refused and left as it was; a server put back from a backup gets what it lacks from the phone.
- `worker/journal.test.ts`: the copy cleared before it ever synced, with changes made offline, and with changes on their way, and every change back and at a real server once; a kill between the two writes, each way; a change that was shown and then could not be flushed, or not journaled, or was cut off by a kill; a scrub, also after the copy was cleared; a full phone; a script in the page that reads, repeats, or plays the server. `bash packages/android/scripts/journal-check.sh` runs the same tests on the shell's own journal and real files.
- `npm run test:shell -w @atlas/android` (after `build:page`): the rules on the address and the token, no redirect followed, an 8 MiB message both ways, the journal's file (cut short, damaged, full, written anew), the seal on it and on the server's messages, and the page kept to its own address.
- `bash packages/android/scripts/net-check.sh`: the shell's network code against a real server, and against a certificate no authority signed.

### Clearing the copy alone

An unsent thought survives the webview's storage being cleared, and these steps show it. They work only on a build made with `ATLAS_DEBUGGABLE=1`. They clear more than the phone would (everything the webview keeps, not only this page's files) and leave the app's own files, where the journal and the token are.

1. Turn on airplane mode, but keep the phone on USB for adb. Capture a thought.
2. Clear the webview's storage, and see that the journal is still there:

   ```sh
   adb shell am force-stop app.atlas.android
   adb shell run-as app.atlas.android rm -rf app_webview
   adb shell run-as app.atlas.android ls -l journal.log
   ```

3. Open Atlas. The thought is there; what had synced is not yet.
4. Turn airplane mode off. Everything comes back, and the thought is on the server once.

`adb shell pm trim-caches` does not do it: it clears cache directories, and the copy is not in one. "Clear storage" in Android's settings and `pm clear` also delete the app's own files, so do not use them for this. A release build has no `run-as`, and there is no way there to clear one without the other.

## Limits

The app does not sync while it is closed. The only notifications it sends are the daily ones, which are off until they are turned on, and which can be out of date (see "The daily notification"). Its copy is in the webview's storage, which the webview may clear (see "What a confirmed change is worth").
