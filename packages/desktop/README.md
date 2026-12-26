# @atlas/desktop: Atlas for Linux

A small window around the screens of `packages/web`, and a Node process beside it that holds the local copy and keeps it in step with the server. It runs offline from the first launch, it syncs once it is told a server address and a device token, and it hosts the agent tools on that copy.

## What it is

Two processes of its own, plus the two helpers WebKit always starts:

| Process | What it is | What it does |
|---|---|---|
| `atlas` | The shell: a Tauri 2 program in Rust (`src-tauri/`), one binary of about 5.6 MB. | Makes sure it is the only Atlas on this data, starts the sidecar, opens one window on the page carried inside the binary, and stops everything when the window closes. |
| `node …/sidecar.mjs` | The sidecar (`sidecar/`), one JavaScript file carried inside the binary and run with the `node` on your PATH (24 or newer). | Opens the local copy with core's own functions, serves the facade to the page over a WebSocket on 127.0.0.1, runs the sync engine against the server, and hosts the agent tools on a second port of 127.0.0.1. |
| `WebKitWebProcess`, `WebKitNetworkProcess` | WebKitGTK's own helpers. | Render the page. The page is read from the binary; nothing is fetched from a network. |

Closing the window quits all four. There is no tray icon, no background process, nothing at login, no updater, and no menu.

**How the page reaches the copy.** The sidecar listens on `127.0.0.1` on a port the system picks and makes a new secret at every launch. It writes one line on its stdout, `{"url":"ws://127.0.0.1:<port>","secret":"…"}`, which only the shell can read. The shell puts the two values into a script that runs before the page's own code and sets `globalThis.__ATLAS__ = { host: { url, secret } }` (frozen). They are in no URL, no argument, no environment variable, and no file. The page offers the secret as its socket opens, as a WebSocket subprotocol beside the name `atlas.facade`; the sidecar picks the name, so the secret is never sent back. A request whose `Host` is not `127.0.0.1:<its port>`, whose `Origin` is not `tauri://localhost` (the origin WebKitGTK gives the page), or which does not offer the secret is answered 401 and never becomes a socket. So an open socket is always the page's: a local process that forges the two headers can hold none of them.

**What the page may do.** It can call no Tauri command: the app has no capability file, no plugin, and `withGlobalTauri` is off. The window refuses to navigate anywhere but its own page, and a content security policy lets the page connect only to `ws://127.0.0.1:*`.

**One instance.** The shell holds a lock on `window.lock` in the data directory. A second launch finds it held, asks the first to raise its window through `window.sock`, and exits. The sidecar holds a lock of its own, `atlas.lock`, taken before the copy is opened or migrated, so two sidecars can never open the same copy and the second is refused at once. The copy's own file is locked as well, so `sqlite3` cannot read it while the app runs.

**Nothing acknowledged is lost to a power cut.** The copy syncs its write-ahead log to disk at every commit (`synchronous = FULL`). On an ordinary solid-state disk that costs several milliseconds a change.

**Changing the server is confirmed outside the page.** Before the server address is set to another server, or set for the first time, the shell shows a box of its own, titled "Atlas server address":

> Sync with this server?
>
> https://new.example
>
> Atlas is syncing with https://old.example now. The device token will have to be entered again.

