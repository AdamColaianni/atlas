// @vitest-environment jsdom
import { cleanup, screen, fireEvent } from '@testing-library/react';
import { expect, it } from 'vitest';
import { createWorld } from '../test/world.js';
import { enter } from './screen-fixture.js';
import Periods from './Periods.js';

it('finishes work from a period list after retry and reconnect', async () => {
  const world = createWorld();
  try {
    await enter(world, { name: 'periods', periodId: world.ids.periods.spring }, <Periods />);
    fireEvent.click(screen.getByLabelText('Finish Start tomato seeds indoors'));
    await screen.findByLabelText('Reopen Start tomato seeds indoors');
    expect((await world.facade.read('getNode', { nodeId: world.ids.items.tomatoSeeds })).node.status).toBe('done');
  } finally {
    cleanup();
    world.close();
  }
});
