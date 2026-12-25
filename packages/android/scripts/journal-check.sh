#!/usr/bin/env bash
# Runs the Worker's journal tests against the shell's own journal (src-tauri/src/journal.rs) on real files, in the
# place of the tests' stand-in.
set -euo pipefail
cd "$(dirname "$0")/../src-tauri"
cargo build --locked --example journal
ATLAS_JOURNAL_BIN="$PWD/target/debug/examples/journal" npm --prefix ../../.. exec -- vitest run --root ../../.. packages/android/worker/journal.test.ts
