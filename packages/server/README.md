# @atlas/server

The HTTP API of Atlas. It is a thin layer over [@atlas/core](../core/README.md): a route checks who is calling, assembles one input object, and calls one core function. No rule about the data lives here.

## Run it

From the repository root:

```sh
npm install
npm run atlas -- device add laptop --kind desktop   # prints a token, once
npm run server                                      # http://127.0.0.1:4317
```

Both commands build the core and the server first. The database is created at `data/atlas.db` (the `data/` folder is ignored by git).

**Every commit is synced to disk** (`synchronous = FULL` in write-ahead mode). A device drops a change from its queue when the server answers it, so that answer has to survive a power cut. The cost is one `fsync` for each change: some milliseconds on an SSD, so a burst of 100 queued changes can take about a second longer to take in. If the log does go backwards (a restored backup), see "After restoring a backup" below.

| Variable | Default | Meaning |
|---|---|---|
| `ATLAS_DB` | `data/atlas.db` | database file |
| `ATLAS_HOST` | `127.0.0.1` | address to listen on |
| `ATLAS_PORT` | `4317` | port |
| `ATLAS_ALLOWED_HOSTS` | none | extra `Host` names to accept, comma separated. Required when `ATLAS_HOST` is not loopback: the server does not start without it |
| `ATLAS_CORS_ORIGINS` | none | browser origins allowed to call, comma separated |
| `ATLAS_BODY_LIMIT` | `1048576` | largest request body, in bytes |
| `ATLAS_LOG_LEVEL` | `warn` | `silent`, `error`, `warn`, `info`, `debug` |
| `ATLAS_BEHIND_TUNNEL` | off (`0`) | set to `1` when the server sits behind a proxy that sets `CF-Connecting-IP` (Cloudflare's), so that rate limits on failed sign-ins count the client's address. Do not set it when the server can be reached directly: a client could then forge the header |
| `ATLAS_TIMEZONE` | the machine's zone | IANA zone "today" is counted in until the `timezone` setting is set, for example `America/Sao_Paulo` |

Whichever `atlas` command opens the database first after an update backs it up and migrates it: see "Before a new version changes the database" below.

In a container (the `Dockerfile` and `docker-compose.yml` at the root) the database is `/data/atlas.db`, on a volume, `ATLAS_HOST` is `0.0.0.0`, and the command is `atlas`; the compose file shows how to run it.

## Devices

Every client has its own token. Devices are managed at the command line, on the machine that holds the database, and never over HTTP.

```sh
npm run atlas -- device add laptop --kind desktop
npm run atlas -- device add pocket --kind phone
npm run atlas -- device list
npm run atlas -- device revoke pocket                                 # by name or by id
npm run atlas -- restored laptop pocket                               # after a backup was put in place: see below
npm run atlas -- restored --status                                    # how far that is
npm run atlas -- kept list                                            # what devices typed that the sync server could not run
npm run atlas -- kept forget <operation-id>                           # delete one of them, once it is dealt with
```

- The token is printed once. Only its SHA-256 hash is stored.
- A device is a `desktop` or a `phone`. Its requests act as `user` and see everything. Every change records the device it came from beside the actor, so two desktops are told apart in history. The device always comes from the token: nothing in a body, a query string, or a header can name one.
- There is no agent device and no agent token. An agent acts through the desktop, which marks its requests; see Agents below.
- `device list` shows when the server last heard from each device: an authenticated HTTP request, or any message on its sync socket. It is written at most once a minute for each device, and is not in the event log.
- A revoked token stops working at the next request. Revoking cannot be undone; add the device again to get a new token.

## Before a new version changes the database

A new version may need the database in a newer form (a schema migration). The server then makes a backup first, and an older version cannot open the database afterward.

- **The backup** is a complete copy, made with SQLite's own `VACUUM INTO` while no other process can write. It is checked and forced to disk before the first migration runs. It sits beside the database, readable by its owner only, and its name gives the schema version it holds and the time in UTC: `atlas.db.before-v10-20270214T091503120Z.bak`. The server prints its path to standard error. A new, empty database gets none, and neither does an update that leaves the form as it is.
- **No backup, no migration.** If the copy cannot be made (no room, no permission, a volume mounted read-only), nothing is changed, the server does not start, and the message says why. It needs room for one more copy of the database, and for the migration itself.
- **A migration that fails changes nothing.** All the migrations of one update run in one transaction, however many versions they span. The message names the backup. The version of Atlas that ran before can go on with the database.
- **The newest three stay.** Each is as large as the database, so a volume does not fill, and a fault noticed one update later still has its backup. Older ones are removed once an update's migrations are over. A server that is started again and again on a migration that fails keeps one copy of the same content, not one for each start. Files with any other name are never touched.
- **A scrub or an emptied trash removes every backup that still holds the erased text,** at once, so what it removes is gone from here too. This leaves no backup until the next migration. If one cannot be removed, the server says which on standard error and tries again after each change. A backup copied to another place is out of its reach: delete those yourself. The input of a refused operation deleted with `atlas kept forget` stays in a backup made before that until the backup goes.

These backups are on the same disk as the database, and are made only when its form changes. **Backups that leave the machine are yours to arrange.** Copy the database with SQLite (`VACUUM INTO`, or `.backup` in its shell) and not as a plain file while the server runs, since its newest changes may still be in `atlas.db-wal`.

**To go back to one of these backups,** stop the server and put it in place as "After restoring a backup" says, by copying it and not moving it: `cp atlas.db.before-v10-….bak atlas.db`. The file has to belong to the user the server runs as. Then start the version of Atlas that ran before; a version that needs the newer form makes a backup and migrates again. Devices that have synced since the backup hold changes it lacks, so `atlas restored` comes before the start.

## After restoring a backup

A backup lacks what was changed after it was made. The devices still hold those changes, and give them back. What this does and why is in [docs/restore.md](../../docs/restore.md).

1. Stop the server and put the backup in place of the database file. Remove `atlas.db-wal` and `atlas.db-shm` if they are there: they belong to the old file.
2. With the server still stopped, revoke any device you do not hold any more, and add any that needs a new token (see below).
3. Still with the server stopped, name every device you still use and hold:

   ```sh
   npm run atlas -- restored laptop pocket
   ```

4. Start the server and open Atlas on all of those devices. Nothing is written until each has connected and their changes have been found to agree.
5. `npm run atlas -- restored --status` shows which have connected, which disagree, how many changes each gave, and whether it is done. The server takes changes again by itself then, and the status lists every device that can still connect: revoke any you do not hold. If a device cannot come online, or two disagree, run the command again and leave one out.

- **Until then no change is taken** from sync, HTTP (503 `restoring`), or the command line. Devices keep theirs queued. A device that was not named can read nothing but `GET /me`.
- **If you forget the command**, the server stops taking changes when the first device that holds more connects and shows it, and waits for the command. Until then it takes changes and hands them out, and changes of its own cannot be joined with the lost ones. The status says when that has happened: put the backup in place again and start from step 1.
- **Adding and revoking devices** is safe before the server starts and at any time after the command. It is not safe on the running server before the command: a connected device would hear of it. History shows both after the changes that came back.
- **A device added after the backup** has no token that works. In step 2, add it again, and name it by its new name: `device add laptop --kind desktop`, then `restored laptop pocket`. Enter the new token in its settings; the app keeps its copy and its queue. The old entry comes back in the list with the changes and can be revoked. If the old one had the same name, the new one is listed as `laptop-2`. When another device can give the changes, the token can wait until the restore is done: revoke the old entry, then add the device again.
- **A device whose changes do not follow the server's** is refused and keeps everything. The status says which.
- **Update the apps with the server.** An app older than this cannot give anything back, and cannot show the server that it holds more.

## Agents

The desktop hosts the agent tools and calls this server with its own token. A request it makes on behalf of an agent carries one more header:

```sh
curl -s -H "Authorization: Bearer $DESKTOP_TOKEN" -H "X-Atlas-Agent: claude" $API/areas
```

- **The name.** `X-Atlas-Agent: <name>`, where `<name>` matches `^[a-z0-9][a-z0-9_-]{0,39}$`. Anything else, including an empty value or the header sent twice, is 400 `bad_request`.
- **Who may send it.** Only a request authenticated by a `desktop` device. From a `phone` it is 403 `forbidden` on every route, `/me` and the event stream included. Without a valid token the request is 401 before the header is looked at.
- **What it does.** The request acts as `agent:<name>` and reads as `agent`. Every rule for an agent applies: privacy filtering, hidden things answering `not_found`, `private` refusals from the container and dates rules, `forbidden` on privacy edits and on emptying the trash, and the batch rules below. History records each change under `agent:<name>` with the desktop's device, so two agents on the same desktop stay apart, and so does one agent name on two desktops.
- **What it cannot do.** It only takes rights away. Nothing else reads it, and nothing in the path, query, or body can name an actor or a viewer. Devices are still managed only at the command line.
- **Without it** nothing changes: the request is the user's.
- `GET /me` reports the device and the `actor` and `viewer` in effect: `agent:<name>` and `agent` with the header, `user` and `user` without.

## Call it

```sh
TOKEN=atlas_...          # from "device add"
API=http://127.0.0.1:4317

curl -s $API/health

curl -s -H "Authorization: Bearer $TOKEN" $API/areas

curl -s -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"title": "Boat", "areaKind": "asset", "starterTopics": true}' $API/areas

curl -s -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"text": "sand the oars"}' $API/thoughts

curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"window": {"kind": "week", "start": "2027-01-04"}}' $API/nodes/<id>/window

curl -s -N -H "Authorization: Bearer $TOKEN" $API/events/stream
```

- **Input.** An id in the path, filters in the query string, everything else in a JSON body. The body has the fields of the core function's input, minus what the path already gives. Every id is a ULID; anything else in the path, the body, or `X-Atlas-Batch` is 400 `invalid_input`.
- **Output.** What the core function returns, as JSON. A function that returns nothing answers `{"ok": true}`.
- **Errors.** `{"error": {"code", "message"}}`. A broken rule keeps the core's code: `invalid_input` is 400, `not_found` 404 (also for anything hidden from an agent, with the message an unknown id gets), `private` and `forbidden` 403, and every other rule (`do_next_full`, `already_done`, `undo_conflict`, ...) 409. The server adds `restoring` (503, see "After restoring a backup"), `unauthorized` (401), `forbidden` (403, also for `X-Atlas-Agent` from a phone), `bad_host`, `bad_origin` (403), `no_route` (404), `bad_request` (400, also for a malformed `X-Atlas-Agent`, or one that says `user` or `system`), `payload_too_large` (413), `unsupported_media_type` (415), `rate_limited` (429, with `Retry-After`), and `internal` (500, with no detail). A request the framework or Node refuses before any route (an address that cannot be decoded, a body that is not JSON, headers that are too large, something that is not HTTP) gets the same body shape with fixed words; no answer repeats anything the request sent.

### Batches

Everything an agent does for one request should be one batch, so it can be undone in one step. A batch belongs to the writer that opened it, and records the device it was opened from (`device` on the batch). A request with another writer's `X-Atlas-Batch` is refused with 403 `forbidden`.

- An agent is the same writer only under the same name on the same desktop. On one desktop, `agent:claude` and `agent:helper` are two writers; `agent:claude` on the laptop and `agent:claude` on another desktop are two writers as well.
- The user is one person: a batch the user opened on the phone takes the user's changes from a desktop, and any of the user's devices may undo it. An agent may not add to the user's batch.

The user may read and undo any batch. An agent may read a batch only when it may read every change in it; otherwise the batch is `not_found`, in the header too. An agent may undo only its own batches and operations, made under its name from the same desktop; undoing anyone else's is `forbidden`. A batch stays readable when its own changes removed rows (a demoted topic's items, an undone create, what the trash emptied): a removed node counts as it was when it was removed.

