import { addAlias } from './aliases.js';
import { captureThought, resolveAsSame } from './capture.js';
import { addDays } from './dates.js';
import { RuleError } from './errors.js';
import { openDatabase } from './db.js';
import { listEvents, startBatch, type AtlasDb } from './events.js';
import { ulid } from './ids.js';
import { promoteTopic } from './levels.js';
import { addLink, linkRelated } from './links.js';
import { addToDoNext, createList } from './lists.js';
import { addStep } from './made-before.js';
import { createPeriod, setDeadline, setWindow } from './time.js';
import { createArea, createItem, createTopic, editNode, renameNode, trashNode } from './tree.js';
import type { ItemType, OperationContext } from './types.js';

/** For other packages' tests: what an earlier version of Atlas made, which nothing makes any more. */
export { addAttachment, addStep, asMadeBefore } from './made-before.js';

/**
 * A small made-up dataset for tests: a person who helps run a
 * puppet theater, keeps a rowing boat, and looks after a house and a
 * cookbook. Nobody and nothing here is real.
 */

/** The instant the fixture is built at: a Saturday during the summer tour. */
export const FIXTURE_NOW = new Date('2025-07-19T15:00:00.000Z');
export const FIXTURE_TODAY = '2025-07-19';

export interface Fixture {
  readonly db: AtlasDb;
  /** A context at `FIXTURE_NOW`, acting as the user from no device. */
  readonly ctx: OperationContext;
  /** A context at another instant, same actor. */
  at(iso: string): OperationContext;
  readonly areas: Record<'theater' | 'boat' | 'house' | 'cookbook', string>;
  readonly topics: Record<
    'workbench' | 'stagecraft' | 'boatUpkeep' | 'boatChandlery' | 'houseJobs' | 'untriedRecipes' | 'stageBuild' | 'performances',
    string
  >;
  readonly items: Record<
    | 'mendMarionette'
    | 'readCues'
    | 'prompterNotes'
    | 'refreshVarnish'
    | 'fenderRopes'
    | 'plumber'
    | 'watering'
    | 'walnutLoaf'
    | 'hangCurtain'
    | 'lampfest',
    string
  >;
  readonly periods: Record<'summerTour' | 'autumn', string>;
}

/** A well-formed id that names nothing, for tests of what is missing. */
export const UNKNOWN_ID = '01ZZZZZZZZZZZZZZZZZZZZZZZZ';

/** The zone tests run in, so the machine's own zone never decides "today" in a test. */
export const FIXTURE_TIME_ZONE = 'UTC';

/** A fresh in-memory database with only the seed rows. */
export function createTestDatabase(now: Date = FIXTURE_NOW, timeZone: string = FIXTURE_TIME_ZONE): AtlasDb {
  return openDatabase(':memory:', { now, timeZone });
}

/** Builds the fixture through the same operations the apps use. */
export function buildFixture(db: AtlasDb = createTestDatabase()): Fixture {
  const ctx: OperationContext = { actor: 'user', now: FIXTURE_NOW };
  const area = (title: string, areaKind: 'role' | 'asset' | 'area' | 'reference', areaState: 'current' | 'reference' = 'current'): string =>
    createArea(db, ctx, { title, areaKind, areaState }).id;
  const topic = (areaId: string, title: string, extra: { isProject?: boolean; defaultType?: ItemType } = {}): string =>
    createTopic(db, ctx, { areaId, title, ...extra }).id;
  const item = (topicId: string, title: string, itemType?: ItemType, fields?: Record<string, unknown>): string =>
    createItem(db, ctx, { topicId, title, ...(itemType ? { itemType } : {}), ...(fields ? { fields } : {}) }).id;

  const areas = {
    theater: area('Puppet theater', 'role'),
    boat: area('Boat', 'asset'),
    house: area('House', 'area'),
    cookbook: area('Cookbook', 'reference', 'reference'),
  };
  const topics = {
    workbench: topic(areas.theater, 'On the workbench', { defaultType: 'task' }),
    stagecraft: topic(areas.theater, 'Stagecraft', { defaultType: 'fact' }),
    stageBuild: topic(areas.theater, 'Folding stage build', { isProject: true }),
    performances: topic(areas.theater, 'Performances', { defaultType: 'date' }),
    boatUpkeep: topic(areas.boat, 'Upkeep', { defaultType: 'task' }),
    boatChandlery: topic(areas.boat, 'Chandlery', { defaultType: 'task' }),
    houseJobs: topic(areas.house, 'Around the house', { defaultType: 'task' }),
    untriedRecipes: topic(areas.cookbook, 'Untried recipes', { defaultType: 'idea' }),
  };
  const items = {
    mendMarionette: item(topics.workbench, 'Mend the marionette for Lampfest'),
    readCues: item(topics.workbench, 'Read the Sea Witch cue list'),
    prompterNotes: item(topics.stagecraft, "Prompter's notes on tangled strings"),
    hangCurtain: item(topics.stageBuild, 'Hang the new curtain'),
    refreshVarnish: item(topics.boatUpkeep, 'Varnish refresh'),
    fenderRopes: item(topics.boatChandlery, 'Fender ropes'),
    plumber: item(topics.houseJobs, 'Book the plumber'),
    watering: item(topics.houseJobs, 'Watering', 'routine'),
    walnutLoaf: item(topics.untriedRecipes, 'Bake the walnut loaf'),
    lampfest: item(topics.performances, 'Lampfest', 'date', { date: '2025-09-20' }),
  };
  const periods = {
    summerTour: createPeriod(db, ctx, { title: 'Summer tour 2025', startDate: '2025-07-14', endDate: '2025-08-10' }).id,
    autumn: createPeriod(db, ctx, { title: 'Autumn 2025', startDate: '2025-08-11', endDate: '2025-12-07' }).id,
  };
  addAlias(db, ctx, { term: 'mn', expansion: 'marionette' });
  addAlias(db, ctx, { term: 'sw', expansion: 'sea witch' });

  return {
    db,
    ctx,
    at: (iso) => ({ actor: 'user', now: new Date(iso) }),
    areas,
    topics,
    items,
    periods,
  };
}

