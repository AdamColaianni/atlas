import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';

/**
 * One JSON file the desktop app shares:
 * `{ serverUrl, token, tokenOrigin, agentTools: { port, secret } }`.
 * Environment variables override it. Nothing here touches the network.
 *
 * - `serverUrl` is the server's own address and nothing after it: no path,
 *   query, or fragment, so nothing can be carried out in it.
 * - `tokenOrigin` is the server the token was entered for. A token is used
 *   with that server only; the desktop app writes it, and binds a token
 *   written by hand to the address beside it the first time it reads the
 *   file.
 * - The file holds the token, so it is its owner's alone: a file others can
 *   read is tightened to 0600 when it is read, and so is the default
 *   `atlas/` directory (to 0700). A directory named by `ATLAS_CONFIG` is the
 *   user's own and its mode is never changed. A file that is a symbolic
 *   link is refused, never followed or replaced.
 */

export type Env = Readonly<Record<string, string | undefined>>;

export const DEFAULT_PORT = 4318;

/** Thrown for anything a person has to fix. The message says what to do; it never holds the token. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

const fileSchema = z
  .object({
    serverUrl: z.string().optional(),
    token: z.string().optional(),
    tokenOrigin: z.string().optional(),
    agentTools: z
      .object({
        port: z.number().int().min(1).max(65535).optional(),
        secret: z.string().optional(),
      })
      .loose()
      .optional(),
  })
  .loose();

/** Where the tools listen, and the secret a client must know. */
export interface ToolsConfig {
  readonly port: number;
  readonly secret: string;
  /** Lines for stderr: a generated secret. Never the secret. */
  readonly notices: readonly string[];
}

export interface AgentToolsConfig {
  /** The config file that was read (it may not exist). */
  readonly path: string;
  readonly serverUrl: string;
  readonly token: string;
  readonly port: number;
  readonly secret: string;
  /** Lines for stderr: a generated secret, a file others can read. */
  readonly notices: readonly string[];
}

const TOKEN_HELP =
  'A token is made on the machine that holds the database: npm run atlas -- device add <name> --kind desktop';

/** `$ATLAS_CONFIG`, else `$XDG_CONFIG_HOME/atlas/config.json`, else `~/.config/atlas/config.json`. */
export function configPath(env: Env): string {
  const explicit = env['ATLAS_CONFIG']?.trim();
  if (explicit) return explicit;
  const xdg = env['XDG_CONFIG_HOME']?.trim();
  return join(xdg ? xdg : join(env['HOME']?.trim() || homedir(), '.config'), 'atlas', 'config.json');
}

/** Refuses a config file that is a symbolic link: reading would follow it, and a save would put a plain file in its place. */
function refuseLink(path: string): void {
  let linked = false;
  try {
    linked = lstatSync(path).isSymbolicLink();
  } catch {
    // Nothing there: nothing to refuse.
  }
  if (linked) {
    throw new ConfigError(`The config file ${path} is a symbolic link. Atlas does not read or replace a linked config file: put the file itself there.`);
  }
}

