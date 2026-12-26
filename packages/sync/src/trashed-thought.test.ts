import { getNode, getThought, listDropped, listInbox, listTrashedThoughts, ulid, type AtlasDb } from '@atlas/core';
import { afterEach, describe, expect, test } from 'vitest';
import { closeAll, device, type TestDevice } from './test/harness.js';
import { TestServer, settle, syncedState } from './test/server.js';

/**
 * R5, where one device files a thought and the other puts it in the trash:
 * the filing stands whichever reaches the server first, since emptying the
 * trash deletes. Made-up data throughout.
 */

let server: TestServer;
let devices: TestDevice[] = [];

afterEach(() => closeAll(server, devices));

const FIRST_LINE = 'ask the chandler about rope';
const TEXT = `${FIRST_LINE}\nand whether the REMAINDER is in stock`;

interface World {
  readonly laptop: TestDevice;
  readonly phone: TestDevice;
  readonly topic: string;
  readonly item: string;
  readonly done: string;
  readonly thought: string;
  readonly captureOp: string;
}

async function world(): Promise<World> {
  server = new TestServer();
  const laptop = device(server, 'laptop', { kind: 'desktop' });
  const phone = device(server, 'phone');
  devices = [laptop, phone];
  for (const d of devices) {
    d.engine.start();
    await settle(d.transport);
  }
  const area = laptop.engine.run('createArea', { title: 'Boat', areaKind: 'asset' }).id;
  const topic = laptop.engine.run('createTopic', { areaId: area, title: 'Upkeep' }).id;
  const item = laptop.engine.run('createItem', { topicId: topic, title: 'Varnish refresh' }).id;
  const done = laptop.engine.run('createItem', { topicId: topic, title: 'Scrub the hull' }).id;
  laptop.engine.run('markDone', { nodeId: done });
  const captureOp = ulid(server.now());
  const thought = laptop.engine.run('captureThought', { text: TEXT, matchLimit: 0 }, { opId: captureOp }).thought.id;
  await settle(laptop.transport, phone.transport);
  return { laptop, phone, topic, item, done, thought, captureOp };
}

/** Lets each device sync alone, in this order, and then both until nothing is left. */
async function sync(...order: TestDevice[]): Promise<void> {
  for (const d of order) await settle(d.transport);
  await settle(...order.map((d) => d.transport));
}

type File = (d: TestDevice, w: World) => void;
type Filed = (db: AtlasDb, w: World) => void;

const FILINGS: Readonly<Record<string, { readonly file: File; readonly filed: Filed }>> = {
  same: {
    file: (d, w) => void d.engine.run('resolveAsSame', { thoughtId: w.thought, nodeId: w.item }),
    filed: (db, w) => {
      expect(getThought(db, w.thought)).toMatchObject({ resolution: 'same', nodeId: w.item });
      expect(getNode(db, w.item).node.repeatCount).toBe(1);
    },
  },
  part: {
    file: (d, w) => void d.engine.run('resolveAsPart', { thoughtId: w.thought, nodeId: w.item, as: 'note' }),
    filed: (db, w) => {
      expect(getThought(db, w.thought)).toMatchObject({ resolution: 'part', nodeId: w.item });
      expect(getNode(db, w.item).node.body).toBe(TEXT);
    },
  },
  related: {
    file: (d, w) => void d.engine.run('resolveAsRelated', { thoughtId: w.thought, relatedNodeId: w.item }),
    filed: (db, w) => {
      const [made] = getNode(db, w.item).links.outgoing;
      expect(made?.target?.title).toBe(FIRST_LINE);
      expect(getThought(db, w.thought)).toMatchObject({ resolution: 'related', nodeId: made?.target?.id });
    },
  },
  new: {
    file: (d, w) => void d.engine.run('resolveAsNew', { thoughtId: w.thought, as: { kind: 'item', topicId: w.topic } }),
    filed: (db, w) => {
      const made = getNode(db, w.topic).children.filter((node) => node.title === FIRST_LINE);
      expect(made).toHaveLength(1);
      expect(getThought(db, w.thought)).toMatchObject({ resolution: 'new', nodeId: made[0]?.id });
    },
  },
  'do again': {
    file: (d, w) => void d.engine.run('doAgain', { nodeId: w.done, thoughtId: w.thought }),
    filed: (db, w) => {
      const made = getNode(db, w.topic).children.filter((node) => node.title === 'Scrub the hull' && node.status === 'open');
      expect(made).toHaveLength(1);
      expect(getThought(db, w.thought)).toMatchObject({ resolution: 'new', nodeId: made[0]?.id });
    },
  },
};

const TRASHINGS: Readonly<Record<string, File>> = {
  'moved to the trash': (d, w) => void d.engine.run('trashThought', { thoughtId: w.thought }),
  'its capture undone': (d, w) => void d.engine.run('undoOperation', { opId: w.captureOp }),
};

function dropped(d: TestDevice): string[] {
  return listDropped(d.db, { from: '2026-03-01', to: '2026-03-31' }, { now: server.now() }).map((row) => row.operation);
}

