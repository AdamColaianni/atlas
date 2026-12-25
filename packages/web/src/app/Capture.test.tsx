// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CaptureProvider } from '../index.js';
import { createWorld } from '../test/world.js';
import { providers } from '../test/render.js';
import { Shell } from './App.js';
import { button, capture, focus, losingAnswers, noDialog, openShell, press, settle } from '../test/shell.js';

afterEach(cleanup);

it.each([
  ['findMatches', 'matches'],
  ['getAreaTree', 'areas and topics'],
])('keeps an interrupted %s in capture and retries without losing the draft', async (name, label) => {
  const world = createWorld();
  try {
    window.history.replaceState(null, '', '#next');
    render(
      <CaptureProvider delayMs={0}>
        <Shell />
      </CaptureProvider>,
      { wrapper: providers(world.runtime) },
    );
    await screen.findByText('Build the raised bed');
    world.channel.serve((request) => {
      if (request && typeof request === 'object' && 'name' in request && request.name === name && 'id' in request)
        world.channel.deliver({ kind: 'reply', id: request.id, ok: false, error: { code: 'invalid_input', message: 'Read interrupted.' } });
      else world.host.handle(request);
    });
    fireEvent.change(screen.getByLabelText('Capture a thought'), { target: { value: 'Sharpen the mower blade' } });
    fireEvent.click(screen.getByLabelText('Review thought'));
    await screen.findByText(new RegExp('load ' + label));
    world.channel.serve((request) => world.host.handle(request));
    fireEvent.click(screen.getByText('Retry'));
    await waitFor(() => expect(screen.queryByText('Retry')).toBeNull());
    expect(screen.getByRole('dialog').textContent).toContain('Sharpen the mower blade');
  } finally {
    cleanup();
    world.close();
  }
});

describe('after an answer', () => {
  it('says where the thing went and opens it beside the same screen, with the capture field ready for the next', async () => {
    const { world, router } = await openShell({ at: { name: 'areas' } });
    try {
      const screenBefore = router.location().route;
      await capture('Sketch oak trees');
      fireEvent.click(button('Place as new'));
      await noDialog();
      const note = document.getElementById('toast')!;
      expect(note.textContent).toBe('Placed in Garden › Spring planting.');
      expect(note.getAttribute('role')).toBe('status');
      expect(router.location().route).toEqual(screenBefore);
      await within(await screen.findByRole('region', { name: 'Item details' })).findByRole('heading', { name: 'Sketch oak trees' });
      await settle();
      expect(document.activeElement).toBe(screen.getByLabelText('Capture a thought'));
    } finally {
      world.close();
    }
  });

  it.each([
    ['Same', 'Counted as a repeat (×1). Nothing new was created.'],
    ['Part of it', 'Added to the notes for “Replace the rear tire”.'],
    ['Related', 'Created next to the related item, and linked to it.'],
    ['Decide later in Inbox', 'Waiting in the Inbox.'],
  ])('%s says so, for a moment', async (label, message) => {
    const { world, router } = await openShell();
    try {
      const dialog = await capture('Replace the rear tire soon');
      fireEvent.click(within(dialog).getAllByText(label, { selector: 'button' })[0]!);
      await waitFor(() => expect(document.getElementById('toast')!.textContent).toBe(message));
      expect(router.location().route.name).toBe('next');
      expect(router.location().selected === null).toBe(label.startsWith('Decide'));
      await waitFor(() => expect(document.getElementById('toast')!.textContent).toBe(''), { timeout: 4000 });
    } finally {
      world.close();
    }
  });

  it('from the Inbox, says so and stays on the Inbox with nothing opened', async () => {
    const { world, router } = await openShell({ at: { name: 'inbox' } });
    try {
      focus(screen.getAllByText('Place…')[0]!);
      fireEvent.click(screen.getAllByText('Place…')[0]!);
      await waitFor(() => expect(button('Place as new').disabled).toBe(false));
      fireEvent.click(button('Place as new'));
      await noDialog();
      expect(document.getElementById('toast')!.textContent).toMatch(/^Placed in /);
      expect(router.location()).toEqual({ route: { name: 'inbox' }, selected: null });
      // The thought that had focus is gone: the next one has it.
      await waitFor(() => expect(document.querySelectorAll('.inbox')).toHaveLength(2));
      await waitFor(() => expect(document.activeElement).toBe(document.querySelector('.inbox .core')));
    } finally {
      world.close();
    }
  });
});