```sh
BATCH=$(curl -s -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"summary": "Move the Inbox to where it belongs"}' $API/batches | jq -r .id)

curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H "X-Atlas-Batch: $BATCH" \
  -H "Content-Type: application/json" -d '{"title": "New name"}' $API/nodes/<id>/title

curl -s -X POST -H "Authorization: Bearer $TOKEN" $API/batches/$BATCH/undo
```

The actor always comes from the token, narrowed to `agent:<name>` by `X-Atlas-Agent`, and the device always comes from the token. A request cannot name either.

### Live updates

`GET /events/stream` is a server-sent events stream. On connect, and each time the event log grows, it sends

```
event: seq
id: 412
data: {"seq":412}
```

where `seq` is the newest event's sequence number. A burst of changes produces one message. A client then reads `/events?afterSeq=<the last seq it had>`, or reloads what it shows. The stream carries numbers only, so it is the same for every device. It needs the `Authorization` header like any route, which a browser's `EventSource` cannot send; a web client reads it with `fetch`. A device may hold 8 streams; one more ends its oldest. A stream whose device is revoked is ended within a second and before any further message.

## Network safety

- **Loopback by default.** The server listens on `127.0.0.1`. Set `ATLAS_HOST` to expose it.
- **No TLS here.** The server speaks plain HTTP. To reach it from another machine, put a reverse proxy that terminates TLS in front of it and keep the server on loopback. Tokens sent over plain HTTP on a network can be read by anyone on the path.
- **Host check.** Bound to loopback, the server answers only to the `Host` names `127.0.0.1`, `localhost`, and `[::1]`, plus those in `ATLAS_ALLOWED_HOSTS`. This stops a web page from reaching the API through a domain it points at 127.0.0.1 (DNS rebinding). Behind a proxy, add the public name: `ATLAS_ALLOWED_HOSTS=atlas.example.com`. Bound to another address, the server answers only to the names in that variable, and refuses to start when it is empty. There is no setting that turns the check off; to reach the server by an address on a home network, list that address.
- **CORS is off.** A request that carries an `Origin` header is refused unless the origin is listed in `ATLAS_CORS_ORIGINS`. Requests without one (curl, the apps, the agent tools) are unaffected. A listed origin may send `Authorization`, `Content-Type`, `X-Atlas-Batch`, `X-Atlas-Agent`, and `Last-Event-ID`.
- **Body limit.** 1 MiB unless `ATLAS_BODY_LIMIT` says otherwise.
- **Tokens.** 256 random bits, compared in constant time, stored only as a hash, accepted only in the `Authorization` header (never in a URL, a cookie, a WebSocket subprotocol, or a sync message), never logged.
- **Every route but `/health` needs the token, the WebSocket upgrade included.** An upgrade without a valid token is answered 401 like any other request and never becomes a socket.
- **Failed sign-ins are limited and counted.** A request with a missing, wrong, or revoked token is a failure. 300 failures a minute from everyone together, or 30 from one client address, and the rest of that minute's are answered 429 `rate_limited` without a look at the database. The client address is the connection's, or the one in `CF-Connecting-IP` when `ATLAS_BEHIND_TUNNEL=1` (an IPv6 address counts by its /64; `X-Forwarded-For` is never read). At most 4096 addresses are counted one by one; the rest share a count. A valid token is never slowed or refused by this: over budget, the server first tells from memory whether a token can be valid (it remembers the hash of each device's token once the device has signed in, and reads the list of live devices at most once in five seconds), and only a token that can be is looked up. A token that names a device the list does not hold has the list read again, at most once a second, so a device added during a flood waits a second at most. Each minute in which anything failed is logged once at `warn`: how many failed, how many were answered 429, from how many addresses. Never a token or an address.
- **A device has a request rate.** 100 requests a second on average after a burst of 2000, for each device; over it the answer is 429 `rate_limited`. Sync has its own limits, below.
- **Connections.** A new connection that has sent nothing within 5 seconds is closed, so silent connections cannot pile up; a real client sends its request as it connects, and a proxy in front must do the same. A request's headers must arrive within 10 seconds and all of it within 30; an idle connection is kept for 10 seconds between requests; one that carries nothing for 60 seconds is closed (streams and sockets send heartbeats). At most 4096 connections are open at once, a backstop for memory that is far above what the timeouts let silent connections add up to. A request refused before it was authenticated does not have its body read: the answer says `Connection: close` and the connection ends.
- **The log.** A request is logged (at `info`) by its method and the route it matched, such as `/nodes/:id`: never its address, which can hold search words or an id.

### Behind a proxy or a tunnel

The server is built to be reached on a public name with nothing but TLS in front of it, so the device token is the only gate. What has to be true, whatever is in front:

- **Nothing reaches the port but what ends TLS.** Publish it on localhost only, or publish no port and share a private container network with the proxy.
- **`ATLAS_HOST=0.0.0.0`** in a container, so that the port can be reached from outside it, and **`ATLAS_ALLOWED_HOSTS=<the public name>`**, for example `atlas.example.com`. The server does not start without the second. Whatever is in front must pass the public name as `Host`.
- **WebSocket upgrades** pass through on `/sync`, with the `Authorization` header.
- **Failed sign-ins** are counted by the address that connects, which behind a proxy is the proxy's own, so all visitors share one count. A valid token is never refused by it. `CF-Connecting-IP` is the only header read for a visitor's address, and only with `ATLAS_BEHIND_TUNNEL=1` (see the table above).
- **`ATLAS_LOG_LEVEL=warn`** (the default): the once-a-minute count of failed sign-ins is logged at `warn`. `info` adds a line for every request.
- **`ATLAS_DB`** on a volume, and `ATLAS_TIMEZONE` if the container's zone is not yours.
- The server keeps an idle connection for 10 seconds. If the proxy reports resets on idle connections, have it close them sooner than that.

## Routes

The machine-readable list is `GET /openapi.json` (OpenAPI 3.1). It is generated from the same route table the server runs on and from the core's zod schemas, so it cannot fall behind. Request shapes are exact; response shapes are not described there (see the core's types).

