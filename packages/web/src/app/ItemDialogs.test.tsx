// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Route } from '../index.js';
import { createWorld, made, type World } from '../test/world.js';
import { button, capture, losingAnswers, noDialog, node, openShell, panel, press, settle, type } from '../test/shell.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});
const click = (label: string) => fireEvent.click(button(label));
const dialog = (name: string | RegExp) => screen.findByRole('dialog', { name });
const run: World['runtime']['run'] = async (...call) => {
  const outcome = await world.runtime.run(...call);
  made(outcome);
  await settle();
  return outcome;
};

describe('typed text stays until it is saved or discarded', () => {
  const settings = async () => {
    fireEvent.click(await screen.findByText('Item settings'));
  };
  const cases: [string, Route['name'], () => unknown, string | RegExp][] = [
    [
      'Edit details',
      'next',
      async () => {
        await settings();
        click('Edit details');
      },
      'Notes',
    ],
    ['Edit wording', 'next', async () => void fireEvent.click((await screen.findAllByText('Edit wording…'))[0]!), 'Your words'],
    ['Waiting on', 'next', async () => void fireEvent.click(await screen.findByText('Mark waiting…')), 'Person or event'],
    ['New period in the panel', 'next', async () => void fireEvent.click(await screen.findByText('New period')), 'Name'],
    [
      'Add link',
      'next',
      async () => {
        fireEvent.click(await screen.findByText('Add link'));
        click('Folder');
      },
      'Absolute folder path',
    ],
    ['New period', 'periods', () => click('New period'), 'Name'],
    ['New area', 'areas', () => click('New area'), 'Name'],
    ['New topic', 'area', () => click('New topic'), 'Name'],
    ['New list', 'lists', () => click('New list'), 'Name'],
  ];
  it.each(cases)('%s', async (_, name, open, label) => {
    const at = (name === 'area' ? { name, areaId: world.ids.areas.garden } : { name }) as Route;
    await openShell({ world, at, selected: name === 'next' ? world.ids.items.hoseSplitter : null });
    await open();
    const field = () => within(screen.getByRole('dialog')).getByLabelText<HTMLInputElement>(label);
    type(label, 'typed by hand');
    press('Escape');
    fireEvent.click(document.querySelector('.modal')!);
    expect(field().value).toBe('typed by hand');
    expect(screen.getByText(/aren’t saved/)).toBeTruthy();
    click('Discard');
    await noDialog();
  });

  it('keeps an address when another kind of link is looked at', async () => {
    await openShell({ world, selected: world.ids.items.hoseSplitter });
    fireEvent.click(await screen.findByText('Add link'));
    click('URL');
    type('URL', 'https://example.com/hose');
    click('Related item');
    press('Escape');
    click('URL');
    expect(screen.getByLabelText<HTMLInputElement>('URL').value).toBe('https://example.com/hose');
  });

  it('keeps the thought behind “New area” in capture, and closes only the top dialog', async () => {
    await openShell({ world });
    const first = await capture('Sketch oak trees');
    fireEvent.change(within(first).getByLabelText('Area'), { target: { value: '+' } });
    await dialog('New area');
    press('Escape');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New area' })).toBeNull());
    expect(first.isConnected).toBe(true);
  });
});

describe('a change made elsewhere while a dialog is open', () => {
  it('is kept by Edit details, which saves only what was changed', async () => {
    const id = world.ids.items.maria;
    await openShell({ world, selected: id });
    fireEvent.click(await screen.findByText('Item settings'));
    click('Edit details');
    type('Notes', 'Has the folders');
    await run('renameNode', { nodeId: id, title: 'Maria (section lead)' });
    await run('editNode', { nodeId: id, fields: { birthday: '1990-05-01' } });
    expect(screen.getByLabelText<HTMLTextAreaElement>('Notes').value).toBe('Has the folders');
    click('Save changes');
    await noDialog();
    expect(await node(world, id)).toMatchObject({ title: 'Maria (section lead)', body: 'Has the folders', fields: { birthday: '1990-05-01', knownFrom: 'choir' } });
  });

  it('is kept by Edit period', async () => {
    const id = world.ids.periods.spring;
    await openShell({ world, at: { name: 'periods' } });
    fireEvent.click(screen.getByLabelText('Edit Spring 2027'));
    type('Name', 'This spring');
    await run('editPeriod', { periodId: id, endDate: '2027-05-20' });
    click('Save changes');
    await noDialog();
    expect((await world.facade.read('listPeriods', {})).find((period) => period.id === id)).toMatchObject({ title: 'This spring', endDate: '2027-05-20' });
  });

  it.each([
    [
      'a topic’s name',
      () => ({ name: 'area', areaId: world.ids.areas.garden }) as const,
      () => {
        fireEvent.click(screen.getByLabelText('Settings for Tools'));
        return waitFor(() => click('Edit details'));
      },
      () => run('renameNode', { nodeId: world.ids.topics.tools, title: 'Shed' }),
      async () => (await node(world, world.ids.topics.tools)).title,
      'Shed',
    ],
    [
      'a list’s name',
      () => ({ name: 'lists', listId: world.ids.lists.errands }) as const,
      async () => {
        click('List settings');
        click('Rename or pin…');
        await waitFor(() => expect(button('Save changes').disabled).toBe(false));
      },
      () => run('renameList', { listId: world.ids.lists.errands, title: 'Saturday' }),
      async () => (await world.facade.read('listLists', {})).find((list) => list.id === world.ids.lists.errands)?.title,
      'Saturday',
    ],
  ])('is not taken back by saving %s unchanged', async (_, at, open, elsewhere, now, kept) => {
    await openShell({ world, at: at() });
    await open();
    await elsewhere();
    click('Save changes');
    await noDialog();
    expect(await now()).toBe(kept);
  });
});

