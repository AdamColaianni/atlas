/**
 * What the sidecar's tests share: a scratch directory for a copy and its
 * config, a bare socket that speaks as the page does, and the page's side of
 * the facade over it. Test support only: nothing here is in the bundle.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, type Socket as TcpSocket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket as Socket } from 'ws';
import { FacadeClient, type FacadeRequest } from '@atlas/sync/client';
import { FACADE_PROTOCOL, PAGE_ORIGIN, startSidecar, type RunningSidecar, type SidecarOptions } from './sidecar.ts';

const running: RunningSidecar[] = [];
const closers: (() => void)[] = [];
const directories: string[] = [];

/** Call from `afterEach`: closes every socket, stops every sidecar, removes every scratch directory. */
export async function cleanUp(): Promise<void> {
  for (const close of closers.splice(0)) close();
  for (const sidecar of running.splice(0)) await sidecar.stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
}

export function onCleanUp(close: () => void): void {
  closers.push(close);
}

/** A new empty directory, removed after the test. */
export function scratchDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'atlas-sidecar-'));
  directories.push(directory);
  return directory;
}

/** A home for one device: where its copy goes, and the environment that puts its config file beside it. */
export interface Home {
  readonly dataDir: string;
  readonly env: Record<string, string>;
  /** `<XDG_CONFIG_HOME>/atlas/config.json` */
  readonly configFile: string;
}

export function home(): Home {
  const directory = scratchDirectory();
  return { dataDir: join(directory, 'data', 'atlas'), env: { XDG_CONFIG_HOME: join(directory, 'config'), HOME: directory }, configFile: join(directory, 'config', 'atlas', 'config.json') };
}

export async function start(at: Home = home(), more: Partial<SidecarOptions> = {}): Promise<RunningSidecar> {
  // The person says yes to every question about the server address, unless a test answers for them.
  // The agent tools have tests of their own (`tools.test.ts`): hosted, they write a secret into the config file.
  const sidecar = await startSidecar({ dataDir: at.dataDir, env: at.env, confirmServer: () => Promise.resolve(true), agentTools: false, ...more });
  running.push(sidecar);
  return sidecar;
}

export interface Raw {
  readonly socket: Socket;
  /** The close code. */
  readonly closed: Promise<number>;
  /** Everything the socket has received, as text. */
  readonly heard: string[];
  next(): Promise<unknown>;
}

export interface RawOptions {
  /** Offered as the page offers it: a subprotocol beside the facade's name. Left out, nothing is offered. */
  readonly secret?: string;
  /** The exact subprotocols to offer, instead. */
  readonly protocols?: readonly string[];
  /** Sent as the first message. Null sends nothing. */
  readonly hello?: unknown;
  /** Null sends no Origin. Default: the page's. */
  readonly origin?: string | null;
  readonly host?: string;
}

/** A bare socket, with the headers a page in the app's window sends unless others are given. Rejects with `HTTP <status>` when it is refused before it opens. */
export function raw(url: string, options: RawOptions = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const origin = options.origin === undefined ? PAGE_ORIGIN : options.origin;
    const protocols = options.protocols ?? (options.secret !== undefined ? [FACADE_PROTOCOL, options.secret] : []);
    const socket = new Socket(url, [...protocols], {
      ...(origin !== null ? { origin } : {}),
      ...(options.host !== undefined ? { headers: { host: options.host } } : {}),
    });
    const heard: string[] = [];
    const messages: unknown[] = [];
    const waiting: ((message: unknown) => void)[] = [];
    socket.on('message', (data) => {
      heard.push(String(data));
      const message: unknown = JSON.parse(String(data));
      const taker = waiting.shift();
      if (taker) taker(message);
      else messages.push(message);
    });
    const closed = new Promise<number>((done) => socket.on('close', (code) => done(code)));
    socket.on('error', () => undefined);
    socket.on('unexpected-response', (_request, response) => {
      let body = '';
      response.on('data', (chunk) => (body += String(chunk)));
      response.on('end', () => reject(Object.assign(new Error(`HTTP ${response.statusCode}`), { answer: `${JSON.stringify(response.headers)}\n${body}` })));
    });
    socket.on('open', () => {
      if (options.hello !== undefined && options.hello !== null) socket.send(JSON.stringify(options.hello));
      resolve({
        socket,
        closed,
        heard,
        next: () => (messages.length > 0 ? Promise.resolve(messages.shift()) : new Promise((take) => waiting.push(take))),
      });
    });
    closers.push(() => socket.terminate());
  });
}

