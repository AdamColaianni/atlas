// @vitest-environment jsdom
import { cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asPhone } from '../test/phone.js';
import { focus, noDialog, node, openShell, press, row, settle, type, use } from '../test/shell.js';
import { createWorld, made, type World } from '../test/world.js';
import { enter, click } from './screen-fixture.js';
import Area from './Area.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});
const active = () => document.activeElement;
const topic = (title: string) => screen.getByRole('region', { name: title });
const garden = () => ({ name: 'area', areaId: world.ids.areas.garden }) as const;
const bike = () => ({ name: 'area', areaId: world.ids.areas.bike }) as const;
const title = (nodeId: string) => node(world, nodeId).then((one) => one.title);
/** The titles of an area's topics, each with its items'. */
const tree = async (areaId: string) =>
  (await world.facade.read('getAreaTree', { areaId })).topics.map((one) => [one.topic.title, one.items.map((item) => item.node.title)]);
/** Opens a topic's or an area's settings and returns what holds them. */
async function settings(name: string) {
  const opener = screen.getByLabelText(new RegExp('ettings for ' + name + '$'));
  use(opener);
  const box = opener.closest<HTMLElement>('[data-settings]')!;
  await within(box).findByText('Edit details');
  await waitFor(() => expect(within(box).queryByText(/^Loading/)).toBeNull());
  return within(box);
}
const undo = async () => {
  fireEvent.click(await screen.findByText('Undo', { selector: '#back' }));
  await settle();
};
const submit = () => fireEvent.submit(screen.getByRole('dialog').querySelector('form')!);
const pick = (name: RegExp) => fireEvent.click(within(screen.getByRole('dialog')).getByRole('radio', { name }));

it('keeps settings independent and schedules a selection after retry and reconnect', async () => {
  await enter(world, garden(), <Area />);
  click('Area settings');
  fireEvent.click(screen.getByLabelText('Settings for Spring planting'));
  await screen.findByText('New period');
  expect(screen.getAllByRole('switch')).toHaveLength(3);
  fireEvent.click(screen.getByRole('switch', { name: 'Project · Spring planting' }));
  await waitFor(() => expect(screen.queryByText('New period')).toBeNull());
  click('Select');
  fireEvent.click(screen.getByText('Build the raised bed'));
  click('Schedule');
  click('Next week');
  submit();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect((await node(world, world.ids.items.raisedBed)).windowStart).toBe('2027-03-15');
});

describe('a control in the settings that goes away', () => {
  it('“Clear waiting” leaves nothing for d d to delete, and the settings still open for r', async () => {
    const { planting } = world.ids.topics;
    made(await world.runtime.run('setWaiting', { nodeId: planting, waitingOn: 'the frost' }));
    await openShell({ world, at: garden() });
    const box = await settings('Spring planting');
    use(box.getByText('Clear waiting'));
    await box.findByText('Mark waiting…');
    await waitFor(() => expect(active()).toBe(screen.getByLabelText('Settings for Spring planting')));
    // The same with focus on nothing at all.
    for (const at of ['opener', 'nothing']) {
      if (at === 'nothing') (active() as HTMLElement).blur();
      for (const key of ['d', 'd']) press(key);
      await settle();
      expect(await world.facade.read('listTrash')).toHaveLength(1);
      press('r');
      expect(within(await screen.findByRole('dialog')).getByDisplayValue('Spring planting')).toBeTruthy();
      press('Escape');
      await noDialog();
    }
  });

  it('a routine’s Done puts focus on its row, and d d with focus on nothing leaves the routine alone', async () => {
    const { ids, runtime } = world;
    const { id } = made(await runtime.run('createItem', { topicId: ids.topics.tools, title: 'Water the beds', itemType: 'routine' }));
    await openShell({ world, at: { name: 'types', type: 'routine' } });
    const line = row('Water the beds').closest<HTMLElement>('.it')!;
    use(within(line).getByText('Done'));
    await within(line).findByText('Done today');
    // The routine keeps the cursor. With focus on nothing, no row has it.
    await waitFor(() => expect(active()).toBe(row('Water the beds')));
    (active() as HTMLElement).blur();
    press('d');
    press('d');
    await settle();
    expect((await node(world, id)).isTrashed).toBe(false);
  });

  it('Escape closes the settings with the focus, else those opened last, and z a needs the fold', async () => {
    made(await world.runtime.run('archiveNode', { nodeId: world.ids.topics.tools }));
    await openShell({ world, at: garden() });
    await settings('Spring planting');
    await settings('To buy');
    const open = (name: string) => screen.getByLabelText('Settings for ' + name).getAttribute('aria-expanded');
    const fold = screen.getAllByText(/^Archived · 1/).at(-1)!;
    focus(row('Build the raised bed'));
    press('z');
    press('a');
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    // From a field, Escape only leaves the field.
    focus(screen.getByLabelText('Search Atlas'));
    press('Escape');
    await waitFor(() => expect(active()).toBe(document.body));
    expect([open('Spring planting'), open('To buy')]).toEqual(['true', 'true']);
    focus(fold);
    press('z');
    press('a');
    expect(fold.getAttribute('aria-expanded')).toBe('true');
    // The first of the two opened, not the last.
    focus(within(topic('Spring planting')).getByText('Edit details'));
    press('Escape');
    expect([open('Spring planting'), open('To buy')]).toEqual(['false', 'true']);
    expect(active()).toBe(screen.getByLabelText('Settings for Spring planting'));
    (active() as HTMLElement).blur();
    // With the focus on nothing, the keys act on the settings that are open, but d d leaves a topic alone.
    press('d');
    press('d');
    press('r');
    expect(within(await screen.findByRole('dialog')).getByDisplayValue('To buy')).toBeTruthy();
    press('Escape');
    await noDialog();
    expect((await node(world, world.ids.topics.toBuy)).isTrashed).toBe(false);
    (active() as HTMLElement).blur();
    press('Escape');
    expect(open('To buy')).toBe('false');
  });
});

