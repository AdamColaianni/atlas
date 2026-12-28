// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CaptureProvider, Router, forgetDevicePreferences } from '../index.js';
import { providers } from '../test/render.js';
import { createWorld, made, type World } from '../test/world.js';
import { Shell } from './App.js';

let world: World;
let router: Router;
beforeEach(() => {
  window.history.replaceState(null, '', '#next');
  forgetDevicePreferences();
  world = createWorld();
  router = new Router(window);
});
afterEach(() => {
  cleanup();
  world.close();
});
async function show() {
  render(
    <CaptureProvider delayMs={0}>
      <Shell />
    </CaptureProvider>,
    { wrapper: providers(world.runtime, router) },
  );
  await screen.findByText('Build the raised bed');
}
function click(label: string) {
  fireEvent.click(screen.getByText(label, { selector: 'button' }));
}
const node = (nodeId: string) => world.facade.read('getNode', { nodeId });
const escape = () => fireEvent.keyDown(document, { key: 'Escape' });
async function capture(text: string) {
  const input = screen.getByLabelText('Capture a thought');
  fireEvent.change(input, { target: { value: text } });
  fireEvent.click(screen.getByLabelText('Review thought'));
  const dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(dialog.textContent).not.toContain('Looking for matches'));
  return within(dialog);
}
async function closed() {
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
}

it('keeps one quiet connection line outside the header, including in full screen', async () => {
  await show();
  const line = document.querySelector('main > .connection-line')!;
  const mark = (now: Parameters<typeof world.runtime.syncMark.set>[0]) => act(() => world.runtime.syncMark.set(now));
  // The style gives the line room only while it is not :empty.
  const empty = () => line.matches(':empty');
  mark('connected');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
    // A connection that comes straight back says nothing, and each drop counts from its own start.
    for (let drop = 0; drop < 3; drop++) {
      mark('offline');
      wait(1500);
      expect(empty()).toBe(true);
      mark('connected');
    }
    // A stopped sync is said at once, and stays while the app tries again.
    mark('server-behind');
    expect(line.textContent).toBe('Server is behind this device · Sync stopped');
    mark('offline');
    wait(1500);
    expect(line.textContent).toBe('Server is behind this device · Sync stopped');
    wait(1000);
    expect(line.textContent).toBe('Offline · Saved here');
  } finally {
    vi.useRealTimers();
  }
  fireEvent.keyDown(document, { key: 'g' });
  fireEvent.keyDown(document, { key: 't' });
  fireEvent.click(await screen.findByText('Full screen'));
  expect(document.querySelector('.app.full main > .connection-line')).toBe(line);
  mark('connected');
  expect(empty()).toBe(true);
  expect(document.querySelector('.connection-line')).toBe(line);
});

