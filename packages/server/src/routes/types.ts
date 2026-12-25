import type { AtlasDb, Device, OperationContext, ReadOptions, Viewer, VisibilityRefs } from '@atlas/core';
import type { z } from 'zod';

/**
 * A route is data: where it is, which core function it calls, the core
 * schema its input must pass, and the ids in that input that privacy has to
 * be checked for. The app turns the list into Fastify routes and into the
 * OpenAPI document, so the two cannot drift apart.
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** What a handler gets besides its input. */
export interface RouteContext {
  readonly db: AtlasDb;
  /**
   * For operations: the actor (`user`, or `agent:<name>` when the desktop
   * marked the request with `X-Atlas-Agent`), the device id from the token,
   * the viewer, and the batch the request joined, if any.
   */
  readonly ctx: OperationContext;
  /** For reads: the viewer in effect. */
  readonly read: ReadOptions;
  /** The device whose token the request carries. Its own fields never grant anything. */
  readonly device: Device;
  /** `user`, or `agent` when the request is marked as an agent's. */
  readonly viewer: Viewer;
}

/** How a query string value is turned into the type the schema expects. */
export type QueryKind = 'string' | 'int' | 'bool';
/** A query parameter: its kind, and the input key it fills when that differs from its name. */
export type QueryParam = QueryKind | { readonly kind: QueryKind; readonly as: string };

export type Input = Readonly<Record<string, unknown>>;

export interface RouteDef {
  readonly method: HttpMethod;
  /** Fastify style, for example `/nodes/:id/window`. */
  readonly path: string;
  /** The resource the route belongs to; the tag in the OpenAPI document. */
  readonly group: string;
  readonly summary: string;
  /** The name of the core function the handler calls. */
  readonly op: string;
  /** The schema the assembled input must pass. Omitted when there is no input. */
  readonly input?: z.ZodType;
  /** Path parameter name to input key, for example `{ id: 'nodeId' }`. */
  readonly params?: Readonly<Record<string, string>>;
  /** Query string parameters that fill the input. */
  readonly query?: Readonly<Record<string, QueryParam>>;
  /** The ids in the input that an agent must be allowed to see. */
  readonly refs?: (input: Input) => VisibilityRefs;
  /** Refused for a request made for an agent, whatever it may read. */
  readonly userOnly?: boolean;
  readonly run: (context: RouteContext, input: never) => unknown;
}

interface RouteSpec<S extends z.ZodType> extends Omit<RouteDef, 'input' | 'run' | 'method' | 'path'> {
  readonly input: S;
  readonly run: (context: RouteContext, input: z.output<S>) => unknown;
}

type Bare = Omit<RouteDef, 'input' | 'run' | 'method' | 'path' | 'params' | 'query' | 'refs'> & {
  readonly run: (context: RouteContext) => unknown;
};

/** A route whose input is checked against a schema before the handler runs. */
export function route<S extends z.ZodType>(method: HttpMethod, path: string, spec: RouteSpec<S>): RouteDef {
  return { method, path, ...spec };
}

/** A route with no input at all. */
export function bare(method: HttpMethod, path: string, spec: Bare): RouteDef {
  return { method, path, ...spec };
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string');
  return [];
}

type RefKeys = { readonly [K in keyof VisibilityRefs]?: readonly string[] };

/** Builds a `refs` function from the input keys that hold each kind of id. */
export function refs(keys: RefKeys): (input: Input) => VisibilityRefs {
  return (input) => {
    const out: { -readonly [K in keyof VisibilityRefs]: string[] } = {};
    for (const [kind, names] of Object.entries(keys) as [keyof VisibilityRefs, readonly string[]][]) {
      out[kind] = names.flatMap((name) => strings(input[name]));
    }
    return out;
  };
}
