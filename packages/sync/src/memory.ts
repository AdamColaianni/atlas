import type { ClientMessage } from '@atlas/core/browser';
import { ProtocolError, parseServerFrame, type Connection, type ConnectionHandlers, type Transport } from './transport.js';

/**
 * An in-memory transport for tests: each `connect` makes a `MemoryLink`,
 * and the test decides when the link opens, when each queued message is
 * delivered, and when the link drops. Messages cross as JSON text, as they
 * would on a socket, so nothing passes by reference and the client checks
 * what it receives exactly as it does from a real server.
 *
 * Nothing is delivered on its own: the test (or a test server) calls
 * `open`, `deliverToServer`, `deliverToClient`, and `drop`. That keeps every
 * interleaving the test wants reachable and every run repeatable.
 */

/** The server's side of one link: what it does with each message from the device. */
export interface MemoryServerSide {
  /** One message from the device, as the JSON value it sent. */
  receive(message: unknown): void;
  /** The link dropped or the device closed it. */
  closed(): void;
}

export class MemoryLink {
  /** Text frames from the device, not yet delivered to the server. */
  readonly toServer: string[] = [];
  /** Text frames from the server, not yet delivered to the device. */
  readonly toClient: string[] = [];
  /** Whatever the host would have put in the opening request's headers (the token). */
  readonly headers: Readonly<Record<string, string>>;
  private server: MemoryServerSide | null = null;
  private opened = false;
  private ended = false;
  private closing = false;
  /** Every message the device sent on this link, in order, as parsed JSON. */
  readonly sent: unknown[] = [];

  constructor(
    private readonly handlers: ConnectionHandlers,
    headers: Readonly<Record<string, string>>,
  ) {
    this.headers = headers;
  }

  get isOpen(): boolean {
    return this.opened && !this.ended;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  /** Attaches the server's side. A test server does this when it accepts the link. */
  attach(server: MemoryServerSide): void {
    this.server = server;
  }

  /** Opens the link: the device is told, and sends its `hello`. */
  open(): void {
    if (this.opened || this.ended) return;
    this.opened = true;
    this.handlers.open();
  }

  /** The server sends a message. Queued until `deliverToClient`. */
  sendToClient(message: unknown): void {
    if (this.ended) return;
    this.toClient.push(JSON.stringify(message));
  }

  /** Queues a raw text frame for the device, for tests of what it refuses. */
  sendRawToClient(frame: string): void {
    if (this.ended) return;
    this.toClient.push(frame);
  }

  /** The server closes the link, with a close code (1009 too big, 1011 internal error). */
  closeFromServer(code = 1000): void {
    this.end(true, code);
  }

  /** The server closes the link once the device has had everything already queued for it, as a socket closes after its last frame. */
  closeWhenDelivered(): void {
    if (this.toClient.length === 0) this.end(true);
    else this.closing = true;
  }

  /** Delivers up to `count` queued frames to the server. Returns how many went. */
  deliverToServer(count: number = Number.POSITIVE_INFINITY): number {
    let delivered = 0;
    while (delivered < count && !this.ended) {
      const frame = this.toServer.shift();
      if (frame === undefined) break;
      delivered++;
      this.server?.receive(JSON.parse(frame) as unknown);
    }
    return delivered;
  }

  /** Delivers up to `count` queued frames to the device. Returns how many went. */
  deliverToClient(count: number = Number.POSITIVE_INFINITY): number {
    let delivered = 0;
    while (delivered < count && !this.ended) {
      const frame = this.toClient.shift();
      if (frame === undefined) break;
      delivered++;
      const parsed = parseServerFrame(frame);
      if (parsed instanceof ProtocolError) this.handlers.invalid(parsed);
      else this.handlers.message(parsed);
    }
    if (this.closing && this.toClient.length === 0) this.end(true);
    return delivered;
  }

  /** The connection is lost: both sides hear of it and whatever was in flight is gone. */
  drop(): void {
    this.end(true);
  }

  /** The device's side of the link. */
  connection(): Connection {
    return {
      send: (message: ClientMessage): void => {
        if (!this.isOpen) return;
        const frame = JSON.stringify(message);
        this.sent.push(JSON.parse(frame) as unknown);
        this.toServer.push(frame);
      },
      close: (): void => {
        // The device closed it itself: it is not told again.
        this.end(false);
      },
    };
  }

  private end(tellClient: boolean, code = 1006): void {
    if (this.ended) return;
    this.ended = true;
    this.toServer.length = 0;
    this.toClient.length = 0;
    this.server?.closed();
    if (tellClient) this.handlers.close({ code });
  }
}

export interface MemoryTransportOptions {
  /** Called with each new link, for a test server to attach to. */
  readonly accept?: (link: MemoryLink) => void;
  /** Sent with each link, as a socket's opening request would carry them. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** A transport whose links are all kept, newest last, for the test to drive. */
export class MemoryTransport implements Transport {
  readonly links: MemoryLink[] = [];
  private readonly options: MemoryTransportOptions;

  constructor(options: MemoryTransportOptions = {}) {
    this.options = options;
  }

  connect(handlers: ConnectionHandlers): Connection {
    const link = new MemoryLink(handlers, this.options.headers ?? {});
    this.links.push(link);
    this.options.accept?.(link);
    return link.connection();
  }

  /** The newest link, or undefined before the first `connect`. */
  get current(): MemoryLink | undefined {
    return this.links[this.links.length - 1];
  }
}