it('routes by destination, keyboard and search, and keeps the rail width', async () => {
  await show();
  const nav = within(screen.getByRole('navigation', { name: 'Screens' }));
  expect(nav.getByLabelText('Inbox 3')).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Collapse navigation'));
  expect(screen.getByLabelText('Expand navigation').getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(nav.getByLabelText('Garden'));
  await screen.findByRole('heading', { name: 'Garden' });
  fireEvent.keyDown(document, { key: 'g' });
  fireEvent.keyDown(document, { key: 't' });
  expect(router.location().route.name).toBe('timeline');
  const search = screen.getByLabelText('Search Atlas');
  fireEvent.change(search, { target: { value: 'apple' } });
  fireEvent.submit(search.closest('form')!);
  expect(router.location().route).toEqual({ name: 'search', query: 'apple' });
  expect(screen.getByLabelText('Expand navigation')).toBeTruthy();
});

it('adds, removes, finishes and undoes changes to today’s rows', async () => {
  await show();
  const today = within(screen.getByRole('region', { name: 'Today' }));
  fireEvent.click(within(screen.getByRole('region', { name: 'Keeps coming back' })).getByText('+ Do next'));
  await today.findByText('Sharpen the mower blade');
  fireEvent.click(today.getByLabelText('Remove Sharpen the mower blade from Do next'));
  await waitFor(() => expect(today.queryByText('Sharpen the mower blade')).toBeNull());
  fireEvent.click(today.getByLabelText('Finish Build the raised bed'));
  await waitFor(() => expect(today.queryByText('Build the raised bed')).toBeNull());
  expect((await node(world.ids.items.raisedBed)).node.status).toBe('done');
  click('Undo');
  await today.findByText('Build the raised bed');
});

it('keeps the Pulled forward mark on a future task picked for today', async () => {
  const { engine, ids } = world;
  const nodeId = ids.items.mowerBlade;
  engine.run('setWindow', { nodeId, window: { kind: 'day', date: '2027-06-01' } });
  engine.run('addToDoNext', { nodeId });
  await show();
  const today = within(screen.getByRole('region', { name: 'Today' }));
  expect(today.getByText('Pulled forward').closest('.it')?.textContent).toContain('Sharpen the mower blade');
});

it.each([2, 3])('asks whether the task is still worth doing from the third slip on (%i slips)', async (times) => {
  const { engine, ids } = world;
  const nodeId = ids.items.hoseSplitter;
  for (let i = 1; i < times; i++) {
    engine.run('resolveSlip', { nodeId, decision: { kind: 'someday' } });
    engine.run('setWindow', { nodeId, window: { kind: 'day', date: '2027-03-09' } });
  }
  await show();
  const slipped = within(screen.getByRole('region', { name: 'Slipped' }));
  const line = slipped.getByText('Buy a hose splitter').closest<HTMLElement>('.it')!;
  if (times === 3) expect(within(line).getByText('Slipped 3 times. Still worth doing?')).toBeTruthy();
  else expect(line.textContent).not.toContain('Still worth doing?');
  expect(within(line).getByText('Do now')).toBeTruthy();
});

it.each(['Do now', 'Someday', 'Archive', 'New window'])('makes the %s slip decision', async (label) => {
  await show();
  click(label);
  if (label === 'New window') fireEvent.click(await screen.findByText('Next week'));
  await screen.findByText('Nothing slipped.');
  const { node: item } = await node(world.ids.items.hoseSplitter);
  expect(item.slipCount).toBe(1);
  if (label === 'Archive') expect(item.isArchived).toBe(true);
  if (label === 'New window') expect(item.windowKind).toBe('week');
  if (label === 'Someday') expect(item.windowKind).toBe('someday');
  if (label === 'Do now') expect(within(screen.getByRole('region', { name: 'Today' })).getByText(item.title)).toBeTruthy();
});

it('carries only the shared period and leaves individually slipped work in place', async () => {
  const { runtime, ids } = world;
  const period = made(await runtime.run('createPeriod', { title: 'Fall', startDate: '2026-10-01', endDate: '2026-11-01' }));
  for (const nodeId of [ids.items.frontWheel, ids.items.mowerBlade])
    made(await runtime.run('setWindow', { nodeId, window: { kind: 'period', periodId: period.id } }));
  await show();
  click('Carry all to…');
  click('Summer 2027');
  await closed();
  expect((await node(ids.items.mowerBlade)).node.periodId).toBe(ids.periods.summer);
  expect((await node(ids.items.frontWheel)).node.periodId).toBe(ids.periods.summer);
  expect((await node(ids.items.hoseSplitter)).node.slipped).toBe(true);
});

it('keeps the exact draft on cancel and Escape, and stores it once with Ctrl+Enter', async () => {
  await show();
  const text = '  trellis plans  ';
  await capture(text);
  click('Cancel');
  const field = screen.getByLabelText<HTMLInputElement>('Capture a thought');
  expect(field.value).toBe(text);
  fireEvent.click(screen.getByLabelText('Review thought'));
  escape();
  expect(field.value).toBe(text);
  fireEvent.click(screen.getByLabelText('Review thought'));
  fireEvent.keyDown(document, { key: 'Enter', ctrlKey: true });
  await closed();
  expect(field.value).toBe('');
  expect((await world.facade.read('listInbox')).filter((t) => t.text === text)).toHaveLength(1);
});

it('uses the highlighted match for Same and adds Add to notes to notes', async () => {
  await show();
  const item = world.ids.items.rearTire;
  await capture('Replace the rear tire');
  fireEvent.keyDown(document, { key: 'Enter' });
  await closed();
  expect((await node(item)).node.repeatCount).toBe(1);
  const dialog = await capture('Replace the rear tire with a spare');
  fireEvent.click(dialog.getAllByText('Add to notes')[0]!);
  await closed();
  const detail = await node(item);
  expect(detail.node.body).toContain('with a spare');
  expect(detail.thoughts.map((t) => t.resolution)).toContain('part');
});

it('can create a named area without losing the thought, and places it in a topic made for it', async () => {
  await show();
  const dialog = await capture('Sketch oak trees');
  const [area, topic, type] = dialog.getAllByRole<HTMLSelectElement>('combobox');
  fireEvent.change(type!, { target: { value: 'idea' } });
  for (const [selector, kind, name] of [
    [area, 'area', 'Art'],
    [topic, 'topic', 'Sketches'],
  ] as const) {
    fireEvent.change(selector!, { target: { value: '+' } });
    const form = within(screen.getByRole('dialog', { name: 'New ' + kind }));
    fireEvent.change(form.getByLabelText('Name'), { target: { value: name } });
    fireEvent.click(form.getByText('Create ' + kind));
    if (kind === 'area') await waitFor(() => expect(selector?.selectedOptions[0]?.textContent).toBe(name));
  }
  await closed();
  const items = await world.facade.read('listByType', { itemType: 'idea' });
  expect(items.some((row) => row.title === 'Sketch oak trees' && row.topicTitle === 'Sketches' && row.areaTitle === 'Art')).toBe(true);
});

it('opens settings in place, returns from dialogs, and saves an edit', async () => {
  await show();
  fireEvent.click(screen.getByText('Buy a hose splitter'));
  const disclosure = await screen.findByText('Item settings');
  expect(disclosure.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(disclosure);
  expect(disclosure.getAttribute('aria-expanded')).toBe('true');
  for (const name of ['Move…', 'Merge…', 'Make this a topic', 'Erase a secret from thought and history…']) {
    fireEvent.click(await screen.findByText(name, { selector: 'button' }));
    const dialog = await screen.findByRole('dialog');
    if (name.startsWith('Erase')) {
      expect(document.activeElement).toBe(within(dialog).getByText('Cancel'));
      expect(within(dialog).getByText('Erase permanently').hasAttribute('disabled')).toBe(true);
    }
    escape();
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
  }
  click('Edit details');
  fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'Two outlets' } });
  click('Save changes');
  await closed();
  expect((await node(world.ids.items.hoseSplitter)).node.body).toBe('Two outlets');
  escape();
  expect(disclosure.getAttribute('aria-expanded')).toBe('false');
  escape();
  expect(router.location().selected).toBeNull();
});

