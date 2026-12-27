# Atlas

**[Try the demo](https://adamcolaianni.com/blog/atlas/demo.html)**: one page with made-up data and nothing behind it. It shows the screens in a browser, on a desktop or a phone. What you change there is gone when you reload.

Atlas is a personal application that turns a constant flow of captured thoughts into a structured tree (Area › Topic › Item), with a scheduler, a timeline, and a **Do next** list. A thought goes in fast and unstructured. It then becomes a typed item in the tree, is counted as a repeat of an item that is already there, or is moved to the Trash. Atlas is one person's own tool, published as it is: one server serves one person and that person's devices. It has four parts: a server that keeps the one true copy, a Linux app, an Android app, and tools on the desktop that let AI agents work on the same data.

- The structure is the data. Atlas is not a layer of folders over documents.
- It does not read or write a calendar.
- It sends no reminders. Things become visible when their time comes. The only notifications are on Android: once a day, one for each thing that is due that day. They are optional and off by default.

## Contents

1. [Using it](#using-it)
2. [How it fits together](#how-it-fits-together)
3. [Setting up a server](#setting-up-a-server)
4. [Devices and server commands](#devices-and-server-commands)
5. [Connecting the apps](#connecting-the-apps)
6. [Running it day to day](#running-it-day-to-day)
7. [Agent tools](#agent-tools)
8. [Building from source](#building-from-source)
9. [What is in the repository](#what-is-in-the-repository)
10. [Licence](#licence)

**The short way to a running system:** [start the server](#start-it) behind something that ends TLS, [add a device](#add-a-device) for each app, [build the apps](#building-from-source), and [enter the address and the token](#connecting-the-apps) in each. The apps also work with no server at all; they then keep everything on their own device.

## Using it

The two apps show the same data and mostly the same words. Where a name or a control differs, it says so here.

### Capture a thought

The field **Capture a thought…** is at the top of the screen in both apps. Type, then press Enter or the send button.

- **On Linux,** `c` jumps to the field from any screen.
- **On Android,** the pencil button at the bottom right puts the keyboard in the field. The home-screen widget, also named "Capture a thought", opens the app there. So does sharing text from another app to Atlas: the shared text goes into the field, after anything you had typed.

Nothing is stored until you answer the question that follows. If you close it, what you typed stays in the field, also after the app was closed.

Atlas then looks for things you already have and asks **Is this the same thing?** With no match, it only asks where the thought goes. Each match says why it was found: the same wording, a close spelling, shared words, or your shorthand. Finished and archived things are matched too.

| Answer | What it does |
|---|---|
| Same | Counts a repeat of that item and files the thought with it. Nothing new is made. If the item was finished, Atlas asks whether to do it again. |
| Add to notes | Adds your words to that item's notes. |
| Link as new | Makes a new item in the same topic and links the two. |
| Do it again | Shown on a finished match. Makes a new occurrence, linked to the finished one. |
| Put in this area, Put in this topic | Shown in place of those when the match is an area or a topic. Saves the thought there as a new task. In an area it goes to a topic that holds tasks, "To-dos" before any other. |
| Place as new | Makes a new item in the area, topic, and type shown. You can pick others, or make a new area or topic there. |
| Decide later in Inbox | Stores the thought in the Inbox with no other answer. |
| Cancel | Closes the question. The text stays in the field. |

One text can have up to 100,000 characters.

### The Inbox

**Inbox** holds thoughts that have no place yet, each with its closest match. **Place…** asks the same question as capture, and **Move to Trash** takes the thought out of the Inbox. Sync also puts text here when what it was meant for is gone, with a note that says where it was aimed.

Open a thought to edit its wording, hide it from agents, erase it, or see its history. Every earlier wording stays in the history.

### The tree

Everything lives in at most three levels:

- An **area** is a part of your life you look after, such as Boat or Garden. It is *current* or *reference*. Some kinds of area start with topics of their own.
- A **topic** is one subject in an area. Turn on **Project** in its settings and it gets a state, a window, and a deadline, as a task has.
- An **item** is one thing, of one type: task, routine, fact, link, person, date, idea, keepsake, file, or secret pointer. A secret pointer says where a secret is kept, never the secret. A file item is a description only: the apps store no files.

**All areas** (**Areas** on Android) shows the areas as cards or as a **Tree**. An area's page shows its topics with their items in order. An item opens in a panel with its notes, dates, links, original thoughts, and history.

- **Order** is set by hand: **Reorder** in both apps, or by dragging on an area's page and in the Tree on Linux.
- **Change level** when something outgrows its place: an item can become a topic, a topic can become an area, and back again. History, dates, and links follow it.
- **Move** puts an item in another topic, or a topic in another area, with everything in it. **Merge** joins two things that turned out to be the same: the one you choose keeps its name and place and receives the thoughts, notes, counts, and list entries of the other.
- **Select** works on several items at once: schedule, move, make a list, archive, or delete them.
- **Change type** turns an item into another type, an idea into a task, say.
- **Links** go to another item, a web address, or a folder.
- **Routines** recur daily, weekly, every two weeks, monthly, every six months, or yearly. **Done today** logs one and never finishes it. A task done again three times is offered as a routine.

[docs/concepts.md](docs/concepts.md) explains the model.

### Time

An item or a project can have two dates, and they mean different things:

- A **window** is when you plan to get to it: this week, next week, one of the next four months, a single date, a period, or **Someday**. It can also be a number of days before another item's date, and then it moves with that date.
- A **deadline** is the fixed day something is due. One that has passed is shown as **Overdue** until you handle it.

A **period** is a span you name yourself, such as "Autumn tour", with a start and an end date. Every period has a list of its own. Changing its dates moves everything scheduled to it. Make one with **New period** in the scheduling form, or under **Manage periods** on the Timeline.

An item **slips** when its window ends and it is not done. Do next then asks for one decision:

- **Do now** puts it on Do next. If Do next is full, it is scheduled for today.
- **New window** schedules it again.
- **Someday** keeps it with no date.
- **Archive** puts it away.

When a period ends with two or more things left, **Carry all to…** moves them together. Slips are counted, so you can see what keeps being put off.

**Mark waiting…** says what person or event an item waits on. While it waits it does not slip. Its deadline can still become overdue.

[docs/time.md](docs/time.md) has the rules.

### Do next

**Do next** is today's short list. It holds five entries unless you change **Do next limit** in Settings (1 to 50). A full list takes no more until you finish or remove an entry. You fill it from the candidates below it:

- **Slipped**: what needs a decision.
- **Window open now**: what you planned for about now.
- **Keeps coming back**: unscheduled things you have typed again three times or more.

An overdue group comes first when there is one. You can also add any task from its panel. An entry whose window has not opened yet is marked "Pulled forward". An entry stays until it is finished, archived, or taken off. You can put the entries in your own order.

Ticking a thing anywhere finishes it everywhere. When all tasks of a project are done, its area's page asks once, on each device, whether the project is finished.

### The Timeline

**Timeline** shows the past and the plan together: windows as bars grouped by area, deadlines and dated items as marks, periods as bands, and finished work where it was finished. The Android app shows the same as a list by month, with a **Full screen** view.

### Lists

A list gathers things from anywhere in the tree. An entry is a pointer, so the item stays where it lives.

**New list** makes one of these:

| Kind | What it holds |
|---|---|
| By hand | What you pick. |
| Person | Everything linked to that person. |
| Type | Every item of that type. |
| State | Everything Open, Waiting, or Finished, or **Kept**: items that are not things to do, such as facts and links. |
| Period | Everything scheduled to that period. |

All but the first fill themselves. A list can be global or pinned to an area, where it shows on that area's page. Each period also has its own list, with **Left to do** and **Finished**. **People**, on the Lists screen, shows the open work with one person.

### Finding things and looking back

- **Search** covers areas, topics, items, notes, and original thoughts, finished and archived ones included. What is in the Trash is left out. On Linux, `/` opens it.
- **By type** shows every item of one type across all areas, and all projects.
- **What changed** shows one week: what was added, finished, and slipped, and what agents did. Each agent batch has its own **Undo**.
- **History**, in every item's panel, lists what happened to it, who did it, and from which device.

### Undo, archive, and delete

| Action | What it does | Can it be taken back? |
|---|---|---|
| **Undo** | Takes back your own last change made in this app. Changes made together are undone together. | Make the change again. |
| **Archive** | Hides a thing and keeps it. It leaves the current views and stays in search, in history, and on the Timeline's past. | Yes, with **Restore**. |
| **Delete** | Moves a thing to the Trash, with everything in it. A thought in the Inbox goes there with **Move to Trash**. | Yes, with **Restore**, until the trash is emptied. A restored thought is back in the Inbox. |
| **Empty trash** | Removes what is in the trash for good: the thoughts in it, and everything else in it with everything inside and the thoughts filed there. Their text leaves the history on the server and on every device. | No. |
| **Erase a secret from thought and history…** | Replaces a thought's text and every copy of it in the history with a "scrubbed" mark. It offers other places that hold the same text. The time and the author stay. | No. |

Nothing else deletes a thought. Emptying the trash and erasing also remove the backups the server made itself when those still hold the text. They cannot reach a copy you made: delete those copies yourself.

### Hiding things from agents

**AI agents can read** is a switch on every area, topic, item, and thought. Turned off, the thing shows a lock and agents cannot see it or anything inside it. To an agent, a hidden thing answers exactly like one that does not exist. A thought in the Inbox can be read by agents unless you turn its switch off. Only you can change the switch. It hides nothing from your own devices.

### Settings

| Setting | Notes |
|---|---|
| Server address, Device token | For this device. See [Connecting the apps](#connecting-the-apps). |
| Agent tools | Linux only. Whether they run, and **Copy local secret**. |
| Theme | For this device. |
| Open the new item after placing a thought | For this device. On at first on Linux, and off on Android. |
| Do next limit, Open timeline, Time zone | The same on every device. **Open timeline** is around today or where you left it. **Time zone** decides what "today" is. |
| Shorthand | In both apps, use Settings to add, change, or delete short words and what they stand for. |
| Devices | Every device and when the server last heard from it: a few minutes old at most while the app is connected, and from the last connection while it is offline. See [List devices](#list-devices). |

Two settings are changed only through the server's [HTTP API](#the-http-api). They control how often a thing must come back to be a candidate and when an area is said to have too many topics.

### Keys on Linux

| Keys | What they do |
|---|---|
| `c`, `/`, `u` | Capture, search, undo |
| `g` then `n` `t` `i` `l` `a` `r` | Do next, Timeline, Inbox, Lists, All areas, Tree |
| `g` then `y` `c` `p` `w` `x` `s` | By type, What changed, Periods, People, Trash, Settings |
| `j` `k`, `Enter` | Down, up, open the row |
| `Space`, `s`, `m`, `r`, `d d` | Mark done, schedule, move, edit, delete the row |
| `v`, `V` | Select a row, select a range |
| In capture: `Enter`, `Shift+Enter`, `Ctrl+Enter` | Same as the highlighted match, Place as new, Decide later |

All of them are in [packages/web/README.md](packages/web/README.md).

## How it fits together

- **The engine** is [packages/core](packages/core/README.md). Every change is one operation there, run in one transaction and recorded in an event log. The server, both apps, and the agent tools run the same engine, so there is one copy of the rules.
- **Each device has a full copy** and reads and writes only that copy. The app opens and works with no connection.
- **The server** keeps the one true copy. It runs each change again, gives it a number, and sends it to the other devices.
- **The Linux app** is a window around the screens in `packages/web`. A Node process beside it holds the copy, syncs, and hosts the agent tools. Closing the window stops all of it.
- **The Android app** has native screens. The engine runs under them in a webview that shows nothing.

**A confirmed change.** The app says a change is made once it is written to the device's disk. The server confirms a change to a device only when it is on the server's disk. Until then the device keeps it in its queue.

**Offline.** Changes stay on the device and go out by themselves when the server is reached. The app never shows a queue, only a mark when it is offline or sync has stopped.

**When two devices disagree,** the change the server receives later wins for the same field. The other stays in the history, and counts add up. When a change cannot be applied because its target is gone, the text you typed goes to the Inbox with a note. [docs/sync.md](docs/sync.md) has every case.

### The stack

| Part | Choice | Why |
|---|---|---|
| Language | TypeScript for the engine, the server, the agent tools, and the Linux screens | They share one set of types and one copy of the rules, so a rule cannot drift between server and client. |
| Runtime | Node.js 24 or newer | Runs the server, the agent tools, and the Linux app's local process. |
| Database | SQLite, through Node's built-in `node:sqlite`; the official WebAssembly build on Android | One user and one file. Full-text search (FTS5) is built in, and there is no native module to compile. |
| History | An append-only event log in the same database | Gives undo, history, batch undo for agents, and the basis for sync. |
| Validation | zod schemas in core | The same schemas check API input, tool input, and sync messages. |
| HTTP API | Fastify | Mature, fast, and schema-first. |
| Agent tools | The official MCP TypeScript SDK, on a localhost port of the desktop | An agent works on the desktop's copy, offline too, and never holds a credential for the server. |
| Linux screens | React, Vite, plain CSS | Suited to a dense interface with editing, drag and drop, and offline state. |
| Apps | Tauri 2 shells in Rust; Jetpack Compose for the Android screens | A small binary around the system's webview. On Android, native screens behave as the platform's own do, while the engine stays the same code. |
| Tests | Vitest; JUnit for Kotlin; `cargo test` for Rust | One runner for every TypeScript package. |
| Packages | npm workspaces | No extra tooling. |

## Setting up a server

### What you need

- **A Linux machine with Docker and Docker Compose.**
- **A public name with HTTPS in front of the server,** such as `https://atlas.example.com`. The server speaks plain HTTP, and the compose file publishes it on `127.0.0.1` only. You put a reverse proxy or tunnel that ends TLS in front of that port.
- **A certificate from a public authority.** The Android app accepts only `https://` addresses, and only certificates from the public authorities built into it. One you signed yourself does not work there. The Linux app also accepts `http://` for a server on the same machine, such as `http://127.0.0.1:4317`.

**The device token is the only gate.** Anyone who holds one can read and change everything. There is no user name, no password, and no web page to sign in on.

What stands in front of the server must:

1. Pass the public name on as the `Host` header.
2. Let WebSocket upgrades through on `/sync`.
3. Pass the `Authorization` header on.
4. Be the only way to reach the port from outside.

[The server's README](packages/server/README.md#network-safety) has the details.

### Get the image

You need two files from this repository in one folder: `docker-compose.yml` and `.env.example`. Cloning the repository gives you both. Run every `docker compose` command from that folder.

**Use the published image.** `docker-compose.yml` names it already. It is for `linux/amd64`, and the workflow publishes it to `ghcr.io/<owner>/atlas` with these tags:

| Tag | What it is |
|---|---|
| `latest` | The newest commit on the default branch. The compose file uses it. |
| `v…` | A version. It is published when that git tag is pushed. |
| a commit's full SHA | The image of that commit. Every published image has this tag. |

To stay on one version, replace `latest` in the compose file with one of the others.

**Or build it from a clone.** In `docker-compose.yml`, remove the `image:` line and take the `#` off the `build: .` line. Then run:

```sh
docker compose build
```

Without Compose, `docker build -t atlas .` builds the same image.

### Settings

```sh
cp .env.example .env
```

Edit `.env`. Docker Compose reads it from the folder you run it in.

| Setting | Default | What it does |
|---|---|---|
| `ATLAS_ALLOWED_HOSTS` | `localhost,127.0.0.1` | The names this server answers to, separated by commas. **Add your public name,** without `https://`. A request for any other name is refused with `bad_host`, so without it no app can connect. |
| `ATLAS_PORT` | `4317` | The port on this machine, on `127.0.0.1` only. Inside the container it is always 4317. |
| `ATLAS_TIMEZONE` | empty (UTC) | The time zone that decides what "today" is until **Time zone** is set in an app, such as `America/Sao_Paulo`. |
| `ATLAS_LOG_LEVEL` | `warn` | `silent`, `error`, `warn`, `info`, or `debug`. See [Logs](#logs). |
| `ATLAS_BEHIND_TUNNEL` | `0` | With `1`, failed sign-ins are counted by the address in the `CF-Connecting-IP` header. See below. |
| `ATLAS_CORS_ORIGINS` | empty | Web origins whose pages may call the server from a browser, separated by commas. The apps need none. |
| `ATLAS_BODY_LIMIT` | `1048576` | The largest request body and sync message, in bytes. From 1024 to 67108864. |

**`ATLAS_BEHIND_TUNNEL`** is for a proxy that sets `CF-Connecting-IP` itself on every request, as Cloudflare's does. Behind any other proxy, leave it at `0`. It must be `0` when the server can be reached without that proxy, because a visitor could then forge the header.

The image fixes two more settings, and `.env` does not change them: `ATLAS_HOST` is `0.0.0.0`, the address inside the container, and `ATLAS_DB` is `/data/atlas.db`.

The server does not start with a bad value. The log says which one it is.

### Start it

```sh
docker compose up -d
```

Run the same command after every change to `.env` or `docker-compose.yml`. The container restarts by itself after a crash or a reboot, unless you stopped it.

Check it:

```sh
docker compose ps                        # "healthy" after about half a minute
curl http://127.0.0.1:4317/health        # {"ok":true}
curl https://atlas.example.com/health    # the same, through your proxy
docker compose logs atlas
```

`/health` needs no token, but it answers only to a name in `ATLAS_ALLOWED_HOSTS`. An answer with `"bad_host"` means the name you used is not in that setting. The log has a line that says "Atlas is listening on …" with the database's path.

### Where the data is

Everything is in one SQLite file, `/data/atlas.db`, on the Docker volume `atlas-data`. While the server runs, its newest changes can be in `atlas.db-wal` beside it.

The file holds every area, item, and thought, private ones included, the full history, and a hash of each device's token. **Atlas does not encrypt it.** Protect the machine and your backups accordingly.

`docker compose down` keeps the volume. **`docker compose down -v` deletes it, with all your data.**

## Devices and server commands

Each app you connect is a device with a token of its own. Devices are managed only on the server's machine, never from an app or over HTTP.

The first `atlas` below is the service in the compose file and the second is the command. While the server is stopped, replace `docker compose exec atlas atlas` with `docker compose run --rm atlas`.

| Command | What it does |
|---|---|
| [`device add`](#add-a-device) | Adds a device and prints its token. |
| [`device list`](#list-devices) | Lists every device. |
| [`device revoke`](#revoke-a-device) | Turns a device's token off. |
| [`kept list`, `kept forget`](#changes-the-server-could-not-run) | Shows and deletes changes the server could not run. |
| [`restored`, `restored --status`](#restoring-from-a-backup) | Takes missing changes back from the devices after a restore. |
| `help` | Prints the commands and the settings. |
| `serve` | Starts the server. The container runs it for you. |

### Add a device

```sh
docker compose exec atlas atlas device add laptop --kind desktop
docker compose exec atlas atlas device add phone --kind phone
```

It prints the device's name and id, and then its token, which starts with `atlas_`.

- **The token is shown once.** The server keeps only a hash. Copy it before you close the terminal, and keep it until the app says "Connected".
- **If you lose it,** revoke the device, add it again, and enter the new token in the app. The app keeps its copy and the changes it has not sent.
- **`--kind`** is required: `desktop` for the Linux app, `phone` for the Android app. Agents can change things only through a `desktop`.
- **The name** has lowercase letters, digits, `-`, and `_`, up to 63 characters, and starts with a letter or a digit. Two active devices cannot have the same name. A revoked device's name can be used again.
- Give each app a token of its own.

### List devices

```sh
docker compose exec atlas atlas device list
```

```
01JZ8Q4W7M3N5P6R8T9V0X1Y2Z  laptop               desktop  last seen 2027-03-14T09:26:53.589Z
01JZ8Q9C2D4E6F8G0H1J3K5M7N  old-phone            phone    revoked 2027-02-01T18:04:10.112Z
```

The columns are the device's id, its name, its kind, and its state. Times are in UTC. Devices are listed oldest first, and revoked ones stay as a record.

**Last seen** is the last time the server heard from the device, to within a minute: a request made with its token, or any message on its sync connection. An open app says something about every 25 seconds, so a device that stays connected stays current. `last seen never` means its token has not been used.

This is the server's own record. The server tells each connected app these times when it connects and about once a minute while they move, so the **Last seen** column in an app's Settings can be a few minutes older than this list. An app that is offline shows the times from its last connection, and one connected to a server version that does not send them shows the times from the last full copy it took.

### Revoke a device

```sh
docker compose exec atlas atlas device revoke old-phone
```

It takes a name or an id. The token stops working at once, and an open connection is closed within about a second. It cannot be undone. To let the device back in, add it again.

- **What it can no longer do:** receive changes, send changes, or read anything from the server. Its app says "Token rejected".
- **What it still has:** its own full copy, as it was. The app still opens and can change that copy. Atlas cannot erase a device from afar.
- **Changes it had not sent** stay in its queue. If you add the device again and enter the new token in its app, they are sent then. If the device is gone, so are they.

### Changes the server could not run

When a change from a device is not valid, or fails every time the server tries it, the server keeps what was typed instead of losing it. This list is normally empty.

```sh
docker compose exec atlas atlas kept list
docker compose exec atlas atlas kept forget <operation-id>
```

`kept list` prints two lines for each change: first the operation's id, the time, the device, who made it, the operation's name, and the reason; then what it held. **This prints your private text.** Look for it when an app showed a change that later vanished, or when the log says an operation was dropped. Enter the text again in an app, then delete the entry with `kept forget`.

## Connecting the apps

The apps are built from this repository: see [Building from source](#building-from-source). Both work before they are connected, and what you make then is sent once they are.

Enter the address first and then the token. A token belongs to the address it was entered for.

**Linux**

1. Open **Settings**. Type the address in **Server address**, such as `https://atlas.example.com`, and press Enter.
2. Atlas asks **Sync with this server?** in a box of its own. Choose **Yes**. No is the default, and two minutes without an answer also mean No.
3. Press **Replace…** beside **Device token**, paste the token, and press **Replace token**.

**Android**

1. Open **Settings**. Type the address in **Server address** and tap **Save address**.
2. Answer **Yes** to **Sync with this server?**
3. Tap **Set token…**, paste the token, and tap **Save token**.

The address is the server's name and nothing after it, with a port if it needs one. The first connection fetches a full copy. A device that already holds changes keeps them and sends them on top.

**Changing the address** asks the same question again and removes the token, so a token is never sent to another server. A copy also stays with the server it first synced with, by its address. Pointed at another address, it stops and says "This copy belongs to another server". Set the old address again, with a token for it, to carry on.

### What the connection status means

The status is at the top of **Settings**. The Linux app also shows a problem in the header. The Android app shows one at the bottom of the screen when it needs something from you.

| Status | What it means | What to do |
|---|---|---|
| Connected | The device is in step with the server. | Nothing. |
| Checking | The app has just started. | Wait. |
| Offline | The server cannot be reached, or no address or token is set. Your changes are kept. | If it stays, open `https://<your name>/health` on that device. If that answers, check that your proxy passes WebSocket upgrades on `/sync` and the `Authorization` header. |
| Token rejected | The token is wrong or revoked. Your changes are kept. | Add the device again and enter the new token. |
| Update needed | The app and the server have different versions of the database's form. Your changes are kept. | Update the older of the two. The app tries again by itself within about ten minutes, or at once when it is restarted. |
| This copy belongs to another server | The address names a server this copy does not belong to. | Set the old address again. |
| Server is behind this device | The server lacks changes it once confirmed, usually after a restore. The server takes no changes from any device. | Run [`restored`](#restoring-from-a-backup). |
| Bringing the server up to date | This device is giving the server back what it lacks. | Leave the app open. |
| The server is being restored | The server waits for other devices. | Open Atlas on the devices you named. |
| Server and this device disagree | Their records are different and cannot be joined. Sync has stopped and everything is kept. | See [When a device disagrees](#when-a-device-disagrees). |

## Running it day to day

### Updating

Update the server first, and then the apps.

```sh
docker compose pull          # or, if you build it: git pull && docker compose build
docker compose up -d
docker compose logs atlas
```

Then [build](#building-from-source) and install the apps from the same version.

**Why in that order.** A new version may need the database in a newer form. The server makes a backup before it changes anything. The apps make none, and an older app cannot open a copy that a newer one has changed. So let the server succeed first. An app with another form than the server's says "Update needed", keeps working, and keeps its changes until both match.

**What the server does when the form changes:**

1. It makes a complete copy beside the database and checks it: `/data/atlas.db.before-v<version>-<time>.bak`. The log names the file.
2. It changes the database in one step. If that fails, nothing has changed and the older version can go on with the database.
3. It keeps the newest three of these backups and removes older ones.

**If the backup cannot be made,** nothing is changed and the server does not start. The log says why, for example a full disk. It needs room for one more copy of the database and for the change itself.

After a change of form, an older version cannot open the database, only the backup. [docs/restore.md](docs/restore.md) says how to go back to one.

```sh
docker compose exec atlas ls -l /data
```

### Backups

The server's own backups are made only when the form changes, and they are on the same volume. **Backups that leave the machine are yours to make.**

**While the server runs,** do not copy `atlas.db` as a plain file, because its newest changes may be in `atlas.db-wal`. Have SQLite write a complete copy, take it out of the container, and remove it there:

```sh
docker compose exec atlas node -e 'new (require("node:sqlite").DatabaseSync)("/data/atlas.db", { readOnly: true }).prepare("VACUUM INTO :copy").run({ copy: "/data/backup.db" })'
docker compose cp atlas:/data/backup.db ./atlas-backup.db
docker compose exec atlas rm /data/backup.db
chmod 600 atlas-backup.db
```

The first command fails if `/data/backup.db` is still there from last time.

**With the server stopped,** copy the whole folder into one that does not exist yet:

```sh
docker compose stop
docker compose cp atlas:/data ./atlas-data
docker compose start
```

Keep `.env` and `docker-compose.yml` with your backups, and store them on another machine. A backup holds everything you have in Atlas, unencrypted. It also holds anything you erase later, until you delete the backup.

### Restoring from a backup

A backup lacks what changed after it was made. The devices still hold those changes and give them back. **Run `restored` before the server starts.** If the server takes new changes first, its record and the devices' may no longer fit together.

1. Stop the server and keep a copy of what is there:

   ```sh
   docker compose stop
   docker compose cp atlas:/data ./atlas-before-restore
   ```

2. Put the backup in place. This is for a file named `atlas-backup.db` in the current folder. The database must belong to the container's `node` user, and the old `-wal` and `-shm` files must go:

   ```sh
   docker compose run --rm --user root --entrypoint sh -v "$PWD:/backup:ro" atlas \
     -c 'cp /backup/atlas-backup.db /data/atlas.db && rm -f /data/atlas.db-wal /data/atlas.db-shm && chown node:node /data/atlas.db'
   ```

3. Revoke any device you no longer hold. The backup does not know what you revoked after it was made. Add again any device that was added after the backup, and enter its new token in its app:

   ```sh
   docker compose run --rm atlas device list
   docker compose run --rm atlas device revoke old-phone
   docker compose run --rm atlas device add laptop --kind desktop
   ```

4. Name every device you still use and hold:

   ```sh
   docker compose run --rm atlas restored laptop phone
   ```

5. Start the server and open Atlas on each of those devices:

   ```sh
   docker compose up -d
   ```

6. See how far it is:

   ```sh
   docker compose exec atlas atlas restored --status
   ```

   It shows which devices have connected, how many changes each gave, which ones disagree, and whether it is done. At the end it lists every device that can connect. Revoke any you do not hold.

Until every named device has connected and their changes agree, the server takes no changes from anyone. The devices keep theirs. If a device cannot come online, run `restored` again without it.

**If you forgot the command,** the server stops taking changes as soon as a device shows that it holds more. Run `restored --status`; it says what to do next.

[docs/restore.md](docs/restore.md) explains all of it, including what does not come back.

### When a device is lost

1. Revoke it at once:

   ```sh
   docker compose exec atlas atlas device revoke phone
   ```

2. Add its replacement, and enter the new token there.

The lost device keeps the copy it had, and Atlas does not encrypt that copy. The device's own lock and disk encryption are what protect it. On Android the copy is in the app's private storage and in no phone backup. On Linux it is readable by your user account only.

### When a device disagrees

"Server and this device disagree" appears after a restore that went on without that device, or when the restored server made changes of its own before the device connected. The device keeps everything and sync stays stopped. You have two ways out:

- **Keep what the device has.** Restore the same backup again, and name that device with `restored` before the server starts. See [docs/restore.md](docs/restore.md#when-the-records-disagree).
- **Keep what the server has.** Give the device a fresh copy. **Changes that only this device holds are lost,** so note them down first.
  - **Linux:** close Atlas, run `mv ~/.local/share/atlas ~/.local/share/atlas.old`, and start it again. The address and the token are kept in `~/.config/atlas/` and still work.
  - **Android:** use "Clear storage" for Atlas in Android's settings. This also clears the address and the token, so add the device again on the server and enter both.

### Moving the server to another machine

Keep the same public name. A copy knows its server by its address, so a new name looks like another server to every app.

1. On the old machine, stop the server for good and copy its data:

   ```sh
   docker compose stop
   docker compose cp atlas:/data ./atlas-data
   ```

2. Bring `docker-compose.yml`, `.env`, and the folder `atlas-data` to one folder on the new machine. Before you start the server there, put the data on its volume:

   ```sh
   docker compose run --rm --user root --entrypoint sh -v "$PWD/atlas-data:/backup:ro" atlas \
     -c 'cp /backup/atlas.db* /data/ && chown node:node /data/atlas.db*'
   docker compose up -d
   ```

3. Point the public name at the new machine.

The devices reconnect with the tokens they have. You do not need `restored`, because nothing is missing. Do not start the old server again.

### Logs

```sh
docker compose logs -f atlas
```

| Level | What it logs |
|---|---|
| `error` | Failures inside the server. |
| `warn` (default) | Also changes it dropped, a device that holds more than the server, and once a minute how many sign-ins failed. |
| `info` | Also every request, by method and route. |
| `debug` | Also anything the web framework logs at that level. Atlas has no messages of its own there. |
| `silent` | Nothing. |

The log never holds a device's token, and a request is logged by its route, not by its address. Lines about starting and about backups are printed at every level.

### The HTTP API

The apps do not need it, but the same operations are open over HTTP to anyone with a device's token. Read the token into a variable so it does not stay in your shell's history:

```sh
read -rs TOKEN
curl -H "Authorization: Bearer $TOKEN" https://atlas.example.com/openapi.json
```

Both apps also manage shorthand in Settings. The two thresholds below can be changed only here. The apps pick up changes through sync.

```sh
# Shorthand: capture then matches "sw" with "sea witch". GET /aliases lists them.
curl -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"term": "sw", "expansion": "sea witch"}' https://atlas.example.com/aliases

# How many repeats make an unscheduled item a Do next candidate (default 3).
curl -X PUT -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"value": 4}' https://atlas.example.com/settings/repeat_candidate_threshold

# An area with more topics than this is marked as crowded (default 10).
curl -X PUT -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"value": 12}' https://atlas.example.com/settings/topic_warning_threshold
```

The routes are in [packages/server/README.md](packages/server/README.md#routes).

### Limits

- **Failed sign-ins** are limited to 30 a minute from one address and 300 a minute from everyone. More are answered with status 429. A valid token is never refused because of this.
- **A device** may make 100 requests a second on average.
- **Size:** a request or a sync message has at most 1 MiB, unless `ATLAS_BODY_LIMIT` says otherwise.
- **Certificates:** the Android app trusts only the public authorities built into it, not ones added to the phone. The Linux app trusts what Node trusts, and reads `NODE_EXTRA_CA_CERTS` and `NODE_USE_SYSTEM_CA`. It does not sync through a proxy named in `HTTP_PROXY` or `HTTPS_PROXY`.
- **Android syncs only while the app is open.** It catches up when you open it.
- **Android may clear the app's copy** without asking when the phone is low on space, because the copy is in the webview's storage. Changes you made and that were not sent yet are also in a journal in the app's own files, which the webview cannot clear. They come back at the next start, and the rest comes back from the server.
- **"Clear storage" or uninstalling on Android** removes the copy and the journal. Changes not sent yet are lost, so let the phone sync first.

## Agent tools

The Linux app hosts a set of tools for AI agents over MCP (Model Context Protocol), so that an agent such as Claude Code can sort your Inbox, tell you what is next, or file notes from another project. They run on `127.0.0.1` only, for as long as the Atlas window is open. The Android app and the server have none.

**Connect a client:**

1. In **Settings**, look for **Agent tools**. It says "Running · localhost:4318".
2. Press **Copy local secret**.
3. Register the tools. For Claude Code, in every project on the machine:

   ```sh
   claude mcp add --transport http --scope user atlas http://127.0.0.1:4318/mcp \
     --header "Authorization: Bearer <local secret>"
   ```

   Any other client needs streamable HTTP at `http://127.0.0.1:4318/mcp` with the same header.

**The secret** is made at the app's first start and is kept in `~/.config/atlas/config.json`, under `agentTools.secret`. It is not the device token, and an agent never gets the token. Any program that has the secret can use the tools. To change the secret or the port (`agentTools.port`), close Atlas, edit the file, and start Atlas again. If another program has the port, Atlas runs without the tools and says "Not running".

**What an agent can do:** read everything not hidden from it, capture, place, create, edit, move, merge, archive, schedule, finish, and change lists, periods, and Do next. It works on this device's copy, offline too, and its changes sync like yours. They apply at once, with no approval step.

**What it cannot do:** see or change anything hidden from agents, use or empty the trash, erase text, change who can read a thing, undo anyone else's changes, or change any setting but the time zone. It is also refused when a change would touch something hidden inside a visible thing. A desktop that has never synced answers agents' reads and refuses their changes.

**How its changes are marked:** history names the agent and the device, such as `agent:claude-code` on `laptop`. Everything an agent does for one request is one batch. **What changed** shows it under **Agent changes**, with one **Undo** for all of it. You can undo it from any of your devices.

A standalone program, `npm run agent-tools`, offers the same tools through the server on a machine where the app does not run. [docs/agent-tools.md](docs/agent-tools.md) lists every tool, and [packages/mcp/README.md](packages/mcp/README.md) has the configuration.

## Building from source

The workflow publishes only the server's image, so you build the apps yourself. Everything needs **Node.js 24 or newer**. Run these from the root of a clone:

```sh
npm install
npm run build        # every TypeScript package
npm run typecheck
npm test             # every package; the whole suite takes long
```

`npx vitest run packages/core` runs the tests of one package.

### The server without Docker

```sh
npm run atlas -- device add laptop --kind desktop
npm run server
```

It listens on `http://127.0.0.1:4317` and keeps its database in `data/atlas.db`. Every server command works this way after `npm run atlas --`. The settings are the same environment variables, with `ATLAS_HOST` and `ATLAS_DB` as well. They are read from the environment and not from `.env`. See [packages/server/README.md](packages/server/README.md).

### The Linux app

To build it you also need Rust and the development files of WebKitGTK 4.1.

```sh
npm run build:app -w @atlas/desktop
packages/desktop/src-tauri/target/release/atlas
```

The second line starts it. The app is that one file, and you can copy it to wherever you keep programs. To run, it needs a Linux desktop with WebKitGTK 4.1 and a `node` of version 24 or newer on the `PATH`. It keeps its copy in `~/.local/share/atlas/` and its settings in `~/.config/atlas/`. More is in [packages/desktop/README.md](packages/desktop/README.md).

### The Android app

To build it you also need a JDK (21), Rust with the `aarch64-linux-android` target, and the Android SDK at `~/android-sdk` or where `ANDROID_HOME` says, with these packages: `cmdline-tools`, `platform-tools`, `platforms;android-37.0`, `build-tools;36.0.0`, and `ndk;28.2.13676358`.

```sh
npm run build:apk -w @atlas/android
```

It makes `packages/android/out/atlas-debug.apk`, for 64-bit ARM phones with Android 8 or newer and Android System WebView 109 or newer. Copy it to the phone and open it there, or install it with `adb install -r packages/android/out/atlas-debug.apk`. A new build installs over the old one and keeps the data.

**Keep the signing key.** The APK is signed with the debug key of the machine that builds it, `~/.android/debug.keystore`. Android updates the app only with the same key. With another key you have to uninstall the app first, which deletes its copy.

```sh
npm run build:apk:sample -w @atlas/android
```

This makes "Atlas sample" in `packages/android/out/atlas-sample.apk`, a separate app full of made-up data to look around in. Do not connect it to your server. More is in [packages/android/README.md](packages/android/README.md).

## What is in the repository

| Path | What it is |
|---|---|
| [packages/core](packages/core/README.md) | The engine: the database schema, the event log, and every operation. |
| [packages/sync](packages/sync/README.md) | The sync client each app runs. |
| [packages/server](packages/server/README.md) | The HTTP API, the server's side of sync, and the `atlas` command. |
| [packages/mcp](packages/mcp/README.md) | The agent tools. |
| [packages/web](packages/web/README.md) | The Linux app's screens. |
| [packages/desktop](packages/desktop/README.md) | The Linux app: the window, and the process that holds the copy. |
| [packages/android](packages/android/README.md) | The Android app: native screens over the same engine. |
| [Dockerfile](Dockerfile), [docker-compose.yml](docker-compose.yml), [.env.example](.env.example) | The server as a container, and its settings. |
| [.github/workflows/image.yml](.github/workflows/image.yml) | Builds and publishes the server's image. |

| Document | What it holds |
|---|---|
| [docs/concepts.md](docs/concepts.md) | The model: areas, topics, items, thoughts, repeats, lists. |
| [docs/time.md](docs/time.md) | The scheduler, the timeline, and Do next, and why they are separate. |
| [docs/interactions.md](docs/interactions.md) | How the parts affect each other: time on the tree, lists, moving, merging, archiving, agents. |
| [docs/flows.md](docs/flows.md) | Capture, matching, placing, scheduling, finishing, and review, step by step. |
| [docs/interface.md](docs/interface.md) | The screens and what each one shows. |
| [docs/data-model.md](docs/data-model.md) | The tables, the rules, privacy, and the list of core operations. |
| [docs/agent-tools.md](docs/agent-tools.md) | The MCP tools and what an agent can and cannot do. |
| [docs/sync.md](docs/sync.md) | Offline use and sync, and what happens when two devices disagree. |
| [docs/sync-operations.md](docs/sync-operations.md) | The rule for every operation when its target changed on another device. |
| [docs/sync-design.md](docs/sync-design.md) | How the code carries sync out: the local copy, the messages, rebase, scrubbing. |
| [docs/restore.md](docs/restore.md) | Putting the server back from a backup without losing what the devices hold. |

## Licence

AGPL-3.0. The text is in [LICENSE](LICENSE).
