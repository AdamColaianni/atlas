/**
 * The UI run: drives the real release window of the Linux app (WebKitGTK
 * inside the Tauri shell) through its interface, as its user would, and
 * checks what is on screen. Not jsdom, not a browser.
 *
 *   npm run ui -w @atlas/desktop          (on a machine with a display)
 *
 * The app itself cannot be driven: it removes every automation and inspector
 * variable from its environment as it starts. So this run drives a second
 * binary, `src-tauri/target/release/atlas-ui-test`, the same code built with
 * the cargo feature `ui-test`, which keeps the two variables WebDriver
 * needs. What is tested is that build, not the file a launcher starts. The
 * run's first step starts the app's own binary (`atlas`) under WebDriver and
 * checks that no session opens and no port is listened on.
 *
 * It also needs a build of the server (`packages/server/dist`, for the sync
 * part), `WebKitWebDriver` (it ships with WebKitGTK), and Node. It uses a
 * scratch directory for the app's data, config, and cache, and made-up data
 * only. The window is on screen for the length of the run, about a minute.
 * A screenshot of the page is saved at each main step in `ui/screenshots/`
 * (git-ignored).
 *
 * A step that fails is reported with a screenshot and the controls that were
 * on screen, and the run goes on with the next step where it can. It exits
 * with 1 if any step failed.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEY, Session, sleep, startDriver } from './webdriver.mjs';

const here = dirname(fileURLToPath(import.meta.url));
/** The build with automation on (cargo feature `ui-test`): the only one WebDriver can drive. */
const BIN = process.env.ATLAS_UI_TEST_BIN ?? join(here, '..', 'src-tauri', 'target', 'release', 'atlas-ui-test');
/** The app itself, as released. It is only checked to refuse automation. */
const APP_BIN = process.env.ATLAS_BIN ?? join(here, '..', 'src-tauri', 'target', 'release', 'atlas');
const SERVER_CLI = process.env.ATLAS_SERVER_CLI ?? join(here, '..', '..', 'server', 'dist', 'cli.js');
const SHOTS = join(here, 'screenshots');
const SCRATCH = mkdtempSync(join(process.env.ATLAS_SCRATCH_ROOT ?? tmpdir(), 'atlas-ui-'));
const APP_ENV = { ...process.env, XDG_DATA_HOME: join(SCRATCH, 'data'), XDG_CONFIG_HOME: join(SCRATCH, 'config'), XDG_CACHE_HOME: join(SCRATCH, 'cache'), ATLAS_DEBUG: '1', GDK_CORE_DEVICE_EVENTS: '1' };
const CONFIG = join(SCRATCH, 'config', 'atlas', 'config.json');

for (const file of [BIN, APP_BIN]) {
  if (!existsSync(file)) {
    console.error(`No binary at ${file}. Build both with npm run build:app -w @atlas/desktop.`);
    process.exit(2);
  }
}
console.log(`This run drives ${BIN}: the build with automation on (cargo feature ui-test). It is not the app's own binary, which cannot be driven.`);
rmSync(SHOTS, { recursive: true, force: true });
mkdirSync(SHOTS, { recursive: true });

// ------------------------------------------------------------------ report

const results = [];
const notes = [];
let shots = 0;
/** @type {Session} */
let app;
let driver;

const quote = (text) => JSON.stringify(text);
const note = (text) => {
  notes.push(text);
  console.log(`NOTE  ${text}`);
};

async function shot(name) {
  shots += 1;
  const file = `${String(shots).padStart(2, '0')}-${name}.png`;
  try {
    writeFileSync(join(SHOTS, file), await app.screenshot());
  } catch (error) {
    return `(no screenshot: ${error.message})`;
  }
  return file;
}

/** What is on screen that can be used, for the report of a failed step. */
async function controls() {
  try {
    const lines = await app.script(`
      const root = [...document.querySelectorAll('[role=dialog]')].pop() || document.body;
      const seen = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.closest('[inert]'); };
      const name = (el) => (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.value || '').trim().replace(/\\s+/g, ' ').slice(0, 60);
      return [...root.querySelectorAll('h1,h2,h3,button,a,input,select,textarea,[role=status],[role=alert]')].filter(seen).map((el) => (el.getAttribute('role') || el.tagName.toLowerCase()) + (el.disabled ? '(off)' : '') + ' ' + JSON.stringify(name(el))).slice(0, 60);`);
    return lines.join(' | ');
  } catch (error) {
    return `(could not read the page: ${error.message})`;
  }
}