it('says a change may have applied when no answer comes, in the dialog and on the row', async () => {
  const copy = losingAnswers(world);
  try {
    await openShell({ world, runtime: copy.runtime, selected: world.ids.items.tomatoSeeds });
    fireEvent.click(await screen.findByText('Item settings'));
    click('Edit details');
    type('Notes', 'typed while unheard');
    copy.lose(true);
    click('Save changes');
    const open = await dialog('Edit task');
    await within(open).findByText(/may have applied/);
    expect(screen.getByLabelText<HTMLTextAreaElement>('Notes').value).toBe('typed while unheard');
    expect((await node(world, world.ids.items.tomatoSeeds)).body).toBe('typed while unheard');
    click('Discard');
    fireEvent.click(button('+ Do next', screen.getByRole('region', { name: 'Keeps coming back' })));
    await within(document.getElementById('view')!).findByText(/may have applied/);
  } finally {
    cleanup();
    copy.close();
  }
});

it('checks an address with the view model, and says what is wrong beside it', async () => {
  await openShell({ world, selected: world.ids.items.hoseSplitter });
  fireEvent.click(await screen.findByText('Add link'));
  click('Folder');
  type('Absolute folder path', 'garden/hoses');
  fireEvent.click(within(await dialog('Add link')).getByText('Add link', { selector: '.btn' }));
  await screen.findByText(/full path/);
  type('Absolute folder path', '/srv/someone/hoses');
  fireEvent.click(within(await dialog('Add link')).getByText('Add link', { selector: '.btn' }));
  await noDialog();
  await within(panel()).findByText('/srv/someone/hoses');
});

it('shows when a thought was erased, names what a lock is through, and names the switch', async () => {
  const { ids } = world;
  const [first] = (await world.facade.read('getNode', { nodeId: ids.items.hoseSplitter })).thoughts;
  await run('scrubThought', { thoughtId: first!.id, also: [] });
  await run('editNode', { nodeId: ids.topics.toBuy, privacy: 'none' });
  await openShell({ world, selected: ids.items.hoseSplitter });
  const settings = await screen.findByText('Item settings');
  expect(within(panel()).getByText(/^Scrubbed · .*Mar 10/)).toBeTruthy();
  fireEvent.click(settings);
  expect(within(panel()).getAllByLabelText('Private through To buy').length).toBeGreaterThan(0);
  expect(within(document.getElementById('view')!).getAllByLabelText('Private through To buy')).toHaveLength(1);
  expect(screen.getByRole('switch', { name: 'AI agents can read · Buy a hose splitter' })).toBeTruthy();
  fireEvent.click(screen.getByText('Mark waiting…'));
  expect((await dialog('Waiting on')).textContent).toContain('Pauses slipped warnings. Dates stay in place.');
});

it('sends a slipped project’s “New window” to its settings on its area’s page', async () => {
  const { ids } = world;
  await run('setWindow', { nodeId: ids.topics.planting, window: { kind: 'day', date: '2027-03-01' } });
  const { router } = await openShell({ world });
  const slipped = within(screen.getByRole('region', { name: 'Slipped' }));
  const project = slipped.getByText('Spring planting').closest<HTMLElement>('.it')!;
  fireEvent.click(button('New window', project));
  expect(document.querySelector('.dlg')).toBeNull();
  expect(router.location()).toEqual({ route: { name: 'area', areaId: ids.areas.garden }, selected: ids.topics.planting });
  const settings = await screen.findByLabelText('Settings for Spring planting');
  await waitFor(() => expect(settings.getAttribute('aria-expanded')).toBe('true'));
  await waitFor(() => expect(document.activeElement).toBe(settings));
});
