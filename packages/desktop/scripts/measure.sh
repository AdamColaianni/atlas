#!/bin/bash
# Measures the release binary's footprint, once, on a copy seeded with the
# made-up development data (see lib.sh for where it runs):
#
#   - start to usable (the window on screen, the page connected to the copy,
#     the page's first reads answered);
#   - memory of every process of the app after 30 s idle, and again after
#     opening twelve screens with the app's own keys;
#   - CPU seconds and wakeups of every process over 60 s idle;
#   - on a machine with a GPU the kernel reports on (amdgpu, in
#     /proc/<pid>/fdinfo): each process's GPU time and GPU memory, and the
#     whole GPU's busy percentage beside it.
#
#   bash scripts/measure.sh [label] [NAME=value ...]
#
# The NAME=value pairs are set in the app's environment, to compare WebKit's
# rendering modes:
#
#   bash scripts/measure.sh default
#   bash scripts/measure.sh no-compositing WEBKIT_DISABLE_COMPOSITING_MODE=1
#   bash scripts/measure.sh no-dmabuf WEBKIT_DISABLE_DMABUF_RENDERER=1
#
# The copy: ATLAS_SEEDED_COPY names a seeded atlas.db to start from (made
# with `npm run seed -w @atlas/desktop`); without it the
# seed is run here, which needs Node and a build of core and sync.
#
# Everything here samples /proc at intervals and sleeps between; nothing
# spins. On the real display the window is open for about two and a half
# minutes.
. "$(dirname "$0")/lib.sh"
begin "$@"
exec 2>&1

LABEL=${1:-default}
[ $# -gt 0 ] && shift
# GTK reads the keyboard through XInput2 by default and then ignores keys sent to one window. With this set it
# reads plain X key events, so the twelve screens can be opened without taking the keyboard focus from the desk.
APP_ENV="GDK_CORE_DEVICE_EVENTS=1 $*"
SETTLE=${ATLAS_MEASURE_SETTLE:-30}
IDLE=${ATLAS_MEASURE_IDLE:-60}
BUSY=$(ls /sys/class/drm/card*/device/gpu_busy_percent 2>/dev/null | head -1)

echo "== $LABEL ($APP_ENV), screen: $SCREEN"
echo "binary: $(stat -c %s "$BIN") bytes"
if [ -n "${ATLAS_SEEDED_COPY:-}" ]; then
  mkdir -p -m 700 "$XDG_DATA_HOME/atlas"
  cp "$ATLAS_SEEDED_COPY" "$XDG_DATA_HOME/atlas/atlas.db"
else
  node "$PACKAGE/sidecar/dev-seed.ts" || { echo "seeding failed"; exit 2; }
fi

# Resident and proportional memory of each process, in MB. PSS counts a page shared by n processes as 1/n.
memory() {
  local pid rss pss total_rss=0 total_pss=0
  printf '  %-22s %8s %8s\n' process 'RSS MB' 'PSS MB'
  for pid in $(app_processes); do
    rss=$(awk '/^Rss:/ {print $2}' "/proc/$pid/smaps_rollup" 2>/dev/null) || continue
    pss=$(awk '/^Pss:/ {print $2}' "/proc/$pid/smaps_rollup")
    printf '  %-22s %8.1f %8.1f\n' "$(role "$pid")" "$(echo "$rss/1024" | bc -l)" "$(echo "$pss/1024" | bc -l)"
    total_rss=$((total_rss + rss)); total_pss=$((total_pss + pss))
  done
  printf '  %-22s %8.1f %8.1f\n' total "$(echo "$total_rss/1024" | bc -l)" "$(echo "$total_pss/1024" | bc -l)"
}

# One line per thread of the app: role, thread id, thread name, CPU ticks used, times it woke (voluntary context switches).
threads() {
  local pid task
  for pid in $(app_processes); do
    for task in /proc/"$pid"/task/*; do
      [ -r "$task/stat" ] || continue
      # utime and stime are the 12th and 13th fields after the name's closing bracket.
      echo "$(role "$pid") ${task##*/} $(tr ' :' '__' <"$task/comm") $(sed 's/.*) //' "$task/stat" | awk '{print $12 + $13}') $(awk '/^voluntary_ctxt_switches/ {print $2}' "$task/status")"
    done
  done 2>/dev/null
}

