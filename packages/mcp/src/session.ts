import { AtlasError, type AtlasApi, type Me, type RequestOptions } from './atlas.js';

/**
 * One connected MCP client. It has its own agent name (from the client's
 * `clientInfo.name`) and its own current batch. Every request it makes names
 * that agent, so the change is recorded as `agent:<name>` and what privacy
 * hides from agents is hidden, by the server or on the desktop's copy alike.
 */

/** What `GET /settings` answers: every setting, plus `today` and where the zone came from. */
export type Settings = { readonly today: string; readonly timezone: string; readonly timezoneSource: 'setting' | 'default' } & Readonly<
  Record<string, unknown>
>;

export const DEFAULT_AUTO_BATCH_QUIET_MS = 120_000;
export const DEFAULT_BATCH_IDLE_MS = 30 * 60_000;

const AGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** Names no agent may have: `agent:user` in history would read as the owner's own change, and the server refuses both. */
const RESERVED = new Set(['user', 'system']);

/** Whether the name is one no agent may have, in any case. */
export const isReservedAgentName = (name: string): boolean => RESERVED.has(name.toLowerCase());

/**
 * `Claude Code` → `claude-code`. Falls back to `agent` when nothing usable is left. A client that calls itself
 * by a reserved name (`User`) gets `agent-` before it (`agent-user`).
 */
export function agentNameFrom(clientName: string | undefined): string {
  const name = (clientName ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 40)
    .replace(/[-_]+$/, '');
  if (!AGENT_NAME.test(name)) return 'agent';
  return isReservedAgentName(name) ? `agent-${name}` : name;
}

export interface SessionOptions {
  readonly client: AtlasApi;
  /** The client's name as it gave it at initialize. Read when first needed. */
  readonly clientName: () => string | undefined;
  /** Milliseconds. Tests inject a clock. */
  readonly now?: () => number;
  readonly autoBatchQuietMs?: number;
  readonly batchIdleMs?: number;
}

export interface CurrentBatch {
  readonly id: string;
  readonly summary: string;
  /** Opened because a change arrived with no `batch begin`. */
  readonly auto: boolean;
  /** The device it was opened from. A batch takes changes only from there. */
  readonly deviceId: string | null;
  lastUsedAt: number;
  /** Changes that succeeded in it. */
  changes: number;
}

export class Session {
  readonly client: AtlasApi;
  readonly #clientName: () => string | undefined;
  readonly #now: () => number;
  readonly #autoQuietMs: number;
  readonly #idleMs: number;
  #agent: string | null = null;
  #batch: CurrentBatch | null = null;
  #opening: Promise<CurrentBatch> | null = null;

  constructor(options: SessionOptions) {
    this.client = options.client;
    this.#clientName = options.clientName;
    this.#now = options.now ?? Date.now;
    this.#autoQuietMs = options.autoBatchQuietMs ?? DEFAULT_AUTO_BATCH_QUIET_MS;
    this.#idleMs = options.batchIdleMs ?? DEFAULT_BATCH_IDLE_MS;
  }

  /** The agent's name on every request. Fixed once known. */
  get agent(): string {
    if (this.#agent === null) {
      const name = this.#clientName();
      if (name === undefined) return 'agent';
      this.#agent = agentNameFrom(name);
    }
    return this.#agent;
  }

  now(): number {
    return this.#now();
  }

  /**
   * The desktop the changes are made from. An agent is the same writer only
   * under the same name from the same device, so this is what tells this
   * desktop's batches from another desktop's. The app's copy becomes another
   * device when its token is replaced, so this is asked each time.
   */
  device(): Promise<Me> {
    return this.client.me();
  }

  request<T>(method: string, route: string, options: RequestOptions = {}): Promise<T> {
    return this.client.request<T>(method, route, { ...options, agent: this.agent });
  }

  // ------------------------------------------------------------- batches

