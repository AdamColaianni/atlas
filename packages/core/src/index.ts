/**
 * @atlas/core: the schema, the event log, and every operation. The HTTP
 * API, the agent tools, and the screens call these functions and never write
 * to the database themselves.
 *
 * This entry is for Node: it is `@atlas/core/browser` (everything that needs
 * nothing from Node) together with `@atlas/core/node` (opening a database
 * file, and the device token functions). Code that must also run in a
 * webview or a Worker imports `@atlas/core/browser` instead.
 */

export * from './browser.js';
export * from './node.js';
