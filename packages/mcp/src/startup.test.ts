import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { main } from './cli.js';
import { ConfigError, checkServerUrl, configPath, loadConfig, readConfigFile, tightenConfig, writeFileAtomic } from './config.js';
import { StartupError, startAgentTools } from './host.js';
import { SECRET, scratch, startAtlas, type Atlas } from './test/harness.js';

let atlas: Atlas;
beforeAll(async () => {
  atlas = await startAtlas();
});
afterAll(async () => {
  await atlas.close();
});

let dir: { dir: string; remove: () => void };
beforeEach(() => {
  dir = scratch();
});
afterEach(() => {
  dir.remove();
});

const file = (): string => join(dir.dir, 'config.json');
const env = (extra: Record<string, string> = {}): Record<string, string> => ({ ATLAS_CONFIG: file(), HOME: dir.dir, ...extra });

async function run(argv: string[], vars: Record<string, string>): Promise<{ code: number; out: string; close: () => Promise<void> }> {
  const lines: string[] = [];
  const result = await main(argv, vars, (line) => lines.push(line));
  return { code: result.code, out: lines.join('\n'), close: async () => result.running?.close() };
}

describe('where the config lives', () => {
  test('$ATLAS_CONFIG, else $XDG_CONFIG_HOME/atlas, else ~/.config/atlas', () => {
    expect(configPath({ ATLAS_CONFIG: '/x/c.json', XDG_CONFIG_HOME: '/y' })).toBe('/x/c.json');
    expect(configPath({ XDG_CONFIG_HOME: '/y', HOME: '/h' })).toBe('/y/atlas/config.json');
    expect(configPath({ HOME: '/h' })).toBe('/h/.config/atlas/config.json');
  });
});

