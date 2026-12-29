// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { button, capture, focus, noDialog, node, openShell, panel, press, type, use } from '../test/shell.js';
import { createWorld, made, type World } from '../test/world.js';

let world: World;
beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
  vi.unstubAllGlobals();
});
const garden = () => ({ name: 'area', areaId: world.ids.areas.garden }) as const;
const today = async () => (await world.facade.read('getDoNext')).entries.map(({ node }) => node.id);

it('changes an idea to a task from its detail', async () => {
  const id = world.ids.items.riverLoop;
  await openShell({ world, selected: id });
  const settings = await screen.findByText('Item settings');
  expect(screen.queryByText('Change type')).toBeNull();
  use(settings);
  use(button('Change type', panel()));
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByText('Idea').getAttribute('aria-pressed')).toBe('true');
  use(dialog.getByText('Task'));
  await noDialog();
  expect(await node(world, id)).toMatchObject({ itemType: 'task', status: 'open' });
});

it('moves a Today row with an arrow and back with J', async () => {
  const { rearTire, raisedBed } = world.ids.items;
  await openShell({ world });
  use(button('Reorder'));
  use(screen.getByLabelText('Move Replace the rear tire up'));
  await waitFor(() => expect(screen.getByLabelText<HTMLButtonElement>('Move Replace the rear tire up').disabled).toBe(true));
  expect(await today()).toEqual([rearTire, raisedBed]);
  focus(screen.getByRole('group', { name: 'Replace the rear tire' }));
  press('J', { shiftKey: true });
  await waitFor(async () => expect(await today()).toEqual([raisedBed, rearTire]));
  press('R', { shiftKey: true });
  focus(document.querySelector<HTMLButtonElement>('.daily [data-i="' + rearTire + '"] .core')!);
  press('K', { shiftKey: true });
  await waitFor(async () => expect(await today()).toEqual([rearTire, raisedBed]));
});

it('opens the item from a bar or deadline without changing its state', async () => {
  const { router } = await openShell({ world, at: { name: 'timeline' } });
  const { raisedBed, rearTire } = world.ids.items;
  const chart = within(screen.getByRole('region', { name: 'Tasks by area and date' }));
  expect(chart.queryByRole('button', { name: /^Finish / })).toBeNull();
  use(chart.getByRole('button', { name: /Build the raised bed/ }));
  await screen.findByText('Item settings');
  expect(router.location().selected).toBe(raisedBed);
  use(chart.getByRole('button', { name: /Due Tue, Mar 16.*Replace the rear tire/ }));
  await screen.findByText('Replace the rear tire', { selector: '#detail h3' });
  expect(router.location().selected).toBe(rearTire);
  expect((await node(world, raisedBed)).status).toBe('open');
  expect((await node(world, rearTire)).status).toBe('open');
});

it.each(['Keep open', 'Finish project'])('asks once after the last task and respects %s', async (answer) => {
  const { items, topics } = world.ids;
  made(await world.runtime.run('markDone', { nodeId: items.raisedBed }));
  await openShell({ world, at: garden() });
  expect(screen.queryByText('All tasks are done.')).toBeNull();
  use(screen.getByLabelText('Finish Start tomato seeds indoors'));
  await screen.findByText('Is “Spring planting” finished?');
  use(button(answer));
  await waitFor(() => expect(screen.queryByText('All tasks are done.')).toBeNull());
  expect((await node(world, topics.planting)).status).toBe(answer === 'Keep open' ? 'open' : 'done');
  cleanup();
  await openShell({ world, at: garden() });
  expect(screen.queryByText('All tasks are done.')).toBeNull();
});

it('warns with the project dates until the window is back inside', async () => {
  await openShell({ world, selected: world.ids.items.raisedBed });
  const date = await screen.findByLabelText('Or a single date');
  type('Or a single date', '2027-08-01');
  fireEvent.blur(date);
  const warning = (await screen.findByText('Outside the project window')).parentElement!;
  await within(warning).findByText('Feb 18 – May 9');
  use(button('Next week', panel()));
  await waitFor(() => expect(screen.queryByText('Outside the project window')).toBeNull());
});

