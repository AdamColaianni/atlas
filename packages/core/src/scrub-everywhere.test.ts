import { describe, expect, test } from 'vitest';
import { addAttachment } from './attachments.js';
import { captureThought } from './capture.js';
import { selectRows, startBatch, type AtlasDb } from './events.js';
import { buildFixture } from './fixtures.js';
import { ulid } from './ids.js';
import { addLink } from './links.js';
import { addListEntry, createList } from './lists.js';
import { addAlias } from './aliases.js';
import { SCRUBBED_MARK, findScrubTargets, scrubTargetRef, scrubThought } from './scrub.js';
import { addStep } from './steps.js';
import { applyForSync } from './sync-policy.js';
import { recordSyncOp } from './sync/state.js';
import { createPeriod } from './time.js';
import { createItem, trashNode } from './tree.js';

/**
 * A scrub reaches every place typed text can sit. The test walks the schema,
 * so a new text column fails it until the column is either filled with a
 * copy of the thought here and found scrubbed, or listed below with the
 * reason it cannot hold typed text.
 */

/** A made-up secret, one word so that a shorthand term can hold it. The copies are in other letter cases than the thought. */
const SECRET = 'QvxjordBuckle7731';
const UPPER = SECRET.toUpperCase();
const LOWER = SECRET.toLowerCase();

/** Columns that hold typed text. Each gets a copy of the thought's text. */
const TYPED = [
  'thoughts.text',
  'thoughts.note',
  'nodes.title',
  'nodes.body',
  'nodes.fields',
  'steps.title',
  'links.to_ref',
  'links.label',
  'attachments.filename',
  'attachments.path',
  'list_entries.note',
  'lists.title',
  'periods.title',
  'aliases.term',
  'aliases.expansion',
  'batches.summary',
];

/** Columns that hold copies of rows and inputs: the log, and the queues of sync. They are searched like the rest afterwards. */
const COPIES = ['events.before', 'events.after', 'sync_ops.input', 'sync_pending.input', 'sync_dropped.title'];

/** Every other text column, by the reason it cannot hold typed text. */
const NOT_TYPED: Record<string, readonly string[]> = {
  'an id, or the id of another row': [
    'attachments.id',
    'attachments.thought_id',
    'attachments.node_id',
    'batches.id',
    'batches.device_id',
    'devices.id',
    'events.id',
    'events.batch_id',
    'events.op_id',
    'events.entity_id',
    'events.device_id',
    'links.id',
    'links.from_node',
    'list_entries.list_id',
    'list_entries.node_id',
    'lists.id',
    'lists.area_id',
    'lists.period_id',
    'nodes.id',
    'nodes.parent_id',
    'nodes.period_id',
    'nodes.relative_to',
    'nodes.merged_into',
    'periods.id',
    'routine_log.id',
    'routine_log.item_id',
    'steps.id',
    'steps.item_id',
    'sync_ops.op_id',
    'sync_ops.device_id',
    'sync_pending.op_id',
    'sync_pending.batch_id',
    'sync_dropped.op_id',
    'sync_dropped.target_id',
    'sync_dropped.by_device_id',
    'thoughts.id',
    'thoughts.node_id',
    'thoughts.step_id',
    'thoughts.note_about',
  ],
  'one of a fixed set of words, checked when it is written': [
    'devices.kind',
    'links.to_kind',
    'lists.kind',
    'nodes.kind',
    'nodes.area_state',
    'nodes.area_kind',
    'nodes.default_type',
    'nodes.item_type',
    'nodes.status',
    'nodes.window_kind',
    'nodes.privacy',
    'sync_ops.outcome',
    'sync_dropped.target_kind',
    'thoughts.source',
    'thoughts.status',
    'thoughts.resolution',
    'thoughts.privacy',
  ],
  'a time or a date': [
    'batches.started_at',
    'batches.undone_at',
    'devices.created_at',
    'devices.last_seen_at',
    'devices.revoked_at',
    'events.at',
    'list_entries.added_at',
    'lists.archived_at',
    'nodes.done_at',
    'nodes.window_start',
    'nodes.window_end',
    'nodes.deadline',
    'nodes.archived_at',
    'nodes.trashed_at',
    'nodes.created_at',
    'nodes.updated_at',
    'periods.start_date',
    'periods.end_date',
    'periods.archived_at',
    'routine_log.done_at',
    'steps.done_at',
    'steps.removed_at',
    'sync_ops.at',
    'sync_pending.at',
    'sync_dropped.at',
    'sync_dropped.made_at',
    'thoughts.captured_at',
  ],
  'who made the change: `user` or the name of an agent': ['batches.actor', 'events.actor', 'sync_ops.actor', 'sync_pending.actor', 'sync_dropped.actor', 'sync_dropped.by_actor'],
  'a name the code gives: an operation, a table, an error code': ['events.op', 'events.entity', 'sync_ops.code', 'sync_ops.name', 'sync_pending.name', 'sync_dropped.code', 'sync_dropped.name'],
  'the ids an operation named, as JSON, each checked as an id before it is stored': ['sync_dropped.refs'],
  'an order key the code computes': ['list_entries.position', 'nodes.position', 'steps.position'],
  'a list rule or list settings: ids, fixed words and numbers, checked when written': ['lists.rule', 'lists.settings'],
  'a device: the name given at the command line when it is added, and the hash of its token': ['devices.name', 'devices.token_hash', 'thoughts.device'],
  'a setting: a fixed key and a checked value': ['settings.key', 'settings.value', 'sync_state.key', 'sync_state.value'],
  'a file: its hash and its media type, which the app reads from the file': ['attachments.sha256', 'attachments.mime'],
  "sync's own notes on a queued operation, written by the code": ['sync_pending.erased', 'sync_pending.held'],
};

