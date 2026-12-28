// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { made, createWorld, type World } from '../test/world.js';
import type { Route } from '../index.js';
import { button, capture, focus, noDialog, node, openShell, panel, press, row, settle, use } from '../test/shell.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});
const active = () => document.activeElement;
const region = (name: string) => screen.getByRole('region', { name });

describe('the keyboard cursor is the row that has focus', () => {
  it('leaves no row for Space to finish after “+ Do next” takes its own button away', async () => {
    await openShell({ world });
    use(button('+ Do next', region('Keeps coming back')));
    await within(region('Today')).findByText('Sharpen the mower blade');
    await waitFor(() => expect(active()?.textContent).toBe('Keeps coming back'));
    press(' ');
    await settle();
    expect((await node(world, world.ids.items.mowerBlade)).status).toBe('open');
  });

  it.each([
    ['Do next', { name: 'next' } as const],
    ['an area’s page', { name: 'area' } as const],
    ['a period’s list', { name: 'periods' } as const],
    ['the tree', { name: 'tree' } as const],
  ])('acts on nothing on %s when focus has left the rows', async (_, at) => {
    const { ids } = world;
    const route =
      at.name === 'area'
        ? { ...at, areaId: ids.areas.garden }
        : at.name === 'tree'
          ? { ...at, areaId: ids.areas.garden, topicId: ids.topics.planting }
          : at.name === 'periods'
            ? { ...at, periodId: ids.periods.spring }
            : at;
    await openShell({ world, at: route });
    const id = at.name === 'periods' ? ids.items.tomatoSeeds : ids.items.raisedBed;
    const title = at.name === 'periods' ? 'Start tomato seeds indoors' : 'Build the raised bed';
    focus(row(title));
    // Focus is gone without the row hearing of it, as when a browser drops it from an element that is removed.
    const stop = (e: Event) => e.stopImmediatePropagation();
    window.addEventListener('focusout', stop, true);
    row(title).blur();
    window.removeEventListener('focusout', stop, true);
    expect(active()).toBe(document.body);
    for (const key of [' ', 'd', 'd', 'v', 'r', 'm', 's']) press(key);
    await settle();
    expect(await node(world, id)).toMatchObject({ status: 'open', isTrashed: false });
    expect(document.querySelector('.dlg, #detail, .workbar')).toBeNull();
  });

  it('deletes the row with the cursor, and not the item open in the panel', async () => {
    const { ids } = world;
    const { router } = await openShell({ world, selected: ids.items.hoseSplitter });
    await screen.findByText('Item settings');
    focus(row('Build the raised bed'));
    press('d');
    press('d');
    await waitFor(async () => expect((await node(world, ids.items.raisedBed)).isTrashed).toBe(true));
    expect((await node(world, ids.items.hoseSplitter)).isTrashed).toBe(false);
    expect(router.location().selected).toBe(ids.items.hoseSplitter);
  });

  it.each(['Item settings', 'Collapse navigation', null])('deletes the open item with the focus on %s', async (at) => {
    const { ids } = world;
    await openShell({ world, selected: ids.items.hoseSplitter });
    await screen.findByText('Item settings');
    if (at === null) (active() as HTMLElement).blur();
    else focus(at === 'Item settings' ? button(at) : screen.getByLabelText(at));
    press('d');
    press('d');
    await waitFor(async () => expect((await node(world, ids.items.hoseSplitter)).isTrashed).toBe(true));
  });

  it('act on the open item with the focus on nothing, and leave it alone from a row that has no answer', async () => {
    const { ids } = world;
    await openShell({ world, at: { name: 'area', areaId: ids.areas.garden }, selected: ids.items.raisedBed });
    await screen.findByText('Item settings');
    (active() as HTMLElement).blur();
    press('b');
    expect(await screen.findByRole('dialog', { name: /Before an item/ })).toBeTruthy();
    press('Escape');
    await noDialog();
    // A fact cannot be marked done, and the open task is not the one with the cursor.
    focus(row('Pruning shears are in the shed drawer'));
    press(' ');
    await settle();
    expect((await node(world, ids.items.raisedBed)).status).toBe('open');
    (active() as HTMLElement).blur();
    press(' ');
    await waitFor(async () => expect((await node(world, ids.items.raisedBed)).status).toBe('done'));
    // j goes on from the open item's row, not from the top.
    await settle();
    (active() as HTMLElement).blur();
    press('j');
    const rows = Array.from(document.querySelectorAll('#view [data-cursor]'));
    expect(rows.indexOf(active()!)).toBe(rows.indexOf(row('Build the raised bed')) + 1);
  });

  it('a and D belong to the row with the cursor, not to the open item', async () => {
    const { ids } = world;
    const { router } = await openShell({ world, selected: ids.items.compost });
    await screen.findByText('Item settings');
    focus(row('Sharpen the mower blade', 'Keeps coming back'));
    press('a');
    await settle();
    expect(router.location().selected).toBe(ids.items.compost);
    (active() as HTMLElement).blur();
    press('a');
    await waitFor(() => expect(router.location().selected).not.toBe(ids.items.compost));
    cleanup();
    await openShell({ world, selected: ids.items.hoseSplitter });
    await screen.findByText('Item settings');
    focus(row('Sharpen the mower blade', 'Keeps coming back'));
    press('D', { shiftKey: true });
    await within(region('Today')).findByText('Sharpen the mower blade');
    expect(within(region('Today')).queryByText('Buy a hose splitter')).toBeNull();
  });

  const onDoNext = async () => (await world.facade.read('getDoNext')).entries.map((entry) => entry.node.id);
  it.each([
    'an area’s page', 'the tree', 'a list', 'By type', 'Search', 'What changed', 'the Timeline',
  ])('D puts the row with the cursor on Do next and takes it off on %s, and leaves the open item alone', async (at) => {
    const { areas, topics, lists, items } = world.ids;
    const routes: Record<string, Route> = {
      'an area’s page': { name: 'area', areaId: areas.garden },
      'the tree': { name: 'tree', areaId: areas.garden, topicId: topics.toBuy },
      'a list': { name: 'lists', listId: lists.errands },
      'By type': { name: 'types', type: 'task' },
      Search: { name: 'search', query: 'hose' },
      'What changed': { name: 'changes' },
      'the Timeline': { name: 'timeline' },
    };
    const before = await onDoNext();
    await openShell({ world, at: routes[at]!, selected: items.tomatoSeeds });
    await screen.findByText('Item settings');
    if (at === 'What changed') use(within(region('Added')).getByRole('button', { name: /^Show all / }));
    const other = () =>
      Array.from(document.querySelectorAll<HTMLElement>('#view [data-cursor]')).find((one) => one.textContent.includes('Buy a hose splitter'))!;
    focus(other());
    press('D', { shiftKey: true });
    await waitFor(async () => expect(await onDoNext()).toEqual([...before, items.hoseSplitter]));
    await settle();
    expect(active()).toBe(other());
    press('D', { shiftKey: true });
    await waitFor(async () => expect(await onDoNext()).toEqual(before));
  });

  it('D acts on the open item with no row focused, and does nothing from a row that cannot be on Do next', async () => {
    const { areas, items } = world.ids;
    const before = await onDoNext();
    await openShell({ world, at: { name: 'area', areaId: areas.garden }, selected: items.tomatoSeeds });
    await screen.findByText('Item settings');
    for (const title of ['Pruning shears are in the shed drawer', 'Order compost']) {
      focus(row(title));
      press('D', { shiftKey: true });
      await settle();
      expect(await onDoNext()).toEqual(before);
    }
    (active() as HTMLElement).blur();
    press('D', { shiftKey: true });
    await waitFor(async () => expect(await onDoNext()).toEqual([...before, items.tomatoSeeds]));
  });

  it.each(['area', 'search', 'changes', 'timeline'] as const)('D says so when Do next is full, on %s', async (name) => {
    const before = await onDoNext();
    expect((await world.runtime.run('setSetting', { key: 'do_next_limit', value: before.length })).ok).toBe(true);
    const at: Route = name === 'area' ? { name, areaId: world.ids.areas.garden } : name === 'search' ? { name, query: 'hose' } : { name };
    await openShell({ world, at });
    if (name === 'changes') use(within(region('Added')).getByRole('button', { name: /^Show all / }));
    focus(Array.from(document.querySelectorAll<HTMLElement>('#view [data-cursor]')).find((one) => one.textContent.includes('Buy a hose splitter'))!);
    press('D', { shiftKey: true });
    await screen.findByText(/Do next is full\. Finish or remove one first\./);
    expect(await onDoNext()).toEqual(before);
  });

  it.each([
    ['a Timeline bar', { name: 'timeline' }, /^Build the raised bed · Mar/],
    ['a Timeline deadline', { name: 'timeline' }, /Due Tue, Mar 16.*Replace the rear tire/],
    ['a Search result', { name: 'search', query: 'raised bed' }, /Build the raised bed/],
    ['a row of What changed', { name: 'changes' }, /Order compost/],
  ] as const)('act on the open item from its own %s, and on nothing from another’s', async (_, at, name) => {
    const { router } = await openShell({ world, at });
    const own = within(document.getElementById('view')!).getAllByRole('button', { name })[0]!;
    use(own);
    await screen.findByText('Item settings');
    const { selected } = router.location();
    focus(own);
    press('r');
    const { title } = await node(world, selected!);
    expect(within(await screen.findByRole('dialog')).getByDisplayValue(title)).toBeTruthy();
    press('Escape');
    await noDialog();
    // j goes on from the open item, also with the focus in the panel.
    focus(panel());
    press('j');
    const rows = Array.from(document.querySelectorAll<HTMLElement>('#view [data-cursor]'));
    const first = rows.findIndex((one) => one.dataset.i === selected);
    expect(rows.indexOf(active() as HTMLElement)).toBe(Math.min(first + 1, rows.length - 1));
    const other = rows.find((one) => one.dataset.i !== undefined && one.dataset.i !== selected);
    if (other) {
      focus(other);
      press('d');
      press('d');
      await settle();
      expect((await node(world, selected!)).isTrashed).toBe(false);
    }
    focus(own);
    press('d');
    press('d');
    await waitFor(async () => expect((await node(world, selected!)).isTrashed).toBe(true));
  });

  it('gives the focus to the panel as it opens, so Space marks the item done and Escape closes it', async () => {
    const { ids } = world;
    const { router } = await openShell({ world });
    use(row('Build the raised bed'));
    await screen.findByText('Item settings');
    expect(active()).toBe(panel());
    expect(panel().getAttribute('aria-label')).toBe('Item details');
    press(' ');
    await waitFor(async () => expect((await node(world, ids.items.raisedBed)).status).toBe('done'));
    expect(router.location().selected).toBe(ids.items.raisedBed);
    focus(panel());
    press('Escape');
    await waitFor(() => expect(router.location().selected).toBeNull());
  });

  it('do nothing while a field is typed in', async () => {
    const { ids } = world;
    await openShell({ world, selected: ids.items.raisedBed });
    await screen.findByText('Item settings');
    focus(screen.getByLabelText('Search Atlas'));
    for (const key of ['b', ' ', 'd', 'd']) press(key);
    await settle();
    expect(document.querySelector('.dlg')).toBeNull();
    expect(await node(world, ids.items.raisedBed)).toMatchObject({ status: 'open', isTrashed: false });
  });

  it('opens the panel’s controls for the row with the cursor, also when that item is the one open', async () => {
    const { ids } = world;
    const { router } = await openShell({ world, selected: ids.items.raisedBed });
    await screen.findByText('Item settings');
    focus(row('Build the raised bed'));
    press('>');
    expect((await screen.findByRole('dialog')).textContent).toContain('Make “Build the raised bed” a topic?');
    press('Escape');
    await noDialog();
    focus(row('Replace the rear tire'));
    press('r');
    expect(within(await screen.findByRole('dialog')).getByDisplayValue('Replace the rear tire')).toBeTruthy();
    expect(router.location().selected).toBe(ids.items.rearTire);
  });
});