it('moves several items on a period page together', async () => {
  const { items, periods, topics } = world.ids;
  made(await world.runtime.run('setWindow', { nodeId: items.frontWheel, window: { kind: 'period', periodId: periods.spring } }));
  await openShell({ world, at: { name: 'periods', periodId: periods.spring } });
  use(button('Select'));
  for (const title of [/^Start tomato seeds/, /^True the front wheel/]) use(screen.getByLabelText(title));
  use(button('Move'));
  use(await screen.findByRole('radio', { name: /To buy/ }));
  fireEvent.submit(screen.getByRole('dialog').querySelector('form')!);
  await noDialog();
  for (const id of [items.tomatoSeeds, items.frontWheel]) expect((await node(world, id)).parentId).toBe(topics.toBuy);
});

it('opens the full form for New window on a slipped item', async () => {
  await openShell({ world });
  use(button('New window'));
  await screen.findByText('When will you get to it?');
  expect(within(panel()).getByLabelText('Deadline')).toBeTruthy();
  expect(within(panel()).getByLabelText('Or a single date')).toBeTruthy();
  use(button('New period', panel()));
  expect(screen.getByRole('dialog', { name: 'New period' })).toBeTruthy();
});

it('offers the capture answers by their Android names and adds the wording to notes', async () => {
  await openShell({ world });
  const link = 'https://example.org/12345';
  const dialog = await capture(link);
  expect(within(dialog).getByText('No matching items found.')).toBeTruthy();
  type('Find a match', 'rear tire');
  expect(within(dialog).getByLabelText('Clear search')).toBeTruthy();
  const candidate = within(await within(dialog).findByRole('region', { name: 'Replace the rear tire' }));
  expect(candidate.getByText('Link as new')).toBeTruthy();
  expect(Array.from(dialog.querySelectorAll('.place .btns button'), (button) => button.textContent)).toEqual([
    'Cancel', 'Decide later in Inbox', 'Place as new',
  ]);
  use(candidate.getByText('Add to notes'));
  await noDialog();
  expect((await node(world, world.ids.items.rearTire)).body).toContain(link);
});

it('lists all overdue and slipped items outside the chart and opens the second overdue item', async () => {
  const { items } = world.ids;
  for (const id of [items.mowerBlade, items.rearTire]) made(await world.runtime.run('setDeadline', { nodeId: id, deadline: '2027-03-01' }));
  made(await world.runtime.run('setWindow', { nodeId: items.frontWheel, window: { kind: 'day', date: '2027-03-02' } }));
  const { router } = await openShell({ world, at: { name: 'timeline' } });
  const alerts = within(document.getElementById('timeline-attention')!);
  const overdue = alerts.getByRole('region', { name: 'Overdue' });
  expect(overdue.querySelectorAll('.it')).toHaveLength(2);
  expect(alerts.getByRole('region', { name: 'Slipped' }).querySelectorAll('.it')).toHaveLength(2);
  const second = overdue.querySelectorAll<HTMLElement>('.it')[1]!;
  use(second.querySelector<HTMLButtonElement>('button.core')!);
  expect(router.location().selected).toBe(second.dataset.i);
});

it('names the rule on a pinned list and on its page without exposing the stored type key', async () => {
  const areaId = world.ids.areas.garden;
  made(await world.runtime.run('createList', { title: 'Where to look', kind: 'rule', rule: { itemType: 'secret_pointer' }, areaId }));
  await openShell({ world, at: garden() });
  use(await screen.findByRole('link', { name: /Where to look.*Type · secret pointer/ }));
  await screen.findByRole('heading', { name: 'Where to look' });
  expect(screen.getByText('Type · secret pointer')).toBeTruthy();
});

