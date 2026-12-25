import type { OperationInput, OperationName, OperationResult } from '@atlas/core/browser';
import { z } from 'zod';
import type { ChangeNotice, SyncState, SyncStatus } from './client.js';
import type { FacadeRequest } from './facade.js';
import type { ReadInput, ReadName, ReadResult } from './reads.js';

/**
 * @atlas/sync/client: the screens' side of the facade, and nothing else.
 *
 * The screens run in a webview and reach the copy by message, so this entry
 * holds only what they need to do that: `FacadeClient`, `FacadeError`, and
 * the types of the messages, the reads, and the operations. At run time it
 * imports `zod` alone. Everything it takes from core and from the rest of
 * this package is a type, erased by the compiler (`import type`), so a
 * browser bundle that imports it pulls in no database code and nothing from
 * Node. A test (`source.test.ts`) walks its imports and fails if that
 * changes.
 */

// ---------------------------------------------------------------- messages

export interface FacadeErrorBody {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type FacadeReply =
  | { readonly kind: 'reply'; readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly kind: 'reply'; readonly id: number; readonly ok: false; readonly error: FacadeErrorBody };

/**
 * The sync state as the screens get it. For an agent host, `lastError`
 * carries its code alone: its message can name the user's operations.
 */
export interface FacadeState {
  readonly status: SyncState['status'];
  readonly pending: number;
  readonly lastError: { readonly code: string; readonly message?: string } | null;
  /** Queued operations held back from the server. Which ones, and why, is in each change notice's `failing`. */
  readonly held: number;
}

export type FacadeEvent =
  | { readonly kind: 'state'; readonly state: FacadeState }
  | { readonly kind: 'change'; readonly notice: ChangeNotice };

/** Everything the copy sends to the screens. */
export type FacadeOutbound = FacadeReply | FacadeEvent;

const requestId = z.number().int().min(0);

const errorBodySchema = z.object({
  code: z.string(),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});

const outboundSchema = z.union([
  z.object({ kind: z.literal('reply'), id: requestId, ok: z.literal(true), value: z.unknown().optional() }),
  z.object({ kind: z.literal('reply'), id: requestId, ok: z.literal(false), error: errorBodySchema }),
  z.object({ kind: z.literal('state'), state: z.custom<FacadeState>((value) => typeof value === 'object' && value !== null) }),
  z.object({ kind: z.literal('change'), notice: z.custom<ChangeNotice>((value) => typeof value === 'object' && value !== null) }),
]);

// -------------------------------------------------------------- host calls

/**
 * Host calls: what the screens ask of the HOST of the copy, not of the copy.
 *
 * A read and an operation are about the data, and core answers them. Where
 * the copy syncs to, and with which device token, is not data: it is the
 * host's own (the Linux sidecar and the Android shell each keep it in a file). The facade carries such a question as one more kind
 * of request, `{ kind: 'host', id, name, input? }`, and the host answers it
 * with a function it gives `serveFacade` (`hostCalls`). The names, their
 * inputs, and their results are fixed here, for every host:
 *
 * - `getConnection`: where this copy syncs to, and whether a token is set.
 * - `setServerUrl({ url })`: sets the server's address (null or '' clears
 *   it) and connects again.
 * - `replaceDeviceToken({ token })`: gives this device a new token and
 *   connects again.
 * - `getAgentTools`: whether this host's agent tools run, and on which port.
 * - `copyAgentToolsSecret`: puts the agent tools' local secret on the
 *   system's clipboard, outside the page.
 *
 * The first three answer a `HostConnection`. The token goes one way only: a
 * screen can set one and learn whether one is set, and nothing ever sends
 * one back. The local secret does not reach a screen at all: the host copies
 * it and answers only that it did. `serveFacade` cuts every answer down to
 * the fields below before it posts it, so a host cannot leak either by
 * mistake. How the connection is doing is not here either: that is the sync
 * state (`state`).
 *
 * A host that holds no connection settings gives no `hostCalls`, and every
 * host call is then refused with `unsupported`. A host with no agent tools
 * (Android) refuses the last two with `unsupported` itself. An agent's host
 * refuses them all (`forbidden`).
 */
export interface HostConnection {
  /** The server's address, as the host stores it. Null when none is set. */
  readonly serverUrl: string | null;
  /** Whether the host holds a device token. Never the token. */
  readonly tokenSet: boolean;
}

/** The desktop's agent tools, as far as a screen may know them. Never the local secret. */
export interface HostAgentTools {
  readonly running: boolean;
  /** The port on 127.0.0.1 they listen on. Null when they do not run. */
  readonly port: number | null;
}

const hostConnectionSchema = z.object({ serverUrl: z.string().nullable(), tokenSet: z.boolean() });

/** The input schema of each host call. */
export const hostCallSchemas = {
  getConnection: z.undefined(),
  setServerUrl: z.object({ url: z.string().max(2000).nullable() }).strict(),
  replaceDeviceToken: z.object({ token: z.string().min(1).max(1000) }).strict(),
  getAgentTools: z.undefined(),
  copyAgentToolsSecret: z.undefined(),
} as const;

/** What each host call answers. An answer is cut down to these fields, so nothing else a host returns is posted. */
export const hostCallResults = {
  getConnection: hostConnectionSchema,
  setServerUrl: hostConnectionSchema,
  replaceDeviceToken: hostConnectionSchema,
  getAgentTools: z.object({ running: z.boolean(), port: z.number().int().nullable() }),
  copyAgentToolsSecret: z.object({ copied: z.literal(true) }),
} as const satisfies Record<keyof typeof hostCallSchemas, z.ZodType>;

export type HostCallName = keyof typeof hostCallSchemas;
export type HostCallInput<N extends HostCallName> = z.input<(typeof hostCallSchemas)[N]>;
export type HostCallResult<N extends HostCallName> = z.output<(typeof hostCallResults)[N]>;

/** A refusal of a host call, with a code and a message fit to show. Thrown by a host's `hostCalls`. */
export class HostCallError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'HostCallError';
    this.code = code;
  }
}

