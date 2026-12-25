// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { made, createWorld, type World } from '../test/world.js';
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

  it('deletes the open item from inside the panel, and nothing from outside both', async () => {
    const { ids } = world;
    await openShell({ world, selected: ids.items.hoseSplitter });
    await screen.findByText('Item settings');
    focus(screen.getByLabelText('Collapse navigation'));
    press('d');
    press('d');
    await settle();
    expect((await node(world, ids.items.hoseSplitter)).isTrashed).toBe(false);
    focus(button('Item settings'));
    press('d');
    press('d');
    await waitFor(async () => expect((await node(world, ids.items.hoseSplitter)).isTrashed).toBe(true));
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
    focus(row('Oil the chain'));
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
