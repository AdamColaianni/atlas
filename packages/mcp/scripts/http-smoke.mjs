#!/usr/bin/env node
/**
 * Connects to running agent tools over HTTP as a real MCP client, lists the
 * tools, and walks one request end to end inside a batch it undoes at the end:
 * overview, create a scratch area and topic, capture a thought and place it as
 * a new item, set a window, read what is next, end the batch, undo it.
 *
 * It changes data, then undoes the change. Point it at a scratch server.
 *
 *   ATLAS_TOOLS_URL=http://127.0.0.1:4318/mcp ATLAS_TOOLS_SECRET=... node packages/mcp/scripts/http-smoke.mjs
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const url = process.env.ATLAS_TOOLS_URL ?? 'http://127.0.0.1:4318/mcp';
const secret = process.env.ATLAS_TOOLS_SECRET;
if (!secret) {
  console.error('Set ATLAS_TOOLS_SECRET to the local secret (agentTools.secret in the config file).');
  process.exit(2);
}

const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${secret}` } } });
const client = new Client({ name: 'Atlas Smoke', version: '0.0.0' });
await client.connect(transport);

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const data = JSON.parse(result.content[0].text);
  if (result.isError) throw new Error(`${name} failed: ${JSON.stringify(data)}`);
  return data;
}

const { tools } = await client.listTools();
const size = JSON.stringify(tools).length;
console.log(`tools/list: ${tools.length} tools, ${size} characters, about ${Math.round(size / 4)} tokens`);

const overview = await call('overview');
console.log(`overview: today ${overview.today} (${overview.timezone}), ${overview.agent}, ${overview.areas.length} areas, ${overview.inbox} in the Inbox`);

const begun = await call('batch', { action: 'begin', summary: 'Smoke test of the agent tools' });
console.log(`batch begin: ${begun.batchId}`);
const area = await call('create', { kind: 'area', title: 'Smoke test area', areaKind: 'area', children: ['Smoke test topic'] });
const topicId = area.children[0].id;
console.log(`create: area ${area.created.id}, topic ${topicId}`);
const captured = await call('capture', { thoughts: [{ text: 'Smoke test: water the plants', place: { how: 'new', parentId: topicId } }] });
console.log(`capture + place: thought ${captured.thoughtId} became item ${captured.node.id} at "${captured.node.address}"`);
const scheduled = await call('schedule', { nodeIds: [captured.node.id], window: 'next_week' });
console.log(`schedule: window ${JSON.stringify(scheduled.node.window)}`);
const next = await call('whats_next', { days: 14 });
console.log(`whats_next: today ${next.today}, ${next.doNext.items.length} on Do next, ${next.startingSoon.total} starting soon, ${next.flags.total} flags`);
const ended = await call('batch', { action: 'end' });
console.log(`batch end: ${ended.operations} operations ${JSON.stringify(ended.byOperation)}`);
const undone = await call('batch', { action: 'undo', batchId: begun.batchId });
console.log(`batch undo: reversed ${undone.reversedRowChanges} row changes`);

await transport.terminateSession().catch(() => undefined);
await client.close();
console.log('smoke: ok');
