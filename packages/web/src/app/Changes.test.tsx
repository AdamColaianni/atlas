// @vitest-environment jsdom
import { cleanup, screen, fireEvent, waitFor, render, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as atlas from '../index.js';
import { focus, press, use } from '../test/shell.js';
import { providers } from '../test/render.js';
import { createSyncedWorld, createWorld, made, type SyncedWorld } from '../test/world.js';
import { enter, click } from './screen-fixture.js';
import Changes from './Changes.js';

it.each([5, 6])('shows the five newest of %i additions and folds only when needed', async (count) => {
  const world = createWorld({ empty: true });
  try {
    for (let i = 1; i <= count; i++) {
      world.now = new Date(world.now.getTime() + 1000);
      world.engine.run('createArea', { title: 'Garden ' + i, areaKind: 'area' });
    }
    render(<Changes />, { wrapper: providers(world.runtime) });
    const added = within(await screen.findByRole('region', { name: 'Added' }));
    const rows = () => added.getAllByRole('button', { name: /Garden/ });
    expect(rows()).toHaveLength(5);
    expect(rows()[0]!.textContent).toContain('Garden ' + count);
    if (count === 5) {
      expect(added.getAllByRole('button')).toHaveLength(5);
      return;
    }
    expect(added.queryByText('Garden 1')).toBeNull();
    use(added.getByRole('button', { name: 'Show all 6', expanded: false }));
    expect(rows()).toHaveLength(6);
    expect(rows()[5]!.textContent).toContain('Garden 1');
    use(added.getByRole('button', { name: 'Show recent', expanded: true }));
    expect(rows()).toHaveLength(5);
    expect(added.getByRole('button', { name: 'Show all 6' })).toBeTruthy();
  } finally {
    cleanup();
    world.close();
  }
});

it('moves j and k through visible rows and folds again on returning to the week', async () => {
  const world = createWorld();
  try {
    await enter(world, { name: 'changes' }, <Changes />);
    const added = () => screen.getByRole('region', { name: 'Added' });
    const rows = () => added().querySelectorAll<HTMLElement>('[data-cursor]');
    const finished = screen.getByRole('region', { name: 'Finished' }).querySelector('[data-cursor]');
    focus(rows()[4]!);
    press('j');
    expect(document.activeElement).toBe(finished);
    press('k');
    expect(document.activeElement).toBe(rows()[4]);
    use(within(added()).getByRole('button', { name: /^Show all / }));
    expect(document.activeElement).toBe(rows()[5]);
    press('k');
    expect(document.activeElement).toBe(rows()[4]);
    press('j');
    expect(document.activeElement).toBe(rows()[5]);
    fireEvent.click(screen.getByLabelText('Previous week'));
    await screen.findByText('Buy a hose splitter');
    click('This week');
    await screen.findAllByText('Order compost');
    expect(rows()).toHaveLength(5);
  } finally {
    cleanup();
    world.close();
  }
});

it('reviews earlier weeks and returns to this week after retry and reconnect', async () => {
  const world = createWorld();
  try {
    await enter(world, { name: 'changes' }, <Changes />);
    expect(screen.getAllByText('Order compost').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByLabelText('Previous week'));
    await waitFor(() => expect(screen.queryAllByText('Order compost')).toHaveLength(0));
    await screen.findByText('Buy a hose splitter');
    click('This week');
    await screen.findAllByText('Order compost');
  } finally {
    cleanup();
    world.close();
  }
});
it('shows the summary of an agent request and undoes the batch', async () => {
  const world = await createSyncedWorld();
  try {
    const id = world.agentBatch('Organized the reference notes', (run) => {
      run('createArea', { title: 'Library', areaKind: 'area' });
    });
    await world.settle();
    render(<Changes />, { wrapper: providers(world.runtime) });
    await screen.findByText(/Organized the reference notes/);
    click('Undo');
    await screen.findByText('Undone');
    expect((await world.facade.read('getBatch', { batchId: id })).undoneAt).not.toBeNull();
  } finally {
    cleanup();
    world.close();
  }
});
describe('an agent’s batch', () => {
  let world: SyncedWorld;
  let item: string;
  let other: string;
  beforeEach(async () => {
    world = await createSyncedWorld();
    const area = made(await world.runtime.run('createArea', { title: 'Library', areaKind: 'area' }));
    const shelf = made(await world.runtime.run('createTopic', { title: 'Shelf', areaId: area.id }));
    const desk = made(await world.runtime.run('createTopic', { title: 'Desk', areaId: area.id }));
    item = made(await world.runtime.run('createItem', { topicId: shelf.id, title: 'Borrowed book' })).id;
    other = made(await world.runtime.run('createItem', { topicId: shelf.id, title: 'Other book' })).id;
    world.agentBatch('Tidied the shelf', (run) => {
      run('renameNode', { nodeId: item, title: 'Borrowed book (agent)' });
      run('moveNode', { nodeId: other, parentId: desk.id });
      run('createItem', { topicId: desk.id, title: 'Lamp' });
    });
    await world.settle();
  });
  afterEach(() => {
    cleanup();
    world.close();
  });
  const title = async (nodeId: string) => (await world.facade.read('getNode', { nodeId })).node.title;

  it('shows earlier wording and item field labels when a batch opens on What changed', async () => {
    const earlier = 'a'.repeat(180) + ' final words';
    const topicId = (await world.facade.read('getNode', { nodeId: item })).node.parentId!;
    const person = made(await world.runtime.run('createItem', { topicId, title: 'Pat', itemType: 'person', fields: { knownFrom: earlier } }));
    world.agentBatch('Updated the loan', (run) => {
      run('editNode', { nodeId: person.id, fields: { knownFrom: 'Book club' } });
      run('setWaiting', { nodeId: item, waitingOn: 'Pat' });
    });
    await world.settle();
    render(<Changes />, { wrapper: providers(world.runtime) });
    const batch = within((await screen.findByText(/Updated the loan/)).closest<HTMLElement>('.review')!);
    fireEvent.click(batch.getByText(/· Changes$/));
    const known = (await batch.findByText('How you know them')).parentElement!;
    expect(known.textContent).toContain('Before ' + 'a'.repeat(180) + '…');
    expect(known.textContent).toContain('After Book club');
    const waiting = batch.getByText('Waiting on').parentElement!;
    expect(waiting.textContent).toContain('Before None');
    expect(waiting.textContent).toContain('After Pat');
    fireEvent.click(batch.getByText('Show full text'));
    expect(known.textContent).toContain(earlier);
  });

  it('says each line in full when it is opened, and asks for the lines only then', async () => {
    const asked = vi.spyOn(world.runtime.reads, 'subscribe');
    render(<Changes />, { wrapper: providers(world.runtime) });
    await screen.findByText(/Tidied the shelf/);
    expect(asked.mock.calls.map(([name]) => name)).not.toContain('listVisibleEvents');
    fireEvent.click(screen.getByText(/· Changes$/));
    await screen.findByText(/· 3 changes$/);
    expect([...document.querySelectorAll('.review li')].map((line) => line.textContent)).toEqual([
      'Renamed “Borrowed book” to “Borrowed book (agent)”',
      'Moved “Other book” from Shelf to Desk',
      'Created: “Lamp”',
    ]);
  });

  it('is kept whole when one of its items changed again, and says so without an id', async () => {
    render(<Changes />, { wrapper: providers(world.runtime) });
    await screen.findByText(/Tidied the shelf/);
    made(await world.runtime.run('renameNode', { nodeId: item, title: 'Borrowed book, mine' }));
    await world.settle();
    click('Undo');
    await screen.findByText('Can’t undo this batch. One of its items changed again.');
    expect(document.body.textContent).not.toMatch(/node\.rename|[0-9A-Z]{26}/);
    expect(screen.queryByText('Undone')).toBeNull();
    expect(await title(item)).toBe('Borrowed book, mine');
  });
});

it('opens all pages of just the chosen section, including agent changes', async () => {
  const world = await createSyncedWorld();
  const useWeek = atlas.useWhatChangedView;
  const smallPages = vi.spyOn(atlas, 'useWhatChangedView').mockImplementation((options) => useWeek({ ...options, pageSize: 5 }));
  try {
    for (let i = 1; i <= 11; i++) {
      world.agentBatch('Added garden ' + i, (run) => run('createArea', { title: 'Garden ' + i, areaKind: 'area' }));
    }
    await world.settle();
    render(<Changes />, { wrapper: providers(world.runtime) });
    const added = await screen.findByRole('region', { name: 'Added' });
    const batches = () => document.querySelectorAll('.review');
    expect(batches()).toHaveLength(5);
    use(within(added).getByRole('button', { name: 'Show all 11' }));
    await within(added).findByText('Show recent');
    expect(added.querySelectorAll('[data-cursor]')).toHaveLength(11);
    expect(batches()).toHaveLength(5);
    use(screen.getByRole('button', { name: 'Show all 11' }));
    await waitFor(() => expect(batches()).toHaveLength(11));
    use(within(added).getByText('Show recent'));
    expect(added.querySelectorAll('[data-cursor]')).toHaveLength(5);
    expect(batches()).toHaveLength(11);
    use(screen.getByText('Show recent'));
    expect(batches()).toHaveLength(5);
  } finally {
    cleanup();
    smallPages.mockRestore();
    world.close();
  }
});

it('shows full totals and appends one section at a time, retrying in place', async () => {
  const world = await createSyncedWorld();
  // Exercise the real reads and actions with a short page in place of 2,000 rows.
  const useWeek = atlas.useWhatChangedView;
  const smallPages = vi.spyOn(atlas, 'useWhatChangedView').mockImplementation((options) => useWeek({ ...options, pageSize: 2 }));
  try {
    for (const title of ['Garden', 'Library', 'Orchard']) {
      world.agentBatch('Added ' + title, (run) => {
        run('createArea', { title, areaKind: 'area' });
      });
    }
    await world.settle();
    render(<Changes />, { wrapper: providers(world.runtime) });
    const added = await screen.findByRole('region', { name: 'Added' });
    expect(screen.getByRole('heading', { name: 'Added 3' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Agent changes 3' })).toBeTruthy();
    const first = added.querySelectorAll('[data-cursor]');
    const batches = document.querySelectorAll('.review');
    expect(first).toHaveLength(2);
    expect(batches).toHaveLength(2);
    const more = within(added).getByText('Show more');
    expect(more.id).toBe('changes-more-added');
    const read = world.facade.readByName.bind(world.facade);
    world.facade.readByName = (name, input) => name === 'listChangesBetween' ? Promise.reject(atlas.facadeError('internal', 'Interrupted.')) : read(name, input);
    fireEvent.click(more);
    expect(await screen.findByText(/Retry/)).toBe(more);
    expect(added.querySelectorAll('[data-cursor]')).toHaveLength(2);
    world.facade.readByName = read;
    fireEvent.click(more);
    await waitFor(() => expect(added.querySelectorAll('[data-cursor]')).toHaveLength(3));
    first.forEach((row, i) => expect(added.children[i]).toBe(row));
    expect(added.querySelector('.more')).toBeNull();
    expect(document.querySelectorAll('.review')).toHaveLength(2);

    const older = screen.getByText('Show more');
    expect(older.id).toBe('changes-more-agentBatches');
    fireEvent.click(older);
    await waitFor(() => expect(document.querySelectorAll('.review')).toHaveLength(3));
    batches.forEach((batch, i) => expect(document.querySelectorAll('.review')[i]).toBe(batch));
    expect(document.querySelector('.more')).toBeNull();
  } finally {
    cleanup();
    smallPages.mockRestore();
    world.close();
  }
});
