import { getRow, insertRow, deleteRow, logRowAsIs, mutate, parseInput, purgeFreedText, recordEvent, selectRow, selectRows, toEvent, updateRow, EVENT_COLUMNS, PRIMARY_KEYS, type AtlasDb, type TableName, type Tx } from '../events.js';
import {
  ERASED_NOTICE,
  KEPT_NOTICE,
  SCRUBBED_MARK,
  SCRUB_RECORD,
  columnsHolding,
  eraseForOperation,
  erasedNote,
  forgetKeptInputs,
  readScrubRecord,
  scrubText,
  scrubThoughtInputSchema,
  thoughtsWithNotesAbout,
  type ScrubTargetKind,
} from '../scrub.js';
import { statement } from '../statements.js';
import { unseenEvents } from '../sync-seen.js';
import type { OperationContext, Row } from '../types.js';

/**
 * A scrub whose wording this server never had (docs/restore.md).
 *
 * A device that scrubs a thought while it cannot reach the server erases the
 * text from its own copy of the record at once. When that device then gives
 * its record to a restored server, the thought comes back already masked, and
 * the scrub, still in the device's queue, arrives after it. The server cannot
 * tell which part of a chosen place was the text. The rule is the one
 * `scrubThought` has for a thought that went with the trash: the device
 * checked each place against the text when it was chosen, so each is erased
 * whole, with its history, and a private Inbox thought says so.
 */

const UNREAD = 'restore_unread';

function unread(db: AtlasDb): string[] {
  const value = selectRow(db, `SELECT value FROM sync_state WHERE key = :key`, { key: UNREAD })?.['value'];
  return typeof value === 'string' ? (JSON.parse(value) as string[]) : [];
}

/** Notes thoughts that a device's record brought back with their text already masked. */
export function noteUnread(db: AtlasDb, thoughtIds: readonly string[]): void {
  const known = unread(db);
  const all = [...new Set([...known, ...thoughtIds])];
  if (all.length === known.length) return;
  statement(db, `INSERT OR REPLACE INTO sync_state (key, value) VALUES (:key, :value)`).run({ key: UNREAD, value: JSON.stringify(all) });
}

const parse = (value: unknown): Row | null => (typeof value === 'string' ? (JSON.parse(value) as Row) : null);
const sameThing = (table: string): string[] => (table === 'nodes' || table === 'steps' ? ['nodes', 'steps'] : [table]);

/** What a column holds once all of it is erased, or null when it holds an id and no typed text (a link to a node or a person). */
function wholeMark(table: string, column: string, row: Row): string | null {
  if (table === 'links' && column === 'to_ref') return row['to_kind'] === 'node' || row['to_kind'] === 'person' ? null : `${SCRUBBED_MARK} ${String(row['id'])}`;
  return column === 'fields' ? '{}' : SCRUBBED_MARK;
}

function historyOf(db: AtlasDb, table: string, entityId: string, more = '', params: Record<string, string | number> = {}): Row[] {
  return sameThing(table).flatMap((entity) =>
    selectRows(db, `SELECT e.before, e.after FROM events e WHERE e.entity = :entity AND e.entity_id = :id ${more}`, { entity, id: entityId, ...params }),
  );
}

/** Whether another device wrote this column after what the scrubbing device had seen. */
function changedUnseen(tx: Tx, table: string, entityId: string, column: string): boolean {
  const unseen = unseenEvents(tx.db, { base: tx.baseSeq ?? 0, deviceId: tx.deviceId });
  return historyOf(tx.db, table, entityId, `AND ${unseen.sql}`, unseen.params).some((event) => {
    const [before, after] = [parse(event['before']), parse(event['after'])];
    return after !== null && (before === null || before[column] !== after[column]);
  });
}

/** The nodes and steps under any of these, the ids themselves included. */
function under(db: AtlasDb, ids: readonly string[]): string[] {
  return selectRows(
    db,
    `WITH RECURSIVE below(id) AS (SELECT value FROM json_each(:ids) UNION SELECT n.id FROM nodes n JOIN below b ON n.parent_id = b.id)
     SELECT id FROM below UNION SELECT s.id FROM steps s JOIN below b ON s.item_id = b.id`,
    { ids: JSON.stringify(ids) },
  ).map((row) => String(row['id']));
}

/**
 * Runs a device's `scrubThought` when the thought came back in a restore
 * with its text already masked and places were chosen with it. Returns null
 * for every other operation, which is then run as usual. A place that
 * another device changed unseen keeps what it holds now, and a note says so,
 * as in `scrubThought`.
 */
