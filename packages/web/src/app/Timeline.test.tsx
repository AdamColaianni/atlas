// @vitest-environment jsdom
import { cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { asPhone } from '../test/phone.js';
import { focus, openShell, press, settle } from '../test/shell.js';
import { createWorld, made, type World } from '../test/world.js';
import { enter, click } from './screen-fixture.js';
import Timeline from './Timeline.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
  vi.restoreAllMocks();
});
const run: World['runtime']['run'] = async (...call) => {
  const outcome = await world.runtime.run(...call);
  made(outcome);
  return outcome;
};

it('marks a finished deadline as Reopen and restores its empty box only after reopening', async () => {
  const id = world.ids.items.rearTire;
  await openShell({ world, at: { name: 'timeline' } });
  const box = () => document.getElementById('finish-due-' + id)!;
  const empty = box().innerHTML;
  fireEvent.click(box());
  await waitFor(() => expect(box().getAttribute('aria-label')).toBe('Reopen Replace the rear tire'));
  expect(box().innerHTML).not.toBe(empty);
  fireEvent.click(box());
  await waitFor(() => expect(box().getAttribute('aria-label')).toBe('Finish Replace the rear tire'));
  expect(box().innerHTML).toBe(empty);
});

it('expands a period in place and finishes each task without leaving the chart', async () => {
  const { items, periods } = world.ids;
  for (const nodeId of [items.rearTire, items.frontWheel])
    await run('setWindow', { nodeId, window: { kind: 'period', periodId: periods.spring } });
  const { router } = await openShell({ world, at: { name: 'timeline' } });
  const bike = within(screen.getByRole('group', { name: 'Bike' }));
  fireEvent.click(bike.getByRole('button', { name: /items · Spring 2027/ }));
  for (const id of [items.rearTire, items.frontWheel]) {
    const box = () => document.getElementById('finish-bar-' + id);
    fireEvent.click(box()!);
    await waitFor(() => expect(box()).toBeNull());
    expect((await world.facade.read('getNode', { nodeId: id })).node.status).toBe('done');
  }
  expect(router.location().route.name).toBe('timeline');
  expect(router.location().selected).toBeNull();
});

it('leaves the chart the whole space when neither list has entries', async () => {
  await run('markDone', { nodeId: world.ids.items.hoseSplitter });
  await openShell({ world, at: { name: 'timeline' } });
  expect(document.getElementById('timeline-attention')!.childElementCount).toBe(0);
});

it('pans and opens period lists after retry and reconnect', async () => {
  const router = await enter(world, { name: 'timeline' }, <Timeline phone={false} full={false} setFull={() => {}} />);
  expect(screen.getByText('Dated items', { selector: '.tllab' })).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Later'));
  await waitFor(() => expect(screen.queryByText('January 2027')).toBeNull());
  click('Today');
  await screen.findByText('January 2027');
  fireEvent.click(screen.getByLabelText('View list · Spring 2027'));
  expect(router.location().route).toEqual({ name: 'periods', periodId: world.ids.periods.spring });
});

it('groups each area’s marks under its name, each with its dates and its lock', async () => {
  const { ids } = world;
  await run('editNode', { nodeId: ids.topics.maintenance, privacy: 'none' });
  await run('editNode', { nodeId: ids.items.concert, privacy: 'none' });
  await openShell({ world, at: { name: 'timeline' } });
  const garden = within(screen.getByRole('group', { name: 'Garden' }));
  const bike = within(screen.getByRole('group', { name: 'Bike' }));
  expect(garden.getByRole('button', { name: 'Build the raised bed · Mar 8 – 14' })).toBeTruthy();
  expect(garden.getByRole('button', { name: 'Finished Wed, Mar 10 · Order compost' })).toBeTruthy();
  expect(garden.getByRole('button', { name: 'Slipped · Buy a hose splitter · Mar 5' }).title).toBe('Slipped · Buy a hose splitter · Mar 5');
  expect(bike.getByRole('button', { name: 'Replace the rear tire · Mar 1 – 31 · Private through Maintenance' })).toBeTruthy();
  expect(bike.getByRole('button', { name: /Due Tue, Mar 16.*Private through Maintenance.*Replace the rear tire/ })).toBeTruthy();
  const dated = within(screen.getByRole('group', { name: 'Dated items' }));
  expect(dated.getByRole('button', { name: /^Spring concert · .*Apr 24 · Private$/ })).toBeTruthy();
  expect(dated.getByRole('button', { name: /^Charity ride · .*Apr 9$/ })).toBeTruthy();
  // No raw date anywhere.
  for (const mark of document.querySelectorAll('#tlw [title], #tlw [aria-label]'))
    expect((mark.getAttribute('title') ?? '') + mark.getAttribute('aria-label')).not.toMatch(/\d{4}-\d\d-\d\d/);
});

