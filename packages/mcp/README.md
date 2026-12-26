# @atlas/mcp

The agent tools. Claude, or any other MCP client, connects to them on a localhost port and works on Atlas data: sorting the Inbox, answering "what do I do next?", adding notes from inside another project, moving old notes in, scheduling.

The tools are an MCP server over Streamable HTTP, bound to `127.0.0.1`. The design is in [docs/agent-tools.md](../../docs/agent-tools.md). They run in one of two places:

| Where | What each tool call does |
|---|---|
| **The desktop app** (`packages/desktop`): its sidecar calls `startAgentTools({ atlas: localAtlas({ db, engine }), secret, port })` when it starts and closes them when it stops. | Reads and changes the app's local copy, as the agent. No network, no server address, no token. Works offline. |
| **The standalone program**, `atlas-agent-tools`: `startAgentTools({ serverUrl, token, secret, port })`. | Calls the Atlas server's HTTP API with the desktop's token, marked with `X-Atlas-Agent: <name>`. |

Both use the port of the same config file, so only one runs at a time. The second to start says the port is in use.

## Two ways to the data

The tools speak one language: a method, a route, and a body, as the HTTP API takes them (`AtlasApi` in `src/atlas.ts`). `AtlasClient` sends that to the server. `localAtlas` (`src/local.ts`) answers it on the desktop's copy, from a table written out by hand that names a facade read or an operation for each route the tools use. Each request goes through `serveFacade({ viewer: 'agent', agent })` of `packages/sync`, so a read is an agent's read and a change is run by the sync engine for that agent and queued. A route that is not in the table (the trash, privacy, other settings) is refused with `no_route`. A test holds the table to the server's own routes.

What differs on the copy:

- **Refusals of its own.** Before the desktop has ever synced, a change is `forbidden` and reads work. After its token is replaced, a change is `device_unconfirmed` and reads work, until the first snapshot from the server has said that the new token is a desktop's; this holds across restarts. A copy whose token was never replaced is not affected, offline or not. On a copy whose device turns out not to be a desktop, everything is `forbidden`. `unreachable` means the app is closing. There is no `timeout`, `unauthorized`, `bad_response`, or `rate_limited`.
- **Batches are made on the copy** and sent like any operation (`startBatch`, `undoBatch`), with the ids the server will use. `begin`, `end`, `list`, `show`, and `undo` work offline. If the owner undid the batch on another device and this desktop has not heard, changes go on joining it here; the server then drops them, and typed text goes to the Inbox.
- **When the desktop's token is replaced**, the desktop is another device from then on. An open batch is left, and the next change the copy takes opens a new one. Batches the server already holds under the old device can no longer be undone by the agent (the owner can).
- **What the server later drops or redirects** was reported to the agent as made.
- **A captured thought** names this desktop as its device, as the server writes it. Between a token's replacement and the next sync the copy does not know the new device's name, and the thought names none.
- Everything else, the words of the refusals included, is core's own and the same.

## Configure

One JSON file, shared with the desktop app. From it the app's tools take `agentTools` alone, when the app starts, and no environment variable overrides it there. The rest of this section is about the standalone program. The app's sidecar reads `serverUrl` and `token` from it, and writes them when they are changed in Settings, through this package's `readConfigFile` and `writeFileAtomic`. It lives at `$ATLAS_CONFIG` if that is set, else `$XDG_CONFIG_HOME/atlas/config.json`, else `~/.config/atlas/config.json`:

```json
{
  "serverUrl": "https://atlas.example.com",
  "token": "atlas_...",
  "agentTools": { "port": 4318, "secret": "..." }
}
```

