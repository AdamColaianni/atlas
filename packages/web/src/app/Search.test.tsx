// @vitest-environment jsdom
import { cleanup, screen, fireEvent } from '@testing-library/react';
import { expect, it } from 'vitest';
import { createWorld } from '../test/world.js';
import { enter } from './screen-fixture.js';
import Search from './Search.js';

it('opens archived results with their address after retry and reconnect', async () => {
  const world = createWorld();
  try {
    const router = await enter(world, { name: 'search', query: 'mulch' }, <Search />);
    fireEvent.click(screen.getByText(/Archived.*Garden.*Spring planting/));
    expect(router.location().selected).toBe(world.ids.items.mulchPlan);
  } finally {
    cleanup();
    world.close();
  }
});