it.each(['topic', 'item', 'selection'])('warns only where moving a private %s would give agents access', async (kind) => {
  const { areas, items } = world.ids;
  made(await world.runtime.run('editNode', { nodeId: areas.garden, privacy: 'none' }));
  await openShell({ world, at: garden(), selected: kind === 'item' ? items.hoseSplitter : null });
  if (kind === 'topic') {
    use(screen.getByLabelText('Settings for Tools'));
    use(await screen.findByText('Move to another area'));
  } else if (kind === 'item') {
    use(await screen.findByText('Item settings'));
    use(button('Move…'));
  } else {
    use(button('Select'));
    use(screen.getByLabelText(/^Buy a hose splitter/));
    use(button('Move'));
  }
  const dialog = within(screen.getByRole('dialog'));
  const open = await dialog.findByRole('radio', { name: kind === 'topic' ? /Bike/ : /Maintenance/ });
  expect(open.closest('label')?.textContent).toContain('Agents will be able to read this.');
  if (kind !== 'topic') {
    const hidden = dialog.getByRole('radio', { name: /Spring planting/ });
    expect(hidden.closest('label')?.textContent).not.toContain('Agents will be able to read this.');
  }
});

it('moves a topic to another area, keeping the topic selected', async () => {
  const { areas, topics } = world.ids;
  const { router } = await openShell({ world, at: garden() });
  use(screen.getByLabelText('Settings for Tools'));
  use(await screen.findByText('Move to another area'));
  use(await screen.findByRole('radio', { name: /Bike/ }));
  use(button('Move'));
  await noDialog();
  expect((await node(world, topics.tools)).parentId).toBe(areas.bike);
  expect(router.location().route).toEqual({ name: 'area', areaId: areas.bike });
  expect(router.location().selected).toBe(topics.tools);
});

it('keeps the new area order on returning to cards', async () => {
  await openShell({ world, at: { name: 'areas' } });
  use(button('Reorder'));
  use(screen.getByLabelText('Move Bike up'));
  await waitFor(() => expect(screen.getByLabelText<HTMLButtonElement>('Move Bike up').disabled).toBe(true));
  use(button('Done'));
  expect(document.querySelector('.g-current .card b')?.textContent).toBe('Bike');
  expect((await world.facade.read('listAreas'))[0]?.area.id).toBe(world.ids.areas.bike);
});

it('opens a new occurrence and leaves the original finished', async () => {
  const id = world.ids.items.compost;
  const { router } = await openShell({ world, selected: id });
  use(await screen.findByText('Do it again'));
  await waitFor(() => expect(router.location().selected).not.toBe(id));
  expect(await node(world, router.location().selected!)).toMatchObject({ title: 'Order compost', status: 'open' });
  expect((await node(world, id)).status).toBe('done');
});

it('leaves only the refused task selected and reports a partly full Do next', async () => {
  expect((await world.runtime.run('setSetting', { key: 'do_next_limit', value: 3 })).ok).toBe(true);
  await openShell({ world, at: garden() });
  use(button('Select'));
  const first = screen.getByLabelText<HTMLInputElement>(/^Start tomato seeds/);
  const second = screen.getByLabelText<HTMLInputElement>(/^Buy a hose splitter/);
  use(first);
  use(second);
  use(button('+ Do next'));
  await screen.findByText('Do next is full. Finish or remove one first. The other 1 was changed.');
  expect(screen.getByText('1 selected')).toBeTruthy();
  expect(first.checked).toBe(false);
  expect(second.checked).toBe(true);
  expect(await today()).toContain(world.ids.items.tomatoSeeds);
  expect(await today()).not.toContain(world.ids.items.hoseSplitter);
});

it('adds both selected tasks to Do next with one action', async () => {
  await openShell({ world, at: garden() });
  use(button('Select'));
  for (const title of [/^Start tomato seeds/, /^Buy a hose splitter/]) use(screen.getByLabelText(title));
  expect(Array.from(document.querySelectorAll('.workbar button'), (button) => button.textContent).slice(0, 4))
    .toEqual(['Make list', 'Move', 'Schedule', '+ Do next']);
  use(button('+ Do next'));
  await waitFor(() => expect(screen.queryByText('2 selected')).toBeNull());
  expect(await today()).toEqual(expect.arrayContaining([world.ids.items.tomatoSeeds, world.ids.items.hoseSplitter]));
});

