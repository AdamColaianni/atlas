// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from '../test/world.js';
import { button, focus, noDialog, node, openShell, panel, press, settle, type } from '../test/shell.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});
const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label);
const events = async (nodeId: string) => (await world.facade.read('getNode', { nodeId })).history.filter((event) => event.entity === 'nodes').length;

describe('a date in the panel', () => {
  it.each([
    ['Or a single date', 'windowStart'],
    ['Deadline', 'deadline'],
  ] as const)('%s: Enter saves once, and leaving the field saves', async (label, column) => {
    const id = world.ids.items.tomatoSeeds;
    await openShell({ world, selected: id });
    await screen.findByLabelText(label);
    const before = await events(id);
    focus(field(label));
    type(label, '2027-04-12');
    press('Enter');
    await waitFor(async () => expect((await node(world, id))[column]).toBe('2027-04-12'));
    // Leaving right after Enter does not send it twice.
    type(label, '2027-04-13');
    press('Enter');
    fireEvent.blur(field(label));
    await waitFor(async () => expect((await node(world, id))[column]).toBe('2027-04-13'));
    await settle();
    expect(await events(id)).toBe(before + 2);
    type(label, '2027-04-14');
    fireEvent.blur(field(label));
    await waitFor(async () => expect((await node(world, id))[column]).toBe('2027-04-14'));
  });

  it('Escape puts the saved date back and keeps the panel, and closes the panel when nothing was typed', async () => {
    const id = world.ids.items.rearTire;
    const { router } = await openShell({ world, selected: id });
    await screen.findByLabelText('Deadline');
    const saved = field('Deadline').value;
    focus(field('Deadline'));
    type('Deadline', '2027-05-01');
    press('Escape');
    expect(field('Deadline').value).toBe(saved);
    expect(router.location().selected).toBe(id);
    fireEvent.blur(field('Deadline'));
    await settle();
    expect((await node(world, id)).deadline).toBe(saved);
    press('Escape');
    expect(router.location().selected).toBeNull();
  });

  it('keeps what is being typed when the date is changed elsewhere', async () => {
    const id = world.ids.items.rearTire;
    await openShell({ world, selected: id });
    await screen.findByLabelText('Deadline');
    type('Deadline', '2027-05-01');
    await world.runtime.run('setDeadline', { nodeId: id, deadline: '2027-06-01' });
    await screen.findByText(/Due .*Jun 1/, { selector: '#detail .due' });
    expect(field('Deadline').value).toBe('2027-05-01');
  });

  it('a routine’s “Last done” saves on Enter and cannot be emptied', async () => {
    const id = world.ids.items.oilChain;
    await openShell({ world, selected: id });
    await screen.findByLabelText('Last done');
    const saved = field('Last done').value;
    type('Last done', '');
    fireEvent.blur(field('Last done'));
    expect(field('Last done').value).toBe(saved);
    world.now = new Date('2027-03-12T15:00:00.000Z');
    focus(field('Last done'));
    type('Last done', '2027-03-11');
    press('Enter');
    await waitFor(async () => expect((await world.facade.read('getNode', { nodeId: id })).routineLog[0]?.doneAt).toContain('2027-03-11'));
  });
});

describe('a slipped thing scheduled in the panel has its slip counted', () => {
  it.each([
    ['a window', () => fireEvent.click(button('Next week', panel())), { windowKind: 'week' }],
    [
      'a single date',
      () => {
        type('Or a single date', '2027-03-22');
        fireEvent.blur(field('Or a single date'));
      },
      { windowStart: '2027-03-22' },
    ],
    ['Clear', () => fireEvent.click(screen.getByLabelText('Clear window')), { windowKind: null }],
    [
      'a new period',
      () => {
        fireEvent.click(button('New period'));
        type('Name', 'Day off');
        type('Start date', '2027-04-01');
        type('End date', '2027-04-02');
        fireEvent.click(button('Create and select'));
      },
      { windowKind: 'period' },
    ],
  ])('by %s', async (_, choose, after) => {
    const id = world.ids.items.hoseSplitter;
    await openShell({ world, selected: id });
    await screen.findByText('When will you get to it?');
    choose();
    await waitFor(async () => expect(await node(world, id)).toMatchObject({ ...after, slipCount: 1, slipped: false }));
    await noDialog();
  });
});
