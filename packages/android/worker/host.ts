/**
 * The host of the copy on Android: the sync engine and the facade over an
 * open copy, and the answers to the screens' host calls. It does what
 * `packages/desktop/sidecar/sidecar.ts` does for the Linux app, with the
 * shell (`shell.ts`) in the place of a file and a network of its own.
 *
 * - With an address and a token for it, the engine runs. With either
 *   missing it is made and never started: the copy takes every change and
 *   queues it, as a device with no network does.
 * - The rules about the address and the token are the shell's, in Rust: an
 *   address is https and nothing after the name, another server is asked
 *   about in Android's own dialog, a token belongs to the server it was
 *   entered for, and neither this Worker nor the page ever gets it back.
 *   Nothing here could loosen them.
 * - A copy that has synced with one server is not given to a device of
 *   another: it is left as it is, and the engine stops with `wrong_server`.
 * - Everything the page is sent goes through the journal's keeper
 *   (`journal.ts`), so no change is confirmed before it is in the app's own
 *   file, where the webview cannot clear it. That it was made is told
 *   before that (`made.ts`), so the screens do not wait for a disk.
 * - What went wrong in the journal, or with the shell's settings, is in the
 *   connection state's `lastError`, unless sync itself has stopped on
 *   something.
 * - A copy that stands past its server stops with `ahead_of_server` and
 *   keeps everything. Nothing here turns that into a snapshot.
 */
import { getServerId, pairDeviceCopy, type AtlasDb } from '@atlas/core/browser';
import { HostCallError, SyncClient, serveFacade, webSocketTransport, type BackoffOptions, type FacadeHost, type FacadeOutbound, type FacadeState, type HostCallName, type HostConnection, type SyncErrorInfo, type Transport, type WebSocketLike } from '@atlas/sync';
import { identityOf } from './copy.ts';
import { JournalKeeper, READ_AGAIN, type Journal } from './journal.ts';
import { madeTeller, type Made } from './made.ts';
import type { Shell, ShellConnection } from './shell.ts';

export interface CopyHostOptions {
  readonly db: AtlasDb;
  readonly shell: Shell;
  /** The shell's file of what the server has not answered. */
  readonly journal: Journal;
  /** Sends one message to the page. */
  readonly post: (message: FacadeOutbound | Made) => void;
  /** Hears what went wrong, one line each: never a token, or anything typed. */
  readonly complain?: (line: string) => void;
  /** The engine's waits, for a test that cannot wait a second. */
  readonly backoff?: Partial<BackoffOptions>;
}

export interface CopyHost {
  /** Answers one request from the page. */
  handle(request: unknown): void;
  /** The app is on screen again, or the network is back: try the server at once. */
  wake(): void;
  stop(): void;
}

/** For a copy with no server: the engine is never started, so this is never called. */
const noServer: Transport = {
  connect() {
    throw new Error('This copy is offline.');
  },
};

const OFFLINE: ShellConnection = { serverUrl: null, deviceId: null };

const OP_START = '{"type":"op"';

/**
 * A socket that lets a change out only once the journal has it as sent. What
 * is sent after it waits behind it. When the journal cannot be written, the
 * connection ends and the engine tries again later.
 */
function afterJournal(socket: WebSocketLike, keeper: JournalKeeper): WebSocketLike {
  let waiting = 0;
  let line: Promise<void> = Promise.resolve();
  let cut: (() => void) | null = null;
  const ready = (data: string): boolean => !data.startsWith(OP_START) || keeper.maySend((JSON.parse(data) as { opId: string }).opId);
  return {
    get readyState() {
      return socket.readyState;
    },
    send(data) {
      if (waiting === 0 && ready(data)) return socket.send(data);
      waiting++;
      line = line.then(async () => {
        if (socket.readyState === 1 && !ready(data)) await keeper.flush();
        waiting--;
        if (socket.readyState !== 1) return;
        if (ready(data)) return socket.send(data);
        socket.close();
        cut?.();
      });
    },
    close: (code, reason) => socket.close(code, reason),
    addEventListener(type, listener) {
      if (type === 'close') cut = () => listener({});
      if (type !== 'message') return socket.addEventListener(type, listener);
      socket.addEventListener(type, (event) => {
        // The server may tell of a scrub.
        keeper.noteStart();
        listener(event);
      });
    },
  };
}