| Key | Variable (overrides the file) | Meaning |
|---|---|---|
| `serverUrl` | `ATLAS_URL` | The Atlas server. `https://`, or `http://` to this machine. |
| `token` | `ATLAS_TOKEN` | The desktop device's token. Make one on the machine that holds the database: `npm run atlas -- device add laptop --kind desktop`. |
| `agentTools.port` | `ATLAS_TOOLS_PORT` | The local port. Default 4318. |
| `agentTools.secret` | `ATLAS_TOOLS_SECRET` | The local secret every MCP request must carry. 16 to 512 printable characters, no spaces. Generated on first start when missing. |
| | `ATLAS_ALLOW_INSECURE=1` | Allow plain `http://` to a server on another machine. Without it, that is refused, since the token would cross the network unencrypted. |

Keep the file at mode 0600; it holds the token. The program warns when others can read it.

## Run it

In the app there is nothing to run: open Atlas. The standalone program:

```sh
npm install
npm run build                                  # every package, core and sync first
node packages/mcp/dist/main.js                 # or: npm run agent-tools
node packages/mcp/dist/main.js --hide-secret   # same, without printing the secret
```

On start it:

1. Reads the config. Without a server URL or token it stops with one message saying what to set and how a token is made.
2. Generates the local secret if none is configured (256 random bits) and saves it under `agentTools.secret` without touching other keys. The write is atomic: a new file at mode 0600 in the same folder, flushed, then renamed over the old one, so a crash never leaves the token half written. If the old file could be read by others, it says the file is now readable by you alone.
3. Calls `GET /me` with the token. It stops if the server cannot be reached, refuses the token, or says the token is not a `desktop` device's.
4. Listens on `127.0.0.1:<port>/mcp` and prints the address and the command that registers it with Claude Code.

Everything it says goes to stderr. It never prints the token. The registration command includes the local secret so it can be copied; `--hide-secret` leaves it out.

## Connect Claude Code

For every project on this machine (`--scope user`), which "add this to my notes" from another project needs:

```sh
claude mcp add --transport http --scope user atlas http://127.0.0.1:4318/mcp \
  --header "Authorization: Bearer <agentTools.secret>"
```

"Copy local secret" in Atlas's Settings puts the secret on the clipboard. Put `--header` after the URL: it takes several values and would swallow the name and URL otherwise.

## Connect another MCP client

Streamable HTTP at `http://127.0.0.1:4318/mcp`, with the header `Authorization: Bearer <agentTools.secret>`. For a client configured by JSON:

```json
{
  "mcpServers": {
    "atlas": {
      "type": "http",
      "url": "http://127.0.0.1:4318/mcp",
      "headers": { "Authorization": "Bearer <agentTools.secret>" }
    }
  }
}
```

The agent name recorded in history comes from the client's `clientInfo.name`: lowercased, other characters turned into `-`, cut to 40, `agent` if nothing is left. Claude Code appears as `agent:claude-code`. `user` and `system`, in any case, become `agent-user` and `agent-system`: the server refuses the bare names, and so do the local copy and the sync engine.

## Smoke test

Against a scratch server, never the real one (it makes changes, then undoes them):

```sh
ATLAS_TOOLS_URL=http://127.0.0.1:4318/mcp ATLAS_TOOLS_SECRET=... npm run smoke -w @atlas/mcp
```

It lists the tools and walks one request in a batch: `overview`, `create`, `capture` with a placement, `schedule`, `whats_next`, `batch end`, `batch undo`.

## How it behaves

**The port.** Bound to `127.0.0.1` only. A request without `Authorization: Bearer <secret>` (compared in constant time) gets 401 with no body. A request with an `Origin` header, which means a web page, gets 403. So does one whose `Host` is not `127.0.0.1:<port>`, `localhost:<port>`, or `[::1]:<port>`, which stops DNS rebinding. The SDK's own Host check is turned on as a second layer. A connection on which no request has carried the secret within two seconds is closed. At most 128 connections are open at once; one more drops the oldest that has not shown the secret, and never one that has.

**Sessions.** Each MCP client session has its own agent name and its own batch. Several can be open at once (32 at most; the least recently used goes first). A session unused for 12 hours is closed, and the client starts a new one.

