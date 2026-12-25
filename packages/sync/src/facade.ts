import { RuleError, idSchema, type AtlasDb, type Viewer } from '@atlas/core/browser';
import { z } from 'zod';
import { SyncClientError, type ChangeNotice, type SyncClient, type SyncState } from './client.js';
import { HostCallError, hostCallResults, hostCallSchemas, type FacadeErrorBody, type FacadeOutbound, type FacadeState, type HostCallName } from './facade-client.js';
import { runRead } from './reads.js';
import { systemClock } from './timers.js';

// The screens' side, and the messages both sides share, are in `facade-client.ts` (the `@atlas/sync/client` entry).
export {
  FacadeClient,
  FacadeError,
  HostCallError,
  hostCallSchemas,
  type HostAgentTools,
  type HostCallInput,
  type HostCallName,
  type HostCallResult,
  type HostConnection,
  type FacadeChannel,
  type FacadeErrorBody,
  type FacadeEvent,
  type FacadeOutbound,
  type FacadeReply,
  type FacadeRunOptions,
  type FacadeState,
} from './facade-client.js';

/**
 * The screens reach the local copy through this, asynchronously, in both
 * apps: over localhost to the Linux sidecar and by `postMessage` to the
 * Android Worker. It is defined once here as plain serialisable messages;
 * the host carries them however it can and builds no other API.
 *
 * Screen to copy: a request with an `id`, answered by one reply with the
 * same `id`. Copy to screen: replies, and events (the sync state, and change
 * notices) whenever they happen.
 */

// ---------------------------------------------------------------- messages

const requestId = z.number().int().min(0);

export const facadeRequestSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('run'),
      id: requestId,
      name: z.string().min(1),
      // Optional: an input of `undefined` does not survive being copied as JSON.
      input: z.unknown().optional(),
      batchId: z.string().min(1).optional(),
      /**
       * The caller's id for the operation, so a request sent twice runs
       * once. For the user's screens only: an agent host refuses a request
       * that carries one (`invalid_request`), since an id an agent chose
       * could be one that is already another writer's.
       */
      opId: idSchema.optional(),
    })
    .strict(),
  z.object({ kind: z.literal('read'), id: requestId, name: z.string().min(1), input: z.unknown().optional() }).strict(),
  z.object({ kind: z.literal('state'), id: requestId }).strict(),
  /** Lets operations held under `conflict_id` be sent again. The user's screens only. */
  z.object({ kind: z.literal('retryHeld'), id: requestId }).strict(),
  /** A question for the host of the copy, not the copy (`facade-client.ts`, "host calls"). The user's screens only. */
  z.object({ kind: z.literal('host'), id: requestId, name: z.string().min(1), input: z.unknown().optional() }).strict(),
]);
export type FacadeRequest = z.infer<typeof facadeRequestSchema>;

// ------------------------------------------------------------ the copy side

export interface FacadeHostOptions {
  readonly engine: SyncClient;
  readonly db: AtlasDb;
  /**
   * Who the screens on the other side are, fixed by the host: `user` for
   * the app's own screens, `agent` for an agent's tools. No request can
   * change it.
   */
  readonly viewer: Viewer;
  /** For `viewer: 'agent'`: the agent's name. Every `run` is then made for this agent. */
  readonly agent?: string;
  /** Sends one message to the screens. */
  readonly post: (message: FacadeOutbound) => void;
  /** "Now" for reads. Defaults to the system clock; give the engine's. */
  readonly clock?: () => Date;
  /**
   * Answers the host calls (`facade-client.ts`, "host calls"): the name is
   * one of the known ones and the input has passed its schema. It returns
   * the call's result (`HostCallResult`), at once or later, or throws a
   * `HostCallError`. Left out, every host call is refused with `unsupported`.
   */
  readonly hostCalls?: (name: HostCallName, input: unknown) => unknown;
}

export interface FacadeHost {
  /** Answers one request from the screens. Anything that is not a request is answered with `invalid_request` when it has an id, and ignored otherwise. */
  handle(request: unknown): void;
  /** Stops sending events. */
  close(): void;
}

function errorBody(error: unknown): FacadeErrorBody {
  if (error instanceof RuleError) return { code: error.code, message: error.message, details: { ...error.details } };
  if (error instanceof SyncClientError || error instanceof HostCallError) return { code: error.code, message: error.message };
  return { code: 'internal', message: error instanceof Error ? error.message : String(error) };
}

