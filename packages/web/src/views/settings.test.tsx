// @vitest-environment jsdom
import { cleanup, waitFor } from '@testing-library/react';
import { HostCallError, type HostConnection } from '@atlas/sync';
import { afterEach, describe, expect, it } from 'vitest';
import { renderView } from '../test/render.js';
import { createWorld, type World } from '../test/world.js';
import { useSettingsView } from './settings.js';

/**
 * The two connection rows of Settings, against a host that answers the
 * facade's host calls as the Linux sidecar does. Made-up values only.
 */

const TOKEN = 'atlas_01JB0000000000000000000009_made-up-secret-made-up-secret';

/** A host that keeps an address and a token, and refuses what the sidecar refuses. */
function host(start: { serverUrl: string | null; token: string | null } = { serverUrl: null, token: null }) {
  const held = { ...start };
  const calls: [string, unknown][] = [];
  const answer = (): HostConnection => ({ serverUrl: held.serverUrl, tokenSet: held.token !== null });
  return {
    held,
    calls,
    hostCalls: (name: string, input: unknown): HostConnection => {
      calls.push([name, input]);
      if (name === 'setServerUrl') {
        const { url } = input as { url: string | null };
        if (url !== null && !url.startsWith('https://')) throw new HostCallError('invalid_server_url', 'That is not an address Atlas can sync with.');
        // A token is kept for the server it was entered for.
        if (url !== null && url !== held.serverUrl) held.token = null;
        held.serverUrl = url;
      }
      if (name === 'replaceDeviceToken') {
        const { token } = input as { token: string };
        if (!token.startsWith('atlas_')) throw new HostCallError('invalid_token', 'That is not a device token.');
        if (held.serverUrl === null) throw new HostCallError('server_needed', 'Set the server address first.');
        held.token = token;
      }
      return answer();
    },
  };
}

let world: World | undefined;
afterEach(() => {
  cleanup();
  world?.close();
  world = undefined;
});

describe('the connection rows of Settings', () => {
  it('are stubs on a host that holds no connection settings', async () => {
    world = createWorld();
    const view = await renderView(world.runtime, () => useSettingsView());
    await world.settle();
    expect(view.data.server).toMatchObject({ missing: true });
    expect(view.data.deviceToken).toMatchObject({ missing: true });
    expect(view.data.agentTools).toMatchObject({ missing: true });
    // Asking anyway is refused, and says so.
    const result = await view.act(() => view.actions.setServerAddress('https://atlas.example.com'));
    expect(result).toMatchObject({ ok: false, uncertain: false, error: { code: 'unsupported' } });
  });

  it('show the address and whether a token is set, and never the token', async () => {
    const sidecar = host({ serverUrl: 'https://atlas.example.com', token: TOKEN });
    world = createWorld({ hostCalls: sidecar.hostCalls });
    const view = await renderView(world.runtime, () => useSettingsView());
    await waitFor(() => expect(view.data.server).toEqual({ missing: false, address: 'https://atlas.example.com' }));
    expect(view.data.deviceToken).toEqual({ missing: false, set: true, label: '••••••••••••' });
    expect(JSON.stringify(view.data)).not.toContain('made-up-secret');
    expect(view.data.agentTools).toMatchObject({ missing: true });
  });

  it('set the address, clear it, and keep the host’s reason when it refuses one', async () => {
    const sidecar = host();
    world = createWorld({ hostCalls: sidecar.hostCalls });
    const view = await renderView(world.runtime, () => useSettingsView());
    await waitFor(() => expect(view.data.server).toEqual({ missing: false, address: '' }));

    expect(await view.act(() => view.actions.setServerAddress('  https://atlas.example.com  '))).toEqual({ ok: true, batchId: null });
    await waitFor(() => expect(view.data.server).toEqual({ missing: false, address: 'https://atlas.example.com' }));
    expect(sidecar.calls.at(-1)).toEqual(['setServerUrl', { url: 'https://atlas.example.com' }]);

    const refused = await view.act(() => view.actions.setServerAddress('http://atlas.example.com'));
    expect(refused).toMatchObject({ ok: false, uncertain: false, error: { code: 'invalid_server_url', message: 'That is not an address Atlas can sync with.' } });
    expect(view.data.server).toEqual({ missing: false, address: 'https://atlas.example.com' });

    expect(await view.act(() => view.actions.setServerAddress('   '))).toEqual({ ok: true, batchId: null });
    await waitFor(() => expect(view.data.server).toEqual({ missing: false, address: '' }));
    expect(sidecar.calls.at(-1)).toEqual(['setServerUrl', { url: null }]);
  });

  it('hand a new token to the host, and learn only that one is set', async () => {
    const sidecar = host({ serverUrl: 'https://atlas.example.com', token: null });
    world = createWorld({ hostCalls: sidecar.hostCalls });
    const view = await renderView(world.runtime, () => useSettingsView());
    await waitFor(() => expect(view.data.deviceToken).toEqual({ missing: false, set: false, label: 'No token' }));

    expect(await view.act(() => view.actions.replaceDeviceToken('not a token'))).toMatchObject({ ok: false, error: { code: 'invalid_token' } });
    expect(view.data.deviceToken).toEqual({ missing: false, set: false, label: 'No token' });

    expect(await view.act(() => view.actions.replaceDeviceToken(` ${TOKEN}\n`))).toEqual({ ok: true, batchId: null });
    await waitFor(() => expect(view.data.deviceToken).toEqual({ missing: false, set: true, label: '••••••••••••' }));
    expect(sidecar.held.token).toBe(TOKEN);
    expect(JSON.stringify(view.data)).not.toContain('made-up-secret');
  });

  it('say there is no token again once the address names another server, and take none while there is no address', async () => {
    const sidecar = host({ serverUrl: 'https://atlas.example.com', token: TOKEN });
    world = createWorld({ hostCalls: sidecar.hostCalls });
    const view = await renderView(world.runtime, () => useSettingsView());
    await waitFor(() => expect(view.data.deviceToken).toEqual({ missing: false, set: true, label: '••••••••••••' }));

    expect(await view.act(() => view.actions.setServerAddress('https://other.example.com'))).toEqual({ ok: true, batchId: null });
    await waitFor(() => expect(view.data.deviceToken).toEqual({ missing: false, set: false, label: 'No token' }));

    expect(await view.act(() => view.actions.setServerAddress(''))).toEqual({ ok: true, batchId: null });
    expect(await view.act(() => view.actions.replaceDeviceToken(TOKEN))).toMatchObject({ ok: false, uncertain: false, error: { code: 'server_needed' } });
    expect(view.data.deviceToken).toEqual({ missing: false, set: false, label: 'No token' });
  });
});
