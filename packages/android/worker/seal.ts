/**
 * The Worker's end of the seal on what passes between it and the shell
 * (`src-tauri/src/seal.rs`), and of the door to the journal
 * (`src-tauri/src/journal.rs`).
 *
 * The page's bridge carries every message, so a script in the page could
 * see one go by, change it, or make one. Each message is therefore sealed
 * (AES-256-GCM) with a key that the bridge gives the Worker before any other
 * script has run. Such a script can hold a message back; it cannot read one,
 * make one, or make an answer up. An answer from the journal names the
 * question it belongs to, so an old one is not taken for it. The messages of
 * the server are numbered (`Line` in `shell.ts`).
 */
import type { Journal } from './journal.ts';

export type Way = 'atlas-journal-ask' | 'atlas-journal-answer' | 'atlas-sync-ask' | 'atlas-sync-answer';

function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}
function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let at = 0; at < raw.length; at++) bytes[at] = raw.charCodeAt(at);
  return bytes;
}

const keys = new Map<string, Promise<CryptoKey>>();
function imported(key: string): Promise<CryptoKey> {
  const made = keys.get(key) ?? crypto.subtle.importKey('raw', fromBase64(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
  keys.set(key, made);
  return made;
}
const settings = (way: Way, iv: Uint8Array<ArrayBuffer>): AesGcmParams => ({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(way) });

export async function seal(key: string, way: Way, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt(settings(way, iv), await imported(key), new TextEncoder().encode(JSON.stringify(value))));
  const bytes = new Uint8Array(iv.length + sealed.length);
  bytes.set(iv);
  bytes.set(sealed, iv.length);
  return toBase64(bytes);
}

/** Throws when `sealed` was not sealed with this key, for this way. */
export async function unseal(key: string, way: Way, sealed: string): Promise<unknown> {
  const bytes = fromBase64(sealed);
  const text = await crypto.subtle.decrypt(settings(way, bytes.slice(0, 12)), await imported(key), bytes.slice(12));
  return JSON.parse(new TextDecoder().decode(text)) as unknown;
}

interface Answer {
  readonly to: unknown;
  readonly session?: string;
  readonly entries?: readonly string[];
  readonly clean?: boolean;
  readonly damaged?: number;
  readonly error?: string;
}

/** The journal, reached through `send`, which carries a sealed message to the shell and its answer back. */
export function sealedJournal(send: (sealed: string) => Promise<string>, key: string): Journal {
  let session = '';
  let n = 0;
  const ask = async (question: object, to: unknown): Promise<Answer> => {
    const answer = (await unseal(key, 'atlas-journal-answer', await send(await seal(key, 'atlas-journal-ask', question)))) as Answer;
    if (answer.to !== to || answer.error !== undefined) throw new Error(`The journal did not take that: ${answer.error ?? 'another answer'}.`);
    return answer;
  };
  return {
    async open() {
      const nonce = crypto.randomUUID();
      const answer = await ask({ ask: 'open', nonce }, nonce);
      session = String(answer.session);
      n = 0;
      return { entries: answer.entries ?? [], damaged: answer.damaged ?? 0 };
    },
    async write({ put, remove, purge, erased }) {
      const mine = ++n;
      const answer = await ask({ ask: 'write', session, n: mine, put, remove, purge, erased }, mine);
      if (answer.session !== session) throw new Error('The journal answered for another session.');
      return { clean: answer.clean === true, damaged: answer.damaged ?? 0 };
    },
  };
}
