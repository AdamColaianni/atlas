#!/bin/bash
# The smoke test of the release binary (see lib.sh for where it runs):
#
#   1. it starts, with one sidecar and WebKit's helpers below it;
#   2. the page reaches the copy (seen in the sidecar's debug lines, which
#      name the page's origin and each request it answered);
#   3. the copy is its owner's alone on disk;
#   4. a second launch starts nothing and exits;
#   5. closing the window ends every process and closes the copy cleanly;
#   6. killing the shell outright still ends the sidecar;
#   7. without Node, or with one that is too old, a message is shown;
#   8. if the sidecar dies while the window is open, a message is shown and the app exits;
#   9. if another process holds the copy, a message is shown and the app exits;
#  10. with a server on this machine and a token in the config file, it syncs,
#      and the token is in no argument, environment, log line, or other file;
#  11. the page's secret is in no log line (GLib's debug messages on), file,
#      argument, or environment.
#
# A thought is typed into the window on the way (3b), to see a change written.
#
# It prints PASS or FAIL for each and exits with 1 if anything failed. On
# the real display a window opens and closes eight times, a few seconds each.
. "$(dirname "$0")/lib.sh"
begin "$@"
exec 2>&1

FAILED=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILED=1; }
check() { if eval "$2"; then pass "$1"; else fail "$1"; fi; }
still_running() { local pid left=""; for pid in $1; do kill -0 "$pid" 2>/dev/null && left="$left $pid:$(role "$pid")"; done; echo "$left"; }

echo "binary: $BIN ($(stat -c %s "$BIN") bytes), screen: $SCREEN, node: $(node --version 2>/dev/null)"

# ---- 1 and 2: it starts and the page reaches the copy
# The first launch is given what a user's shell may hold for other Node programs, to see that none of it
# reaches the sidecar, and GTK's plain key events, so a thought can be typed into the window without the focus.
APP_ENV="GDK_CORE_DEVICE_EVENTS=1 NODE_OPTIONS=--no-warnings NODE_PATH=$SCRATCH/not-here NODE_DEBUG=http,net"
start_app
APP_ENV="GDK_CORE_DEVICE_EVENTS=1"
check "the page said hello to the sidecar" 'wait_for_line "$LOG" "the page said hello" 30'
check "the sidecar answered a read from the page" 'wait_for_line "$LOG" "reply [0-9]+ ok" 10'
sleep 2
check "the page's origin is tauri://localhost" 'grep -q "a socket opened from origin tauri://localhost" "$LOG"'
check "nothing was refused" '! grep -q "refused" "$LOG"'
FAMILY=$(app_processes)
echo "processes:"
for pid in $FAMILY; do echo "  $pid $(role "$pid")"; done
count() { local n=0 pid; for pid in $FAMILY; do [ "$(role "$pid")" = "$1" ] && n=$((n + 1)); done; echo "$n"; }
check "one shell, one sidecar" '[ "$(count shell)" = 1 ] && [ "$(count sidecar)" = 1 ]'
check "WebKit's page process is running" '[ "$(count WebKitWebProcess)" -ge 1 ]'
echo "requests the page made in its first two seconds: $(grep -c " request " "$LOG")"
# Only on the virtual screen: on a real one a screenshot could take in other windows.
if [ "$SCREEN" = virtual ] && command -v import >/dev/null; then import -window root /tmp/atlas-window.png 2>/dev/null && echo "screenshot: /tmp/atlas-window.png"; fi

# ---- 3: the files
DATA=$XDG_DATA_HOME/atlas
check "the data directory is 0700" '[ "$(stat -c %a "$DATA")" = 700 ]'
check "the copy is 0600" '[ "$(stat -c %a "$DATA/atlas.db")" = 600 ]'
check "nothing beside the copy is readable by others" '[ -z "$(find "$DATA" -maxdepth 1 -type f -perm /077)" ]'
check "the sidecar was started with its script and nothing else" '[ "$(for pid in $FAMILY; do [ "$(role "$pid")" = sidecar ] && tr "\0" " " <"/proc/$pid/cmdline"; done)" = "node $XDG_CACHE_HOME/atlas/sidecar.mjs " ]'
check "WebKit's own files and the window's socket are the owner's alone" '[ "$(stat -c %a "$DATA/webview")" = 700 ] && [ "$(stat -c %a "$DATA/window.sock")" = 600 ] && [ "$(stat -c %a "$DATA/atlas.lock")" = 600 ]'
check "none of Node's own variables reached the sidecar" '! for pid in $FAMILY; do [ "$(role "$pid")" = sidecar ] && tr "\0" "\n" <"/proc/$pid/environ"; done | grep -q "^NODE_"'
check "the page's address is in no process's arguments or environment" '! for pid in $FAMILY; do tr "\0" "\n" <"/proc/$pid/cmdline"; tr "\0" "\n" <"/proc/$pid/environ"; done 2>/dev/null | grep -q "ws://127.0.0.1"'

