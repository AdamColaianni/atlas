import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, createDevice, exportSnapshot, importSnapshot, listEvents, openDatabase, prepareDeviceCopy, type AtlasDb, type AtlasEvent } from '@atlas/core';
import { buildFixture, type Fixture } from '@atlas/core/fixtures';
import { buildApp } from '@atlas/server';
import { SyncClient } from '@atlas/sync';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import { startAgentTools, type AgentToolsOptions, type RunningAgentTools } from '../host.js';
import { localAtlas } from '../local.js';

/**
 * The real Atlas server, in this process, over the core's made-up fixture,
 * listening on an ephemeral loopback port; the agent tools in front of it;
 * and real MCP clients talking to the tools over HTTP.
 */

export const SECRET = 'test-secret-0123456789abcdef';

export interface Atlas {
  readonly app: FastifyInstance;
  readonly db: AtlasDb;
  readonly f: Fixture;
  readonly url: string;
  /** The desktop device's token. */
  readonly desktop: string;
  readonly phone: string;
  /** A call as the owner, straight to the server. */
  user<T = unknown>(method: string, route: string, body?: unknown): Promise<T>;
  close(): Promise<void>;
}

export async function startAtlas(): Promise<Atlas> {
  const f = buildFixture();
  const app = buildApp({ db: f.db, config: { logLevel: 'silent' } });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const desktop = createDevice(f.db, { actor: 'system' }, { name: 'laptop', kind: 'desktop' }).token;
  const phone = createDevice(f.db, { actor: 'system' }, { name: 'pocket', kind: 'phone' }).token;
  return {
    app,
    db: f.db,
    f,
    url,
    desktop,
    phone,
    async user<T>(method: string, route: string, body?: unknown): Promise<T> {
      const response = await fetch(url + route, {
        method,
        headers: { authorization: `Bearer ${desktop}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const parsed = (await response.json()) as T;
      if (!response.ok) throw new Error(`${method} ${route} answered ${response.status}: ${JSON.stringify(parsed)}`);
      return parsed;
    },
    async close() {
      await app.close();
    },
  };
}

/** A parsed tool result. */
export interface Called {
  readonly ok: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test-only: payloads are checked field by field
  readonly data: any;
  readonly text: string;
  /** The error code, or null when the call succeeded. */
  readonly code: string | null;
}

export interface Agent {
  readonly client: Client;
  call(name: string, args?: Record<string, unknown>): Promise<Called>;
  /** Like `call`, but fails the test when the tool reports an error. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test-only
  ok(name: string, args?: Record<string, unknown>): Promise<any>;
  close(): Promise<void>;
}

export async function connectAgent(tools: Pick<RunningAgentTools, 'url'>, name = 'Claude Code', secret = SECRET): Promise<Agent> {
  const transport = new StreamableHTTPClientTransport(new URL(tools.url), {
    requestInit: { headers: { authorization: `Bearer ${secret}` } },
  });
  const client = new Client({ name, version: '0.0.0' });
  await client.connect(transport);
  const call: Agent['call'] = async (tool, args = {}) => {
    const result = await client.callTool({ name: tool, arguments: args });
    const content = result.content as { type: string; text?: string }[];
    const text = content[0]?.text ?? '';
    const data: unknown = JSON.parse(text);
    const error = (data as { error?: { code?: string } } | null)?.error;
    return { ok: result.isError !== true, data, text, code: result.isError === true ? (error?.code ?? 'unknown') : null };
  };
  return {
    client,
    call,
    async ok(tool, args = {}) {
      const result = await call(tool, args);
      if (!result.ok) throw new Error(`${tool} failed: ${result.text}`);
      return result.data;
    },
    async close() {
      await transport.terminateSession().catch(() => undefined);
      await client.close();
    },
  };
}

export interface Setup {
  readonly atlas: Atlas;
  readonly tools: RunningAgentTools;
  readonly agent: Agent;
  /** Moves the agent tools' clock forward, for batch timeouts. */
  advance(ms: number): void;
  close(): Promise<void>;
}

export async function setup(options: Partial<AgentToolsOptions> = {}, agentName = 'Claude Code'): Promise<Setup> {
  const atlas = await startAtlas();
  let offset = 0;
  const tools = await startAgentTools({
    serverUrl: atlas.url,
    token: atlas.desktop,
    secret: SECRET,
    port: 0,
    now: () => Date.now() + offset,
    ...options,
  });
  const agent = await connectAgent(tools, agentName);
  return {
    atlas,
    tools,
    agent,
    advance(ms) {
      offset += ms;
    },
    async close() {
      await agent.close();
      await tools.close();
      await atlas.close();
    },
  };
}

/** The tools on a desktop's own copy, as the desktop app hosts them, with no connection to any server. */
export interface LocalSetup {
  readonly db: AtlasDb;
  readonly engine: SyncClient;
  readonly tools: RunningAgentTools;
  readonly agent: Agent;
  close(): Promise<void>;
}

/** A copy of everything the server holds at this moment, belonging to the device of `token`. */
export async function onCopy(atlas: Atlas, token = atlas.desktop): Promise<LocalSetup> {
  const db = openDatabase(':memory:', { timeZone: 'UTC' });
  prepareDeviceCopy(db, token, { kind: 'desktop' });
  importSnapshot(db, JSON.parse(JSON.stringify(exportSnapshot(atlas.db))) as unknown[]);
  const offline = (): never => {
    throw new Error('This copy is offline.');
  };
  const engine = new SyncClient({ db, transport: { connect: offline }, fetchSnapshot: offline });
  const tools = await startAgentTools({ atlas: localAtlas({ db, engine: () => engine }), secret: SECRET, port: 0 });
  const agent = await connectAgent(tools);
  return {
    db,
    engine,
    tools,
    agent,
    async close() {
      await agent.close();
      await tools.close();
      closeDatabase(db);
    },
  };
}

/** A temporary folder, removed by the returned function. */
export function scratch(): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-mcp-test-'));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The events the server recorded, oldest first. */
export function events(atlas: Atlas): AtlasEvent[] {
  return listEvents(atlas.db, { limit: 5000 });
}