# CPU and wakeups between two `threads` snapshots. $3: how many of the busiest threads to name.
used() {
  join -j 1 <(awk '{print $1 ":" $2 ":" $3, $4, $5}' "$1" | sort) <(awk '{print $1 ":" $2 ":" $3, $4, $5}' "$2" | sort) |
    awk -v ticks="$(getconf CLK_TCK)" -v most="${3:-0}" '
      { split($1, name, ":"); cpu[name[1]] += $4 - $2; woke[name[1]] += $5 - $3; if ($5 - $3 > 0 || $4 - $2 > 0) { thread[name[1] " / " name[3]] += $5 - $3; tcpu[name[1] " / " name[3]] += $4 - $2 } }
      END {
        printf "  %-22s %10s %10s\n", "process", "CPU s", "wakeups"
        for (p in cpu) { printf "  %-22s %10.2f %10d\n", p, cpu[p] / ticks, woke[p]; all += cpu[p]; wakes += woke[p] }
        printf "  %-22s %10.2f %10d\n", "total", all / ticks, wakes
        if (most > 0) {
          print "  threads that woke or ran:"
          for (t in thread) printf "    %8d wakeups %6.2f s  %s\n", thread[t], tcpu[t] / ticks, t | "sort -rn | head -" most
        }
      }'
}

