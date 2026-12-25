// @vitest-environment jsdom
import { cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { button, openShell, type } from '../test/shell.js';
import { createWorld, type World } from '../test/world.js';
import { enter, click, fill } from './screen-fixture.js';
import Lists from './Lists.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});

it.each([
  ['Open', 'Build the raised bed', 'No-knead loaf'],
  ['Kept', 'No-knead loaf', 'Build the raised bed'],
])('creates a list by the %s state', async (state, included, excluded) => {
  await enter(world, { name: 'lists' }, <Lists />);
  click('New list');
  fill('Name', `My ${state} items`);
  click('State');
  fireEvent.click(screen.getByRole('radio', { name: state }));
  click('Create list');
  await screen.findByRole('heading', { name: `My ${state} items` });
  expect(screen.getByText(included)).toBeTruthy();
  expect(screen.queryByText(excluded)).toBeNull();
});

it('makes a list by period: the typed name is kept, a period must be chosen, and the list holds what the period holds', async () => {
  const { router } = await openShell({ world, at: { name: 'lists' } });
  click('New list');
  type('Name', 'Spring jobs');
  click('Period');
  const dialog = within(screen.getByRole('dialog'));
  expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('Spring jobs');
  expect(screen.getByLabelText('Name').closest('[hidden]')).toBeNull();
  expect(dialog.queryByText(/Not available yet/)).toBeNull();
  expect(dialog.queryByText('View list')).toBeNull();
  // The periods are choices like a person, a type, or a state; nothing is made until one is chosen.
  expect(dialog.getAllByRole('radio').map((radio) => radio.closest('label')?.textContent)).toEqual(['Spring 2027', 'Summer 2027']);
  expect(button('Create list').disabled).toBe(true);
  const spring = dialog.getByLabelText<HTMLInputElement>('Spring 2027');
  expect(spring.disabled).toBe(false);
  fireEvent.click(spring);
  expect(button('Create list').disabled).toBe(false);
  click('Create list');
  await screen.findByRole('heading', { name: 'Spring jobs' });
  expect(router.location().route.name).toBe('lists');
  const made = (await world.facade.read('listLists', {})).find((list) => list.title === 'Spring jobs');
  expect(made).toMatchObject({ kind: 'rule', rule: { periodId: world.ids.periods.spring }, areaId: null });
  const own = (await world.facade.read('listLists', {})).find((list) => list.periodId === world.ids.periods.spring);
  const ids = async (listId: string) => (await world.facade.read('getList', { listId })).entries.map((entry) => entry.node.id);
  expect(await ids(made!.id)).toEqual(await ids(own!.id));
  expect((await ids(made!.id)).length).toBeGreaterThan(0);
});

it('reads no list’s entries to open Make list', async () => {
  const { runtime, ids } = world;
  await openShell({ world, at: { name: 'area', areaId: ids.areas.garden } });
  click('Select');
  fireEvent.click(screen.getByLabelText(/^Build the raised bed/));
  const asked = vi.spyOn(runtime.reads, 'subscribe');
  click('Make list');
  await waitFor(() => expect(button('Create list').disabled).toBe(false));
  expect(asked.mock.calls.map(([name]) => name)).not.toContain('getList');
});