it('sets a relative window on a slipped item and names the date on the item and its row', async () => {
  const { hoseSplitter, charityRide } = world.ids.items;
  await openShell({ world, at: garden(), selected: hoseSplitter });
  use(await screen.findByText('Before an item’s date…'));
  type('Days before', '3661');
  expect(screen.getByText('Enter 1 to 3,660 days.')).toBeTruthy();
  use(screen.getByRole('radio', { name: /Charity ride/ }));
  expect(button('Set window').disabled).toBe(true);
  type('Days before', '5');
  use(button('Set window'));
  await noDialog();
  await waitFor(() => expect(screen.getAllByText('5 days before Charity ride')).toHaveLength(3));
  expect(await node(world, hoseSplitter)).toMatchObject({ relativeDays: 5, relativeTo: charityRide, slipCount: 1 });
});

it('restores a list draft for the same selection only', async () => {
  const begin = async (item: RegExp) => {
    await openShell({ world, at: garden() });
    use(button('Select'));
    use(screen.getByLabelText(item));
    use(button('Make list'));
    return screen.getByLabelText<HTMLInputElement>('Name');
  };
  await begin(/^Start tomato seeds/);
  type('Name', 'Seedlings');
  cleanup();
  expect((await begin(/^Buy a hose splitter/)).value).toBe('');
  cleanup();
  expect((await begin(/^Start tomato seeds/)).value).toBe('Seedlings');
  expect(button('Discard')).toBeTruthy();
});

it('compares the draft location with the saved area by name and restores the saved choice', async () => {
  const { areas, lists } = world.ids;
  const edit = async () => {
    await openShell({ world, at: { name: 'lists', listId: lists.errands } });
    use(button('List settings'));
    use(button('Rename or pin…'));
    return screen.getByLabelText<HTMLSelectElement>('Location');
  };
  fireEvent.change(await edit(), { target: { value: areas.garden } });
  cleanup();
  made(await world.runtime.run('pinList', { listId: lists.errands, areaId: areas.bike }));
  const location = await edit();
  const conflict = screen.getByText('This was changed since you started typing.').parentElement!;
  expect(conflict.textContent).toContain('Garden');
  expect(conflict.textContent).toContain('Bike');
  expect(button('Save changes').disabled).toBe(true);
  use(button('Use saved'));
  await waitFor(() => expect(button('Save changes').disabled).toBe(false));
  expect(location.value).toBe(areas.bike);
});

it('restores capture and a form on a fresh runtime, then drops the discarded form', async () => {
  const at = { name: 'areas' } as const;
  await openShell({ world, at });
  type('Capture a thought', 'Check light levels');
  use(button('New area'));
  type('Name', 'Studio');
  type('Kind', 'role');
  cleanup();
  world.close();
  world = createWorld();
  await openShell({ world, at });
  expect(screen.getByLabelText<HTMLInputElement>('Capture a thought').value).toBe('Check light levels');
  use(button('New area'));
  expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('Studio');
  expect(screen.getByLabelText<HTMLSelectElement>('Kind').value).toBe('role');
  use(button('Discard'));
  use(button('New area'));
  expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('');
});