# One line per process that has the GPU open: role, GPU time so far in ms, GPU memory held in MB (VRAM, then GTT).
gpu() {
  local pid
  for pid in $(app_processes); do
    cat /proc/"$pid"/fdinfo/* 2>/dev/null | awk -v role="$(role "$pid")" '
      /^drm-client-id:/ { client = $2; fresh = !(client in seen); seen[client] = 1 }
      fresh && /^drm-engine-/ { ns += $2 }
      fresh && /^drm-memory-vram:/ { vram += $2 }
      fresh && /^drm-memory-gtt:/ { gtt += $2 }
      END { if (length(seen) > 0) printf "%s %.1f %.1f %.1f\n", role, ns / 1e6, vram / 1024, gtt / 1024 }'
  done
}
gpu_report() { # $1: an earlier `gpu` snapshot, or nothing
  local now; now=$(gpu)
  if [ -z "$now" ]; then echo "  no process of the app has the GPU open"; return; fi
  printf '  %-22s %12s %10s %10s\n' process 'GPU time ms' 'VRAM MB' 'GTT MB'
  echo "$now" | while read -r name ms vram gtt; do
    if [ -n "${1:-}" ]; then ms=$(echo "$ms - $(echo "$1" | awk -v n="$name" '$1 == n {print $2; found = 1} END {if (!found) print 0}')" | bc -l); fi
    printf '  %-22s %12.1f %10.1f %10.1f\n' "$name" "$ms" "$vram" "$gtt"
  done
}

# Sleeps for $1 seconds. Once a second it reads the whole GPU's busy percentage and where the pointer is.
# Prints: the mean busy percentage, the highest, and in how many of the seconds the pointer was over the
# app's window (moving the pointer over a page is work for it, so an idle figure needs that number to be 0).
sleep_watching() {
  local n=0 sum=0 max=0 over=0 value window
  window=$(app_window 2>/dev/null)
  while [ "$n" -lt "$1" ]; do
    sleep 1
    value=$(cat "${BUSY:-/dev/null}" 2>/dev/null); value=${value:-0}
    sum=$((sum + value)); [ "$value" -gt "$max" ] && max=$value
    [ -n "$window" ] && [ "$(xdotool getmouselocation 2>/dev/null | awk '{print $4}')" = "window:$window" ] && over=$((over + 1))
    n=$((n + 1))
  done
  echo "$((sum / n)) $max $over"
}

if [ -n "$BUSY" ]; then
  read -r MEAN MAX OVER <<<"$(sleep_watching 10)"
  echo "the whole GPU before the app starts, 10 s: busy ${MEAN}% on average, ${MAX}% at most (everything else on the desktop)"
fi

# With ATLAS_MEASURE_SERVER=1 an Atlas server runs on this machine and the app is paired with it, so the idle
# that is measured is a connected one: the sync engine's ping every 25 s is in it.
if [ -n "${ATLAS_MEASURE_SERVER:-}" ]; then
  start_server || { echo "the server did not start (is there a build at $SERVER_CLI?)"; exit 2; }
  echo "a server on this machine: $SERVER_URL (the copy starts unpaired, with the seed's changes waiting)"
fi

start_app
until [ -n "$(app_window)" ] && xwininfo -id "$(app_window)" 2>/dev/null | grep -q IsViewable; do sleep 0.01; done
SHOWN=$(date +%s.%N)
wait_for_line "$LOG" "reply [0-9]+ ok" 30 || { echo "the page never reached the copy"; cat "$LOG"; exit 1; }
sleep 3
HELLO=$(awk '/the page said hello/ {print $1; exit}' "$LOG")
FIRST_READS=$(awk '/ reply [0-9]+ ok/ {last = $1} END {print last}' "$LOG")
echo "start to usable:"
printf '  %-40s %6.0f ms\n' 'the window is on screen' "$(echo "($SHOWN - $STARTED) * 1000" | bc -l)"
printf '  %-40s %6.0f ms\n' 'the page is connected to the copy' "$(echo "($HELLO - $STARTED) * 1000" | bc -l)"
printf '  %-40s %6.0f ms   (%s reads)\n' "the page's first reads are answered" "$(echo "($FIRST_READS - $STARTED) * 1000" | bc -l)" "$(grep -c ' request ' "$LOG")"

if [ -n "${ATLAS_MEASURE_SERVER:-}" ]; then
  wait_for_line "$LOG" "sync: live, 0 waiting" 60 || { echo "the copy never went live"; grep "sync:" "$LOG" | tail -5; exit 1; }
  printf '  %-40s %6.0f ms   (first sync: a snapshot, then %s changes sent)\n' 'the copy is live with nothing waiting' "$(echo "($(awk '/sync: live, 0 waiting/ {print $1; exit}' "$LOG") - $STARTED) * 1000" | bc -l)" "$(grep -o 'sync: [a-z-]*, [0-9]* waiting' "$LOG" | awk '{print $3}' | sort -n | tail -1)"
fi

sleep "$SETTLE"
echo "memory, idle for $SETTLE s:"
memory
echo "GPU since the start:"
gpu_report

threads >"$SCRATCH/before"
GPU_BEFORE=$(gpu)
REQUESTS=$(grep -c ' request ' "$LOG")
read -r MEAN MAX OVER <<<"$(sleep_watching "$IDLE")"
threads >"$SCRATCH/after"
echo "CPU and wakeups over $IDLE s idle (the page asked the copy for $(( $(grep -c ' request ' "$LOG") - REQUESTS )) things in that time:$(awk -v skip="$REQUESTS" '/ request / {n++; if (n > skip) printf " %s", $NF}' "$LOG"); the pointer was over the window in $OVER of the $IDLE seconds):"
used "$SCRATCH/before" "$SCRATCH/after" 12
echo "GPU over the same $IDLE s:"
gpu_report "$GPU_BEFORE"
[ -n "$BUSY" ] && echo "  the whole GPU: busy ${MEAN}% on average, ${MAX}% at most (with everything else on the desktop)"

# Twelve screens, by the app's own keys, a second apart. The keys go to the app's window only.
WINDOW=$(app_window)
REQUESTS=$(grep -c ' request ' "$LOG")
threads >"$SCRATCH/before"
GPU_BEFORE=$(gpu)
for key in t i l a y r c p w x s n; do
  xdotool key --window "$WINDOW" g
  xdotool key --window "$WINDOW" "$key"
  sleep 1
done
threads >"$SCRATCH/after"
echo "opening twelve screens made $(( $(grep -c ' request ' "$LOG") - REQUESTS )) requests ($(awk '/ request [0-9]+ read/ {print $NF}' "$LOG" | sort -u | wc -l) different reads so far), and used:"
used "$SCRATCH/before" "$SCRATCH/after"
gpu_report "$GPU_BEFORE"
sleep 10
echo "memory after twelve screens, idle for 10 s:"
memory

# Idle again, on the last screen opened (Do next).
threads >"$SCRATCH/before"
GPU_BEFORE=$(gpu)
REQUESTS=$(grep -c ' request ' "$LOG")
read -r MEAN MAX OVER <<<"$(sleep_watching 30)"
threads >"$SCRATCH/after"
echo "CPU and wakeups over 30 s idle after the screens (requests: $(( $(grep -c ' request ' "$LOG") - REQUESTS )); the pointer was over the window in $OVER of the 30 seconds):"
used "$SCRATCH/before" "$SCRATCH/after" 6
gpu_report "$GPU_BEFORE"

# One change, typed into the window: how long the copy took to make it and sync it to disk.
capture_in_window "typed in the window by the measurement"
if wait_for_line "$LOG" "request [0-9]+ took [0-9.]+ ms" 10; then
  echo "one change (a captured thought), made and synced to disk on $(df --output=fstype "$XDG_DATA_HOME" | tail -1): $(grep -o 'took [0-9.]* ms' "$LOG" | tail -1 | cut -d' ' -f2) ms"
  if [ -n "${ATLAS_MEASURE_SERVER:-}" ]; then
    for n in $(seq 50); do server_inbox | grep -q "typed in the window by the measurement" && break; sleep 0.1; done
    server_inbox | grep -q "typed in the window by the measurement" && echo "  and it reached the server" || echo "  and it did NOT reach the server"
    echo "  the sync engine's states over the run: $(grep -o 'sync: [a-z-]*' "$LOG" | uniq -c | awk '{printf "%s×%s ", $3, $1}')"
  fi
else
  echo "the typed thought was not run"
fi

FAMILY=$(app_processes)
close_window
wait_gone "$APP" 10 || echo "the app did not close"
sleep 0.5
for pid in $FAMILY; do kill -0 "$pid" 2>/dev/null && echo "left running: $pid $(role "$pid")"; done
echo "disk: copy $(du -sh "$XDG_DATA_HOME/atlas/atlas.db" | cut -f1), webview data $(du -sh "$XDG_DATA_HOME/atlas/webview" | cut -f1), cache $(du -sh "$XDG_CACHE_HOME" | cut -f1)"