Besides the routes below, the server itself answers `GET /health` (no token), `GET /me` (the calling device: `id`, `name`, `kind`, `createdAt`, `lastSeenAt`, `revokedAt`, plus the `actor` (`user` or `agent:<name>`) and `viewer` in effect for this request), `GET /openapi.json`, `GET /events/stream`, and the two sync routes, `GET /sync` and `GET /sync/snapshot` (see Sync below). The OpenAPI document describes `X-Atlas-Agent` as a header parameter on every route that takes a token.

### Areas

| Route | Core function | What it does |
|---|---|---|
| `GET /areas` | `listAreas` | Every area in order, with counts, archived ones included. A client groups them as archived (`archivedAt` set), else current or reference by `areaState`. |
| `POST /areas` | `createArea` | Create an area. |
| `GET /areas/:id/tree` | `getAreaTree` | One area with its topics and their items, and the links of the area and of each topic, both ways. |
| `PUT /areas/:id/state` | `setAreaState` | Move an area between current and reference. Does not archive or restore it. |
| `POST /areas/:id/demote` | `demoteArea` | Turn an area into a topic of another area. |

### Topics

| Route | Core function | What it does |
|---|---|---|
| `POST /topics` | `createTopic` | Create a topic in an area. |
| `PUT /topics/:id/project` | `setProject` | Make a topic a project, or stop it being one. |
| `POST /topics/:id/promote` | `promoteTopic` | Turn a topic into an area. All its items move, unchanged, into one new topic named "General". |
| `POST /topics/:id/demote` | `demoteTopic` | Turn an empty topic into an item. Refused (`not_simple`) while it holds any item. |