/** What `buildHiddenWorld` hid from agents, and what it left visible around it. */
export interface HiddenWorld {
  /** Every hidden title, text, step, link, and batch summary contains this. */
  readonly marker: string;
  /** The month every hidden date falls in; no visible date does. */
  readonly hiddenMonth: string;
  /** Ids of everything hidden, of every kind. */
  readonly hidden: {
    readonly areas: readonly string[];
    readonly topics: readonly string[];
    readonly items: readonly string[];
    readonly thoughts: readonly string[];
    readonly steps: readonly string[];
    readonly links: readonly string[];
    readonly lists: readonly string[];
    readonly batches: readonly string[];
    readonly ops: readonly string[];
  };
  /** Ids an agent can see, to read next to the hidden ones. */
  readonly visible: {
    readonly areas: readonly string[];
    readonly topics: readonly string[];
    readonly items: readonly string[];
    readonly thoughts: readonly string[];
    readonly lists: readonly string[];
    readonly batches: readonly string[];
  };
  /** Visible items whose relative windows count back from hidden anchors: future, already ended, and open now. */
  readonly anchored: { readonly future: string; readonly ended: string; readonly open: string };
  /** A visible area made by promoting a topic out of the hidden Boat area, so its stored fields name Boat. */
  readonly promoted: string;
}

/**
 * Adds to the fixture hidden things of every kind an agent could learn of:
 * a private area, a private topic in an open area, a private item in an open
 * topic, private and filed thoughts, steps, links both ways, rule and manual
 * lists, Do next, batches, trash, dates that anchor visible windows, stored
 * ids in a visible node's fields, and an old event with the retired `local`
 * privacy. Everything hidden carries `marker`. `today` is the day reads count from.
 */
