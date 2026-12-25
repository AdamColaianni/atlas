// @vitest-environment jsdom
import { cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asPhone } from '../test/phone.js';
import { noDialog, node, openShell, settle, type } from '../test/shell.js';
import { createWorld, made, type World } from '../test/world.js';
import { enter, click, fill } from './screen-fixture.js';
import Periods from './Periods.js';

it('edits a period with the count of affected entries after retry and reconnect', async () => {
  const world = createWorld();
  try {
    await enter(world, { name: 'periods' }, <Periods />);
    fireEvent.click(screen.getByLabelText('Edit Spring 2027'));
    expect(screen.getByText(/moves .*scheduled/)).toBeTruthy();
    fill('Name', 'This spring');
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save changes' }).disabled).toBe(false));
    click('Save changes');
    await screen.findByText('This spring');
  } finally {
    cleanup();
    world.close();
  }
});

describe('in the shell', () => {
  let world: World;
  beforeEach(() => {
    world = createWorld();
  });
  afterEach(() => {
    cleanup();
    world.close();
  });
  const periods = async () =>
    (await world.facade.read('listPeriods', { includeArchived: true })).map((one) => [one.title, one.startDate, one.endDate, one.archivedAt !== null]);
  const spring = async () => (await world.facade.read('listPeriods', {})).find((one) => one.id === world.ids.periods.spring)!;
  const undo = async () => {
    fireEvent.click(await screen.findByText('Undo', { selector: '#back' }));
    await settle();
  };
  const run: World['runtime']['run'] = async (...call) => {
    const outcome = await world.runtime.run(...call);
    made(outcome);
    await settle();
    return outcome;
  };
  const fall = () => {
    type('Name', 'Fall 2027');
    type('Start date', '2027-09-01');
    type('End date', '2027-11-30');
  };

  it.each([false, true])('makes a period and archives it, each undone (phone: %s)', async (small) => {
    const phone = small ? asPhone() : null;
    try {
      await openShell({ world, at: { name: 'periods' } });
      const before = await periods();
      click('New period');
      fall();
      click('Create period');
      await noDialog();
      fireEvent.click(await screen.findByLabelText('Edit Fall 2027'));
      click('Archive period');
      await noDialog();
      await screen.findByRole('heading', { name: 'Archived' });
      expect(await periods()).toEqual(expect.arrayContaining([['Fall 2027', '2027-09-01', '2027-11-30', true]]));
      await undo();
      expect(await periods()).toEqual(expect.arrayContaining([['Fall 2027', '2027-09-01', '2027-11-30', false]]));
      expect(await periods()).toHaveLength(before.length + 1);
    } finally {
      phone?.restore();
    }
  });

  it('keeps a name given elsewhere while its dates are edited, and says what the dates move now', async () => {
    await openShell({ world, at: { name: 'periods' } });
    fireEvent.click(screen.getByLabelText('Edit Spring 2027'));
    const note = () => screen.getByText(/^Changing the dates moves/).textContent;
    const before = note();
    type('End date', '2027-06-01');
    await run('editPeriod', { periodId: world.ids.periods.spring, title: 'Spring term 2027' });
    await run('setWindow', { nodeId: world.ids.items.shears, window: { kind: 'period', periodId: world.ids.periods.spring } });
    expect(note()).not.toBe(before);
    expect(screen.getByLabelText<HTMLInputElement>('End date').value).toBe('2027-06-01');
    click('Save changes');
    await noDialog();
    expect(await spring()).toMatchObject({ title: 'Spring term 2027', endDate: '2027-06-01' });
  });

  it('opened from a project’s settings makes a new period, and takes back nothing changed elsewhere', async () => {
    const { ids } = world;
    await openShell({ world, at: { name: 'area', areaId: ids.areas.garden } });
    fireEvent.click(screen.getByLabelText('Settings for Spring planting'));
    fireEvent.click(await screen.findByText('New period'));
    fall();
    await run('editPeriod', { periodId: ids.periods.spring, title: 'Spring term 2027' });
    await run('renameNode', { nodeId: ids.topics.planting, title: 'Planting' });
    await run('setDeadline', { nodeId: ids.topics.planting, deadline: '2027-10-01' });
    expect(within(screen.getByRole('dialog')).getByText('Schedule “Planting” for this period.')).toBeTruthy();
    click('Create and select');
    await noDialog();
    expect((await spring()).title).toBe('Spring term 2027');
    expect(await node(world, ids.topics.planting)).toMatchObject({ title: 'Planting', deadline: '2027-10-01', effectiveStart: '2027-09-01' });
    await undo();
    expect(await node(world, ids.topics.planting)).toMatchObject({ periodId: ids.periods.spring });
    expect((await periods()).map(([name]) => name)).not.toContain('Fall 2027');
  });
});
