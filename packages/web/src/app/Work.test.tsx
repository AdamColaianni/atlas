// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asPhone } from '../test/phone.js';
import { button, focus, noDialog, node, openShell, press, settle, type, use } from '../test/shell.js';
import { createWorld, type World } from '../test/world.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
  vi.restoreAllMocks();
});
const active = () => document.activeElement;
const bike = () => ({ name: 'area', areaId: world.ids.areas.bike }) as const;
const maintenance = async () => {
  const { topics } = await world.facade.read('getAreaTree', { areaId: world.ids.areas.bike });
  return topics.map((one) => one.items.map((item) => item.node.title));
};
const undo = async () => {
  fireEvent.click(await screen.findByText('Undo', { selector: '#back' }));
  await settle();
};
const dialog = () => within(screen.getByRole('dialog'));
const submit = () => fireEvent.submit(screen.getByRole('dialog').querySelector('form')!);
/** Selects the tire and the wheel, as the pointer does. */
function choose() {
  fireEvent.click(button('Select'));
  for (const title of ['Replace the rear tire', 'True the front wheel']) fireEvent.click(screen.getByLabelText(new RegExp('^' + title)));
  screen.getByText('2 selected');
}
const both = () => Promise.all([world.ids.items.rearTire, world.ids.items.frontWheel].map((id) => node(world, id)));

