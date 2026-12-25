/**
 * The page key: how a page in a plain browser learns where the development
 * host is and the secret it asks for. It is one line of text the host prints
 * in the developer's terminal, and the developer pastes it into the page:
 *
 *   <secret>@ws://127.0.0.1:<port>
 *
 * The secret and the address travel together, so the secret is only ever
 * sent to the host that issued it. Nothing serves the key over HTTP, it is in
 * no URL, and it is not in the page's source or its environment. The page
 * keeps it in `sessionStorage`: this tab only, gone when the tab closes.
 *
 * Its limits: anything that can read the developer's terminal, or run as the
 * developer (and so read the tab's storage or the host's memory), has it.
 * That is someone who already has the developer's session.
 *
 * The Linux and Android apps do not use this: their shells hand the page a
 * channel or a host directly (`connect.ts`).
 */

export interface HostAddress {
  readonly url: string;
  readonly secret: string;
}

/** Only this machine: the copy is never reached over a network. */
export function isLoopbackSocket(url: string): boolean {
  try {
    const parsed = new URL(url);
    const { protocol, hostname } = parsed;
    if (parsed.username !== '' || parsed.password !== '') return false;
    return (protocol === 'ws:' || protocol === 'wss:') && (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]');
  } catch {
    return false;
  }
}

export function formatPageKey(host: HostAddress): string {
  return `${host.secret}@${host.url}`;
}

/** The host a key names, or null when the text is not a key for a host on this machine. */
export function parsePageKey(text: string): HostAddress | null {
  const trimmed = text.trim();
  const at = trimmed.indexOf('@');
  if (at <= 0) return null;
  const secret = trimmed.slice(0, at);
  const url = trimmed.slice(at + 1);
  if (!/^[A-Za-z0-9_-]{16,}$/.test(secret) || !isLoopbackSocket(url)) return null;
  return { url, secret };
}

const STORAGE_KEY = 'atlas.dev.page-key';

/** The part of `sessionStorage` used here. */
export interface KeyStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function storedPageKey(storage: KeyStorage | undefined): HostAddress | null {
  try {
    const text = storage?.getItem(STORAGE_KEY) ?? null;
    return text === null ? null : parsePageKey(text);
  } catch {
    return null;
  }
}

export function storePageKey(storage: KeyStorage | undefined, host: HostAddress): void {
  try {
    storage?.setItem(STORAGE_KEY, formatPageKey(host));
  } catch {
    // Storage may be off; the key then lasts until the page is reloaded.
  }
}

export function forgetPageKey(storage: KeyStorage | undefined): void {
  try {
    storage?.removeItem(STORAGE_KEY);
  } catch {
    // Nothing was kept.
  }
}