function readRaw(path: string): Record<string, unknown> {
  refuseLink(path);
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    // In fixed words: the parser's own message quotes the text around the fault, which can be part of the token.
    throw new ConfigError(`The config file ${path} is not valid JSON.`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError(`The config file ${path} must hold a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i;

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK.test(hostname);
}

/** The config file's known keys, each optional. Other keys are kept as they are. */
export type ConfigFile = z.infer<typeof fileSchema>;

/**
 * Reads the config file: `raw` is everything in it (to write back with one
 * key changed), `file` its known keys, checked. A missing file is empty.
 * The desktop's sidecar reads the same file through this, so its shape is
 * written once. Throws `ConfigError` for a file that is not what it should be.
 */
export function readConfigFile(path: string): { readonly raw: Record<string, unknown>; readonly file: ConfigFile } {
  const raw = readRaw(path);
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) throw new ConfigError(`The config file ${path} has a bad value:\n${z.prettifyError(parsed.error)}`);
  return { raw, file: parsed.data };
}

/**
 * Makes the config file its owner's alone when it is not: the file to 0600,
 * and the default `atlas/` directory to 0700. A directory named by
 * `ATLAS_CONFIG` holds what its owner put there and is left as it is.
 * Returns a line for each thing it changed or could not change.
 */
export function tightenConfig(env: Env): string[] {
  const path = configPath(env);
  const notices: string[] = [];
  const tighten = (target: string, mode: number, what: string): void => {
    let loose = false;
    try {
      const found = lstatSync(target);
      loose = !found.isSymbolicLink() && (found.mode & 0o077) !== 0;
    } catch {
      return;
    }
    if (!loose) return;
    try {
      chmodSync(target, mode);
      notices.push(`${target} could be read by other users of this machine. It ${what}, so it is now yours alone (mode ${mode.toString(8)}).`);
    } catch {
      notices.push(`Warning: ${target} can be read by other users of this machine, and Atlas could not change that. It ${what}. Run: chmod ${mode.toString(8)} ${target}`);
    }
  };
  tighten(path, 0o600, "holds the desktop's token");
  if (!env['ATLAS_CONFIG']?.trim()) tighten(dirname(path), 0o700, 'holds the config file');
  return notices;
}

/** The server a token belongs to, as it is stored beside the token: the address's origin. */
export function originOf(serverUrl: string): string {
  return new URL(serverUrl).origin;
}

/**
 * Refuses anything but http(s), plain http to a host that is not this
 * machine unless allowed, and anything after the server's own address: a
 * path, a query, or a fragment.
 */
export function checkServerUrl(raw: string, env: Env): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`The server URL "${raw}" is not a URL. Set serverUrl in the config file or ATLAS_URL, for example https://atlas.example.com.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`The server URL must start with https:// (or http:// on this machine), got ${url.protocol}//.`);
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || raw.includes('?') || raw.includes('#')) {
    throw new ConfigError('The server URL must not carry a user name, password, query, or fragment.');
  }
  if (url.pathname !== '/') {
    throw new ConfigError(`The server URL is the server's own address with nothing after it, such as ${url.origin}. Got a path, ${url.pathname.length > 40 ? `${url.pathname.slice(0, 40)}…` : url.pathname}.`);
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname) && env['ATLAS_ALLOW_INSECURE'] !== '1') {
    throw new ConfigError(
      `Refusing plain http:// to ${url.hostname}: the desktop's token would cross the network unencrypted. ` +
        'Use https://, or set ATLAS_ALLOW_INSECURE=1 if you accept that.',
    );
  }
  return url.origin;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** 256 random bits, as URL-safe text. */
export function generateSecret(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Replaces the file's contents without a moment where it is cut short: the
 * text goes into a new file in the same folder, created at mode 0600 so no
 * one else can read it even briefly, is flushed to disk, and is then renamed
 * over the old file. A crash leaves the old file or the new one, never half
 * of either, so the token and every other key survive.
 */
export function writeFileAtomic(path: string, text: string): void {
  // The rename below would put a plain file where a link was, and leave what the link named as it is.
  refuseLink(path);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  // `wx` fails rather than follow anything already at that name.
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Writes `agentTools.secret` into the file, keeping every other key. The file ends at mode 0600. */
function saveSecret(path: string, raw: Record<string, unknown>, secret: string): void {
  const tools = typeof raw['agentTools'] === 'object' && raw['agentTools'] !== null ? (raw['agentTools'] as Record<string, unknown>) : {};
  const next = { ...raw, agentTools: { ...tools, secret } };
  writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
}

/** A secret a client can send in a header and the desktop can hand to the clipboard: printable, no spaces. */
const SECRET = /^[\x21-\x7e]{16,512}$/;

/** The port and the secret, from what overrides the file, else the file. Generates and saves a secret when there is none. */
function toolsConfig(path: string, raw: Record<string, unknown>, file: ConfigFile, over: { readonly port?: number; readonly secret?: string }): ToolsConfig {
  const port = over.port ?? file.agentTools?.port ?? DEFAULT_PORT;
  const given = over.secret ?? nonEmpty(file.agentTools?.secret);
  if (given !== undefined) {
    if (!SECRET.test(given)) {
      throw new ConfigError('The local secret (agentTools.secret or ATLAS_TOOLS_SECRET) must be at least 16 characters and at most 512: letters, digits, and signs, with no spaces.');
    }
    return { port, secret: given, notices: [] };
  }
  const secret = generateSecret();
  saveSecret(path, raw, secret);
  return { port, secret, notices: [`Generated a local secret for the agent tools and saved it in ${path} under agentTools.secret.`] };
}

/**
 * What the desktop app needs to host the tools, from the config file alone:
 * no environment variable names a secret or moves the port of the app, and
 * no server or token is needed. Generates and saves the secret when there is
 * none. Throws `ConfigError` for a file that is not what it should be.
 */
export function loadToolsConfig(env: Env): ToolsConfig {
  const path = configPath(env);
  const { raw, file } = readConfigFile(path);
  return toolsConfig(path, raw, file, {});
}

/**
 * Reads the file and the environment. Generates and saves the local secret
 * when none is configured. Throws `ConfigError` with what to set.
 */
export function loadConfig(env: Env): AgentToolsConfig {
  const path = configPath(env);
  const { raw, file } = readConfigFile(path);
  const notices: string[] = [];

  const serverUrl = nonEmpty(env['ATLAS_URL']) ?? nonEmpty(file.serverUrl);
  const token = nonEmpty(env['ATLAS_TOKEN']) ?? nonEmpty(file.token);
  const missing = [serverUrl ? null : 'the server URL (serverUrl, or ATLAS_URL)', token ? null : "the desktop's token (token, or ATLAS_TOKEN)"].filter(
    (entry): entry is string => entry !== null,
  );
  if (serverUrl === undefined || token === undefined) {
    throw new ConfigError(`Missing ${missing.join(' and ')}. Put it in ${path} or set the variable. ${TOKEN_HELP}`);
  }
  const checkedUrl = checkServerUrl(serverUrl, env);
  // A token from the file goes to the server it was entered for, and to no other.
  const boundTo = nonEmpty(file.tokenOrigin);
  if (nonEmpty(env['ATLAS_TOKEN']) === undefined && boundTo !== undefined && boundTo !== originOf(checkedUrl)) {
    throw new ConfigError(`The token in ${path} was entered for ${boundTo}, not for ${originOf(checkedUrl)}. Enter a token for that server. ${TOKEN_HELP}`);
  }
  notices.push(...tightenConfig(env));

  const rawPort = nonEmpty(env['ATLAS_TOOLS_PORT']);
  let port: number | undefined;
  if (rawPort !== undefined) {
    port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`ATLAS_TOOLS_PORT must be a port number, got "${rawPort}".`);
  }

  const secret = nonEmpty(env['ATLAS_TOOLS_SECRET']);
  const tools = toolsConfig(path, raw, file, { ...(port !== undefined ? { port } : {}), ...(secret !== undefined ? { secret } : {}) });
  notices.push(...tools.notices);

  return {
    path,
    serverUrl: checkedUrl,
    token,
    port: tools.port,
    secret: tools.secret,
    notices,
  };
}
