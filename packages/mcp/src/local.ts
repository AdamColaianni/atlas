import { PLACEHOLDER_DEVICE_NAME, snapshotWanted, type AtlasDb, type OperationName } from '@atlas/core/browser';
import { serveFacade, type FacadeReply, type ReadName, type SyncClient } from '@atlas/sync';
import { AtlasError, type AtlasApi, type Me, type RequestOptions } from './atlas.js';
import { isReservedAgentName } from './session.js';

/**
 * The tools' data on the desktop's own copy, with no network: the second
 * answer to `AtlasApi`, for the tools the desktop app hosts.
 *
 * Every request goes through the facade as an agent's host
 * (`serveFacade({ viewer: 'agent', agent })`), the door built for this: a
 * read is made as the agent, so privacy hides what it hides on the server;
 * a change is run by the sync engine for that agent, which applies it at
 * once and queues it, and the server records it as `agent:<name>` from this
 * desktop. The checks are core's own (`runOperation`), the ones the HTTP
 * routes make.
 *
 * `localRoutes` is the whole of what an agent can ask here. It is written out by
 * hand and holds only what the tools use, so what the server's API offers
 * beyond them (the trash, privacy, other settings) cannot be asked for at
 * all: anything not in the table is `no_route`.
 */

export interface LocalAtlasOptions {
  readonly db: AtlasDb;
  /** The engine on the copy as it is now (the sidecar makes a new one when its settings change), or null once the app is closing. */
  readonly engine: () => SyncClient | null;
}

interface LocalRoute {
  readonly method: string;
  readonly parts: readonly string[];
  readonly kind: 'read' | 'run';
  readonly name: ReadName | OperationName;
  /** Input the route itself fixes. */
  readonly fixed?: Readonly<Record<string, unknown>>;
  /** Query parameters whose input key has another name. */
  readonly renamed?: Readonly<Record<string, string>>;
}

type Extra = Pick<LocalRoute, 'fixed' | 'renamed'>;
/** `:nodeId` in a pattern is both a path parameter and the input key it fills. */
const split = (pattern: string): string[] => pattern.split('/').slice(1);
const read = (method: string, pattern: string, name: ReadName, extra: Extra = {}): LocalRoute => ({ method, parts: split(pattern), kind: 'read', name, ...extra });
const run = (method: string, pattern: string, name: OperationName, extra: Extra = {}): LocalRoute => ({ method, parts: split(pattern), kind: 'run', name, ...extra });

