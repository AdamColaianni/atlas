// @vitest-environment jsdom
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SHORTCUTS } from '../index.js';
import { focus, openShell, press, row, type } from '../test/shell.js';
import { createWorld, type World } from '../test/world.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});

it('shows every group and key, including sequences, alternatives, capture and commands without a key', async () => {
  await openShell({ world });
  const opener = row('Build the raised bed');
  focus(opener);
  press('?', { shiftKey: true });
  const sheet = screen.getByRole('dialog', { name: 'Keyboard shortcuts' });
  expect(sheet.querySelectorAll('[data-command]')).toHaveLength(SHORTCUTS.length);
  for (const [group, label, keys] of [
    ['Anywhere', 'Search', '/'],
    ['Go to', 'Go to Do next', 'g n'],
    ['Rows', 'Down a row', 'j or ↓'],
    ['Rows', 'Up a row', 'k or ↑'],
    ['Rows', 'Open the row', 'Enter or o'],
    ['Selected item', 'Mark done, or reopen', 'Space'],
    ['Anywhere', 'Close the top panel or dialog, or leave the field', 'Esc'],
    ['Timeline', 'Full screen on or off', 'f or F'],
    ['Selected item', 'Delete to the trash', 'd d'],
    ['Tree', 'Tree column to the right', 'l or →'],
    ['Timeline', 'Back to today', 'No shortcut'],
    ['Capture', 'Decide later (send to the Inbox)', 'Ctrl+Enter'],
  ] as const) {
    const section = within(sheet).getByRole('heading', { name: group }).closest('section')!;
    expect(within(section).getByText(label).nextElementSibling?.textContent).toBe(keys);
  }
  press('?');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(opener);
  press('?');
  press('Escape');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it('filters every command by words, moves the highlight while typing and runs the chosen destination', async () => {
  const { router } = await openShell({ world, at: { name: 'settings' } });
  press(':', { shiftKey: true });
  const list = screen.getByRole('listbox', { name: 'Commands' });
  const field = screen.getByRole('combobox', { name: 'Filter commands' });
  expect(document.activeElement).toBe(field);
  expect(list.querySelectorAll('[role=option]')).toHaveLength(SHORTCUTS.length);
  type('Filter commands', 'no such command');
  expect(within(screen.getByRole('dialog')).getByRole('status').textContent).toBe('No matching commands.');
  press('Enter');
  type('Filter commands', 'GO to');
  const highlighted = () => document.getElementById(field.getAttribute('aria-activedescendant')!)?.dataset.command;
  expect(highlighted()).toBe('go.next');
  press('ArrowDown');
  expect(highlighted()).toBe('go.timeline');
  press('j', { ctrlKey: true });
  expect(highlighted()).toBe('go.inbox');
  press('k', { ctrlKey: true });
  press('ArrowUp');
  expect(highlighted()).toBe('go.next');
  type('Filter commands', 'INB  go');
  expect(within(list).getAllByRole('option')).toHaveLength(1);
  expect(within(list).getByText('g i')).toBeTruthy();
  expect(document.activeElement).toBe(field);
  press('Enter', { isComposing: true });
  expect(router.location().route.name).toBe('settings');
  press('Enter');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(router.location().route.name).toBe('inbox');
  await screen.findByRole('heading', { name: 'Inbox' });
});

it('leaves an unavailable command alone and restores focus on Escape', async () => {
  await openShell({ world });
  const opener = screen.getByLabelText('Collapse navigation');
  focus(opener);
  press(':');
  type('Filter commands', 'rename');
  const option = screen.getByRole('option', { name: /Rename/ });
  expect(option.getAttribute('aria-disabled')).toBe('true');
  expect(option.textContent).toContain('Unavailable');
  press('Enter');
  expect(document.activeElement).toBe(screen.getByLabelText('Filter commands'));
  press('Escape');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it('runs the command on the row that opened the list and can then close its panel by name', async () => {
  const { router } = await openShell({ world });
  focus(row('Build the raised bed'));
  press(':');
  type('Filter commands', 'open the row');
  press('Enter');
  expect(router.location().selected).toBe(world.ids.items.raisedBed);
  await screen.findByRole('region', { name: 'Item details' });
  press(':');
  type('Filter commands', 'close top');
  press('Enter');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(router.location().selected).toBeNull();
});

it('runs commands without a shortcut and can open another dialog from the list', async () => {
  await openShell({ world, at: { name: 'area', areaId: world.ids.areas.bike } });
  press(':');
  type('Filter commands', 'select every');
  press('Enter');
  expect(screen.getByText(/^[1-9]\d* selected$/)).toBeTruthy();
  press(':');
  type('Filter commands', 'keyboard');
  press('Enter');
  expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeTruthy();
  press('?');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each(['f', 'F'])('%s turns the timeline’s full screen on and off, and is left to a text field', async (key) => {
  await openShell({ world, at: { name: 'timeline' } });
  press(key, { shiftKey: key === 'F' });
  expect(screen.getByText('Exit full screen')).toBeTruthy();
  press(key, { shiftKey: key === 'F' });
  expect(screen.getByText('Full screen')).toBeTruthy();
  focus(screen.getByLabelText('Search Atlas'));
  expect(press(key, { shiftKey: key === 'F' })).toBe(true);
  expect(screen.getByText('Full screen')).toBeTruthy();
});

it('leaves both characters to a text field', async () => {
  await openShell({ world });
  const field = screen.getByLabelText<HTMLInputElement>('Capture a thought');
  focus(field);
  for (const key of ['?', ':']) {
    expect(press(key, { shiftKey: true })).toBe(true);
    type('Capture a thought', field.value + key);
    expect(screen.queryByRole('dialog')).toBeNull();
  }
  expect(field.value).toBe('?:');
});