function textColumns(db: AtlasDb): string[] {
  const out: string[] = [];
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search%' ORDER BY name`)
    .all()
    .map((row) => String(row['name']));
  for (const table of tables) {
    for (const column of db.prepare(`PRAGMA table_xinfo("${table}")`).all()) {
      const type = String(column['type']).toUpperCase();
      // SQLite lets any column hold text; the schema declares the ones meant to.
      if (type === 'TEXT' || type === '' || type === 'BLOB') out.push(`${table}.${String(column['name'])}`);
    }
  }
  return out;
}

/** Every `table.column`, of every table (the search index and its own tables included), that holds the text in any letter case. */
function holding(db: AtlasDb, needle: string): string[] {
  const wanted = needle.toLowerCase();
  const hits = new Set<string>();
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all()
    .map((row) => String(row['name']));
  for (const table of tables) {
    let rows: Record<string, unknown>[];
    try {
      rows = db.prepare(`SELECT * FROM "${table}"`).all();
    } catch {
      continue;
    }
    for (const row of rows) {
      for (const [column, value] of Object.entries(row)) {
        const text = typeof value === 'string' ? value : value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : '';
        if (text.toLowerCase().includes(wanted)) hits.add(`${table}.${column}`);
      }
    }
  }
  return [...hits].sort();
}