### Items

| Route | Core function | What it does |
|---|---|---|
| `GET /items` | `listByType` | Every item of one type, across the whole tree. |
| `POST /items` | `createItem` | Create an item in a topic. |
| `PUT /items/:id/type` | `changeItemType` | Change an item's type. |
| `POST /items/:id/promote` | `promoteItem` | Turn an item into a topic; any steps it was given before become items. |
| `POST /items/:id/again` | `doAgain` | Do a finished item again: a new open occurrence linked to it. |
| `POST /items/:id/routine-log` | `logRoutine` | Record that a routine was done once, and move the date it is next due on by its rhythm. |

### Nodes

| Route | Core function | What it does |
|---|---|---|
| `GET /nodes/:id` | `getNode` | One node with its thoughts, links both ways, lists, routine log, what was merged into it, and history, and any checklist steps and attachments made before those were withdrawn. No route makes or changes one. |
| `POST /nodes/lookup` | `getNodes` | Several nodes by id, as a map from each id asked for to its node. Merged ids lead to the survivor; missing, hidden, and trashed ids are left out. |
| `PATCH /nodes/:id` | `editNode` | Edit a node's body, fields, default type, area kind, or privacy. |
| `PUT /nodes/:id/title` | `renameNode` | Rename a node. |
| `POST /nodes/:id/move` | `moveNode` | Move an item to another topic, or a topic to another area. |
| `POST /nodes/:id/reorder` | `reorderNode` | Change a node's place among its siblings. |
| `POST /nodes/:id/merge` | `mergeNodes` | Merge this node into another of the same level. This node goes away and its id redirects. Merging a node hidden from agents into a visible one makes the survivor hidden. |
| `POST /nodes/:id/archive` | `archiveNode` | Archive a node, an area included. It stays where it lives, and an area keeps its state. |
| `POST /nodes/:id/restore` | `restoreNode` | Take a node out of the trash, or else out of the archive. An area comes back in the state it had; the body takes nothing. |
| `POST /nodes/:id/trash` | `trashNode` | Move a node to the trash. |
| `GET /nodes/:id/events` | `listVisibleEventsForNode` | The history of one node, oldest first, without changes the reader may not see. |

### Doing

| Route | Core function | What it does |
|---|---|---|
| `POST /nodes/:id/done` | `markDone` | Finish a task or a project topic. |
| `POST /nodes/:id/reopen` | `reopen` | Back to open, from done or from waiting. |
| `POST /nodes/:id/waiting` | `setWaiting` | Mark something to do as waiting on a person or an event. |
| `GET /waiting` | `listWaiting` | Everything current that is waiting on a person or an event, longest waiting first. |

### Links

| Route | Core function | What it does |
|---|---|---|
| `POST /nodes/:id/links` | `addLink` | Link a node to another node, a URL, a folder, a repo, a person, or a thread. |
| `POST /nodes/:id/related` | `linkRelated` | Link two nodes as related, in both directions. |
| `DELETE /links/:id` | `removeLink` | Remove a link. |

### Trash

| Route | Core function | What it does |
|---|---|---|
| `GET /trash` | `listTrash` | The areas, topics, and items in the trash. |
| `GET /trash/thoughts` | `listTrashedThoughts` | The thoughts in the trash themselves, most recently trashed first, each with `trashedAt`. One filed under a trashed node goes with the node and is not listed. |
| `POST /trash/empty` | `emptyTrash` | Remove what the body names in `nodeIds`, `stepIds`, and `thoughtIds`, and is still in the trash, for good. A node takes everything under it along, the thoughts filed there included. Nothing else goes. A request with none of the three lists is refused with 400 `invalid_input` and deletes nothing. The one operation that deletes. Not open to agents. |

### Thoughts

