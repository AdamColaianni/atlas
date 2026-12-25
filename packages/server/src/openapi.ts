import { z } from 'zod';
import type { QueryParam, RouteDef } from './routes/types.js';

/**
 * The OpenAPI document, built from the route list and the core's zod
 * schemas. Request shapes are exact. Response shapes are not described: each
 * route returns what its core function returns, as JSON.
 */

type Json = { [key: string]: unknown };

const ERROR_SCHEMA: Json = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message'],
      properties: { code: { type: 'string' }, message: { type: 'string' } },
    },
  },
};

/** `/nodes/:id/window` to `/nodes/{id}/window`. */
function openApiPath(path: string): string {
  return path.replace(/:([A-Za-z]+)/g, '{$1}');
}

function queryKind(param: QueryParam): 'string' | 'int' | 'bool' {
  return typeof param === 'string' ? param : param.kind;
}

function queryTarget(name: string, param: QueryParam): string {
  return typeof param === 'string' ? name : param.as;
}

const QUERY_SCHEMAS = { string: { type: 'string' }, int: { type: 'integer' }, bool: { type: 'boolean' } } as const;

interface InputSchema {
  readonly properties: Json;
  readonly required: readonly string[];
  /** Named schemas the properties refer to (recursive types), to be hoisted into `components`. */
  readonly defs: Json;
}

/** The route's input as JSON Schema, with refs pointed at `components.schemas`. */
function inputSchema(route: RouteDef): InputSchema {
  if (!route.input) return { properties: {}, required: [], defs: {} };
  const prefix = `${route.op}_`;
  const raw = JSON.stringify(z.toJSONSchema(route.input, { io: 'input', unrepresentable: 'any' }));
  const schema = JSON.parse(raw.replaceAll('"#/$defs/', `"#/components/schemas/${prefix}`)) as Json;
  const defs: Json = {};
  for (const [name, value] of Object.entries((schema['$defs'] as Json | undefined) ?? {})) defs[`${prefix}${name}`] = value;
  return {
    properties: (schema['properties'] as Json | undefined) ?? {},
    required: (schema['required'] as string[] | undefined) ?? [],
    defs,
  };
}

function operation(route: RouteDef, components: Json): Json {
  const input = inputSchema(route);
  Object.assign(components, input.defs);
  const fromPath = new Map(Object.entries(route.params ?? {}).map(([name, key]) => [key, name]));
  const fromQuery = new Map(Object.entries(route.query ?? {}).map(([name, param]) => [queryTarget(name, param), name]));

  const parameters: Json[] = Object.keys(route.params ?? {}).map((name) => ({
    name,
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }));
  for (const [name, param] of Object.entries(route.query ?? {})) {
    const key = queryTarget(name, param);
    parameters.push({
      name,
      in: 'query',
      required: input.required.includes(key),
      schema: input.properties[key] ?? QUERY_SCHEMAS[queryKind(param)],
    });
  }
  parameters.push({ $ref: '#/components/parameters/AgentHeader' });
  const mayJoinBatch = route.method !== 'GET';
  if (mayJoinBatch) {
    parameters.push({
      name: 'X-Atlas-Batch',
      in: 'header',
      required: false,
      description: 'The id of a batch this change belongs to.',
      schema: { type: 'string' },
    });
  }

  const bodyProperties: Json = {};
  for (const [key, value] of Object.entries(input.properties)) {
    if (!fromPath.has(key) && !fromQuery.has(key)) bodyProperties[key] = value;
  }
  const bodyRequired = input.required.filter((key) => key in bodyProperties);
  const hasBody = route.method !== 'GET' && Object.keys(bodyProperties).length > 0;

  return {
    operationId: `${route.method.toLowerCase()}${route.path.replace(/[^A-Za-z]+(.)?/g, (_, next: string | undefined) => (next ?? '').toUpperCase())}`,
    tags: [route.group],
    summary: route.summary,
    description: `Calls \`${route.op}\` in @atlas/core.${route.userOnly ? ' Refused, with `forbidden`, for a request marked with X-Atlas-Agent.' : ''}`,
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(hasBody
      ? {
          requestBody: {
            required: bodyRequired.length > 0,
            content: {
              'application/json': {
                schema: { type: 'object', properties: bodyProperties, ...(bodyRequired.length > 0 ? { required: bodyRequired } : {}) },
              },
            },
          },
        }
      : {}),
    responses: {
      '200': { description: `What \`${route.op}\` returns, as JSON.`, content: { 'application/json': {} } },
      default: { $ref: '#/components/responses/Error' },
    },
  };
}

