// @vitest-environment jsdom
import { cleanup, screen, fireEvent, waitFor, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providers } from '../test/render.js';
import { createSyncedWorld, createWorld, made, type SyncedWorld } from '../test/world.js';
import { enter, click } from './screen-fixture.js';
import Changes from './Changes.js';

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