# ---- 3b: a thought typed into the window is written to the copy
capture_in_window "typed in the window by the smoke test"
if [ "$SCREEN" = virtual ] && command -v import >/dev/null; then sleep 0.5; import -window root /tmp/atlas-capture.png 2>/dev/null; fi
check "a thought typed in the window was run on the copy" 'wait_for_line "$LOG" "request [0-9]+ run captureThought" 10'
check "and the copy answered that it is made" 'wait_for_line "$LOG" "request [0-9]+ took [0-9.]+ ms" 5 && ! grep -q "refused" "$LOG"'
echo "one change, written and synced to disk: $(grep -o "took [0-9.]* ms" "$LOG" | head -1 | cut -d" " -f2) ms"

# ---- 4: a second launch
WINDOW=$(app_window)
if [ "$SCREEN" = virtual ]; then xdotool windowminimize --sync "$WINDOW"; fi
"$BIN" 2>/dev/null &
SECOND=$!
check "a second launch exits by itself" 'wait_gone "$SECOND" 5'
sleep 1
check "and started no second sidecar" '[ "$(pgrep -fc "$XDG_CACHE_HOME/atlas/sidecar.mjs")" = 1 ]'
check "and the first is still running, with its one window" 'kill -0 "$APP" && [ "$(app_window)" = "$WINDOW" ]'
if [ "$SCREEN" = virtual ]; then
  check "and the first window came back to the front" '[ "$(xdotool getactivewindow 2>/dev/null)" = "$WINDOW" ]'
else
  # Not minimized first here, and not a pass or a fail: what the window manager did with the request is reported.
  echo "INFO  after the second launch the active window is $([ "$(xdotool getactivewindow 2>/dev/null)" = "$WINDOW" ] && echo "Atlas" || echo "not Atlas"); urgency hint set: $(xprop -id "$WINDOW" WM_HINTS 2>/dev/null | grep -c urgency)"
fi

# ---- 5: closing the window
close_window
check "closing the window ends the shell" 'wait_gone "$APP" 10'
sleep 0.5
LEFT=$(still_running "$FAMILY")
check "nothing is left running${LEFT:+ (left:$LEFT)}" '[ -z "$LEFT" ]'
check "the shell exited with 0" '[ "$(cat "$EXIT" 2>/dev/null)" = 0 ]'
check "the sidecar closed the copy before it ended" 'grep -q "stopped, and the copy is closed" "$LOG"'
check "no write-ahead file is left behind" '[ ! -s "$DATA/atlas.db-wal" ]'

# ---- 6: the shell killed outright
start_app
wait_for_line "$LOG" "reply [0-9]+ ok" 30 || fail "the app did not start a second time"
sleep 1
FAMILY=$(app_processes)
SIDECAR=$(for pid in $FAMILY; do [ "$(role "$pid")" = sidecar ] && echo "$pid"; done)
kill -9 "$APP"
check "with the shell killed, the sidecar ends by itself" 'wait_gone "$SIDECAR" 5'
check "and it closed the copy" 'wait_for_line "$LOG" "stopped, and the copy is closed" 5'
sleep 1
LEFT=$(still_running "$FAMILY")
check "and nothing is left running${LEFT:+ (left:$LEFT)}" '[ -z "$LEFT" ]'