describe('a scrub reaches every place typed text can sit', () => {
  test('every text column of the schema is either scrubbed here or cannot hold typed text', () => {
    const f = buildFixture();
    const listed = [...TYPED, ...COPIES, ...Object.values(NOT_TYPED).flat()];
    expect(listed.filter((column, index) => listed.indexOf(column) !== index)).toEqual([]);
    const columns = textColumns(f.db);
    expect(columns.filter((column) => !listed.includes(column))).toEqual([]);
    expect(listed.filter((column) => !columns.includes(column))).toEqual([]);
  });

  test('a copy in another letter case, in every such column, is offered and scrubbed, and nothing holds the text afterwards', () => {
    const f = buildFixture();
    const { db, ctx } = f;
    const thought = captureThought(db, ctx, { text: SECRET }).thought.id;
    // A copy in each place, upper or lower case, never the thought's own.
    captureThought(db, ctx, { text: UPPER });
    const item = createItem(db, ctx, { topicId: f.topics.boatUpkeep, title: UPPER, body: LOWER, fields: { code: UPPER } }).id;
    addStep(db, ctx, { itemId: item, title: LOWER });
    addLink(db, ctx, { fromNode: item, toKind: 'url', toRef: `https://example.test/${encodeURIComponent(UPPER)}`, label: LOWER });
    addLink(db, ctx, { fromNode: item, toKind: 'folder', toRef: UPPER });
    addAttachment(db, ctx, { nodeId: item, filename: `${UPPER}.pdf`, mime: 'application/pdf', sha256: 'a'.repeat(64), path: `files/${LOWER}.pdf` });
    const list = createList(db, ctx, { title: UPPER }).id;
    addListEntry(db, ctx, { listId: list, nodeId: item, note: LOWER });
    createPeriod(db, ctx, { title: UPPER, startDate: '2026-01-01', endDate: '2026-01-31' });
    addAlias(db, ctx, { term: 'qb', expansion: UPPER });
    addAlias(db, ctx, { term: LOWER, expansion: 'the code' });
    startBatch(db, { actor: 'user', summary: `Tidy ${UPPER}`, now: ctx.now ?? new Date() });
    // A note: a step typed for an item in the trash goes to the Inbox, with a note that names the item.
    const trashed = createItem(db, ctx, { topicId: f.topics.boatUpkeep, title: `Old ${LOWER}` }).id;
    trashNode(db, ctx, { nodeId: trashed });
    applyForSync(db, { actor: 'user', opId: ulid() }, 'addStep', { itemId: trashed, title: 'a step for it' });
    // An input the server kept because it could not run it.
    const device = String(selectRows(db, `SELECT id FROM devices LIMIT 1`)[0]?.['id'] ?? ulid());
    recordSyncOp(db, {
      opId: ulid(),
      deviceId: device,
      actor: 'user',
      outcome: 'dropped',
      code: 'malformed',
      at: '2024-10-01T10:00:00.000Z',
      name: 'captureThought',
      input: { text: `again ${LOWER}` },
    });

    // A device's records of dropped changes: one that names the item, and one that only holds the text in its title.
    const dropped = db.prepare(
      `INSERT INTO sync_dropped (op_id, name, code, at, made_at, actor, target_kind, target_id, title, refs)
       VALUES (:op_id, 'moveNode', 'not_found', '2024-10-01T10:00:00.000Z', '2024-10-01T09:00:00.000Z', 'user', 'node', :target, :title, :refs)`,
    );
    dropped.run({ op_id: ulid(), target: item, title: UPPER, refs: JSON.stringify({ refs: { nodes: [item] }, ids: [item] }) });
    dropped.run({ op_id: ulid(), target: f.items.plumber, title: `Old ${LOWER}`, refs: JSON.stringify({ refs: { nodes: [f.items.plumber] }, ids: [f.items.plumber] }) });
    const untouched = ulid();
    dropped.run({ op_id: untouched, target: f.items.watering, title: 'Watering', refs: JSON.stringify({ refs: { nodes: [f.items.watering] }, ids: [f.items.watering] }) });

    const before = holding(db, SECRET);
    expect(TYPED.filter((column) => !before.includes(column))).toEqual([]);
    expect(COPIES.filter((column) => column !== 'sync_pending.input' && !before.includes(column))).toEqual([]);

    const targets = findScrubTargets(db, { thoughtId: thought });
    scrubThought(db, ctx, { thoughtId: thought, also: targets.map(scrubTargetRef) });

    expect(holding(db, SECRET)).toEqual([]);
    // The records of dropped changes that named a scrubbed place or held the text are gone whole; another stays.
    expect(selectRows(db, `SELECT op_id FROM sync_dropped`)).toEqual([{ op_id: untouched }]);
    // The parts that held it say so; what was typed around it stays.
    expect(selectRows(db, `SELECT summary FROM batches WHERE summary LIKE 'Tidy %'`)).toEqual([{ summary: `Tidy ${SCRUBBED_MARK}` }]);
  });
});
