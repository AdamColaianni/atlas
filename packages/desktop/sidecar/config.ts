/**
 * Where this device syncs, and with which token: the two values the desktop
 * keeps in `$XDG_CONFIG_HOME/atlas/config.json` (`~/.config/atlas/`), the one
 * file the agent tools read too (`packages/mcp/src/config.ts`, whose reader,
 * writer, path rule, and address rule are used here, so the file has one
 * shape).
 *
 *   { "serverUrl": "https://atlas.example.com", "token": "atlas_…", "agentTools": { … } }
 *
 * - The file is its owner's alone. When it is read, a file others could
 *   read is made 0600 and the default `atlas/` directory 0700, with a line
 *   on stderr. A directory named by `ATLAS_CONFIG` is never touched, and a
 *   file that is a symbolic link is refused. A change is written to a new
 *   file, synced, and renamed over the old one, and every key this code
 *   does not know is kept.
 * - The address is the server's own and nothing after it (no path, query,
 *   or fragment): `https://`, or `http://` to this machine only (the same
 *   rule as the agent tools; `ATLAS_ALLOW_INSECURE=1` lifts it there and
 *   here).
 * - A token belongs to the server it was entered for: `tokenOrigin` holds
 *   that server's origin. The token is used only while the address has that
 *   origin. When the address is changed to another server the token is
 *   removed, and the copy is offline until a token is entered for the new
 *   one. A file written by hand has no `tokenOrigin`: the first read binds
 *   its token to the address beside it. A token with no address beside it
 *   is bound to nothing, and is not used.
 * - The token is read from the file and from nowhere else: not from the
 *   environment, where another process of the same user could list it, and
 *   never from an argument. It leaves this module only towards its server.
 * - A file that cannot be read, an address that breaks the rule, or text
 *   that is not a device token leaves the copy offline, with a line on
 *   stderr that says which (and never repeats the token).
 */
import { ConfigError, checkServerUrl, configPath, originOf, readConfigFile, tightenConfig, writeFileAtomic, type Env } from '@atlas/mcp/config';

/** What a device token looks like (`prepareDeviceCopy` in core reads the same shape). */
const TOKEN = /^atlas_[0-9A-HJKMNP-TV-Z]{26}_[A-Za-z0-9_-]{16,}$/;

export function isDeviceToken(text: string): boolean {
  return TOKEN.test(text);
}

export interface ConnectionSettings {
  /** The file they were read from, and are written to. */
  readonly path: string;
  /** The address as the file holds it, or null. Shown to the user as it is. */
  readonly serverUrl: string | null;
  /** The address checked and tidied (an origin), or null when there is none or it breaks the rule. */
  readonly usableUrl: string | null;
  /** The device token for the server at `usableUrl`, or null: none, not a token, or one entered for another server. */
  readonly token: string | null;
  /** What is wrong with the file, for stderr. Never holds the token. */
  readonly problems: readonly string[];
}

const text = (value: string | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

/**
 * What is said of a config file that is not one. In fixed words: the JSON
 * parser's own message quotes the text around the fault, which can be part
 * of the token.
 */
export function unreadable(path: string): string {
  return `The config file ${path} is not a JSON object with text for serverUrl and token. Atlas stays offline until it is put right.`;
}

/**
 * The longest host name taken (`LONGEST_HOST` in the shell). The person is
 * asked about an address in a box of fixed size and has to be able to read
 * all of it: a longer name could begin like one they know and end, out of
 * sight, in someone else's.
 */
export const LONGEST_HOST = 100;

/** The address checked by the shared rule, and short enough to read whole. Throws `ConfigError` with what is wrong. */
export function checkedServerUrl(raw: string, env: Env): string {
  const checked = checkServerUrl(raw.trim(), env);
  if (new URL(checked).hostname.length > LONGEST_HOST) throw new ConfigError(`The server's name is longer than ${LONGEST_HOST} characters.`);
  return checked;
}

export function readConnection(env: Env): ConnectionSettings {
  const path = configPath(env);
  let file;
  let raw;
  try {
    ({ file, raw } = readConfigFile(path));
  } catch (error) {
    // The reader's own words when it refused a link; fixed words otherwise.
    const said = error instanceof ConfigError && error.message.includes('symbolic link') ? `${error.message} Atlas stays offline until it is put right.` : unreadable(path);
    return { path, serverUrl: null, usableUrl: null, token: null, problems: [said] };
  }
  const problems: string[] = tightenConfig(env);
  const serverUrl = text(file.serverUrl);
  let usableUrl: string | null = null;
  if (serverUrl !== null) {
    try {
      usableUrl = checkedServerUrl(serverUrl, env);
    } catch {
      problems.push(`The server address in ${path} is not one Atlas can sync with: ${ADDRESS_RULE}`);
    }
  }
  let token = text(file.token);
  if (token !== null && !isDeviceToken(token)) {
    problems.push(`The token in ${path} is not a device token.`);
    token = null;
  }
  if (token !== null) {
    const boundTo = text(file.tokenOrigin);
    if (usableUrl === null) {
      // With no server beside it there is nowhere it may go.
      token = null;
    } else if (boundTo === null) {
      // Written by hand: it belongs to the address it was written beside, from now on.
      try {
        writeFileAtomic(path, `${JSON.stringify({ ...raw, tokenOrigin: originOf(usableUrl) }, null, 2)}\n`);
      } catch {
        // Not written down this time; the next read binds it again.
      }
    } else if (boundTo !== originOf(usableUrl)) {
      problems.push(`The token in ${path} was entered for ${boundTo}, not for ${originOf(usableUrl)}. It is not used; enter a token for that server.`);
      token = null;
    }
  }
  return { path, serverUrl, usableUrl, token, problems };
}

/** What an address must be, for a message. */
export const ADDRESS_RULE = "it is the server's own address with nothing after it, with a name of at most 100 characters, and starts with https://, or with http:// for a server on this machine.";

/**
 * Sets the address. A token stays only when it was entered for the same
 * server (the same origin); otherwise it is removed with its origin, so a
 * new address is never handed a token that was not entered for it. `null`
 * removes the address and keeps the token for the server it belongs to.
 * Throws `ConfigError` when the file that is there cannot be read: it is
 * never replaced blind.
 */
export function writeServerUrl(env: Env, serverUrl: string | null): void {
  const path = configPath(env);
  const { raw, file } = readConfigFile(path);
  const next: Record<string, unknown> = { ...raw };
  if (serverUrl === null) {
    delete next['serverUrl'];
  } else {
    next['serverUrl'] = serverUrl;
    if (text(file.token) !== null && text(file.tokenOrigin) !== originOf(serverUrl)) {
      delete next['token'];
      delete next['tokenOrigin'];
    }
  }
  writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
}

/** Stores a token, for the server at this address and no other. Throws `ConfigError` as `writeServerUrl` does. */
export function writeToken(env: Env, token: string, serverUrl: string): void {
  const path = configPath(env);
  const next: Record<string, unknown> = { ...readConfigFile(path).raw, token, tokenOrigin: originOf(serverUrl) };
  writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
}

export { ConfigError };
