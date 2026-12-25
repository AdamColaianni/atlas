import {
  ERASED_NOTICE,
  KEPT_NOTICE,
  SCRUBBED_MARK,
  findScrubTargets,
  getThought,
  latestEventSeq,
  listInbox,
  listKeptOperations,
  scrubTargetRef,
  scrubThought,
  type Thought,
} from '@atlas/core';
import { afterEach, describe, expect, test } from 'vitest';
import { serveFacade } from './facade.js';
import { differences, hubWorld, placesHolding, quiet, type HubDevice, type HubWorld } from './test/hub-world.js';

/**
 * The rules that read what a device had seen (its base), end to end: two
 * devices and the real server hub. Each test is one case, with
 * made-up data, in both orders of arrival where
 * the order matters.
 */

let world: HubWorld | null = null;
afterEach(() => {
  world?.close();
  world = null;
});

/** A made-up secret. Mixed in case, so a copy in another case is a different string. */
const SECRET = 'zebra-Lantern-4417-made-up';

interface Home {
  readonly w: HubWorld;
  readonly phone: HubDevice;
  readonly desk: HubDevice;
  readonly topicId: string;
}

async function home(): Promise<Home> {
  const w = hubWorld();
  world = w;
  const phone = w.device('phone', 'phone');
  const desk = w.device('desk', 'desktop');
  phone.engine.start();
  desk.engine.start();
  await quiet();
  const area = desk.engine.run('createArea', { title: 'Home', areaKind: 'area' });
  const topic = desk.engine.run('createTopic', { areaId: area.id, title: 'Network' });
  await quiet();
  expect(phone.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
  return { w, phone, desk, topicId: topic.id };
}

/** A thought holding the secret, filed as an item whose title is a copy of it, on every copy. */
async function filedSecret(h: Home): Promise<{ thoughtId: string; nodeId: string }> {
  const captured = h.desk.engine.run('captureThought', { text: `wifi ${SECRET}`, matchLimit: 0 });
  const made = h.desk.engine.run('resolveAsNew', { thoughtId: captured.thought.id, as: { kind: 'item', topicId: h.topicId } });
  await quiet();
  expect(h.phone.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
  return { thoughtId: captured.thought.id, nodeId: made.node.id };
}

/** Starts the stopped devices one after the other, so the first one's queue reaches the server first. */
async function arrive(h: Home, first: HubDevice, second: HubDevice): Promise<void> {
  first.engine.start();
  await h.w.converge([first]);
  second.engine.start();
  await h.w.converge([h.phone, h.desk]);
  expect(h.phone.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
  expect(h.desk.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
}

function everywhere(h: Home, needle: string): Record<string, string[]> {
  return { server: placesHolding(h.w.server, needle), phone: placesHolding(h.phone.db, needle), desk: placesHolding(h.desk.db, needle) };
}

const NOWHERE = { server: [], phone: [], desk: [] };

function title(h: Home, nodeId: string): unknown {
  return h.w.server.prepare('SELECT title FROM nodes WHERE id = :id').get({ id: nodeId })?.['title'];
}

function results(device: HubDevice): string[] {
  return device.transport.sent.filter((text) => text.includes('"type":"op"'));
}

describe('a scrub, and text typed on another device that had not seen it', () => {
  for (const order of ['the scrub first', 'the edits first'] as const) {
    test(`a stale edit of a scrubbed place does not bring the text back (${order})`, async () => {
      const h = await home();
      const { thoughtId, nodeId } = await filedSecret(h);
      h.desk.engine.run('editNode', { nodeId, body: `the body holds wifi ${SECRET} too` });
      await quiet();
      h.phone.engine.stop();
      h.desk.engine.stop();
      // The phone scrubs the thought and every place its text sits.
      const targets = findScrubTargets(h.phone.db, { thoughtId });
      expect(targets.map((target) => target.kind).sort()).toEqual(['node_body', 'node_title']);
      h.phone.engine.run('scrubThought', { thoughtId, also: targets.map(scrubTargetRef) });
      expect(placesHolding(h.phone.db, SECRET)).toEqual([]);
      // The desktop, not knowing, fixes the capital in the title and adds to the body.
      h.desk.engine.run('renameNode', { nodeId, title: `WiFi ${SECRET}` });
      h.desk.engine.run('editNode', { nodeId, body: `the body holds wifi ${SECRET} too, and the guest one` });
      if (order === 'the scrub first') await arrive(h, h.phone, h.desk);
      else await arrive(h, h.desk, h.phone);

      expect(everywhere(h, SECRET)).toEqual(NOWHERE);
      expect(differences(h.w.server, h.phone, h.desk)).toEqual([]);
      // Neither device had to throw its copy away to get there.
      expect([h.phone.fetches, h.desk.fetches]).toEqual([1, 1]);
      expect(getThought(h.w.server, thoughtId).text).toBe(SCRUBBED_MARK);
      if (order === 'the scrub first') {
        // The stale edits were dropped: the one stated exception to keeping typed text.
        expect(title(h, nodeId)).toBe(SCRUBBED_MARK);
        expect(listInbox(h.w.server)).toEqual([]);
      } else {
        // The edits landed first, and the scrub replaced exactly the copies: what else was typed stays.
        expect(title(h, nodeId)).toBe(SCRUBBED_MARK);
        expect(h.w.server.prepare('SELECT body FROM nodes WHERE id = :id').get({ id: nodeId })?.['body']).toBe(
          `the body holds ${SCRUBBED_MARK} too, and the guest one`,
        );
      }
      expect(listKeptOperations(h.w.server)).toEqual([]);
    });

    test(`the thought was reworded on the other device; the place chosen with the scrub is still scrubbed (${order})`, async () => {
      const h = await home();
      const { thoughtId, nodeId } = await filedSecret(h);
      h.phone.engine.stop();
      h.desk.engine.stop();
      const targets = findScrubTargets(h.phone.db, { thoughtId });
      h.phone.engine.run('scrubThought', { thoughtId, also: targets.map(scrubTargetRef) });
      h.desk.engine.run('editThought', { thoughtId, text: `wifi pw: ${SECRET}` });
      if (order === 'the scrub first') await arrive(h, h.phone, h.desk);
      else await arrive(h, h.desk, h.phone);

      expect(everywhere(h, SECRET)).toEqual(NOWHERE);
      expect(differences(h.w.server, h.phone, h.desk)).toEqual([]);
      expect([h.phone.fetches, h.desk.fetches]).toEqual([1, 1]);
      expect(title(h, nodeId)).toBe(SCRUBBED_MARK);
      expect(getThought(h.w.server, thoughtId).text).toBe(SCRUBBED_MARK);
    });
  }

  test('a place renamed on the other device to something else keeps its new text, loses its history, and the user is told', async () => {
    const h = await home();
    const { thoughtId, nodeId } = await filedSecret(h);
    h.phone.engine.stop();
    h.desk.engine.stop();
    h.phone.engine.run('scrubThought', { thoughtId, also: [{ kind: 'node_title', id: nodeId }] });
    h.desk.engine.run('renameNode', { nodeId, title: 'Router setup' });
    await arrive(h, h.desk, h.phone);

    expect(everywhere(h, SECRET)).toEqual(NOWHERE);
    expect(differences(h.w.server, h.phone, h.desk)).toEqual([]);
    expect([h.phone.fetches, h.desk.fetches]).toEqual([1, 1]);
    // What the place holds now is not the thought's text, so it stays, on the scrubbing device too.
    expect(title(h, nodeId)).toBe('Router setup');
    expect(h.phone.db.prepare('SELECT title FROM nodes WHERE id = :id').get({ id: nodeId })?.['title']).toBe('Router setup');
    // A private note in the Inbox says so. It names the place by id and quotes nothing.
    const notices = listInbox(h.w.server);
    expect(notices.map((thought) => [thought.text, thought.note, thought.privacy])).toEqual([[KEPT_NOTICE.text, KEPT_NOTICE.note, 'none']]);
    expect(h.w.server.prepare('SELECT note_about FROM thoughts WHERE id = :id').get({ id: notices[0]?.id ?? '' })?.['note_about']).toBe(nodeId);
    expect(listInbox(h.w.server, { viewer: 'agent' })).toEqual([]);
  });

  test('new text typed into a scrubbed thought by a device that had seen the scrub is kept', async () => {
    const h = await home();
    const { thoughtId } = await filedSecret(h);
    h.phone.engine.run('scrubThought', { thoughtId, also: findScrubTargets(h.phone.db, { thoughtId }).map(scrubTargetRef) });
    await h.w.converge([h.phone, h.desk]);
    // Both devices have the scrub. Either may now type into the thought.
    h.phone.engine.run('editThought', { thoughtId, text: 'the wifi password is in the safe' });
    await h.w.converge([h.phone, h.desk]);
    expect(getThought(h.w.server, thoughtId).text).toBe('the wifi password is in the safe');
    h.desk.engine.run('editThought', { thoughtId, text: 'the wifi password is in the safe, top shelf' });
    await h.w.converge([h.phone, h.desk]);
    expect(getThought(h.w.server, thoughtId).text).toBe('the wifi password is in the safe, top shelf');
    expect(differences(h.w.server, h.phone, h.desk)).toEqual([]);
    expect(everywhere(h, SECRET)).toEqual(NOWHERE);
  });

  test('text typed into a scrubbed thought by a device that had not seen the scrub is dropped, and is not shown again there', async () => {
    const h = await home();
    const { thoughtId } = await filedSecret(h);
    h.desk.engine.stop();
    h.phone.engine.run('scrubThought', { thoughtId, also: findScrubTargets(h.phone.db, { thoughtId }).map(scrubTargetRef) });
    await h.w.converge([h.phone]);
    h.desk.engine.run('editThought', { thoughtId, text: `wifi ${SECRET} (the 5 GHz one)` });
    const failing: string[][] = [];
    h.desk.engine.onChange((notice) => failing.push(notice.failing.map((failure) => failure.code)));
    h.desk.engine.start();
    await h.w.converge([h.phone, h.desk]);
    expect(getThought(h.w.server, thoughtId).text).toBe(SCRUBBED_MARK);
    expect(everywhere(h, SECRET)).toEqual(NOWHERE);
    expect(differences(h.w.server, h.phone, h.desk)).toEqual([]);
    // While the server's answer was on its way, the desktop listed the edit as failing instead of running it again.
    expect(failing.some((codes) => codes.includes('scrubbed'))).toBe(true);
    expect(h.desk.engine.getState().lastError).toBeNull();
  });
});

describe("a scrub and the device's own earlier queued operations", () => {
  async function offline(): Promise<Home> {
    const h = await home();
    h.phone.engine.stop();
    return h;
  }

  test('an item made from the thought with a typed title, and its step, survive the scrub of the thought', async () => {
    const h = await offline();
    const captured = h.phone.engine.run('captureThought', { text: `door code ${SECRET}`, matchLimit: 0 });
    const made = h.phone.engine.run('resolveAsNew', {
      thoughtId: captured.thought.id,
      as: { kind: 'item', topicId: h.topicId, title: 'Front door' },
    });
    h.phone.engine.run('addStep', { itemId: made.node.id, title: 'Change it in spring' });
    h.phone.engine.run('scrubThought', { thoughtId: captured.thought.id });
    h.phone.engine.start();
    await h.w.converge([h.phone, h.desk]);

    expect(title(h, made.node.id)).toBe('Front door');
    expect(h.w.server.prepare('SELECT title, item_id FROM steps').all()).toEqual([{ title: 'Change it in spring', item_id: made.node.id }]);
    expect(h.w.server.prepare('SELECT text, status, node_id FROM thoughts').all()).toEqual([
      { text: SCRUBBED_MARK, status: 'resolved', node_id: made.node.id },
    ]);
    expect(listInbox(h.w.server)).toEqual([]);
    expect(differences(h.w.server, h.phone, h.desk)).toEqual([]);
    // The text never left the phone: not in a message, so not in the server's log or anywhere else.
    expect(results(h.phone).filter((text) => text.toLowerCase().includes(SECRET.toLowerCase()))).toEqual([]);
    expect(everywhere(h, SECRET)).toEqual(NOWHERE);
    expect(h.phone.fetches).toBe(1);
  });

  test('a title copied from the thought and chosen with the scrub does not carry the text', async () => {
    const h = await offline();
    const captured = h.phone.engine.run('captureThought', { text: `door code ${SECRET}`, matchLimit: 0 });
    const made = h.phone.engine.run('resolveAsNew', { thoughtId: captured.thought.id, as: { kind: 'item', topicId: h.topicId } });
    h.phone.engine.run('addStep', { itemId: made.node.id, title: `enter door code ${SECRET} twice` });
    const targets = findScrubTargets(h.phone.db, { thoughtId: captured.thought.id });
    expect(targets.map((target) => target.kind).sort()).toEqual(['node_title', 'step_title']);
    h.phone.engine.run('scrubThought', { thoughtId: captured.thought.id, also: targets.map(scrubTargetRef) });
    expect(placesHolding(h.phone.db, SECRET)).toEqual([]);
    h.phone.engine.start();
    await h.w.converge([h.phone, h.desk]);

    expect(results(h.phone).filter((text) => text.toLowerCase().includes(SECRET.toLowerCase()))).toEqual([]);
    expect(everywhere(h, SECRET)).toEqual(NOWHERE);
    expect(title(h, made.node.id)).toBe(SCRUBBED_MARK);
    expect(h.w.server.prepare('SELECT title FROM steps').all()).toEqual([{ title: `enter ${SCRUBBED_MARK} twice` }]);
    expect(differences(h.w.server, h.phone, h.desk)).toEqual([]);
    expect(h.phone.fetches).toBe(1);
  });

  test('a typed title that was not chosen is kept as typed, whatever it holds', async () => {
    const h = await offline();
    const captured = h.phone.engine.run('captureThought', { text: `door code ${SECRET}`, matchLimit: 0 });
    const typed = `Door: door code ${SECRET}`;
    const made = h.phone.engine.run('resolveAsNew', { thoughtId: captured.thought.id, as: { kind: 'item', topicId: h.topicId, title: typed } });
    h.phone.engine.run('scrubThought', { thoughtId: captured.thought.id });
    h.phone.engine.start();
    await h.w.converge([h.phone, h.desk]);

    // The thought was chosen and not the title, so the title is exactly what was typed, everywhere.
    expect(title(h, made.node.id)).toBe(typed);
    expect(getThought(h.w.server, captured.thought.id).text).toBe(SCRUBBED_MARK);
    expect(differences(h.w.server, h.phone, h.desk)).toEqual([]);
    for (const places of Object.values(everywhere(h, SECRET))) {
      expect(places.filter((place) => place.startsWith('thoughts.'))).toEqual([]);
      expect(places).toContain('nodes.title');
    }
    expect(h.phone.fetches).toBe(1);
  });
});

describe('a scrub of shorthand and of names that hold the text', () => {
  test('shorthand whose expansion is the text is removed everywhere, for a device that catches up later too', async () => {
    const h = await home();
    const captured = h.desk.engine.run('captureThought', { text: SECRET, matchLimit: 0 });
    h.desk.engine.run('addAlias', { term: 'zl', expansion: SECRET.toUpperCase() });
    h.desk.engine.run('createList', { title: `List of ${SECRET.toLowerCase()}` });
    h.desk.engine.run('createPeriod', { title: SECRET.toUpperCase(), startDate: '2027-06-01', endDate: '2027-06-30' });
    await h.w.converge([h.phone, h.desk]);
    expect(placesHolding(h.phone.db, SECRET)).toContain('aliases.expansion');
    // The phone is away while the desktop scrubs.
    h.phone.engine.stop();
    const targets = findScrubTargets(h.desk.db, { thoughtId: captured.thought.id });
    expect(targets.map((target) => target.kind).sort()).toEqual(['alias', 'list_title', 'list_title', 'period_title']);
    h.desk.engine.run('scrubThought', { thoughtId: captured.thought.id, also: targets.map(scrubTargetRef) });
    expect(placesHolding(h.desk.db, SECRET)).toEqual([]);
    await h.w.converge([h.desk]);
    expect(placesHolding(h.w.server, SECRET)).toEqual([]);
    expect(h.w.server.prepare('SELECT term FROM aliases').all()).toEqual([]);
    expect(h.w.server.prepare('SELECT title FROM lists WHERE title LIKE :like').all({ like: 'List of %' })).toEqual([{ title: `List of ${SCRUBBED_MARK}` }]);
    // The phone catches up from the log: its own copy loses the text and the shorthand.
    h.phone.engine.start();
    await h.w.converge([h.phone, h.desk]);
    expect(everywhere(h, SECRET)).toEqual(NOWHERE);
    expect(h.phone.db.prepare('SELECT term FROM aliases').all()).toEqual([]);
    expect(differences(h.w.server, h.phone, h.desk)).toEqual([]);
    expect([h.phone.fetches, h.desk.fetches]).toEqual([1, 1]);
  });

  test('shorthand scrubbed offline while another device wrote: the queued scrub is taken out and run again cleanly', async () => {
    const h = await home();
    const captured = h.desk.engine.run('captureThought', { text: SECRET, matchLimit: 0 });
    h.desk.engine.run('addAlias', { term: 'zl', expansion: SECRET.toLowerCase() });
    await h.w.converge([h.phone, h.desk]);
    h.phone.engine.stop();
    const targets = findScrubTargets(h.phone.db, { thoughtId: captured.thought.id });
    h.phone.engine.run('scrubThought', { thoughtId: captured.thought.id, also: targets.map(scrubTargetRef) });
    // The desktop writes first, so the phone must take its scrub out, apply that, and run the scrub again.
    h.desk.engine.run('captureThought', { text: 'something else entirely', matchLimit: 0 });
    await h.w.converge([h.desk]);
    h.phone.engine.start();
    await h.w.converge([h.phone, h.desk]);
    expect(h.phone.engine.getState()).toMatchObject({ status: 'live', pending: 0, lastError: null });
    expect(everywhere(h, SECRET)).toEqual(NOWHERE);
    expect(h.w.server.prepare('SELECT term FROM aliases').all()).toEqual([]);
    expect(h.desk.db.prepare('SELECT term FROM aliases').all()).toEqual([]);
    expect(differences(h.w.server, h.phone, h.desk)).toEqual([]);
    expect([h.phone.fetches, h.desk.fetches]).toEqual([1, 1]);
  });

  test('shorthand added offline and scrubbed before it was ever sent never leaves the device', async () => {
    const h = await home();
    h.phone.engine.stop();
    const captured = h.phone.engine.run('captureThought', { text: SECRET, matchLimit: 0 });
    h.phone.engine.run('addAlias', { term: 'zl', expansion: SECRET });
    const targets = findScrubTargets(h.phone.db, { thoughtId: captured.thought.id });
    h.phone.engine.run('scrubThought', { thoughtId: captured.thought.id, also: targets.map(scrubTargetRef) });
    h.phone.engine.start();
    await h.w.converge([h.phone, h.desk]);
    expect(results(h.phone).filter((text) => text.toLowerCase().includes(SECRET.toLowerCase()))).toEqual([]);
    expect(everywhere(h, SECRET)).toEqual(NOWHERE);
    expect(h.phone.engine.getState().lastError).toBeNull();
    expect(h.w.server.prepare('SELECT term FROM aliases').all()).toEqual([]);
    expect(differences(h.w.server, h.phone, h.desk)).toEqual([]);
    expect(h.phone.fetches).toBe(1);
  });
});

describe('emptying the trash, and what the emptying device had not seen', () => {
  const TYPED = ['renamed beans', 'bean notes', 'soak overnight', 'plant peas too', 'order poles', 'tie the poles', 'example.com/beans', 'seed catalogue', 'plant runner beans'];

  for (const order of ['the trash first', 'the additions first'] as const) {
    test(`what another device added or typed under it is kept in the Inbox (${order})`, async () => {
      const h = await home();
      const { phone, desk } = h;
      const garden = desk.engine.run('createTopic', { areaId: (desk.db.prepare(`SELECT id FROM nodes WHERE kind = 'area'`).get()?.['id'] as string) ?? '', title: 'Garden plans' });
      const captured = desk.engine.run('captureThought', { text: 'plant beans', matchLimit: 0 });
      const made = desk.engine.run('resolveAsNew', { thoughtId: captured.thought.id, as: { kind: 'item', topicId: garden.id } });
      const itemId = made.node.id;
      desk.engine.run('addStep', { itemId, title: 'buy seeds' });
      await quiet();
      phone.engine.stop();
      desk.engine.stop();
      // The phone puts the topic in the trash and empties it, having seen one item with one step.
      phone.engine.run('trashNode', { nodeId: garden.id });
      phone.engine.run('emptyTrash', { nodeIds: [garden.id] });
      // The desktop, not knowing, keeps working on it.
      desk.engine.run('renameNode', { nodeId: itemId, title: 'renamed beans' });
      desk.engine.run('editNode', { nodeId: itemId, body: 'bean notes' });
      desk.engine.run('addStep', { itemId, title: 'soak overnight' });
      desk.engine.run('createItem', { topicId: garden.id, title: 'plant peas too' });
      const second = desk.engine.run('captureThought', { text: 'order poles', matchLimit: 0 });
      desk.engine.run('resolveAsPart', { thoughtId: second.thought.id, nodeId: itemId, as: 'step', title: 'tie the poles' });
      desk.engine.run('addLink', { fromNode: itemId, toKind: 'url', toRef: 'https://example.com/beans', label: 'seed catalogue' });
      desk.engine.run('editThought', { thoughtId: captured.thought.id, text: 'plant runner beans' });
      if (order === 'the trash first') await arrive(h, phone, desk);
      else await arrive(h, desk, phone);

      expect(differences(h.w.server, phone, desk)).toEqual([]);
      expect([phone.fetches, desk.fetches]).toEqual([1, 1]);
      // What was seen in the trash is gone for real: the rows, and their text in the log.
      expect(h.w.server.prepare(`SELECT title FROM nodes WHERE kind <> 'area' AND title <> 'Network'`).all()).toEqual([]);
      expect(h.w.server.prepare('SELECT title FROM steps').all()).toEqual([]);
      for (const seen of ['Garden plans', 'buy seeds']) expect([seen, everywhere(h, seen)]).toEqual([seen, NOWHERE]);
      // Everything the desktop typed is in the Inbox, in a thought's text or its note, whichever device arrived first.
      const inbox = listInbox(h.w.server);
      const held = inbox.map((thought) => `${thought.text}\n${thought.note ?? ''}`).join('\n');
      expect(TYPED.filter((text) => !held.includes(text))).toEqual([]);
      // No note names what was erased.
      expect(held).not.toContain('Garden plans');
      expect(held).not.toContain('buy seeds');
      for (const thought of inbox) expect(thought.note).not.toBeNull();
    });
  }

  test('a device that had seen everything in the trash empties it whole', async () => {
    const h = await home();
    const { phone, desk } = h;
    const item = desk.engine.run('createItem', { topicId: h.topicId, title: 'old router' });
    desk.engine.run('addStep', { itemId: item.id, title: 'wipe it' });
    desk.engine.run('trashNode', { nodeId: item.id });
    await quiet();
    phone.engine.run('emptyTrash', { nodeIds: [item.id] });
    await h.w.converge([phone, desk]);
    expect(listInbox(h.w.server)).toEqual([]);
    expect(everywhere(h, 'old router')).toEqual(NOWHERE);
    expect(everywhere(h, 'wipe it')).toEqual(NOWHERE);
    expect(differences(h.w.server, phone, desk)).toEqual([]);
  });
});

describe('emptying the trash: privacy, notes, and what was never seen in the trash', () => {
  const PRIVATE_TYPED = ['PRIVWORD new wording', 'LINKLABEL to a hidden item', 'LISTNOTE on a private list', 'PRIV2STEP typed step title', 'PRIVNEW private new item'];

  for (const order of ['the additions first', 'the trash first'] as const) {
    test(`what is kept about private things is private, and a typed step title in a note survives (${order})`, async () => {
      const h = await home();
      const { phone, desk } = h;
      const areaId = String(desk.db.prepare(`SELECT id FROM nodes WHERE kind = 'area'`).get()?.['id']);
      const hiddenArea = desk.engine.run('createArea', { title: 'HIDDENAREA', areaKind: 'area', privacy: 'none' });
      const hiddenTopic = desk.engine.run('createTopic', { areaId: hiddenArea.id, title: 'HIDDENTOPIC' });
      const hidden = desk.engine.run('createItem', { topicId: hiddenTopic.id, title: 'HIDDENITEM' });
      const topic = desk.engine.run('createTopic', { areaId, title: 'Open topic' });
      const item = desk.engine.run('createItem', { topicId: topic.id, title: 'Open item' });
      const filed = desk.engine.run('captureThought', { text: 'PRIVFILED original', privacy: 'none', matchLimit: 0 });
      desk.engine.run('resolveAsPart', { thoughtId: filed.thought.id, nodeId: item.id, as: 'note' });
      const list = desk.engine.run('createList', { title: 'HIDDENLIST', areaId: hiddenArea.id });
      await h.w.converge([phone, desk]);
      desk.engine.stop();
      // The phone trashes the open topic; the desktop never sees it there. Then the phone empties it, offline.
      phone.engine.run('trashNode', { nodeId: topic.id });
      await h.w.converge([phone]);
      phone.engine.stop();
      phone.engine.run('emptyTrash', { nodeIds: [topic.id] });
      // The desktop, not knowing, types about private things under the open item.
      desk.engine.run('editThought', { thoughtId: filed.thought.id, text: 'PRIVWORD new wording' });
      desk.engine.run('addAttachment', { thoughtId: filed.thought.id, filename: 'PRIVFILE-scan.pdf', mime: 'application/pdf', sha256: 'a'.repeat(64), path: 'ab/PRIVPATH.pdf' });
      desk.engine.run('addLink', { fromNode: item.id, toKind: 'node', toRef: hidden.id, label: 'LINKLABEL to a hidden item' });
      desk.engine.run('addListEntry', { listId: list.id, nodeId: item.id, note: 'LISTNOTE on a private list' });
      const second = desk.engine.run('captureThought', { text: 'PRIV2 second private thought', privacy: 'none', matchLimit: 0 });
      desk.engine.run('resolveAsPart', { thoughtId: second.thought.id, nodeId: item.id, as: 'step', title: 'PRIV2STEP typed step title' });
      desk.engine.run('createItem', { topicId: topic.id, title: 'PRIVNEW private new item', privacy: 'none' });
      if (order === 'the trash first') await arrive(h, phone, desk);
      else await arrive(h, desk, phone);

      expect(differences(h.w.server, phone, desk)).toEqual([]);
      expect([phone.fetches, desk.fetches]).toEqual([1, 1]);
      // Everything typed is in the Inbox, in a thought's text or its note, in either order.
      const inbox = listInbox(h.w.server);
      const held = inbox.map((thought) => `${thought.text}\n${thought.note ?? ''}`).join('\n');
      expect(PRIVATE_TYPED.filter((text) => !held.includes(text))).toEqual([]);
      // All of it is about something private, so all of it is private: an agent reads none of it.
      expect(inbox.filter((thought) => thought.privacy !== 'none').map((thought) => thought.text)).toEqual([]);
      const agentReads = JSON.stringify(listInbox(h.w.server, { viewer: 'agent' }));
      expect(agentReads).toBe('[]');
      // What was emptied is not named anywhere, the kept notes included.
      for (const gone of ['Open topic', 'Open item']) expect([gone, everywhere(h, gone)]).toEqual([gone, NOWHERE]);
      for (const title of ['HIDDENAREA', 'HIDDENTOPIC', 'HIDDENITEM', 'HIDDENLIST']) expect(held).not.toContain(title);
      const files = h.w.server.prepare(`SELECT a.filename, a.node_id, t.status, t.privacy FROM attachments a JOIN thoughts t ON t.id = a.thought_id`).all();
      if (order === 'the additions first') {
        // The file was attached before the trash was emptied: its record moves to a private Inbox thought.
        expect(files).toEqual([{ filename: 'PRIVFILE-scan.pdf', node_id: null, status: 'inbox', privacy: 'none' }]);
      } else {
        // A file for a thought the trash already took is dropped.
        expect(files).toEqual([]);
      }
    });

    test(`no title of an emptied item stays in a note, though it was renamed unseen (${order})`, async () => {
      const h = await home();
      const { phone, desk } = h;
      const item = desk.engine.run('createItem', { topicId: h.topicId, title: 'OLDTITLE of it' });
      await h.w.converge([phone, desk]);
      desk.engine.stop();
      phone.engine.run('trashNode', { nodeId: item.id });
      await h.w.converge([phone]);
      phone.engine.stop();
      phone.engine.run('emptyTrash', { nodeIds: [item.id] });
      // The desktop, not knowing, files a thought there with a typed step, adds a step, and renames the item.
      const captured = desk.engine.run('captureThought', { text: 'a filed thought', matchLimit: 0 });
      desk.engine.run('resolveAsPart', { thoughtId: captured.thought.id, nodeId: item.id, as: 'step', title: 'STEPTEXT typed\n\nfor Home › Network' });
      desk.engine.run('addStep', { itemId: item.id, title: 'PLAINSTEP typed' });
      desk.engine.run('renameNode', { nodeId: item.id, title: 'NEWTITLE typed unseen' });
      if (order === 'the trash first') await arrive(h, phone, desk);
      else await arrive(h, desk, phone);

      expect(differences(h.w.server, phone, desk)).toEqual([]);
      expect([phone.fetches, desk.fetches]).toEqual([1, 1]);
      expect(everywhere(h, 'OLDTITLE')).toEqual(NOWHERE);
      const inbox = listInbox(h.w.server);
      expect(inbox.map((thought) => thought.text).sort()).toEqual(['NEWTITLE typed unseen', 'PLAINSTEP typed', 'a filed thought']);
      const notes = inbox.map((thought) => thought.note ?? '').join('\n');
      // Kept as typed, though it names the topic and its later line reads like an address.
      expect(notes).toContain('Typed with it: STEPTEXT typed\n\nfor Home › Network\n');
      // What was typed unseen as the new title is a thought of its own; no note names the place by it.
      expect(notes).not.toContain('NEWTITLE');
      expect(notes).not.toContain('is in the trash.');
    });

    test(`emptying everything leaves what another device trashed unseen in the trash (${order})`, async () => {
      const h = await home();
      const { phone, desk } = h;
      const item = desk.engine.run('createItem', { topicId: h.topicId, title: 'Old title' });
      const mine = phone.engine.run('createItem', { topicId: h.topicId, title: 'PHONE trash me' });
      await h.w.converge([phone, desk]);
      phone.engine.stop();
      desk.engine.stop();
      phone.engine.run('trashNode', { nodeId: mine.id });
      phone.engine.run('emptyTrash', {});
      // The desktop works on an item and then trashes it. The phone never saw it in the trash.
      desk.engine.run('renameNode', { nodeId: item.id, title: 'DESKTEXT kept title' });
      desk.engine.run('addStep', { itemId: item.id, title: 'DESKSTEP typed' });
      desk.engine.run('trashNode', { nodeId: item.id });
      if (order === 'the trash first') await arrive(h, phone, desk);
      else await arrive(h, desk, phone);

      expect(differences(h.w.server, phone, desk)).toEqual([]);
      expect([phone.fetches, desk.fetches]).toEqual([1, 1]);
      expect(everywhere(h, 'PHONE trash me')).toEqual(NOWHERE);
      expect(h.w.server.prepare(`SELECT title, trashed_at IS NOT NULL AS trashed FROM nodes WHERE id = :id`).get({ id: item.id })).toEqual({
        title: 'DESKTEXT kept title',
        trashed: 1,
      });
      expect(h.w.server.prepare(`SELECT title FROM steps`).all()).toEqual([{ title: 'DESKSTEP typed' }]);
      expect(listInbox(h.w.server)).toEqual([]);
      // Now the phone has seen it there, and emptying removes it.
      phone.engine.run('emptyTrash', {});
      await h.w.converge([phone, desk]);
      expect(everywhere(h, 'DESKTEXT')).toEqual(NOWHERE);
      expect(differences(h.w.server, phone, desk)).toEqual([]);
    });
  }
});

describe('a scrub, and a trash emptied on another device', () => {
  for (const order of ['the trash first', 'the scrub first'] as const) {
    test(`a rename to the secret that went to the Inbox is scrubbed with the place it was aimed at (${order})`, async () => {
      const h = await home();
      const { phone, desk } = h;
      const item = desk.engine.run('createItem', { topicId: h.topicId, title: 'Old title' });
      await h.w.converge([phone, desk]);
      phone.engine.stop();
      desk.engine.stop();
      // The phone captures the secret, renames an item to it, and scrubs both.
      const captured = phone.engine.run('captureThought', { text: `door code ${SECRET}`, matchLimit: 0 });
      phone.engine.run('renameNode', { nodeId: item.id, title: `Door code ${SECRET}` });
      phone.engine.run('scrubThought', { thoughtId: captured.thought.id, also: [{ kind: 'node_title', id: item.id }] });
      // The desktop trashes the item and empties the trash.
      desk.engine.run('trashNode', { nodeId: item.id });
      desk.engine.run('emptyTrash', { nodeIds: [item.id] });
      if (order === 'the trash first') await arrive(h, desk, phone);
      else await arrive(h, phone, desk);

      expect(everywhere(h, SECRET)).toEqual(NOWHERE);
      expect(differences(h.w.server, phone, desk)).toEqual([]);
      expect([phone.engine.getState().lastError, desk.engine.getState().lastError]).toEqual([null, null]);
      expect([phone.fetches, desk.fetches]).toEqual([1, 1]);
      expect(getThought(h.w.server, captured.thought.id).text).toBe(SCRUBBED_MARK);
      // The same text is stored in both orders: none of it. With the trash first, the rename's Inbox thought is left, scrubbed.
      const others = listInbox(h.w.server).filter((thought) => thought.id !== captured.thought.id);
      expect(others.map((thought) => [thought.text, thought.note])).toEqual(order === 'the trash first' ? [[SCRUBBED_MARK, SCRUBBED_MARK]] : []);
      expect(listKeptOperations(h.w.server)).toEqual([]);
    });

    test(`a scrub whose thought the trash took still erases the place chosen with it (${order})`, async () => {
      const h = await home();
      const { phone, desk } = h;
      const item = desk.engine.run('createItem', { topicId: h.topicId, title: 'Old title' });
      const captured = desk.engine.run('captureThought', { text: `door code ${SECRET}`, matchLimit: 0 });
      const copy = desk.engine.run('createItem', { topicId: h.topicId, title: `door code ${SECRET}` });
      desk.engine.run('resolveAsPart', { thoughtId: captured.thought.id, nodeId: item.id, as: 'note' });
      await h.w.converge([phone, desk]);
      phone.engine.stop();
      desk.engine.stop();
      // The phone scrubs the thought (its text also became the item's notes) and the copy in another item's title.
      phone.engine.run('scrubThought', {
        thoughtId: captured.thought.id,
        also: findScrubTargets(phone.db, { thoughtId: captured.thought.id }).map(scrubTargetRef),
      });
      expect(placesHolding(phone.db, SECRET)).toEqual([]);
      // The desktop trashes the item the thought was filed under, and empties the trash.
      desk.engine.run('trashNode', { nodeId: item.id });
      desk.engine.run('emptyTrash', { nodeIds: [item.id] });
      if (order === 'the trash first') await arrive(h, desk, phone);
      else await arrive(h, phone, desk);

      expect(everywhere(h, SECRET)).toEqual(NOWHERE);
      expect(differences(h.w.server, phone, desk)).toEqual([]);
      // The phone neither diverged nor took a snapshot, which could have brought the text back.
      expect([phone.engine.getState().lastError, desk.engine.getState().lastError]).toEqual([null, null]);
      expect([phone.fetches, desk.fetches]).toEqual([1, 1]);
      expect(title(h, copy.id)).toBe(SCRUBBED_MARK);
      expect(h.w.server.prepare('SELECT id FROM thoughts WHERE id = :id').get({ id: captured.thought.id })).toBeUndefined();
      // With the trash first nothing was left to compare the title with, so it went whole and the user is told, privately.
      expect(listInbox(h.w.server).map((thought) => [thought.text, thought.note, thought.privacy, thought.noteAbout])).toEqual(
        order === 'the trash first' ? [[ERASED_NOTICE.text, ERASED_NOTICE.note, 'none', copy.id]] : [],
      );
      expect(listInbox(h.w.server, { viewer: 'agent' })).toEqual([]);
      expect(listKeptOperations(h.w.server)).toEqual([]);
    });

    test(`a place that held more than the text: erased whole and said so only when nothing is left to compare (${order})`, async () => {
      const h = await home();
      const { phone, desk } = h;
      const item = desk.engine.run('createItem', { topicId: h.topicId, title: 'Old title' });
      const other = desk.engine.run('createItem', { topicId: h.topicId, title: 'Other item' });
      const captured = desk.engine.run('captureThought', { text: `door code ${SECRET}`, matchLimit: 0 });
      desk.engine.run('editNode', { nodeId: other.id, body: `first line\ndoor code ${SECRET}\nlast line` });
      desk.engine.run('resolveAsPart', { thoughtId: captured.thought.id, nodeId: item.id, as: 'note' });
      await h.w.converge([phone, desk]);
      phone.engine.stop();
      desk.engine.stop();
      phone.engine.run('scrubThought', { thoughtId: captured.thought.id, also: [{ kind: 'node_body', id: other.id }] });
      desk.engine.run('trashNode', { nodeId: item.id });
      desk.engine.run('emptyTrash', { nodeIds: [item.id] });
      if (order === 'the trash first') await arrive(h, desk, phone);
      else await arrive(h, phone, desk);

      expect(everywhere(h, SECRET)).toEqual(NOWHERE);
      expect(differences(h.w.server, phone, desk)).toEqual([]);
      expect([phone.fetches, desk.fetches]).toEqual([1, 1]);
      const body = h.w.server.prepare('SELECT body FROM nodes WHERE id = :id').get({ id: other.id })?.['body'];
      const notices = listInbox(h.w.server).map((thought) => [thought.text, thought.privacy, thought.noteAbout]);
      if (order === 'the trash first') {
        expect(body).toBe(SCRUBBED_MARK);
        expect(notices).toEqual([[ERASED_NOTICE.text, 'none', other.id]]);
      } else {
        expect(body).toBe(`first line\n${SCRUBBED_MARK}\nlast line`);
        expect(notices).toEqual([]);
      }
    });
  }

  test('two devices scrub the same thought and place after the trash took the thought: one notice, whole, on every copy', async () => {
    const h = await home();
    const { phone, desk } = h;
    const tablet = h.w.device('tablet', 'phone');
    tablet.engine.start();
    const item = desk.engine.run('createItem', { topicId: h.topicId, title: 'Old title' });
    const captured = desk.engine.run('captureThought', { text: `door code ${SECRET}`, matchLimit: 0 });
    const copy = desk.engine.run('createItem', { topicId: h.topicId, title: `door code ${SECRET}` });
    desk.engine.run('resolveAsPart', { thoughtId: captured.thought.id, nodeId: item.id, as: 'note' });
    await h.w.converge([phone, desk, tablet]);
    for (const device of [phone, desk, tablet]) device.engine.stop();
    for (const device of [phone, tablet]) {
      device.engine.run('scrubThought', { thoughtId: captured.thought.id, also: [{ kind: 'node_title', id: copy.id }] });
    }
    desk.engine.run('trashNode', { nodeId: item.id });
    desk.engine.run('emptyTrash', { nodeIds: [item.id] });
    const online: HubDevice[] = [];
    for (const device of [desk, phone, tablet]) {
      device.engine.start();
      online.push(device);
      await h.w.converge(online);
    }

    expect(differences(h.w.server, phone, desk, tablet)).toEqual([]);
    expect([phone.fetches, desk.fetches, tablet.fetches]).toEqual([1, 1, 1]);
    expect([everywhere(h, SECRET), placesHolding(tablet.db, SECRET)]).toEqual([NOWHERE, []]);
    expect(listInbox(h.w.server).map((thought) => [thought.text, thought.note, thought.privacy, thought.noteAbout])).toEqual([
      [ERASED_NOTICE.text, ERASED_NOTICE.note, 'none', copy.id],
    ]);
    expect(listInbox(h.w.server, { viewer: 'agent' })).toEqual([]);
  });

  test('a scrub sent after the device has seen the trash emptied erases nothing, whatever places it names', async () => {
    const h = await home();
    const { phone, desk } = h;
    const item = desk.engine.run('createItem', { topicId: h.topicId, title: 'Old title' });
    const bystander = desk.engine.run('createItem', { topicId: h.topicId, title: 'BYSTANDER title' });
    const captured = desk.engine.run('captureThought', { text: `door code ${SECRET}`, matchLimit: 0 });
    desk.engine.run('resolveAsPart', { thoughtId: captured.thought.id, nodeId: item.id, as: 'note' });
    desk.engine.run('trashNode', { nodeId: item.id });
    desk.engine.run('emptyTrash', { nodeIds: [item.id] });
    await h.w.converge([phone, desk]);
    const scrub = { thoughtId: captured.thought.id, also: [{ kind: 'node_title' as const, id: bystander.id }] };
    // On either device's own copy, and on the server without a base, as the HTTP API sends it.
    for (const device of [phone, desk]) expect(() => device.engine.run('scrubThought', scrub)).toThrow(/No thought with id/);
    expect(() => scrubThought(h.w.server, { actor: 'user' }, scrub)).toThrow(/No thought with id/);
    expect(title(h, bystander.id)).toBe('BYSTANDER title');
    expect(listInbox(h.w.server)).toEqual([]);
  });
});

describe('an agent on the desktop, and a scrub of something hidden from it since', () => {
  /** What the agent's side of the desktop is told is failing, by name and code, while the queue settles. */
  async function agentHears(scrub: boolean): Promise<{ failing: string[]; inbox: string }> {
    const h = await home();
    const { phone, desk } = h;
    const item = desk.engine.run('createItem', { topicId: h.topicId, title: `wifi ${SECRET}` });
    const copy = desk.engine.run('captureThought', { text: `wifi ${SECRET}`, matchLimit: 0 });
    const other = desk.engine.run('captureThought', { text: 'an open thought', matchLimit: 0 });
    await h.w.converge([phone, desk]);
    const posts: { kind?: string; id?: number; ok?: boolean; value?: unknown; notice?: { failing: { name: string; code: string }[] } }[] = [];
    const host = serveFacade({ engine: desk.engine, db: desk.db, viewer: 'agent', agent: 'claude', post: (message) => posts.push(message as never), clock: h.w.now });
    let next = 1;
    const call = (request: Record<string, unknown>): (typeof posts)[number] | undefined => {
      const id = next++;
      host.handle({ ...request, id });
      return posts.find((post) => post.kind === 'reply' && post.id === id);
    };
    desk.engine.stop();
    // The agent changes two things it can read, while the desktop is offline.
    expect(call({ kind: 'run', name: 'renameNode', input: { nodeId: item.id, title: 'AGENT title' } })?.ok).toBe(true);
    expect(call({ kind: 'run', name: 'editThought', input: { thoughtId: other.thought.id, text: 'AGENT wording' } })?.ok).toBe(true);
    // The phone hides both, and (in one run) scrubs them.
    phone.engine.run('editNode', { nodeId: h.topicId, privacy: 'none' });
    phone.engine.run('setThoughtPrivacy', { thoughtId: other.thought.id, privacy: 'none' });
    if (scrub) {
      phone.engine.run('scrubThought', { thoughtId: copy.thought.id, also: [{ kind: 'node_title', id: item.id }] });
      phone.engine.run('scrubThought', { thoughtId: other.thought.id });
    }
    await h.w.converge([phone]);
    posts.length = 0;
    desk.engine.start();
    await h.w.converge([phone, desk]);
    expect(differences(h.w.server, phone, desk)).toEqual([]);
    const failing = posts.flatMap((post) => (post.kind === 'change' ? (post.notice?.failing ?? []).map((failure) => `${failure.name}:${failure.code}`) : []));
    const inbox = JSON.stringify(call({ kind: 'read', name: 'listInbox' })?.value);
    host.close();
    return { failing: [...new Set(failing)].sort(), inbox };
  }

  test('it is told what it is told for a thing that is only hidden: nothing says a scrub happened', async () => {
    const hidden = await agentHears(false);
    world?.close();
    world = null;
    const scrubbed = await agentHears(true);
    expect(hidden.failing).toEqual(['editThought:not_found', 'renameNode:not_found']);
    expect(scrubbed.failing).toEqual(hidden.failing);
    expect(scrubbed.inbox).not.toContain(SECRET);
  });
});

describe('a change of level and a device whose clock is wrong', () => {
  test('a reorder made after the device saw the change applies, however slow its clock', async () => {
    const w = hubWorld();
    world = w;
    let skew = 0;
    const desk = w.device('desk', 'desktop');
    const phone = w.device('phone', 'phone', () => new Date(w.now().getTime() + skew));
    phone.engine.start();
    desk.engine.start();
    await quiet();
    const area = desk.engine.run('createArea', { title: 'Home', areaKind: 'area' });
    const first = desk.engine.run('createTopic', { areaId: area.id, title: 'First' });
    const second = desk.engine.run('createTopic', { areaId: area.id, title: 'Second' });
    const item = desk.engine.run('createItem', { topicId: first.id, title: 'Grows up' });
    await quiet();
    desk.engine.run('promoteItem', { itemId: item.id });
    await quiet();
    const order = (device: { prepare: HubDevice['db']['prepare'] }): string[] =>
      device
        .prepare(`SELECT title FROM nodes WHERE parent_id = :area ORDER BY position, id`)
        .all({ area: area.id })
        .map((row) => String(row['title']));
    expect(order(phone.db)).toEqual(['First', 'Grows up', 'Second']);
    // Ten minutes slow, the phone moves the new topic to the front; it had seen the promotion.
    skew = -10 * 60_000;
    phone.engine.run('reorderNode', { nodeId: item.id, place: { before: first.id } });
    await w.converge([phone, desk]);
    expect(order(w.server)).toEqual(['Grows up', 'First', 'Second']);
    // Ten minutes fast, it moves it back.
    skew = 10 * 60_000;
    phone.engine.run('reorderNode', { nodeId: item.id, place: { after: second.id } });
    await w.converge([phone, desk]);
    expect(order(w.server)).toEqual(['First', 'Second', 'Grows up']);
    expect(differences(w.server, phone, desk)).toEqual([]);
  });

  test('a reorder made before the device saw the change is dropped, however fast its clock', async () => {
    const w = hubWorld();
    world = w;
    const desk = w.device('desk', 'desktop');
    const phone = w.device('phone', 'phone', () => new Date(w.now().getTime() + 3 * 86_400_000));
    phone.engine.start();
    desk.engine.start();
    await quiet();
    const area = desk.engine.run('createArea', { title: 'Home', areaKind: 'area' });
    const topic = desk.engine.run('createTopic', { areaId: area.id, title: 'First' });
    const item = desk.engine.run('createItem', { topicId: topic.id, title: 'Grows up' });
    const other = desk.engine.run('createItem', { topicId: topic.id, title: 'Stays' });
    await quiet();
    phone.engine.stop();
    desk.engine.run('promoteItem', { itemId: item.id });
    await w.converge([desk]);
    const position = w.server.prepare('SELECT position FROM nodes WHERE id = :id').get({ id: item.id })?.['position'];
    // The phone still sees an item, and reorders it among the items, with a clock days ahead.
    phone.engine.run('reorderNode', { nodeId: item.id, place: { after: other.id } });
    phone.engine.start();
    await w.converge([phone, desk]);
    expect(w.server.prepare('SELECT kind, position FROM nodes WHERE id = :id').get({ id: item.id })).toEqual({ kind: 'topic', position });
    expect(differences(w.server, phone, desk)).toEqual([]);
  });

  test("a time years behind is moved up to what the device had seen; a time ahead is the server's", async () => {
    const w = hubWorld();
    world = w;
    let skew = 0;
    const desk = w.device('desk', 'desktop');
    const phone = w.device('phone', 'phone', () => new Date(w.now().getTime() + skew));
    phone.engine.start();
    desk.engine.start();
    await quiet();
    desk.engine.run('createArea', { title: 'Home', areaKind: 'area' });
    await quiet();
    const seenAt = String(w.server.prepare('SELECT at FROM sync_ops ORDER BY at DESC LIMIT 1').get()?.['at']);
    expect(latestEventSeq(w.server)).toBeGreaterThan(0);
    skew = -20 * 365 * 86_400_000;
    const old = phone.engine.run('captureThought', { text: 'from a slow clock', matchLimit: 0 }) as { thought: Thought };
    skew = 3 * 86_400_000;
    const ahead = phone.engine.run('captureThought', { text: 'from a fast clock', matchLimit: 0 }) as { thought: Thought };
    const before = w.now();
    await w.converge([phone, desk]);
    const capturedAt = (id: string): string => getThought(w.server, id).capturedAt;
    expect(capturedAt(old.thought.id)).toBe(seenAt);
    expect(capturedAt(ahead.thought.id) > before.toISOString()).toBe(true);
    expect(capturedAt(ahead.thought.id) < w.now().toISOString()).toBe(true);
    expect(differences(w.server, phone, desk)).toEqual([]);
  });
});
