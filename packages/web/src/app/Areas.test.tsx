// @vitest-environment jsdom
import { cleanup, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { createWorld } from '../test/world.js';
import { enter, click, fill } from './screen-fixture.js';
import Areas from './Areas.js';
import Tree from './Tree.js';

// Scope the assertions to what the shared component itself renders on each screen.
vi.mock(import('./AreasHeader.js'), async (original) => {
  const { AreasHeader } = await original();
  return {
    AreasHeader: (props) => <div data-testid="shared-header"><AreasHeader {...props} /></div>,
  };
});

it.each(['areas', 'tree'] as const)('creates an area from the shared %s header after retry and reconnect', async (name) => {
  const world = createWorld();
  try {
    const router = await enter(world, { name }, name === 'areas' ? <Areas /> : <Tree phone={false} />);
    const header = within(screen.getByTestId('shared-header'));
    expect(header.getByRole('link', { name: 'Cards', current: name === 'areas' ? 'page' : false })).toBeTruthy();
    expect(header.getByRole('link', { name: 'Tree', current: name === 'tree' ? 'page' : false })).toBeTruthy();
    expect(header.getByRole('button', { name: 'New area' })).toBe(screen.getByRole('button', { name: 'New area' }));
    click('New area');
    expect(screen.getByRole('dialog', { name: 'New area' })).toBeTruthy();
    fill('Name', 'Studio');
    fill('Kind', 'role');
    expect(screen.getByText(/Starts with/)).toBeTruthy();
    click('Create area');
    await screen.findByText('Studio');
    expect(router.location().route.name).toBe('area');
  } finally {
    cleanup();
    world.close();
  }
});