export function buildHiddenWorld(f: Fixture, today: string): HiddenWorld {
  const { db, ctx } = f;
  const marker = 'ZQXHIDDEN';
  const hiddenMonth = '2028-07';
  const named = (text: string): string => `${marker} ${text}`;

  // A topic promoted out of Boat while Boat is open: the new area remembers Boat's id.
  const spare = createTopic(db, ctx, { areaId: f.areas.boat, title: 'Spare parts' }).id;
  const promoted = promoteTopic(db, ctx, { topicId: spare }).area.id;

  for (const [id, title] of [
    [f.areas.boat, 'Boat'],
    [f.topics.boatUpkeep, 'Upkeep'],
    [f.topics.boatChandlery, 'Chandlery'],
    [f.items.refreshVarnish, 'Varnish refresh'],
    [f.items.fenderRopes, 'Fender ropes'],
  ] as const) {
    renameNode(db, ctx, { nodeId: id, title: named(title) });
  }
  editNode(db, ctx, { nodeId: f.areas.boat, privacy: 'none' });
  const results = createTopic(db, ctx, { areaId: f.areas.house, title: named('Papers'), privacy: 'none' }).id;
  const surveyReport = createItem(db, ctx, { topicId: results, title: named('Survey report') }).id;
  const valuation = createItem(db, ctx, { topicId: f.topics.houseJobs, title: named('Valuation visit'), privacy: 'none' }).id;
  const trashed = createItem(db, ctx, { topicId: f.topics.boatUpkeep, title: named('Trashed') }).id;
  trashNode(db, ctx, { nodeId: trashed });

  // Hidden anchors under visible windows.
  setDeadline(db, ctx, { nodeId: f.items.refreshVarnish, deadline: `${hiddenMonth}-19` });
  setWindow(db, ctx, { nodeId: f.items.plumber, window: { kind: 'relative', nodeId: f.items.refreshVarnish, days: 3 } });
  setDeadline(db, ctx, { nodeId: surveyReport, deadline: addDays(today, -1) });
  const ended = createItem(db, ctx, { topicId: f.topics.workbench, title: 'Renew the stall permit' }).id;
  setWindow(db, ctx, { nodeId: ended, window: { kind: 'relative', nodeId: surveyReport, days: 4 } });
  setDeadline(db, ctx, { nodeId: valuation, deadline: addDays(today, 5) });
  const open = createItem(db, ctx, { topicId: f.topics.workbench, title: 'Pack the spare lamps' }).id;
  setWindow(db, ctx, { nodeId: open, window: { kind: 'relative', nodeId: valuation, days: 10 } });

  const secret = captureThought(db, ctx, { text: named('secret thought'), privacy: 'none' }).thought.id;
  const filed = captureThought(db, ctx, { text: named('filed note') }).thought.id;
  resolveAsSame(db, ctx, { thoughtId: filed, nodeId: f.items.refreshVarnish });
  const plain = captureThought(db, ctx, { text: 'buy stamps' }).thought.id;

  const step = addStep(db, ctx, { itemId: f.items.refreshVarnish, title: named('buy a brush') }).id;
  const url = addLink(db, ctx, { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: `https://${marker.toLowerCase()}.example.test` }).id;
  const related = linkRelated(db, ctx, { nodeId: f.items.plumber, otherId: f.items.refreshVarnish }).map((link) => link.id);

  const lists = [
    createList(db, ctx, { title: named('boat list'), kind: 'rule', rule: { areaId: f.areas.boat } }).id,
    createList(db, ctx, { title: named('papers list'), kind: 'rule', rule: { topicId: results } }).id,
    createList(db, ctx, { title: named('linked list'), kind: 'rule', rule: { linkedTo: f.items.refreshVarnish } }).id,
  ];
  const errands = createList(db, ctx, { title: 'Errands', nodeIds: [f.items.plumber, f.items.refreshVarnish, valuation] }).id;
  addToDoNext(db, ctx, { nodeId: f.items.refreshVarnish });

  // One batch touches only hidden things, one mixes hidden and visible, one is all visible.
  const hiddenBatch = startBatch(db, ctx.actor, named('hidden batch')).id;
  renameNode(db, { ...ctx, batchId: hiddenBatch }, { nodeId: f.items.fenderRopes, title: named('Fenders') });
  const mixedBatch = startBatch(db, ctx.actor, named('mixed batch')).id;
  renameNode(db, { ...ctx, batchId: mixedBatch }, { nodeId: f.items.watering, title: 'Do the watering' });
  renameNode(db, { ...ctx, batchId: mixedBatch }, { nodeId: f.items.fenderRopes, title: named('Fender ropes') });
  const visibleBatch = startBatch(db, ctx.actor, 'Tidy the reading').id;
  renameNode(db, { ...ctx, batchId: visibleBatch }, { nodeId: f.items.readCues, title: 'Read the Sea Witch cues' });
  const ops = [...listEvents(db, { batchId: hiddenBatch }), ...listEvents(db, { batchId: mixedBatch })].map((event) => event.opId);

  // An event written before `local` was retired, about a node the agent can see.
  db.prepare(
    `INSERT INTO events (id, at, actor, op_id, op, entity, entity_id, before, after)
     VALUES (:id, :at, 'user', :op_id, 'node.edit', 'nodes', :entity_id, NULL, :after)`,
  ).run({
    id: ulid(),
    at: FIXTURE_NOW.toISOString(),
    op_id: ulid(),
    entity_id: f.items.walnutLoaf,
    after: JSON.stringify({ id: f.items.walnutLoaf, title: named('legacy title'), privacy: 'local' }),
  });

  return {
    marker,
    hiddenMonth,
    hidden: {
      areas: [f.areas.boat],
      topics: [f.topics.boatUpkeep, f.topics.boatChandlery, results],
      items: [f.items.refreshVarnish, f.items.fenderRopes, surveyReport, valuation, trashed],
      thoughts: [secret, filed],
      steps: [step],
      links: [url, ...related],
      lists,
      batches: [hiddenBatch, mixedBatch],
      ops: [...new Set(ops)],
    },
    visible: {
      areas: [f.areas.house, f.areas.theater, promoted],
      topics: [f.topics.houseJobs, f.topics.workbench],
      items: [f.items.plumber, f.items.watering, ended, open],
      thoughts: [plain],
      lists: [errands],
      batches: [visibleBatch],
    },
    anchored: { future: f.items.plumber, ended, open },
    promoted,
  };
}

/**
 * Runs `fn` and returns the code of the RuleError it throws, or null when
 * it does not throw. Any other error is rethrown.
 */
export function ruleCode(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    if (error instanceof RuleError) return error.code;
    throw error;
  }
}
