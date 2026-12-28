// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorld, type World } from '../test/world.js';
import { button, focus, noDialog, node, openShell, panel, press, row, settle, type, use } from '../test/shell.js';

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

it('schedules a later week and a whole month from the same panel button', async () => {
  const id = world.ids.items.tomatoSeeds;
  await openShell({ world, selected: id });
  const opener = await screen.findByText('Later week or month…', { selector: '#detail button' });
  use(opener);
  const picker = within(screen.getByRole('dialog', { name: 'Later week or month' }));
  use(picker.getByLabelText('Next year'));
  use(picker.getByLabelText('Next year'));
  use(picker.getByLabelText('September 2029'));
  use(picker.getByText('Week of Sep 3, 2029'));
  await noDialog();
  await waitFor(() => expect(opener.textContent).toBe('Week of Sep 3, 2029'));
  expect(opener.getAttribute('aria-pressed')).toBe('true');
  expect(await node(world, id)).toMatchObject({ windowKind: 'week', windowStart: '2029-09-03' });
  use(opener);
  use(button('All of September 2029'));
  await noDialog();
  await waitFor(() => expect(opener.textContent).toBe('September 2029'));
  expect(await node(world, id)).toMatchObject({ windowKind: 'month', windowStart: '2029-09-01' });
});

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

  it('sets, changes and clears the only due field on a routine, independently of its window', async () => {
    const id = world.ids.items.oilChain;
    await openShell({ world, selected: id });
    const input = await screen.findByLabelText<HTMLInputElement>('Next due');
    expect(input.type).toBe('date');
    expect(input.id).toBe('deadline');
    expect(within(panel()).getByText('No date set')).toBeTruthy();
    expect(field('Or a single date')).toBeTruthy();
    type('Next due', '2027-03-09');
    fireEvent.blur(input);
    await within(panel()).findByText('Overdue', { selector: '.due.late' });
    expect((await node(world, id)).deadline).toBe('2027-03-09');
    expect(within(panel()).queryByText('Deadline')).toBeNull();
    expect(panel().querySelectorAll('#deadline')).toHaveLength(1);
    expect(panel().querySelectorAll('input[type="date"]')).toHaveLength(3); // Last done, Next due, single-day window
    focus(input);
    type('Next due', '2027-03-25');
    press('Enter');
    await waitFor(() => expect(within(panel()).queryByText('Overdue')).toBeNull());
    expect((await node(world, id)).deadline).toBe('2027-03-25');
    fireEvent.click(screen.getByLabelText('Clear next due'));
    await within(panel()).findByText('No date set');
    expect((await node(world, id)).deadline).toBeNull();
    expect(input.value).toBe('');
  });

  it('moves the weekly due date in the same row and field when logged for the first time', async () => {
    const { id } = world.engine.run('createItem', {
      topicId: world.ids.topics.tools,
      title: 'Water the beds',
      itemType: 'routine',
      fields: { rhythm: 'weekly' },
    });
    world.engine.run('setDeadline', { nodeId: id, deadline: '2027-03-02' });
    await openShell({ world, at: { name: 'types', type: 'routine' }, selected: id });
    const input = await screen.findByLabelText<HTMLInputElement>('Next due');
    const line = row('Water the beds');
    expect(input.value).toBe('2027-03-02');
    expect(within(line).getByText('Overdue · Next due Tue, Mar 2', { selector: '.due.late' })).toBeTruthy();
    expect(within(line).getByText(/Weekly · Never done/)).toBeTruthy();
    fireEvent.click(button('Done today', panel()));
    await within(line).findByText('Next due Wed, Mar 17');
    expect(within(line).getByText('Weekly · Last done Wed, Mar 10')).toBeTruthy();
    await waitFor(() => expect(input.value).toBe('2027-03-17'));
    expect(field('Next due')).toBe(input);
    expect(row('Water the beds')).toBe(line);
    expect(within(panel()).queryByText('Overdue')).toBeNull();
    expect(field('Last done').value).toBe('2027-03-10');
  });

  it('switches yearly repetition on and off without losing the stored date', async () => {
    const id = world.ids.items.charityRide;
    world.engine.run('editNode', { nodeId: id, fields: { date: '2024-03-01' } });
    await openShell({ world, at: { name: 'types', type: 'date' }, selected: id });
    const toggle = await screen.findByRole('switch', { name: 'Repeats every year', checked: false });
    const line = row('Charity ride');
    expect(within(panel()).getByText('One-time date')).toBeTruthy();
    expect(within(panel()).queryByText(/^Next ·/)).toBeNull();
    fireEvent.click(toggle);
    await within(panel()).findByText('Next · Wed, Mar 1, 2028');
    expect(field('Date').value).toBe('2024-03-01');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    await within(line).findByText('Yearly');
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    expect(within(panel()).queryByText(/^Next ·/)).toBeNull();
    await waitFor(() => expect(within(line).queryByText('Yearly')).toBeNull());
    expect((await node(world, id)).fields['date']).toBe('2024-03-01');
  });

  it('keeps a birthday and shows its next occurrence without a switch', async () => {
    const id = world.ids.items.maria;
    world.engine.run('editNode', { nodeId: id, fields: { birthday: '1992-02-29' } });
    await openShell({ world, selected: id });
    const birthday = await screen.findByText('Birthday', { selector: '#detail dt' });
    const dates = within(birthday.nextElementSibling as HTMLElement);
    expect(dates.getByText('Sat, Feb 29, 1992')).toBeTruthy();
    const next = within(panel()).getByText('Next', { selector: 'dt' });
    const occurrence = within(next.nextElementSibling as HTMLElement);
    expect(occurrence.getByText('Tue, Feb 29, 2028')).toBeTruthy();
    expect(occurrence.getByText('Yearly')).toBeTruthy();
    expect(screen.queryByRole('switch', { name: 'Repeats every year' })).toBeNull();
  });

  it('sets yearly before entering a date, then types and clears it right on the item', async () => {
    const { id } = world.engine.run('createItem', { topicId: world.ids.topics.tools, title: 'Open day', itemType: 'date' });
    await openShell({ world, selected: id });
    const date = await screen.findByLabelText<HTMLInputElement>('Date');
    expect(date.type).toBe('date');
    const toggle = screen.getByRole('switch', { name: 'Repeats every year', checked: false });
    use(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    focus(date);
    type('Date', '2028-02-29');
    press('Enter');
    await within(panel()).findByText('Next · Tue, Feb 29, 2028');
    expect((await node(world, id)).fields).toMatchObject({ date: '2028-02-29', repeats: 'yearly' });
    type('Date', '2028-03-01');
    press('Escape');
    expect(field('Date').value).toBe('2028-02-29');
    type('Date', '');
    fireEvent.blur(date);
    await waitFor(async () => expect((await node(world, id)).fields['date'] == null).toBe(true));
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    use(button('Item settings'));
    use(button('Edit details'));
    expect(within(screen.getByRole('dialog')).queryByLabelText('Date')).toBeNull();
  });

  it('keeps the saved date when an impossible one is typed, on Enter and on leaving the field', async () => {
    const id = world.ids.items.charityRide;
    world.engine.run('editNode', { nodeId: id, fields: { date: '2027-02-28' } });
    await openShell({ world, selected: id });
    const date = await screen.findByLabelText<HTMLInputElement>('Date');
    focus(date);
    // February 31, as a browser holds it: no value, and bad input. jsdom has no half-typed date.
    type('Date', '');
    const half = vi.spyOn(date, 'validity', 'get').mockReturnValue({ ...date.validity, badInput: true, valid: false });
    press('Enter');
    await settle();
    expect((await node(world, id)).fields['date']).toBe('2027-02-28');
    expect(date.value).toBe('2027-02-28');
    type('Date', '');
    fireEvent.blur(date);
    half.mockRestore();
    await settle();
    expect(date.value).toBe('2027-02-28');
    expect((await node(world, id)).fields['date']).toBe('2027-02-28');
  });

  it('limits Last done to today on Enter and blur without limiting Next due', async () => {
    const id = world.ids.items.oilChain;
    await openShell({ world, selected: id });
    const input = await screen.findByLabelText<HTMLInputElement>('Last done');
    expect(input.max).toBe('2027-03-10');
    expect(field('Next due').max).toBe('');
    focus(input);
    type('Last done', '2027-03-11');
    expect(input.validity.rangeOverflow).toBe(true);
    press('Enter');
    fireEvent.blur(input);
    await settle();
    expect(input.value).toBe('2027-03-10');
    expect((await world.facade.read('getNode', { nodeId: id })).routineLog).toHaveLength(1);
  });

  it('shows the usual refusal if the allowed day changes while Last done is open', async () => {
    const { id } = world.engine.run('createItem', { topicId: world.ids.topics.tools, title: 'Check the shed', itemType: 'routine' });
    await openShell({ world, selected: id });
    const input = await screen.findByLabelText<HTMLInputElement>('Last done');
    world.now = new Date('2027-03-09T15:00:00.000Z');
    type('Last done', input.max);
    fireEvent.blur(input);
    await within(panel()).findByText('That day hasn’t come yet. Choose today or an earlier one.', { selector: '.notice' });
    expect((await world.facade.read('getNode', { nodeId: id })).routineLog).toHaveLength(0);
  });

  it('a routine’s “Last done” saves on Enter and cannot be emptied', async () => {
    const id = world.ids.items.oilChain;
    world.now = new Date('2027-03-12T15:00:00.000Z');
    await openShell({ world, selected: id });
    await screen.findByLabelText('Last done');
    const saved = field('Last done').value;
    type('Last done', '');
    fireEvent.blur(field('Last done'));
    expect(field('Last done').value).toBe(saved);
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
