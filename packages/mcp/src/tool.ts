import { z } from 'zod';
import { AtlasError } from './atlas.js';
import { Call, type Session } from './session.js';

/**
 * A tool: a name, a short description written for an agent, a zod input
 * schema, and an async function of one call. `mcp.ts` is the only file that
 * knows about MCP.
 */
export interface ToolSpec<S extends z.ZodObject> {
  readonly name: string;
  readonly description: string;
  readonly input: S;
  /** `read` changes nothing. `write` changes data inside a batch. */
  readonly kind: 'read' | 'write';
  run(call: Call, input: z.output<S>): Promise<unknown>;
}

export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly input: z.ZodObject;
  readonly kind: 'read' | 'write';
  run(call: Call, input: unknown): Promise<unknown>;
}

export function defineTool<S extends z.ZodObject>(spec: ToolSpec<S>): Tool {
  return { ...spec, run: (call, input) => spec.run(call, input as z.output<S>) };
}

/** A failure the tool itself finds, in the same shape as the server's. */
export function fail(code: string, message: string): AtlasError {
  return new AtlasError(code, message, 0);
}

export interface ToolOutcome {
  readonly ok: boolean;
  /** A result, or `{ error: { code, message } }`. */
  readonly payload: Record<string, unknown>;
}

function label(tool: Tool, input: unknown): string {
  const record = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const said = [record['title'], record['text'], record['summary'], record['action']].find((value) => typeof value === 'string');
  const words = typeof said === 'string' ? said.trim().split('\n')[0]?.slice(0, 80) : undefined;
  return words ? `${tool.name} "${words}"` : tool.name;
}

export function errorPayload(error: unknown): Record<string, unknown> {
  if (error instanceof AtlasError) return { error: { code: error.code, message: error.message } };
  const message = error instanceof Error ? error.message : String(error);
  return { error: { code: 'internal', message: `Unexpected failure in the agent tools: ${message}` } };
}

/**
 * Runs one tool on raw arguments, validated with its schema first. Errors
 * come back as `{ error: { code, message } }` with the server's code and
 * message, so the agent can correct itself.
 */
export async function runTool(session: Session, tool: Tool, raw: unknown): Promise<ToolOutcome> {
  const parsed = tool.input.safeParse(raw ?? {});
  if (!parsed.success) {
    return { ok: false, payload: { error: { code: 'invalid_input', message: `Invalid arguments for ${tool.name}:\n${z.prettifyError(parsed.error)}` } } };
  }
  const call = new Call(session, label(tool, parsed.data));
  try {
    const result = await tool.run(call, parsed.data);
    const payload: Record<string, unknown> = typeof result === 'object' && result !== null && !Array.isArray(result) ? { ...result } : { result };
    if (call.joined !== null && !('batchId' in payload)) payload['batchId'] = call.joined.id;
    if (call.note !== null) payload['batchNote'] = call.note;
    else if (call.opened !== null && call.opened.changes > 0) {
      payload['batchNote'] = 'Opened an automatic batch. Call batch begin first to group a request under your own summary.';
    }
    return { ok: true, payload };
  } catch (error) {
    // The batch the agent had open may be gone although the change failed too.
    return { ok: false, payload: { ...errorPayload(error), ...(call.note !== null ? { batchNote: call.note } : {}) } };
  } finally {
    call.finish();
  }
}