it('marks yearly dates and birthdays in the chart and the month list', async () => {
  const { items } = world.ids;
  await run('editNode', { nodeId: items.maria, fields: { birthday: '1990-04-02' } });
  await run('editNode', { nodeId: items.charityRide, fields: { repeats: 'yearly' } });
  await openShell({ world, at: { name: 'timeline' } });
  const marks = within(screen.getByRole('group', { name: 'Dated items' }));
  expect(marks.getByRole('button', { name: /Maria.*Apr 2 · Birthday · Yearly/ }).textContent).toContain('Birthday · Yearly');
  expect(marks.getByRole('button', { name: /Charity ride.*Apr 9 · Yearly/ }).textContent).toContain('Yearly');
  expect(marks.getByRole('button', { name: /Spring concert/ }).textContent).not.toContain('Yearly');
  cleanup();
  const phone = asPhone();
  try {
    await openShell({ world, at: { name: 'timeline' } });
    expect(screen.getByRole('button', { name: /Apr 2.*Maria.*Birthday · Yearly/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Apr 9.*Charity ride · Yearly/ })).toBeTruthy();
  } finally {
    phone.restore();
  }
});

it('asks for nothing per dated mark', async () => {
  for (let one = 0; one < 5; one++)
    await run('createItem', { topicId: world.ids.topics.schedule, title: 'Rehearsal ' + one, itemType: 'date', fields: { date: '2027-04-0' + (one + 1) } });
  const asked = vi.spyOn(world.runtime.reads, 'subscribe');
  await openShell({ world, at: { name: 'timeline' } });
  await screen.findByRole('button', { name: /^Rehearsal 4/ });
  expect(asked.mock.calls.filter(([name]) => name === 'getNode')).toHaveLength(0);
});

it('on a phone lists what is overdue, each period with its counts, and dated items with their locks', async () => {
  const phone = asPhone();
  try {
    const { ids } = world;
    await run('setDeadline', { nodeId: ids.items.mowerBlade, deadline: '2027-03-01' });
    await run('editNode', { nodeId: ids.items.concert, privacy: 'none' });
    const { router } = await openShell({ world, at: { name: 'timeline' } });
    const overdue = within(screen.getByRole('region', { name: 'Overdue' }));
    expect(overdue.getByText('Sharpen the mower blade')).toBeTruthy();
    const spring = screen.getByRole('link', { name: /Spring 2027/ });
    expect(spring.textContent).toMatch(/Feb 18 – May 9.*\d+ scheduled · \d+ left/);
    expect(spring.className).toContain('current');
    const concert = screen.getByRole('button', { name: /Spring concert/ });
    expect(within(concert).getByLabelText('Private')).toBeTruthy();
    focus(overdue.getByText('Sharpen the mower blade').closest('button')!);
    press('d');
    press('d');
    await settle();
    expect((await world.facade.read('getNode', { nodeId: ids.items.mowerBlade })).node.isTrashed).toBe(true);
    fireEvent.click(concert);
    expect(router.location().selected).toBe(ids.items.concert);
  } finally {
    phone.restore();
  }
});
