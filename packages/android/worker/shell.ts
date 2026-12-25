/**
 * What the Worker and the shell (the Rust side, `src-tauri/src`) say to each
 * other. A Worker cannot call the shell itself, so the page's bridge
 * (`page/bridge.ts`) carries each message across and adds nothing. A script
 * in the page could do more, so what the shell says of the server, and what
 * is said to the server, is sealed (`Line` below; `src-tauri/src/line.rs`):
 * the page can hold such a message back, and nothing else.
 *
 * The shell holds the server address and the device token, and is the only
 * thing that reaches the network. It hands out neither a socket to anywhere
 * else nor the token: what comes back is the address, whether a token is
 * set, and the id of the device the token names.
 */
import { seal, unseal } from './seal.ts';
import { HostCallError, type AccessAnswer, type SocketEvent, type WebSocketLike } from '@atlas/sync';

export interface ShellConnection {
  readonly serverUrl: string | null;
  /** The device the token names, or null when no token is set for the server at the address. */
  readonly deviceId: string | null;
}

/** The shell as the copy's host uses it. */
export interface Shell {
  connection(): Promise<ShellConnection>;
  /** Asks the person first when the server is another one. */
  setServer(url: string | null): Promise<void>;
  setToken(token: string): Promise<void>;
  /** An authenticated `GET /me`. */
  access(): Promise<AccessAnswer>;
  /** An authenticated `GET /sync/snapshot`, in chunks of text as they arrive. */
  snapshot(): AsyncIterable<string>;
  /** Opens `GET /sync` with the token in its header. */
  socket(): WebSocketLike;
  /** One sealed message to the journal, and its sealed answer (`seal.ts`). */
  journal(sealed: string): Promise<string>;
}

export type ShellCommand = 'connection_get' | 'connection_set_server' | 'connection_set_token' | 'server_access' | 'server_snapshot' | 'sync_open' | 'sync_send' | 'sync_close' | 'journal_ask';

/** What the shell tells of a socket. */
export type ShellSocketEvent =
  | { readonly type: 'open' }
  | { readonly type: 'message'; readonly text: string }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'close'; readonly code: number | null; readonly reason: string };

/** Worker to page. */
export type FromWorker =
  /** For the native screens, as text (`native.ts`). */
  | { readonly to: 'page'; readonly message: string }
  | { readonly to: 'shell'; readonly id: number; readonly command: ShellCommand; readonly args: Readonly<Record<string, unknown>> };

/** Page to Worker. */
export type ToWorker =
  /** The key of the seal (`seal.ts`). The first message, and only once; null when the shell gave none. */
  | { readonly to: 'seal'; readonly key: string | null }
  /** SQLite, compiled in the page while this Worker's script was read. Null when that failed: the Worker then does it itself. */
  | { readonly to: 'sqlite'; readonly module: WebAssembly.Module | null }
  /** From the native screens, as text. */
  | { readonly to: 'copy'; readonly message: string }
  /** The answer to a command. */
  | { readonly to: 'answer'; readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly to: 'answer'; readonly id: number; readonly ok: false; readonly error: unknown }
  /** What a command says while it runs: a socket's events, a snapshot's chunks. */
  | { readonly to: 'event'; readonly id: number; readonly event: unknown }
  /** The app is on screen again, or the network is back. */
  | { readonly to: 'wake' };

interface Call {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly onEvent?: (event: unknown) => void;
}

/** A refusal as the shell sends one: a code and words fit to show. Anything else is not repeated. */
function refusal(error: unknown): Error {
  const said = error as { code?: unknown; message?: unknown } | null;
  if (typeof said === 'object' && said !== null && typeof said.code === 'string' && typeof said.message === 'string') return new HostCallError(said.code, said.message);
  return new Error('The app could not do that.');
}

class ShellSocket implements WebSocketLike {
  readyState = 0;
  private readonly listeners: { type: string; listener: (event: SocketEvent) => void }[] = [];
  constructor(
    private readonly transmit: (text: string) => void,
    private readonly end: (code: number, reason: string) => void,
  ) {}
  send(data: string): void {
    if (this.readyState === 1) this.transmit(data);
  }
  close(code = 1000, reason = ''): void {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    this.end(code, reason);
  }
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: SocketEvent) => void): void {
    this.listeners.push({ type, listener });
  }
  hear(event: ShellSocketEvent): void {
    if (this.readyState === 3) return;
    if (event.type === 'open') this.readyState = 1;
    if (event.type === 'close') this.readyState = 3;
    const told: SocketEvent =
      event.type === 'message' ? { data: event.text } : event.type === 'error' ? { message: event.message } : event.type === 'close' ? { ...(event.code !== null ? { code: event.code } : {}), reason: event.reason } : {};
    for (const one of this.listeners) if (one.type === event.type) one.listener(told);
  }
}

/**
 * One request to the server and all that comes of it: a socket, a snapshot,
 * or one question. Every message names the line and has a number, each way,
 * and is sealed. So one from another line, one made up, and one that was
 * there before are passed over, and a missing one is noticed.
 */
class Line {
  private readonly id = crypto.randomUUID();
  private said = 0;
  private heard = 0;
  private going: Promise<unknown> = Promise.resolve();
  private coming: Promise<unknown> = Promise.resolve();
  constructor(private readonly key: string) {}

