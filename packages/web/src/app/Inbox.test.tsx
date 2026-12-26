// @vitest-environment jsdom
import { cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { asPhone } from '../test/phone.js';
import { button, noDialog, openShell, panel, settle, type, use } from '../test/shell.js';
import { createWorld, earlierStep, type World } from '../test/world.js';
import { enter, click } from './screen-fixture.js';
import Inbox from './Inbox.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});
const BELL = 'new bell for the bike';
const bell = () => world.facade.read('getThought', { thoughtId: world.ids.thoughts.bikeBell });
const inbox = () => within(document.getElementById('view')!);

it('places and trashes thoughts without leaving the queue after retry and reconnect', async () => {
  const router = await enter(world, { name: 'inbox' }, <Inbox />);
  fireEvent.click(screen.getByText(BELL));
  expect(router.location().selected).toBe(world.ids.thoughts.bikeBell);
  fireEvent.click(screen.getAllByText('Place…')[0]!);
  await waitFor(() => expect(screen.getByText('Place as new').hasAttribute('disabled')).toBe(false));
  click('Place as new');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(router.location().route.name).toBe('inbox');
  expect(await world.facade.read('listInbox')).toHaveLength(2);
  fireEvent.click(screen.getAllByText('Move to Trash')[0]!);
  await waitFor(() => expect(screen.getAllByText('Move to Trash')).toHaveLength(1));
});

it('names Place, Move to Trash, and the switch by their thought', async () => {
  await openShell({ world, at: { name: 'inbox' }, selected: world.ids.thoughts.bikeBell });
  expect(inbox().getByRole('button', { name: 'Place ' + BELL })).toBeTruthy();
  expect(inbox().getByRole('button', { name: 'Move to Trash · ' + BELL })).toBeTruthy();
  const toggle = await screen.findByRole('switch', { name: 'AI agents can read · ' + BELL });
  fireEvent.click(toggle);
  await waitFor(async () => expect((await bell()).privacy).toBe('none'));
  await inbox().findByLabelText('Private');
  fireEvent.click(toggle);
  await waitFor(async () => expect((await bell()).privacy).toBeNull());
});

it('moves focus to the next thought when one is trashed', async () => {
  await openShell({ world, at: { name: 'inbox' } });
  const [first, second] = (await world.facade.read('listInbox')).map((one) => one.text);
  use(inbox().getByRole('button', { name: 'Move to Trash · ' + first }));
  await waitFor(() => expect(document.activeElement?.textContent).toContain(second));
});

it.each([false, true])('erases a thought from its panel, for good, and marks it with the time (phone: %s)', async (small) => {
  const phone = small ? asPhone() : null;
  try {
    await openShell({ world, at: { name: 'inbox' }, selected: world.ids.thoughts.bikeBell });
    fireEvent.click(await screen.findByText(/^Erase a secret/));
    const dialog = await screen.findByRole('dialog', { name: /for good/ });
    expect(document.activeElement).toBe(button('Cancel', dialog));
    await waitFor(() => expect(button('Erase permanently', dialog).disabled).toBe(false));
    fireEvent.click(button('Erase permanently', dialog));
    await waitFor(() => expect(document.querySelector('.dlg')).toBeNull());
    expect((await bell()).text).toBe('[scrubbed]');
    await waitFor(() => expect(within(panel()).getByText(/^Scrubbed · .*Mar 10/)).toBeTruthy());
    expect(inbox().getByText(/^Scrubbed · .*Mar 10/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\[scrubbed\]|new bell/);
    expect(inbox().getByRole('button', { name: 'Move to Trash · scrubbed thought' })).toBeTruthy();
    expect(inbox().queryByRole('button', { name: 'Place scrubbed thought' })).toBeNull();
    // There is no wording left to edit, and nothing to undo.
    expect(within(panel()).queryByText('Edit wording…')).toBeNull();
    expect(document.getElementById('back')).toBeNull();
  } finally {
    phone?.restore();
  }
});

it('says what a place is, with no word of a checklist', async () => {
  const { ids } = world;
  earlierStep(world, ids.items.raisedBed, BELL);
  await openShell({ world, at: { name: 'inbox' }, selected: ids.thoughts.bikeBell });
  fireEvent.click(await screen.findByText(/^Erase a secret/));
  const dialog = await screen.findByRole('dialog', { name: /for good/ });
  await within(dialog).findByText(/^Text inside an item · Build the raised bed/);
  expect(dialog.textContent).not.toMatch(/checklist|step/i);
});

it('saves an edited wording', async () => {
  await openShell({ world, at: { name: 'inbox' }, selected: world.ids.thoughts.bikeBell });
  fireEvent.click(await screen.findByText('Edit wording…'));
  type('Thought', 'a louder bell');
  fireEvent.click(button('Save changes'));
  await noDialog();
  await settle();
  expect((await bell()).text).toBe('a louder bell');
});