# ---- 7: no Node, and a Node that is too old
message_shown() { # $1: PATH for the app, $2: what the message must say
  local shown=1
  start_app "$1"
  wait_for_line "$LOG" "$2" 10 || shown=0
  sleep 1
  [ -n "$(app_window)" ] || shown=0
  close_window
  wait_gone "$APP" 5 || { shown=0; kill -9 "$APP"; }
  sleep 0.2
  [ "$(cat "$EXIT" 2>/dev/null)" = 1 ] && [ "$shown" = 1 ]
}
mkdir "$SCRATCH/no-node" "$SCRATCH/old-node"
check "without Node a message is shown and the app exits with 1" 'message_shown "$SCRATCH/no-node" "found no .node. program"'
printf '#!/bin/sh\nif [ "$1" = --version ]; then echo v20.11.0; exit 0; fi\necho "old node: cannot load this" >&2\nexit 1\n' >"$SCRATCH/old-node/node"
chmod +x "$SCRATCH/old-node/node"
check "with Node 20 the message names the version" 'message_shown "$SCRATCH/old-node" "The .node. on your PATH is 20.11.0"'

# ---- 8: the sidecar dies while the window is open
start_app
wait_for_line "$LOG" "reply [0-9]+ ok" 30 || fail "the app did not start a third time"
FAMILY=$(app_processes)
kill -9 "$(for pid in $FAMILY; do [ "$(role "$pid")" = sidecar ] && echo "$pid"; done)"
check "with the sidecar killed, the shell says so" 'wait_for_line "$LOG" "holds your data stopped unexpectedly" 5'
sleep 1
close_window
check "and exits with 1 once the message is closed" 'wait_gone "$APP" 5 && sleep 0.2 && [ "$(cat "$EXIT" 2>/dev/null)" = 1 ]'
LEFT=$(still_running "$FAMILY")
check "and nothing is left running${LEFT:+ (left:$LEFT)}" '[ -z "$LEFT" ]'

# ---- 9: the copy held by another process
sleep 30 | node "$XDG_CACHE_HOME/atlas/sidecar.mjs" >/dev/null 2>&1 &
HOLDER=$!
sleep 1.5
start_app
check "with the copy held by another process, the app says so" 'wait_for_line "$LOG" "already running with this data" 10'
sleep 1
close_window
check "and exits with 1, leaving the other alone" 'wait_gone "$APP" 5 && sleep 0.2 && [ "$(cat "$EXIT" 2>/dev/null)" = 1 ] && pgrep -f "$XDG_CACHE_HOME/atlas/sidecar.mjs" >/dev/null'
pkill -f "$XDG_CACHE_HOME/atlas/sidecar.mjs"; kill "$HOLDER" 2>/dev/null
sleep 0.5

