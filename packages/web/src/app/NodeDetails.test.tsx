// @vitest-environment jsdom
import { cleanup, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { openShell } from '../test/shell.js';
import { createWorld } from '../test/world.js';

it('shows both the label and the address of a repository or thread', async () => {
  const world = createWorld();
  try {
    const fromNode = world.ids.items.hoseSplitter;
    world.engine.run('addLink', { fromNode, toKind: 'repo', toRef: 'garden/tools', label: 'Plans' });
    world.engine.run('addLink', { fromNode, toKind: 'thread', toRef: 'https://example.com/42', label: 'Discussion' });
    await openShell({ world, selected: fromNode });
    expect(await screen.findByText('Plans · garden/tools')).toBeTruthy();
    expect(screen.getByText('Discussion · https://example.com/42')).toBeTruthy();
  } finally {
    cleanup();
    world.close();
  }
});

it('keeps the former item’s list note and link labels with their destinations after a merge', async () => {
  const world = createWorld();
  try {
    const { engine, ids } = world;
    const survivorId = ids.items.hoseSplitter;
    const { id: loserId } = engine.run('createItem', { topicId: ids.topics.tools, title: 'Second tap' });
    const { id: listId } = engine.run('createList', { title: 'Hardware store', nodeIds: [survivorId] });
    engine.run('addListEntry', { listId, nodeId: loserId, note: 'Take a washer\nCheck the size' });
    const { id: other } = engine.run('createItem', { topicId: ids.topics.tools, title: 'Garden hose' });
    for (const id of [survivorId, loserId]) {
      engine.run('addLink', { fromNode: id, toKind: 'node', toRef: other, label: id === loserId ? 'Fits this hose' : 'Hose' });
      engine.run('addLink', { fromNode: id, toKind: 'url', toRef: 'https://example.com/tap', label: id === loserId ? 'Size guide' : 'Guide' });
      engine.run('addLink', { fromNode: other, toKind: 'node', toRef: id, label: id === loserId ? 'Use this tap' : 'Tap' });
    }
    engine.run('mergeNodes', { loserId, survivorId });
    await openShell({ world, selected: survivorId });
    const title = await screen.findByText('Second tap', { selector: '.merged article > b' });
    const former = within(title.closest('article')!);
    expect(former.getByText('Hardware store').parentElement?.textContent).toContain('Take a washer\nCheck the size');
    expect(former.getByText('Size guide').parentElement?.textContent).toBe('Size guide');
    expect(former.getByText('Fits this hose').parentElement?.textContent).toContain('Garden hose');
    expect(former.getByText('Use this tap').parentElement?.textContent).toContain('Garden hose');
  } finally {
    cleanup();
    world.close();
  }
});
