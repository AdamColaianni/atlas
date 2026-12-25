import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import websocket from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import type { RawData, WebSocket } from 'ws';
import { exportSnapshot, latestEventSeq, noteHandedOut, serverGate, type AtlasDb, type Device, type SnapshotLine } from '@atlas/core';
import { HttpError } from '../errors.js';
import { MAX_RECORD_BYTES, type SyncHub } from './hub.js';

/**
 * The two sync routes. `GET /sync` upgrades to a WebSocket and hands it to
 * the hub. `GET /sync/snapshot` streams the whole database as JSON lines.
 * The app's `onRequest` hook has already checked Host and Origin on both,
 * authenticated both from the `Authorization` header (so an upgrade with no
 * valid token was answered 401 and never became a socket), and refused
 * `X-Atlas-Agent` on `/sync`.
 */

export const SYNC_PATH = '/sync';
export const SNAPSHOT_PATH = '/sync/snapshot';

/** Lines are written in chunks of about this many characters. */
const CHUNK = 64 * 1024;

export interface SyncRouteOptions {
  readonly db: AtlasDb;
  readonly hub: SyncHub;
  /** The largest incoming message, in bytes, after decompression. */
  readonly maxMessageBytes: number;
}

export function registerSyncRoutes(app: FastifyInstance, options: SyncRouteOptions): void {
  const { db, hub } = options;

  app.register(websocket, {
    options: {
      // ws checks this after inflating, so a small compressed message cannot grow past it.
      // The hub holds every message but a restore's record to `maxMessageBytes`, and closes with the same code.
      maxPayload: Math.max(options.maxMessageBytes, MAX_RECORD_BYTES),
      // No subprotocol is ever chosen, so nothing a client puts in `Sec-WebSocket-Protocol` is sent back.
      handleProtocols: () => false,
      perMessageDeflate: {
        // Small messages (ping, result) are not worth compressing; commits and queues are.
        threshold: 1024,
        concurrencyLimit: 10,
        zlibDeflateOptions: { level: 6, memLevel: 8 },
        serverMaxWindowBits: 15,
        clientMaxWindowBits: 15,
      },
    },
    // An error on an open socket (an unclean disconnect) closes it; the hub hears of it through 'close'.
    errorHandler: (_error, socket) => socket.terminate(),
  });

  // Registered inside its own plugin so the WebSocket plugin has loaded first.
  app.register(async (instance) => {
    instance.get(SYNC_PATH, { websocket: true }, (socket, request) => {
      // Null cannot happen (the hook refuses first); if it ever did, the hub refuses a connection with no device.
      attachSocket(hub, socket, request.device);
    });
  });

  app.get(SNAPSHOT_PATH, async (request, reply) => {
    if (request.device === null) throw new HttpError(401, 'unauthorized', 'A device token is required.');
    // A snapshot holds everything, hidden things included, so it is a device's alone.
    if (request.agent !== null) throw new HttpError(403, 'forbidden', 'A snapshot is never open to agents.');
    // A server that is behind its devices has no snapshot to give: it would stand for a record it does not hold.
    if (serverGate(db).phase !== 'open') throw new HttpError(503, 'restoring', 'The server is being restored from a backup. Try again when that is done.');
    // One read transaction: every line is the same point of the log.
    noteHandedOut(db, latestEventSeq(db));
    const lines = exportSnapshot(db);
    const body = Readable.from(chunks(lines), { objectMode: false });
    reply.header('content-type', 'application/x-ndjson; charset=utf-8');
    if (!acceptsGzip(request.headers['accept-encoding'])) return reply.send(body);
    const vary = reply.getHeader('vary');
    reply.header('vary', typeof vary === 'string' && vary !== '' ? `${vary}, Accept-Encoding` : 'Accept-Encoding');
    reply.header('content-encoding', 'gzip');
    return reply.send(body.pipe(createGzip()));
  });
}

/** Wires one WebSocket to the hub. */
function attachSocket(hub: SyncHub, socket: WebSocket, device: Device | null): void {
  const connection = hub.attach(
    {
      send: (text) => socket.send(text),
      close: (code, reason) => socket.close(code, reason),
      get bufferedAmount() {
        return socket.bufferedAmount;
      },
    },
    device === null ? {} : { device },
  );
  socket.on('message', (data: RawData) => connection.receive(text(data)));
  socket.on('close', () => connection.closed());
}

function text(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}

/** The snapshot's lines as newline-delimited JSON, in chunks. */
function* chunks(lines: readonly SnapshotLine[]): Generator<string> {
  let buffer = '';
  for (const line of lines) {
    buffer += `${JSON.stringify(line)}\n`;
    if (buffer.length >= CHUNK) {
      yield buffer;
      buffer = '';
    }
  }
  if (buffer !== '') yield buffer;
}

/** Whether `Accept-Encoding` takes gzip with a weight above zero. */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  const value = Array.isArray(header) ? header.join(',') : (header ?? '');
  return value.split(',').some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (name !== 'gzip' && name !== 'x-gzip') return false;
    const q = params.map((param) => param.trim()).find((param) => param.startsWith('q='));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}