describe('d d', () => {
  it('deletes a topic with its items from its row or its settings, and one undo brings it back', async () => {
    const { ids } = world;
    await openShell({ world, at: { name: 'types', type: 'project' } });
    focus(row('Spring planting'));
    press('d');
    press('d');
    await waitFor(async () => expect((await node(world, ids.items.raisedBed)).isTrashed).toBe(true));
    await undo();
    expect((await node(world, ids.topics.planting)).isTrashed).toBe(false);
    cleanup();
    await openShell({ world, at: garden() });
    focus((await settings('Tools')).getByText('Edit details'));
    press('d');
    press('d');
    await waitFor(async () => expect((await node(world, ids.topics.tools)).isTrashed).toBe(true));
  });

  it('never deletes an area, from its settings or from a list it is on', async () => {
    const { ids, runtime } = world;
    const { router } = await openShell({ world, at: garden() });
    focus((await settings('Garden')).getByText('Edit details'));
    press('d');
    press('d');
    await settle();
    expect(router.location().route.name).toBe('area');
    cleanup();
    const list = made(await runtime.run('createList', { title: 'Places', nodeIds: [ids.areas.garden] }));
    await openShell({ world, at: { name: 'lists', listId: list.id } });
    focus(row('Garden'));
    press('d');
    press('d');
    await settle();
    expect((await node(world, ids.areas.garden)).isTrashed).toBe(false);
  });
});

it.each(['topic', 'area'])('shows and edits the rhythm a %s kept from a former routine', async (kind) => {
  const { engine, ids } = world;
  const { id } = engine.run('createItem', {
    topicId: ids.topics.planting, title: 'Water seedlings', itemType: 'routine', fields: { rhythm: 'every-two-weeks' },
  });
  engine.run('changeItemType', { itemId: id, itemType: 'task', fields: { rhythm: 'every-two-weeks' } });
  engine.run('promoteItem', { itemId: id });
  if (kind === 'area') engine.run('promoteTopic', { topicId: id });
  await openShell({ world, at: kind === 'area' ? { name: 'area', areaId: id } : garden() });
  const label = await screen.findByText('Rhythm', { selector: 'dt' });
  expect(label.nextElementSibling?.textContent).toBe('Every two weeks');
  fireEvent.click((await settings('Water seedlings')).getByText('Edit details'));
  const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Rhythm' });
  expect(select.value).toBe('every-two-weeks');
  expect(Array.from(select.options, (option) => option.text)).toEqual(['Daily', 'Weekly', 'Every two weeks', 'Monthly', 'Every six months', 'Yearly']);
  fireEvent.change(select, { target: { value: 'monthly' } });
  submit();
  await noDialog();
  await screen.findByText('Monthly', { selector: 'dd' });
  expect((await node(world, id)).fields['rhythm']).toBe('monthly');
});