export interface Page {
  readonly facade: FacadeClient;
  readonly socket: Socket;
  /** Everything the copy sent this page, as text: every reply and every event. */
  readonly heard: string[];
  readonly closed: Promise<number>;
}

/** The page's side of the facade, over a socket that offered the secret and said hello. */
export async function page(sidecar: Pick<RunningSidecar, 'url' | 'secret'>, session = 'a-test-page-0001'): Promise<Page> {
  const { socket, next, heard, closed } = await raw(sidecar.url, { secret: sidecar.secret, hello: { kind: 'hello', session } });
  if (JSON.stringify(await next()) !== JSON.stringify({ kind: 'ready' })) throw new Error('The sidecar did not say ready.');
  const listeners = new Set<(message: unknown) => void>();
  socket.on('message', (data) => {
    const message: unknown = JSON.parse(String(data));
    for (const listener of [...listeners]) listener(message);
  });
  const facade = new FacadeClient({
    post: (message: FacadeRequest) => socket.send(JSON.stringify(message)),
    onMessage: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  closers.push(() => facade.close());
  return { facade, socket, heard, closed };
}

/** Waits until `check` holds, looking every 10 ms. Throws with `what` when it does not within `ms`. */
export async function until(what: string, check: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`Timed out waiting until ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export interface Tcp {
  readonly tcp: TcpSocket;
  /** The status of the answer to the opening request, or 0 when the connection ended before one came. */
  readonly status: number;
  /** When the connection ended. */
  readonly ended: Promise<number>;
  /** Everything received after the answer's headers. */
  received(): Buffer;
  /** Sends one text frame, masked as a client's must be. */
  send(text: string): void;
}

/**
 * A WebSocket client made by hand on a plain connection, which never answers
 * a close frame: what a process that does not play by the rules looks like.
 * `request: false` opens the connection and sends nothing.
 */
export function tcpClient(port: number, options: { readonly secret?: string; readonly origin?: string; readonly request?: boolean; readonly address?: string } = {}): Promise<Tcp> {
  return new Promise((resolve) => {
    const tcp = connect(port, options.address ?? '127.0.0.1');
    closers.push(() => tcp.destroy());
    let head = Buffer.alloc(0);
    let body = Buffer.alloc(0);
    let answered = false;
    const ended = new Promise<number>((done) => tcp.on('close', () => done(Date.now())));
    const result = (status: number): Tcp => ({
      tcp,
      status,
      ended,
      received: () => body,
      send(text: string): void {
        const payload = Buffer.from(text);
        const mask = randomBytes(4);
        const header = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
        tcp.write(Buffer.concat([header, mask, Buffer.from(payload.map((byte, at) => byte ^ (mask[at % 4] ?? 0)))]));
      },
    });
    tcp.on('error', () => {
      if (!answered) {
        answered = true;
        resolve(result(0));
      }
    });
    tcp.on('close', () => {
      if (!answered) {
        answered = true;
        resolve(result(0));
      }
    });
    tcp.on('connect', () => {
      if (options.request === false) {
        answered = true;
        resolve(result(0));
        return;
      }
      tcp.write(
        `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${options.origin ?? PAGE_ORIGIN}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n` +
          (options.secret !== undefined ? `Sec-WebSocket-Protocol: ${FACADE_PROTOCOL}, ${options.secret}\r\n` : '') +
          '\r\n',
      );
    });
    tcp.on('data', (chunk: Buffer) => {
      if (answered) {
        body = Buffer.concat([body, chunk]);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end === -1) return;
      answered = true;
      body = head.subarray(end + 4);
      resolve(result(Number(head.toString('latin1').split(' ')[1])));
    });
  });
}
