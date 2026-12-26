// @vitest-environment jsdom
import { cleanup, screen, fireEvent, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { openShell } from '../test/shell.js';
import { createWorld } from '../test/world.js';
import { enter } from './screen-fixture.js';
import Types from './Types.js';

it('opens a routine already logged today after retry and reconnect', async () => {
  const world = createWorld();
  try {
    const router = await enter(world, { name: 'types', type: 'routine' }, <Types />);
    expect(screen.getByText('Done today')).toBeTruthy();
    fireEvent.click(screen.getByText('Oil the chain'));
    expect(router.location().selected).toBe(world.ids.items.oilChain);
  } finally {
    cleanup();
    world.close();
  }
});
it('marks the chosen type and the Cards view as current', async () => {
  const world = createWorld();
  try {
    await openShell({ world, at: { name: 'types' } });
    expect(screen.getByRole('link', { name: /^person/, current: 'page' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /^secret pointer / })).toBeTruthy();
    expect(within(document.getElementById('view')!).getAllByRole('link', { current: 'page' })).toHaveLength(1);
    cleanup();
    await openShell({ world, at: { name: 'areas' } });
    expect(screen.getByRole('link', { name: 'Cards', current: 'page' })).toBeTruthy();
  } finally {
    cleanup();
    world.close();
  }
});