export const localRoutes: readonly LocalRoute[] = [
  // Reads
  read('GET', '/areas', 'listAreas'),
  read('GET', '/areas/:areaId/tree', 'getAreaTree'),
  read('GET', '/nodes/:nodeId', 'getNode'),
  read('POST', '/nodes/lookup', 'getNodes'),
  read('GET', '/inbox', 'listInbox'),
  read('POST', '/matches', 'findMatches'),
  read('GET', '/search', 'search', { renamed: { q: 'query' } }),
  read('GET', '/do-next', 'getDoNext'),
  read('GET', '/slipped', 'listSlipped'),
  read('GET', '/overdue', 'listOverdue'),
  read('GET', '/repeats', 'listRepeats'),
  read('GET', '/waiting', 'listWaiting'),
  read('GET', '/timeline', 'getTimeline'),
  read('GET', '/periods', 'listPeriods'),
  read('GET', '/lists', 'listLists'),
  read('GET', '/lists/:listId', 'getList'),
  read('GET', '/batches', 'listVisibleBatches'),
  read('GET', '/batches/:batchId', 'getBatch'),
  read('GET', '/events', 'listVisibleEvents'),
  read('GET', '/settings', 'getSettings'),
  // Thoughts
  run('POST', '/thoughts', 'captureThought'),
  run('POST', '/thoughts/:thoughtId/resolve/same', 'resolveAsSame'),
  run('POST', '/thoughts/:thoughtId/resolve/part', 'resolveAsPart'),
  run('POST', '/thoughts/:thoughtId/resolve/related', 'resolveAsRelated'),
  run('POST', '/thoughts/:thoughtId/resolve/new', 'resolveAsNew'),
  run('POST', '/thoughts/:thoughtId/archive', 'archiveThought'),
  run('POST', '/thoughts/:thoughtId/return', 'returnThoughtToInbox'),
  // The tree
  run('POST', '/areas', 'createArea'),
  run('PUT', '/areas/:areaId/state', 'setAreaState'),
  run('POST', '/areas/:areaId/demote', 'demoteArea'),
  run('POST', '/topics', 'createTopic'),
  run('PUT', '/topics/:topicId/project', 'setProject'),
  run('POST', '/topics/:topicId/promote', 'promoteTopic'),
  run('POST', '/topics/:topicId/demote', 'demoteTopic'),
  run('POST', '/items', 'createItem'),
  run('PUT', '/items/:itemId/type', 'changeItemType'),
  run('POST', '/items/:itemId/promote', 'promoteItem'),
  run('POST', '/items/:nodeId/again', 'doAgain'),
  run('POST', '/items/:itemId/routine-log', 'logRoutine'),
  run('POST', '/items/:itemId/steps', 'addStep'),
  run('POST', '/steps/:stepId/tick', 'tickStep'),
  run('DELETE', '/steps/:stepId', 'removeStep'),
  run('PATCH', '/nodes/:nodeId', 'editNode'),
  run('PUT', '/nodes/:nodeId/title', 'renameNode'),
  run('POST', '/nodes/:nodeId/move', 'moveNode'),
  run('POST', '/nodes/:nodeId/reorder', 'reorderNode'),
  run('POST', '/nodes/:loserId/merge', 'mergeNodes'),
  run('POST', '/nodes/:nodeId/archive', 'archiveNode'),
  run('POST', '/nodes/:nodeId/restore', 'restoreNode'),
  run('POST', '/nodes/:nodeId/done', 'markDone'),
  run('POST', '/nodes/:nodeId/reopen', 'reopen'),
  run('POST', '/nodes/:nodeId/waiting', 'setWaiting'),
  run('POST', '/nodes/:fromNode/links', 'addLink'),
  run('POST', '/nodes/:nodeId/related', 'linkRelated'),
  run('DELETE', '/links/:linkId', 'removeLink'),
  // Time
  run('PUT', '/nodes/:nodeId/window', 'setWindow'),
  run('DELETE', '/nodes/:nodeId/window', 'clearWindow'),
  run('PUT', '/nodes/:nodeId/deadline', 'setDeadline'),
  run('POST', '/nodes/:nodeId/slip', 'resolveSlip'),
  run('POST', '/do-next', 'addToDoNext'),
  run('DELETE', '/do-next/:nodeId', 'removeFromDoNext'),
  run('POST', '/periods', 'createPeriod'),
  run('PATCH', '/periods/:periodId', 'editPeriod'),
  run('POST', '/periods/:periodId/archive', 'archivePeriod'),
  run('POST', '/periods/:fromPeriodId/carry', 'carryPeriod'),
  // Lists
  run('POST', '/lists', 'createList'),
  run('PUT', '/lists/:listId/title', 'renameList'),
  run('POST', '/lists/:listId/archive', 'archiveList'),
  run('POST', '/lists/:listId/restore', 'restoreList'),
  run('POST', '/lists/:listId/entries', 'addListEntry'),
  run('DELETE', '/lists/:listId/entries/:nodeId', 'removeListEntry'),
  // Batches, and the one setting the tools set
  run('POST', '/batches', 'startBatch'),
  run('POST', '/batches/:batchId/undo', 'undoBatch'),
  run('PUT', '/settings/timezone', 'setSetting', { fixed: { key: 'timezone' } }),
];

/** The route and its path parameters. A fixed word goes before a parameter (`/nodes/lookup` before `/nodes/:nodeId`). */
function match(method: string, path: string): { route: LocalRoute; params: Record<string, string> } | null {
  const parts = split(path);
  const found = localRoutes.filter((route) => route.method === method && route.parts.length === parts.length && route.parts.every((part, at) => part.startsWith(':') || part === parts[at]));
  const route = found.find((candidate) => candidate.parts.every((part, at) => part === parts[at])) ?? found[0];
  if (route === undefined) return null;
  const params: Record<string, string> = {};
  for (const [at, part] of route.parts.entries()) if (part.startsWith(':')) params[part.slice(1)] = decodeURIComponent(parts[at] ?? '');
  return { route, params };
}

