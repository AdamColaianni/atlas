// @vitest-environment jsdom
import { cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import { createWorld } from '../test/world.js';
import { enter } from './screen-fixture.js';
import Search from './Search.js';

it('shows the same rhythm and next due line on routine results', async () => {
  const world = createWorld();
  try {
    const nodeId = world.ids.items.oilChain;
    world.engine.run('editNode', { nodeId, fields: { rhythm: 'weekly' } });
    world.engine.run('setDeadline', { nodeId, deadline: '2027-03-17' });
    await enter(world, { name: 'search', query: 'chain' }, <Search />);
    const result = screen.getByRole('button', { name: /Oil the chain/ });
    expect(result.textContent).toContain('Weekly · Last done Wed, Mar 10');
    expect(result.textContent).toContain('Next due Wed, Mar 17');
  } finally {
    cleanup();
    world.close();
  }
});

it('spells out yearly dates and birthdays beside compact search results', async () => {
  const world = createWorld();
  try {
    const { engine, ids } = world;
    engine.run('createItem', { topicId: ids.topics.schedule, title: 'Summer outing', itemType: 'date', fields: { date: '2027-07-01', repeats: 'yearly' } });
    engine.run('createItem', { topicId: ids.topics.schedule, title: 'Summer neighbour', itemType: 'person', fields: { birthday: '1993-06-01' } });
    await enter(world, { name: 'search', query: 'Summer' }, <Search />);
    expect(screen.getByText('Yearly').closest('button')?.textContent).toContain('Summer outing');
    expect(screen.getByText('Birthday · Yearly').closest('button')?.textContent).toContain('Summer neighbour');
  } finally {
    cleanup();
    world.close();
  }
});

it('marks original thoughts with the archive status of their item', async () => {
  const world = createWorld();
  try {
    world.engine.run('archiveNode', { nodeId: world.ids.items.hoseSplitter });
    world.engine.run('captureThought', { text: 'Look for a splitter' });
    await enter(world, { name: 'search', query: 'splitter' }, <Search />);
    expect(screen.getAllByText(/Original thought · Archived · .*Buy a hose splitter/)).toHaveLength(4);
    expect(screen.getByText('Thought · Inbox')).toBeTruthy();
  } finally {
    cleanup();
    world.close();
  }
});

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

it('keeps the result order and keyboard cursor across pages up to the last hit', async () => {
  const world = createWorld();
  try {
    for (let i = 1; i <= 61; i++) world.engine.run('createItem', { topicId: world.ids.topics.schedule, title: 'Postcard ' + i });
    await enter(world, { name: 'search', query: 'postcard' }, <Search />);
    const card = screen.getByRole('region', { name: 'Search results' });
    const rows = () => Array.from(card.querySelectorAll<HTMLButtonElement>('[data-cursor]'));
    const first = rows();
    expect(first).toHaveLength(30);
    expect(screen.getByText('61 results')).toBeTruthy();
    const more = screen.getByText('Show 30 more');
    expect(more.id).toBe('search-more');
    more.focus();
    fireEvent.click(more);
    expect(await screen.findByText('Show 1 more')).toBe(more);
    const second = rows();
    expect(second).toHaveLength(60);
    first.forEach((row, i) => expect(second[i]).toBe(row));
    expect(document.activeElement).toBe(second[30]);
    fireEvent.keyDown(second[30]!, { key: 'N', shiftKey: true });
    expect(document.activeElement).toBe(first[29]);
    fireEvent.keyDown(first[29]!, { key: 'n' });
    expect(document.activeElement).toBe(second[30]);

    more.focus();
    fireEvent.click(more);
    await waitFor(() => expect(rows()).toHaveLength(61));
    const all = rows();
    second.forEach((row, i) => expect(all[i]).toBe(row));
    expect(document.activeElement).toBe(all[60]);
    expect(card.querySelector('.more')).toBeNull();
  } finally {
    cleanup();
    world.close();
  }
});
