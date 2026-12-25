# Shared by smoke.sh and measure.sh. Sourced, not run.
#
# Both scripts run the release binary and watch it from outside: its
# processes in /proc, and the sidecar's debug lines on stderr. They run in
# one of two places:
#
#   - on the real display, when DISPLAY is set. The app's data,
#     cache, and config go to a scratch directory, so nothing is written to
#     ~/.local/share/atlas or ~/.config/atlas. The app itself runs as it would from a launcher;
#     everything the script does around it runs niced and under a CPU quota.
#     Nothing is typed or clicked on the desktop: keys are sent to the app's
#     own window, and the window is closed by asking it, not by a click.
#   - on a virtual screen (ATLAS_SCREEN=virtual, or no DISPLAY),
#     under xvfb with a small window manager, with HOME and every
#     XDG directory in the scratch directory.
#
# Needs: xdotool, python3, bc. On a virtual screen also xvfb, dbus-run-session, openbox.

HERE=$(cd "$(dirname "$0")" && pwd)
PACKAGE=$(cd "$HERE/.." && pwd)
BIN=${ATLAS_BIN:-$PACKAGE/src-tauri/target/release/atlas}
if [ -n "${DISPLAY:-}" ] && [ "${ATLAS_SCREEN:-}" != virtual ]; then SCREEN=real; else SCREEN=virtual; fi

# Runs the rest of the calling script as the watcher: on the right screen, with a scratch directory, and with a
# launcher beside it that starts the app when asked. The launcher is what keeps the app out of the watcher's
# CPU quota and niceness: the app is the launcher's child, not the watcher's.
begin() {
  [ "${ATLAS_STAGE:-}" = watcher ] && return
  local tool
  for tool in xdotool python3 bc; do command -v "$tool" >/dev/null || { echo "missing: $tool"; exit 2; }; done
  [ -x "$BIN" ] || { echo "missing: $BIN (build it with npm run build:app -w @atlas/desktop)"; exit 2; }
  if [ "$SCREEN" = virtual ] && [ -z "${ATLAS_ON_SCREEN:-}" ]; then
    for tool in xvfb-run dbus-run-session openbox; do command -v "$tool" >/dev/null || { echo "missing: $tool"; exit 2; }; done
    ATLAS_ON_SCREEN=1 ATLAS_SCREEN=virtual exec xvfb-run -a -s '-screen 0 1440x900x24 -nolisten tcp' dbus-run-session -- bash "$0" "$@"
  fi
  local wm="" cap=""
  if [ "$SCREEN" = virtual ]; then
    openbox >/dev/null 2>&1 &
    wm=$!
    sleep 0.5
    SCRATCH=$(mktemp -d /tmp/atlas-run.XXXXXX)
    export HOME=$SCRATCH/home XDG_STATE_HOME=$SCRATCH/state XDG_RUNTIME_DIR=$SCRATCH/run
    mkdir -p "$HOME" "$XDG_STATE_HOME"
    mkdir -m 700 "$XDG_RUNTIME_DIR"
  else
    mkdir -p "${ATLAS_SCRATCH_ROOT:-/tmp}"
    SCRATCH=$(mktemp -d "${ATLAS_SCRATCH_ROOT:-/tmp}/run.XXXXXX")
    cap="systemd-run --user --scope -q -p CPUQuota=50% nice -n 19"
  fi
  export SCRATCH XDG_DATA_HOME=$SCRATCH/data XDG_CACHE_HOME=$SCRATCH/cache XDG_CONFIG_HOME=$SCRATCH/config
  mkdir -p "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME"
  cat >"$SCRATCH/stamp.py" <<'EOF'
import sys, time
for line in sys.stdin:
    sys.stdout.write("%.3f %s" % (time.time(), line))
    sys.stdout.flush()
EOF
  mkfifo "$SCRATCH/launch"
  # Sleeps in the open of the pipe until the watcher names a launch file.
  (while :; do
    IFS= read -r file <"$SCRATCH/launch" || continue
    bash "$file" &
  done) >/dev/null 2>&1 &
  local launcher=$! status pid
  ATLAS_STAGE=watcher $cap bash "$0" "$@"
  status=$?
  # Whatever the watcher did or failed to do, no app it started outlives it.
  for pid in $(cat "$SCRATCH"/launch.*.pid 2>/dev/null); do
    if kill -0 "$pid" 2>/dev/null; then
      echo "still running after the run, closing it: $pid"
      close_window "$pid"
      wait_gone "$pid" 5 || kill -9 "$pid"
    fi
  done
  stop_server
  kill "$launcher" ${wm:+"$wm"} 2>/dev/null
  [ -z "${ATLAS_KEEP_SCRATCH:-}" ] && rm -rf "$SCRATCH"
  exit "$status"
}

# Every process below the given one, the given one included, one pid per line.
family() {
  local pid=$1 child
  echo "$pid"
  for child in $(pgrep -P "$pid" 2>/dev/null); do family "$child"; done
}

# What a process is, in a word.
role() {
  local line
  line=$(tr '\0' ' ' 2>/dev/null <"/proc/$1/cmdline") || return
  case "$line" in
    *sidecar.mjs*) echo sidecar ;;
    *WebKitWebProcess*) echo WebKitWebProcess ;;
    *WebKitNetworkProcess*) echo WebKitNetworkProcess ;;
    *WebKitGPUProcess*) echo WebKitGPUProcess ;;
    "$BIN"*) echo shell ;;
    *stamp.py*) echo log-reader ;;
    *) cat "/proc/$1/comm" 2>/dev/null ;;
  esac
}