| Route | Core function | What it does |
|---|---|---|
| `POST /thoughts` | `captureThought` | Capture a thought as typed. Returns it with the nodes it may repeat. The device is the one whose token sent it; the body cannot name one. |
| `GET /inbox` | `listInbox` | Thoughts waiting to be resolved, oldest first. |
| `GET /inbox/matches` | `findInboxMatches` | The closest match of each thought in the Inbox, in the Inbox's order: `{ thoughtId, closest }`, with `closest` null when nothing matches. It reads the caller's own Inbox and takes no ids, so an agent gets no hidden thought and no hidden node. At most 200 thoughts a call (`limit`); `offset` reaches the rest. |
| `POST /matches` | `findMatches` | Find the nodes a piece of text, or a stored thought, may repeat, without capturing it. |
| `GET /thoughts/:id` | `getThought` | One thought. |
| `PATCH /thoughts/:id` | `editThought` | Change a thought's wording. The earlier wording stays in history. |
| `PUT /thoughts/:id/privacy` | `setThoughtPrivacy` | Set a thought's own privacy. Null takes its node's. Only a user may. |
| `POST /thoughts/:id/resolve/same` | `resolveAsSame` | The thought repeats an existing node: attach it and count the repeat. |
| `POST /thoughts/:id/resolve/part` | `resolveAsPart` | The thought belongs inside an existing node: its text is added to the node's notes. |
| `POST /thoughts/:id/resolve/related` | `resolveAsRelated` | The thought is its own item, related to an existing node. |
| `POST /thoughts/:id/resolve/new` | `resolveAsNew` | The thought is something new: an item, a topic, or an area. |
| `POST /thoughts/:id/trash` | `trashThought` | Move a thought from the Inbox to the trash. Returning it to the Inbox restores it. |
| `POST /thoughts/:id/return` | `returnThoughtToInbox` | Put a resolved or trashed thought back in the Inbox. |
| `GET /thoughts/:id/scrub-targets` | `findScrubTargets` | The node titles, node bodies, and step titles that also hold the thought's text, each with the text there now and whether it matches exactly. The user only. |
| `POST /thoughts/:id/scrub` | `scrubThought` | Scrub a secret: the thought's text, and each place listed in `also` (from scrub-targets), becomes `[scrubbed]`, in the rows and in every stored event. Cannot be undone. The user only. |

### Time

| Route | Core function | What it does |
|---|---|---|
| `PUT /nodes/:id/window` | `setWindow` | Schedule a node: give it a window, replacing any it had. A relative window names the node it counts back from. |
| `DELETE /nodes/:id/window` | `clearWindow` | Clear a node's window. |
| `PUT /nodes/:id/deadline` | `setDeadline` | Set the date something is due. Null clears it. |
| `DELETE /nodes/:id/deadline` | `clearDeadline` | Clear a node's deadline. |
| `POST /nodes/:id/slip` | `resolveSlip` | Record the one decision a slipped node asks for. |
| `GET /slipped` | `listSlipped` | Everything open whose window has ended. |
| `GET /overdue` | `listOverdue` | Everything current and not done whose deadline is before today, oldest deadline first. |
| `GET /repeats` | `listRepeats` | Current nodes that came back at least `minimum` times. |
| `GET /timeline` | `getTimeline` | What happened and what is planned between two dates, with deadline and date flags. |

### Periods

| Route | Core function | What it does |
|---|---|---|
| `GET /periods` | `listPeriods` | Named spans of time, in date order. |
| `POST /periods` | `createPeriod` | Create a period and the list that goes with it. |
| `PATCH /periods/:id` | `editPeriod` | Rename a period or move its dates. Everything scheduled to it moves too. |
| `POST /periods/:id/archive` | `archivePeriod` | Archive a period and its list. |
| `POST /periods/:id/restore` | `restorePeriod` | Bring back an archived period, and its list when the two were archived together. |
| `POST /periods/:id/carry` | `carryPeriod` | Move a period's unfinished nodes to another period. |

### Do next

| Route | Core function | What it does |
|---|---|---|
| `GET /do-next` | `getDoNext` | Do next with its limit and the candidates to fill it from. |
| `POST /do-next` | `addToDoNext` | Put a node on Do next. |
| `DELETE /do-next/:id` | `removeFromDoNext` | Take a node off Do next. |

### Lists

| Route | Core function | What it does |
|---|---|---|
| `GET /lists` | `listLists` | Every list, Do next first. |
| `POST /lists` | `createList` | Create a list: made by hand, or generated by a rule. |
| `GET /lists/:id` | `getList` | A list with the nodes it points at. |
| `PUT /lists/:id/title` | `renameList` | Rename a list. |
| `PUT /lists/:id/pin` | `pinList` | Pin a list inside an area, or make it global with a null area. A new title sent with it is saved only if the pin is. |
| `POST /lists/:id/archive` | `archiveList` | Archive a list. |
| `POST /lists/:id/restore` | `restoreList` | Bring back an archived list. The list of an archived period brings the period back too. |
| `POST /lists/:id/entries` | `addListEntry` | Add a node to a list. A `note` is refused (`invalid_input`). |
| `DELETE /lists/:id/entries/:nodeId` | `removeListEntry` | Take a node off a list. |
| `POST /lists/:id/entries/:nodeId/reorder` | `reorderListEntry` | Move an entry within its list. |

### Batches

| Route | Core function | What it does |
|---|---|---|
| `POST /batches` | `startBatch` | Open a batch. Send its id as `X-Atlas-Batch` on each request that belongs to it. |
| `GET /batches` | `listVisibleBatches` | Batches, newest first. An agent sees only batches whose changes it may read. |
| `GET /batches/:id` | `getBatch` | One batch. |
| `POST /batches/:id/undo` | `undoBatch` | Reverse everything a batch did, as one step. An agent may undo only its own batch; the core checks this. |
| `POST /operations/:id/undo` | `undoOperation` | Reverse one operation call, named by the `opId` on its events. Undoing an undo redoes it. An agent may undo only its own. |

### Events

| Route | Core function | What it does |
|---|---|---|
| `GET /events` | `listVisibleEvents` | Events in the order they happened, each with its `actor` and `device` (`{ id, name }`, or null). Page with `afterSeq`; filter with `batchId`, `opId`, `entity`, `entityId`, or `deviceId`. |

### Search

| Route | Core function | What it does |
|---|---|---|
| `GET /search` | `search` | Full-text search over node titles, node bodies, and thought text. `limit` (30, at most 200) and `offset` page through the hits. |

