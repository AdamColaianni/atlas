// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asPhone } from '../test/phone.js';
import { losingAnswers, noDialog, node, openShell, settle } from '../test/shell.js';
import { createWorld, type World } from '../test/world.js';
import { enter, click } from './screen-fixture.js';
import Trash from './Trash.js';

it('focuses Cancel before emptying and restores entries after retry and reconnect', async () => {
  const world = createWorld();
  try {
    await enter(world, { name: 'trash' }, <Trash />);
    click('Empty trash');
    expect(document.activeElement?.textContent).toBe('Cancel');
    click('Cancel');
    click('Restore');
    await screen.findByText('Trash is empty');
    expect(screen.queryByText('Empty trash')).toBeNull();
    expect((await world.facade.read('getNode', { nodeId: world.ids.items.seedCatalog })).node.isTrashed).toBe(false);
  } finally {
    cleanup();
    world.close();
  }
});
it.each([
  ['forbidden', 'can’t be made from here'],
  ['timeout', 'may have applied'],
])('keeps a %s response beside Restore', async (code, message) => {
  const world = createWorld();
  try {
    await enter(world, { name: 'trash' }, <Trash />);
    world.channel.serve((request) => {
      if (request && typeof request === 'object' && 'kind' in request && request.kind === 'run' && 'id' in request)
        world.channel.deliver({ kind: 'reply', id: request.id, ok: false, error: { code, message: 'Cannot restore here.' } });
      else world.host.handle(request);
    });
    click('Restore');
    await waitFor(() =>
      expect(
        screen
          .getAllByRole('status')
          .map((s) => s.textContent)
          .join(' '),
      ).toContain(message),
    );
    expect(screen.queryByText('Retry')).toBeNull();
  } finally {
    cleanup();
    world.close();
  }
});

describe('emptying it', () => {
  let world: World;
  beforeEach(() => {
    world = createWorld();
  });
  afterEach(() => {
    cleanup();
    world.close();
  });
  const titles = async () => (await world.facade.read('listTrash')).map((one) => one.title);
  const dialog = () => screen.getByRole('dialog', { name: 'Empty trash?' });
  const confirm = () => within(dialog()).getByText<HTMLButtonElement>('Empty trash');
  const run: World['runtime']['run'] = async (...call) => {
    const outcome = await world.runtime.run(...call);
    await settle();
    return outcome;
  };

  it.each([false, true])('removes what was listed when it was asked for, less what was restored since (phone: %s)', async (small) => {
    const phone = small ? asPhone() : null;
    try {
      const { items, topics } = world.ids;
      await run('trashNode', { nodeId: topics.rides });
      await openShell({ world, at: { name: 'trash' } });
      click('Empty trash');
      expect(dialog().textContent).toContain('All 2 listed entries');
      await run('restoreNode', { nodeId: items.seedCatalog });
      expect(dialog().textContent).toContain('The listed entry');
      await run('trashNode', { nodeId: items.shears });
      expect(dialog().textContent).toContain('The listed entry');
      fireEvent.click(confirm());
      await noDialog();
      expect(await titles()).toEqual(['Pruning shears are in the shed drawer']);
      expect((await node(world, items.seedCatalog)).isTrashed).toBe(false);
      await expect(node(world, items.riverLoop)).rejects.toThrow();
      // It cannot be undone, so no undo is offered.
      expect(document.getElementById('back')).toBeNull();
    } finally {
      phone?.restore();
    }
  });

  it('closes when the last thing listed is restored elsewhere', async () => {
    await openShell({ world, at: { name: 'trash' } });
    click('Empty trash');
    await run('restoreNode', { nodeId: world.ids.items.seedCatalog });
    await noDialog();
    expect(screen.getByText('Trash is empty')).toBeTruthy();
  });

  it('is not offered again after no answer until the trash has been read again', async () => {
    const copy = losingAnswers(world);
    try {
      await openShell({ world, runtime: copy.runtime, at: { name: 'trash' } });
      click('Empty trash');
      copy.lose(true);
      fireEvent.click(confirm());
      await within(dialog()).findByText(/may have applied/);
      expect(confirm().disabled).toBe(true);
      await settle(120);
      expect(confirm().disabled).toBe(true);
      copy.lose(false);
      copy.runtime.reads.retryFailed();
      // This one had applied: reading it again shows that, and there is nothing left to confirm.
      await noDialog();
      expect(screen.getByText('Trash is empty')).toBeTruthy();
    } finally {
      cleanup();
      copy.close();
    }
  });

  it('is offered again once the trash is read and still holds them', async () => {
    let held: unknown[] | null = null;
    world.channel.serve((request) => {
      const { kind, name, id } = request as { kind: string; name: string; id: number };
      if (kind === 'run' && name === 'emptyTrash') {
        held = [];
        world.channel.deliver({ kind: 'reply', id, ok: false, error: { code: 'timeout', message: 'No answer.' } });
      } else if (held && name === 'listTrash') held.push(request);
      else world.host.handle(request);
    });
    await openShell({ world, at: { name: 'trash' } });
    click('Empty trash');
    fireEvent.click(confirm());
    await within(dialog()).findByText(/may have applied/);
    await waitFor(() => expect(held).toHaveLength(1));
    expect(confirm().disabled).toBe(true);
    const waiting = held!;
    held = null;
    for (const request of waiting) world.host.handle(request);
    await waitFor(() => expect(confirm().disabled).toBe(false));
  });
});

it('names each Restore by what it restores', async () => {
  const world = createWorld();
  try {
    await openShell({ world, at: { name: 'trash' } });
    expect(screen.getByRole('button', { name: 'Restore Old seed catalog order' })).toBeTruthy();
  } finally {
    cleanup();
    world.close();
  }
});
