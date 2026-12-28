// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Route } from '../index.js';
import { asPhone } from '../test/phone.js';
import { createWorld, type World } from '../test/world.js';
import { button, capture, noDialog, node, openShell, panel, press, row, settle, type, use } from '../test/shell.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});

it('says each destination’s count in its name', async () => {
  await openShell({ world });
  const nav = within(screen.getByRole('navigation', { name: 'Screens' }));
  expect(nav.getByRole('link', { name: 'Do next 2 of 5' })).toBeTruthy();
  expect(nav.getByRole('link', { name: 'Inbox 3' })).toBeTruthy();
  expect(nav.getByRole('link', { name: 'Timeline' })).toBeTruthy();
});

it('says whether search is open, and leaving it returns to the last screen with its panel', async () => {
  const { ids } = world;
  const { router } = await openShell({ world, at: { name: 'area', areaId: ids.areas.bike } });
  act(() => router.navigate({ name: 'area', areaId: ids.areas.garden }));
  await screen.findByRole('heading', { name: 'Garden' });
  const toggle = screen.getByLabelText('Toggle search');
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
  // Opening an item does not clear what is typed.
  type('Search Atlas', 'apple');
  act(() => router.select(ids.items.raisedBed));
  expect(screen.getByLabelText<HTMLInputElement>('Search Atlas').value).toBe('apple');
  fireEvent.submit(screen.getByRole('search'));
  await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('true'));
  fireEvent.click(toggle);
  expect(router.location()).toEqual({ route: { name: 'area', areaId: ids.areas.garden }, selected: ids.items.raisedBed });
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
});

it('opens the thought panel for a thought’s id in the address', async () => {
  await openShell({ world, selected: world.ids.thoughts.bikeBell });
  expect(await screen.findByRole('region', { name: 'Inbox thought' })).toBeTruthy();
  expect(panel().textContent).toContain('new bell for the bike');
  expect(screen.queryByText(/Couldn’t load/)).toBeNull();
});

it('holds the eight that came back most, five until the rest is asked for', async () => {
  for (let one = 0; one < 9; one++) {
    const { id } = world.engine.run('createItem', { topicId: world.ids.topics.toBuy, title: 'Seed packet ' + one, itemType: 'task' });
    for (let time = 0; time < 5; time++) {
      const { thought } = world.engine.run('captureThought', { text: 'seed packet' });
      world.engine.run('resolveAsSame', { thoughtId: thought.id, nodeId: id });
    }
  }
  await openShell({ world });
  const returning = screen.getByRole('region', { name: 'Keeps coming back' });
  expect(returning.querySelectorAll('.it')).toHaveLength(5);
  fireEvent.click(button('Show all 8', returning));
  expect(returning.querySelectorAll('.it')).toHaveLength(8);
});

it('has a routine’s controls and the routine offer in the panel', async () => {
  const { ids } = world;
  let last = ids.items.compost;
  for (let time = 0; time < 3; time++) {
    last = world.engine.run('doAgain', { nodeId: last }).node.id;
    world.engine.run('markDone', { nodeId: last });
  }
  const candidate = (await world.facade.read('getWarnings')).routineCandidates[0]?.node.id;
  expect(candidate).toBeTruthy();
  const { router } = await openShell({ world, selected: candidate });
  await within(await screen.findByRole('region', { name: 'Item details' })).findByText('Done three times');
  expect(within(document.getElementById('view')!).getByText('Done three times')).toBeTruthy();
  fireEvent.click(button('Make routine', panel()));
  await within(panel()).findByText('Rhythm');
  act(() => router.select(ids.items.oilChain));
  await within(await screen.findByRole('region', { name: 'Item details' })).findByText('Done today');
  expect(within(panel()).getByText('Weekly')).toBeTruthy();
});