/** `X-Atlas-Agent`, accepted on every route that needs a token. */
const AGENT_HEADER_PARAMETER: Json = {
  name: 'X-Atlas-Agent',
  in: 'header',
  required: false,
  description:
    'Marks the request as made for an agent, by the desktop that hosts the agent tools. The request then acts as `agent:<name>` in history, recorded with this desktop\'s device, and reads as an agent: it sees only what privacy `any` opens, is refused with `private` what privacy hides, and cannot set privacy or empty the trash (`forbidden`). It can only take rights away. Only a desktop token may send it; from a phone it is refused with 403 `forbidden`. A value that is not a valid name is refused with 400 `bad_request`.',
  schema: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,39}$' },
};

/** Routes the app adds itself, outside the route list. */
const BUILT_IN: Json = {
  '/health': {
    get: {
      operationId: 'getHealth',
      tags: ['server'],
      summary: 'Whether the server is up. The only route that needs no token.',
      security: [],
      responses: { '200': { description: '`{ "ok": true }`', content: { 'application/json': {} } } },
    },
  },
  '/me': {
    get: {
      operationId: 'getMe',
      tags: ['server'],
      summary: 'The device the token belongs to, and who this request acts as.',
      parameters: [{ $ref: '#/components/parameters/AgentHeader' }],
      responses: {
        '200': {
          description:
            'The device (`id`, `name`, `kind`, `createdAt`, `lastSeenAt`, `revokedAt`) with the `actor` and `viewer` in effect for this request: `agent:<name>` and `agent` when it carries X-Atlas-Agent, else `user` and `user`. The device is recorded on every change the request makes, apart from the actor.',
          content: { 'application/json': {} },
        },
        default: { $ref: '#/components/responses/Error' },
      },
    },
  },
  '/openapi.json': {
    get: {
      operationId: 'getOpenApi',
      tags: ['server'],
      summary: 'This document.',
      responses: { '200': { description: 'OpenAPI 3.1.', content: { 'application/json': {} } }, default: { $ref: '#/components/responses/Error' } },
    },
  },
  '/events/stream': {
    get: {
      operationId: 'getEventsStream',
      tags: ['events'],
      summary:
        'Server-sent events. Sends `event: seq` with `data: {"seq": n}`, the newest event\'s sequence number, on connect and whenever the log grows.',
      parameters: [{ $ref: '#/components/parameters/AgentHeader' }],
      responses: { '200': { description: 'An open stream.', content: { 'text/event-stream': {} } }, default: { $ref: '#/components/responses/Error' } },
    },
  },
  '/sync/snapshot': {
    get: {
      operationId: 'getSyncSnapshot',
      tags: ['sync'],
      summary:
        'The whole database at one point of the log, as newline-delimited JSON, for a new device or one told to `resnapshot`: a `header` line (`protocol`, `schemaVersion`, `seq`, `timeZone`), one `row` line per row (`table`, `row`), and an `end` line with the row count. Gzip-compressed when the request accepts it. Refused with 403 `forbidden` for a request marked with X-Atlas-Agent: a snapshot holds everything. The live connection, `GET /sync`, is a WebSocket and is described in the server README.',
      parameters: [{ $ref: '#/components/parameters/AgentHeader' }],
      responses: {
        '200': { description: 'The snapshot.', content: { 'application/x-ndjson': {} } },
        default: { $ref: '#/components/responses/Error' },
      },
    },
  },
};

export function buildOpenApi(routes: readonly RouteDef[]): Json {
  const schemas: Json = { Error: ERROR_SCHEMA };
  const paths: Json = structuredClone(BUILT_IN);
  for (const route of routes) {
    const path = openApiPath(route.path);
    const entry = (paths[path] ?? {}) as Json;
    entry[route.method.toLowerCase()] = operation(route, schemas);
    paths[path] = entry;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Atlas API',
      version: '0.1.0',
      description:
        'A thin HTTP layer over the Atlas core operations. Every route but /health needs `Authorization: Bearer <device token>`. The desktop marks a request it makes for an agent with `X-Atlas-Agent: <name>`; that request then acts as `agent:<name>` and sees only what privacy opens to agents. Every change records the device whose token made it, apart from the actor; no request can name a device. Errors are `{ "error": { "code", "message" } }`.',
    },
    security: [{ deviceToken: [] }],
    paths,
    components: {
      securitySchemes: { deviceToken: { type: 'http', scheme: 'bearer' } },
      parameters: { AgentHeader: AGENT_HEADER_PARAMETER },
      responses: {
        Error: {
          description: 'A refused or failed request.',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
        },
      },
      schemas,
    },
  };
}