export function scrubUncompared(db: AtlasDb, ctx: OperationContext, name: string, input: unknown): { readonly outcome: 'applied'; readonly code?: undefined } | null {
  if (name !== 'scrubThought' || ctx.actor !== 'user' || (ctx.viewer ?? 'user') !== 'user' || ctx.deviceId === undefined || ctx.baseSeq === undefined) return null;
  const { thoughtId, also } = parseInput(scrubThoughtInputSchema, input);
  if (also.length === 0 || !unread(db).includes(thoughtId) || getRow(db, 'thoughts', { id: thoughtId }) === undefined) return null;

  mutate(db, ctx, 'thought.scrub', (tx) => {
    const cameMasked = new Set(unread(tx.db));
    // Each row is written once, so the rewrite of the log finds one event of this scrub for it.
    const writes = new Map<string, { table: TableName; row: Row; patch: Row }>();
    const change = (table: TableName, entityId: string, row: Row, patch: Row): void => {
      const known = writes.get(`${table} ${entityId}`);
      if (known === undefined) writes.set(`${table} ${entityId}`, { table, row, patch });
      else Object.assign(known.patch, patch);
    };
    const thought = getRow(tx.db, 'thoughts', { id: thoughtId }) as Row;
    change('thoughts', thoughtId, thought, thought['note'] === null ? { text: SCRUBBED_MARK } : { text: SCRUBBED_MARK, note: SCRUBBED_MARK });

    const recorded = new Map<string, { kind: ScrubTargetKind; entityId: string }>();
    const record = (kind: ScrubTargetKind, entityId: string): void => void recorded.set(`${kind} ${entityId}`, { kind, entityId });
    const erased = new Set<string>();
    const kept = new Set<string>();
    /** What the erased places held: the only wordings there are to look for in copies of them. */
    const held: string[] = [];
    const titles: string[] = [];
    const nodes: string[] = [];
    for (const target of also) {
      const entityId = 'listId' in target ? `${target.listId}|${target.nodeId}` : target.id;
      if (recorded.has(`${target.kind} ${entityId}`)) continue;
      if (target.kind === 'alias') {
        const first = selectRow(tx.db, `SELECT ${EVENT_COLUMNS} FROM events e WHERE e.id = :id AND e.entity = 'aliases'`, { id: entityId });
        if (first === undefined) continue;
        const { before, after } = toEvent(first);
        const row = after ?? before;
        const key = { term: row?.['term'] ?? null, expansion: row?.['expansion'] ?? null };
        if (getRow(tx.db, 'aliases', key)) deleteRow(tx, 'aliases', key);
        record('alias', entityId);
        continue;
      }
      // The scrub record's own reading of a kind says which table and column it is.
      const place = readScrubRecord({ thought_id: thoughtId, targets: JSON.stringify([{ kind: target.kind, entityId }]), notes: '[]' }).rows[1];
      const column = place?.columns[0];
      if (place === undefined || column === undefined || (place.table === 'thoughts' && entityId === thoughtId)) continue;
      const { table } = place;
      const parts = entityId.split('|');
      const row = getRow(tx.db, table, Object.fromEntries(PRIMARY_KEYS[table].map((name, i) => [name, parts[i] ?? null])));
      if (row === undefined && historyOf(tx.db, table, entityId).length === 0) continue;
      record(target.kind, entityId);
      if (table === 'nodes' || table === 'steps') {
        nodes.push(entityId);
        if (column === 'title') titles.push(entityId);
      }
      if (row === undefined) continue;
      if (changedUnseen(tx, table, entityId, column)) {
        change(table, entityId, row, {});
        kept.add(entityId);
        continue;
      }
      const value = row[column];
      const mark = wholeMark(table, column, row);
      const erases = mark !== null && typeof value === 'string' && value !== mark;
      change(table, entityId, row, erases ? { [column]: mark } : {});
      if (erases && value.trim() !== '') {
        erased.add(entityId);
        held.push(value);
      }
    }

    const notes = thoughtsWithNotesAbout(tx.db, under(tx.db, titles), [thoughtId]);
    for (const id of notes) {
      const row = getRow(tx.db, 'thoughts', { id });
      if (row) change('thoughts', id, row, typeof row['note'] === 'string' ? { note: erasedNote(row['note']) } : {});
    }
    // Text aimed at an erased place that went to the Inbox instead is a copy of what was typed there.
    for (const id of thoughtsWithNotesAbout(tx.db, under(tx.db, nodes), [thoughtId])) {
      const row = getRow(tx.db, 'thoughts', { id });
      if (!row || recorded.has(`thought_text ${id}`) || row['text'] === ERASED_NOTICE.text || row['text'] === KEPT_NOTICE.text) continue;
      const copies = held.filter((text) => columnsHolding('thoughts', { text: row['text'] ?? null }, text).length > 0);
      if (!cameMasked.has(id) && copies.length === 0) continue;
      change('thoughts', id, row, { text: cameMasked.has(id) ? SCRUBBED_MARK : copies.reduce(scrubText, String(row['text'])) });
      record('thought_text', id);
    }

    for (const { table, row, patch } of writes.values()) {
      const key = Object.fromEntries(PRIMARY_KEYS[table].map((column) => [column, row[column] ?? null]));
      if (Object.keys(patch).some((column) => patch[column] !== row[column])) updateRow(tx, table, key, patch);
      else logRowAsIs(tx, table, key);
    }
    const tell = (notice: { readonly text: string; readonly note: string }, about: string): void =>
      void insertRow(tx, 'thoughts', { id: tx.newId(), text: notice.text, captured_at: tx.now, source: 'app', status: 'inbox', privacy: 'none', note: notice.note, note_about: about });
    for (const about of kept) tell(KEPT_NOTICE, about);
    for (const about of erased) tell({ text: ERASED_NOTICE.text, note: `${ERASED_NOTICE.note}\n${RESTORED_LINE}` }, about);

    const places = [...recorded.values()];
    // Last, so the rewrite covers every event above.
    recordEvent(tx, SCRUB_RECORD, thoughtId, null, { thought_id: thoughtId, targets: JSON.stringify(places), notes: JSON.stringify(notes) });
    const { rows } = readScrubRecord({ thought_id: thoughtId, targets: JSON.stringify(places), notes: JSON.stringify(notes) });
    const chosen = places.filter((place) => place.kind !== 'alias').flatMap((place) => place.entityId.split('|'));
    forgetKeptInputs(tx.db, rows.map((row) => ({ entity: row.table, entityId: row.entityId })), [thoughtId, ...chosen], held);
    eraseForOperation(tx.db, tx.opId);
  });
  purgeFreedText(db);
  return { outcome: 'applied' };
}

/** Added to `ERASED_NOTICE`, whose own words give the other reason a place is erased whole. */
const RESTORED_LINE = 'The same is done when the server was put back from a backup and never held the wording of the thought, as here.';
