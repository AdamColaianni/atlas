#!/usr/bin/env bash
# Builds the APK for a 64-bit ARM phone.
# It lands in packages/android/out/atlas-debug.apk, named after its key: the debug key, always, so each one installs
# over the last and keeps the data. Tauri's release build, shrunk and optimised, with no way in for a debugger.
# ATLAS_DEBUGGABLE=1 makes Tauri's debug build in its place: slow, open to `adb run-as` and webview debugging, and it logs.
# ATLAS_SAMPLE=1 (`npm run build:apk:sample`) makes another app, "Atlas sample", in packages/android/out/atlas-sample.apk:
# an id and a name of its own (app/build.gradle.kts), and a first copy full of made-up data (scripts/sample-copy.ts).
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/env.sh
for needed in "$ANDROID_HOME/platform-tools" "$NDK_HOME" "$JAVA_HOME/bin/javac"; do
  [ -e "$needed" ] || { echo "Missing $needed. packages/android/README.md, \"Build\", says what to install." >&2; exit 1; }
done
npm run -s build:page
name=atlas-debug
mapping=mapping.txt
if [ "${ATLAS_SAMPLE:-}" = 1 ]; then
  name=atlas-sample
  mapping=atlas-sample-mapping.txt
  # In the place of the empty copy, for this build alone: `build:page` makes the empty one anew each time.
  node scripts/sample-copy.ts
  node scripts/assemble.mjs
fi
built=src-tauri/gen/android/app/build/outputs
mkdir -p out
if [ "${ATLAS_DEBUGGABLE:-}" = 1 ]; then
  npx tauri android build --debug --apk --target aarch64 --ci
  cp "$built/apk/universal/debug/app-universal-debug.apk" "out/$name.apk"
else
  ATLAS_DEBUG_KEY=1 npx tauri android build --apk --target aarch64 --ci
  cp "$built/apk/universal/release/app-universal-release.apk" "out/$name.apk"
  # What R8 renamed, to read a crash of this very APK with (`retrace`).
  cp "$built/mapping/universalRelease/mapping.txt" "out/$mapping"
fi
ls -l "out/$name.apk"
