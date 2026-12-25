import type { ServerResponse } from 'node:http';
import { latestEventSeq, listDevices, type AtlasDb } from '@atlas/core';

/**
 * The live stream behind `GET /events/stream` (server-sent events). It tells
 * clients that something changed and how far the event log has got; they
 * then ask `/events?afterSeq=` or simply reload what they show.
 *
 * Each message is `event: seq`, `id: <seq>`, `data: {"seq": <seq>}`, where
 * `seq` is the newest event's sequence number. A burst of changes produces
 * one message, not one per event. The log is checked right after every
 * request this server handles, and on a timer for changes another process
 * made to the same database file.
 *
 * Each stream belongs to the device that opened it. A device that is revoked
 * has its streams ended before the next message would go out and on the
 * timer, as the sync hub ends its sockets; and a device holds a bounded
 * number of streams, the oldest ending when it opens one more.
 */

const HEARTBEAT_MS = 20_000;

export class EventStream {
  readonly #db: AtlasDb;
  readonly #pollMs: number;
  readonly #maxPerDevice: number;
  /** Each open stream and the id of the device that opened it, oldest first. */
  readonly #clients = new Map<ServerResponse, string>();
  #timer: NodeJS.Timeout | null = null;
  #lastSeq = 0;
  #sinceHeartbeat = 0;

  constructor(db: AtlasDb, pollMs: number, maxPerDevice = 8) {
    this.#db = db;
    this.#pollMs = pollMs;
    this.#maxPerDevice = maxPerDevice;
  }

  get clientCount(): number {
    return this.#clients.size;
  }

  /** Takes over a response and keeps it open as a stream for the device that asked. */
  add(response: ServerResponse, deviceId: string, extraHeaders: Readonly<Record<string, string>> = {}): void {
    const mine = [...this.#clients].filter(([, id]) => id === deviceId).map(([client]) => client);
    for (const oldest of mine.slice(0, Math.max(0, mine.length + 1 - this.#maxPerDevice))) this.#end(oldest);
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...extraHeaders,
    });
    // A client starts by learning where the log is now.
    if (this.#clients.size === 0) this.#lastSeq = latestEventSeq(this.#db);
    response.write(`retry: 2000\n${message(this.#lastSeq)}`);
    this.#clients.set(response, deviceId);
    response.on('close', () => this.#remove(response));
    if (this.#timer === null) {
      this.#timer = setInterval(() => this.#tick(), this.#pollMs);
      this.#timer.unref();
    }
  }

  /** Looks for new events now. Called after each request. */
  poke(): void {
    if (this.#clients.size === 0) return;
    const seq = latestEventSeq(this.#db);
    if (seq === this.#lastSeq) return;
    // Before anything more is said: the change may be a revocation, or come after one made by another process.
    this.#endRevoked();
    this.#lastSeq = seq;
    this.#sinceHeartbeat = 0;
    for (const client of this.#clients.keys()) client.write(message(seq));
  }

  /** Ends every stream. Called when the server closes. */
  close(): void {
    for (const client of [...this.#clients.keys()]) client.end();
    this.#clients.clear();
    this.#stopTimer();
  }

  #tick(): void {
    this.#endRevoked();
    this.poke();
    this.#sinceHeartbeat += this.#pollMs;
    if (this.#sinceHeartbeat >= HEARTBEAT_MS) {
      this.#sinceHeartbeat = 0;
      // A comment line keeps proxies from closing an idle stream.
      for (const client of this.#clients.keys()) client.write(': ping\n\n');
    }
  }

  /** Ends the streams of devices that are revoked or gone, in one query of the small `devices` table. */
  #endRevoked(): void {
    if (this.#clients.size === 0) return;
    const live = new Set(
      listDevices(this.#db)
        .filter((device) => device.revokedAt === null)
        .map((device) => device.id),
    );
    for (const [client, deviceId] of [...this.#clients]) if (!live.has(deviceId)) this.#end(client);
  }

  #end(response: ServerResponse): void {
    this.#remove(response);
    response.end();
  }

  #remove(response: ServerResponse): void {
    this.#clients.delete(response);
    if (this.#clients.size === 0) this.#stopTimer();
  }

  #stopTimer(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }
}

function message(seq: number): string {
  return `event: seq\nid: ${seq}\ndata: {"seq":${seq}}\n\n`;
}