/** As the server would answer: a refusal by a rule fails that request alone, so it always has a status. */
const STATUS: Readonly<Record<string, number>> = { invalid_input: 400, not_found: 404, private: 403, forbidden: 403 };

/** What crosses HTTP crosses as JSON; the same here, so a tool sees the same values either way, and none of the copy's own objects. */
const asJson = (value: unknown): unknown => (value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as unknown));

export function localAtlas(options: LocalAtlasOptions): AtlasApi {
  const { db } = options;

  /** One request through an agent's facade. It answers a read and a change before `handle` returns. */
  const ask = (agent: string, request: { kind: 'read' | 'run'; name: string; input: unknown; batchId?: string }): unknown => {
    const engine = options.engine();
    if (engine === null) throw new AtlasError('unreachable', 'Atlas is closing.');
    let reply: FacadeReply | null = null;
    const host = serveFacade({
      engine,
      db,
      viewer: 'agent',
      agent,
      // The events are for screens; a tool reads again when it wants to.
      post: (message) => {
        if (message.kind === 'reply') reply = message;
      },
    });
    try {
      host.handle({ ...request, id: 0 });
    } finally {
      host.close();
    }
    const answer = reply as FacadeReply | null;
    if (answer?.ok === true) return answer.value;
    // A fault's own message can name anything (a table, a value): an agent hears that there was one, as from the server.
    if (answer === null || answer.error.code === 'internal') throw new AtlasError('internal', 'Something went wrong in the local copy.', 500);
    throw new AtlasError(answer.error.code, answer.error.message, STATUS[answer.error.code] ?? 409);
  };

  const here = (): Me => {
    const [device] = ask('agent', { kind: 'read', name: 'listDevices', input: {} }) as Me[];
    if (device === undefined) throw new AtlasError('forbidden', 'This copy does not know its device yet.', 403);
    return { id: device.id, name: device.name, kind: device.kind };
  };

  return {
    async request<T>(method: string, route: string, request: RequestOptions = {}): Promise<T> {
      // The copy answers at once. Without this a long run of changes would keep the window's own requests waiting.
      await new Promise((resolve) => setImmediate(resolve));
      const agent = request.agent;
      if (agent === undefined) throw new AtlasError('forbidden', 'The local copy answers these tools only as an agent.', 403);
      // As the server refuses it. A change queued under such a name would be dropped there.
      if (isReservedAgentName(agent)) throw new AtlasError('invalid_input', 'An agent cannot be named user or system.', 400);
      const device = here();
      // As the server refuses an agent through any other device's token.
      if (device.kind !== 'desktop') throw new AtlasError('forbidden', "Only a desktop works for an agent. This copy has another device's token.", 403);
      const found = match(method, route);
      if (found === null) throw new AtlasError('no_route', 'The agent tools have no such request.', 404);
      const { route: to, params } = found;
      // The token was replaced, and the copy has only assumed that the new one is a desktop's. The first snapshot
      // after it says what the server knows; until then a change could be one the server will not take.
      if (to.kind === 'run' && snapshotWanted(db)) {
        throw new AtlasError(
          'device_unconfirmed',
          "This desktop's device token was replaced, and the server has not confirmed the new one yet. Agents can read but not change anything until Atlas has synced once with it. Nothing was changed.",
          403,
        );
      }
      const input: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(request.query ?? {})) input[to.renamed?.[key] ?? key] = value;
      Object.assign(input, request.body, params, to.fixed);
      if (to.name === 'captureThought') {
        // The device is this one, never what a request says; until the first snapshot has told its name, none.
        delete input['device'];
        if (!device.name.startsWith(PLACEHOLDER_DEVICE_NAME)) input['device'] = device.name;
      }
      const answer = ask(agent, { kind: to.kind, name: to.name, input: asJson(input), ...(request.batch !== undefined ? { batchId: request.batch } : {}) });
      // The API answers a changed setting with every setting, and a change with nothing to say with `ok`.
      const value = to.name === 'setSetting' ? ask(agent, { kind: 'read', name: 'getSettings', input: {} }) : answer;
      return (value === undefined ? { ok: true } : asJson(value)) as T;
    },
    me: () => Promise.resolve().then(here),
  };
}