# ---- 10: syncing with a server on this machine (when a build of the server is here)
if [ -f "$SERVER_CLI" ] && [ "${ATLAS_SMOKE_SYNC:-1}" != 0 ]; then
  if start_server; then
    SECRET_PART=${SERVER_TOKEN##*_}
    CONFIG=$XDG_CONFIG_HOME/atlas
    start_app
    check "with a server and a token in its config file, the copy goes live" 'wait_for_line "$LOG" "sync: live" 30'
    check "and the thought typed while offline reached the server" 'for n in $(seq 50); do server_inbox | grep -q "typed in the window by the smoke test" && break; sleep 0.1; done; server_inbox | grep -q "typed in the window by the smoke test"'
    wait_for_line "$LOG" "reply [0-9]+ ok" 10
    sleep 2
    capture_in_window "typed while connected"
    check "a thought typed while connected reaches the server" 'for n in $(seq 50); do server_inbox | grep -q "typed while connected" && break; sleep 0.1; done; server_inbox | grep -q "typed while connected"'
    FAMILY=$(app_processes)
    check "the token is in no process's arguments or environment" '! for pid in $FAMILY; do tr "\0" "\n" <"/proc/$pid/cmdline"; tr "\0" "\n" <"/proc/$pid/environ"; done 2>/dev/null | grep -q "$SECRET_PART"'
    check "the token is in no line the app or the sidecar wrote" '! grep -q "$SECRET_PART" "$SCRATCH"/log.*'
    check "the token is in no file but the config file" '[ "$(grep -rlI "$SECRET_PART" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME" 2>/dev/null)" = "$CONFIG/config.json" ]'
    check "the config directory is 0700 and the file 0600" '[ "$(stat -c %a "$CONFIG")" = 700 ] && [ "$(stat -c %a "$CONFIG/config.json")" = 600 ]'
    stop_server
    check "with the server gone, the copy says it is not connected and keeps running" 'for n in $(seq 100); do [ "$(grep -c "sync: " "$LOG")" -gt "$(grep -c "sync: live" "$LOG")" ] && tail -n 3 "$LOG" | grep -q "sync: \(offline\|connecting\)" && break; sleep 0.1; done; tail -n 5 "$LOG" | grep -q "sync: \(offline\|connecting\)" && kill -0 "$APP"'
    close_window
    check "closing the window ends it, connected or not" 'wait_gone "$APP" 10 && sleep 0.5 && [ -z "$(still_running "$FAMILY")" ]'
  else
    fail "the server for the sync checks did not start"
  fi
else
  echo "SKIP  syncing with a server: no build of the server at $SERVER_CLI"
fi

# ---- 11: where the page's secret is not
# The secret is learned here the one way an outsider could: by being the `node` the shell starts (a wrapper that
# copies the sidecar's one line). GLib's debug messages are turned on, to see what WebKit and libsoup write.
REAL_NODE=$(command -v node)
mkdir "$SCRATCH/copying-node"
printf '#!/bin/sh\n[ "$1" = --version ] && exec %s --version\n%s "$@" | tee %s\n' "$REAL_NODE" "$REAL_NODE" "$SCRATCH/the-line" >"$SCRATCH/copying-node/node"
chmod +x "$SCRATCH/copying-node/node"
APP_ENV="GDK_CORE_DEVICE_EVENTS=1 G_MESSAGES_DEBUG=all"
start_app "$SCRATCH/copying-node:$PATH"
APP_ENV="GDK_CORE_DEVICE_EVENTS=1"
if wait_for_line "$LOG" "reply [0-9]+ ok" 30; then
  sleep 1
  PAGE_SECRET=$(sed -n 's/.*"secret":"\([A-Za-z0-9_-]*\)".*/\1/p' "$SCRATCH/the-line")
  FAMILY=$(app_processes)
  check "(the secret was learned for this check: ${#PAGE_SECRET} characters)" '[ "${#PAGE_SECRET}" -ge 32 ]'
  check "the page's secret is in no line the app, the sidecar, WebKit, or GLib wrote ($(wc -l <"$LOG") lines)" '! grep -q "$PAGE_SECRET" "$LOG"'
  check "the page's secret is in no file the app keeps" '[ -z "$(grep -rl "$PAGE_SECRET" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME" 2>/dev/null)" ]'
  check "the page's secret is in no process's arguments or environment" '! for pid in $FAMILY; do tr "\0" "\n" <"/proc/$pid/cmdline"; tr "\0" "\n" <"/proc/$pid/environ"; done 2>/dev/null | grep -q "$PAGE_SECRET"'
  # ---- 11b: the question about a server address, in the release binary
  # The request comes the only way one can: over the page's socket, with the page's secret (ask-as-page.mjs). The
  # box is the shell's own GTK window. It is found by its title and answered with a key sent to that window alone.
  BOX_TITLE='^Atlas server address$'
  box_windows() { xdotool search --all --pid "$APP" --name "$BOX_TITLE" 2>/dev/null; }
  wait_for_box() { local left=100; until [ -n "$(box_windows)" ]; do left=$((left - 1)); [ "$left" -le 0 ] && return 1; sleep 0.1; done; sleep 0.4; }
  wait_box_gone() { local left=100; while [ -n "$(box_windows)" ]; do left=$((left - 1)); [ "$left" -le 0 ] && return 1; sleep 0.1; done; }
  wait_answer() { local left=100; until [ -s "$1" ]; do left=$((left - 1)); [ "$left" -le 0 ] && return 1; sleep 0.1; done; }
  ask() { : >"$SCRATCH/answer.$2"; node "$HERE/ask-as-page.mjs" "$SCRATCH/the-line" "$1" "smoke-page-$2-0001" >"$SCRATCH/answer.$2" 2>&1 & }
  CONFIG_FILE=$XDG_CONFIG_HOME/atlas/config.json
  CONFIG_BEFORE=$(cat "$CONFIG_FILE" 2>/dev/null)
  SHOT_DIR=${ATLAS_SHOTS:-$HERE/../ui/screenshots}
  mkdir -p "$SHOT_DIR"

  ask https://no.example.invalid no
  if wait_for_box; then
    BOX=$(box_windows | head -n 1)
    check "asked to sync with another server, the app shows its own box (\"$(xdotool getwindowname "$BOX")\")" '[ "$(xdotool getwindowname "$BOX")" = "Atlas server address" ]'
    check "  nothing is saved while the box is open" '[ "$(cat "$CONFIG_FILE" 2>/dev/null)" = "$CONFIG_BEFORE" ] && [ ! -s "$SCRATCH/answer.no" ]'
    # On the virtual screen the whole screen is pictured; on a real one only the box, so nothing else on it is.
    if [ "$SCREEN" = virtual ]; then import -window root "$SHOT_DIR/smoke-server-question.png" 2>/dev/null; else import -window "$BOX" "$SHOT_DIR/smoke-server-question.png" 2>/dev/null; fi
    [ -s "$SHOT_DIR/smoke-server-question.png" ] && echo "INFO  picture of the box: $SHOT_DIR/smoke-server-question.png"
    ask https://second.example.invalid second
    check "  a second request while the box is open is refused, and opens no second box" 'wait_answer "$SCRATCH/answer.second" && grep -q "^refused confirmation_open$" "$SCRATCH/answer.second" && [ "$(box_windows | wc -l)" = 1 ]'
    xdotool key --window "$BOX" Escape 2>/dev/null
    check "  Escape closes the box" 'wait_box_gone'
    check "  and the page's request is refused: not confirmed" 'wait_answer "$SCRATCH/answer.no" && grep -q "^refused not_confirmed$" "$SCRATCH/answer.no"'
    check "  and nothing was changed" '[ "$(cat "$CONFIG_FILE" 2>/dev/null)" = "$CONFIG_BEFORE" ]'
  else
    fail "no box was shown for a request to change the server address"
  fi

  # No has the focus in a fresh box, so Enter gives No.
  ask https://enter.example.invalid enter
  if wait_for_box; then
    xdotool key --window "$(box_windows | head -n 1)" Return 2>/dev/null
    check "Enter in a fresh box gives No" 'wait_box_gone && wait_answer "$SCRATCH/answer.enter" && grep -q "^refused not_confirmed$" "$SCRATCH/answer.enter" && [ "$(cat "$CONFIG_FILE" 2>/dev/null)" = "$CONFIG_BEFORE" ]'
  else
    fail "no box was shown for the request to be answered with Enter"
  fi

  # A name too long to read whole in the box is refused before anyone is asked.
  LONG="https://atlas.example.com.$(printf 'a%.0s' $(seq 230)).example.invalid"
  ask "$LONG" long
  check "a server name of ${#LONG} characters is refused, and no box is shown for it" 'wait_answer "$SCRATCH/answer.long" && grep -q "^refused invalid_server_url$" "$SCRATCH/answer.long" && [ -z "$(box_windows)" ]'

  # Yes is one Tab away, and works as soon as the box is up.
  ask https://yes.example.invalid yes
  if wait_for_box; then
    BOX=$(box_windows | head -n 1)
    xdotool key --window "$BOX" Tab Return 2>/dev/null
    check "Tab and then Enter gives Yes, as soon as the box is up" 'wait_box_gone'
    check "  and the page's request is answered with the new address" 'wait_answer "$SCRATCH/answer.yes" && grep -q "^ok https://yes.example.invalid$" "$SCRATCH/answer.yes"'
    check "  and the address is saved, with no token left for the old server" 'grep -q "\"serverUrl\": \"https://yes.example.invalid\"" "$CONFIG_FILE" && ! grep -q "atlas_" "$CONFIG_FILE"'
    [ -n "$(box_windows)" ] && xdotool key --window "$BOX" Escape 2>/dev/null
  else
    fail "no box was shown for the request to be answered Yes"
  fi
  pkill -f "$HERE/ask-as-page.mjs" 2>/dev/null
else
  fail "the app did not start for the secret check"
fi
close_window
wait_gone "$APP" 10 || fail "the app did not close after the secret check"
sleep 0.5

# ---- 11c: a proxy named in the environment hears nothing
# WebKit would send the page's request for its own sidecar to a proxy named in the environment, the page's secret
# with it. The app removes those variables before WebKit starts. Something listens where each names a proxy.
python3 -c '
import socket, sys
s = socket.socket(); s.bind(("127.0.0.1", 0)); s.listen(16)
print(s.getsockname()[1], flush=True)
while True:
    c, _ = s.accept()
    open(sys.argv[1], "a").write("heard\n")
    c.close()
' "$SCRATCH/proxy.heard" >"$SCRATCH/proxy.port" &
PROXY_LISTENER=$!
until [ -s "$SCRATCH/proxy.port" ]; do sleep 0.05; done
PROXY=http://127.0.0.1:$(cat "$SCRATCH/proxy.port")
for names in "http_proxy" "HTTP_PROXY" "http_proxy https_proxy all_proxy HTTPS_PROXY ALL_PROXY"; do
  : >"$SCRATCH/proxy.heard"
  APP_ENV="GDK_CORE_DEVICE_EVENTS=1"
  for name in $names; do APP_ENV="$APP_ENV $name=$PROXY"; done
  start_app
  APP_ENV="GDK_CORE_DEVICE_EVENTS=1"
  check "started with a proxy named in [$names], the page still reaches its copy" 'wait_for_line "$LOG" "reply [0-9]+ ok" 30'
  sleep 1.5
  check "  and the proxy heard nothing ($(wc -l <"$SCRATCH/proxy.heard") connections)" '[ ! -s "$SCRATCH/proxy.heard" ]'
  close_window
  wait_gone "$APP" 10 || fail "the app did not close after the launch with a proxy"
  sleep 0.5
done
kill "$PROXY_LISTENER" 2>/dev/null

# ---- 12: nothing in the environment opens the page to others
# WebKitGTK opens an inspector port, with no password, for a program whose environment names one, and Tauri allows
# automation when told. The app removes those variables before WebKit starts. Each launch here is the app's own
# release binary with one of them set; the only thing listening afterwards must be the sidecar, on this machine:
# for the page, and for the agent tools (unless another Atlas has their port).
check "the release binary is not the build for the UI run" '! grep -aq "UI TEST BUILD" "$BIN"'
listeners() {
  local pid
  for pid in $(app_processes); do ss -ltnpH 2>/dev/null | grep "pid=$pid," | awk -v what="$(role "$pid")" '{ print what " " $4 }'; done
}
for launch_with in \
  "WEBKIT_INSPECTOR_SERVER=127.0.0.1:PORT" \
  "WEBKIT_INSPECTOR_HTTP_SERVER=127.0.0.1:PORT" \
  "WEBKIT_INSPECTOR_HTTP_SERVER=0.0.0.0:PORT" \
  "TAURI_WEBVIEW_AUTOMATION=true WEBKIT_INSPECTOR_SERVER=127.0.0.1:PORT" \
  "TAURI_WEBVIEW_AUTOMATION=true WEBKIT_INSPECTOR_HTTP_SERVER=127.0.0.1:PORT WEBKIT_INJECTED_BUNDLE_PATH=/nonexistent" \
  "GTK_DEBUG=interactive G_MESSAGES_DEBUG=all WEBKIT_INSPECTOR_SERVER=127.0.0.1:PORT"; do
  PORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
  set_for_launch=${launch_with//PORT/$PORT}
  APP_ENV="GDK_CORE_DEVICE_EVENTS=1 $set_for_launch"
  start_app
  APP_ENV="GDK_CORE_DEVICE_EVENTS=1"
  if wait_for_line "$LOG" "reply [0-9]+ ok" 30; then
    sleep 1.5
    HEARD=$(listeners)
    check "started with $set_for_launch: nothing listens on port $PORT" '! ss -ltnH | grep -q ":$PORT "'
    check "  and the only listener is the sidecar, on this machine ($(echo "$HEARD" | tr "\n" ";"))" '[ "$(echo "$HEARD" | grep -c .)" -le 2 ] && echo "$HEARD" | grep -q "^sidecar 127\.0\.0\.1:" && ! echo "$HEARD" | grep -qv "^sidecar 127\.0\.0\.1:"'
    check "  and the app works: the page read its copy" 'grep -Eq "reply [0-9]+ ok" "$LOG"'
    check "  and no inspector window was opened" '[ -z "$(xdotool search --all --pid "$APP" --name "Inspector" 2>/dev/null)" ]'
  else
    fail "the app did not start with $set_for_launch"
  fi
  close_window
  wait_gone "$APP" 10 || fail "the app did not close after the launch with $set_for_launch"
  sleep 0.5
done

check "after all of it, no process of the app is left" '[ -z "$(pgrep -f "^$BIN|$XDG_CACHE_HOME/atlas/sidecar.mjs")" ]'

echo "files the app made:"
(cd "$SCRATCH" && find data cache config state home run -mindepth 1 -maxdepth 3 2>/dev/null | grep -v 'mesa_shader_cache' | sort | sed 's/^/  /')
[ "$FAILED" = 0 ] && echo "SMOKE PASSED" || echo "SMOKE FAILED"
exit "$FAILED"
