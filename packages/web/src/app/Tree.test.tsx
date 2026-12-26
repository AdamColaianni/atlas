// @vitest-environment jsdom
import { cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { asPhone } from '../test/phone.js';
import { button, focus, openShell, press, row, settle, use } from '../test/shell.js';
import { createWorld, type World } from '../test/world.js';
import { enter, click } from './screen-fixture.js';
import Tree from './Tree.js';

let world: World;
let scrolled: ReturnType<typeof vi.fn>;
beforeEach(() => {
  world = createWorld();
  scrolled = vi.fn();
  Object.defineProperty(document, 'scrollingElement', { configurable: true, value: { scrollTo: scrolled } });
});
afterEach(() => {
  cleanup();
  world.close();
  Reflect.deleteProperty(document, 'scrollingElement');
});
const link = (title: string) => screen.getByText(title, { selector: '.col a' });

it('reorders areas in the tree and keeps the links available', async () => {
  await openShell({ world, at: { name: 'tree', areaId: world.ids.areas.garden } });
  click('Reorder');
  fireEvent.click(screen.getByLabelText('Move Bike up'));
  await waitFor(() => expect(screen.getByLabelText<HTMLButtonElement>('Move Bike up').disabled).toBe(true));
  expect((await world.facade.read('listAreas'))[0]?.area.id).toBe(world.ids.areas.bike);
  use(link('Bike'));
  await screen.findByText('Topics in Bike');
});

it('moves an item down in its topic after retry and reconnect', async () => {
  await enter(world, { name: 'tree', areaId: world.ids.areas.garden, topicId: world.ids.topics.planting }, <Tree phone={false} />);
  click('Reorder');
  fireEvent.click(screen.getByLabelText('Move Start tomato seeds indoors down'));
  await waitFor(() => expect(screen.getAllByText(/Start tomato|Build the raised/)[0]?.textContent).toBe('Build the raised bed'));
});

it('keeps focus, the place on the page, and Reorder while an area and a topic are chosen', async () => {
  const { router } = await openShell({ world, at: { name: 'tree' } });
  scrolled.mockClear();
  const columns = document.querySelector('.cols');
  const area = link('Bike');
  use(area);
  await screen.findByText('Topics in Bike');
  expect(router.location().route).toEqual({ name: 'tree', areaId: world.ids.areas.bike });
  expect(document.activeElement).toBe(area);
  const topic = link('Rides');
  use(topic);
  await screen.findByText('Items in Rides');
  expect(document.activeElement).toBe(topic);
  expect(document.querySelector('.cols')).toBe(columns);
  expect(scrolled).not.toHaveBeenCalled();
  fireEvent.click(button('Reorder'));
  use(link('Garden'));
  await screen.findByText('Topics in Garden');
  expect(screen.getByRole('group', { name: 'Spring planting' })).toBeTruthy();
  expect(button('Done')).toBeTruthy();
});

it('offers Reorder and no selection, by button or by key', async () => {
  await openShell({ world, at: { name: 'tree', areaId: world.ids.areas.garden, topicId: world.ids.topics.planting } });
  expect(screen.queryByText('Select')).toBeNull();
  focus(row('Build the raised bed'));
  press('v');
  press('V', { shiftKey: true });
  await settle();
  expect(document.querySelector('.workbar, .choice')).toBeNull();
  expect(screen.getByRole('link', { name: 'Tree', current: 'page' }).textContent).toBe('Tree');
});

it('goes column by column on a phone, each from its top', async () => {
  const phone = asPhone();
  try {
    await openShell({ world, at: { name: 'tree' } });
    const shown = () => within(document.querySelector<HTMLElement>('.col:not([hidden])')!);
    scrolled.mockClear();
    fireEvent.click(shown().getByText('Bike'));
    await waitFor(() => expect(shown().getByText('Topics in Bike')).toBeTruthy());
    expect(scrolled).toHaveBeenCalledTimes(1);
    fireEvent.click(shown().getByText('Rides'));
    await waitFor(() => expect(shown().getByText('River loop with Ines')).toBeTruthy());
  } finally {
    phone.restore();
  }
});