describe('a selection', () => {
  it('is scheduled by picking a window and then Schedule, and one undo takes it back', async () => {
    await openShell({ world, at: bike() });
    const before = await both();
    choose();
    fireEvent.click(button('Schedule'));
    expect(screen.getByRole('dialog', { name: 'Schedule 2 items' })).toBeTruthy();
    expect(dialog().getByText<HTMLButtonElement>('Schedule').disabled).toBe(true);
    fireEvent.click(dialog().getByText('Next week'));
    await settle();
    expect(dialog().getByText('Next week').getAttribute('aria-pressed')).toBe('true');
    expect((await both()).map((one) => one.windowKind)).toEqual(before.map((one) => one.windowKind));
    // A date takes the window's place, and a window takes the date's.
    type('Or a single date', '2027-04-02');
    expect(dialog().getByText('Next week').getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(dialog().getByText('Next week'));
    expect(screen.getByLabelText<HTMLInputElement>('Or a single date').value).toBe('');
    submit();
    await noDialog();
    expect((await both()).map((one) => [one.windowKind, one.windowStart])).toEqual([
      ['week', '2027-03-15'],
      ['week', '2027-03-15'],
    ]);
    await undo();
    expect((await both()).map((one) => one.windowKind)).toEqual(before.map((one) => one.windowKind));
  });

  it.each([
    ['a date', () => type('Or a single date', '2027-04-02')],
    ['a window', () => fireEvent.click(dialog().getByText('Next week'))],
  ])('keeps %s chosen for it through Escape until it is discarded', async (_, pick) => {
    await openShell({ world, at: bike() });
    choose();
    fireEvent.click(button('Schedule'));
    pick();
    press('Escape');
    fireEvent.click(document.querySelector('.modal')!);
    expect(dialog().getByText(/aren’t saved/)).toBeTruthy();
    fireEvent.click(dialog().getByText('Discard'));
    await noDialog();
    expect(screen.getByText('2 selected')).toBeTruthy();
  });

  it('is moved, archived, deleted, and made a list, each undone with one undo', async () => {
    const { ids } = world;
    await openShell({ world, at: bike() });
    const home = (await both()).map((one) => one.parentId);

    choose();
    fireEvent.click(button('Move'));
    fireEvent.click(await dialog().findByRole('radio', { name: /To buy/ }));
    submit();
    await noDialog();
    expect((await both()).map((one) => one.parentId)).toEqual([ids.topics.toBuy, ids.topics.toBuy]);
    await undo();
    expect((await both()).map((one) => one.parentId)).toEqual(home);

    for (const [label, flag] of [
      ['Archive', 'isArchived'],
      ['Delete', 'isTrashed'],
    ] as const) {
      choose();
      fireEvent.click(button(label));
      await waitFor(async () => expect((await both()).map((one) => one[flag])).toEqual([true, true]));
      await undo();
      expect((await both()).map((one) => one[flag])).toEqual([false, false]);
    }

    choose();
    fireEvent.click(button('Make list'));
    type('Name', 'Bike jobs');
    await waitFor(() => expect(dialog().getByText<HTMLButtonElement>('Create list').disabled).toBe(false));
    submit();
    await screen.findByRole('heading', { name: 'Bike jobs' });
    const lists = async () => (await world.facade.read('listLists', {})).map((list) => list.title);
    expect(await lists()).toContain('Bike jobs');
    await undo();
    expect(await lists()).not.toContain('Bike jobs');
  });

  it('is left by Escape with nothing changed, and v starts it again', async () => {
    await openShell({ world, at: bike() });
    choose();
    focus(screen.getByLabelText('Search Atlas'));
    press('Escape');
    // The first press leaves the field.
    await waitFor(() => expect(active()).toBe(document.body));
    expect(screen.getByText('2 selected')).toBeTruthy();
    press('Escape');
    expect(document.querySelector('.workbar, .choice')).toBeNull();
    focus(screen.getByText('Fix the squeaky brake').closest('button')!);
    press('v');
    expect(screen.getByText('1 selected')).toBeTruthy();
  });

  it('is deleted by d d, whatever row has the focus, and no other row is', async () => {
    await openShell({ world, at: bike() });
    choose();
    focus(screen.getByLabelText(/^Fix the squeaky brake/));
    press('d');
    press('d');
    await waitFor(async () => expect((await both()).map((one) => one.isTrashed)).toEqual([true, true]));
    expect((await node(world, world.ids.items.brake)).isTrashed).toBe(false);
  });
});

describe('an archive that answers a slip', () => {
  it.each([
    ['its row on Do next', async () => fireEvent.click(within(screen.getByRole('region', { name: 'Slipped' })).getByText('Archive'))],
    [
      'the panel',
      async () => {
        fireEvent.click(await screen.findByText('Item settings'));
        fireEvent.click(within(document.getElementById('detail')!).getByText('Archive'));
      },
    ],
  ])('is counted from %s', async (_, archive) => {
    const id = world.ids.items.hoseSplitter;
    await openShell({ world, selected: id });
    await archive();
    await waitFor(async () => expect(await node(world, id)).toMatchObject({ isArchived: true, slipCount: 1 }));
    await undo();
    expect(await node(world, id)).toMatchObject({ isArchived: false, slipCount: 0 });
  });

  it('is counted for each slipped thing in a selection', async () => {
    const { ids } = world;
    await openShell({ world, at: { name: 'area', areaId: ids.areas.garden } });
    fireEvent.click(button('Select'));
    for (const title of [/^Buy a hose splitter/, /^Build the raised bed/]) fireEvent.click(screen.getByLabelText(title));
    fireEvent.click(button('Archive'));
    await waitFor(async () => expect(await node(world, ids.items.hoseSplitter)).toMatchObject({ isArchived: true, slipCount: 1 }));
    expect(await node(world, ids.items.raisedBed)).toMatchObject({ isArchived: true, slipCount: 0 });
  });
});

/** A browser drops focus from an element that is moved in the page, and from a button that is disabled. jsdom does neither. */
function dropFocusLikeABrowser() {
  const insert = Node.prototype.insertBefore;
  vi.spyOn(Node.prototype, 'insertBefore').mockImplementation(function <T extends Node>(this: Node, moved: T, before: Node | null) {
    const at = document.activeElement;
    const loses = moved.isConnected && at instanceof HTMLElement && moved.contains(at);
    const result = insert.call(this, moved, before) as T;
    if (loses) at.blur();
    return result;
  });
  const set = Element.prototype.setAttribute;
  vi.spyOn(Element.prototype, 'setAttribute').mockImplementation(function (this: Element, name, value) {
    set.call(this, name, value);
    if (name === 'disabled' && this === document.activeElement) (this as HTMLElement).blur();
  });
}
describe('reordering', () => {
  const line = (title: string) => screen.getByRole('group', { name: title });

  it('goes on with J and K, one step for each press, with focus on the moved row', async () => {
    dropFocusLikeABrowser();
    await openShell({ world, at: bike() });
    const [before] = await maintenance();
    const [tire, chain, brake, wheel, ...rest] = before!;
    fireEvent.click(button('Reorder'));
    expect(line(tire!).title).toBe('J moves it down, K moves it up.');
    focus(line(tire!));
    press('J', { shiftKey: true });
    await waitFor(async () => expect((await maintenance())[0]).toEqual([chain, tire, brake, wheel, ...rest]));
    await settle();
    expect(active()).toBe(line(tire!));
    press('J', { shiftKey: true });
    await waitFor(async () => expect((await maintenance())[0]).toEqual([chain, brake, tire, wheel, ...rest]));
    await settle();
    press('K', { shiftKey: true });
    await waitFor(async () => expect((await maintenance())[0]).toEqual([chain, tire, brake, wheel, ...rest]));
    await settle();
    expect(active()).toBe(line(tire!));
    await undo();
    expect((await maintenance())[0]).toEqual([chain, brake, tire, wheel, ...rest]);
  });

  it('keeps focus on the arrow pressed, and on the other one at the end', async () => {
    dropFocusLikeABrowser();
    await openShell({ world, at: bike() });
    const last = (await maintenance())[0]!.at(-1)!;
    const beside = (await maintenance())[0]!.at(-3)!;
    fireEvent.click(button('Reorder'));
    use(screen.getByLabelText('Move ' + beside + ' down'));
    await waitFor(async () => expect((await maintenance())[0]!.at(-2)).toBe(beside));
    await waitFor(() => expect(active()).toBe(screen.getByLabelText('Move ' + beside + ' down')));
    use(active() as HTMLElement);
    await waitFor(async () => expect((await maintenance())[0]!.slice(-2)).toEqual([last, beside]));
    await waitFor(() => expect(active()).toBe(screen.getByLabelText('Move ' + beside + ' up')));
  });

  it('takes nothing on J and K while focus is elsewhere', async () => {
    await openShell({ world, at: bike() });
    const before = await maintenance();
    fireEvent.click(button('Reorder'));
    focus(line('Replace the rear tire'));
    line('Replace the rear tire').blur();
    press('J', { shiftKey: true });
    focus(button('Done'));
    press('K', { shiftKey: true });
    await settle();
    expect(await maintenance()).toEqual(before);
  });

  it('drops an item into another topic, and beside a row of its own', async () => {
    await openShell({ world, at: bike() });
    fireEvent.click(button('Reorder'));
    const drag = async (from: string, onto: string) => {
      const dataTransfer = { setData: () => {} };
      fireEvent.dragStart(line(from), { dataTransfer });
      // jsdom has no DragEvent, so the pointer's place, above the row's middle, is put on by hand.
      const drop = createEvent.drop(line(onto), { dataTransfer });
      Object.defineProperty(drop, 'clientY', { value: -1 });
      fireEvent(line(onto), drop);
      fireEvent.dragEnd(line(from));
      await settle();
    };
    const [first, second] = await maintenance();
    await drag('Fix the squeaky brake', 'Charity ride');
    expect(await maintenance()).toEqual([
      first!.filter((title) => title !== 'Fix the squeaky brake'),
      second!.flatMap((title) => (title === 'Charity ride' ? ['Fix the squeaky brake', title] : [title])),
    ]);
    await undo();
    await drag('True the front wheel', 'Replace the rear tire');
    expect((await maintenance())[0]!.slice(0, 2)).toEqual(['True the front wheel', 'Replace the rear tire']);
    // A topic has no place among items: nothing moves and nothing is said to be wrong.
    const now = await maintenance();
    await drag('Rides', 'Oil the chain');
    expect(await maintenance()).toEqual(now);
  });

  it('on a phone is by the arrows', async () => {
    const phone = asPhone();
    try {
      await openShell({ world, at: bike() });
      fireEvent.click(button('Reorder'));
      expect(line('Oil the chain').draggable).toBe(false);
      fireEvent.click(screen.getByLabelText('Move Oil the chain up'));
      await waitFor(async () => expect((await maintenance())[0]![0]).toBe('Oil the chain'));
    } finally {
      phone.restore();
    }
  });
});
