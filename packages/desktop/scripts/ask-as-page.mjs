// For smoke.sh: asks the running app's sidecar, as its page would, to set the server address, and prints the answer.
// It needs what only the page has: the address and secret of this launch, which smoke.sh learns by standing in
// for `node` (see its step 11). `node ask-as-page.mjs <file with the sidecar's line> <address> [session]`.
import { readFileSync } from 'node:fs';

const [lineFile, address, session = 'the-smoke-test-page'] = process.argv.slice(2);
const { url, secret } = JSON.parse(readFileSync(lineFile, 'utf8').split('\n')[0]);
// Node's own WebSocket takes the page's origin and the offered secret in its second argument.
const socket = new WebSocket(url, { protocols: ['atlas.facade', secret], headers: { origin: 'tauri://localhost' } });
const give = (text, code) => {
  console.log(text);
  process.exit(code);
};
socket.addEventListener('error', () => give('no socket', 2));
socket.addEventListener('close', () => give('closed', 2));
socket.addEventListener('open', () => socket.send(JSON.stringify({ kind: 'hello', session })));
socket.addEventListener('message', (event) => {
  const message = JSON.parse(String(event.data));
  if (message.kind === 'ready') socket.send(JSON.stringify({ kind: 'host', id: 1, name: 'setServerUrl', input: { url: address } }));
  // One line: `ok <address>` or `refused <code>`.
  if (message.kind === 'reply' && message.id === 1) give(message.ok ? `ok ${message.value.serverUrl}` : `refused ${message.error.code}`, 0);
});
setTimeout(() => give('no answer', 3), 150_000);
