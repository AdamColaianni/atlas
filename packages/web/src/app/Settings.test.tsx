// @vitest-environment jsdom
import { cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { HostCallError } from '@atlas/sync';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asPhone } from '../test/phone.js';
import { button, focus, openShell, press, settle, type } from '../test/shell.js';
import { createWorld, type World } from '../test/world.js';
import { enter, fill } from './screen-fixture.js';
import Settings from './Settings.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});
const settings = () => world.facade.read('getSettings');
const limit = () => screen.getByLabelText<HTMLInputElement>('Do next limit');
const zone = () => screen.getByRole<HTMLInputElement>('combobox', { name: 'Time zone' });

it('saves the limit and timeline preference after retry and reconnect', async () => {
  await enter(world, { name: 'settings' }, <Settings phone={false} />);
  fill('Do next limit', '9');
  fireEvent.blur(screen.getByLabelText('Do next limit'));
  await waitFor(async () => expect((await settings()).do_next_limit).toBe(9));
  fill('Open timeline', 'last');
  await waitFor(async () => expect((await settings()).timeline_opens).toBe('last'));
  expect(screen.getByText('Replace…').hasAttribute('disabled')).toBe(true);
  expect(screen.getAllByText('Not available yet.')).toHaveLength(3);
});

describe('shorthand', () => {
  const form = (name: string) => screen.getByRole('form', { name });
  const aliases = () => world.facade.read('listAliases');
  const lbs = { term: 'lbs', expansion: 'local bike shop' };

  it('adds to an empty table, changes in place and deletes immediately', async () => {
    world.engine.run('removeAlias', lbs);
    await openShell({ world, at: { name: 'settings' } });
    type('Short word', 'gh');
    expect(screen.queryByText('Enter what the shorthand stands for.')).toBeNull();
    fireEvent.click(button('Add'));
    expect(screen.getByText('Enter what the shorthand stands for.')).toBeTruthy();
    type('What it stands for', 'GitHub');
    expect(screen.queryByText('Enter what the shorthand stands for.')).toBeNull();
    fireEvent.click(button('Add'));
    const row = await screen.findByRole('form', { name: 'gh · github' });
    expect(await aliases()).toEqual([{ term: 'gh', expansion: 'github' }]);
    expect(within(row).getAllByRole('button').map((button) => button.textContent)).toEqual(['Change', 'Delete']);
    fireEvent.click(button('Change', row));
    const edit = within(row);
    fireEvent.change(edit.getByLabelText('Short word'), { target: { value: 'gc' } });
    fireEvent.change(edit.getByLabelText('What it stands for'), { target: { value: 'Garden club' } });
    // Hold the second half of the change long enough to read the intermediate table.
    let finish: (() => void) | undefined;
    let refresh: (() => void) | undefined;
    let holdRead = false;
    world.channel.serve((request) => {
      if (request && typeof request === 'object' && 'name' in request && request.name === 'removeAlias' && !finish) {
        finish = () => world.host.handle(request);
      } else if (holdRead && request && typeof request === 'object' && 'name' in request && request.name === 'listAliases' && !refresh) {
        refresh = () => world.host.handle(request);
      } else world.host.handle(request);
    });
    const checkRow = () => {
      expect(form('gc · garden club')).toBe(row);
      expect(edit.getByText('garden club')).toBeTruthy();
      expect(screen.queryByText('github')).toBeNull();
    };
    fireEvent.click(button('Save', row));
    checkRow();
    await waitFor(() => expect(finish).toBeDefined());
    await settle();
    expect(await aliases()).toHaveLength(2);
    checkRow();
    holdRead = true;
    finish!();
    await waitFor(() => expect(refresh).toBeDefined());
    await settle();
    checkRow();
    refresh!();
    await waitFor(() => expect(button('Delete', form('gc · garden club')).disabled).toBe(false));
    const changed = form('gc · garden club');
    await waitFor(async () => expect(await aliases()).toEqual([{ term: 'gc', expansion: 'garden club' }]));
    fireEvent.click(button('Delete', changed));
    await waitFor(() => expect(screen.queryByText('garden club')).toBeNull());
    expect(await aliases()).toEqual([]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(form('New shorthand')).toBeTruthy();
  });

  it('shows the problem beside a duplicate word and saves nothing on Add or Save', async () => {
    const other = { term: 'gc', expansion: 'garden club' };
    world.engine.run('addAlias', other);
    await openShell({ world, at: { name: 'settings' } });
    const before = world.runtime.undoable.get();
    for (const row of [form('New shorthand'), form('gc · garden club')]) {
      const fields = within(row);
      const change = fields.queryByText('Change');
      if (change) fireEvent.click(change);
      fireEvent.change(fields.getByLabelText('What it stands for'), { target: { value: 'another meaning' } });
      fireEvent.change(fields.getByLabelText('Short word'), { target: { value: ' LBS ' } });
      const message = '“lbs” already stands for “local bike shop”.';
      expect(fields.queryByText(message)).toBeNull();
      fireEvent.click(button(change ? 'Save' : 'Add', row));
      expect(fields.getByText(message)).toBeTruthy();
      fireEvent.change(fields.getByLabelText('Short word'), { target: { value: 'lbs' } });
      expect(fields.queryByText(message)).toBeNull();
      await settle();
      expect(await aliases()).toEqual([other, lbs]);
      expect(world.runtime.undoable.get()).toEqual(before);
    }
  });
});

describe('the server address and device token', () => {
  const server = () => screen.getByLabelText<HTMLInputElement>(/^Server address/);
  const token = 'atlas_made-up-device-token';
  const field = () => screen.getByLabelText<HTMLInputElement>('New token');
  /** The sidecar requires an https address before it will take a token. */
  function withHost(start: string | null, tokenSet = false, delay?: Promise<void>) {
    const held = { serverUrl: start, tokenSet, calls: [] as unknown[] };
    world.close();
    world = createWorld({
      hostCalls: async (name, input) => {
        if (name === 'setServerUrl') {
          held.calls.push(input);
          const { url } = input as { url: string | null };
          if (url !== null && !url.startsWith('https://')) throw new HostCallError('invalid_server_url', 'That is not an address Atlas can sync with.');
          // As the sidecar does: a token is kept for the server it was entered for, and removed when the address names another.
          if (url !== null && url !== held.serverUrl) held.tokenSet = false;
          held.serverUrl = url;
        }
        if (name === 'replaceDeviceToken') {
          held.calls.push(input);
          if (!held.serverUrl) throw new HostCallError('server_needed', 'Set the server address first.');
          await delay;
          held.tokenSet = true;
        }
        return { serverUrl: held.serverUrl, tokenSet: held.tokenSet };
      },
    });
    return held;
  }

  it('shows what the host holds, and is saved by Enter and by leaving the field', async () => {
    const held = withHost('https://atlas.example.com');
    await openShell({ world, at: { name: 'settings' } });
    await waitFor(() => expect(server().value).toBe('https://atlas.example.com'));
    expect(server().disabled).toBe(false);
    // This host has no agent tools; the address and the token row are there.
    expect(screen.getAllByText('Not available yet.')).toHaveLength(1);
    expect(screen.getByText('No token')).toBeTruthy();
    focus(server());
    fireEvent.change(server(), { target: { value: 'https://other.example.com' } });
    press('Enter');
    await waitFor(() => expect(held.serverUrl).toBe('https://other.example.com'));
    fireEvent.change(server(), { target: { value: '' } });
    fireEvent.blur(server());
    await waitFor(() => expect(held.serverUrl).toBeNull());
    expect(held.calls).toEqual([{ url: 'https://other.example.com' }, { url: null }]);
  });

  it('says whether a token is set, and that there is none once the address names another server', async () => {
    withHost('https://atlas.example.com', true);
    await openShell({ world, at: { name: 'settings' } });
    await waitFor(() => expect(server().value).toBe('https://atlas.example.com'));
    expect(screen.getByText('••••••••••••')).toBeTruthy();
    expect(screen.queryByText('No token')).toBeNull();
    focus(server());
    fireEvent.change(server(), { target: { value: 'https://other.example.com' } });
    press('Enter');
    await screen.findByText('No token');
    expect(screen.queryByText('••••••••••••')).toBeNull();
  });

  it('shows the saved address and the host’s refusal until Escape', async () => {
    const held = withHost('https://atlas.example.com');
    await openShell({ world, at: { name: 'settings' } });
    await waitFor(() => expect(server().value).toBe('https://atlas.example.com'));
    focus(server());
    fireEvent.change(server(), { target: { value: 'http://atlas.example.com' } });
    fireEvent.blur(server());
    await screen.findByText('That is not an address Atlas can sync with.');
    expect(server().value).toBe('https://atlas.example.com');
    expect(held.serverUrl).toBe('https://atlas.example.com');
    focus(server());
    press('Escape');
    expect(server().value).toBe('https://atlas.example.com');
    expect(screen.queryByText(/not an address/)).toBeNull();
  });

  async function openTokenDialog() {
    await openShell({ world, at: { name: 'settings' } });
    const replace = button('Replace…');
    await waitFor(() => expect(replace.disabled).toBe(false));
    fireEvent.click(replace);
    return screen.getByRole('dialog', { name: 'Replace device token' });
  }

  // A longer limit: this one can take more than five seconds on a busy machine.
  it.each([false, true])('submits the masked token once, then clears it and returns focus (phone: %s)', { timeout: 30_000 }, async (small) => {
    const phone = small ? asPhone() : null;
    try {
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const held = withHost('https://atlas.example.com', false, pending);
      const dialog = await openTokenDialog();
      expect(within(dialog).getByText('Use the new token for this device to reconnect.')).toBeTruthy();
      const input = field();
      expect(document.activeElement).toBe(input);
      expect(input.type).toBe('password');
      expect(input.autocomplete).toBe('off');
      expect(input.required).toBe(true);
      expect(button('Cancel')).toBeTruthy();
      type('New token', token);
      expect(document.body.innerHTML).not.toContain(token);
      const submit = button('Replace token');
      // jsdom leaves implicit submission to the caller when Enter isn't intercepted.
      expect(press('Enter')).toBe(true);
      fireEvent.submit(input.form!);
      expect(submit.disabled).toBe(true);
      fireEvent.click(submit);
      await waitFor(() => expect(held.calls).toEqual([{ token }]));
      finish();
      await screen.findByText('••••••••••••');
      expect(held.calls).toHaveLength(1);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(input.value).toBe('');
      expect(document.body.innerHTML).not.toContain(token);
      // The dialog gives focus back in its effect cleanup, after the token mask is drawn.
      await waitFor(() => expect(document.activeElement).toBe(button('Replace…')));
    } finally {
      phone?.restore();
    }
  });

  it('keeps a refused token and the host’s reason in the dialog until discarded', async () => {
    const held = withHost(null);
    const dialog = await openTokenDialog();
    const input = field();
    type('New token', token);
    fireEvent.click(button('Replace token'));
    await within(dialog).findByText('Set the server address first.');
    expect(button('Replace token').disabled).toBe(false);
    expect(held.calls).toEqual([{ token }]);
    expect(input.value).toBe(token);
    expect(document.body.innerHTML).not.toContain(token);
    press('Escape');
    fireEvent.click(dialog.parentElement!);
    expect(field().value).toBe(token);
    expect(within(dialog).getByText(/aren’t saved/)).toBeTruthy();
    fireEvent.click(button('Discard'));
    expect(input.value).toBe('');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body.innerHTML).not.toContain(token);
    expect(document.activeElement).toBe(button('Replace…'));
    fireEvent.click(button('Replace…'));
    expect(field().value).toBe('');
    expect(screen.queryByText('Set the server address first.')).toBeNull();
    fireEvent.click(button('Cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(held.calls).toHaveLength(1);
  });
});

describe('the Do next limit', () => {
  it.each([false, true])('is saved by Enter (phone: %s)', async (small) => {
    const phone = small ? asPhone() : null;
    try {
      await openShell({ world, at: { name: 'settings' } });
      focus(limit());
      type('Do next limit', '7');
      press('Enter');
      await waitFor(async () => expect((await settings()).do_next_limit).toBe(7));
      expect(limit().value).toBe('7');
    } finally {
      phone?.restore();
    }
  });

  it.each(['0', '500', '2.5', ''])('shows the saved limit and the reason for refusing %j until Escape', async (text) => {
    await openShell({ world, at: { name: 'settings' } });
    focus(limit());
    type('Do next limit', text);
    fireEvent.blur(limit());
    await screen.findByText('Choose a whole number from 1 to 50.');
    expect(limit().value).toBe('5');
    expect((await settings()).do_next_limit).toBe(5);
    press('Escape');
    expect(limit().value).toBe('5');
    expect(screen.queryByText(/whole number/)).toBeNull();
  });
});

describe('the time zone', () => {
  it('filters anywhere, ignoring case and treating spaces like underscores', async () => {
    await openShell({ world, at: { name: 'settings' } });
    focus(zone());
    type('Time zone', 'nEW y');
    const list = screen.getByRole('listbox');
    expect(within(list).getByRole('option').textContent).toBe('America/New_York');
    type('Time zone', 'new_y');
    expect(within(list).getByRole('option').textContent).toBe('America/New_York');
    press('Enter');
    await waitFor(async () => expect((await settings()).timezone).toBe('America/New_York'));
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('moves the highlight with the arrow keys and saves only on Enter', async () => {
    await openShell({ world, at: { name: 'settings' } });
    focus(zone());
    type('Time zone', 'Europe/M');
    const list = within(screen.getByRole('listbox'));
    const options = list.getAllByRole('option');
    press('ArrowDown');
    expect(zone().getAttribute('aria-activedescendant')).toBe(options[1]!.id);
    press('ArrowUp');
    expect(list.getByRole('option', { selected: true })).toBe(options[0]);
    await settle();
    expect((await settings()).timezone).toBe('UTC');
    press('Enter');
    await waitFor(async () => expect((await settings()).timezone).toBe(options[0]!.textContent));
  });

  it('drops unchosen text on Escape or blur and saves a clicked match', async () => {
    await openShell({ world, at: { name: 'settings' } });
    focus(zone());
    type('Time zone', 'Lisbon');
    press('Escape');
    expect(zone().value).toBe('UTC');
    type('Time zone', 'no such zone');
    press('Enter');
    fireEvent.blur(zone());
    expect(zone().value).toBe('UTC');
    type('Time zone', 'sao paulo');
    fireEvent.click(screen.getByRole('option', { name: 'America/Sao_Paulo' }));
    await waitFor(async () => expect((await settings()).timezone).toBe('America/Sao_Paulo'));
  });
});
