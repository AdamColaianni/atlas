// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Router } from '../index.js';
import { asPhone } from '../test/phone.js';
import { createWorld, type World } from '../test/world.js';
import { button, capture, openShell, panel, type } from '../test/shell.js';
import { App } from './App.js';

/** Which part throws while it renders. Trash's code never arrives at all. */
const broken = vi.hoisted(() => ({ part: '' }));
vi.mock('./Trash.js', () => {
  throw new Error('Failed to fetch dynamically imported module');
});
vi.mock(import('./Item.js'), async (original) => {
  const real = await original();
  return {
    ...real,
    Item: (props) => {
      if (broken.part === 'item') throw new Error('Item broke');
      return <real.Item {...props} />;
    },
  };
});
vi.mock(import('./Undo.js'), async (original) => {
  const real = await original();
  return {
    Undo: () => {
      if (broken.part === 'header') throw new Error('Header broke');
      return <real.Undo />;
    },
  };
});

let world: World;
beforeEach(() => {
  world = createWorld();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  broken.part = '';
  cleanup();
  world.close();
  vi.restoreAllMocks();
});
const draft = () => screen.getByLabelText<HTMLInputElement>('Capture a thought').value;

it('keeps the navigation, capture, and the typed draft when a screen’s code does not arrive', async () => {
  const { router } = await openShell({ world });
  type('Capture a thought', 'half a thought');
  act(() => router.navigate({ name: 'trash' }));
  await screen.findByText(/Couldn’t show this screen/);
  expect(draft()).toBe('half a thought');
  fireEvent.click(screen.getByText('Retry'));
  await screen.findByText(/Couldn’t show this screen/);
  // Another screen is not affected, and capture works.
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Screens' })).getByLabelText('Garden'));
  await screen.findByRole('heading', { name: 'Garden' });
  expect(screen.queryByText(/Couldn’t show/)).toBeNull();
  await capture('half a thought');
});

it.each([false, true])('keeps the screen when the item panel breaks, and the panel can be closed or tried again (phone: %s)', async (small) => {
  const phone = small ? asPhone() : null;
  try {
    broken.part = 'item';
    const { router } = await openShell({ world, selected: world.ids.items.raisedBed });
    const inPanel = () => screen.findByText(/Couldn’t show these details/, { selector: '#detail *' });
    await inPanel();
    expect(document.querySelector('#view .core')).toBeTruthy();
    broken.part = '';
    fireEvent.click(button('Retry', panel()));
    await screen.findByText('Item settings');
    broken.part = 'item';
    act(() => router.select(world.ids.items.rearTire));
    await inPanel();
    fireEvent.click(within(panel()).getByLabelText('Close'));
    expect(router.location().selected).toBeNull();
  } finally {
    phone?.restore();
  }
});

it('keeps the capture draft through a failure of everything around it', async () => {
  window.history.replaceState(null, '', '#next');
  render(<App runtime={world.runtime} router={new Router(window)} />);
  await screen.findByText('Build the raised bed');
  type('Capture a thought', 'half a thought');
  broken.part = 'header';
  // Anything that renders the header again meets the error.
  fireEvent.click(screen.getByLabelText('Toggle search'));
  await screen.findByText(/Couldn’t show Atlas/);
  broken.part = '';
  fireEvent.click(screen.getByText('Retry'));
  await screen.findByText('Build the raised bed');
  expect(draft()).toBe('half a thought');
});
