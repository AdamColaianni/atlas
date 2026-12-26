// @vitest-environment jsdom
import { cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { asMadeBefore } from '@atlas/core/fixtures';
import { asPhone } from '../test/phone.js';
import { focus, noDialog, openShell, press, settle, type } from '../test/shell.js';
import { createWorld, made, type World } from '../test/world.js';
import { enter, click } from './screen-fixture.js';
import Lists from './Lists.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});
const errands = () => ({ name: 'lists', listId: world.ids.lists.errands }) as const;
const list = async () => (await world.facade.read('listLists', { includeArchived: true })).find((one) => one.id === world.ids.lists.errands)!;
const entries = async () => (await world.facade.read('getList', { listId: world.ids.lists.errands })).entries.map((one) => one.node.title);
const submit = () => fireEvent.submit(screen.getByRole('dialog').querySelector('form')!);

it('leaves old entry notes off the list, the item and its merged details', async () => {
  const { engine, ids } = world;
  const survivorId = ids.items.hoseSplitter;
  const { id: loserId } = engine.run('createItem', { topicId: ids.topics.tools, title: 'Second tap' });
  const { id: listId } = engine.run('createList', { title: 'Hardware store' });
  for (const nodeId of [survivorId, loserId]) {
    asMadeBefore(() => engine.run('addListEntry', { listId, nodeId, note: 'Old entry note' }));
  }
  engine.run('mergeNodes', { loserId, survivorId });
  await openShell({ world, at: { name: 'lists', listId }, selected: survivorId });
  await screen.findByText('Second tap', { selector: '.merged article > b' });
  expect(screen.getByText('On lists').nextElementSibling?.textContent).toContain('Hardware store');
  expect(screen.queryByText('Not carried over')).toBeNull();
  expect(document.body.textContent).not.toContain('Old entry note');
  click('List settings');
  expect(screen.getByRole('group', { name: 'Buy a hose splitter' }).textContent).not.toContain('Old entry note');
});

it('removes a pointer without deleting its task after retry and reconnect', async () => {
  await enter(world, errands(), <Lists />);
  expect(screen.getByText('By hand')).toBeTruthy();
  click('List settings');
  fireEvent.click(screen.getByLabelText('Remove Buy a hose splitter'));
  await waitFor(() => expect(screen.getAllByText('Remove')).toHaveLength(1));
  expect((await world.facade.read('getNode', { nodeId: world.ids.items.hoseSplitter })).node.isTrashed).toBe(false);
});

it.each([false, true])('is renamed, added to, archived, and restored (phone: %s)', async (small) => {
  const phone = small ? asPhone() : null;
  try {
    await openShell({ world, at: errands() });
    click('List settings');
    click('Rename or pin…');
    type('Name', 'Saturday errands');
    await waitFor(() => expect(screen.getByText<HTMLButtonElement>('Save changes').disabled).toBe(false));
    submit();
    await screen.findByRole('heading', { name: 'Saturday errands' });
    click('Add entries…');
    fireEvent.click(await within(screen.getByRole('dialog')).findByLabelText(/^Fix the squeaky brake/));
    submit();
    await noDialog();
    expect(await entries()).toEqual(['Buy a hose splitter', 'Replace the rear tire', 'Fix the squeaky brake']);
    click('Archive list');
    fireEvent.click(await screen.findByLabelText('Restore Saturday errands'));
    await screen.findByText('List settings');
    expect(await list()).toMatchObject({ title: 'Saturday errands', archivedAt: null });
  } finally {
    phone?.restore();
  }
});

it('changes the pin from List settings: to an area, with a new name in the same save, and back to global', async () => {
  await openShell({ world, at: errands() });
  click('List settings');
  click('Rename or pin…');
  const location = () => screen.getByLabelText<HTMLSelectElement>('Location');
  expect(location().disabled).toBe(false);
  expect(screen.queryByText(/isn’t available yet/)).toBeNull();
  expect(Array.from(location().options, (option) => option.textContent)).toEqual(['Global', 'Pin to Garden', 'Pin to Bike', 'Pin to Community choir', 'Pin to Recipes']);
  const was = (await list()).areaId;
  const target = was === world.ids.areas.garden ? world.ids.areas.bike : world.ids.areas.garden;
  fireEvent.change(location(), { target: { value: target } });
  await waitFor(() => expect(screen.getByText<HTMLButtonElement>('Save changes').disabled).toBe(false));
  submit();
  await noDialog();
  expect(await list()).toMatchObject({ title: 'Weekend errands', areaId: target });
  await screen.findByText(target === world.ids.areas.garden ? /Pinned to Garden/ : /Pinned to Bike/);
  // A new name and Global in one save: one operation, so one undo takes both back.
  click('Rename or pin…');
  expect(location().value).toBe(target);
  type('Name', 'Saturday errands');
  fireEvent.change(location(), { target: { value: '' } });
  submit();
  await screen.findByRole('heading', { name: 'Saturday errands' });
  expect(await list()).toMatchObject({ title: 'Saturday errands', areaId: null });
  expect(world.runtime.undoable.get()).toMatchObject({ kind: 'operation', name: 'pinList' });
  // Saving with nothing changed runs nothing.
  click('Rename or pin…');
  const before = world.runtime.undoable.get();
  submit();
  await noDialog();
  expect(world.runtime.undoable.get()).toEqual(before);
});

it('shows the area a list is pinned to when that area is archived, and Global unpins it', async () => {
  const { ids, runtime } = world;
  made(await runtime.run('pinList', { listId: ids.lists.errands, areaId: ids.areas.bike }));
  made(await runtime.run('archiveNode', { nodeId: ids.areas.bike }));
  await openShell({ world, at: errands() });
  click('List settings');
  click('Rename or pin…');
  const location = () => screen.getByLabelText<HTMLSelectElement>('Location');
  expect(location().value).toBe(ids.areas.bike);
  expect(Array.from(location().options, (option) => option.textContent)).toEqual(['Global', 'Pin to Bike', 'Pin to Garden', 'Pin to Community choir', 'Pin to Recipes']);
  // A new name alone leaves the pin where it is.
  type('Name', 'Saturday errands');
  submit();
  await screen.findByRole('heading', { name: 'Saturday errands' });
  expect((await list()).areaId).toBe(ids.areas.bike);
  click('Rename or pin…');
  fireEvent.change(location(), { target: { value: '' } });
  submit();
  await noDialog();
  expect((await list()).areaId).toBeNull();
  // Once global, the archived area is no longer offered.
  click('Rename or pin…');
  expect(Array.from(location().options, (option) => option.textContent)).toEqual(['Global', 'Pin to Garden', 'Pin to Community choir', 'Pin to Recipes']);
});

it('shows a list pinned to an area in the trash as pinned, and Global unpins it', async () => {
  const { ids, runtime } = world;
  made(await runtime.run('pinList', { listId: ids.lists.errands, areaId: ids.areas.recipes }));
  made(await runtime.run('trashNode', { nodeId: ids.areas.recipes }));
  await openShell({ world, at: errands() });
  click('List settings');
  click('Rename or pin…');
  const location = screen.getByLabelText<HTMLSelectElement>('Location');
  expect(location.value).toBe(ids.areas.recipes);
  expect(location.selectedOptions[0]?.textContent).toBe('Pin to an area');
  fireEvent.change(location, { target: { value: '' } });
  submit();
  await noDialog();
  expect((await list()).areaId).toBeNull();
});

it('saves neither the name nor the pin when the pin is refused, and says so in the form', async () => {
  const { ids, runtime } = world;
  await openShell({ world, at: errands() });
  click('List settings');
  click('Rename or pin…');
  type('Name', 'Half saved');
  fireEvent.change(screen.getByLabelText('Location'), { target: { value: ids.areas.garden } });
  made(await runtime.run('trashNode', { nodeId: ids.areas.garden }));
  submit();
  const dialog = within(screen.getByRole('dialog'));
  await dialog.findByText(/in the trash/);
  expect(await list()).toMatchObject({ title: 'Weekend errands', areaId: null });
  expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('Half saved');
});

it('orders entries by the arrows and J and K, and none of them is dragged', async () => {
  await openShell({ world, at: errands() });
  click('List settings');
  const row = screen.getByRole('group', { name: 'Buy a hose splitter' });
  expect(row.draggable).toBe(false);
  expect(row.querySelector(':scope > svg')).toBeNull();
  focus(row);
  press('J', { shiftKey: true });
  await waitFor(async () => expect(await entries()).toEqual(['Replace the rear tire', 'Buy a hose splitter']));
  await settle();
  fireEvent.click(screen.getByLabelText('Move Buy a hose splitter up'));
  await waitFor(async () => expect(await entries()).toEqual(['Buy a hose splitter', 'Replace the rear tire']));
});

it("offers no rename or pin on a period's own list, which can have neither", async () => {
  const own = (await world.facade.read('listLists', {})).find((one) => one.kind === 'period' && one.periodId === world.ids.periods.spring)!;
  await enter(world, { name: 'lists', listId: own.id }, <Lists />);
  click('List settings');
  expect(screen.getByText('Archive list')).toBeTruthy();
  expect(screen.queryByText('Rename or pin…')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
});
