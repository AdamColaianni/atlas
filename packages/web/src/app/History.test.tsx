// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { providers } from '../test/render.js';
import { createSyncedWorld, made } from '../test/world.js';
import { Item } from './Item.js';

it('groups agent changes into one history entry and undoes the batch together', async () => {
  const world = await createSyncedWorld();
  try {
    const area = made(await world.runtime.run('createArea', { title: 'Garden', areaKind: 'area' }));
    const topic = made(await world.runtime.run('createTopic', { title: 'Seeds', areaId: area.id }));
    const item = made(await world.runtime.run('createItem', { topicId: topic.id, title: 'Plant peas', itemType: 'task' }));
    world.agentBatch('Updated planting plans', (run) => {
      run('renameNode', { nodeId: item.id, title: 'Plant snap peas' });
      run('editNode', { nodeId: item.id, body: 'Along the fence' });
    });
    await world.settle();
    render(<Item id={item.id} phone={false} focusSchedule={false} focused={() => {}} />, { wrapper: providers(world.runtime) });
    await screen.findByText(/Updated planting plans/);
    fireEvent.click(screen.getByText(/claude · Changes/));
    expect(await screen.findAllByText(/2 changes/)).toHaveLength(1);
    expect(screen.getByText('Renamed “Plant peas” to “Plant snap peas”')).toBeTruthy();
    expect(screen.getByText('Edited: “Plant snap peas”')).toBeTruthy();
    expect(screen.getByText('After').parentElement?.textContent).toBe('After Along the fence');
    fireEvent.click(screen.getByText('Undo'));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Plant peas' })).toBeTruthy());
    expect((await world.facade.read('getNode', { nodeId: item.id })).node.body).toBeNull();
  } finally {
    cleanup();
    world.close();
  }
});

it('names the former item on its own events and its lines of a shared batch', async () => {
  const world = await createSyncedWorld();
  try {
    const area = made(await world.runtime.run('createArea', { title: 'Garden', areaKind: 'area' }));
    const { id: topicId } = made(await world.runtime.run('createTopic', { title: 'Seeds', areaId: area.id }));
    const { id: survivorId } = made(await world.runtime.run('createItem', { topicId, title: 'Plant peas' }));
    const { id: loserId } = made(await world.runtime.run('createItem', { topicId, title: 'Sow peas' }));
    world.agentBatch('Updated both plans', (run) => {
      run('editNode', { nodeId: loserId, body: 'By the fence' });
      run('editNode', { nodeId: survivorId, body: 'Near the path' });
    });
    await world.settle();
    made(await world.runtime.run('mergeNodes', { loserId, survivorId }));
    render(<Item id={survivorId} phone={false} focusSchedule={false} focused={() => {}} />, { wrapper: providers(world.runtime) });
    fireEvent.click(await screen.findByText(/^Show all /));
    const history = within(document.querySelector<HTMLElement>('.history')!);
    const former = 'Merged from “Sow peas”';
    const created = history.getAllByText('Created', { selector: 'article' });
    expect(created).toHaveLength(2);
    expect(created[0]?.textContent).toContain(former);
    expect(created[1]?.textContent).not.toContain(former);
    fireEvent.click(history.getByText(/claude · Changes/));
    await history.findByText(/2 changes/);
    const lines = history.getAllByRole('listitem');
    expect(lines).toHaveLength(2);
    expect(lines[0]?.textContent).toContain(former);
    expect(lines[1]?.textContent).not.toContain(former);
  } finally {
    cleanup();
    world.close();
  }
});
