/**
 * A small WebDriver client: the W3C protocol over `fetch`, and no more of it
 * than the UI run uses. It starts `WebKitWebDriver` (which ships with
 * WebKitGTK), and WebKitWebDriver starts the app.
 *
 * How automation is gated. A WebKitGTK page can be driven only when two
 * things are in the environment of the process that shows it:
 *
 *   - `TAURI_WEBVIEW_AUTOMATION=true`. Tauri's runtime reads it when it makes
 *     the web context and only then allows automation on it
 *     (`tauri-runtime-wry`, `set_allows_automation`).
 *   - `WEBKIT_INSPECTOR_SERVER=<address>`, which WebKitWebDriver sets on the
 *     process it starts. WebKit opens that port, with no password, for
 *     whoever connects.
 *
 * The app removes both, and every other variable WebKit, its JavaScript
 * engine, Tauri, or wry reads, from its own environment before GTK starts
 * (`src-tauri/src/main.rs`), so the released binary cannot be driven or
 * inspected whatever it is started with. Only the binary built with the
 * cargo feature `ui-test` (`atlas-ui-test`) keeps these two. This module
 * sets the first for the driver it starts; WebKitWebDriver sets the second.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts WebKitWebDriver on a free port of this machine. `env` is the environment the app will have. */
export async function startDriver({ env, log }) {
  const port = await freePort();
  const child = spawn('WebKitWebDriver', [`--port=${port}`, '--host=127.0.0.1'], {
    env: { ...env, TAURI_WEBVIEW_AUTOMATION: 'true' },
    stdio: ['ignore', log, log],
  });
  const base = `http://127.0.0.1:${port}`;
  for (let tries = 0; ; tries++) {
    try {
      await fetch(`${base}/status`);
      break;
    } catch {
      if (tries > 100) throw new Error('WebKitWebDriver did not start.');
      await sleep(50);
    }
  }
  return {
    base,
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill();
      }),
  };
}

export class WebDriverError extends Error {
  constructor(command, value) {
    super(`${command}: ${value?.error ?? 'error'}: ${value?.message ?? ''}`);
    this.code = value?.error;
  }
}

/** One session: one launch of the app, and its one window. */
export class Session {
  static async open(base, binary) {
    const response = await fetch(`${base}/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ capabilities: { alwaysMatch: { 'webkitgtk:browserOptions': { binary, args: [] } } } }),
    });
    const { value } = await response.json();
    if (!response.ok) throw new WebDriverError('new session', value);
    return new Session(base, value.sessionId);
  }

  constructor(base, id) {
    this.base = base;
    this.id = id;
  }

  async command(method, path, body) {
    const response = await fetch(`${this.base}/session/${this.id}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    const { value } = await response.json();
    if (!response.ok) throw new WebDriverError(`${method} ${path}`, value);
    return value;
  }

  /** Runs a function's body in the page and returns what it returns. Elements may be passed in and out. */
  script(body, ...args) {
    return this.command('POST', '/execute/sync', { script: body, args });
  }

  /** The first element an XPath finds, or null. */
  async find(xpath) {
    const found = await this.command('POST', '/elements', { using: 'xpath', value: xpath });
    return found[0] ?? null;
  }

  async findAll(xpath) {
    return this.command('POST', '/elements', { using: 'xpath', value: xpath });
  }

  click(element) {
    return this.command('POST', `/element/${element[ELEMENT]}/click`);
  }

  /** Types into an element, as keys. */
  type(element, text) {
    return this.command('POST', `/element/${element[ELEMENT]}/value`, { text });
  }

  clear(element) {
    return this.command('POST', `/element/${element[ELEMENT]}/clear`);
  }

  /** Presses keys one after another on whatever has the focus. A key may be held with others: `{ hold: [CTRL], key: 'j' }`. */
  async keys(...presses) {
    const actions = [];
    for (const press of presses) {
      const { hold = [], key } = typeof press === 'string' ? { key: press } : press;
      for (const held of hold) actions.push({ type: 'keyDown', value: held });
      actions.push({ type: 'keyDown', value: key }, { type: 'keyUp', value: key });
      for (const held of [...hold].reverse()) actions.push({ type: 'keyUp', value: held });
      actions.push({ type: 'pause', duration: 40 });
    }
    await this.command('POST', '/actions', { actions: [{ type: 'key', id: 'keyboard', actions }] });
    await this.command('DELETE', '/actions');
  }

  /** A PNG of the page, as bytes. It is the page WebKit drew, not the screen. */
  async screenshot() {
    return Buffer.from(await this.command('GET', '/screenshot'), 'base64');
  }

  rect() {
    return this.command('GET', '/window/rect');
  }

  setRect(rect) {
    return this.command('POST', '/window/rect', rect);
  }

  /** Closes the window, as its close button does: the app ends itself. */
  closeWindow() {
    return this.command('DELETE', '/window');
  }

  /** Ends the session. WebKitWebDriver ends the app if it is still running. */
  async end() {
    await fetch(`${this.base}/session/${this.id}`, { method: 'DELETE' }).catch(() => undefined);
  }
}

export const KEY = { ENTER: '\uE007', ESCAPE: '\uE00C', CONTROL: '\uE009', SHIFT: '\uE008', BACKSPACE: '\uE003', TAB: '\uE004', DOWN: '\uE015', UP: '\uE013' };