// ------------------------------------------------------------- the client

/** How the screens reach the copy: send a request, and hear every message back. */
export interface FacadeChannel {
  post(request: FacadeRequest): void;
  /** Registers the listener for everything the copy sends. Returns a function that removes it. */
  onMessage(listener: (message: unknown) => void): () => void;
}

export interface FacadeRunOptions {
  readonly batchId?: string;
  readonly opId?: string;
}

/** A refusal from the copy, as a rule error would be: a code, a message fit to show, and details. */
export class FacadeError extends Error {
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;
  constructor(body: FacadeErrorBody) {
    super(body.message);
    this.name = 'FacadeError';
    this.code = body.code;
    this.details = body.details ?? {};
  }
}

export class FacadeClient {
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private readonly stateListeners = new Set<(state: FacadeState) => void>();
  private closed = false;
  private readonly changeListeners = new Set<(notice: ChangeNotice) => void>();
  private readonly detach: () => void;

  constructor(private readonly channel: FacadeChannel) {
    this.detach = channel.onMessage((message) => this.receive(message));
  }

  /**
   * Runs an operation by its registry name, with the input its schema asks
   * for; the result is the operation's own. `opId`, when given (a ULID),
   * makes a retried request safe: the copy runs it once and answers repeats
   * alike. A name or an input the registry does not know fails the
   * typecheck here; for a name held as a plain string, see `runByName`.
   */
  run<N extends OperationName>(name: N, input: OperationInput<N>, options: FacadeRunOptions = {}): Promise<OperationResult<N>> {
    return this.runByName(name, input, options) as Promise<OperationResult<N>>;
  }

  /**
   * `run` without the types: for a caller that holds the operation's name as
   * a plain string (a table of commands, a replayed request) and checks the
   * result itself. The copy still checks the name and the input.
   */
  runByName(name: string, input: unknown, options: FacadeRunOptions = {}): Promise<unknown> {
    return this.request((id) => ({
      kind: 'run',
      id,
      name,
      input,
      ...(options.batchId !== undefined ? { batchId: options.batchId } : {}),
      ...(options.opId !== undefined ? { opId: options.opId } : {}),
    }));
  }

  /** Calls one of the copy's reads by name, with the input its schema asks for. For a name held as a plain string, see `readByName`. */
  read<N extends ReadName>(name: N, ...input: undefined extends ReadInput<N> ? [ReadInput<N>?] : [ReadInput<N>]): Promise<ReadResult<N>> {
    return this.readByName(name, input[0]) as Promise<ReadResult<N>>;
  }

  /** `read` without the types: for a caller that holds the read's name as a plain string and checks the result itself. */
  readByName(name: string, input?: unknown): Promise<unknown> {
    return this.request((id) => ({ kind: 'read', id, name, input }));
  }

  state(): Promise<FacadeState> {
    return this.request((id) => ({ kind: 'state', id })) as Promise<FacadeState>;
  }

  /** Lets operations held under `conflict_id` be sent again. Resolves with how many were released. */
  retryHeld(): Promise<{ released: number }> {
    return this.request((id) => ({ kind: 'retryHeld', id })) as Promise<{ released: number }>;
  }

  /** Asks the host of the copy about its connection settings or its agent tools, or changes the settings. See "host calls" above. */
  host<N extends HostCallName>(name: N, ...input: undefined extends HostCallInput<N> ? [HostCallInput<N>?] : [HostCallInput<N>]): Promise<HostCallResult<N>> {
    return this.request((id) => ({ kind: 'host', id, name, ...(input[0] !== undefined ? { input: input[0] } : {}) })) as Promise<HostCallResult<N>>;
  }

  onState(listener: (state: FacadeState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  onChange(listener: (notice: ChangeNotice) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** Stops listening. Requests still waiting are refused. */
  close(): void {
    this.closed = true;
    this.detach();
    for (const waiter of this.waiting.values()) waiter.reject(new FacadeError({ code: 'closed', message: 'The connection to the copy was closed.' }));
    this.waiting.clear();
  }

  private request(make: (id: number) => FacadeRequest): Promise<unknown> {
    if (this.closed) return Promise.reject(new FacadeError({ code: 'closed', message: 'The connection to the copy was closed.' }));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.channel.post(make(id));
    });
  }

  private receive(raw: unknown): void {
    const parsed = outboundSchema.safeParse(raw);
    if (!parsed.success) return;
    const message = parsed.data;
    switch (message.kind) {
      case 'reply': {
        const waiter = this.waiting.get(message.id);
        if (waiter === undefined) return;
        this.waiting.delete(message.id);
        if (message.ok) waiter.resolve(message.value);
        else waiter.reject(new FacadeError(message.error));
        return;
      }
      case 'state':
        for (const listener of [...this.stateListeners]) listener(message.state);
        return;
      case 'change':
        for (const listener of [...this.changeListeners]) listener(message.notice);
        return;
    }
  }
}

// ------------------------------------------------- types for the screens

export type { FacadeRequest } from './facade.js';
export type { ReadInput, ReadName, ReadResult } from './reads.js';
export type { ChangeNotice, SyncState, SyncStatus };
export type { OperationInput, OperationName, OperationResult };
