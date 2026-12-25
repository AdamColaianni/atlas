/**
 * @atlas/core/node: the two parts of core that need Node. `openDatabase`
 * opens a file with `node:sqlite`; the device token functions hash and
 * compare tokens with `node:crypto`. The server, the command line, and the
 * Linux sidecar use them. Everything else is in `@atlas/core/browser`.
 */

export { openDatabase } from './db.js';
export { createDevice, classifyDeviceToken, authenticateDevice } from './devices.js';
