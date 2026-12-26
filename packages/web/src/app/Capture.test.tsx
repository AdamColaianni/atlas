// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CaptureProvider, Router } from '../index.js';
import { createSyncedWorld, createWorld } from '../test/world.js';
import { providers } from '../test/render.js';
import { Shell } from './App.js';
import { button, capture, focus, losingAnswers, noDialog, openShell, press, settle } from '../test/shell.js';

afterEach(cleanup);

it('keeps the Atlas note apart from the words in placement and in the erase chooser', async () => {
  const world = await createSyncedWorld();
  try {
    const { engine } = world.laptop;
    const text = 'Buy a hose splitter';
    const area = engine.run('createArea', { title: 'Garden', areaKind: 'area' });
    const topic = engine.run('createTopic', { title: 'Tools', areaId: area.id });
    const item = engine.run('createItem', { topicId: topic.id, title: text });
    const first = engine.run('captureThought', { text: 'Another splitter' });
    engine.run('resolveAsSame', { thoughtId: first.thought.id, nodeId: item.id });
    const old = engine.run('createItem', { topicId: topic.id, title: 'Old order' });
    await world.settle();
    // While the laptop is offline, the target of its placement goes to the trash.
    engine.stop();
    const { thought } = engine.run('captureThought', { text });
    engine.run('resolveAsSame', { thoughtId: thought.id, nodeId: old.id });
    world.server.runDirect('trashNode', { nodeId: old.id });
    engine.start();
    await world.settle();
    window.history.replaceState(null, '', '#inbox');
    const router = new Router(window);
    render(
      <CaptureProvider delayMs={0}>
        <Shell />
      </CaptureProvider>,
      { wrapper: providers(world.runtime, router) },
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Place ' + text }));
    const placement = within(await screen.findByRole('dialog'));
    const note = placement.getByText('Note from Atlas').parentElement!;
    expect(note.textContent).toContain('It is in the trash.');
    expect(note.textContent).not.toContain(text);
    fireEvent.click((await placement.findAllByText('Same'))[0]!);
    await noDialog();
    act(() => router.select(item.id));
    fireEvent.click(await screen.findByText('Item settings'));
    fireEvent.click(screen.getByText(/^Erase a secret/));
    const choices = within(screen.getByRole('radiogroup', { name: 'Which original thought?' }));
    const original = choices.getByText(text).closest('label')!;
    expect(within(original).getByText('Note from Atlas').parentElement?.textContent).toBe(note.textContent);
  } finally {
    cleanup();
    world.close();
  }
});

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
    ['Add to notes', 'Added to the notes for “Replace the rear tire”.'],
    ['Link as new', 'Created next to the related item, and linked to it.'],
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