**Batches.** Changes apply at once. `batch begin` opens a batch on the server (`POST /batches`); every change the session makes then carries `X-Atlas-Batch`, so the owner sees one summary and can undo the request in one step. A change made with no batch open starts an automatic one, which stays current until `batch end` or two minutes without a change. A named batch closes after 30 idle minutes. `batch end` and `batch show` read the batch back from the event log: counts by operation and the nodes it touched. `batch list` shows only the session's own batches: the same agent name from this desktop (`batch.device.id` equal to the id `GET /me` gives). The same agent name on another desktop is another writer. `batch undo` reverses one of the agent's own batches whole; the server refuses anyone else's with `forbidden`, and the tool's message says who made the batch, from which device, and that only the owner can undo it. If the owner undoes the current batch meanwhile, the server refuses further changes to it with `batch_closed`; the change then goes into a fresh automatic batch and the result says so (`batchNote`). The same happens, once per change, when the batch itself has become `not_found` because something it touched is hidden from agents, and when a change is `forbidden` because the desktop's token was replaced while the call ran. A `not_found` or `forbidden` about anything else leaves the batch open. A batch keeps taking changes after its own operations removed rows (a merge drops a link that would point at itself), and stays readable and undoable.

**Privacy.** Core decides, on the server and on the copy alike. Hidden things do not appear, and a request that names one answers `not_found`, exactly as an id that does not exist. `private` means a change would reach something hidden inside or depending on a visible node. A visible node's dates counted from a hidden node are not shown. No tool can set privacy, empty the trash, change a setting other than the time zone, or remove an alias.

**Errors.** A tool error is `{"error":{"code","message"}}` with the server's code and message: `not_found` (also for anything hidden), `private`, `forbidden`, `invalid_input`, or a 409 rule code such as `do_next_full` or `already_done`. When the change also lost its batch, `batchNote` stands beside `error`. Network trouble is `unreachable` or `timeout` (20 seconds per request). Arguments that fail a tool's schema are `invalid_input`; that includes an id that is not a ULID, so no id can change the request path. Tools that take many entries (`capture`, `place`, `move`, `archive`, `schedule`, `status`, `list_edit`) report each entry; one that fails does not stop the rest.

**Results.** Compact JSON. A node carries `id`, `kind`, `title`, `address` (`Area › Topic` for an item), then only what applies: `type`, `areaState` (`current` or `reference`), `status`, `window`, `deadline`, `slipped`, `overdue`, `repeats`, `slips`, `archived`. Archived is its own flag, apart from an area's state; archiving an area goes through `archive`, and restoring it brings it back in the state it had. A history line (in `get_node`) and a batch read back (`batch end`, `show`) carry the actor and, when there is one, the device's name: `{ "actor": "agent:claude-code", "device": "laptop", ... }`. Long lists come as `{ total, items, more? }`.

**Server reads.** "Today" and the time zone come from `GET /settings` (`today`, `timezone`), read once per tool call. `whats_next` takes waiting from `GET /waiting` and overdue from `GET /overdue`.

**Windows.** `schedule` and `slip` accept `today`, `tomorrow`, `this_week`, `next_week` (weeks run Monday to Sunday), `this_month`, `next_month`, `2027-02`, `2027-02-14`, a 7-day `2027-02-01..2027-02-07`, `someday`, a period id or exact title, or `3 weeks before <node>`: the days ending the day before that node's deadline or date, by node id or exact title.

## Tools

25 tools. The whole `tools/list` response is about 24,000 characters (about 6,000 tokens); `host.test.ts` fails above 30 tools or 7,500 tokens.

