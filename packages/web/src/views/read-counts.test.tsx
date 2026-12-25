// @vitest-environment jsdom
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderView } from '../test/render.js';
import { createWorld, made, TODAY, type World } from '../test/world.js';
import { useAreaPage } from './areas.js';
import { useByTypeView } from './by-type.js';
import { useInboxView } from './thoughts.js';

/**
 * How many reads a screen sends. The Inbox once sent one `findMatches` for
 * each thought, and an area page one `getNode` for each routine; each is one
 * read now, however many thoughts or routines there are.
 */

let world: World;
/** The name of every read the copy was asked for, in order. */
let asked: string[];
beforeEach(() => {
  world = createWorld();
  asked = [];
  world.channel.serve((request) => {
    const message = request as { kind?: string; name?: string };
    if (message.kind === 'read' && message.name !== undefined) asked.push(message.name);
    world.host.handle(request);
  });
});
afterEach(() => {
  cleanup();
  world.close();
});

const count = (name: string): number => asked.filter((one) => one === name).length;

describe('the Inbox', () => {
  const texts = [
    'start tomato seeds',
    'true the rear wheel',
    'oil the chain again',
    'order a seed catalog',
    'nothing like any of it xyzzy',
    'replace the brake pads soon',
    'start the tomato seeds indoors',
    'the of and',
    'buy a hose spliter',
  ];

  it("sends one read for every thought's closest match, and shows what one findMatches for each thought gives", async () => {
    const { runtime, facade } = world;
    for (const text of texts) made(await runtime.run('captureThought', { text, matchLimit: 0 }));
    asked.length = 0;

    const view = await renderView(runtime, () => useInboxView());
    expect(view.data.count).toBe(texts.length + 3);
    expect(count('listInbox')).toBe(1);
    expect(count('findInboxMatches')).toBe(1);
    expect(count('findMatches')).toBe(0);

    // What the row shows of the match, against the read the Inbox sent for each thought before.
    const shown = view.data.thoughts.map((thought) => [thought.id, thought.closest?.row.id ?? null, thought.closest?.reason ?? null, thought.closest?.score ?? null, thought.closest?.done ?? null, thought.closest?.archived ?? null]);
    const each = [];
    for (const thought of view.data.thoughts) {
      const best = (await facade.read('findMatches', { thoughtId: thought.id, limit: 1 }))[0];
      each.push([thought.id, best?.node.id ?? null, best?.reason ?? null, best?.score ?? null, best?.done ?? null, best?.archived ?? null]);
    }
    expect(shown).toEqual(each);
    expect(shown.filter((row) => row[1] !== null).length).toBeGreaterThan(4);
    expect(shown.filter((row) => row[1] === null).length).toBeGreaterThan(1);
  });

  it('reads the matches again when a thought, a node, or a shorthand changes', async () => {
    const { runtime, ids } = world;
    const view = await renderView(runtime, () => useInboxView());
    const closestOf = (text: string) => view.data.thoughts.find((thought) => thought.text === text)?.closest?.row.id ?? null;

    await view.act(() => runtime.run('captureThought', { text: 'oil the chain', matchLimit: 0 }));
    await view.until((data) => data.count === 4);
    expect(closestOf('oil the chain')).toBe(ids.items.oilChain);

    // A renamed node: the thought that matched it no longer does.
    await view.act(() => runtime.run('renameNode', { nodeId: ids.items.oilChain, title: 'Wax the drivetrain' }));
    await view.until(() => closestOf('oil the chain') !== ids.items.oilChain);

    // A shorthand: a thought that matched nothing now does.
    await view.act(() => runtime.run('captureThought', { text: 'zzdt', matchLimit: 0 }));
    await view.until((data) => data.count === 5);
    expect(closestOf('zzdt')).toBeNull();
    await view.act(() => runtime.run('addAlias', { term: 'zzdt', expansion: 'drivetrain' }));
    await view.until(() => closestOf('zzdt') === ids.items.oilChain);
  });
});

describe('an area page with routines', () => {
  it('sends no read for a routine: the date it was last done comes with the tree, and changes when it is logged', async () => {
    const { runtime, ids } = world;
    const routines: string[] = [];
    for (let i = 0; i < 8; i++) routines.push(made(await runtime.run('createItem', { topicId: ids.topics.maintenance, title: `Check ${i}`, itemType: 'routine' })).id);
    made(await runtime.run('logRoutine', { itemId: routines[0]!, doneAt: '2027-03-03T09:00:00.000Z' }));
    asked.length = 0;

    const view = await renderView(runtime, () => useAreaPage(ids.areas.bike));
    expect(view.data.routines).toHaveLength(9);
    expect(count('getNode')).toBe(0);
    expect(count('getAreaTree')).toBe(1);
    const state = (id: string) => view.data.routines.find((row) => row.id === id)?.routine;
    // Every routine has its state with the first data: none waits for a read of its own.
    expect(view.data.routines.every((row) => row.routine !== null)).toBe(true);
    expect(state(routines[0]!)).toMatchObject({ doneToday: false, lastDone: { day: { date: '2027-03-03' } } });
    expect(state(routines[1]!)).toEqual({ lastDone: null, doneToday: false });
    expect(state(ids.items.oilChain)).toMatchObject({ doneToday: true, lastDone: { day: { date: TODAY } } });

    await view.act((actions) => actions.logRoutine(routines[1]!));
    await view.until(() => state(routines[1]!)?.doneToday === true);
    expect(state(routines[1]!)?.lastDone?.day.date).toBe(TODAY);
    expect(count('getNode')).toBe(0);
  });

  it('By type lists routines with when each was last done, with no read for a routine', async () => {
    const { runtime, ids } = world;
    asked.length = 0;
    const view = await renderView(runtime, () => useByTypeView('routine'));
    expect(view.data.rows.map((row) => [row.id, row.routine?.doneToday])).toEqual([[ids.items.oilChain, true]]);
    expect(count('getNode')).toBe(0);
  });
});