### Warnings

| Route | Core function | What it does |
|---|---|---|
| `GET /warnings` | `getWarnings` | Structure warnings: one-item topics, crowded areas, and tasks that could be routines. |

### Settings

| Route | Core function | What it does |
|---|---|---|
| `GET /settings` | `getSettings` | Every setting, with defaults filled in, plus `today` (the date in the zone in effect) and `timezoneSource` (`setting` or `default`). |
| `PUT /settings/:key` | `setSetting` | Set one setting. A null value clears it back to its default. An agent may set only `timezone`. |

### Aliases

| Route | Core function | What it does |
|---|---|---|
| `GET /aliases` | `listAliases` | The shorthand the matcher understands. |
| `POST /aliases` | `addAlias` | Teach the matcher a shorthand term. |
| `DELETE /aliases` | `removeAlias` | Forget a shorthand term. The user only. |
| `GET /sync/kept` | `listKeptOperations` | The operations the server could not run and kept, with what each carried. The user only. |
| `DELETE /sync/kept/:opId` | `forgetKeptOperation` | Delete what the server kept of one operation. The user only. |

Not served over HTTP: adding and revoking devices (command line only), and opening or migrating the database (done at start-up).

### What a request marked for an agent cannot do

- Read or change anything privacy hides from agents (a node or thought that is `none`, or under something that is). It answers 404 `not_found`, exactly as an id that does not exist. Every id a request names is checked: in the path, in the body (including a relative window's anchor, a placement's sibling, and a list rule's ids), and in the `X-Atlas-Batch` header.
- See a hidden anchor's dates. A visible node whose relative window counts back from a hidden node shows no `relativeTo` and no dates, and is never slipped or open now.
- Change what is inside a node when something inside is hidden from it: archive, restore, trash, move, merge, promote, demote, `setProject`, and `setAreaState` on such a node answer `private`. Editing the node's own title, body, window, or deadline still works, unless it moves dates that a hidden node takes from it.
- Move the dates of a hidden node: a change to a visible anchor that a hidden relative window counts back from (its deadline, its `fields.date`, its type, trashing or merging it), new dates on a visible project topic a hidden item takes its window from, or an undo that would do either. These answer `private`.
- Learn what hidden entries are on Do next. `GET /do-next` reports `room` from the entries the agent sees. Adding can still be refused with `do_next_full`, because hidden entries count toward the limit; the refusal does not say how many there are.
- Add to a batch another writer opened, or undo another writer's batch or operation (`forbidden`). The same agent name on another desktop is another writer.
- Learn about devices beyond the changes it may read. Events about devices are hidden. A visible event shows the device it came from (`{ id, name }`); a device that only changed hidden things never appears, and `GET /events?deviceId=` for it answers `[]`, as for an id that names no device.
- Set any setting but `timezone`, or remove an alias (`forbidden`).
- Set privacy, on a node (`PATCH /nodes/:id`, or creating one with `privacy`) or a thought (`PUT /thoughts/:id/privacy`, or capturing one with `privacy`), or undo a change to it. These answer `forbidden`.
- Read events about private nodes or thoughts, or any event in a batch that touched one. That includes an event that shows a row while it was private (its own privacy `none`, or under a parent that is hidden now), and an event about a removed node that was hidden when it was removed.
- Empty the trash (`POST /trash/empty`), which is the one request that deletes for good.
- Scrub a thought, or ask where its text was copied (`forbidden`).
- Read or delete what the sync server kept of operations it could not run (`GET /sync/kept`, `DELETE /sync/kept/:opId`, `forbidden`).
- Take a snapshot (`GET /sync/snapshot`, `forbidden`) or open a sync connection (`GET /sync`, `forbidden`).

## Sync

Each app keeps a full local copy and syncs it over a WebSocket; see [docs/sync.md](../../docs/sync.md) and [docs/sync-design.md](../../docs/sync-design.md). The message schemas are in core (`packages/core/src/sync/protocol.ts`). The server side is `SyncHub` (`src/sync/hub.ts`), which holds no socket; the route only hands it one.

### Who receives what

A sync connection receives every event in the log, hidden things included, because a device is the user's own and holds everything. So a connection is only ever served to a device token that is valid and not revoked, and **there is no agent mode for a connection**:

- The upgrade request may not carry `X-Atlas-Agent` (403 `forbidden`).
- The `agent` mark is per operation: an `op` with `"agent": "claude"` runs as `agent:claude` with an agent's rights, through the same registry and privacy checks as an HTTP request marked with `X-Atlas-Agent`. A hidden thing is refused in the words of a missing one, and the operation's `result` does not tell them apart. Only a desktop may send it; from a phone the operation is answered `dropped` with code `forbidden`.
- What the connection receives does not change with the mark. The desktop passes its agents' operations through its own local copy, so the desktop's sync client, and the agent tools in front of it, are what keep an agent's reads to what privacy allows.

### `GET /sync`

Upgrades to a WebSocket. Messages are JSON text, one per frame. permessage-deflate is offered; messages under 1 KiB are not compressed.

1. **Authenticate.** Send the device token in `Authorization: Bearer <token>` on the upgrade request. That header is the only place the token is read: an upgrade without a valid one is answered 401 `unauthorized` (429 once failures are over budget), with the body and headers any other request gets, and is never upgraded. So a client must be able to set a header on the opening request: Node's `WebSocket` and Tauri's plugin can; a web page's own `WebSocket` cannot, and no client is one. A `hello` that carries a `token` field is not a valid message and is refused with `protocol`; its token is not read. The token is never taken from the URL (a query string on `/sync` is 400 `bad_request`) or from `Sec-WebSocket-Protocol`: the server never chooses a subprotocol or sends one back, and since the standard has a client that offered one fail when none is chosen, an upgrade that offers one is answered 400 `bad_request` saying so. An upgrade sent while an earlier request on the same connection is still being answered (no client does this) is ended without an answer and counted with the failed sign-ins. Host and Origin are checked on the upgrade request as on any other. These rules go by the route the request matched, so `/%73ync` is `/sync` to them as it is to the router. Only `/sync` upgrades: an upgrade request to any other path is 400 `bad_request` before its route runs.
2. **`hello`** must be the first message: `{"type":"hello","protocol":4,"schemaVersion":<n>,"lastSeq":<last seq applied, 0 for none>}`. Anything else first is refused with `protocol`. A connection that sends no `hello` within 10 seconds is closed.
3. **Refusals.** `{"type":"refused","code":...}`, then the server closes (1008): `revoked` (the device was revoked after the socket opened), `protocol` (another protocol version, or a message out of order), `upgrade-needed` (the device's schema version differs from the server's). A missing, wrong, or revoked token never gets this far: it is the 401 of step 1, which a client sees as a socket that failed to open. (`unauthorized` is still sent by the hub to a transport with no HTTP in front of it, which only tests have.)
4. **`welcome`**: `protocol`, `schemaVersion`, `deviceId`, `seq` (the newest event), and `timeZone` (the server's default zone, which a copy uses while the `timezone` setting is unset).
5. **Catch-up.** Every event after `lastSeq`, in `seq` order with no gaps (each event's `seq` is one more than the one before; the server refuses to build a commit otherwise), in `commit` messages of at most 256 KiB of JSON each (`{"type":"commit","after":<n>,"events":[...]}`, events in wire form: changed fields only; `after` is the `seq` of the event just before the first one, so the first commit's `after` is `lastSeq` and each later one's is the last `seq` of the commit before, and a device that sees any other `after` knows it missed something), then `{"type":"caught-up","seq":<n>}`. The log is read a page at a time, and the server waits while the socket is backed up. If the device holds what the log does not, or the server is being restored, `welcome` carries `ahead` or `restore` and no catch-up follows: see [the sync design](../../docs/sync-design.md), "Restoring the server".
6. **Operations.** `{"type":"op","opId","name","input","at","base","agent"?,"batchId"?}`, where `name` is a core registry name (`moveNode`, `captureThought`, ...) and `base` is the last server `seq` the device had applied when it made the operation (0 before its first sync). The server runs them in the order they arrive, across all connections:
   - A revoked device is sent `refused` `revoked` and closed. An `agent` mark from a phone is answered `dropped` with code `forbidden` and recorded with its `name` and `input`, since the device drops it on that answer; sent again it gets `duplicate`.
   - An operation id the server has already answered, sent again by the same device as the same actor, gets `{"type":"result","opId","outcome":"duplicate","recorded":<the outcome then>,"code"?}` and nothing runs. An id that belongs to another device or another actor (an agent reusing the user's, say) is answered `dropped` with code `conflict_id` and nothing else (no `recorded`), and nothing is written, so it learns nothing about the operation it collided with. The device keeps such an operation queued, sends it again on up to three connections, and then holds it and reports an error. The same holds for an id whose events are in the log without a record (the server stopped between the two): it is recorded as applied only for the device and actor that wrote those events.
   - Otherwise the operation runs under the conflict policy (`applyForSync`) as the user, or as `agent:<name>` when marked, from this device, with what the device had seen (`base`, lowered to the server's newest `seq` if it is ahead; it reaches the policy as `baseSeq`, which no HTTP request can set). The time is the device's `at`, unless that is later than the server's clock, in which case it is the server's time, or earlier than the server time of the event at the device's `base`, in which case it is that time; a device that has never synced keeps its own. Four rules read the base ([docs/sync-operations.md](../../docs/sync-operations.md), "Rules that use the device's base"): a stale edit of a place a scrub erased is dropped with code `scrubbed`, emptying the trash keeps what the device had not seen under it, a new order for a node that changed level unseen is dropped, and a list put away unseen stays hidden when it is made global. The outcome is recorded against the operation id, with the device and the actor.
   - The new events go to every connection, the sender included, and then the sender gets `{"type":"result","opId","outcome","code"?}`, always after the `commit` that holds the operation's events. `outcome` is `applied`, `redirected` (a changed form applied, or the typed text went to the Inbox), or `dropped`; `code` is the rule behind a redirect or a drop.
   - A malformed operation (fails the message schema, names no operation, or its input fails the operation's schema) is answered `dropped` with code `malformed`, a code no conflict uses, and is recorded with whatever `name` and `input` it carried, since the device drops it on this answer and what was typed must be kept somewhere. A resend gets `duplicate`. A message so broken it has no valid `opId` cannot be answered and is ignored. Neither closes the connection. Each is logged at warn with its name and operation id, never its input. How much a device may have kept in an hour is bounded, see "Limits".
   - An unexpected failure on the server (not a rule the core refused with) gets **no** `result`: the server logs it and closes the socket with 1011. Nothing was applied, so the device keeps the operation queued and sends it again after a backoff. After the same operation has failed this way 5 times, the server gives up: it records it as `dropped` with code `internal`, keeping its name and input in the record so what was typed is not lost, logs it at error, and answers `dropped` `internal` so the device's queue can move on.
   - The codes the server adds to the core's rule codes in a `result`:

     | Code | Outcome | Recorded | The device |
     |---|---|---|---|
     | `forbidden` (an agent mark from a phone) | `dropped` | yes, with its `name` and `input` | drops it; a phone may never send one |
     | `malformed` | `dropped` | yes, with its `name` and `input` | drops it |
     | `conflict_id` | `dropped`, no `recorded` | no, nothing is written | keeps it queued, tries three connections, then holds it and reports an error |
     | `internal` | `dropped` | yes, with its `name` and `input`, after 5 failures | drops it |
     | `scrubbed` (from the conflict policy) | `dropped` | yes, without its input | drops it; its text is kept nowhere |

   - A rule error that escapes the conflict policy itself is answered `dropped` with the rule's code and recorded with its `name` and `input`, like a malformed operation.
   - **What the server kept.** The records that hold a `name` and `input` are what devices typed and the server could not run. The user reads them with `GET /sync/kept` or `atlas kept list`, and deletes one, once it is dealt with, with `DELETE /sync/kept/:opId` or `atlas kept forget <operation-id>`; the record of the id stays, so a resend is still answered. Agents are refused (`forbidden`). A scrub and emptying the trash erase the kept inputs that name or hold what they erase.
7. **Live.** After catch-up, every new event reaches every connection as soon as it is written, by sync, by an HTTP request, or by another process such as the command line (noticed within a second). Each connection receives the log in order, once, with no gaps.
8. **`ping`** is answered with `pong`. A connection that sends nothing for 2 minutes is closed (1001), so the client should ping about every 30 seconds.
9. **Last-heard times.** A device that wants them sends `{"type":"last-seen-wanted"}` once it is caught up. The server answers `{"type":"last-seen","devices":[{"id","at"}]}` with the time it last heard from each device that it ever heard from, by its own clock. While the connection lasts it looks again at each `ping` and sends the ones that have moved, at most once a minute, after any events the connection has not had. When none has moved it sends nothing. A device that does not ask is never sent one, so the protocol version is the same with and without it. The times are not in the log, and no `seq` changes with them.

A message after `hello` that is not a valid one and has no `opId` is logged at warn and ignored. So a client may ask this server something it does not know, and gets no answer.

**Limits.** A message larger than the body limit (`ATLAS_BODY_LIMIT`, 1 MiB by default), measured after decompression, closes the connection (1009). The one exception is a `record` from a device named for a restore, which may be 8 MiB, since one event is never split. A connection may send 200 messages a second on average after a burst of 2000, pings included; more wait their turn, and a connection with 10,000 messages or 16 MiB waiting is closed (1008). A device may hold 4 connections, those that have not said `hello` yet included; a fifth closes its oldest (1008). Every socket belongs to an authenticated device from the moment it opens, so there is no count of sockets waiting to say `hello` that a stranger could fill.

**What is kept of refused operations is bounded for each device.** A refused operation's input is kept whole, exactly as sent (one input is bounded by the largest message, above); it is never cut, since a cut could leave a piece of a text that a scrub no longer finds. A device is limited to 4,000,000 characters of refused input an hour. Once that is used up, a further refused input is not kept at all until the hour is over: `{"notKeptByServer": {"chars": <its size>, "why"}}` is stored in its place, holding none of its text, and the first time is logged at warn. Nothing a device's own queue holds reaches the bound.

**Revocation.** Revocation is checked on every operation, every second, before each flush of new events, and before any page of the log that holds a change to a device (which may be a revocation made by another process a moment before). A revoked device is sent `refused` `revoked` and closed without the page; it receives nothing written after it was revoked.

A device's whole exchange, from connecting to one confirmed change:

```
device                                   server
  ── upgrade, Authorization: Bearer … ──▶
  ── hello {lastSeq: 410} ──────────────▶
  ◀── welcome {deviceId, seq: 412, timeZone}
  ◀── commit {after: 410, events: [411, 412]}
  ◀── caught-up {seq: 412}
  ── op {opId: A, name: moveNode, …} ──▶   runs it, records A
  ◀── commit {after: 412, events: [413]}   (every other device gets it too)
  ◀── result {opId: A, outcome: applied}
  ── last-seen-wanted ─────────────────▶
  ◀── last-seen {devices: [{id, at}, …]}
  ── ping ─────────────────────────────▶
  ◀── pong
```

### `GET /sync/snapshot`

The whole database at one point of the log, as newline-delimited JSON (`application/x-ndjson`): a `header` line (`protocol`, `schemaVersion`, `seq`, `timeZone`), one `row` line per row (`table`, `row`), and an `end` line with the number of rows, so a cut-off download is refused. It is read in one read transaction. Device tokens' hashes are not in it. Gzip-compressed when `Accept-Encoding` allows. Authenticated like every route; a request marked with `X-Atlas-Agent` is 403 `forbidden`, since a snapshot holds everything.

`exportSnapshot` reads the whole database into memory in one read transaction and blocks the server while it reads; the response is then written out in chunks. The time and memory it takes grow with the database: a moment and a few megabytes for a small one.

```sh
curl -s --compressed -H "Authorization: Bearer $TOKEN" $API/sync/snapshot | head -1
```

## Layout

| File | Concern |
|---|---|
| `src/app.ts` | Builds the Fastify app: the checks on every request, input assembly, the error handler |
| `src/routes/*.ts` | The route table, one file per group of resources. A route is data: path, core function, input schema, and the ids privacy is checked for |
| `src/guard.ts` | Host check, origin check, bearer token parsing, the `X-Atlas-Agent` mark |
| `src/limits.ts` | Failed sign-ins counted and limited, the memory of accepted tokens, the request rate of a device, the client address |
| `src/errors.ts` | Error bodies and status codes |
| `src/openapi.ts` | The OpenAPI document, from the route table |
| `src/stream.ts` | The live event stream |
| `src/sync/hub.ts` | The server side of sync, with no socket: handshake, catch-up, operations, fan-out, limits |
| `src/sync/kept.ts` | What is kept of a refused operation's input: all of it, or, past a device's hourly share, only its size |
| `src/sync/routes.ts` | `GET /sync` (the WebSocket, handed to the hub) and `GET /sync/snapshot` |
| `src/sync/memory.ts` | `connectMemory`: an in-memory device connection to a hub, for tests here and in the sync client |
| `src/config.ts` | Environment variables |
| `src/serve.ts`, `src/cli-main.ts`, `src/cli.ts` | Opening the database (with the backup, which is core's `backups.ts`), starting the server, and the `atlas` command |

## Tests

`npm test` at the repository root. The tests call the app through Fastify's `inject`, with the core's made-up fixture in an in-memory database. The sync tests attach in-memory connections to the hub (`connectMemory`), and one file opens real WebSockets against the app on a free port. `routes.test.ts` calls every route once and fails if a route was never called, if a core function has neither a route nor a stated reason, or if a route is missing from this file.