| Tool | What it does |
|---|---|
| `overview` | Today, time zone, agent name, areas with counts and state, Inbox size, Do next, slipped count, current periods, open batch. Archived areas only on request, marked `archived`. Start here. |
| `whats_next` | Do next, open windows, slipped, overdue and coming deadlines, flags ahead, starting soon, repeats, waiting. |
| `tree` | One area's topics and their items. |
| `get_node` | One node with body, fields, thoughts, children, links both ways, lists, what was merged into it (`absorbed`), recent history. Checklist steps and attachments made before those were withdrawn are returned too; no tool makes or changes one. |
| `search` | Full-text search with filters by level, type, status, area. |
| `timeline` | Periods, flags, planned, finished, and deadlines between two dates. |
| `settings` | Reads settings; sets the time zone. |
| `inbox` | Unplaced thoughts, optionally with match candidates. |
| `match` | Existing nodes a text may repeat; takes the agent's same-meaning candidates. |
| `capture` | Stores up to 100 thoughts, each optionally placed in the same call. |
| `place` | Resolves up to 200 Inbox thoughts: same, part (its text is added to the node's notes), related, new, or trash; or sends a placed or trashed one back to the Inbox. |
| `create` | Creates an area, topic, or item, optionally with child topics or items. |
| `edit` | Title, body, fields (only the keys sent change; null deletes a key), item type (a new type drops the old fields), default type, project flag, area kind, area state (`current` or `reference`). |
| `move` | Moves and reorders up to 200 nodes. |
| `reshape` | Promote, demote, or merge. Promoting a topic to an area moves its items, unchanged, into one new topic "General"; the result names the area, the General topic, and how many items moved. Demoting a topic to an item is refused (`not_simple`) while it holds items. |
| `archive` | Archives or restores nodes, areas included. A restored area keeps its state. |
| `link` | Adds a link, links two nodes as related, or removes a link. |
| `schedule` | Sets or clears windows and deadlines of up to 100 nodes. A routine's deadline is the date it is next due. |
| `slip` | The decision a slipped node needs. |
| `status` | Done, reopen, waiting, routine log (which moves the routine's deadline on by its rhythm), do again. |
| `do_next` | Adds to or removes from Do next. |
| `periods` | Lists, creates, edits, carries forward, archives, or restores periods. |
| `lists` | Every list, or one list's entries (with inherited period entries). |
| `list_edit` | Creates manual or rule lists; adds, removes, renames, archives, restores. |
| `batch` | Begin, end, list, show, or undo a batch. list and undo cover only this agent's batches from this desktop. |

## Layout

| File | Concern |
|---|---|
| `src/host.ts` | `startAgentTools`: the HTTP server, the local secret, Origin and Host checks, sessions, the start-up device check. |
| `src/cli.ts`, `src/main.ts` | The `atlas-agent-tools` command. |
| `src/config.ts` | The config file, variables, secret generation. |
| `src/atlas.ts` | What the tools ask (`AtlasApi`), and the client for the Atlas HTTP API: headers, timeout, errors. |
| `src/local.ts` | `localAtlas`: the same requests answered on the desktop's copy. |
| `src/session.ts` | One MCP session: agent name, current batch; one tool call's reads and writes. |
| `src/mcp.ts` | Registers the tools on an MCP server. The only file that knows MCP's request types. |
| `src/tool.ts` | What a tool is, and running one. |
| `src/tools/*.ts` | The tools, by group. |
| `src/compact.ts` | Compact result shapes. |
| `src/windows.ts` | Friendly window forms. |
| `src/instructions.ts` | The instructions sent at initialize. |

## Tests

`npm test` at the repository root. The tests start the real Atlas server in-process on an ephemeral loopback port, over the core's made-up fixture with a real desktop token, start the agent tools in front of it, and drive them with the SDK's Streamable HTTP client. `host.test.ts` covers the port, names, sessions, the tool-list budget, and a check that no source file opens a database; `tools.test.ts` covers every tool group, privacy, batches (including two desktops running the same agent name), area states and archiving, promoting a topic, relative windows, and flags; `hidden.test.ts` sweeps every read tool over a world with hidden things, once over HTTP and once on a desktop's copy; `local.test.ts` holds what an agent may change on the copy, and the table of routes against the server's; `startup.test.ts` covers configuration and start-up.
