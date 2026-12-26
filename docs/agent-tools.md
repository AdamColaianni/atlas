# Agent tools (MCP)

AI agents, such as Claude, connect to Atlas over MCP and work on the data directly.

## What they are for

- "I miscategorized a bunch of things. They are all in the Inbox. Move them where they belong."
- "What do I have to do next?" The agent reads Do next, the timeline, slipped items, and what is linked, and answers: what was planned, what is coming, what ties to what, and what was forgotten.
- From inside another project: "We have been working on this. Add it to my notes." The agent finds the best place and adds it.
- Moving existing notes into Atlas. There is no import feature: an agent works through the notes with these tools.

## Shape

1. **The desktop hosts the tools.** The desktop app listens on a localhost port and serves the tool list there, as an MCP server over HTTP. The Android app has none, and the server has none.
2. **An agent connects to that port and authenticates to the desktop.** The port needs a local secret. Without one, any program on the machine could call the tools, and so could a web page in the browser.
3. **The desktop carries out each tool call on its own local copy.** A change applies at once and is sent by sync like one made in the window. The agent never holds a credential for the server.
4. **Everything that came in through the tool port is an agent's.** A read hides what privacy hides from agents. A change is recorded as `agent:<name>` in history, with the desktop as the device it came from. This keeps "undo everything the agent just did" and the privacy settings working without a second token.
5. **The desktop app must be running** for an agent to reach Atlas. Closing the window stops the tools; nothing stays in the background.
6. **No connection to the server is needed.** See "Offline" below and [sync.md](sync.md).

In the app, the desktop's sidecar (the Node process beside the window) hosts the tools. The same code also runs as a small standalone program that calls the server over HTTP with the desktop's token, for a desktop where the app does not run. The two listen on the same port, so only one of them runs at a time.

## Offline

On the desktop's copy an agent can do everything the tools offer, connected or not, and also while sync is stopped (the token was revoked, or the server is behind this device). What it changes is in the window at once and goes out when the server is reached.

What it cannot do, connected or not, is what it could never do: see or change a hidden thing, trash anything but a thought from the Inbox, empty the trash, set privacy, scrub, undo anyone else's batch, or change a setting other than the time zone.

What is different from calling the server directly:

1. **A desktop that has never synced takes no change from an agent**, only reads. The copy learns what kind of device it is from the server, and only a desktop works for an agent. Once it has synced, being offline never refuses a change.
2. **After the device token is replaced, agents only read** until this desktop has synced once with the new token. The new token could be a phone's, and the server would then drop what an agent had changed. The agent is told so (`device_unconfirmed`).
3. **The copy knows what it has heard.** Something the user hid, moved, or undid on the phone is hidden, moved, or undone for an agent here once this desktop has synced. Until then the agent sees the copy as it stands in the window.
4. **A change made offline can still be settled otherwise by the server**, by the rules in [sync-operations.md](sync-operations.md), like a change of the user's. The agent was told it was made. If its target was hidden or its batch undone meanwhile, the server drops the change, and typed text goes to the Inbox.
5. **A revoked token does not shut agents out of what this desktop already holds.** It stops the sync. Closing the app or changing the local secret stops the agents.

## Running it

The code is in `packages/mcp`; the details are in [its README](../packages/mcp/README.md). Start Atlas; the tools run while its window is open. Settings says "Running · localhost:4318" and copies the local secret, at most once every three seconds. The clipboard entry is marked as sensitive, so clipboard managers that honour the mark (`x-kde-passwordManagerHint`) do not record it.

1. **Config file.** One JSON file at `$ATLAS_CONFIG`, else `$XDG_CONFIG_HOME/atlas/config.json`, else `~/.config/atlas/config.json`. The tools read `agentTools.port` and `agentTools.secret` from it when the app starts. It also holds the server address and the device token, so it is kept at mode 0600.
2. **The standalone program**, without the app: `npm run build`, then `npm run agent-tools` (or `node packages/mcp/dist/main.js`). It needs `serverUrl` and `token` (made with `npm run atlas -- device add laptop --kind desktop`); environment variables override each key. On start it checks the token with `GET /me` and stops unless the token belongs to a `desktop` device.
3. **Port.** It listens on `127.0.0.1:4318/mcp` by default (`agentTools.port`). It refuses a request that has an `Origin` header or a `Host` other than the loopback names, which keeps web pages out. A connection that has not sent a request with the secret within two seconds is closed, and when 128 are open the oldest of those gives way to a new one, so a program without the secret cannot keep an agent out.
4. **Secret.** Every MCP request must carry `Authorization: Bearer <agentTools.secret>`. If no secret is set, one is generated (256 random bits) and saved to the config file on first start.
5. **Register with Claude Code**, for every project on the machine:

   ```sh
   claude mcp add --transport http --scope user atlas http://127.0.0.1:4318/mcp \
     --header "Authorization: Bearer <agentTools.secret>"
   ```

   The standalone program prints this command on start. The agent name in history comes from the client's own name, so Claude Code shows up as `agent:claude-code`. No agent can be named `user` or `system`: a client with that name shows up as `agent:agent-user` or `agent:agent-system`.

