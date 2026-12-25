import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

/**
 * The limits that protect a server on a public address, where the device
 * token is the only gate. All of it is in memory, with fixed bounds, and none
 * of it ever slows or locks out a request that carries a valid token:
 *
 * - `AuthFailures` counts requests that failed authentication, as a whole
 *   and by client address, and says when either count is over its budget.
 * - `TokenMemory` tells, without the database, whether a token can still be
 *   a valid one, so a request over budget is answered 429 with no lookup
 *   unless it may be a real device's.
 * - `DeviceRate` is a token bucket for each authenticated device.
 */

const WINDOW_MS = 60_000;
/** The key every client shares once the table of clients is full. */
const OVERFLOW = '(others)';

export interface AuthFailuresOptions {
  /** Failed authentications allowed in a minute, from everyone together. */
  readonly globalPerMinute: number;
  /** Failed authentications allowed in a minute from one client address. */
  readonly clientPerMinute: number;
  /** Client addresses counted at once; the rest share one count. */
  readonly maxClients: number;
  /** Called once a minute in which anything failed, with counts only: never a token, an address, or a URL. */
  readonly report: (summary: AuthFailureSummary) => void;
  readonly now?: () => number;
}

export interface AuthFailureSummary {
  /** Requests whose token was missing, malformed, unknown, or revoked. */
  readonly failed: number;
  /** Requests answered 429 without a look at the database. */
  readonly refused: number;
  /** Distinct client addresses that failed (at most `maxClients`, plus one for the rest). */
  readonly clients: number;
}

/** Failed authentications in the current minute. */
export class AuthFailures {
  readonly #o: AuthFailuresOptions;
  readonly #now: () => number;
  readonly #byClient = new Map<string, number>();
  #windowStart: number;
  #failed = 0;
  #refused = 0;
  #timer: NodeJS.Timeout | null = null;

  constructor(options: AuthFailuresOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#windowStart = this.#now();
  }

  /** Whether a request from this client that fails now is over a budget. */
  over(client: string): boolean {
    this.#roll();
    if (this.#failed >= this.#o.globalPerMinute) return true;
    return (this.#byClient.get(this.#key(client)) ?? 0) >= this.#o.clientPerMinute;
  }

  /** Counts one failed authentication. */
  failed(client: string): void {
    this.#roll();
    this.#failed++;
    const key = this.#key(client);
    this.#byClient.set(key, (this.#byClient.get(key) ?? 0) + 1);
    this.#schedule();
  }

  /** Counts one request answered 429 because a budget was spent. */
  refused(): void {
    this.#roll();
    this.#refused++;
    this.#schedule();
  }

  /** Reports what is counted so far and stops the timer. */
  close(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#report();
  }

  /** A client's own count while there is room for it, else the count the rest share. */
  #key(client: string): string {
    if (this.#byClient.has(client) || this.#byClient.size < this.#o.maxClients) return client;
    return OVERFLOW;
  }

  #roll(): void {
    const now = this.#now();
    if (now - this.#windowStart < WINDOW_MS) return;
    this.#report();
    this.#windowStart = now;
  }

  #report(): void {
    if (this.#failed > 0 || this.#refused > 0) {
      this.#o.report({ failed: this.#failed, refused: this.#refused, clients: this.#byClient.size });
    }
    this.#failed = 0;
    this.#refused = 0;
    this.#byClient.clear();
  }

  /** So a minute's count is reported when the minute ends, even if nothing more arrives. */
  #schedule(): void {
    if (this.#timer !== null) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#roll();
    }, WINDOW_MS + 50);
    this.#timer.unref();
  }
}

const TOKEN_ID = /^atlas_([0-9A-HJKMNP-TV-Z]{26})_/;
/** How long the list of devices is trusted before it is read again, while failures are over budget. */
const DEVICES_TTL_MS = 5_000;
/** How soon it is read again for a token that names a device not in it: one added a moment ago is in the next read. */
const DEVICES_MISS_MS = 1_000;

/**
 * What the server remembers of tokens it has accepted: for each device, the
 * SHA-256 of its token (what the database stores too; never the token). A
 * device has one token for life, so a token that names a remembered device
 * and hashes differently is wrong, and no lookup is needed to say so.
 */
export class TokenMemory {
  readonly #hashes = new Map<string, Buffer>();
  readonly #liveDeviceIds: () => readonly string[];
  readonly #now: () => number;
  #live = new Set<string>();
  #liveReadAt = Number.NEGATIVE_INFINITY;