export async function startCopyHost(options: CopyHostOptions): Promise<CopyHost> {
  const { db, shell } = options;
  const complain = options.complain ?? ((): void => undefined);
  let settings = OFFLINE;
  /** Why the shell could not say where this copy syncs. */
  let unread: SyncErrorInfo | null = null;
  let stopped = false;

  // First of all: a copy the webview cleared gets its unsent changes back before anything reads it.
  const keeper = await JournalKeeper.start({ db, journal: options.journal, post: options.post, complain });

  const withTrouble = (state: FacadeState): FacadeState => {
    const halted = state.status === 'error' || state.status === 'needs-update' || state.status === 'signed-out';
    const trouble = halted && state.lastError !== null ? null : (unread ?? keeper.trouble());
    return trouble === null ? state : { ...state, lastError: trouble };
  };
  /** The page's requests for the state, until they are answered. */
  const stateAsked = new Set<number>();
  const made = madeTeller({ db, tell: options.post, undone: () => options.post(READ_AGAIN) });
  const post = (message: FacadeOutbound): void => {
    // The screens have this already, with the new answers.
    if (message.kind === 'change' && message.notice.source === 'local' && made.told(message.notice.opId)) return;
    if (message.kind === 'state') keeper.post({ ...message, state: withTrouble(message.state) });
    else if (message.kind === 'reply' && stateAsked.delete(message.id) && message.ok) keeper.post({ ...message, value: withTrouble(message.value as FacadeState) });
    else keeper.post(message);
  };
  const askConnection = async (): Promise<ShellConnection> => {
    try {
      const said = await shell.connection();
      unread = null;
      return said;
    } catch (error) {
      unread = error instanceof HostCallError ? { code: error.code, message: error.message } : { code: 'config_unreadable', message: 'Atlas could not read where it syncs. Nothing was changed. Close Atlas and open it again.' };
      throw error;
    }
  };

  const offlineEngine = (): SyncClient => new SyncClient({ db, transport: noServer, fetchSnapshot: () => Promise.reject(new Error('This copy is offline.')) });

  /** The engine for the settings as they are: started when there is a server and a token, and never otherwise. */
  const makeEngine = (): SyncClient => {
    const { serverUrl, deviceId } = settings;
    if (serverUrl === null || deviceId === null) return offlineEngine();
    const serverId = new URL(serverUrl).origin;
    const belongsTo = getServerId(db);
    // The copy is the device the token names from here on; what it queued under another identity goes with it.
    if (belongsTo === null || belongsTo === serverId) pairDeviceCopy(db, identityOf(deviceId), { kind: 'phone' });
    else complain('this copy belongs to another server. It is not synced with this one.');
    const made = new SyncClient({
      db,
      serverId,
      transport: webSocketTransport({ create: () => afterJournal(shell.socket(), keeper) }),
      checkAccess: () => shell.access(),
      fetchSnapshot: () => {
        keeper.noteStart();
        return shell.snapshot();
      },
      onError: () => complain('a listener of the sync engine failed.'),
      ...(options.backoff !== undefined ? { backoff: options.backoff } : {}),
    });
    made.start();
    return made;
  };

  /** Makes the engine, or an offline one when the copy could not be given to the token's device. Says which. */
  const tryEngine = (): { readonly engine: SyncClient; readonly failed: boolean } => {
    try {
      return { engine: makeEngine(), failed: false };
    } catch (error) {
      complain(`this copy could not be given to the device: ${error instanceof Error ? error.message : 'unknown'}`);
      return { engine: offlineEngine(), failed: true };
    }
  };

  try {
    settings = await askConnection();
  } catch {
    // The copy works all the same; the settings are asked for again at the next change.
    complain('the shell did not say where this copy syncs. It stays offline.');
  }

  const connection = (): HostConnection => ({ serverUrl: settings.serverUrl, tokenSet: settings.deviceId !== null });

  const hostCalls = async (name: HostCallName, input: unknown): Promise<HostConnection> => {
    switch (name) {
      case 'getConnection':
        // Settings opens all the same: entering the address again is the way out of a damaged file.
        return unread === null ? connection() : changed().catch(connection);
      case 'setServerUrl': {
        const url = (input as { url: string | null }).url?.trim() ?? '';
        await shell.setServer(url === '' ? null : url);
        return changed();
      }
      case 'replaceDeviceToken':
        await shell.setToken((input as { token: string }).token.trim());
        return changed();
      // The agent tools are the desktop's alone.
      case 'getAgentTools':
      case 'copyAgentToolsSecret':
        throw new HostCallError('unsupported', 'This phone runs no agent tools.');
    }
  };

  let { engine } = tryEngine();
  const serve = (): FacadeHost => serveFacade({ engine, db, viewer: 'user', post, hostCalls });
  let facade = serve();
  // Being given to a device changes what the entries say.
  void keeper.flush();
  // After the requests that have waited, which `main.ts` hands over as soon as this returns.
  setTimeout(() => stopped || keeper.noteStart(), 0);

  /** One at a time, each reading the shell's settings afresh, so the last change is the one that stands. */
  let applying: Promise<unknown> = Promise.resolve();
  const changed = (): Promise<HostConnection> => {
    const applied = applying.then(async () => {
      const next = await askConnection();
      if (stopped) return connection();
      settings = next;
      engine.stop();
      const made = tryEngine();
      engine = made.engine;
      facade.close();
      facade = serve();
      // The new engine tells of changes from now on; where it stands at this moment is said once here.
      post({ kind: 'state', state: engine.getState() });
      if (made.failed) throw new HostCallError('pairing_failed', 'The settings were saved, but this copy could not be given to that device. It stays offline.');
      return connection();
    });
    applying = applied.catch(() => undefined);
    return applied;
  };

  return {
    handle: (request) => {
      const asked = request as { readonly kind?: unknown; readonly id?: unknown } | null;
      if (asked?.kind === 'state' && typeof asked.id === 'number') stateAsked.add(asked.id);
      if (asked?.kind === 'host' && typeof asked.id === 'number') keeper.hold(asked.id, false);
      if (asked?.kind !== 'run' || typeof asked.id !== 'number') return facade.handle(request);
      const { id } = asked;
      const run = (): void => made.run(asked, (bare) => facade.handle(bare));
      keeper.hold(id, true);
      if (!keeper.behind) return run();
      void keeper.flush().then((kept) => {
        if (kept) run();
        else post({ kind: 'reply', id, ok: false, error: { code: 'not_kept', message: 'Nothing was changed: Atlas cannot save on this phone now. The phone may be full. Free some space and try again.' } });
      });
    },
    wake: () => {
      if (keeper.behind) void keeper.flush();
      if (unread !== null) void changed().catch(() => undefined);
      engine.online();
    },
    stop: () => {
      stopped = true;
      keeper.stop();
      engine.stop();
      facade.close();
    },
  };
}
