import type { FacadeChannel, FacadeClient } from '@atlas/sync/client';
import type { AppChannel } from './channel.js';
import { createFacadeClient } from './client.js';
import { isLoopbackSocket, type HostAddress } from './page-key.js';
import { createWebSocketChannel } from './websocket-channel.js';

/**
 * The one place the app picks its channel to the copy. No screen, hook, or
 * view model knows which it is.
 *
 * - A shell that holds the copy itself (the Android app's Worker) sets
 *   `globalThis.__ATLAS__ = { channel }` before the bundle runs, with any
 *   `{ post, onMessage }` channel.
 * - A shell whose copy runs in a process beside the window (the Linux
 *   sidecar) sets `globalThis.__ATLAS__ = { host: { url, secret } }`.
 * - In development, in a plain browser, the developer pastes the page key
 *   the development host printed (`page-key.ts`), and the page passes the
 *   host it names as `key`.
 *
 * The address and the secret always arrive together, as one value from one
 * source, so a secret is never sent to an address it was not issued for.
 * Neither is ever read from the page's URL or from the build's environment.
 */
export interface AtlasShellConfig {
  readonly channel?: FacadeChannel;
  readonly host?: HostAddress;
}

declare global {
  var __ATLAS__: AtlasShellConfig | undefined;
}

export class NoChannelError extends Error {
  constructor() {
    super('No channel to the local copy is configured. Start the page with `npm run dev -w @atlas/web` and paste the page key it prints.');
    this.name = 'NoChannelError';
  }
}

export interface ChannelSources {
  readonly shell?: AtlasShellConfig | undefined;
  /** The host a pasted page key names (development only). */
  readonly key?: HostAddress | null | undefined;
  /** Called once if the host refuses the secret. */
  readonly onRefused?: (() => void) | undefined;
}

export function openChannel(sources: ChannelSources): AppChannel {
  if (sources.shell?.channel !== undefined) return sources.shell.channel;
  const host = sources.shell?.host ?? sources.key ?? null;
  if (host === null || host.url === '' || host.secret === '') throw new NoChannelError();
  if (!isLoopbackSocket(host.url)) throw new Error('The copy is reached on this machine only: the host address must be a localhost WebSocket.');
  return createWebSocketChannel({ url: host.url, secret: host.secret, ...(sources.onRefused !== undefined ? { onRefused: sources.onRefused } : {}) });
}

export interface Connection {
  readonly channel: AppChannel;
  readonly facade: FacadeClient;
}

/** Opens the app's channel and the client on it. */
export function connect(sources: ChannelSources): Connection {
  const channel = openChannel(sources);
  return { channel, facade: createFacadeClient(channel) };
}