export function serveFacade(options: FacadeHostOptions): FacadeHost {
  const { engine, db, viewer, post } = options;
  const clock = options.clock ?? systemClock;
  if (viewer === 'agent' && options.agent === undefined) throw new Error('An agent host must name its agent.');
  if (viewer === 'user' && options.agent !== undefined) throw new Error('A host for the user names no agent.');
  const runOptions = options.agent !== undefined ? { agent: options.agent } : {};
  const agentActor = options.agent !== undefined ? `agent:${options.agent}` : null;

  // An agent hears no more than the HTTP API would tell it: no ids of rows
  // (a change may be to something hidden from it), no failures of the
  // user's operations, and no error text, which can name them.
  const stateFor = (state: SyncState): FacadeState =>
    agentActor === null ? state : { ...state, lastError: state.lastError === null ? null : { code: state.lastError.code } };
  const noticeFor = (notice: ChangeNotice): ChangeNotice =>
    agentActor === null
      ? notice
      : {
          source: notice.source,
          changed: [],
          everything: true,
          failing: notice.failing.filter((failure) => engine.actorOf(failure.opId) === agentActor),
          answered: [],
          fastPath: false,
        };

  const stopState = engine.subscribe((state) => post({ kind: 'state', state: stateFor(state) }));
  const stopChange = engine.onChange((notice) => {
    // When the other devices were last heard from is the user's, and nothing an agent reads changed.
    if (agentActor !== null && notice.lastSeen === true) return;
    post({ kind: 'change', notice: noticeFor(notice) });
  });

  /** What became of recent runs by the caller's operation id, so a repeat gets the same answer. Not `internal`: the change may only have met a full disk, so a repeat runs. */
  const outcomes = new Map<string, { ok: true; value: unknown } | { ok: false; error: FacadeErrorBody }>();
  const OUTCOMES_KEPT = 500;

  const settle = (work: () => unknown): { ok: true; value: unknown } | { ok: false; error: FacadeErrorBody } => {
    try {
      return { ok: true, value: work() };
    } catch (error) {
      return { ok: false, error: errorBody(error) };
    }
  };
  const reply = (id: number, outcome: { ok: true; value: unknown } | { ok: false; error: FacadeErrorBody }): void => {
    post(outcome.ok ? { kind: 'reply', id, ok: true, value: outcome.value } : { kind: 'reply', id, ok: false, error: outcome.error });
  };

  return {
    handle(raw: unknown): void {
      const parsed = facadeRequestSchema.safeParse(raw);
      if (!parsed.success) {
        const id = requestId.safeParse((raw as { id?: unknown } | null)?.id);
        if (id.success) {
          post({ kind: 'reply', id: id.data, ok: false, error: { code: 'invalid_request', message: parsed.error.message } });
        }
        return;
      }
      const request = parsed.data;
      switch (request.kind) {
        case 'run': {
          if (agentActor !== null && request.opId !== undefined) {
            return reply(request.id, {
              ok: false,
              error: { code: 'invalid_request', message: 'An agent does not choose an operation id. Send the request without `opId`.' },
            });
          }
          const opId = request.opId;
          const earlier = opId === undefined ? undefined : outcomes.get(opId);
          if (earlier !== undefined) return reply(request.id, earlier);
          // A repeat this host no longer remembers is refused by the engine
          // as `duplicate_operation`: the id is in the queue or the log.
          const outcome = settle(() =>
            engine.run(request.name, request.input, {
              ...runOptions,
              ...(request.batchId !== undefined ? { batchId: request.batchId } : {}),
              ...(opId !== undefined ? { opId } : {}),
            }),
          );
          if (opId !== undefined && (outcome.ok || outcome.error.code !== 'internal')) {
            outcomes.set(opId, outcome);
            if (outcomes.size > OUTCOMES_KEPT) outcomes.delete(outcomes.keys().next().value ?? opId);
          }
          return reply(request.id, outcome);
        }
        case 'read':
          return reply(
            request.id,
            settle(() => runRead({ db, viewer, now: clock(), ...(agentActor !== null ? { actor: agentActor } : {}) }, request.name, request.input)),
          );
        case 'state':
          return reply(request.id, settle(() => stateFor(engine.getState())));
        case 'retryHeld':
          if (agentActor !== null) {
            return reply(request.id, { ok: false, error: { code: 'forbidden', message: 'Only the user can send held changes again.' } });
          }
          return reply(request.id, settle(() => ({ released: engine.retryHeld() })));
        case 'host': {
          const { id, name } = request;
          if (agentActor !== null) {
            return reply(id, { ok: false, error: { code: 'forbidden', message: 'Only the user asks the host of this copy.' } });
          }
          const call = options.hostCalls;
          if (call === undefined) {
            return reply(id, { ok: false, error: { code: 'unsupported', message: 'This copy\'s host holds no connection settings.' } });
          }
          if (!Object.hasOwn(hostCallSchemas, name)) {
            return reply(id, { ok: false, error: { code: 'invalid_request', message: 'There is no such host call.' } });
          }
          const known = name as HostCallName;
          const input = hostCallSchemas[known].safeParse(request.input);
          // The input may hold a token: the refusal says that it is wrong, never what it was.
          if (!input.success) return reply(id, { ok: false, error: { code: 'invalid_input', message: 'That is not what this host call takes.' } });
          // The answer is cut down to the call's own fields, whatever the host returned.
          void Promise.resolve()
            .then(() => call(known, input.data))
            .then(
              (value) => reply(id, settle(() => hostCallResults[known].parse(value))),
              (error: unknown) => reply(id, { ok: false, error: errorBody(error) }),
            );
          return;
        }
      }
    },
    close(): void {
      stopState();
      stopChange();
    },
  };
}