function expectFiled(w: World, filed: Filed): void {
  for (const db of [server.db, w.laptop.db, w.phone.db]) {
    expect(getThought(db, w.thought)).toMatchObject({ status: 'resolved', text: TEXT });
    expect(listTrashedThoughts(db)).toEqual([]);
    expect(listInbox(db)).toEqual([]);
    filed(db, w);
    expect(syncedState(db)).toEqual(syncedState(server.db));
  }
}

describe.each(Object.entries(TRASHINGS))('a thought filed on one device and %s on the other', (_how, trash) => {
  describe.each(Object.entries(FILINGS))('filed as %s', (_kind, { file, filed }) => {
    test.each(['the trashing first', 'the filing first'])('%s: it is filed, and emptying the trash loses none of it', async (order) => {
      const w = await world();
      w.phone.engine.stop();
      w.laptop.engine.stop();
      trash(w.phone, w);
      file(w.laptop, w);
      const [first, second] = order === 'the trashing first' ? [w.phone, w.laptop] : [w.laptop, w.phone];
      first.engine.start();
      await settle(first.transport);
      second.engine.start();
      await sync(second, first);
      expectFiled(w, filed);
      expect(dropped(w.laptop)).toEqual([]);

      for (const d of [w.phone, w.laptop]) {
        d.engine.run('emptyTrash', {});
        await sync(w.phone, w.laptop);
      }
      expectFiled(w, filed);
    });
  });
});

describe('what else can meet a trashed thought', () => {
  test('until the server answers, the device goes on showing the thought filed', async () => {
    const w = await world();
    w.laptop.engine.stop();
    w.phone.engine.run('trashThought', { thoughtId: w.thought });
    await settle(w.phone.transport);
    FILINGS['same']?.file(w.laptop, w);
    // The trashing arrives before the filing has been answered, and the queue runs again on top of it.
    w.laptop.engine.start();
    const link = w.laptop.transport.current;
    link?.open();
    for (let n = 0; n < 50 && w.laptop.pending() > 0; n++) {
      expect(getThought(w.laptop.db, w.thought).status).toBe('resolved');
      link?.deliverToServer(1);
      link?.deliverToClient(1);
      await Promise.resolve();
    }
    await sync(w.laptop, w.phone);
    expect(getThought(w.laptop.db, w.thought).status).toBe('resolved');
  });

  test('two different filings: the first still stands', async () => {
    const w = await world();
    w.laptop.engine.stop();
    w.phone.engine.run('resolveAsPart', { thoughtId: w.thought, nodeId: w.item, as: 'note' });
    await settle(w.phone.transport);
    w.laptop.engine.run('resolveAsSame', { thoughtId: w.thought, nodeId: w.done });
    w.laptop.engine.start();
    await sync(w.laptop, w.phone);
    expect(getThought(server.db, w.thought)).toMatchObject({ resolution: 'part', nodeId: w.item });
    expect(getNode(server.db, w.done).node.repeatCount).toBe(0);
  });

  test('a filing whose place is gone brings the thought back to the Inbox with a note', async () => {
    const w = await world();
    w.laptop.engine.stop();
    w.phone.engine.run('trashThought', { thoughtId: w.thought });
    w.phone.engine.run('trashNode', { nodeId: w.item });
    await settle(w.phone.transport);
    w.laptop.engine.run('resolveAsPart', { thoughtId: w.thought, nodeId: w.item, as: 'note' });
    w.laptop.engine.start();
    await sync(w.laptop, w.phone);
    for (const db of [server.db, w.laptop.db, w.phone.db]) {
      expect(getThought(db, w.thought)).toMatchObject({
        status: 'inbox',
        text: TEXT,
        note: 'Part of Boat › Upkeep › Varnish refresh, as a note.\nIt is in the trash.',
      });
      expect(listTrashedThoughts(db)).toEqual([]);
    }
  });

  test('already emptied from the trash: the thought is gone, and only a title typed with the filing is kept', async () => {
    const w = await world();
    w.laptop.engine.stop();
    const other = w.phone.engine.run('captureThought', { text: 'mend the REMNANT sail', matchLimit: 0 }).thought.id;
    await settle(w.phone.transport);
    w.laptop.engine.start();
    await sync(w.laptop, w.phone);
    w.laptop.engine.stop();
    for (const thoughtId of [w.thought, other]) w.phone.engine.run('trashThought', { thoughtId });
    await settle(w.phone.transport);
    w.phone.engine.run('emptyTrash', {});
    await settle(w.phone.transport);
    w.laptop.engine.run('resolveAsNew', { thoughtId: w.thought, as: { kind: 'item', topicId: w.topic } });
    w.laptop.engine.run('resolveAsNew', { thoughtId: other, as: { kind: 'item', topicId: w.topic, title: 'TYPED title' } });
    w.laptop.engine.start();
    await sync(w.laptop, w.phone);
    for (const db of [server.db, w.laptop.db, w.phone.db]) {
      expect(listInbox(db).map((thought) => thought.text)).toEqual(['TYPED title']);
      expect(getNode(db, w.topic).children.map((node) => node.title).sort()).toEqual(['Scrub the hull', 'Varnish refresh']);
      expect(JSON.stringify(syncedState(db))).not.toMatch(/REMAINDER|REMNANT/);
    }
    // The device that filed them says so for the one that is wholly lost.
    expect(dropped(w.laptop)).toEqual(['resolveAsNew']);
  });
});