/** One step of the run. `picture` names the screenshot taken when it has passed. */
async function step(name, run, picture) {
  const started = Date.now();
  try {
    await run();
    const file = picture ? await shot(picture) : null;
    results.push({ name, ok: true, file });
    console.log(`PASS  ${name}${file ? `  [${file}]` : ''}  (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    return true;
  } catch (error) {
    const file = await shot(`FAILED-${name.replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 40)}`);
    results.push({ name, ok: false, file, why: error.message });
    console.log(`FAIL  ${name}\n      ${error.message}\n      screenshot: ${file}\n      on screen: ${(await controls()).slice(0, 700)}`);
    // Whatever was left open must not swallow the next step. A form with something typed in it stays open on
    // Escape, by design, and has a Discard button.
    for (let n = 0; n < 3; n++) {
      // A box of the app's own left open would keep the window from everything after it: No closes it.
      for (const id of boxWindows()) spawnSync('xdotool', ['key', '--window', id, 'Escape']);
      await app.keys(KEY.ESCAPE).catch(() => undefined);
      for (const label of ['Discard', 'Cancel']) {
        const leave = await app.find(inDialog(button(label))).catch(() => null);
        if (leave) await app.click(leave).catch(() => undefined);
      }
    }
    return false;
  }
}

// -------------------------------------------------------- reading the page

const text = () => app.script('return document.body.innerText');
const address = () => app.command('GET', '/url');

/** Waits until `check` returns something true, and returns it. */
async function until(what, check, ms = 5000) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    if (Date.now() > end) throw new Error(`Waited ${ms / 1000} s for: ${what}.${typeof last === 'string' ? ` Last: ${last}` : ''}`);
    await sleep(100);
  }
}

/** The first visible element an XPath finds, waited for. Hidden ones, and ones behind an open dialog, do not count. */
function see(xpath, ms = 5000) {
  return until(`something on screen at ${xpath}`, async () => {
    for (const element of await app.findAll(xpath)) {
      // A choice in a closed list has no box of its own: it is there when its list is.
      const there = await app.script('const el = arguments[0].tagName === "OPTION" ? arguments[0].closest("select") : arguments[0]; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.closest("[inert]") && !arguments[0].disabled;', element);
      if (there) return element;
    }
    return null;
  }, ms);
}

const gone = (xpath, ms = 5000) =>
  until(`nothing on screen at ${xpath}`, async () => {
    for (const element of await app.findAll(xpath)) {
      if (await app.script('const r = arguments[0].getBoundingClientRect(); return r.width > 0 && r.height > 0;', element)) return false;
    }
    return true;
  }, ms);

const says = (words, ms = 5000) => until(`the page to say ${quote(words)}`, async () => (await text()).includes(words), ms);
const saysNot = (words, ms = 5000) => until(`the page to stop saying ${quote(words)}`, async () => !(await text()).includes(words), ms);

const button = (label) => `//button[normalize-space(.)=${quote(label)} or @aria-label=${quote(label)}]`;
const inDialog = (xpath) => `(//*[@role="dialog"])[last()]${xpath}`;
const NAV = (label) => `//a[@aria-label=${quote(label)} or starts-with(@aria-label, ${quote(`${label} `)}) or normalize-space(.)=${quote(label)} or starts-with(normalize-space(.), ${quote(`${label} `)})][not(ancestor::main)]`;

async function press(xpath, ms) {
  await app.click(await see(xpath, ms));
}

/** Replaces what a field holds, as selecting it all and typing does. */
async function fill(xpath, value) {
  const field = await see(xpath);
  await app.click(field);
  await app.keys({ hold: [KEY.CONTROL], key: 'a' });
  await app.type(field, value);
}

/**
 * Types a date into a date field as its user does: month, day, year, with a slash between. (WebKitGTK's field
 * has three parts. Keys sent by WebDriver do not move on to the next part after two digits, so the slash is needed.)
 */
async function fillDate(xpath, iso) {
  const field = await see(xpath);
  const [year, month, day] = iso.split('-');
  await app.click(field);
  await app.keys(...`${month}/${day}/${year}`.split(''));
  const value = await app.script('return arguments[0].value', field);
  if (value !== iso) throw new Error(`The date field holds ${quote(value)} after ${month}/${day}/${year} was typed into it.`);
}

async function goTo(label, heading = label) {
  await press(NAV(label));
  await until(`the heading ${quote(heading)}`, async () => (await app.script('return document.querySelector("main h1, h1")?.innerText ?? ""')).startsWith(heading));
}

/** Puts the focus on the page itself, out of any field, so a key is a command. */
async function focusPage() {
  await app.keys(KEY.ESCAPE);
  await app.script('document.activeElement?.blur?.(); return true;');
}

const focused = () => app.script('const el = document.activeElement; return el ? (el.getAttribute("aria-label") || el.id || el.tagName) : "";');

/** Opens an item's panel from a row on the screen, by its title. */
async function openItem(title) {
  await press(`//main//*[not(self::script)][normalize-space(text())=${quote(title)}]`);
  await see(`//*[@aria-label="Item details"]//h3[normalize-space(.)=${quote(title)}]`);
}

/** A thought captured from the field at the top and sent to the Inbox. */
async function captureLater(words) {
  await fill('//input[@aria-label="Capture a thought"]', words);
  await app.keys(KEY.ENTER);
  await see(inDialog('//h3'));
  await press(inDialog(button('Decide later in Inbox')));
  await gone('//*[@role="dialog"]');
}

// --------------------------------------------------------- starting the app

async function openApp() {
  driver = await startDriver({ env: APP_ENV, log: openSync(join(SCRATCH, 'app.log'), 'a') });
  app = await Session.open(driver.base, BIN);
  await until('the app to show its first screen', async () => (await text()).includes('Do next'), 15_000);
}

/**
 * The app's own binary, started by WebKitWebDriver exactly as the UI-test
 * build is: no session opens, and nothing listens on the inspector port the
 * driver named for it. The app still starts (its sidecar answers).
 */
async function appRefusesAutomation() {
  const name = 'the app’s own binary cannot be driven or inspected';
  const before = Date.now();
  const gate = join(SCRATCH, 'gate');
  const env = { ...APP_ENV, XDG_DATA_HOME: join(gate, 'data'), XDG_CONFIG_HOME: join(gate, 'config'), XDG_CACHE_HOME: join(gate, 'cache') };
  const log = join(gate, 'app.log');
  mkdirSync(gate, { recursive: true });
  const gateDriver = await startDriver({ env, log: openSync(log, 'a') });
  /** Launches of the app's binary that belong to this check: those whose environment names its scratch directory. */
  const pids = () =>
    (spawnSync('pgrep', ['-f', `^${APP_BIN}$`], { encoding: 'utf8' }).stdout ?? '')
      .split('\n')
      .filter(Boolean)
      .filter((pid) => {
        try {
          return readFileSync(`/proc/${pid}/environ`, 'utf8').includes(gate);
        } catch {
          return false;
        }
      });
  let why = null;
  try {
    const opened = await Promise.race([Session.open(gateDriver.base, APP_BIN).then(() => 'opened', (error) => `refused (${error.message.slice(0, 80)})`), sleep(12_000).then(() => 'no session in 12 s')]);
    if (opened === 'opened') why = 'A WebDriver session opened on the app’s own binary.';
    const [pid] = pids();
    if (why === null && pid === undefined) why = 'The app did not start under the driver, so the check proved nothing.';
    if (why === null) {
      // What the driver asked for is still readable in the launch's first environment.
      const asked = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').find((entry) => entry.startsWith('WEBKIT_INSPECTOR_SERVER='))?.split('=')[1];
      if (asked === undefined) why = 'WebKitWebDriver named no inspector port, so the check proved nothing.';
      else {
        const [host, port] = asked.split(':');
        const listening = await new Promise((resolve) => {
          const probe = connect(Number(port), host);
          probe.once('connect', () => (probe.destroy(), resolve(true)));
          probe.once('error', () => resolve(false));
        });
        if (listening) why = `The app listens on the inspector port it was told (${asked}).`;
        else if (!readFileSync(log, 'utf8').includes('reply')) why = 'The app did not get as far as reading its copy.';
        else note(`the app’s own binary, started by WebKitWebDriver with WEBKIT_INSPECTOR_SERVER=${asked} and TAURI_WEBVIEW_AUTOMATION=true: ${opened}; nothing listens on ${asked}; the app itself started and read its copy`);
      }
    }
  } finally {
    await gateDriver.stop();
    for (const pid of pids()) spawnSync('kill', [pid]);
    await until('the app’s own binary to end', () => pids().length === 0, 8000).catch(() => {
      for (const pid of pids()) spawnSync('kill', ['-9', pid]);
      spawnSync('pkill', ['-9', '-f', `${join(gate, 'cache')}/atlas/sidecar.mjs`]);
    });
  }
  results.push({ name, ok: why === null, why, file: null });
  console.log(`${why === null ? 'PASS' : 'FAIL'}  ${name}  (${((Date.now() - before) / 1000).toFixed(1)} s)${why === null ? '' : `\n      ${why}`}`);
}

// ------------------------------------------------------- the app's own box

/** The app's question about a server address: a GTK window of the shell's, found by its title. Not in the page. */
function boxWindows() {
  const found = [];
  for (const pid of (spawnSync('pgrep', ['-f', `^${BIN}$`], { encoding: 'utf8' }).stdout ?? '').split('\n').filter(Boolean)) {
    const ids = spawnSync('xdotool', ['search', '--all', '--pid', pid, '--name', '^Atlas server address$'], { encoding: 'utf8' }).stdout ?? '';
    found.push(...ids.split('\n').filter(Boolean));
  }
  return found;
}

/**
 * Waits for the box, pictures it, and answers it with keys sent to the box's
 * window alone: No is Escape, Yes is Tab and then Enter.
 */
async function answerBox(answer, picture) {
  const id = await until('the app’s box about the server address', () => boxWindows()[0], 8000);
  await sleep(500);
  if (boxWindows().length !== 1) throw new Error(`There are ${boxWindows().length} boxes open.`);
  // Only the box is pictured, not the screen it is on.
  shots += 1;
  const file = `${String(shots).padStart(2, '0')}-${picture}.png`;
  if (spawnSync('import', ['-window', id, join(SHOTS, file)]).status !== 0) note(`no picture of the box could be taken (${file})`);
  const keys = answer === 'yes' ? ['Tab', 'Return'] : ['Escape'];
  spawnSync('xdotool', ['key', '--window', id, ...keys]);
  await until('the box to close', () => boxWindows().length === 0, 8000);
  return keys.join(' ');
}

/** Closes the window as its close button does, and waits for the app to be gone. */
async function closeApp() {
  await app.closeWindow().catch(() => undefined);
  await until('every process of the app to end', () => spawnSync('pgrep', ['-f', `^${BIN}$|${join(SCRATCH, 'cache')}/atlas/sidecar.mjs`]).status !== 0, 10_000);
  await app.end();
  await driver.stop();
}

// ------------------------------------------------------- the server's side

const server = { port: 0, url: '', child: null, tokens: {} };
const SERVER_DB = join(SCRATCH, 'server', 'atlas.db');
const cli = (...args) => spawnSync('node', [SERVER_CLI, ...args], { env: { ...process.env, ATLAS_DB: SERVER_DB }, encoding: 'utf8' });

function freePort() {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function startServer() {
  if (server.port === 0) server.port = await freePort();
  server.url = `http://127.0.0.1:${server.port}`;
  server.child = spawn('node', [SERVER_CLI, 'serve'], {
    env: { ...process.env, ATLAS_DB: join(SCRATCH, 'server', 'atlas.db'), ATLAS_PORT: String(server.port) },
    stdio: ['ignore', openSync(join(SCRATCH, 'server.log'), 'a'), openSync(join(SCRATCH, 'server.log'), 'a')],
  });
  await until('the server to answer', async () => (await fetch(`${server.url}/me`)).status > 0, 10_000);
}

async function stopServer() {
  const child = server.child;
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill();
  });
  server.child = null;
}

function addDevice(name, kind) {
  const made = cli('device', 'add', name, '--kind', kind);
  const token = /^Token: (\S+)$/m.exec(made.stdout)?.[1];
  if (!token) throw new Error(`The server did not add ${name}: ${made.stderr}`);
  server.tokens[name] = token;
}

/** The other device: the server's HTTP API with the phone's token. */
async function asPhone(method, path, body) {
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${server.tokens.phone}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${await response.text()}`);
  return response.json();
}

const onServer = async () => (await asPhone('GET', '/inbox')).map((thought) => thought.text);

// ------------------------------------------------------------------ the run

const ITEM = 'Buy made-up tomato seeds';

async function offline() {
  await step('it starts on an empty copy, offline', async () => {
    await says('Nothing picked yet');
    await says('Offline');
    await see(NAV('Inbox'));
    if (!(await app.script('return document.querySelector("a[aria-label^=Inbox]")?.getAttribute("aria-label") ?? document.body.innerText')).match(/Inbox\s*0/)) throw new Error('The Inbox is not empty.');
  }, 'empty');

  await step('a thought is captured from the capture field', async () => {
    await fill('//input[@aria-label="Capture a thought"]', 'Buy made-up seeds');
    await app.keys(KEY.ENTER);
    await says('New thought');
    await says('No matching items found.');
    await shot('capture-dialog');
    await press(inDialog(button('Decide later in Inbox')));
    await says('Waiting in the Inbox.');
  }, 'captured');

  await step('the thought is in the Inbox', async () => {
    await goTo('Inbox');
    await says('Buy made-up seeds');
    await see(button('Place Buy made-up seeds'));
  }, 'inbox');

  await step('it is placed as a new item in a new area and a new topic', async () => {
    await press(button('Place Buy made-up seeds'));
    await press(inDialog('//label[starts-with(normalize-space(.), "Area")]//option[@value="+"]'));
    await says('New area');
    await fill(inDialog('//input[@name="title"]'), 'Garden');
    await press(inDialog(button('Create area')));
    await until('the new area to be chosen', async () => (await app.script('return [...document.querySelectorAll("[role=dialog] select")][0]?.selectedOptions[0]?.innerText ?? ""')) === 'Garden');
    await press(inDialog('//label[starts-with(normalize-space(.), "Topic")]//option[@value="+"]'));
    await says('New topic');
    await fill(inDialog('//input[@name="title"]'), 'Seeds');
    await press(inDialog(button('Create topic')));
    await until('the new topic to be chosen', async () => (await app.script('return [...document.querySelectorAll("[role=dialog] select")][1]?.selectedOptions[0]?.innerText ?? ""')) === 'Seeds');
    await shot('place-dialog');
    await press(inDialog(button('Place as new')));
    await says('Placed in Garden › Seeds.');
    await says('Inbox zero.');
    await see(NAV('Garden'));
  }, 'placed');

  await step('the item is on its area’s page, and opens in the panel', async () => {
    await press(NAV('Garden'));
    await until('the area page', async () => (await app.script('return document.querySelector("main h1")?.innerText ?? ""')).startsWith('Garden'));
    await says('Seeds');
    await openItem('Buy made-up seeds');
  }, 'panel-open');

  await step('the item is edited from its panel', async () => {
    await press(button('Item settings'));
    await press(button('Edit details'));
    await fill(inDialog('//input[@name="title"]'), ITEM);
    await fill(inDialog('//textarea[@name="notes"]'), 'Two packets, from the made-up shop.');
    await press(inDialog(button('Save changes')));
    await see(`//*[@aria-label="Item details"]//h3[normalize-space(.)=${quote(ITEM)}]`);
    await says('Two packets, from the made-up shop.');
  }, 'edited');

  await step('it is scheduled for this week', async () => {
    await press(`//*[@aria-label="Item details"]${button('This week')}`);
    await goTo('Do next');
    await until('"Window open now" to count it', async () => /Window open now\s*1/.test(await text()));
    await see(button(`Finish ${ITEM}`));
  }, 'scheduled');

  await step('it is marked done, and Undo takes that back', async () => {
    await press(button(`Finish ${ITEM}`));
    // A finished thing leaves Do next. It is on its area's page, where it can be opened again.
    await until('the finished item to leave "Window open now"', async () => /Window open now\s*0/.test(await text()));
    await press(NAV('Garden'));
    await see(button(`Reopen ${ITEM}`));
    await shot('done');
    await press(button('Undo'));
    await see(button(`Finish ${ITEM}`));
    await goTo('Do next');
    await until('"Window open now" to count it again', async () => /Window open now\s*1/.test(await text()));
  }, 'undone');

  await step('it is added to Do next and removed again', async () => {
    await openItem(ITEM);
    await press(`//*[@aria-label="Item details"]//button[contains(normalize-space(.), "Do next")]`);
    await until('Do next to hold one', async () => /Do next\s*1\s*(of|\/)\s*5/.test(await text()));
    await shot('on-do-next');
    await press(`//*[@aria-label="Item details"]//button[contains(normalize-space(.), "Do next")]`);
    await until('Do next to hold none', async () => /Do next\s*0\s*(of|\/)\s*5/.test(await text()));
  }, 'off-do-next');

  await step('a list is made by hand', async () => {
    await press(`//*[@aria-label="Item details"]${button('Close')}`).catch(() => undefined);
    await goTo('Lists');
    await press(button('New list'));
    await fill(inDialog('//label[starts-with(normalize-space(.), "Name")]//input'), 'Errands');
    await press(inDialog(`//label[contains(@class, "choice")][starts-with(normalize-space(.), ${quote(ITEM)})]`));
    await press(inDialog(button('Create list')));
    await gone('//*[@role="dialog"]');
    await says('Errands');
    await says(ITEM);
  }, 'list-by-hand');

  await step('a period is made, from the item’s panel', async () => {
    await press(NAV('Garden'));
    await openItem(ITEM);
    await press(`//*[@aria-label="Item details"]${button('New period')}`);
    await says('New period');
    await fill(inDialog('//input[@name="title"]'), 'Made-up spring');
    await fillDate(inDialog('//input[@name="start"]'), '2027-03-01');
    await fillDate(inDialog('//input[@name="end"]'), '2027-05-31');
    await shot('new-period-dialog');
    await press(inDialog('//button[@type="submit" or contains(@class, "pri")]'));
    await gone('//*[@role="dialog"]');
    await says('Made-up spring');
  }, 'period-made');

  await step('a list is made by a period', async () => {
    await press(`//*[@aria-label="Item details"]${button('Close')}`).catch(() => undefined);
    await goTo('Lists');
    await press(button('New list'));
    await fill(inDialog('//label[starts-with(normalize-space(.), "Name")]//input'), 'What is planned');
    await press(inDialog(button('Period')));
    const choice = await see(inDialog('//label[contains(@class, "choice")]'));
    const period = (await app.script('return arguments[0].innerText', choice)).split('\n')[0];
    await app.click(choice);
    await shot('list-by-period-dialog');
    await press(inDialog(button('Create list')));
    await gone('//*[@role="dialog"]');
    await says('What is planned');
    note(`the list by period was made on ${quote(period)}`);
  }, 'list-by-period');

  await step('a list’s pin is changed to an area', async () => {
    await goTo('Lists');
    await press('//main//a[starts-with(normalize-space(.), "Errands")] | //main//button[starts-with(normalize-space(.), "Errands")]');
    await press(button('List settings'));
    await press(button('Rename or pin…'));
    await see(inDialog('//select'));
    await press(inDialog('//select/option[normalize-space(.)="Pin to Garden"]'));
    await press(inDialog(button('Save changes')));
    await gone('//*[@role="dialog"]');
    await press(NAV('Garden'));
    await until('the area page', async () => (await app.script('return document.querySelector("main h1")?.innerText ?? ""')).startsWith('Garden'));
    await says('Errands');
  }, 'list-pinned-to-area');

  await step('every screen in the navigation shows its heading, with no error and nothing stuck loading', async () => {
    const seen = [];
    for (const [label, heading] of [['Do next', 'Do next'], ['Timeline', 'Timeline'], ['What changed', 'What changed'], ['Inbox', 'Inbox'], ['Lists', 'Lists'], ['By type', 'By type'], ['All areas', 'All areas'], ['Tree', 'All areas'], ['Garden', 'Garden'], ['Trash', 'Trash'], ['Settings', 'Settings']]) {
      await press(NAV(label));
      await until(`the heading of ${label}`, async () => (await app.script('return document.querySelector("main h1")?.innerText ?? ""')).startsWith(heading) || label === 'Tree');
      await until(`${label} to finish loading`, async () => !/Loading/.test(await app.script('return document.querySelector("main")?.innerText ?? ""')), 4000);
      const main = await app.script('return document.querySelector("main")?.innerText ?? ""');
      const heard = await app.script('return [...document.querySelectorAll("[role=alert], main .notice")].map((el) => el.innerText).join(" | ")');
      if (/Couldn’t|couldn't|Something went wrong|Retry/.test(main) || heard !== '') throw new Error(`${label} shows a problem: ${heard || main.slice(0, 200)}`);
      seen.push(`${label}: ${quote(await app.script('return document.querySelector("main h1")?.innerText ?? ""'))}`);
      await shot(`screen-${label.toLowerCase().replace(/\s+/g, '-')}`);
    }
    note(`screens visited: ${seen.join(', ')}`);
  });

  await step('search finds the item and opens it', async () => {
    await fill('//input[@aria-label="Search Atlas"]', 'tomato');
    await app.keys(KEY.ENTER);
    await until('the search results', async () => (await app.script('return document.querySelector("main h1")?.innerText ?? ""')).startsWith('Search · tomato'));
    await press(`//main//button[starts-with(normalize-space(.), ${quote(ITEM)})][contains(normalize-space(.), "Item")]`);
    await see(`//*[@aria-label="Item details"]//h3[normalize-space(.)=${quote(ITEM)}]`);
  }, 'search');

  await step('the keyboard commands work: c, /, g then a letter, j and k', async () => {
    await press(`//*[@aria-label="Item details"]${button('Close')}`).catch(() => undefined);
    await focusPage();
    await app.keys('c');
    await until('c to put the focus in the capture field', async () => (await focused()) === 'Capture a thought');
    await focusPage();
    await app.keys('/');
    await until('/ to put the focus in the search field', async () => (await focused()) === 'Search Atlas');
    await focusPage();
    await app.keys('g', 't');
    await until('g t to open the Timeline', async () => (await address()).endsWith('#timeline'));
    await app.keys('g', 'i');
    await until('g i to open the Inbox', async () => (await address()).endsWith('#inbox'));
    await app.keys('g', 'l');
    await until('g l to open Lists', async () => (await address()).includes('#lists'));
    await app.keys('g', 'n');
    await until('g n to open Do next', async () => (await address()).endsWith('#next'));
    // j and k move the focus through the rows of a screen: two thoughts in the Inbox give them two rows.
    await captureLater('First made-up row');
    await captureLater('Second made-up row');
    await goTo('Inbox');
    await says('Second made-up row');
    await focusPage();
    const row = async () => {
      const words = await app.script('return document.activeElement?.innerText ?? ""');
      return ['First made-up row', 'Second made-up row'].find((name) => words.includes(name)) ?? null;
    };
    await app.keys('j');
    await until('j to put the focus on a row', async () => (await row()) !== null);
    const first = await row();
    await shot('row-focused-with-j');
    await app.keys('j');
    await until('j to move to the next row', async () => ![first, null].includes(await row()));
    await app.keys('k');
    await until('k to move back up', async () => (await row()) === first);
  }, 'keyboard');

  await step('d d deletes the row with the focus, and u brings it back', async () => {
    await press(NAV('Garden'));
    await says(ITEM);
    await focusPage();
    await until('j to reach the item', async () => {
      await app.keys('j');
      return (await app.script('return document.activeElement?.innerText ?? ""')).includes(ITEM) || (await app.script('return document.activeElement?.closest(".row, li, article, [data-row]")?.innerText ?? ""')).includes(ITEM);
    }, 6000);
    await shot('item-row-focused');
    await app.keys('d', 'd');
    await until('the item to leave the area page', async () => !(await app.script('return document.querySelector("main")?.innerText ?? ""')).includes(ITEM));
    await shot('deleted-with-dd');
    await focusPage();
    await app.keys('u');
    await until('the item to be back', async () => (await app.script('return document.querySelector("main")?.innerText ?? ""')).includes(ITEM));
  }, 'undone-with-u');

  await step('the item is deleted from its panel, shows in the Trash, and is restored', async () => {
    await openItem(ITEM);
    await press(button('Item settings'));
    await press(`//*[@aria-label="Item details"]${button('Delete')}`);
    await goTo('Trash');
    await says(ITEM);
    await shot('trash');
    await press(button(`Restore ${ITEM}`));
    await says('Trash is empty');
    await press(NAV('Garden'));
    await says(ITEM);
  }, 'restored');

  await step('the theme is changed to dark and back', async () => {
    await goTo('Settings');
    const before = await app.script('return getComputedStyle(document.body).backgroundColor');
    await press('//label[starts-with(normalize-space(.), "Theme")]//option[normalize-space(.)="Dark"]');
    await until('the page to turn dark', async () => (await app.script('return document.documentElement.dataset.theme')) === 'dark' && (await app.script('return getComputedStyle(document.body).backgroundColor')) !== before);
    await shot('dark');
    await press('//label[starts-with(normalize-space(.), "Theme")]//option[normalize-space(.)="Light"]');
    await until('the page to turn light', async () => (await app.script('return getComputedStyle(document.body).backgroundColor')) === before);
  }, 'light-again');

  await step('the navigation is collapsed and widened again', async () => {
    const width = () => app.script('return document.querySelector("nav[aria-label=Navigation], [aria-label=Navigation]")?.getBoundingClientRect().width ?? 0');
    const wide = await width();
    await press(button('Collapse navigation'));
    await see(button('Expand navigation'));
    await until('the navigation to be narrower', async () => (await width()) < wide);
    await shot('navigation-collapsed');
    await press(button('Expand navigation'));
    await until('the navigation to be wide again', async () => (await width()) === wide);
  }, 'navigation-wide');

  await step('the window is resized to a phone’s width and back', async () => {
    const before = await app.rect();
    const wide = await app.script('return innerWidth');
    await app.setRect({ width: 420, height: before.height }).catch(() => undefined);
    await sleep(700);
    const narrow = await app.script('return innerWidth');
    if (narrow >= wide) {
      note(`the window could not be resized: it stayed ${wide} px wide. The window manager decides its size (dwm tiles it), so the phone layout was not checked in the real window.`);
      return;
    }
    await shot('phone-width');
    await says('Do next');
    await app.setRect({ width: before.width, height: before.height });
    await until('the window to be wide again', async () => (await app.script('return innerWidth')) === wide);
  }, 'after-resize');

  await step('closed and opened again, the app still has everything', async () => {
    await closeApp();
    await openApp();
    await until('the area in the navigation', async () => (await text()).includes('Garden'));
    await press(NAV('Garden'));
    await says(ITEM);
    await says('Errands');
    await goTo('Lists');
    await says('What is planned');
    await goTo('Settings');
  }, 'reopened');
}