  /** Seals the next message and hands it to `carry`, in the order they were said. */
  say(asked: { readonly ask: string; readonly [more: string]: unknown }, carry: (sealed: string) => void): void {
    const n = this.said++;
    this.going = this.going.then(async () => carry(await seal(this.key, 'atlas-sync-ask', { line: this.id, n, ...asked }))).catch(() => undefined);
  }

  /** Opens a message and hands what the shell said to `take`, in the order they came. `other`: it was not the shell's next one. `broken`: one before it is missing. */
  hear(sealed: unknown, take: (event: unknown) => void, broken: () => void, other: () => void = () => undefined): void {
    this.coming = this.coming
      .then(async () => {
        const told = (await unseal(this.key, 'atlas-sync-answer', String(sealed)).catch(() => null)) as { line: unknown; n: number; event: unknown } | null;
        if (told === null || told.line !== this.id || told.n < this.heard) return other();
        if (told.n > this.heard) return broken();
        this.heard++;
        take(told.event);
      })
      .catch(() => undefined);
  }
}

const HELD_BACK = 'A message from the server did not reach Atlas.';

/** The same function, with its first call made now: the first one to ask later gets that answer, good or bad, and the next ones ask anew. */
export function early<T>(ask: () => Promise<T>): () => Promise<T> {
  let first: Promise<T> | null = ask();
  // Whoever asks hears of the failure.
  first.catch(() => undefined);
  return () => {
    const answer = first ?? ask();
    first = null;
    return answer;
  };
}

/** The shell as reached over messages, with the key of the seal. `receive` takes the page's `answer` and `event` messages. */
export function messageShell(post: (message: FromWorker) => void, key: string): Shell & { receive(message: ToWorker): void } {
  let last = 0;
  const calls = new Map<number, Call>();
  const call = (command: ShellCommand, args: Readonly<Record<string, unknown>> = {}, onEvent?: (event: unknown) => void, id = ++last): Promise<unknown> =>
    new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject, ...(onEvent !== undefined ? { onEvent } : {}) });
      post({ to: 'shell', id, command, args });
    });
  /** One question, and its one answer. */
  const ask = (command: ShellCommand, what: string): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const line = new Line(key);
      const no = (): void => reject(new Error(HELD_BACK));
      line.say({ ask: what }, (sealed) => void call(command, { sealed }).then((answer) => line.hear(answer, resolve, no, no), reject));
    });

  return {
    connection: async () => (await ask('connection_get', 'connection')) as ShellConnection,
    setServer: async (url) => void (await call('connection_set_server', { url })),
    setToken: async (token) => void (await call('connection_set_token', { token })),
    journal: async (sealed) => String(await call('journal_ask', { sealed })),
    access: async () => (await ask('server_access', 'access')) as AccessAnswer,
    async *snapshot() {
      const chunks: string[] = [];
      let wake = (): void => undefined;
      let ended = false;
      let failure: unknown = null;
      const id = ++last;
      const line = new Line(key);
      const fail = (error: unknown): void => {
        failure = error;
        calls.delete(id);
        wake();
      };
      const take = (event: unknown): void => {
        // Text is a chunk; anything else is the shell's word that the last one has been sent.
        if (typeof event === 'string') chunks.push(event);
        else {
          ended = true;
          calls.delete(id);
        }
        wake();
      };
      line.say({ ask: 'snapshot' }, (sealed) => {
        call('server_snapshot', { sealed }, (event) => line.hear(event, take, () => fail(new Error(HELD_BACK))), id).catch(fail);
      });
      for (;;) {
        const next = chunks.shift();
        if (next !== undefined) yield next;
        else if (failure !== null) throw failure;
        else if (ended) return;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    },
    socket() {
      let socket: ShellSocket;
      const id = ++last;
      const line = new Line(key);
      const quiet = (command: ShellCommand) => (sealed: string) => void call(command, { sealed }).catch(() => undefined);
      socket = new ShellSocket(
        (text) => line.say({ ask: 'send', text }, quiet('sync_send')),
        (code, reason) => {
          calls.delete(id);
          line.say({ ask: 'close', code, reason }, quiet('sync_close'));
        },
      );
      const fail = (message: string): void => {
        calls.delete(id);
        socket.hear({ type: 'error', message });
        socket.hear({ type: 'close', code: null, reason: '' });
      };
      const take = (event: unknown): void => {
        socket.hear(event as ShellSocketEvent);
        if ((event as ShellSocketEvent).type === 'close') calls.delete(id);
      };
      const broken = (): void => {
        line.say({ ask: 'close', code: 1000, reason: '' }, quiet('sync_close'));
        fail(HELD_BACK);
      };
      line.say({ ask: 'open' }, (sealed) => {
        call('sync_open', { sealed }, (event) => line.hear(event, take, broken), id).catch((error: unknown) => fail(error instanceof Error ? error.message : 'The app could not open a connection.'));
      });
      return socket;
    },
    receive(message) {
      if (message.to === 'event') {
        calls.get(message.id)?.onEvent?.(message.event);
        return;
      }
      if (message.to !== 'answer') return;
      const waiting = calls.get(message.id);
      if (waiting === undefined) return;
      // A command with events goes on after its answer (a socket), or ends with an event of its own (a snapshot).
      if (waiting.onEvent === undefined || !message.ok) calls.delete(message.id);
      if (message.ok) waiting.resolve(message.value);
      else waiting.reject(refusal(message.error));
    },
  };
}
