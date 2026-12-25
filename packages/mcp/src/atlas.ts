
/**
 * How this package reaches Atlas data. The tools speak one language, the
 * HTTP API's (`AtlasApi`: a method, a route, a body), and two things answer
 * it:
 *
 * - `AtlasClient`, here: the server's HTTP API with the desktop's token, for
 *   the standalone program. The token goes only into the Authorization
 *   header; it is never part of a URL, a log line, an error, or a tool
 *   result.
 * - `localAtlas` (`local.ts`): the desktop's own copy, for the tools the
 *   desktop app hosts.
 */

export const DEFAULT_TIMEOUT_MS = 20_000;

/** A failed call. `code` is the server's error code, or one of `unreachable`, `timeout`, `bad_response`. */
export class AtlasError extends Error {
  override readonly name = 'AtlasError';
  readonly code: string;
  readonly status: number | null;

  constructor(code: string, message: string, status: number | null = null) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface AtlasClientOptions {
  readonly serverUrl: string;
  readonly token: string;
  readonly timeoutMs?: number;
}

export interface RequestOptions {
  readonly body?: unknown;
  /** Sent as `X-Atlas-Agent`: the server then records `agent:<name>` and applies the agent privacy rules. */
  readonly agent?: string;
  /** Sent as `X-Atlas-Batch`. */
  readonly batch?: string;
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
}

/** What `GET /me` reports. */
export interface Me {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly actor?: string;
  readonly viewer?: string;
}

/** What the tools and the session ask, whoever answers. Every request is made for an agent. */
export interface AtlasApi {
  request<T = unknown>(method: string, route: string, options?: RequestOptions): Promise<T>;
  /** The desktop device the changes are made from. */
  me(): Promise<Me>;
}

/**
 * Joins path segments, escaping each one. `encodeURIComponent` leaves `.`
 * and `..` as they are, and a URL parser then resolves them, so such a
 * segment (or an empty one) would change the route; those are refused here
 * whatever the caller checked before.
 */
export function path(...parts: (string | number)[]): string {
  return `/${parts
    .map((part) => {
      const text = String(part);
      if (text === '' || text === '.' || text === '..') {
        throw new AtlasError('invalid_input', `"${text}" cannot be part of a request path.`, 0);
      }
      return encodeURIComponent(text);
    })
    .join('/')}`;
}

export class AtlasClient implements AtlasApi {
  readonly serverUrl: string;
  readonly #token: string;
  readonly #timeoutMs: number;
  #me: Promise<Me> | null = null;

  constructor(options: AtlasClientOptions) {
    this.serverUrl = options.serverUrl.replace(/\/+$/, '');
    this.#token = options.token;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Never shows the token, even when the object is logged. */
  toJSON(): Record<string, unknown> {
    return { serverUrl: this.serverUrl };
  }

  async request<T = unknown>(method: string, route: string, options: RequestOptions = {}): Promise<T> {
    const url = new URL(this.serverUrl + route);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = { authorization: `Bearer ${this.#token}`, accept: 'application/json' };
    if (options.agent !== undefined) headers['x-atlas-agent'] = options.agent;
    if (options.batch !== undefined) headers['x-atlas-batch'] = options.batch;
    if (options.body !== undefined) headers['content-type'] = 'application/json';

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      throw networkError(error, this.serverUrl, this.#timeoutMs);
    }

    const text = await response.text().catch(() => '');
    let parsed: unknown = null;
    if (text !== '') {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
    if (response.ok) {
      if (parsed === undefined) throw new AtlasError('bad_response', `The Atlas server answered ${method} ${route} with something that is not JSON.`, response.status);
      return parsed as T;
    }
    const error = (parsed as { error?: { code?: unknown; message?: unknown } } | null | undefined)?.error;
    if (error && typeof error.code === 'string') {
      const message = typeof error.message === 'string' ? error.message : error.code;
      if (response.status === 401) {
        throw new AtlasError('unauthorized', `The Atlas server refused the desktop's token: ${message}`, 401);
      }
      throw new AtlasError(error.code, message, response.status);
    }
    // Not an Atlas error body: something in front of the server answered.
    throw new AtlasError('bad_response', `The server answered ${response.status} ${response.statusText} without an Atlas error.`, response.status);
  }

  /** The device the token belongs to. Asked once: a token is one device's for good. */
  me(): Promise<Me> {
    this.#me ??= this.request<Me>('GET', '/me').catch((error: unknown) => {
      this.#me = null;
      throw error;
    });
    return this.#me;
  }
}

function networkError(error: unknown, serverUrl: string, timeoutMs: number): AtlasError {
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new AtlasError('timeout', `The Atlas server at ${serverUrl} did not answer within ${Math.round(timeoutMs / 1000)} seconds.`);
  }
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : error instanceof Error ? error.message : String(error);
  return new AtlasError('unreachable', `Cannot reach the Atlas server at ${serverUrl}: ${cause}.`);
}