(With no server yet, the last line is "Atlas is not syncing with a server now. It will need a device token for this one.") The address is on a line of its own. The box has a fixed width and its lines wrap, so both buttons are always on screen, and a server name longer than 100 characters is refused before anyone is asked (by the sidecar's address rule, and again by the shell), so the whole name can always be read. No is the default: it has the focus, and Enter in a fresh box, Escape, closing the box, and two minutes without an answer all mean No. Yes works at once, with a press, Alt+Y, or Tab and then Enter. Only Yes saves the address; until then nothing is saved and nothing is sent to the new address. The sidecar asks the shell with a line on its stdout and the shell answers on the sidecar's stdin; the page reaches neither, so it cannot answer the box, forge an answer, or keep the box from showing. The box shows only the two addresses, checked by the shell to be addresses and nothing else. One box at a time: a second request while one is open is refused. Taking the address away, or giving the same server again, asks nothing. On No the Settings row says "The server address was not changed."

**"Copy local secret" copies outside the page.** The page asks its host (`copyAgentToolsSecret`); the sidecar sends the shell a line on the same pipe, `{"ask":"copy","id":<n>,"text":"…"}`; the shell puts the text on the clipboard through GTK and answers. The page hears `copied` or an error and never the secret. The shell copies only text that looks like the secret (16 to 512 printable characters, no spaces). The clipboard is the app's: when Atlas closes, X11 forgets it unless a clipboard manager took it. One copy is allowed every three seconds, and the clipboard entry is marked as a secret (`x-kde-passwordManagerHint`), so a clipboard manager that honours the mark does not record it.

**When Node is missing or too old,** or the sidecar cannot start, or another process holds the copy, or the sidecar stops while the window is open, the shell shows a plain message box and exits.

**Node's environment.** The shell starts `node` without any `NODE_…` variable of its own environment (`NODE_OPTIONS`, `NODE_PATH`, `NODE_DEBUG`, `NODE_TLS_REJECT_UNAUTHORIZED`, and the rest), except `NODE_EXTRA_CA_CERTS` and `NODE_USE_SYSTEM_CA`, which say whom to trust on your network. `NODE_USE_ENV_PROXY` is dropped with the rest: with it, Node sent every request through the proxy the environment names, the one to a server on this machine included, and the device token with it in clear. The cost: Atlas does not sync through a proxy named by `HTTP_PROXY` or `HTTPS_PROXY`. Someone who can only reach their server through such a proxy cannot sync from the Linux app as it is. A sidecar started by hand with `NODE_USE_ENV_PROXY` set stays offline and says why.

**Nothing in the environment opens the page to others.** WebKitGTK opens an inspector port, with no password, for any program started with `WEBKIT_INSPECTOR_SERVER` or `WEBKIT_INSPECTOR_HTTP_SERVER` in its environment (on every network interface, if told `0.0.0.0`), and through it a script can be run in the page. Tauri allows a WebDriver session when `TAURI_WEBVIEW_AUTOMATION` is set. As its first act, before GTK or WebKit starts, the shell removes from its own environment every variable that begins with `WEBKIT_`, `JSC_`, `WPE_`, `WEBDRIVER_`, `TAURI_`, or `WRY_`: the inspector and automation switches, the ones that load code into the page's process (`WEBKIT_INJECTED_BUNDLE_PATH`), turn off its sandbox, or write what it does to a file, and any a later WebKit adds. Two are kept, because a graphics driver may need them: `WEBKIT_DISABLE_COMPOSITING_MODE` and `WEBKIT_DISABLE_DMABUF_RENDERER`. It also removes every proxy variable (`http_proxy`, `https_proxy`, `all_proxy`, `ftp_proxy`, `no_proxy`, in either case) and sets GLib's proxy resolver to the one that never names a proxy (`GIO_USE_PROXY_RESOLVER=dummy`): with `http_proxy` set, WebKit sent the page's request for its own sidecar, with the page's secret in it, to that proxy, and the app could not reach its copy. The window talks to its sidecar on this machine and to nothing else, so it needs no proxy. And it removes the switches that open GTK's inspector or make GLib and GTK log what they do (`GTK_DEBUG`, `GTK_INSPECTOR_…`, `GDK_DEBUG`, `G_MESSAGES_DEBUG`, `G_DEBUG`, and their like). `scripts/smoke.sh` starts the release binary with each inspector variable set and checks that the only thing listening is the sidecar, on this machine. What this does not cover: someone who can set the app's environment can also set `LD_PRELOAD` or `GTK_MODULES` and run code of their own in it; no program defends against that from inside.

## Sync

The sidecar syncs when `~/.config/atlas/config.json` holds a server address and a device token entered for that server. With either missing it stays offline, takes every change, and queues it; the header says "Offline".

```json
{ "serverUrl": "https://atlas.example.com", "token": "atlas_…", "tokenOrigin": "https://atlas.example.com" }
```

- **The file** is the one the agent tools read (`packages/mcp/src/config.ts`; its reader, writer, path rule, and address rule are used here, so it has one shape). It is its owner's alone: when it is read, a file others could read is made 0600 and `~/.config/atlas/` 0700, and a line on stderr says so. A directory named by `$ATLAS_CONFIG` is yours and its mode is never changed. A `config.json` that is a symbolic link is refused, never followed or replaced: Atlas stays offline and says why. A change is written to a new file, synced, and renamed over the old one; keys the app does not know, such as `agentTools`, are kept. `$ATLAS_CONFIG` and `$XDG_CONFIG_HOME` move it.
- **The address** is the server's own address and nothing after it: `https://atlas.example.com`, or `http://127.0.0.1:4317` for a server on this machine. A path, a query, or a fragment is refused, so an address can carry nothing out. (`ATLAS_ALLOW_INSECURE=1` allows plain `http://` to another machine, as for the agent tools.)
- **The token** is made on the server with `atlas device add <name> --kind desktop`. It is read from the file only, never from the environment or an argument. It goes to the server in the `Authorization` header of the socket's opening request and of the two HTTP requests the engine makes (`GET /sync/snapshot`, and `GET /me` to learn why a socket was refused), and nowhere else: not to the page, not into the copy, not into a log line.
- **A token belongs to the server it was entered for.** `tokenOrigin` records that server. When the address is changed to another server, the token is removed from the file and the copy is offline until a token is entered for the new one; changing the address back does not bring the old token back. A token is taken only while an address is set. So setting an address never sends a credential anywhere. A token made on the server is shown once, so keep it until the app is connected.
- **Without the app** (the usual way is Settings: the address, then "Replace…"), the token can be put in by hand, with Atlas closed, in a way that leaves the file yours alone:

  ```sh
  mkdir -p -m 700 ~/.config/atlas
  (umask 077 && printf '{ "serverUrl": "%s", "token": "%s" }\n' 'https://atlas.example.com' 'atlas_…' > ~/.config/atlas/config.json)
  ```

  A file written by hand has no `tokenOrigin`: the first launch binds its token to the address beside it and writes that down. (A file made with looser modes is tightened at that launch too, but the token was readable until then.) If you later change the address by hand to another server, the token is not used, and stderr says which server it was entered for.
- **Settings.** The page changes the two through the facade's host calls (`getConnection`, `setServerUrl`, `replaceDeviceToken`; `packages/sync/README.md`). It can set a token and learn whether one is set; nothing ever sends one back. The token row says whether a token is set, and "Replace…" opens the dialog that takes a new one.
- **A copy made before there was a token** has a made-up identity no server has seen. When a token arrives the copy is given to the device the token names (`pairDeviceCopy` in core): every row and the whole queue are kept, the first connection takes a snapshot and runs the queue again on top, and the server records what was waiting under the real device. A copy that has never synced belongs to no server yet: its queue goes to the first server you enter both an address and a token for.
- **A replaced token** names a new device. The same thing happens: what was already sent stays under the old device, and what was still waiting is sent as the new one. A change the server had taken while its answer was lost is recognised and not sent twice. A revoked token shows as "Token rejected" and the queue waits; it is not sent until a new token is set.
- **Another server.** A copy remembers the server it first synced with (by its address) and is never synced with another: it is not given to that server's device, sync stops with `wrong_server`, and nothing is sent there. The header says "This copy belongs to another server · Open Settings". Moving the same server to a new address is not handled: the copy takes it for another server.
- **A server that lost changes.** If the server's log no longer holds what this copy took from it (a restored backup, or writes lost in a crash), sync stops and nothing is removed from the copy, which keeps taking changes. The header says "Server is behind this device · Sync stopped", and Settings says "Server is behind this device". It carries on by itself if the server gets its log back. The way out is a command on the server, `atlas restored`: see [docs/restore.md](../../docs/restore.md).

Timers while a server is configured, all the sync engine's own (`packages/sync/README.md`): a ping every 25 s while connected, with a 60 s silence timer; one backoff timer (1 s doubling to 60 s) while it cannot connect; a retry every ten minutes after a refusal an update could cure. With no server configured there is no timer at all.

## The agent tools

The sidecar starts the tools of [`packages/mcp`](../mcp/README.md) when it starts and stops them when it stops, so they run exactly as long as the window is open. How to connect Claude Code is in that README.

- **Where.** `127.0.0.1` on `agentTools.port` of the config file (4318 when it names none), read at launch.
- **The local secret** is `agentTools.secret` of the same file, made at the first launch when there is none. Every request must carry it. It is not the page's secret, which is new at each launch. It is in no log line, answer, argument, or environment variable.
- **On the copy.** An agent reads as an agent and changes things through the sync engine, connected or not, and while sync is stopped. A copy that has never synced refuses an agent's changes and answers its reads. What an agent can and cannot do offline is in [docs/agent-tools.md](../../docs/agent-tools.md), "Offline".
- **If they cannot start** (another program has the port, or the config file cannot be read or saved), Atlas runs without them, stderr says why, and Settings says "Not running". They are tried again at the next launch.

## Files it uses

| Path | What |
|---|---|
| `$XDG_DATA_HOME/atlas/atlas.db` (default `~/.local/share/atlas/`) | The local copy. The directory is 0700 and the file 0600. |
| `$XDG_DATA_HOME/atlas/atlas.lock` | The sidecar's lock on the copy: an empty file. |
| `$XDG_DATA_HOME/atlas/webview/` (0700) | WebKit's own files for the page: what the screens store on this device (the theme, the navigation width, the thought being typed, and the form typed in last) and WebKit's caches. A scrub or an emptied trash is sent only once the form's draft is out of the page's storage. |
| `$XDG_DATA_HOME/atlas/window.lock`, `window.sock` | The one-instance lock, and the socket a second launch uses to raise the window (there only while the app runs). |
| `$XDG_CONFIG_HOME/atlas/config.json` (default `~/.config/atlas/`; 0700 and 0600) | The server address, the device token, the server the token was entered for, and the agent tools' port and local secret. Made at the first launch, for the secret. |
| `$XDG_CACHE_HOME/atlas/sidecar.mjs` (default `~/.cache/atlas/`) | The sidecar, written from the binary at start when it is missing or differs. Safe to delete. |

## Build

It needs Rust, Node 24 or newer, and WebKitGTK's development files (on Debian, `libwebkit2gtk-4.1-dev` with its usual companions). From the repository root:

```sh
npm install
npm run build:app -w @atlas/desktop
```

The binary is `packages/desktop/src-tauri/target/release/atlas`. It runs on a Linux desktop with WebKitGTK 4.1 and Node 24 or newer.

`build:app` runs three steps, which can be run alone:

| Script | What it does |
|---|---|
| `build:page` | Builds core and sync, then `packages/web` with its ordinary `vite build`. The page needs no special build for the shell. |
| `build:sidecar` | Bundles `sidecar/main.ts` with core, sync, the agent tools and the MCP SDK, zod, and `ws` into `dist/sidecar.mjs` (about 1.7 MB), using the Vite already in the workspace. |
| `build:shell` | In `src-tauri/`: builds the binary for the UI run first (`cargo build --release --locked --features ui-test`, kept as `target/release/atlas-ui-test`), then the app, `cargo build --release --locked`. The app is `src-tauri/target/release/atlas`, with the page and the sidecar inside it and without the `ui-test` code. Only `atlas` is ever installed. |

There is no Tauri CLI: neither `@tauri-apps/cli` nor `cargo install tauri-cli`. The shell is built with plain `cargo`, with Tauri's `custom-protocol` feature always on, so every build carries the page inside it and there is no dev-server mode. The first build compiles about 370 crates; later ones spend nearly all their time in the final link-time optimisation.

## Run

```sh
packages/desktop/src-tauri/target/release/atlas
```

To try it without touching your own data or settings, point it at scratch directories:

```sh
XDG_DATA_HOME=/tmp/atlas-try XDG_CONFIG_HOME=/tmp/atlas-try-config XDG_CACHE_HOME=/tmp/atlas-try-cache packages/desktop/src-tauri/target/release/atlas
```

`ATLAS_DEBUG=1` makes the sidecar say what it does on stderr: the origin of each socket, the name of each request, whether it was answered and how long a change took, and each change of the sync engine's state. It never prints the page's secret, the device token, or anything typed.

A new copy is empty. For development, `npm run seed -w @atlas/desktop` (with `XDG_DATA_HOME` set to a scratch directory) fills a new copy with the made-up data the development host uses; the resulting `atlas.db` can be copied anywhere. The seed is not in the app.

## The icon

The window's own icon is `src-tauri/icons/icon.png`, carried inside the binary. The files in `src-tauri/icons/` are made from [assets/icon/atlas.svg](../../assets/icon/atlas.svg) by `scripts/make-icons`, which says how to run it.

## Tests

- `sidecar/sidecar.test.ts` (Vitest, part of the root `npm test`): the page's side. The secret in the opening request and nothing opened without it, the `Host` and `Origin` rules, the bind address, a refused socket cut off, the cap on sockets, a process that holds every connection slot and still cannot keep the page out, the 4 MiB limit, a page's session replaced and forgotten, the file modes, the lock taken before the copy is touched, synced commits, a read and a write on an empty copy, the program's first line, its exit when stdin closes and on a signal, and its questions to the shell: yes, no, no answer in time, a second request, the shell going away, and things that are not answers.
- `sidecar/sync.test.ts` (Vitest): the sidecar against the real server of `packages/server` over real sockets. Pairing an offline copy, two devices syncing both ways, changes made while the server is away, a revoked token and a new one, a token replaced while a change's answer was lost, an address that does not answer, the question before an address changes (with a stand-in for the box, and what a page may try to send in its place), a token that stays with its server (nothing sent to a new address, a file written by hand, a never-synced copy, a copy of another server), a server that lost what it acknowledged (two devices keep everything; a log that grew again), the rules for an address and a token, the config file's modes, a directory named by `ATLAS_CONFIG`, a linked config file, and the token absent from every answer, event, log line, and table.
- `sidecar/tools.test.ts` (Vitest): the agent tools as the app hosts them, with a real MCP client and the real server. Changes made while the server is away and synced as the agent's from this desktop, a revoked token, a copy that never synced, a replaced token, the local secret absent from every answer, event, and log line, its way to the shell and back, and a port that is taken.
- `src-tauri/src/main.rs` has unit tests for the reader of the sidecar's line, the reader of its questions and of its request to copy, the words of the box, the rule on Node's environment, and the rule on the shell's own environment (what WebKit and Tauri may read): `npm run test:shell -w @atlas/desktop`.
- `scripts/smoke.sh` runs the release binary and checks from outside: the window and the sidecar start; the page reaches the copy; a thought typed into the window is written; a second launch starts nothing; closing the window leaves nothing running; killing the shell still ends the sidecar; a missing or old Node, a killed sidecar, and a held copy each get a message; with a server on this machine (when `packages/server/dist` is there) it syncs, and the token is in no argument, environment, log line, or other file; the page's secret is in no log line, file, argument, or environment; the box about a server address is shown by the release binary (`scripts/ask-as-page.mjs` makes the request the way a page does), with a picture of it in `ui/screenshots/`: Escape gives No; Enter in a fresh box gives No; Tab and then Enter gives Yes; a name too long is refused with no box; with `http_proxy` and its relatives pointing at a listener, the listener hears nothing and the page reaches its copy; and the release binary, started with each of WebKit's inspector variables and Tauri's automation switch, listens on nothing but the sidecar's two ports, both on 127.0.0.1.
- `scripts/measure.sh [label] [NAME=value …]` measures start time, memory and CPU of every process, wakeups, GPU time and memory, and what one change costs. `ATLAS_MEASURE_SERVER=1` pairs it with a server on this machine first, so the idle it measures is a connected one.

Both scripts run on the real display when `DISPLAY` is set, with the app's data, config, and cache in a scratch directory (`ATLAS_SCRATCH_ROOT`, default `/tmp`); a window opens for the length of the run. They send nothing to the desktop: keys go to the app's own window and the window is closed with a message, not a click. Everything the scripts themselves do runs niced under a CPU quota, and the app runs outside that. With `ATLAS_SCREEN=virtual`, or with no `DISPLAY`, they run under `xvfb` instead (needs `xvfb`, `dbus-run-session`, `openbox`, `xdotool`).

## The UI run

`npm run ui -w @atlas/desktop` (`ui/run.mjs`) uses the release window the way a person would and checks what is on screen. It runs on a desktop with a display. It needs both built binaries (`atlas` and `atlas-ui-test`), `/usr/bin/WebKitWebDriver` (part of `webkit2gtk-4.1`), `xdotool`, ImageMagick's `import`, and, for its sync half, `packages/server/dist`. It is plain Node with no packages: `ui/webdriver.mjs` speaks the WebDriver protocol over `fetch`. A run takes about two minutes, and the window is visible for all of it.

What it does, on a scratch data, config, and cache directory with made-up words: checks that the app's own binary cannot be driven; then, in the UI-test build, starts on an empty copy; captures a thought and finds it in the Inbox; places it as an item in a new area and topic; opens its panel, edits it, schedules it, marks it done and undoes that; adds it to Do next and removes it; makes a list by hand, a period, and a list by that period; changes a list's pin; opens every screen in the navigation and checks its heading, with no error and nothing stuck loading; searches; tries `c`, `/`, `g` then a letter, `j`, `k`, `d d`, and `u`; deletes and restores; changes the theme; collapses the navigation; asks for a phone's width; closes the app and finds the data on reopening. Then, with a server of `packages/server` on this machine: types the server address on the Settings screen, answers the app's own box Yes, and sees the address saved and "No token"; opens "Replace…" and enters text that is not a token (the dialog stays and says why), presses Escape with text typed (the dialog stays and says it is not saved) and Discard, enters a token no server issued ("Token rejected"), then the real token, and sees the row of dots and "Connected"; types another address and answers No (the row says it was not changed); finds on the server what was made offline; sends a change from the window; sees a change made with a phone's token over HTTP appear without a reload; stops the server and keeps working; starts it and sees the waiting change arrive; replaces the token of the connected copy with a new device's while a change is waiting, and sees the change arrive; revokes the token and sees "Token rejected"; then says Yes to another server and sees the token gone and "Offline". Last, two stopped states and their words: pointed at a second scratch server with a token of its own, "This copy belongs to another server · Open Settings" (and nothing reaches that server); and with its own server's database put back to an earlier copy, "Server is behind this device · Sync stopped", with everything still in the Inbox. The box is not part of the page, so WebDriver cannot see it: the run finds it by its title, sends it Escape for No and Tab and then Enter for Yes with `xdotool`, and pictures only the box (with ImageMagick's `import`), not the screen.