  /** `liveDeviceIds` reads the ids of the devices that are not revoked. It is called at most once a second. */
  constructor(liveDeviceIds: () => readonly string[], now: () => number = Date.now) {
    this.#liveDeviceIds = liveDeviceIds;
    this.#now = now;
  }

  /** A token the database has just accepted for this device. */
  remember(deviceId: string, token: string): void {
    if (!this.#hashes.has(deviceId)) this.#hashes.set(deviceId, hash(token));
  }

  /**
   * The database refused this token. If it is the one remembered for its
   * device, the device has been revoked, and is forgotten. A token that only
   * names the device changes nothing, or a guesser could wipe the memory.
   */
  forget(token: string): void {
    const id = TOKEN_ID.exec(token)?.[1];
    const known = id === undefined ? undefined : this.#hashes.get(id);
    if (id !== undefined && known !== undefined && timingSafeEqual(known, hash(token))) this.#hashes.delete(id);
  }

  /**
   * Whether this token could be a valid one, told without a look at the
   * token's row. True for the token of a device already seen, and for any
   * token that names a live device not seen since the server started. False
   * for everything a guesser can make without knowing a device id. A token
   * that names a device the list does not hold has the list read again, at
   * most once a second, so a device added during a flood waits a second at
   * most, and a flood of made-up ids costs one read a second.
   */
  mayBeValid(token: string | null): boolean {
    if (token === null) return false;
    const id = TOKEN_ID.exec(token)?.[1];
    if (id === undefined) return false;
    const known = this.#hashes.get(id);
    if (known !== undefined) return timingSafeEqual(known, hash(token));
    const age = this.#now() - this.#liveReadAt;
    if (age >= DEVICES_TTL_MS || (age >= DEVICES_MISS_MS && !this.#live.has(id))) this.#readLive();
    return this.#live.has(id);
  }

  #readLive(): void {
    this.#live = new Set(this.#liveDeviceIds());
    this.#liveReadAt = this.#now();
    // Devices that are gone need no memory.
    for (const remembered of [...this.#hashes.keys()]) if (!this.#live.has(remembered)) this.#hashes.delete(remembered);
  }
}

function hash(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

/** A token bucket for each device: `burst` requests at once, then `perSecond` on average. One entry per device that has signed in. */
export class DeviceRate {
  readonly #buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly perSecond: number,
    private readonly burst: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Takes one request from the device's bucket. False when it is empty. */
  take(deviceId: string): boolean {
    const now = this.now();
    const bucket = this.#buckets.get(deviceId) ?? { tokens: this.burst, at: now };
    bucket.tokens = Math.min(this.burst, bucket.tokens + ((now - bucket.at) / 1000) * this.perSecond);
    bucket.at = now;
    this.#buckets.set(deviceId, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  /** Seconds until the device may send again, for `Retry-After`. */
  retryAfterSeconds(): number {
    return Math.max(1, Math.ceil(1 / this.perSecond));
  }
}

/**
 * The address failures are counted by. Behind a proxy every connection comes
 * from the proxy, so the client's address has to come from a header. The one
 * read is `CF-Connecting-IP` (Cloudflare's), and it is believed only when the
 * server is told it is behind a proxy that sets it (`ATLAS_BEHIND_TUNNEL`),
 * since a client that reaches the server directly could forge it.
 * `X-Forwarded-For` is never read. An IPv6 address counts by its /64, which
 * is what one client holds.
 */
export function clientAddress(behindTunnel: boolean, header: string | string[] | undefined, socketAddress: string | undefined): string {
  const claimed = behindTunnel && typeof header === 'string' ? header.trim() : null;
  const address = claimed !== null && isIP(claimed) !== 0 ? claimed : behindTunnel ? null : (socketAddress ?? null);
  // Behind the proxy, a request with no usable header cannot be told apart from others like it: one shared count.
  if (address === null) return '(unknown)';
  return isIP(address) === 6 ? prefix64(address) : address;
}

/** The first four groups of an IPv6 address, written out in full. */
function prefix64(address: string): string {
  const plain = address.split('%')[0] ?? address;
  const [head = '', tail] = plain.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  // An IPv4 tail (`::ffff:1.2.3.4`) stands for two groups.
  const rightGroups = right.reduce((count, group) => count + (group.includes('.') ? 2 : 1), 0);
  const groups = tail === undefined ? left : [...left, ...Array.from({ length: Math.max(0, 8 - left.length - rightGroups) }, () => '0'), ...right];
  if (groups.slice(0, 5).every((group) => /^0*$/.test(group)) && plain.includes('.')) return plain.toLowerCase();
  return `${groups.slice(0, 4).map((group) => group.toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