it.each(['topic', 'area'])('edits and clears the web address a %s kept from a link', async (kind) => {
  const { engine, ids } = world;
  const url = 'https://example.com/seeds';
  const { id } = engine.run('createItem', { topicId: ids.topics.planting, title: 'Seed catalog', itemType: 'link', fields: { url } });
  engine.run('promoteItem', { itemId: id });
  if (kind === 'area') engine.run('promoteTopic', { topicId: id });
  await openShell({ world, at: kind === 'area' ? { name: 'area', areaId: id } : garden() });
  const box = await settings('Seed catalog');
  const edit = () => fireEvent.click(box.getByText('Edit details'));
  const address = () => screen.getByLabelText<HTMLInputElement>('URL');
  edit();
  expect(address().type).toBe('url');
  expect(address().value).toBe(url);
  expect(screen.getByLabelText('Notes').compareDocumentPosition(address()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  type('URL', url + '/new');
  submit();
  await noDialog();
  await screen.findByText(url + '/new', { selector: 'dd' });
  edit();
  expect(address().value).toBe(url + '/new');
  type('URL', '');
  submit();
  await noDialog();
  await waitFor(() => expect(screen.queryByText('URL', { selector: 'dt' })).toBeNull());
  edit();
  expect(screen.queryByLabelText('URL')).toBeNull();
});

it('counts what is left in a topic, then what is done', async () => {
  const { ids, runtime } = world;
  made(await runtime.run('markDone', { nodeId: ids.items.hoseSplitter }));
  await openShell({ world, at: garden() });
  // Two open and the compost, done. The archived mulch plan is in the fold.
  expect(within(topic('Spring planting')).getByText('2 items · 1 done')).toBeTruthy();
  expect(within(topic('To buy')).getByText('0 items · 1 done')).toBeTruthy();
  expect(within(topic('Tools')).getByText('2 items')).toBeTruthy();
});

it('switches what agents can read, for a topic and through its area', async () => {
  const { ids } = world;
  await openShell({ world, at: garden() });
  const box = await settings('Tools');
  fireEvent.click(box.getByRole('switch', { name: 'AI agents can read · Tools' }));
  await within(topic('Tools')).findAllByLabelText('Private through Tools');
  expect((await node(world, ids.items.shears)).effectivePrivacy).toBe('none');
  fireEvent.click(box.getByRole('switch', { name: 'AI agents can read · Tools' }));
  await waitFor(async () => expect((await node(world, ids.items.shears)).effectivePrivacy).not.toBe('none'));
  fireEvent.click((await settings('Garden')).getByRole('switch', { name: 'AI agents can read · Garden' }));
  // The topic's own setting stays as it was. Its switch is held off and says by what.
  await box.findByText('Private through Garden');
  expect(box.getByRole<HTMLButtonElement>('switch', { name: 'AI agents can read · Tools' }).disabled).toBe(true);
  expect(await node(world, ids.topics.tools)).toMatchObject({ privacy: null, effectivePrivacy: 'none' });
});

it('turns Project off and on, and the window and deadline stay', async () => {
  const { planting } = world.ids.topics;
  made(await world.runtime.run('setDeadline', { nodeId: planting, deadline: '2027-04-01' }));
  await openShell({ world, at: garden() });
  const box = await settings('Spring planting');
  const kept = { windowKind: 'period', periodId: world.ids.periods.spring, deadline: '2027-04-01' };
  for (const isProject of [false, true]) {
    fireEvent.click(box.getByRole('switch', { name: 'Project · Spring planting' }));
    await waitFor(async () => expect(await node(world, planting)).toMatchObject({ isProject, ...kept }));
    await waitFor(() => expect(!!box.queryByText('When will you get to it?')).toBe(isProject));
  }
});

it('makes a topic an area and takes it back, and merges one topic into another', async () => {
  const { ids } = world;
  const { router } = await openShell({ world, at: bike() });
  const before = await tree(ids.areas.bike);
  fireEvent.click((await settings('Rides')).getByText('Make area…'));
  submit();
  await noDialog();
  await screen.findByRole('heading', { name: 'Rides' });
  expect(router.location().route).toEqual({ name: 'area', areaId: ids.topics.rides });
  await undo();
  expect(await tree(ids.areas.bike)).toEqual(before);
  cleanup();

  await openShell({ world, at: garden() });
  const [, tools, toBuy] = await tree(ids.areas.garden);
  fireEvent.click((await settings('Tools')).getByText('Merge…'));
  await within(screen.getByRole('dialog')).findByRole('radio', { name: /To buy/ });
  pick(/To buy/);
  submit();
  await noDialog();
  expect((await tree(ids.areas.garden)).map(([name]) => name)).toEqual(['Spring planting', 'To buy']);
  expect((await tree(ids.areas.garden))[1]![1]).toEqual(expect.arrayContaining([...toBuy![1]!, ...tools![1]!]));
  await undo();
  expect(await tree(ids.areas.garden)).toHaveLength(3);
});

it('archives, restores, and deletes a topic, and then its area', async () => {
  const { ids } = world;
  const { router } = await openShell({ world, at: garden() });
  fireEvent.click((await settings('Tools')).getByLabelText('Archive Tools'));
  const fold = await screen.findByText('Archived · 1', { selector: '#view > .fold > button' });
  expect((await node(world, ids.topics.tools)).isArchived).toBe(true);
  fireEvent.click(fold);
  fireEvent.click((await settings('Tools')).getByLabelText('Restore Tools'));
  await waitFor(() => expect(fold.isConnected).toBe(false));
  fireEvent.click((await settings('Tools')).getByLabelText('Delete Tools'));
  await waitFor(async () => expect((await node(world, ids.items.shears)).isTrashed).toBe(true));
  await undo();
  expect((await node(world, ids.items.shears)).isTrashed).toBe(false);

  const box = await settings('Garden');
  fireEvent.click(box.getByLabelText('Archive Garden'));
  fireEvent.click(await box.findByLabelText('Restore Garden'));
  await box.findByLabelText('Archive Garden');
  expect((await node(world, ids.areas.garden)).isArchived).toBe(false);
  fireEvent.click(box.getByLabelText('Delete Garden'));
  await waitFor(() => expect(router.location().route.name).toBe('areas'));
  expect((await node(world, ids.areas.garden)).isTrashed).toBe(true);
});

describe('on a phone', () => {
  let phone: ReturnType<typeof asPhone>;
  beforeEach(() => {
    phone = asPhone();
  });
  afterEach(() => phone.restore());

  it('opens a topic’s settings and renames it', async () => {
    await openShell({ world, at: garden() });
    fireEvent.click((await settings('Tools')).getByText('Edit details'));
    type('Name', 'Shed');
    submit();
    await screen.findByLabelText('Settings for Shed');
    expect(await title(world.ids.topics.tools)).toBe('Shed');
  });

  it('runs no shortcut on anything while an item’s sheet is open', async () => {
    const { ids } = world;
    const { router } = await openShell({ world, at: garden() });
    use(row('Build the raised bed'));
    const sheet = await screen.findByRole('dialog', { name: 'Item details' });
    focus(await within(sheet).findByText('Item settings'));
    const before = await tree(ids.areas.garden);
    for (const key of ['d', 'd', 'j', 'k', 'v', 'J', 'z', 'a', 's', 'm', 'g', 't']) press(key, { shiftKey: key === 'J' });
    await settle();
    expect(await tree(ids.areas.garden)).toEqual(before);
    expect(router.location()).toEqual({ route: garden(), selected: ids.items.raisedBed });
    expect(sheet.contains(active())).toBe(true);
    press('Escape');
    await waitFor(() => expect(active()).toBe(row('Build the raised bed')));
  });
});

it('open settings leave the keys to the item in the panel, unless the focus is on them', async () => {
  const { ids } = world;
  await openShell({ world, at: garden(), selected: ids.items.raisedBed });
  await screen.findByText('Item settings');
  await settings('To buy');
  const asked = async () => {
    const dialog = await screen.findByRole('dialog');
    const { value } = within(dialog).getByLabelText<HTMLInputElement>(/^(Name|Title)$/);
    press('Escape');
    await noDialog();
    return value;
  };
  press('r');
  expect(await asked()).toBe('To buy');
  (active() as HTMLElement).blur();
  press('r');
  expect(await asked()).toBe('Build the raised bed');
  (active() as HTMLElement).blur();
  press(':');
  type('Filter commands', 'archive');
  // The first is the fold of archived rows.
  press('ArrowDown');
  press('Enter');
  await waitFor(async () => expect((await node(world, ids.items.raisedBed)).isArchived).toBe(true));
  expect((await node(world, ids.topics.toBuy)).isArchived).toBe(false);
});