it.each(['Keep mine', 'Use saved'])('requires a choice for a restored draft over a newer name (%s)', async (choice) => {
  const id = world.ids.items.rearTire;
  const edit = async () => {
    await openShell({ world, selected: id });
    use(await screen.findByText('Item settings'));
    use(button('Edit details'));
  };
  await edit();
  type('Name', 'My tire');
  type('Notes', 'Check the rim');
  cleanup();
  made(await world.runtime.run('renameNode', { nodeId: id, title: 'Newer tire' }));
  await edit();
  const dialog = screen.getByRole('dialog');
  const form = within(dialog);
  expect(form.getByText('This was changed since you started typing.')).toBeTruthy();
  expect(form.getByText('My tire')).toBeTruthy();
  expect(form.getByText('Newer tire')).toBeTruthy();
  expect(button('Save changes').disabled).toBe(true);
  fireEvent.submit(dialog.querySelector('form')!);
  expect((await node(world, id)).title).toBe('Newer tire');
  use(button(choice));
  expect(button('Save changes').disabled).toBe(false);
  use(button('Save changes'));
  await noDialog();
  expect(await node(world, id)).toMatchObject({ title: choice === 'Keep mine' ? 'My tire' : 'Newer tire', body: 'Check the rim' });
});

it('asks again if the saved text changes after choosing the draft', async () => {
  const id = world.ids.items.rearTire;
  await openShell({ world, selected: id });
  use(await screen.findByText('Item settings'));
  use(button('Edit details'));
  type('Name', 'My tire');
  for (const title of ['First edit', 'Second edit']) {
    await act(async () => { made(await world.runtime.run('renameNode', { nodeId: id, title })); });
    await within(screen.getByRole('dialog')).findByText(title);
    expect(button('Save changes').disabled).toBe(true);
    use(button(title === 'First edit' ? 'Keep mine' : 'Use saved'));
  }
  expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('Second edit');
  use(button('Save changes'));
  await noDialog();
  expect((await node(world, id)).title).toBe('Second edit');
});

it('saves restored notes without reverting an intervening rename', async () => {
  const id = world.ids.items.rearTire;
  const edit = async () => {
    await openShell({ world, selected: id });
    use(await screen.findByText('Item settings'));
    use(button('Edit details'));
  };
  await edit();
  type('Notes', 'Ask the shop');
  cleanup();
  made(await world.runtime.run('renameNode', { nodeId: id, title: 'New tire' }));
  await edit();
  expect(screen.getByLabelText<HTMLTextAreaElement>('Notes').value).toBe('Ask the shop');
  use(button('Save changes'));
  await noDialog();
  expect(await node(world, id)).toMatchObject({ title: 'New tire', body: 'Ask the shop' });
});

it.each([
  ['Garden', 'area', 'To buy'],
  ['Maintenance', 'topic', 'Maintenance'],
])('puts a thought in %s at once, as a task, and leaves nothing typed', async (name, kind, topic) => {
  const { router } = await openShell({ world });
  const dialog = within(await capture(name));
  const destination = within(dialog.getByRole('region', { name }));
  expect(destination.queryByText('Same')).toBeNull();
  use(destination.getByText('Put in this ' + kind));
  await noDialog();
  expect(await node(world, router.location().selected!)).toMatchObject({ topicTitle: topic, itemType: 'task' });
  expect(screen.getByLabelText<HTMLInputElement>('Capture a thought').value).toBe('');
});

it.each([true, false])('keeps a finished repeat and respects open after placing (%s)', async (open) => {
  const { router } = await openShell({ world, at: { name: 'settings' } });
  const toggle = screen.getByRole('switch', { name: 'Open the new item after placing a thought' });
  if ((toggle.getAttribute('aria-checked') === 'true') !== open) use(toggle);
  const dialog = await capture('Order compost');
  use(within(dialog).getAllByText('Same')[0]!);
  use(await screen.findByText('Keep as a repeat'));
  await noDialog();
  expect(router.location().selected).toBe(open ? world.ids.items.compost : null);
  expect((await node(world, world.ids.items.compost)).status).toBe('done');
});

it('can leave the item closed after placing a thought, keeping the short message', async () => {
  const { router } = await openShell({ world, at: { name: 'settings' } });
  const toggle = screen.getByRole('switch', { name: 'Open the new item after placing a thought' });
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  use(toggle);
  await capture('Send a postcard');
  use(button('Place as new'));
  await noDialog();
  expect(document.getElementById('toast')?.textContent).toContain('Placed in');
  expect(router.location().selected).toBeNull();
});
