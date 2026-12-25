// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    fireEvent.click(screen.getByText('Undo'));
    await waitFor(() => expect(screen.getByText('Plant peas')).toBeTruthy());
    expect((await world.facade.read('getNode', { nodeId: item.id })).node.body).toBeNull();
  } finally {
    cleanup();
    world.close();
  }
});