it('opens “+ New…” when it is chosen, and not when the arrow keys pass over it', async () => {
  const { world } = await openShell();
  try {
    const dialog = await capture('Sketch oak trees');
    const place = button('Place as new');
    for (const [label, name] of [
      ['Area', 'New area'],
      ['Topic', 'New topic'],
    ] as const) {
      const list = within(dialog).getByLabelText<HTMLSelectElement>(label);
      const before = list.value;
      fireEvent.keyDown(list, { key: 'ArrowDown' });
      fireEvent.change(list, { target: { value: '+' } });
      fireEvent.keyUp(list, { key: 'ArrowDown' });
      expect(screen.queryByRole('dialog', { name })).toBeNull();
      expect([list.value, place.disabled]).toEqual(['+', true]);
      fireEvent.keyDown(list, { key: 'ArrowUp' });
      fireEvent.change(list, { target: { value: before } });
      fireEvent.keyUp(list, { key: 'ArrowUp' });
      expect([list.value, place.disabled]).toEqual([before, false]);
      fireEvent.keyDown(list, { key: 'End' });
      fireEvent.change(list, { target: { value: '+' } });
      fireEvent.keyUp(list, { key: 'End' });
      fireEvent.keyDown(list, { key: 'Enter' });
      await screen.findByRole('dialog', { name });
      press('Escape');
      await waitFor(() => expect(screen.queryByRole('dialog', { name })).toBeNull());
      expect(list.value).toBe(before);
      // The pointer, or Enter in the open list, chooses it at once.
      fireEvent.change(list, { target: { value: '+' } });
      await screen.findByRole('dialog', { name });
      press('Escape');
      await waitFor(() => expect(screen.queryByRole('dialog', { name })).toBeNull());
    }
  } finally {
    cleanup();
    world.close();
  }
});

it('shows a refusal beside the match it is about, also when the keyboard gave the answer', async () => {
  const { world } = await openShell();
  try {
    const dialog = await capture('rear tire front wheel');
    const cards = () => Array.from(dialog.querySelectorAll<HTMLElement>('.cand'));
    expect(cards().length).toBeGreaterThan(1);
    world.channel.serve((request) => {
      if (request && typeof request === 'object' && 'name' in request && request.name === 'resolveAsSame' && 'id' in request)
        world.channel.deliver({ kind: 'reply', id: request.id, ok: false, error: { code: 'invalid_input', message: 'Refused.' } });
      else world.host.handle(request);
    });
    const [first, second] = cards();
    fireEvent.click(within(second!).getByText('Same'));
    await waitFor(() => expect(second!.querySelector('.notice')).toBeTruthy());
    focus(first!);
    press('Enter');
    await waitFor(() => expect(first!.querySelector('.notice')).toBeTruthy());
    expect(dialog.querySelectorAll('.notice')).toHaveLength(1);
  } finally {
    cleanup();
    world.close();
  }
});

it('says a thought may have been saved when no answer comes, and stores it once', async () => {
  const world = createWorld();
  const copy = losingAnswers(world);
  try {
    await openShell({ world, runtime: copy.runtime });
    const dialog = await capture('Sketch oak trees');
    copy.lose(true);
    fireEvent.click(button('Decide later in Inbox'));
    await within(dialog).findByText(/may have applied/);
    copy.lose(false);
    fireEvent.click(button('Decide later in Inbox'));
    await noDialog();
    expect((await world.facade.read('listInbox')).filter((thought) => thought.text === 'Sketch oak trees')).toHaveLength(1);
  } finally {
    cleanup();
    copy.close();
    world.close();
  }
});