describe('on a phone', () => {
  let phone: ReturnType<typeof asPhone>;
  beforeEach(() => {
    phone = asPhone();
  });
  afterEach(() => phone.restore());
  const inert = (selector: string) => document.querySelector(selector)!.closest('[inert]') !== null;

  it.each<[string, () => Route, string | RegExp]>([
    ['Do next', () => ({ name: 'next' }), 'Build the raised bed'],
    ['the timeline as a list', () => ({ name: 'timeline' }), /^Slipped$/],
    ['the Inbox', () => ({ name: 'inbox' }), 'new bell for the bike'],
    ['all areas', () => ({ name: 'areas' }), 'The back yard beds and what grows in them.'],
    ['an area', () => ({ name: 'area', areaId: world.ids.areas.garden }), 'Build the raised bed'],
    ['the tree, one column at a time', () => ({ name: 'tree', areaId: world.ids.areas.garden, topicId: world.ids.topics.planting }), 'Build the raised bed'],
    ['the lists', () => ({ name: 'lists' }), 'Weekend errands'],
    ['a list', () => ({ name: 'lists', listId: world.ids.lists.errands }), 'Buy a hose splitter'],
    ['people', () => ({ name: 'people', personId: world.ids.items.maria }), 'Open'],
    ['the periods', () => ({ name: 'periods' }), 'Spring 2027'],
    ['a period', () => ({ name: 'periods', periodId: world.ids.periods.spring }), 'Start tomato seeds indoors'],
    ['by type', () => ({ name: 'types', type: 'task' }), 'Build the raised bed'],
    ['search', () => ({ name: 'search', query: 'tomato' }), 'Start tomato seeds indoors'],
    ['what changed', () => ({ name: 'changes' }), 'What changed'],
    ['the trash', () => ({ name: 'trash' }), 'Old seed catalog order'],
    ['settings', () => ({ name: 'settings' }), 'Do next limit'],
  ])('shows %s, and an item over it as a sheet', async (_, at, text) => {
    const { router } = await openShell({ world, at: at() });
    expect((await within(document.getElementById('view')!).findAllByText(text)).length).toBeGreaterThan(0);
    // The secret for agents is the desktop's, and the tree has room for one column.
    expect(screen.queryByText('Copy local secret')).toBeNull();
    expect(document.querySelectorAll('.col:not([hidden])').length).toBeLessThan(2);
    act(() => router.select(world.ids.items.raisedBed));
    await waitFor(() => expect(document.getElementById('detail')?.getAttribute('role')).toBe('dialog'));
    await within(panel()).findByText('Item settings');
    expect(inert('#view')).toBe(true);
  });

  it('opens an item as a sheet over an inert page, and gives focus back to its row', async () => {
    const { router } = await openShell({ world });
    use(row('Build the raised bed'));
    const sheet = await screen.findByRole('dialog', { name: 'Item details' });
    await within(sheet).findByText('Item settings');
    expect(sheet.contains(document.activeElement)).toBe(true);
    expect([inert('#view'), inert('.top'), inert('.dock'), inert('#detail'), inert('.shade')]).toEqual([true, true, true, false, false]);
    // Shift+Tab from the sheet itself, which has the focus first, stays inside.
    expect(document.activeElement).toBe(sheet);
    press('Tab', { shiftKey: true });
    expect(document.activeElement).not.toBe(sheet);
    expect(sheet.contains(document.activeElement)).toBe(true);
    // A dialog over the sheet makes the sheet inert too, and hands it back.
    fireEvent.click(within(sheet).getByText('Add link'));
    await screen.findByRole('dialog', { name: 'Add link' });
    expect(inert('#detail')).toBe(true);
    press('Escape');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add link' })).toBeNull());
    expect([inert('#detail'), inert('#view')]).toEqual([false, true]);
    fireEvent.click(document.querySelector('.shade')!);
    expect(router.location().selected).toBeNull();
    await waitFor(() => expect(document.querySelector('[inert]')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(row('Build the raised bed')));
  });

  it('opens the menu over an inert page, and lets go when the screen widens', async () => {
    await openShell({ world });
    use(screen.getByLabelText('Navigation', { selector: 'button' }));
    expect(screen.getByRole('dialog', { name: 'Navigation' }).contains(document.activeElement)).toBe(true);
    expect([inert('main'), inert('#sidebar')]).toEqual([true, false]);
    act(() => phone.turn(false));
    await waitFor(() => expect(document.querySelector('[inert]')).toBeNull());
  });

  it('places a thought and shows it as a sheet that takes focus', async () => {
    const { router } = await openShell({ world });
    const dialog = await capture('Sketch oak trees');
    fireEvent.click(button('Place as new', dialog));
    const sheet = await screen.findByRole('dialog', { name: 'Item details' });
    await within(sheet).findByRole('heading', { name: 'Sketch oak trees' });
    expect(router.location().route.name).toBe('next');
    expect(sheet.contains(document.activeElement)).toBe(true);
    press('Escape');
    await noDialog();
  });

  it('keeps focus in the sheet, and off the page behind it, when a control in it goes', async () => {
    await openShell({ world, selected: world.ids.items.rearTire });
    use(await screen.findByLabelText('Clear deadline'));
    const sheet = panel();
    expect(sheet.getAttribute('role')).toBe('dialog');
    await waitFor(async () => expect((await node(world, world.ids.items.rearTire)).deadline).toBeNull());
    await settle();
    expect(sheet.contains(document.activeElement)).toBe(true);
  });
});
