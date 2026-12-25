#!/usr/bin/env bash
# Runs the shell's own network code (src-tauri/src/net.rs) against a real Atlas server started here on a scratch
# database, and against a listener whose certificate no authority signed.
set -euo pipefail
cd "$(dirname "$0")/../../.."
npm run -s build -w @atlas/core -w @atlas/server
scratch=$(mktemp -d)
trap 'kill $(jobs -p) 2>/dev/null || true; rm -rf "$scratch"' EXIT
export ATLAS_DB="$scratch/atlas.db" ATLAS_PORT=4391
token=$(node packages/server/dist/cli.js device add check --kind phone | grep -o 'atlas_[0-9A-Z]\{26\}_[A-Za-z0-9_-]*' | head -1)
node packages/server/dist/cli.js serve >"$scratch/log" 2>&1 &
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost -addext subjectAltName=DNS:localhost \
  -keyout "$scratch/key.pem" -out "$scratch/cert.pem" 2>/dev/null
openssl s_server -accept 4392 -key "$scratch/key.pem" -cert "$scratch/cert.pem" -quiet >"$scratch/heard" 2>/dev/null </dev/null &
for _ in $(seq 50); do curl -s -o /dev/null http://127.0.0.1:4391/ && break; sleep 0.2; done
hello=$(node -e '
  const core = await import(process.cwd() + "/packages/core/dist/browser.js");
  const schemaVersion = Math.max(...core.migrations.map((one) => one.version));
  console.log(JSON.stringify({ type: "hello", protocol: core.PROTOCOL_VERSION, schemaVersion, lastSeq: 0 }));' --input-type=module)
cd packages/android/src-tauri
ATLAS_CHECK_URL=http://127.0.0.1:4391 ATLAS_CHECK_TOKEN="$token" ATLAS_CHECK_HELLO="$hello" ATLAS_CHECK_UNTRUSTED=https://localhost:4392 \
  cargo test --locked -- --ignored
if grep -qi atlas_ "$scratch/heard"; then echo "The token reached a server with an untrusted certificate." >&2; exit 1; fi