async function synced() {
  if (!existsSync(SERVER_CLI)) {
    note(`the sync part was skipped: there is no build of the server at ${SERVER_CLI}`);
    return;
  }
  mkdirSync(join(SCRATCH, 'server'), { recursive: true });
  addDevice('laptop', 'desktop');
  addDevice('laptop-again', 'desktop');
  addDevice('phone', 'phone');
  await startServer();

  const tokenDialog = '//*[@role="dialog"][.//*[normalize-space(.)="Replace device token"]]';
  /** Sets the address as a user would: typed into Settings, Enter, and Yes in the app's own box. */
  const setAddress = async (url, picture) => {
    await fill(addressField, url);
    await app.keys(KEY.ENTER);
    return answerBox('yes', picture);
  };
  /** Opens the token dialog with its button and types into its one field. */
  const typeToken = async (token) => {
    await press(`//main${button('Replace…')}`);
    await see(tokenDialog);
    const field = await see(`${tokenDialog}//input[@id="newToken"]`);
    if ((await app.script('return arguments[0].type', field)) !== 'password') throw new Error('The token field is not masked.');
    await app.click(field);
    await app.type(field, token);
  };
  /** Enters a token as a user would, and waits for the dialog to close. */
  const enterToken = async (token, picture) => {
    await typeToken(token);
    if (picture) await shot(picture);
    await press(`${tokenDialog}${button('Replace token')}`);
    await gone(tokenDialog, 10_000);
    await tokenNowhere(token);
  };
  /** The token is nowhere in the page: not in its words, not in its markup, not left in a field. */
  const tokenNowhere = async (token) => {
    const secret = token.slice(token.lastIndexOf('_') + 1);
    const found = await app.script(
      `const secret = arguments[0];
       const places = [];
       if (document.body.innerText.includes(secret)) places.push('the words on screen');
       if (document.documentElement.outerHTML.includes(secret)) places.push('the markup');
       for (const field of document.querySelectorAll('input, textarea')) if (String(field.value).includes(secret)) places.push('a field');
       return places;`,
      secret,
    );
    if (found.length > 0) throw new Error(`The token is still in ${found.join(' and ')}.`);
  };

  const OTHER = 'https://another-server.example.invalid';
  const addressField = '//main//input[@type="url"]';

  await step('a first server address is asked about in a box of the app’s own, and saved on Yes', async () => {
    await goTo('Settings');
    await until('Settings to say Offline', async () => /Connection\s*Offline/.test(await text()));
    await until('the server address field to be usable', async () => !(await app.script('return document.querySelector("main input[type=url]")?.disabled ?? true')));
    await shot('settings-offline');
    await fill(addressField, server.url);
    await app.keys(KEY.ENTER);
    const how = await answerBox('yes', 'box-first-address');
    note(`the box was answered Yes with ${how}; WebDriver cannot see or answer it (it is not part of the page)`);
    await until('the address to be saved', () => existsSync(CONFIG) && JSON.parse(readFileSync(CONFIG, 'utf8')).serverUrl === server.url);
    // With an address and no token the copy stays offline, and the token row says so.
    await says('No token');
    await until('Settings to say Offline still', async () => /Connection\s*Offline/.test(await text()));
  }, 'address-saved-no-token');

  await step('text that is not a token is refused in the dialog, which stays open and says why', async () => {
    await typeToken('not-a-token-at-all');
    await press(`${tokenDialog}${button('Replace token')}`);
    const said = await until('the dialog to say why', async () => {
      const words = await app.script('return arguments[0].innerText', await app.find(tokenDialog));
      return /not a device token/i.test(words) ? words : null;
    });
    note(`a wrong token, in the dialog: ${quote(said.split('\n').find((line) => /not a device token/i.test(line)))}`);
    await shot('token-dialog-refused');
    await says('No token');
    // The dialog is left for the next step, with the text still in its field.
  }, 'token-refused');

  await step('with text typed, Escape keeps the dialog and says it is not saved; Discard closes it and nothing was saved', async () => {
    await app.keys(KEY.ESCAPE);
    await see(`${tokenDialog}//*[contains(normalize-space(.), "These changes aren’t saved")]`);
    await shot('token-dialog-unsaved');
    await press(`${tokenDialog}${button('Discard')}`);
    await gone(tokenDialog);
    await says('No token');
    if (JSON.parse(readFileSync(CONFIG, 'utf8')).token !== undefined) throw new Error('A token was saved though the dialog was discarded.');
    // Opened again it is empty, and with nothing typed Cancel closes it at once.
    await press(`//main${button('Replace…')}`);
    if ((await app.script('return arguments[0].value', await see(`${tokenDialog}//input[@id="newToken"]`))) !== '') throw new Error('The field still holds what was typed before.');
    await press(`${tokenDialog}${button('Cancel')}`);
    await gone(tokenDialog);
  }, 'token-dialog-closed');

  await step('a token no server issued is taken, and the app then says it was rejected', async () => {
    const madeUp = `atlas_01JB0000000000000000000009_${'made-up-secret-'.repeat(2)}x`;
    await enterToken(madeUp, null);
    await says('Token rejected', 20_000);
    await until('Settings to say the token was rejected', async () => /Connection\s*Token rejected/.test(await text()));
    note('a well-formed token the server never issued: the dialog closes, the row shows a set token, and the header says "Token rejected · Open Settings"');
    await shot('made-up-token-rejected');
  }, 'token-rejected-first');

  await step('the token is entered in the dialog, the row shows a set token, and the connection goes to Connected', async () => {
    await enterToken(server.tokens.laptop, 'token-dialog-filled');
    await until('Settings to say Connected', async () => /Connection\s*Connected/.test(await text()), 15_000);
    await saysNot('Offline · Saved here');
    const saved = JSON.parse(readFileSync(CONFIG, 'utf8'));
    if (saved.token !== server.tokens.laptop || saved.tokenOrigin !== server.url) throw new Error('The token was not saved for its server in the config file.');
    await tokenNowhere(server.tokens.laptop);
    await says('••••••••••••');
    await saysNot('No token', 1000);
    await says('laptop');
  }, 'settings-connected');

  await step('another address is asked about; on No nothing changes, and the row says so', async () => {
    const before = readFileSync(CONFIG, 'utf8');
    await fill(addressField, OTHER);
    await app.keys(KEY.ENTER);
    await answerBox('no', 'box-another-address');
    await says('The server address was not changed.');
    await shot('address-not-changed');
    if (readFileSync(CONFIG, 'utf8') !== before) throw new Error('The config file changed though the answer was No.');
    // Escape in the field puts the saved address back.
    await app.click(await see(addressField));
    await app.keys(KEY.ESCAPE);
    await until('the field to hold the saved address again', async () => (await app.script('return document.querySelector("main input[type=url]").value')) === server.url);
    await until('Settings to say Connected still', async () => /Connection\s*Connected/.test(await text()));
    await says('••••••••••••');
  }, 'still-connected');

  await step('everything made offline reached the server', async () => {
    await until('the server to hold the area', async () => JSON.stringify(await asPhone('GET', '/areas')).includes('Garden'), 10_000);
  });

  await step('a change made in the window reaches the server', async () => {
    await captureLater('From the window, made up');
    await until('the server to have it', async () => (await onServer()).includes('From the window, made up'), 10_000);
  }, 'sent-to-server');

  await step('a change made on another device appears in the window without a reload', async () => {
    await goTo('Inbox');
    const loads = await app.script('return performance.getEntriesByType("navigation").length + ":" + performance.timeOrigin');
    await asPhone('POST', '/thoughts', { text: 'From the phone, made up' });
    await says('From the phone, made up', 10_000);
    if ((await app.script('return performance.getEntriesByType("navigation").length + ":" + performance.timeOrigin')) !== loads) throw new Error('The page was loaded again.');
  }, 'received-from-server');

  await step('with the server stopped the app says Offline and keeps working', async () => {
    await stopServer();
    // The server's database as it is now, kept for the last step: what a restored backup would be.
    for (const suffix of ['', '-wal', '-shm']) if (existsSync(SERVER_DB + suffix)) copyFileSync(SERVER_DB + suffix, `${SERVER_DB}.kept${suffix}`);
    await says('Offline · Saved here', 20_000);
    await captureLater('Made while the server was away');
    await goTo('Inbox');
    await says('Made while the server was away');
  }, 'offline-again');

  await step('when the server is back, what was waiting arrives there', async () => {
    await startServer();
    await until('the server to have it', async () => (await onServer()).includes('Made while the server was away'), 90_000);
    await saysNot('Offline · Saved here', 10_000);
  }, 'caught-up');

  await step('the token of the connected copy is replaced with a new device’s, and what was waiting still arrives', async () => {
    // Something is waiting: made while the server is away.
    await stopServer();
    await says('Offline · Saved here', 20_000);
    await captureLater('Made before the new token');
    await goTo('Settings');
    await enterToken(server.tokens['laptop-again'], null);
    await says('••••••••••••');
    await startServer();
    await until('the server to have what was waiting', async () => (await onServer()).includes('Made before the new token'), 90_000);
    await until('Settings to say Connected', async () => /Connection\s*Connected/.test(await text()), 30_000);
    await tokenNowhere(server.tokens['laptop-again']);
    // It is the new device now, and everything is still here.
    await says('laptop-again');
    await goTo('Inbox');
    for (const kept of ['Made while the server was away', 'Made before the new token']) await says(kept);
  }, 'token-replaced');

  await step('a revoked token shows as rejected, with the way to Settings', async () => {
    const revoked = cli('device', 'revoke', 'laptop-again');
    if (revoked.status !== 0) throw new Error(revoked.stderr);
    await says('Token rejected', 20_000);
    await shot('token-rejected-header');
    await press('//a[contains(normalize-space(.), "Token rejected")]');
    await until('Settings to say the token was rejected', async () => /Connection\s*Token rejected/.test(await text()));
    // It still works: the change waits here.
    await captureLater('Made after the token was revoked');
    await goTo('Inbox');
    await says('Made after the token was revoked');
  }, 'token-rejected-settings');

  await step('Yes to another server saves its address and removes the token: the app waits offline for a new one', async () => {
    await goTo('Settings');
    await setAddress(OTHER, 'box-change-server');
    await until('the new address to be saved without the token', () => {
      const saved = JSON.parse(readFileSync(CONFIG, 'utf8'));
      return saved.serverUrl === OTHER && saved.token === undefined && saved.tokenOrigin === undefined;
    });
    await says('No token');
    await until('Settings to say Offline', async () => /Connection\s*Offline/.test(await text()));
    // Everything typed is still here, waiting.
    await goTo('Inbox');
    await says('Made after the token was revoked');
  }, 'another-server-no-token');

  await step('pointed at another Atlas server with a token of its own, the app says the copy belongs to another server and sends nothing there', async () => {
    // A second server on a scratch database, with a device of its own. Its address and token are entered in Settings.
    const db = join(SCRATCH, 'server2', 'atlas.db');
    mkdirSync(dirname(db), { recursive: true });
    const made = spawnSync('node', [SERVER_CLI, 'device', 'add', 'laptop', '--kind', 'desktop'], { env: { ...process.env, ATLAS_DB: db }, encoding: 'utf8' });
    const token = /^Token: (\S+)$/m.exec(made.stdout)?.[1];
    if (!token) throw new Error(`The second server did not add a device: ${made.stderr}`);
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const second = spawn('node', [SERVER_CLI, 'serve'], { env: { ...process.env, ATLAS_DB: db, ATLAS_PORT: String(port) }, stdio: 'ignore' });
    try {
      await until('the second server to answer', async () => (await fetch(`${url}/me`)).status > 0, 10_000);
      await goTo('Settings');
      await setAddress(url, 'box-second-server');
      await says('No token');
      await enterToken(token, null);
      await says('This copy belongs to another server · Open Settings', 20_000);
      await shot('another-server-header');
      // The mark leads to Settings, where the address is.
      await press('//a[contains(normalize-space(.), "This copy belongs to another server")]');
      await until('Settings to say so in the Connection row', async () => /Connection\s*This copy belongs to another server/.test(await text()));
      await until('the address field to hold the second server’s address', async () => (await app.script('return document.querySelector("main input[type=url]").value')) === url, 3000);
      const held = await (await fetch(`${url}/inbox`, { headers: { authorization: `Bearer ${token}` } })).json();
      if (JSON.stringify(held).includes('made up') || JSON.stringify(held).includes('Made ')) throw new Error('Something from this copy reached the second server.');
      // The copy is as it was, and still takes changes.
      await goTo('Inbox');
      await says('Made after the token was revoked');
    } finally {
      await new Promise((resolve) => {
        second.once('exit', resolve);
        second.kill();
      });
    }
  }, 'another-server-settings');

  await step('with its own server put back as it was earlier, the app says the server is behind, stops syncing, and keeps everything', async () => {
    // The server's database goes back to the copy kept while it was stopped: it no longer holds what this app sent after.
    await stopServer();
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(SERVER_DB + suffix, { force: true });
      if (existsSync(`${SERVER_DB}.kept${suffix}`)) copyFileSync(`${SERVER_DB}.kept${suffix}`, SERVER_DB + suffix);
    }
    await startServer();
    // Back to its own server, through Settings: the address, Yes in the box, and its token (the kept copy is from before it was revoked).
    await goTo('Settings');
    await setAddress(server.url, 'box-back-to-own-server');
    await enterToken(server.tokens['laptop-again'], null);
    await says('Server is behind this device · Sync stopped', 20_000);
    await shot('server-behind-header');
    // No link here: there is nothing to do about it in Settings.
    if ((await app.findAll('//a[contains(normalize-space(.), "Server is behind this device")]')).length > 0) throw new Error('The mark is a link.');
    await goTo('Settings');
    await until('Settings to say so in the Connection row', async () => /Connection\s*Server is behind this device/.test(await text()));
    await until('the address field to hold the server’s address', async () => (await app.script('return document.querySelector("main input[type=url]").value')) === server.url, 3000);
    await shot('server-behind-settings');
    // Nothing was removed: what the server no longer has is still here, and a new thought is taken.
    await captureLater('Made while the server was behind');
    await goTo('Inbox');
    for (const kept of ['Made while the server was away', 'Made before the new token', 'Made after the token was revoked', 'Made while the server was behind']) await says(kept);
    if ((await onServer()).includes('Made before the new token')) throw new Error('The server was not behind after all.');
  }, 'server-behind-kept');
}

const started = Date.now();
try {
  await appRefusesAutomation();
  await openApp();
  await offline();
  await synced();
} catch (error) {
  results.push({ name: 'the run itself', ok: false, why: error.message, file: null });
  console.log(`FAIL  the run stopped: ${error.stack ?? error.message}`);
} finally {
  await closeApp().catch(() => undefined);
  await stopServer().catch(() => undefined);
  spawnSync('pkill', ['-f', `^${BIN}$|${join(SCRATCH, 'cache')}/atlas/sidecar.mjs`]);
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length} of ${results.length} steps passed in ${Math.round((Date.now() - started) / 1000)} s. ${shots} screenshots in ${SHOTS}.`);
for (const text of notes) console.log(`note: ${text}`);
for (const result of failed) console.log(`failed: ${result.name}: ${result.why} [${result.file}]`);
if (!process.env.ATLAS_KEEP_SCRATCH) rmSync(SCRATCH, { recursive: true, force: true });
else console.log(`scratch kept: ${SCRATCH}`);
process.exit(failed.length === 0 ? 0 : 1);
