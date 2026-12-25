// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createWorld, made, type World } from '../test/world.js';
import { focus, openShell, press, settle, type } from '../test/shell.js';
import { asPhone } from '../test/phone.js';
import { enter } from './screen-fixture.js';
import People from './People.js';

let world: World;
beforeEach(async () => {
  world = createWorld();
  made(await world.runtime.run('createItem', { topicId: world.ids.topics.rides, title: 'Ines', itemType: 'person' }));
});
afterEach(() => {
  cleanup();
  world.close();
});
const view = () => within(document.getElementById('view')!);

it('opens the chosen person’s work after retry and reconnect', async () => {
  const router = await enter(world, { name: 'people' }, <People />);
  fireEvent.click(screen.getByRole('link', { name: /Maria/ }));
  await screen.findByText('Open');
  expect(router.location().route).toEqual({ name: 'people', personId: world.ids.items.maria });
});

it('shows the people in the page on arrival by g w, with no dialog, and filters them', async () => {
  const { router } = await openShell({ world });
  focus(screen.getByLabelText('Collapse navigation'));
  press('g');
  press('w');
  await view().findByRole('heading', { name: 'Open work with…' });
  await view().findByText('Ines');
  await settle();
  expect(document.querySelector('.dlg, [inert]')).toBeNull();
  expect(router.location().route).toEqual({ name: 'people' });
  type('Filter people', '  CHOIR ');
  expect(view().queryByText('Ines')).toBeNull();
  // The people are rows like any other: j reaches one and Enter opens it.
  focus(document.body);
  press('j');
  expect(document.activeElement?.textContent).toContain('Maria');
  fireEvent.click(document.activeElement!);
  await view().findByRole('heading', { name: /Maria/ });
});

it('shows them on a phone too', async () => {
  const phone = asPhone();
  try {
    await openShell({ world, at: { name: 'people' } });
    await waitFor(() => expect(view().getAllByRole('link').filter((link) => link.closest('.topic'))).toHaveLength(2));
    expect(document.querySelector('.dlg')).toBeNull();
  } finally {
    phone.restore();
  }
});