describe('start-up failures', () => {
  test('no config at all: one message saying what to set and how a token is made', async () => {
    const { code, out } = await run([], env());
    expect(code).toBe(1);
    expect(out).toMatch(/Missing the server URL .* and the desktop's token/);
    expect(out).toContain('npm run atlas -- device add <name> --kind desktop');
  });

  test('a wrong token: the server refused it, and nothing starts', async () => {
    const { code, out } = await run([], env({ ATLAS_URL: atlas.url, ATLAS_TOKEN: 'atlas_wrongtoken', ATLAS_TOOLS_SECRET: SECRET }));
    expect(code).toBe(1);
    expect(out).toMatch(/refused the token/);
    expect(out).not.toContain('atlas_wrongtoken');
  });

  test("a phone's token: the agent tools need the desktop's", async () => {
    const { code, out } = await run([], env({ ATLAS_URL: atlas.url, ATLAS_TOKEN: atlas.phone, ATLAS_TOOLS_SECRET: SECRET }));
    expect(code).toBe(1);
    expect(out).toMatch(/phone device "pocket".*need the desktop's token/);
    expect(out).not.toContain(atlas.phone);
  });

  test('a server that is not running', async () => {
    const { code, out } = await run([], env({ ATLAS_URL: 'http://127.0.0.1:9', ATLAS_TOKEN: atlas.desktop, ATLAS_TOOLS_SECRET: SECRET }));
    expect(code).toBe(1);
    expect(out).toMatch(/Cannot reach the Atlas server at http:\/\/127\.0\.0\.1:9/);
    expect(out).not.toContain(atlas.desktop);
  });

  test('plain http to another machine is refused unless ATLAS_ALLOW_INSECURE=1', () => {
    const vars = env({ ATLAS_URL: 'http://atlas.example.test', ATLAS_TOKEN: 'atlas_x', ATLAS_TOOLS_SECRET: SECRET });
    expect(() => loadConfig(vars)).toThrow(ConfigError);
    expect(() => loadConfig(vars)).toThrow(/Refusing plain http/);
    expect(loadConfig({ ...vars, ATLAS_ALLOW_INSECURE: '1' }).serverUrl).toBe('http://atlas.example.test');
    expect(loadConfig({ ...vars, ATLAS_URL: 'https://atlas.example.test/' }).serverUrl).toBe('https://atlas.example.test');
    expect(loadConfig({ ...vars, ATLAS_URL: 'http://localhost:4317' }).serverUrl).toBe('http://localhost:4317');
  });

  test('startAgentTools itself refuses a phone token', async () => {
    await expect(startAgentTools({ serverUrl: atlas.url, token: atlas.phone, secret: SECRET, port: 0 })).rejects.toThrow(StartupError);
  });
});

describe('the local secret', () => {
  test('is generated when missing, saved without disturbing other keys, at mode 0600', () => {
    writeFileSync(file(), JSON.stringify({ serverUrl: atlas.url, token: 'atlas_x', extra: { keep: true }, agentTools: { port: 5000 } }), { mode: 0o600 });
    const config = loadConfig(env());
    expect(config.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(config.notices.join('\n')).toMatch(/Generated a local secret/);
    const saved = JSON.parse(readFileSync(file(), 'utf8'));
    expect(saved).toEqual({ serverUrl: atlas.url, token: 'atlas_x', extra: { keep: true }, agentTools: { port: 5000, secret: config.secret } });
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(config.port).toBe(5000);
    // The second start reads the same secret back.
    expect(loadConfig(env()).secret).toBe(config.secret);
  });

  test('a new file is created at mode 0600 when only variables are set', () => {
    const config = loadConfig(env({ ATLAS_URL: atlas.url, ATLAS_TOKEN: 'atlas_x' }));
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ agentTools: { secret: config.secret } });
  });

  test('saving the secret into a file others could read tightens it to 0600 and says so', () => {
    writeFileSync(file(), JSON.stringify({ serverUrl: atlas.url, token: 'atlas_x', extra: { keep: true } }));
    chmodSync(file(), 0o644);
    const config = loadConfig(env());
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(config.notices.join('\n')).toMatch(/could be read by other users of this machine.*now yours alone \(mode 600\)/);
    expect(config.notices.join('\n')).not.toMatch(/Run: chmod/);
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ token: 'atlas_x', extra: { keep: true } });
  });

  test('the write is atomic: a new file in the same folder at 0600, renamed over the old one', () => {
    writeFileSync(file(), '{"token":"old"}', { mode: 0o600 });
    const before = statSync(file()).ino;
    writeFileAtomic(file(), '{"token":"new"}\n');
    expect(readFileSync(file(), 'utf8')).toBe('{"token":"new"}\n');
    expect(statSync(file()).ino).not.toBe(before);
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    // Nothing is left behind next to it.
    expect(readdirSync(dir.dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  test('a config file others can read is made the owner’s alone when it is read, and that is said once', () => {
    writeFileSync(file(), JSON.stringify({ serverUrl: atlas.url, token: 'atlas_x', agentTools: { secret: SECRET } }));
    chmodSync(file(), 0o644);
    expect(loadConfig(env()).notices.join('\n')).toMatch(/could be read by other users of this machine.*now yours alone \(mode 600\)/);
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(loadConfig(env()).notices).toEqual([]);
  });

  test('variables override the file', () => {
    writeFileSync(file(), JSON.stringify({ serverUrl: 'https://file.example.test', token: 'atlas_file', agentTools: { port: 5000, secret: SECRET } }), { mode: 0o600 });
    const config = loadConfig(env({ ATLAS_URL: 'https://env.example.test', ATLAS_TOKEN: 'atlas_env', ATLAS_TOOLS_PORT: '5001', ATLAS_TOOLS_SECRET: 'another-secret-long-enough' }));
    expect(config).toMatchObject({ serverUrl: 'https://env.example.test', token: 'atlas_env', port: 5001, secret: 'another-secret-long-enough' });
  });
});

describe('the file that holds the token', () => {
  const mode = (path: string): number => statSync(path).mode & 0o777;

  test('the default atlas directory is made the owner’s alone when the file is read; a directory named by ATLAS_CONFIG never is', () => {
    const config = join(dir.dir, 'config');
    mkdirSync(join(config, 'atlas'), { recursive: true });
    chmodSync(join(config, 'atlas'), 0o755);
    writeFileSync(join(config, 'atlas', 'config.json'), '{}');
    chmodSync(join(config, 'atlas', 'config.json'), 0o644);
    const notices = tightenConfig({ XDG_CONFIG_HOME: config, HOME: dir.dir });
    expect(mode(join(config, 'atlas'))).toBe(0o700);
    expect(mode(join(config, 'atlas', 'config.json'))).toBe(0o600);
    expect(notices).toHaveLength(2);
    expect(tightenConfig({ XDG_CONFIG_HOME: config, HOME: dir.dir })).toEqual([]);

    // The same file named by ATLAS_CONFIG: the file is tightened, the directory is the user's own business.
    chmodSync(dir.dir, 0o755);
    writeFileSync(file(), '{}');
    chmodSync(file(), 0o644);
    expect(tightenConfig(env())).toHaveLength(1);
    expect(mode(file())).toBe(0o600);
    expect(mode(dir.dir)).toBe(0o755);
    // A file that is not there, in a directory that is not there, is nothing to change.
    expect(tightenConfig({ XDG_CONFIG_HOME: join(dir.dir, 'nowhere'), HOME: dir.dir })).toEqual([]);
  });

  test('a config file that is a symbolic link is refused, to read and to replace', () => {
    const real = join(dir.dir, 'elsewhere.json');
    writeFileSync(real, JSON.stringify({ serverUrl: atlas.url, token: 'atlas_x', agentTools: { secret: SECRET } }), { mode: 0o600 });
    symlinkSync(real, file());
    expect(() => readConfigFile(file())).toThrow(/is a symbolic link/);
    expect(() => loadConfig(env())).toThrow(ConfigError);
    expect(() => writeFileAtomic(file(), '{}\n')).toThrow(/is a symbolic link/);
    expect(lstatSync(file()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, 'utf8'))).toMatchObject({ token: 'atlas_x' });
    expect(readdirSync(dir.dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  test('a file that is not JSON is said to be so without quoting it', () => {
    writeFileSync(file(), '{ "serverUrl": "https://atlas.example.com", "token": "atlas_01JB0000000000000000000009_secretsecretsecret', { mode: 0o600 });
    let message = '';
    try {
      loadConfig(env());
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('is not valid JSON');
    expect(message).not.toContain('secretsecret');
  });

  test('the server address is the server’s own and nothing after it', () => {
    expect(checkServerUrl('https://atlas.example.com', {})).toBe('https://atlas.example.com');
    expect(checkServerUrl('HTTPS://Atlas.Example.com/', {})).toBe('https://atlas.example.com');
    expect(checkServerUrl('http://127.0.0.1:4317/', {})).toBe('http://127.0.0.1:4317');
    for (const url of ['https://atlas.example.com/atlas', 'https://atlas.example.com//', 'https://atlas.example.com/a/b?c', 'https://atlas.example.com/?x=1', 'https://atlas.example.com/?', 'https://atlas.example.com/#x', 'https://atlas.example.com/#']) {
      expect(() => checkServerUrl(url, {}), url).toThrow(ConfigError);
    }
  });

  test('a token entered for one server is not used with another', () => {
    writeFileSync(file(), JSON.stringify({ serverUrl: 'https://other.example.test', token: 'atlas_file', tokenOrigin: 'https://first.example.test', agentTools: { secret: SECRET } }), { mode: 0o600 });
    expect(() => loadConfig(env())).toThrow(/was entered for https:\/\/first\.example\.test, not for https:\/\/other\.example\.test/);
    // The address from a variable is checked the same way; a token given in a variable is the caller's own word.
    expect(() => loadConfig(env({ ATLAS_URL: 'https://third.example.test' }))).toThrow(/was entered for/);
    expect(loadConfig(env({ ATLAS_URL: 'https://third.example.test', ATLAS_TOKEN: 'atlas_env' })).token).toBe('atlas_env');
    expect(loadConfig(env({ ATLAS_URL: 'https://first.example.test' })).serverUrl).toBe('https://first.example.test');
  });
});

describe('a successful start', () => {
  test('prints the address and the Claude Code command, with or without the secret, never the token', async () => {
    const vars = env({ ATLAS_URL: atlas.url, ATLAS_TOKEN: atlas.desktop, ATLAS_TOOLS_SECRET: SECRET, ATLAS_TOOLS_PORT: '0' });
    // Port 0 is not allowed in the config; pick a free one instead.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    vars['ATLAS_TOOLS_PORT'] = String(port);

    const shown = await run([], vars);
    try {
      expect(shown.code).toBe(0);
      expect(shown.out).toContain(`listening on http://127.0.0.1:${port}/mcp, using the desktop device "laptop"`);
      expect(shown.out).toContain(`claude mcp add --transport http --scope user atlas http://127.0.0.1:${port}/mcp --header "Authorization: Bearer ${SECRET}"`);
      expect(shown.out).not.toContain(atlas.desktop);
    } finally {
      await shown.close();
    }
    const hidden = await run(['--hide-secret'], vars);
    try {
      expect(hidden.out).not.toContain(SECRET);
      expect(hidden.out).toContain('Bearer <agentTools.secret from the config file>');
    } finally {
      await hidden.close();
    }
  });
});
