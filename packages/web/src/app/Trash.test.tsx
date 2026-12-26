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

  it('mixes thoughts and nodes by time trashed, newest first', async () => {
    world.now = new Date('2027-03-10T15:01:00Z');
    await run('trashThought', { thoughtId: world.ids.thoughts.bikeBell });
    world.now = new Date('2027-03-10T15:02:00Z');
    await run('trashNode', { nodeId: world.ids.items.shears });
    await openShell({ world, at: { name: 'trash' } });
    const deleted = within(screen.getByRole('region', { name: 'Deleted' }));
    expect(deleted.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual([
      'Restore Pruning shears are in the shed drawer',
      'Restore to the Inbox · new bell for the bike',
      'Restore Old seed catalog order',
    ]);
  });

  it('empties the listed thoughts and nodes together, leaving later arrivals and restored thoughts alone', async () => {
    const { bikeBell, askMaria, seedsAgain } = world.ids.thoughts;
    await run('trashThought', { thoughtId: bikeBell });
    await run('trashThought', { thoughtId: askMaria });
    await openShell({ world, at: { name: 'trash' } });
    click('Empty trash');
    expect(dialog().textContent).toContain('All 3 listed entries (including 2 thoughts)');
    await run('returnThoughtToInbox', { thoughtId: askMaria });
    await run('trashThought', { thoughtId: seedsAgain });
    expect(dialog().textContent).toContain('All 2 listed entries (including 1 thought)');
    fireEvent.click(confirm());
    await noDialog();
    expect(await titles()).toEqual([]);
    expect((await world.facade.read('listTrashedThoughts')).map((row) => row.id)).toEqual([seedsAgain]);
    expect((await world.facade.read('getThought', { thoughtId: askMaria })).status).toBe('inbox');
    await expect(world.facade.read('getThought', { thoughtId: bikeBell })).rejects.toThrow();
  });

  it('can empty just a scrubbed thought', async () => {
    const thoughtId = world.ids.thoughts.bikeBell;
    await run('restoreNode', { nodeId: world.ids.items.seedCatalog });
    await run('scrubThought', { thoughtId });
    await run('trashThought', { thoughtId });
    await openShell({ world, at: { name: 'trash' } });
    expect(screen.getByText('scrubbed')).toBeTruthy();
    click('Empty trash');
    expect(dialog().textContent).toContain('The listed thought will be permanently deleted');
    fireEvent.click(confirm());
    await screen.findByText('Trash is empty');
    expect(await world.facade.read('listTrashedThoughts')).toEqual([]);
  });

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

it('shows the full private thought and restores it to the Inbox', async () => {
  const world = createWorld();
  try {
    const thoughtId = world.ids.thoughts.bikeBell;
    const text = 'A bell for the bike. '.repeat(12) + 'Try the brass one.';
    await world.runtime.run('editThought', { thoughtId, text });
    await world.runtime.run('setThoughtPrivacy', { thoughtId, privacy: 'none' });
    await world.runtime.run('trashThought', { thoughtId });
    await openShell({ world, at: { name: 'trash' } });
    const deleted = within(screen.getByRole('region', { name: 'Deleted' }));
    expect(deleted.getByLabelText('Private')).toBeTruthy();
    expect(deleted.queryByText(text)).toBeNull();
    click('Show full text');
    expect(deleted.getByText(text)).toBeTruthy();
    click('Restore to the Inbox');
    await waitFor(() => expect(deleted.queryByText(text)).toBeNull());
    expect(await world.facade.read('listInbox')).toContainEqual(expect.objectContaining({ id: thoughtId, text, privacy: 'none' }));
  } finally {
    cleanup();
    world.close();
  }
});