Each step saves pictures of the page in `ui/screenshots/` (git-ignored, replaced by every run). A step that fails saves a picture named `FAILED`, lists the controls on screen, and the run goes on.

**How automation is gated.** The app cannot be driven or inspected: it removes every automation and inspector variable from its environment before WebKit starts (see "Nothing in the environment opens the page to others"), whatever it is started with. The UI run therefore does not drive the app's own binary. It drives a second one, `src-tauri/target/release/atlas-ui-test`: the same code built with the cargo feature `ui-test`, which keeps exactly two variables, `TAURI_WEBVIEW_AUTOMATION` (Tauri then allows automation on the web context) and `WEBKIT_INSPECTOR_SERVER` (the port `WebKitWebDriver` names for the process it starts). That binary prints `UI TEST BUILD` on stderr and titles its window "Atlas · UI test build". It starts only when the file is named `atlas-ui-test` and it is called by that name (a link named `atlas` that points at it does not start), and only with `XDG_DATA_HOME` set to a directory that is not your own `~/.local/share`, so it cannot run on real data. It is never installed. `npm run build:app` builds it first and then builds `atlas` without the feature, so the code that keeps the two variables is not in the released binary (`smoke.sh` checks the binary for the marker). So what the UI run exercises is the feature build, not the file a launcher starts; `smoke.sh` is what runs the released binary. The UI run's first step starts the released binary under `WebKitWebDriver` as well and checks that no session opens and nothing listens on the port the driver named.

