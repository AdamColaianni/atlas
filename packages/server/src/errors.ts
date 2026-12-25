import { RuleError, ServerClosedError, type RuleErrorCode } from '@atlas/core';

/**
 * How failures leave the server. Every error body is
 * `{ "error": { "code", "message" } }`. A broken rule from the core keeps
 * its code; anything unexpected becomes a 500 that says nothing about why.
 */

/** Codes the server adds to the core's. */
export type HttpErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'bad_host'
  | 'bad_origin'
  | 'bad_request'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'rate_limited'
  | 'no_route'
  /** 503: the server is being restored from a backup, and takes no changes until that is done. */
  | 'restoring'
  | 'internal';

export interface ErrorBody {
  readonly error: { readonly code: RuleErrorCode | HttpErrorCode; readonly message: string };
}

/** A failure the server itself raises, before or around the core. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: HttpErrorCode;

  constructor(status: number, code: HttpErrorCode, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

const RULE_STATUS: Partial<Record<RuleErrorCode, number>> = {
  invalid_input: 400,
  not_found: 404,
  private: 403,
  forbidden: 403,
};

/** A broken rule that is not bad input, missing, private, or forbidden conflicts with the current state: 409. */
export function statusForRule(code: RuleErrorCode): number {
  return RULE_STATUS[code] ?? 409;
}

function fastifyStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return null;
  const status = error.statusCode;
  return typeof status === 'number' && status >= 400 && status < 500 ? status : null;
}

/**
 * What the server says for a request the framework or Node refused. The
 * words are fixed: nothing the request held (its address, its body, its
 * content type) is ever written into an answer.
 */
const FRAMEWORK_ERRORS: Readonly<Record<number, { code: HttpErrorCode; message: string }>> = {
  408: { code: 'bad_request', message: 'The request took too long to arrive.' },
  413: { code: 'payload_too_large', message: 'The request body is too large.' },
  415: { code: 'unsupported_media_type', message: 'Send the body as application/json.' },
  431: { code: 'bad_request', message: 'The request headers are too large.' },
};
const MALFORMED = { code: 'bad_request', message: 'The request is malformed.' } as const;

/** The fixed body for a request refused with this status before any of the server's own checks ran. */
export function frameworkBody(status: number): ErrorBody {
  return { error: FRAMEWORK_ERRORS[status] ?? MALFORMED };
}

/** Headers every answer carries, the ones the framework or Node writes by themselves included. */
export const FIXED_HEADERS = { 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' } as const;

/** The status and body for anything thrown while handling a request. */
export function toResponse(error: unknown): { status: number; body: ErrorBody; unexpected: boolean } {
  if (error instanceof RuleError) {
    return { status: statusForRule(error.code), body: { error: { code: error.code, message: error.message } }, unexpected: false };
  }
  if (error instanceof ServerClosedError) {
    return { status: 503, body: { error: { code: error.code, message: error.message } }, unexpected: false };
  }
  if (error instanceof HttpError) {
    return { status: error.status, body: { error: { code: error.code, message: error.message } }, unexpected: false };
  }
  // Errors Fastify raises for a malformed request (bad JSON, body too large) carry a 4xx status.
  const status = fastifyStatus(error);
  if (status !== null && error instanceof Error) return { status, body: frameworkBody(status), unexpected: false };
  return { status: 500, body: { error: { code: 'internal', message: 'Something went wrong on the server.' } }, unexpected: true };
}
