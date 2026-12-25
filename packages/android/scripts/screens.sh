#!/usr/bin/env bash
# Draws every native screen and state, dark and light, into packages/android/out/screens/ as PNG files, from the real
# engine over made-up data. No emulator and no phone.
# With "tests" it runs the Kotlin tests as well.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/env.sh
npx vite build --config vite.sample.config.ts --logLevel warn
rm -rf out/screens
mkdir -p out/screens
only=(--tests 'app.atlas.ui.ScreensTest')
if [ "${1:-}" = tests ]; then only=(); fi
(cd src-tauri/gen/android && ./gradlew --console=plain -q :ui:testDebugUnitTest "${only[@]}") || {
  # Gradle's own report is a page; what failed is said here.
  grep -h -A25 '<failure' src-tauri/gen/android/ui/build/test-results/testDebugUnitTest/*.xml | cut -c1-600
  exit 1
}
ls out/screens