The token is always entered through the dialog; the run never writes the config file. After each entry it checks that the token is in no words, markup, or field of the page, and the dialog's field is masked, so no screenshot shows it. What it cannot do: check the phone layout under a tiling window manager, which keeps the window's size.

## Footprint

Measured with `scripts/measure.sh` on a copy with the made-up data. PSS counts memory shared between processes once.

| | Default | `WEBKIT_DISABLE_COMPOSITING_MODE=1` | `WEBKIT_DISABLE_DMABUF_RENDERER=1` |
|---|---|---|---|
| Window on screen | 0.24 s | 0.26 s | 0.25 s |
| Page's first reads answered | 0.59 s | 0.68 s | 0.50 s |
| Memory idle, PSS | 333 MB | 333 MB | 374 MB |
| Memory after 12 screens, PSS | 373 MB | 371 MB | 407 MB |
| CPU over 60 s idle | 0.01 s | 0.00 s | 0.79 s |
| Wakeups over 60 s idle | 179 | 42 | 2896 |

These figures leave out the agent tools, which add the MCP SDK to what the sidecar loads and Node's own check of a second HTTP server's connections, every 30 seconds. About half of the memory is WebKit's page process; the shell and the sidecar take about 70 MB each.

The default is the one to keep. Turning the DMABUF renderer off takes the GPU out of it, and then WebKit repaints the window about 12 to 35 times a second for ever, which costs more CPU and memory than the GPU path costs anything.

Being connected to a server changes the idle figures little: the sync engine sends a ping every 25 seconds, and the page asks the copy one thing a minute (`getSettings`, its look at the date). A wakeup is counted as a voluntary context switch (`voluntary_ctxt_switches` in `/proc/<pid>/task/<tid>/status`) of any thread of the app's processes, read once before and once after the minute.
