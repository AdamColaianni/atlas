// @vitest-environment jsdom
import { act, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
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

it('opens a deadline without finishing its task', async () => {
  const { router } = await openShell({ world, at: { name: 'timeline' } });
  const bike = within(screen.getByRole('group', { name: 'Bike' }));
  expect(bike.queryByRole('button', { name: /^Finish / })).toBeNull();
  fireEvent.click(bike.getByRole('button', { name: /Due Tue, Mar 16.*Replace the rear tire/ }));
  expect(router.location().selected).toBe(world.ids.items.rearTire);
  await screen.findByText('Item settings');
});

it('opens the scheduled work for just the month clicked on the timeline', async () => {
  await run('setWindow', { nodeId: world.ids.items.frontWheel, window: { kind: 'month', month: '2027-04' } });
  const { router } = await openShell({ world, at: { name: 'timeline' } });
  const march = screen.getByRole('link', { name: 'View list · March 2027' });
  expect(march.getAttribute('href')).toBe('#periods/2027-03');
  fireEvent.click(march);
  const left = within(await screen.findByRole('region', { name: 'Left to do' }));
  expect(left.getByText('Replace the rear tire')).toBeTruthy();
  expect(screen.queryByText('True the front wheel')).toBeNull();
  expect(router.location().route).toEqual({ name: 'periods', month: '2027-03' });
});

it('lists on a month’s page what the timeline shows under that month, from no area’s tree', async () => {
  const { items, periods } = world.ids;
  await run('setDeadline', { nodeId: items.mowerBlade, deadline: '2027-04-20' });
  await run('setWindow', { nodeId: items.frontWheel, window: { kind: 'period', periodId: periods.summer } });
  await run('markDone', { nodeId: items.tomatoSeeds, doneAt: '2027-02-10T12:00:00.000Z' });
  const { router } = await openShell({ world, at: { name: 'timeline' } });
  await settle();
  const asked = vi.spyOn(world.runtime.reads, 'subscribe');
  const open = async (month: string, name: string) => {
    act(() => router.navigate({ name: 'periods', month }));
    await screen.findByRole('heading', { name });
    const titles = (region: string) => Array.from(screen.getByRole('region', { name: region }).querySelectorAll('.tt'), (title) => title.firstChild!.textContent);
    return { left: titles('Left to do'), finished: titles('Finished') };
  };
  const due = 'Sharpen the mower blade', long = 'True the front wheel', done = 'Start tomato seeds indoors';
  const february = await open('2027-02', 'February 2027');
  expect(february).toEqual({ left: [], finished: [done] });
  // What runs now is under this month, once. What has slipped is not.
  const march = await open('2027-03', 'March 2027');
  expect(march.left).toEqual(expect.arrayContaining(['Spring planting', 'Build the raised bed', 'Replace the rear tire']));
  expect(march.left).toHaveLength(new Set(march.left).size);
  for (const title of [due, long, done, 'Buy a hose splitter', 'Oil the chain']) expect(march.left).not.toContain(title);
  expect(march.finished.toSorted()).toEqual(['Order compost', 'Patch the inner tube']);
  const april = await open('2027-04', 'April 2027');
  expect(april).toEqual({ left: ['Charity ride', due, 'Spring concert'], finished: [] });
  expect((await open('2027-05', 'May 2027')).left).toEqual([long]);
  expect((await open('2027-06', 'June 2027')).left).toEqual([]);
  expect(asked.mock.calls.filter(([name]) => name === 'getTimeline')).not.toHaveLength(0);
  expect(asked.mock.calls.filter(([name]) => name === 'getAreaTree')).toHaveLength(0);
});

it('opens the area from a grouped period bar', async () => {
  const { areas, items, periods } = world.ids;
  for (const nodeId of [items.rearTire, items.frontWheel])
    await run('setWindow', { nodeId, window: { kind: 'period', periodId: periods.spring } });
  const { router } = await openShell({ world, at: { name: 'timeline' } });
  const bike = within(screen.getByRole('group', { name: 'Bike' }));
  const group = bike.getByRole('button', { name: /items · Spring 2027/ });
  expect(group.hasAttribute('aria-expanded')).toBe(false);
  fireEvent.click(group);
  expect(router.location().route).toEqual({ name: 'area', areaId: areas.bike });
  expect(router.location().selected).toBeNull();
  await screen.findByText('Area settings');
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

it('keeps the three newest finishes on one day and opens the others from one keyboard stop', async () => {
  // Bike already has one finish today.
  for (let i = 1; i <= 8; i++) {
    world.now = new Date(world.now.getTime() + 1000);
    const { id } = world.engine.run('createItem', { topicId: world.ids.topics.maintenance, title: 'Repair ' + i, itemType: 'task' });
    world.engine.run('markDone', { nodeId: id });
  }
  const { router } = await openShell({ world, at: { name: 'timeline' } });
  const bike = within(screen.getByRole('group', { name: 'Bike' }));
  const dots = bike.getAllByRole('button', { name: /^Finished / });
  expect(dots.map((dot) => dot.title.split(' · ')[1])).toEqual(['Repair 8', 'Repair 7', 'Repair 6']);
  const more = bike.getByRole('button', { name: /\+6 more finished items/ });
  expect(more.textContent).toBe('+6');
  focus(dots[2]!);
  press('j');
  expect(document.activeElement).toBe(more);
  press('o');
  const list = within(await screen.findByRole('dialog'));
  // Ticked off by mistake: it is opened again from here, and is one fewer.
  fireEvent.click(list.getByRole('button', { name: 'Reopen Repair 1' }));
  await waitFor(() => expect(list.queryByText('Repair 1')).toBeNull());
  expect(bike.getByText('+5')).toBeTruthy();
  fireEvent.click(list.getByText('Patch the inner tube').closest('button')!);
  expect(router.location().selected).toBe(world.ids.items.innerTube);
  expect(screen.queryByRole('dialog')).toBeNull();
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