  current(): CurrentBatch | null {
    const batch = this.#batch;
    if (batch !== null && this.#now() - batch.lastUsedAt > (batch.auto ? this.#autoQuietMs : this.#idleMs)) this.#batch = null;
    return this.#batch;
  }

  /** Opens a named batch. An open one is closed first and returned. */
  async begin(summary: string): Promise<{ batch: CurrentBatch; closed: CurrentBatch | null }> {
    const closed = this.close();
    const batch = await this.#open(summary, false);
    this.#batch = batch;
    return { batch, closed };
  }

  close(): CurrentBatch | null {
    const closed = this.current();
    this.#batch = null;
    return closed;
  }

  forget(batchId: string): void {
    if (this.#batch?.id === batchId) this.#batch = null;
  }

  async #open(summary: string, auto: boolean): Promise<CurrentBatch> {
    const created = await this.request<{ id: string; summary: string; device: { id: string } | null }>('POST', '/batches', { body: { summary } });
    return { id: created.id, summary: created.summary, auto, deviceId: created.device?.id ?? null, lastUsedAt: this.#now(), changes: 0 };
  }

  /** The current batch, opening an automatic one when there is none. Concurrent calls share one. */
  async ensureBatch(label: string): Promise<{ batch: CurrentBatch; opened: boolean }> {
    const here = await this.device();
    // The desktop's token was replaced meanwhile: the open batch is the old device's and takes no more changes.
    const open = this.current();
    if (open !== null && open.deviceId !== here.id) this.forget(open.id);
    const existing = this.current();
    if (existing !== null) return { batch: existing, opened: false };
    if (this.#opening !== null) return { batch: await this.#opening, opened: false };
    this.#opening = this.#open(`Automatic: ${label}`, true);
    try {
      const batch = await this.#opening;
      this.#batch = batch;
      return { batch, opened: true };
    } finally {
      this.#opening = null;
    }
  }

  /** Drops an automatic batch this call opened if nothing was written to it. */
  release(batch: CurrentBatch): void {
    if (batch.changes === 0 && this.#batch === batch) this.#batch = null;
  }
}

/**
 * One tool call. Reads are asked as they are; writes join the session's
 * batch, opening an automatic one named after the call when needed.
 */
export class Call {
  readonly session: Session;
  readonly label: string;
  /** The automatic batch this call opened, if it did. */
  opened: CurrentBatch | null = null;
  /** The batch the last write joined. */
  joined: CurrentBatch | null = null;
  /** Something about batches the agent should be told. */
  note: string | null = null;
  #settings: Promise<Settings> | null = null;

  constructor(session: Session, label: string) {
    this.session = session;
    this.label = label;
  }

  get agent(): string {
    return this.session.agent;
  }

  read<T>(route: string, query?: RequestOptions['query']): Promise<T> {
    return this.session.request<T>('GET', route, query ? { query } : {});
  }

  /** A POST that changes nothing (lookups and matching). */
  ask<T>(route: string, body: unknown): Promise<T> {
    return this.session.request<T>('POST', route, { body });
  }

  async write<T>(method: string, route: string, body?: unknown, retried = false): Promise<T> {
    const { batch, opened } = await this.session.ensureBatch(this.label);
    if (opened) this.opened = batch;
    try {
      const result = await this.session.request<T>(method, route, { batch: batch.id, ...(body !== undefined ? { body } : {}) });
      batch.changes += 1;
      batch.lastUsedAt = this.session.now();
      this.joined = batch;
      return result;
    } catch (error) {
      const lost = retried ? null : await this.#lost(batch, error);
      if (lost === null) throw error;
      // The batch takes no more changes. Once, and only once, the change is made again in a fresh one.
      this.session.forget(batch.id);
      if (this.opened === batch) this.opened = null;
      this.note = lost;
      return this.write<T>(method, route, body, true);
    }
  }

  /** What to tell the agent when a change failed because of the batch it was made in; null when it failed for a reason of its own. */
  async #lost(batch: CurrentBatch, error: unknown): Promise<string | null> {
    if (!(error instanceof AtlasError)) return null;
    switch (error.code) {
      case 'batch_closed':
        return `Batch ${batch.id} was undone by the owner, so this change went into a new automatic batch.`;
      case 'not_found': {
        // Either what the change names is not there, or the batch itself is no longer shown to agents, because
        // something in it touches a hidden thing. Asking for the batch, as the agent, tells the two apart.
        const gone = await this.read(`/batches/${batch.id}`).then(
          () => false,
          (refusal: unknown) => refusal instanceof AtlasError && refusal.code === 'not_found',
        );
        if (!gone) return null;
        return `Batch ${batch.id} is no longer available to you, so this change went into a new automatic batch. What you changed before is kept; only the owner can undo that batch.`;
      }
      case 'forbidden': {
        // The desktop's token was replaced while the call ran: the batch is the old device's.
        const here = await this.session.device().catch(() => null);
        if (here === null || here.id === batch.deviceId) return null;
        return `Batch ${batch.id} was started before this desktop's token was replaced, so this change went into a new automatic batch.`;
      }
      default:
        return null;
    }
  }

  /** The server's settings, with `today` and the zone in effect. Read once per call. */
  settings(): Promise<Settings> {
    this.#settings ??= this.read<Settings>('/settings');
    return this.#settings;
  }

  /** The owner's calendar date, as the server counts it. */
  async today(): Promise<string> {
    return (await this.settings()).today;
  }

  finish(): void {
    if (this.opened !== null) this.session.release(this.opened);
  }
}