## Tools

25 tools, kept small so the tool list costs about 6,000 tokens per session.

| Tool | What it does |
|---|---|
| `overview` | Today, time zone, agent name, areas with counts, Inbox size, Do next, slipped count, current periods, and the open batch. The starting point. |
| `whats_next` | Do next, open windows, slipped, overdue and coming deadlines, flags ahead, what starts soon, repeats, and what is waiting. |
| `tree` | One area's topics and their items. |
| `get_node` | One node with its body, fields, thoughts, children, links both ways, lists, what was merged into it (`absorbed`), and recent history. |
| `search` | Full-text search, filtered by level, type, status, or area. |
| `timeline` | Periods, flags (deadlines, date items, and birthdays, on each day they fall), planned and finished work, and deadlines between two dates. |
| `settings` | Reads the settings and sets the time zone. |
| `inbox` | Unplaced thoughts, optionally with match candidates. |
| `match` | Existing nodes a text may repeat; takes the agent's own same-meaning candidates. |
| `capture` | Stores up to 100 thoughts, each optionally placed in the same call. |
| `place` | Resolves up to 200 Inbox thoughts: same, part (its text is added to a node's notes), related, new, or trash; or sends a placed or trashed one back to the Inbox. |
| `create` | Creates an area, topic, or item, optionally with child topics or items. |
| `edit` | Changes a title, body, fields (only the keys sent; null deletes a key; `repeats: "yearly"` has a date item come round every year), item type, default type, project flag, or area kind or state (current or reference). |
| `move` | Moves and reorders up to 200 nodes. |
| `reshape` | Promotes, demotes, or merges. A topic promoted to an area puts all its items, unchanged, under one new topic named "General". A topic becomes an item only once its items are moved out. |
| `archive` | Archives or restores nodes, areas included. A restored area keeps its state. |
| `link` | Adds a link, links two nodes as related, or removes a link. |
| `schedule` | Sets or clears the windows and deadlines of up to 100 nodes. Takes a week, a month, a single date, a period, someday, or a span such as "3 weeks before" a dated node. A routine's deadline is the date it is next due. |
| `slip` | Records the one decision a slipped node needs. |
| `status` | Done, reopen, waiting, routine log, and do again. Logging a routine moves its deadline on by its rhythm, when it has one. |
| `do_next` | Adds to or removes from Do next. |
| `periods` | Lists, creates, edits, carries forward, archives, or restores periods. |
| `lists` | Every list, or one list's entries, including inherited period entries. |
| `list_edit` | Creates manual or rule lists; adds, removes, renames, archives, and restores. |
| `batch` | Begins, ends, lists, shows, or undoes a batch. |

## Rules

1. Tools enforce the same structure as the apps: three levels and typed items. An agent can archive and restore nodes, and move an Inbox thought to the trash and back. No tool moves a node to the trash, empties the trash, deletes a thought, or sets privacy.
2. Each agent request is a batch with a summary and a single undo. A change made with no batch open starts one automatically. A batch takes changes only from the agent that started it, under the same name on the same desktop, and `batch undo` reverses one of the agent's own batches whole. An agent cannot undo anyone else's changes, and an agent with the same name on another desktop counts as someone else. The user can undo any batch from any of their devices. When the open batch can take no more of the agent's changes (the user undid it, something in it became hidden from agents, or the desktop's token was replaced), the change goes into a new batch and the result says so.
3. Privacy decides what an agent can see. Any area, topic, item, or thought can be marked so that agents cannot read it, and a private area or topic hides everything inside it. Thoughts in the Inbox are readable unless marked. A hidden thing answers exactly as one that does not exist. Only the user can change a privacy setting.
4. Matching by meaning comes from the connected agent. Atlas has no built-in model; a local model connects through these same tools.
5. Every agent change is labeled in history with which agent made it and, separately, the desktop it came through.
6. No tool can scrub. Only the user can.
7. No tool makes or changes a checklist step, an attachment, or a note on a list entry. All three were withdrawn. `get_node` still returns the ones made before, `lists` returns an entry's old note, and `tree` counts an item's old steps.