describe('Routines on Do next', () => {
  it('lists routines below Window open now and logs one without finishing it', async () => {
    const { id } = world.engine.run('createItem', {
      topicId: world.ids.topics.tools, title: 'Water the beds', itemType: 'routine', fields: { rhythm: 'weekly' },
    });
    world.engine.run('setDeadline', { nodeId: id, deadline: '2027-03-09' });
    await openShell({ world });
    const routines = region('Routines');
    expect(region('Slipped').nextElementSibling).toBe(screen.getByRole('heading', { name: /^Window open now/ }));
    expect(region('Window open now').nextElementSibling).toBe(screen.getByRole('heading', { name: 'Routines 2' }));
    expect(within(routines).getByText('No date set')).toBeTruthy();
    expect(within(routines).getByText('Weekly · Never done')).toBeTruthy();
    expect(row('Water the beds', 'Overdue')).toBeTruthy();
    use(button('Done', routines));
    await within(routines).findByText('Weekly · Last done Wed, Mar 10');
    expect(within(routines).getByText('Next due Wed, Mar 17')).toBeTruthy();
    expect((await node(world, id)).status).toBe('open');
  });

  it('omits the heading and card when there are no routines', async () => {
    world.engine.run('archiveNode', { nodeId: world.ids.items.oilChain });
    await openShell({ world });
    expect(screen.queryByRole('heading', { name: /Routines/ })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Routines' })).toBeNull();
  });
});

describe('a long section on Do next', () => {
  it('shows five rows, then the rest on request, each section by itself', async () => {
    for (let one = 1; one <= 6; one++) {
      world.engine.run('createItem', { topicId: world.ids.topics.tools, title: 'Chore ' + one, itemType: 'routine', fields: { rhythm: 'weekly' } });
      const { id } = world.engine.run('createItem', { topicId: world.ids.topics.toBuy, title: 'Bulb ' + one, itemType: 'task' });
      world.engine.run('setWindow', { nodeId: id, window: { kind: 'week', start: '2027-03-08' } });
    }
    await openShell({ world });
    const rows = (name: string) => region(name).querySelectorAll<HTMLElement>('[data-cursor]');
    expect(screen.getByRole('heading', { name: 'Routines 7' })).toBeTruthy();
    expect([rows('Routines').length, rows('Window open now').length]).toEqual([5, 5]);
    expect(region('Slipped').querySelector('[data-changes-fold]')).toBeNull();
    focus(rows('Window open now')[4]!);
    press('j');
    expect(active()).toBe(rows('Routines')[0]);
    use(within(region('Routines')).getByRole('button', { name: 'Show all 7', expanded: false }));
    expect([rows('Routines').length, rows('Window open now').length]).toEqual([7, 5]);
    expect(active()).toBe(rows('Routines')[5]);
    use(within(region('Routines')).getByRole('button', { name: 'Show recent', expanded: true }));
    expect(rows('Routines')).toHaveLength(5);
  });

  it('keeps a row of today’s list in sight and in focus when it is moved past the fifth', async () => {
    world.engine.run('setSetting', { key: 'do_next_limit', value: 9 });
    for (let one = 1; one <= 5; one++) {
      const { id } = world.engine.run('createItem', { topicId: world.ids.topics.toBuy, title: 'Bulb ' + one, itemType: 'task' });
      world.engine.run('addToDoNext', { nodeId: id });
    }
    await openShell({ world });
    const titles = () => Array.from(region('Today').querySelectorAll('.it .tt'), (title) => title.firstChild!.textContent);
    expect(titles()).toHaveLength(5);
    focus(row('Bulb 3', 'Today'));
    press('J', { shiftKey: true });
    await waitFor(() => expect(titles().slice(3)).toEqual(['Bulb 2', 'Bulb 4', 'Bulb 3', 'Bulb 5']));
    await waitFor(() => expect(active()).toBe(row('Bulb 3', 'Today')));
  });
});

describe('something added to a folded Today', () => {
  it('opens the rest, so it is in sight', async () => {
    world.engine.run('setSetting', { key: 'do_next_limit', value: 9 });
    for (let one = 1; one <= 4; one++) {
      const { id } = world.engine.run('createItem', { topicId: world.ids.topics.toBuy, title: 'Bulb ' + one, itemType: 'task' });
      world.engine.run('addToDoNext', { nodeId: id });
    }
    await openShell({ world });
    const count = () => region('Today').querySelectorAll('.it').length;
    // One past the fold that was there before stays folded.
    expect(count()).toBe(5);
    use(within(region('Today')).getByRole('button', { name: 'Show all 6' }));
    use(within(region('Today')).getByRole('button', { name: 'Show recent' }));
    expect(count()).toBe(5);
    await act(() => world.runtime.run('addToDoNext', { nodeId: world.ids.items.mowerBlade }));
    await waitFor(() => expect(row('Sharpen the mower blade', 'Today')).toBeTruthy());
    expect(count()).toBe(7);
  });
});

describe('Space marks the row done', () => {
  it('after j, without opening it, and Enter is left to open it', async () => {
    const { router } = await openShell({ world });
    press('j');
    expect(active()).toBe(row('Build the raised bed'));
    expect(press('Enter')).toBe(true);
    expect(press(' ')).toBe(false);
    await waitFor(async () => expect((await node(world, world.ids.items.raisedBed)).status).toBe('done'));
    expect(router.location().selected).toBeNull();
    press('o');
    expect(router.location().selected).toBe(world.ids.items.rearTire);
  });

  it('does nothing on a row that cannot be done, and is left to a real button', async () => {
    const { ids } = world;
    const { router } = await openShell({ world, at: { name: 'area', areaId: ids.areas.garden } });
    focus(row('Pruning shears are in the shed drawer'));
    expect(press(' ')).toBe(false);
    expect(router.location().selected).toBeNull();
    focus(button('Select'));
    expect(press(' ')).toBe(true);
    focus(screen.getByLabelText('Finish Build the raised bed'));
    expect(press(' ')).toBe(true);
  });

  it('is offered on Do next for whatever can be done: a project, and a routine once a day', async () => {
    const { ids, runtime } = world;
    made(await runtime.run('setWindow', { nodeId: ids.items.oilChain, window: { kind: 'week', start: '2027-03-08' } }));
    // The seed logged it today; on the next day it is due again.
    world.now = new Date('2027-03-11T15:00:00.000Z');
    await openShell({ world });
    const open = region('Window open now');
    expect(await within(open).findByLabelText('Log Oil the chain')).toBeTruthy();
    expect(within(open).getByLabelText('Finish Spring planting')).toBeTruthy();
    focus(row('Oil the chain', 'Window open now'));
    press(' ');
    await within(open).findByText('Done today');
    expect(await node(world, ids.items.oilChain)).toMatchObject({ status: 'open' });
    expect(within(open).queryByLabelText('Log Oil the chain')).toBeNull();
  });
});

describe('focus after an action takes away what had it', () => {
  it('goes to the next row, then to the one before when it was the last, then to the heading', async () => {
    await openShell({ world });
    use(screen.getByLabelText('Finish Build the raised bed'));
    await waitFor(() => expect(active()).toBe(row('Replace the rear tire')));
    // Finished last, the row before it takes focus.
    await world.runtime.run('addToDoNext', { nodeId: world.ids.items.tomatoSeeds });
    await waitFor(() => row('Start tomato seeds indoors', 'Today'));
    use(screen.getByLabelText('Remove Start tomato seeds indoors from Do next'));
    await waitFor(() => expect(active()).toBe(row('Replace the rear tire')));
    press(' ');
    await waitFor(() => expect(active()?.textContent).toBe('Today'));
  });

  it('goes to the next row when the panel archives the row it was opened from', async () => {
    await openShell({ world });
    use(row('Build the raised bed'));
    use(await screen.findByText('Item settings'));
    use(button('Archive', panel()));
    await waitFor(() => expect(document.getElementById('detail')).toBeNull());
    await waitFor(() => expect(active()).toBe(row('Replace the rear tire')));
  });

  it('stays in the panel when one of its controls goes', async () => {
    await openShell({ world, selected: world.ids.items.rearTire });
    use(await screen.findByLabelText('Clear deadline'));
    await waitFor(() => expect(active()).toBe(screen.getByLabelText('Deadline')));
  });

  it('goes to the question in capture’s “Do it again?” step', async () => {
    await openShell({ world });
    const dialog = await capture('Order compost');
    use(button('Same', dialog));
    await screen.findByText('Do it again?');
    await waitFor(() => expect(active()?.textContent).toBe('Do it again'));
  });

  it('follows the row into a selection and back', async () => {
    await openShell({ world, at: { name: 'area', areaId: world.ids.areas.garden } });
    focus(row('Build the raised bed'));
    press('v');
    await waitFor(() => expect(active()?.getAttribute('type')).toBe('checkbox'));
    expect(active()?.closest('label')?.textContent).toContain('Build the raised bed');
    expect(screen.getByText('1 selected')).toBeTruthy();
  });

  it('is left alone when somewhere else was pressed first', async () => {
    await openShell({ world });
    focus(row('Build the raised bed'));
    (active() as HTMLElement).blur();
    document.querySelector('#view h1')!.dispatchEvent(new Event('pointerup', { bubbles: true }));
    await world.runtime.run('trashNode', { nodeId: world.ids.items.raisedBed });
    await waitFor(() => expect(screen.queryByLabelText('Finish Build the raised bed')).toBeNull());
    await settle();
    expect(active()).toBe(document.body);
  });
});

describe('what a row costs', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is no read of its own, for a routine as for any other row: its node says when it was last done', async () => {
    const { ids } = world;
    const asked = vi.spyOn(world.runtime.reads, 'subscribe');
    await openShell({ world, at: { name: 'tree', areaId: ids.areas.bike, topicId: ids.topics.maintenance } });
    await within(document.getElementById('view')!).findByText('Done today');
    const reads = asked.mock.calls.map(([name, input]) => [name, input] as const);
    expect(reads.filter(([name]) => name === 'getNode')).toEqual([]);
    expect(reads.filter(([name]) => name === 'listByType')).toEqual([]);
  });

  it('is no style to work out for j and k, which pass over a closed fold', async () => {
    const { ids, runtime } = world;
    made(await runtime.run('archiveList', { listId: ids.lists.waiting }));
    await openShell({ world, at: { name: 'lists' } });
    const styled = vi.spyOn(window, 'getComputedStyle');
    press('j');
    expect(active()?.textContent).toContain('Weekend errands');
    press('j');
    // The archived list's row is in the closed fold between the two.
    expect(active()?.closest('details')).toBeNull();
    expect(active()?.closest('.it')).toBeTruthy();
    press('k');
    expect(active()?.textContent).toContain('Weekend errands');
    expect(styled).not.toHaveBeenCalled();
  });
});