# The app's processes: the family without the reader of its log.
app_processes() {
  local pid
  for pid in $(family "$APP"); do [ "$(role "$pid")" != log-reader ] && [ -d "/proc/$pid" ] && echo "$pid"; done
}

# Waits until the file holds a line matching the pattern. $3: seconds.
wait_for_line() {
  local left=$(( ${3:-30} * 20 ))
  until grep -Eq "$2" "$1" 2>/dev/null; do
    left=$((left - 1))
    [ "$left" -le 0 ] && return 1
    sleep 0.05
  done
}

# Waits until the process is gone. $2: seconds.
wait_gone() {
  local left=$(( ${2:-10} * 20 ))
  while kill -0 "$1" 2>/dev/null; do
    left=$((left - 1))
    [ "$left" -le 0 ] && return 1
    sleep 0.05
  done
}

# Has the launcher start the app, with the sidecar's debug lines stamped with the time in $LOG.
# Sets APP (its pid), STARTED, LOG, and EXIT (a file that holds its exit status once it has ended).
# $1: a PATH for the app, when it should not have the usual one. APP_ENV: NAME=value pairs for it.
LAUNCHES=0
start_app() {
  LAUNCHES=$((LAUNCHES + 1))
  local file=$SCRATCH/launch.$LAUNCHES pair
  LOG=$SCRATCH/log.$LAUNCHES
  EXIT=$file.exit
  : >"$LOG"
  {
    for pair in ${APP_ENV:-}; do echo "export '$pair'"; done
    echo "export ATLAS_DEBUG=1"
    if [ -n "${1:-}" ]; then echo "PATH='$1' '$BIN' 2> >('$(command -v python3)' -u '$SCRATCH/stamp.py' >>'$LOG') &"; else echo "'$BIN' 2> >(python3 -u '$SCRATCH/stamp.py' >>'$LOG') &"; fi
    echo "echo \$! >'$file.pid'"
    echo "wait \$!"
    echo "echo \$? >'$EXIT'"
  } >"$file"
  STARTED=$(date +%s.%N)
  echo "$file" >"$SCRATCH/launch"
  until [ -s "$file.pid" ]; do sleep 0.01; done
  APP=$(cat "$file.pid")
}

# The app's own window: owned by its process AND titled Atlas, so no other window is ever touched.
app_window() {
  local id
  # xdotool matches names without regard to case, and GTK keeps a small unmapped window named `atlas` too.
  for id in $(xdotool search --all --pid "${1:-$APP}" --name '^Atlas$' 2>/dev/null); do
    if [ "$(xdotool getwindowname "$id" 2>/dev/null)" = Atlas ]; then echo "$id"; return; fi
  done
}

# Asks the app's windows to close, as a close button does (close-window.py). Nothing is clicked.
close_window() {
  local ids
  ids=$(xdotool search --all --pid "${1:-$APP}" --name '^Atlas$' 2>/dev/null)
  [ -n "$ids" ] && python3 "$HERE/close-window.py" $ids
}

# ------------------------------------------------------------- a server to sync with

# The Atlas server's command line, from a build of core and the server (`npm run build -w @atlas/core -w @atlas/server`).
SERVER_CLI=${ATLAS_SERVER_CLI:-$PACKAGE/../server/dist/cli.js}

# Starts an Atlas server on this machine, on a free port and a scratch database, with one desktop device, and
# writes the app's config file for it. Sets SERVER_URL and SERVER_TOKEN. The server idles unless it is asked.
start_server() {
  local port
  port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
  SERVER_URL=http://127.0.0.1:$port
  mkdir -p "$SCRATCH/server"
  SERVER_TOKEN=$(ATLAS_DB=$SCRATCH/server/atlas.db node "$SERVER_CLI" device add laptop --kind desktop | sed -n 's/^Token: //p')
  [ -n "$SERVER_TOKEN" ] || return 1
  ATLAS_DB=$SCRATCH/server/atlas.db ATLAS_PORT=$port node "$SERVER_CLI" serve >"$SCRATCH/server.log" 2>&1 &
  echo $! >"$SCRATCH/server.pid"
  local left=100
  until curl -s -o /dev/null "$SERVER_URL/me"; do
    left=$((left - 1))
    [ "$left" -le 0 ] && return 1
    sleep 0.1
  done
  mkdir -p -m 700 "$XDG_CONFIG_HOME/atlas"
  (umask 077 && printf '{ "serverUrl": "%s", "token": "%s" }\n' "$SERVER_URL" "$SERVER_TOKEN" >"$XDG_CONFIG_HOME/atlas/config.json")
}

# Stops the server and waits until it is gone.
stop_server() {
  local pid
  [ -s "$SCRATCH/server.pid" ] || return 0
  pid=$(cat "$SCRATCH/server.pid")
  rm -f "$SCRATCH/server.pid"
  kill "$pid" 2>/dev/null
  wait_gone "$pid" 5 || kill -9 "$pid" 2>/dev/null
}

# The texts of the thoughts the server holds in its Inbox, as JSON.
server_inbox() {
  curl -s -H "Authorization: Bearer $SERVER_TOKEN" "$SERVER_URL/inbox"
}

# Types a thought into the app's window and files it for later, with the app's own keys: `c`, the text, Enter
# (which opens the capture dialog on it), and Ctrl+Enter ("Decide later").
# The keys go to the app's window only (the app must run with GDK_CORE_DEVICE_EVENTS=1 to take them that way).
capture_in_window() {
  local window; window=$(app_window)
  xdotool key --window "$window" c
  sleep 0.5
  xdotool type --window "$window" --delay 20 "$1"
  sleep 0.3
  xdotool key --window "$window" Return
  sleep 0.7
  xdotool key --window "$window" ctrl+Return
}