it('creates and selects a period, then edits the separate deadline', async () => {
  await show();
  act(() => router.select(world.ids.items.raisedBed));
  fireEvent.click(await screen.findByText('New period'));
  for (const [label, value] of [
    ['Name', 'Day off'],
    ['Start date', '2027-04-01'],
    ['End date', '2027-04-02'],
  ] as const)
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  click('Create and select');
  await closed();
  const deadline = screen.getByLabelText('Deadline');
  fireEvent.change(deadline, { target: { value: '2027-04-12' } });
  fireEvent.blur(deadline);
  await screen.findByText(/Due .*Apr 12/, { selector: '#detail .due' });
  expect((await node(world.ids.items.raisedBed)).node).toMatchObject({ deadline: '2027-04-12', windowKind: 'period' });
});

it('keeps entries over the limit, and shows the actual refusal on the candidate', async () => {
  expect((await world.runtime.run('setSetting', { key: 'do_next_limit', value: 1 })).ok).toBe(true);
  await show();
  expect(screen.getByText(/2 of 1 · over limit/)).toBeTruthy();
  const returning = within(screen.getByRole('region', { name: 'Keeps coming back' }));
  fireEvent.click(returning.getByText('+ Do next'));
  await returning.findByText(/Finish or remove one first/);
  expect((await world.facade.read('getDoNext')).entries).toHaveLength(2);
});

it('creates a related item and a new occurrence for a finished match', async () => {
  await show();
  const dialog = await capture('Replace the rear tire and check the rim');
  fireEvent.click(dialog.getAllByText('Link as new')[0]!);
  await closed();
  const { links } = await node(world.ids.items.rearTire);
  expect([...links.outgoing.map((l) => l.target?.title), ...links.incoming.map((l) => l.source.title)]).toContain(
    'Replace the rear tire and check the rim',
  );
  const again = await capture('Order compost');
  fireEvent.click(again.getByText('Do it again'));
  await closed();
  const tasks = await world.facade.read('listByType', { itemType: 'task' });
  expect(tasks.some((task) => task.title === 'Order compost' && task.status === 'open')).toBe(true);
  expect((await node(world.ids.items.compost)).node.status).toBe('done');
});

it('resets the additional erasure choices when switching originals', async () => {
  await show();
  fireEvent.click(screen.getByText('Buy a hose splitter'));
  fireEvent.click(await screen.findByText('Item settings'));
  click('Erase a secret from thought and history…');
  const dialog = within(screen.getByRole('dialog'));
  const [first, second] = dialog.getAllByRole('radio');
  fireEvent.click(first!);
  const box = (await dialog.findAllByRole<HTMLInputElement>('checkbox'))[0]!;
  fireEvent.click(box);
  expect(box.checked).toBe(true);
  fireEvent.click(second!);
  await waitFor(() => expect(dialog.getAllByRole<HTMLInputElement>('checkbox').every((el) => !el.checked)).toBe(true));
  click('Cancel');
  expect((await node(world.ids.items.hoseSplitter)).thoughts[0]?.text).toBe('hose splitter');
});

it('schedules the focused task and routes Rename to the next focused row even with the panel open', async () => {
  await show();
  fireEvent.click(screen.getByLabelText('Garden'));
  await screen.findByRole('heading', { name: 'Garden' });
  const focusRow = (title: string) => act(() => screen.getByText(title).closest('button')!.focus());
  focusRow('Build the raised bed');
  fireEvent.keyDown(document, { key: 's' });
  await waitFor(() => expect(document.activeElement?.hasAttribute('data-win')).toBe(true));
  expect(router.location().selected).toBe(world.ids.items.raisedBed);
  focusRow('Start tomato seeds indoors');
  fireEvent.keyDown(document, { key: 'r' });
  const edit = await screen.findByRole('dialog');
  expect(within(edit).getByDisplayValue('Start tomato seeds indoors')).toBeTruthy();
  expect(router.location().selected).toBe(world.ids.items.tomatoSeeds);
});
