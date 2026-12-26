import { z } from 'zod';
import { RuleError } from './errors.js';
import {
  EVENT_COLUMNS,
  PRIMARY_KEYS,
  deleteRow,
  getRow,
  insertRow,
  logRowAsIs,
  mutate,
  parseInput,
  purgeFreedText,
  recordEvent,
  selectRow,
  selectRows,
  toEvent,
  updateRow,
  withEventsUnlocked,
  type AtlasDb,
  type TableName,
  type Tx,
} from './events.js';
import { statement } from './statements.js';
import { EMPTIED_FILED_NOTE } from './sync-notes.js';
import { unseenEvents, type Seen } from './sync-seen.js';
import { idSchema, type OperationContext, type Row, type Viewer } from './types.js';

export { purgeFreedText } from './events.js';

/**
 * Scrubbing, and the rewrite of the event log that scrubbing and emptying
 * the trash share.
 *
 * The event log is append-only, with two exceptions: a
 * scrub removes a thought's text (and, where the user chooses, the places it
 * was copied to) from the row and from every copy of it in the
 * log, and emptying the trash removes the text of what it deletes from the
 * log. The events themselves stay, so history still shows that something
 * was there, what was done to it, and when.
 *
 * The rewrite is derived from the events of the scrub or empty-trash
 * operation alone (`erasuresFor`), so the server and every device run the
 * same rewrite: the server inside the operation, a device when it applies
 * the server's events (`applyServerEvents`), including a device that was
 * offline and catches up later. A scrub says what it erased in an event of
 * its own, last in the operation (entity `scrubs`, see `SCRUB_RECORD`), so
 * the rewrite never has to guess it from the rows.
 *
 * The file. Freed pages are overwritten with zeros (`PRAGMA secure_delete`,
 * set when a handle is set up), the search index removes deleted entries for
 * real (FTS5's persistent `secure-delete` option, set in migration 7) and is
 * rebuilt after a rewrite, which also drops entries left from before the
 * option was on, and the write-ahead log is truncated after the transaction
 * (`purgeFreedText`, which records a purge as owed when another connection
 * blocks it, and is tried again later). The backups the server makes before it
 * migrates are removed with it when they still hold the text (`backups.ts`).
 * A copy made by anything else holds the text for as long as it is kept.
 */

/** What replaces scrubbed or erased text, in rows and in the log. */
export const SCRUBBED_MARK = '[scrubbed]';

/**
 * The columns that hold typed text, by table, with what replaces them in the
 * log. `fields` is a JSON object (a person's details, a date), so it becomes
 * an empty object rather than the mark, which keeps the column valid JSON.
 */
const TEXT_COLUMNS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  thoughts: { text: SCRUBBED_MARK, note: SCRUBBED_MARK },
  nodes: { title: SCRUBBED_MARK, body: SCRUBBED_MARK, fields: '{}' },
  steps: { title: SCRUBBED_MARK },
  links: { to_ref: SCRUBBED_MARK, label: SCRUBBED_MARK },
  attachments: { filename: SCRUBBED_MARK, path: SCRUBBED_MARK },
  list_entries: { note: SCRUBBED_MARK },
  lists: { title: SCRUBBED_MARK },
  periods: { title: SCRUBBED_MARK },
  batches: { summary: SCRUBBED_MARK },
};

/** The columns of a table that hold typed text (empty for any other table). */
export function textColumnsOf(entity: string): readonly string[] {
  return Object.keys(TEXT_COLUMNS[entity] ?? {});
}

/**
 * A node and a step can be the same thing at different times: an item that
 * becomes a step when its topic is demoted keeps its id, and the reverse. So
 * the history of a title is in the events of both tables under that id.
 */
function sameThing(entity: string): readonly string[] {
  return entity === 'nodes' || entity === 'steps' ? ['nodes', 'steps'] : [entity];
}

/** The part of a stored event the rewrite reads. */
export interface ErasableEvent {
  readonly seq: number;
  readonly opId: string;
  readonly op: string;
  readonly entity: string;
  readonly entityId: string;
  readonly before: Row | null;
  readonly after: Row | null;
}

/** One rewrite: these columns, in every event about this row, up to a point. */
export interface Erasure {
  readonly entities: readonly string[];
  readonly entityId: string;
  readonly columns: readonly string[];
  /** Only events up to this `seq`; null for every event, the newest included. */
  readonly throughSeq: number | null;
  /**
   * The operation that asked for the rewrite, whose own events hold the row
   * as it now is in `after`. Their `before` takes the same values in these
   * columns rather than the mark, so taking the operation back out (a device's
   * rebase) leaves the row as the operation left it. Null: every event is
   * masked in `before` and `after` alike (a row the operation deleted).
   */
  readonly ownOp: string | null;
  /**
   * True for shorthand (an alias). Its key is its text, so the log names it
   * by its text in every event about it. `entityId` is then the id of the
   * first stored event about the alias, and the rewrite replaces the key in
   * those events as well as the text in their rows (`eraseAlias`).
   */
  readonly alias?: true;
}

/** The operations whose events rewrite the log. */
export const REWRITING_OPS: ReadonlySet<string> = new Set(['thought.scrub', 'trash.empty']);

/** The entity of the event that says what a scrub erased. It names ids only, never text. */
export const SCRUB_RECORD = 'scrubs';

/** A place the thought's text can also sit: one column of one row. */
export type ScrubPlaceKind =
  | 'node_title'
  | 'node_body'
  | 'node_fields'
  | 'step_title'
  | 'thought_text'
  | 'thought_note'
  | 'link_label'
  | 'link_ref'
  | 'list_entry_note'
  | 'list_title'
  | 'period_title'
  | 'attachment_filename'
  | 'attachment_path'
  | 'batch_summary';

/**
 * Every kind of place. Shorthand (`alias`) is the one that is not a column
 * of a row with an id: its text is its key, so a scrub removes it whole.
 */
export type ScrubTargetKind = ScrubPlaceKind | 'alias';

/** Where each kind of place is. */
const PLACES: Readonly<Record<ScrubPlaceKind, { readonly table: TableName; readonly column: string }>> = {
  node_title: { table: 'nodes', column: 'title' },
  node_body: { table: 'nodes', column: 'body' },
  node_fields: { table: 'nodes', column: 'fields' },
  step_title: { table: 'steps', column: 'title' },
  thought_text: { table: 'thoughts', column: 'text' },
  thought_note: { table: 'thoughts', column: 'note' },
  link_label: { table: 'links', column: 'label' },
  link_ref: { table: 'links', column: 'to_ref' },
  list_entry_note: { table: 'list_entries', column: 'note' },
  list_title: { table: 'lists', column: 'title' },
  period_title: { table: 'periods', column: 'title' },
  attachment_filename: { table: 'attachments', column: 'filename' },
  attachment_path: { table: 'attachments', column: 'path' },
  batch_summary: { table: 'batches', column: 'summary' },
};

const KINDS = Object.keys(PLACES) as [ScrubPlaceKind, ...ScrubPlaceKind[]];
/** The order targets are listed in. */
const ALL_KINDS: readonly ScrubTargetKind[] = [...KINDS, 'alias'];

const scrubRecordSchema = z.object({
  thought_id: z.string().min(1),
  /** JSON: `[{ kind, entityId }]`, the places erased besides the thought. For `alias`, `entityId` is an event id. */
  targets: z.string(),
  /** JSON: ids of thoughts whose note was about a scrubbed title, erased too. */
  notes: z.string(),
});

const recordTargetsSchema = z.array(z.object({ kind: z.enum([...KINDS, 'alias']), entityId: z.string().min(1) }));
const recordNotesSchema = z.array(z.string().min(1));

/** What a stored scrub record says: rows by table and id, with the column erased in each. */
export interface ScrubRecord {
  readonly thoughtId: string;
  readonly rows: readonly { readonly table: TableName; readonly entityId: string; readonly columns: readonly string[] }[];
  /** Shorthand removed whole, each by the id of the first stored event about it. */
  readonly aliases: readonly string[];
}

/** Reads a scrub record's `after`. Throws on one that is not well formed. */
export function readScrubRecord(after: Row): ScrubRecord {
  const record = scrubRecordSchema.parse(after);
  const targets = recordTargetsSchema.parse(JSON.parse(record.targets));
  const notes = recordNotesSchema.parse(JSON.parse(record.notes));
  const rows: { table: TableName; entityId: string; columns: readonly string[] }[] = [
    { table: 'thoughts', entityId: record.thought_id, columns: ['text', 'note'] },
  ];
  const aliases: string[] = [];
  for (const target of targets) {
    if (target.kind === 'alias') aliases.push(target.entityId);
    else rows.push({ table: PLACES[target.kind].table, entityId: target.entityId, columns: [PLACES[target.kind].column] });
  }
  for (const id of notes) rows.push({ table: 'thoughts', entityId: id, columns: ['note'] });
  return { thoughtId: record.thought_id, rows, aliases };
}

/**
 * The rewrites an operation's events call for, from the events alone.
 *
 * - `trash.empty`: every row it deletes loses the text of its whole history,
 *   in `before` and in `after`, its own events included. A thought it
 *   updates (one whose note was about something removed, see `emptyTrash`)
 *   loses the history of its note.
 * - `thought.scrub`: each row and column its record (`SCRUB_RECORD`) names
 *   loses the history of that column up to the scrub. In the scrub's own
 *   events `before` takes the values of `after`, the row as it now is.
 *
 * The rule, stated once: scrubbing a field erases that field's whole history
 * for that row. Earlier edits may hold the secret in other wording, and the
 * log cannot tell which wording was the secret, so all of it goes; what the
 * field holds now stays as the scrub left it.
 */
export function erasuresFor(events: readonly ErasableEvent[]): Erasure[] {
  const out: Erasure[] = [];
  for (const event of events) {
    if (event.op === 'trash.empty') {
      const columns = TEXT_COLUMNS[event.entity];
      if (columns === undefined) continue;
      if (event.before !== null && event.after === null) {
        out.push({ entities: sameThing(event.entity), entityId: event.entityId, columns: Object.keys(columns), throughSeq: null, ownOp: null });
      } else if (event.entity === 'thoughts' && event.before !== null && event.after !== null) {
        out.push({ entities: ['thoughts'], entityId: event.entityId, columns: ['note'], throughSeq: event.seq, ownOp: event.opId });
      }
    } else if (event.op === 'thought.scrub' && event.entity === SCRUB_RECORD && event.after !== null) {
      const record = readScrubRecord(event.after);
      for (const row of record.rows) {
        out.push({ entities: sameThing(row.table), entityId: row.entityId, columns: row.columns, throughSeq: event.seq, ownOp: event.opId });
      }
      for (const id of record.aliases) {
        out.push({ entities: ['aliases'], entityId: id, columns: [], throughSeq: event.seq, ownOp: event.opId, alias: true });
      }
    }
  }
  return out;
}

/**
 * What replaces a column's text in a stored row. A link's target is the
 * exception: a node keeps one link to each place, so every masked target
 * carries the link's own id to stay apart from the others (a device that
 * catches up inserts these rows); and a link to a node or a person holds an
 * id, not typed text, and is kept, since history's privacy checks read it.
 */
function markFor(entity: string, column: string, row: Row): string | undefined {
  if (entity === 'links' && column === 'to_ref') {
    if (row['to_kind'] === 'node' || row['to_kind'] === 'person') return undefined;
    return `${SCRUBBED_MARK} ${String(row['id'])}`;
  }
  return TEXT_COLUMNS[entity]?.[column];
}

function masked(row: Row | null, entity: string, columns: readonly string[]): Row | null {
  if (row === null) return null;
  let changed = false;
  const copy: Row = { ...row };
  for (const column of columns) {
    const mark = markFor(entity, column, row);
    const value = copy[column];
    if (mark === undefined || value === undefined || value === null || value === mark) continue;
    copy[column] = mark;
    changed = true;
  }
  return changed ? copy : row;
}

/** `before` with `after`'s values in these columns: an operation's own event, after the rewrite. */
function asAfter(before: Row | null, after: Row | null, columns: readonly string[]): Row | null {
  if (before === null || after === null) return before;
  let changed = false;
  const copy: Row = { ...before };
  for (const column of columns) {
    if (!(column in after) || copy[column] === after[column]) continue;
    copy[column] = after[column] ?? null;
    changed = true;
  }
  return changed ? copy : before;
}

/**
 * Applies rewrites to the stored log, inside the caller's transaction, then
 * rebuilds the search index so no entry from before survives in its tables.
 * Returns how many stored events changed.
 */
export function applyErasures(db: AtlasDb, erasures: readonly Erasure[]): number {
  if (erasures.length === 0) return 0;
  // What a device recorded about a dropped change to any of these rows goes with their history.
  forgetDropped(db, erasures.map((erasure) => erasure.entityId));
  let count = 0;
  withEventsUnlocked(db, () => {
    for (const erasure of erasures) {
      if (erasure.alias === true) {
        count += eraseAlias(db, erasure.entityId, erasure.throughSeq);
        continue;
      }
      for (const entity of erasure.entities) {
        const rows = selectRows(
          db,
          `SELECT seq, op_id, before, after FROM events
           WHERE entity = :entity AND entity_id = :entity_id AND (:through IS NULL OR seq <= :through)`,
          { entity, entity_id: erasure.entityId, through: erasure.throughSeq },
        );
        for (const row of rows) {
          const before = parseRow(row['before']);
          const after = parseRow(row['after']);
          const own = erasure.ownOp !== null && row['op_id'] === erasure.ownOp;
          const newBefore = own ? asAfter(before, after, erasure.columns) : masked(before, entity, erasure.columns);
          const newAfter = own ? after : masked(after, entity, erasure.columns);
          if (newBefore === before && newAfter === after) continue;
          selectRow(db, `UPDATE events SET before = :before, after = :after WHERE seq = :seq RETURNING seq`, {
            seq: Number(row['seq']),
            before: newBefore === null ? null : JSON.stringify(newBefore),
            after: newAfter === null ? null : JSON.stringify(newAfter),
          });
          count++;
        }
      }
    }
  });
  // Rebuilding drops the whole full-text index and builds it again from the
  // rows, so an entry left from an earlier wording (or from before FTS5's
  // secure-delete was turned on) cannot survive in its shadow tables.
  db.exec(`INSERT INTO search (search) VALUES ('rebuild')`);
  return count;
}

function parseRow(value: unknown): Row | null {
  return typeof value === 'string' ? (JSON.parse(value) as Row) : null;
}

/**
 * What stands for erased shorthand in the log: unlike for unlike, since the
 * key must stay one alias's own. The event id is written in lower case
 * because the table takes only lower case, and a device that takes its own
 * queued scrub back out puts the row back under this key for a moment.
 */
export function erasedAliasKey(eventId: string): { readonly term: string; readonly expansion: string; readonly entityId: string } {
  const expansion = `${SCRUBBED_MARK} ${eventId.toLowerCase()}`;
  return { term: SCRUBBED_MARK, expansion, entityId: `${SCRUBBED_MARK}|${expansion}` };
}

/** The event id inside an erased alias's expansion, or null for any other value. */
export function erasedAliasEvent(expansion: unknown): string | null {
  const prefix = `${SCRUBBED_MARK} `;
  if (typeof expansion !== 'string' || !expansion.startsWith(prefix) || expansion.length === prefix.length) return null;
  return expansion.slice(prefix.length).toUpperCase();
}

/**
 * The stored events about one alias, found from the id of the first of them:
 * under the alias's own key, and under the key that stands for it once it is
 * erased (a device stores the server's event of the removal under that one).
 */
function aliasEvents(db: AtlasDb, eventId: string, throughSeq: number | null): Row[] {
  const first = selectRow(db, `SELECT entity_id FROM events WHERE id = :id AND entity = 'aliases'`, { id: eventId });
  if (!first) return [];
  return selectRows(
    db,
    `SELECT seq, entity_id, before, after FROM events
     WHERE entity = 'aliases' AND entity_id IN (:key, :erased) AND (:through IS NULL OR seq <= :through)`,
    { key: String(first['entity_id']), erased: erasedAliasKey(eventId).entityId, through: throughSeq },
  );
}

/** Rewrites every stored event about one alias: its key and its text, in the event's id column and in both rows. */
function eraseAlias(db: AtlasDb, eventId: string, throughSeq: number | null): number {
  const erased = erasedAliasKey(eventId);
  const mask = (row: Row | null): Row | null => (row === null ? null : { ...row, term: erased.term, expansion: erased.expansion });
  let count = 0;
  for (const row of aliasEvents(db, eventId, throughSeq)) {
    const before = parseRow(row['before']);
    const after = parseRow(row['after']);
    const done = (side: Row | null): boolean => side === null || (side['term'] === erased.term && side['expansion'] === erased.expansion);
    if (row['entity_id'] === erased.entityId && done(before) && done(after)) continue;
    const newBefore = mask(before);
    const newAfter = mask(after);
    statement(db, `UPDATE events SET entity_id = :entity_id, before = :before, after = :after WHERE seq = :seq`).run({
      seq: Number(row['seq']),
      entity_id: erased.entityId,
      before: newBefore === null ? null : JSON.stringify(newBefore),
      after: newAfter === null ? null : JSON.stringify(newAfter),
    });
    count++;
  }
  return count;
}

/** The ids of the operations in this database's log that erased text for good, whenever they ran. */
export function erasingOperations(db: AtlasDb): string[] {
  const names = [...REWRITING_OPS].map((op) => `'${op}'`).join(', ');
  return selectRows(db, `SELECT DISTINCT op_id FROM events WHERE op IN (${names})`).map((row) => String(row['op_id']));
}

/** The rewrite for one operation run in this transaction, from the events it wrote. */
export function eraseForOperation(db: AtlasDb, opId: string): number {
  const events = selectRows(db, `SELECT ${EVENT_COLUMNS} FROM events e WHERE e.op_id = :id ORDER BY e.seq`, { id: opId }).map(
    toEvent,
  );
  return applyErasures(db, erasuresFor(events));
}

/**
 * Removes the kept inputs (`sync_ops.input`, on the server) of operations
 * that wrote any of these rows, of any whose input names one of `ids`, and
 * of any whose input holds a piece of one of `texts`, in any letter case: an
 * input there may hold the very text being erased. The record of the
 * operation stays; only its input goes.
 */
export function forgetKeptInputs(
  db: AtlasDb,
  rows: readonly { entity: string; entityId: string }[],
  ids: readonly string[],
  texts: readonly string[] = [],
): void {
  if (rows.length === 0 && ids.length === 0 && texts.length === 0) return;
  // A device's records of dropped changes that name the same rows go too.
  forgetDropped(db, rows.map((row) => row.entityId), texts);
  const pairs = JSON.stringify(rows.flatMap((row) => sameThing(row.entity).map((entity) => [entity, row.entityId])));
  statement(
    db,
    `UPDATE sync_ops SET input = NULL
     WHERE input IS NOT NULL
       AND (op_id IN (SELECT e.op_id FROM events e JOIN json_each(:pairs) p
                        ON e.entity = json_extract(p.value, '$[0]') AND e.entity_id = json_extract(p.value, '$[1]'))
            OR EXISTS (SELECT 1 FROM json_each(:ids) i WHERE instr(sync_ops.input, i.value) > 0))`,
  ).run({ pairs, ids: JSON.stringify(ids) });
  if (texts.length === 0) return;
  // Inputs holding a copy of the text itself, by the pieces any copy holds
  // (see `needlesOf`). Kept inputs are few, so they are read and compared
  // here, where letter case is folded as the matching rule folds it.
  const pieces = [...new Set(texts.flatMap(needlesOf).map((needle) => fold(escaped(needle, 1))))];
  for (const row of selectRows(db, `SELECT op_id, input FROM sync_ops WHERE input IS NOT NULL`)) {
    const input = fold(String(row['input']));
    if (pieces.some((piece) => input.includes(piece))) {
      statement(db, `UPDATE sync_ops SET input = NULL WHERE op_id = :id`).run({ id: String(row['op_id']) });
    }
  }
}

/**
 * `forgetKeptInputs` for scrubs and emptied trashes a server takes back from
 * a device's record (sync/restore.ts): what those operations forgot when they
 * first ran, worked out from their events. Called before the log is
 * rewritten for them, while the wordings the server still has can be read.
 */
export function forgetKeptInputsOf(db: AtlasDb, events: readonly ErasableEvent[]): void {
  const rows: { entity: string; entityId: string }[] = [];
  const ids: string[] = [];
  const texts: string[] = [];
  for (const event of events) {
    if (event.op === 'trash.empty') {
      const noteErased = event.entity === 'thoughts' && event.after !== null;
      if (event.after !== null && !noteErased) continue;
      rows.push({ entity: event.entity, entityId: event.entityId });
      if (!noteErased && ['nodes', 'steps', 'thoughts'].includes(event.entity)) ids.push(event.entityId);
    } else if (event.op === 'thought.scrub' && event.entity === SCRUB_RECORD && event.after !== null) {
      const record = readScrubRecord(event.after);
      for (const row of record.rows) {
        rows.push({ entity: row.table, entityId: row.entityId });
        // A thought that only lost its note is not what was scrubbed: inputs that name it for another reason stay.
        if (row.columns.length !== 1 || row.columns[0] !== 'note') ids.push(...row.entityId.split('|'));
      }
      texts.push(...textVersions(db, record.thoughtId, ''));
    }
  }
  forgetKeptInputs(db, rows, ids, texts);
}

/**
 * Deletes a device's records of dropped changes (`sync_dropped`, see
 * sync/dropped.ts) that a scrub or an emptied trash covers. A record goes
 * for one of two reasons, and for nothing else:
 *
 * - It names one of `rows`, given by entity id. A list entry's id is
 *   `listId|nodeId`, so a record goes with the entry only when it names both:
 *   an entry's note being erased says nothing about the rest of the list.
 * - Its kept title holds one of `texts` in a way that would give the text
 *   away (`titleGivesAway`). A piece of the text is never a reason.
 *
 * The whole record goes, not only its title: what is left would still say
 * that the thing existed. Device-local bookkeeping, with no event; the table
 * is empty on the server.
 */
export function forgetDropped(db: AtlasDb, rows: readonly string[], texts: readonly string[] = []): void {
  if (rows.length > 0) {
    statement(
      db,
      `DELETE FROM sync_dropped
       WHERE EXISTS (SELECT 1 FROM json_each(:rows) r
                     WHERE NOT EXISTS (SELECT 1 FROM json_each(r.value) i
                                       WHERE sync_dropped.target_id IS NOT i.value AND instr(sync_dropped.refs, '"' || i.value || '"') = 0))`,
    ).run({ rows: JSON.stringify([...new Set(rows)].map((id) => id.split('|'))) });
  }
  if (texts.length === 0) return;
  for (const row of selectRows(db, `SELECT op_id, title FROM sync_dropped WHERE title IS NOT NULL`)) {
    const title = String(row['title']);
    if (texts.some((text) => titleGivesAway(title, text))) {
      statement(db, `DELETE FROM sync_dropped WHERE op_id = :id`).run({ id: String(row['op_id']) });
    }
  }
}

// ------------------------------------------------------------------ matching

/** The first line, as `capture.ts` makes a title from a thought. */
function firstLine(text: string): string {
  return (text.trim().split('\n')[0]?.trim() ?? '').slice(0, 500);
}

/** A shorter text found inside a longer one is too likely a common phrase to offer. */
const MIN_CONTAINS = 8;
/** A value found inside the thought must be at least this share of it to count as a copy of it. */
const MIN_CONTAINED_SHARE = 0.6;

/** Letter case is ignored when comparing: a copy retyped with a capital is still a copy. */
function fold(text: string): string {
  return text.toLowerCase();
}

/**
 * Whether a value is a copy of the thought's text, by one rule used both to
 * offer places (`findScrubTargets`) and to accept them (`scrubThought`):
 * exactly the text or its first line; or holding the text or its first line,
 * when that is at least 8 characters; or held in the text, when the value is
 * at least 60% of the text's length. Letter case and the space around a
 * value are ignored.
 */
function matchOf(value: string, text: string): 'exact' | 'contains' | null {
  const v = fold(value.trim());
  const t = fold(text.trim());
  if (v === '' || t === '' || t === SCRUBBED_MARK) return null;
  const line = fold(firstLine(text));
  if (v === t || v === line) return 'exact';
  if (t.length >= MIN_CONTAINS && v.includes(t)) return 'contains';
  if (line.length >= MIN_CONTAINS && v.includes(line)) return 'contains';
  if (v.length >= MIN_CONTAINED_SHARE * t.length && t.includes(v)) return 'contains';
  return null;
}

/**
 * Whether typed text holds any of the erased `texts`: anywhere in it, however
 * short the erased text is, or as a copy by the rule scrubs go by
 * (`matchOf`). For what an app keeps outside the copy (a draft), where
 * nothing of what was erased may stay.
 */
export function holdsErased(typed: string, texts: readonly string[]): boolean {
  return texts.some((text) => {
    const erased = fold(text.trim());
    return erased !== '' && erased !== SCRUBBED_MARK && (fold(typed).includes(erased) || matchOf(typed, text) !== null);
  });
}

/** Fewer characters than this, spaces aside, say nothing on their own, unless they are the whole of both texts. */
const MIN_TELLING = 4;

function telling(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text) && (text.match(/\S/gu) ?? []).length >= MIN_TELLING;
}

/** Whether `value` holds `piece` with no letter or digit run on at either end of it. */
function holdsWhole(value: string, piece: string): boolean {
  const pattern = piece.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'u').test(value);
}

/**
 * Whether a title kept in a record of a dropped change gives scrubbed text
 * away: it is the text or its first line; it is a copy of it by the rule
 * scrubs go by (`matchOf`); or, for a text too short for that rule, it holds
 * the whole of it as words of its own ("Gate 4411" for "4411"). Anything
 * short of an exact copy needs at least `MIN_TELLING` characters in common,
 * so a scrub of a few characters never takes a record that only happens to
 * hold them.
 */
function titleGivesAway(title: string, text: string): boolean {
  const match = matchOf(title, text);
  if (match === 'exact') return true;
  const t = fold(text.trim());
  if (t === SCRUBBED_MARK || !telling(t) || !telling(title)) return false;
  return match === 'contains' || holdsWhole(fold(title), t);
}

/** The strings in a `fields` value (a JSON object), however deep. */
function fieldStrings(value: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [value];
  }
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === 'string') out.push(node);
    else if (Array.isArray(node)) node.forEach(walk);
    else if (node !== null && typeof node === 'object') Object.values(node).forEach(walk);
  };
  walk(parsed);
  return out;
}

type Match = 'exact' | 'contains' | null;

function better(a: Match, b: Match): Match {
  return a === 'exact' || b === 'exact' ? 'exact' : (a ?? b);
}

/** How a column's value matches the text, `fields` by each string in it. */
function valueMatch(column: string, value: unknown, text: string): Match {
  if (typeof value !== 'string') return null;
  if (column !== 'fields') return matchOf(value, text);
  return fieldStrings(value).reduce<Match>((best, item) => better(best, matchOf(item, text)), null);
}

/** The best match of a column's value against any wording the thought has had. */
function bestMatch(column: string, value: unknown, versions: readonly string[]): Match {
  return versions.reduce<Match>((best, text) => better(best, valueMatch(column, value, text)), null);
}

/** Every copy of `piece` in `value`, in any letter case, replaced by the mark. */
function replaceFolded(value: string, piece: string): string {
  if (piece === '') return value;
  const pattern = new RegExp(piece.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&'), 'giu');
  return value.replace(pattern, () => SCRUBBED_MARK);
}

/** `value` with copies of the text in it replaced by the mark; the whole value when it is part of the text. */
export function scrubText(value: string, text: string): string {
  const t = text.trim();
  if (t === '' || t === SCRUBBED_MARK) return value;
  const line = firstLine(text);
  const v = fold(value.trim());
  if (v === fold(t) || v === fold(line)) return SCRUBBED_MARK;
  let next = replaceFolded(value, t);
  if (line.length >= MIN_CONTAINS) next = replaceFolded(next, line);
  if (next === value && matchOf(value, text) !== null) return SCRUBBED_MARK;
  return next;
}

/** `scrubText` on every string in a JSON value, however deep; anything else is kept. */
export function scrubDeep(value: unknown, text: string): unknown {
  if (typeof value === 'string') return scrubText(value, text);
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, text));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubDeep(item, text)]));
  }
  return value;
}

function scrubFields(value: string, text: string): string {
  try {
    return JSON.stringify(scrubDeep(JSON.parse(value) as unknown, text));
  } catch {
    return value;
  }
}

/** JSON-escaped, as a string sits inside a stored row; `times` for a JSON string inside one. */
function escaped(text: string, times: number): string {
  let out = text;
  for (let i = 0; i < times; i++) out = JSON.stringify(out).slice(1, -1);
  return out;
}

/**
 * Pieces of the text any copy of it must contain, to narrow a search before
 * the rule is applied: its first line, and its middle fifth (a value held in
 * the text with at least 60% of its length covers the middle fifth), or the
 * whole text when that is too short to cut.
 */
function needlesOf(text: string): string[] {
  const t = text.trim();
  let start = Math.ceil(t.length * 0.4);
  let end = Math.floor(t.length * 0.6);
  // Never cut a character in two.
  if (start > 0 && start < t.length && /[\uDC00-\uDFFF]/.test(t[start] ?? '')) start++;
  if (end > 0 && end < t.length && /[\uD800-\uDBFF]/.test(t[end - 1] ?? '')) end--;
  const middle = end > start ? t.slice(start, end) : t;
  return [...new Set([firstLine(text), middle].filter((needle) => needle !== ''))];
}

/**
 * The part of a needle the database can look for itself: its longest run of
 * plain characters, in lower case. SQLite folds the case of plain letters
 * only, and a quote or a backslash is stored escaped inside a row's JSON, so
 * a run without either is found the same way in a column, in a stored row,
 * and in a JSON string inside one. Null when the needle has no run of three:
 * then every row is read and compared here.
 */
function sqlPiece(needle: string): string | null {
  const runs = needle.match(/[\x20\x21\x23-\x5b\x5d-\x7e]+/gu) ?? [];
  const longest = runs.reduce((a, b) => (b.length > a.length ? b : a), '');
  return longest.length >= 3 ? longest.toLowerCase() : null;
}

/** A test over the given SQL expressions that keeps every value holding a copy of any wording, with its parameters. */
function prefilter(versions: readonly string[], expressions: readonly string[]): { sql: string; params: Record<string, string> } {
  const pieces = versions.flatMap(needlesOf).map(sqlPiece);
  if (pieces.some((piece) => piece === null)) return { sql: '1', params: {} };
  const params: Record<string, string> = {};
  const tests: string[] = [];
  [...new Set(pieces)].forEach((piece, i) => {
    params[`n${i}`] = piece ?? '';
    for (const expression of expressions) tests.push(`instr(lower(${expression}), :n${i}) > 0`);
  });
  return { sql: tests.length === 0 ? '0' : `(${tests.join(' OR ')})`, params };
}

/**
 * Every wording the thought has had that is still stored: what it holds now
 * and each version in its events, longest first. A place is checked against
 * all of them, so a copy made before the thought was reworded (on this
 * device or another) is still found to be a copy.
 */
function textVersions(db: AtlasDb, thoughtId: string, current: string): string[] {
  const versions = new Map<string, string>();
  const add = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const text = value.trim();
    if (text !== '' && text !== SCRUBBED_MARK) versions.set(fold(text), value);
  };
  add(current);
  for (const event of selectRows(db, `SELECT before, after FROM events WHERE entity = 'thoughts' AND entity_id = :id`, { id: thoughtId })) {
    add(parseRow(event['before'])?.['text']);
    add(parseRow(event['after'])?.['text']);
  }
  return [...versions.values()].sort((a, b) => b.length - a.length);
}

// ------------------------------------------------------------------ targets

/** A place to scrub with the thought: a row by its key, and which column; shorthand by the id of its first event. */
export const scrubTargetSchema = z.union([
  z.object({ kind: z.literal('list_entry_note'), listId: idSchema, nodeId: idSchema }).strict(),
  z
    .object({
      kind: z.enum(ALL_KINDS.filter((kind) => kind !== 'list_entry_note') as [ScrubTargetKind, ...ScrubTargetKind[]]),
      id: idSchema,
    })
    .strict(),
]);
export type ScrubTargetRef = z.infer<typeof scrubTargetSchema>;

function refEntityId(ref: ScrubTargetRef): string {
  return 'listId' in ref ? `${ref.listId}|${ref.nodeId}` : ref.id;
}

function refOf(kind: ScrubTargetKind, entityId: string): ScrubTargetRef | null {
  if (kind === 'list_entry_note') {
    const [listId, nodeId] = entityId.split('|');
    return listId && nodeId ? { kind, listId, nodeId } : null;
  }
  return { kind, id: entityId };
}

function keyOf(table: TableName, entityId: string): Row {
  const parts = entityId.split('|');
  const key: Row = {};
  PRIMARY_KEYS[table].forEach((column, i) => (key[column] = parts[i] ?? null));
  return key;
}

export type ScrubTarget = ScrubTargetRef & {
  /** What the place holds now, so the user can see what would change; null when the row is gone. Shorthand reads "term → expansion". */
  readonly text: string | null;
  /** A name for where it is: the node's title (a step's item, a link's node, a list entry's node, a file's node), or null. */
  readonly nodeTitle: string | null;
  /** Whether the place holds (or held) exactly the thought's text or its first line, or contains it, or is held in it. */
  readonly match: 'exact' | 'contains';
  /** `current`: the place holds it now. `history`: only an earlier version did (a node renamed since, a row removed). */
  readonly where: 'current' | 'history';
};

/** The reference `also` takes for a place `findScrubTargets` found. */
export function scrubTargetRef(target: ScrubTarget): ScrubTargetRef {
  return 'listId' in target ? { kind: 'list_entry_note', listId: target.listId, nodeId: target.nodeId } : { kind: target.kind, id: target.id };
}

export const findScrubTargetsInputSchema = z.object({ thoughtId: idSchema }).strict();
export type FindScrubTargetsInput = z.input<typeof findScrubTargetsInputSchema>;

function requireUser(actor: string, viewer: Viewer): void {
  if (actor !== 'user' || viewer !== 'user') {
    throw new RuleError('forbidden', 'Only the user can scrub text. An agent or the system never can.');
  }
}

/** The kind of place for a table's column, or null for a column no target covers. */
function kindOf(table: string, column: string): ScrubPlaceKind | null {
  for (const kind of KINDS) if (PLACES[kind].table === table && PLACES[kind].column === column) return kind;
  return null;
}

/** For a node or step id: the table its row is in now, so a target names the place as it is. */
function tableNow(db: AtlasDb, entity: string, entityId: string): string {
  if (entity !== 'nodes' && entity !== 'steps') return entity;
  if (getRow(db, 'nodes', { id: entityId })) return 'nodes';
  if (getRow(db, 'steps', { id: entityId })) return 'steps';
  return entity;
}

function placeName(db: AtlasDb, table: TableName, row: Row | undefined): string | null {
  if (row === undefined) return null;
  const nodeTitle = (id: unknown): string | null =>
    typeof id === 'string' ? ((getRow(db, 'nodes', { id })?.['title'] as string | undefined) ?? null) : null;
  switch (table) {
    case 'nodes':
      return typeof row['title'] === 'string' ? row['title'] : null;
    case 'steps':
      return nodeTitle(row['item_id']);
    case 'links':
      return nodeTitle(row['from_node']);
    case 'list_entries':
    case 'attachments':
      return nodeTitle(row['node_id']);
    default:
      return null;
  }
}

/** The most results `findScrubTargets` returns, the most `also` takes. */
const MAX_TARGETS = 500;

/** One alias as the log knows it: the id of the first stored event about it, and its row as that event holds it. */
interface KnownAlias {
  readonly eventId: string;
  readonly term: string;
  readonly expansion: string;
  /** True when a scrub already erased it: the event holds the key that stands for it, not its text. */
  readonly erased: boolean;
}

function knownAlias(db: AtlasDb, eventId: string): KnownAlias | null {
  const event = selectRow(db, `SELECT before, after FROM events WHERE id = :id AND entity = 'aliases'`, { id: eventId });
  const row = event === undefined ? null : (parseRow(event['after']) ?? parseRow(event['before']));
  if (row === null || typeof row['term'] !== 'string' || typeof row['expansion'] !== 'string') return null;
  return { eventId, term: row['term'], expansion: row['expansion'], erased: erasedAliasEvent(row['expansion']) === eventId };
}

/** How shorthand matches: by what it stands for, or by the term itself. */
function aliasMatch(term: unknown, expansion: unknown, versions: readonly string[]): Match {
  return better(bestMatch('expansion', expansion, versions), bestMatch('term', term, versions));
}

function targetsFor(db: AtlasDb, thoughtId: string, versions: readonly string[]): ScrubTarget[] {
  if (versions.length === 0) return [];
  const found = new Map<string, { kind: ScrubTargetKind; entityId: string; match: 'exact' | 'contains'; where: 'current' | 'history' }>();
  const note = (kind: ScrubTargetKind, entityId: string, match: 'exact' | 'contains', where: 'current' | 'history'): void => {
    if (kind !== 'alias' && PLACES[kind].table === 'thoughts' && entityId === thoughtId) return;
    const key = `${kind}\u0000${entityId}`;
    const known = found.get(key);
    found.set(key, {
      kind,
      entityId,
      match: better(known?.match ?? null, match) ?? match,
      where: known?.where === 'current' || where === 'current' ? 'current' : 'history',
    });
  };

  // What the places hold now.
  for (const kind of KINDS) {
    const { table, column } = PLACES[kind];
    const narrowed = prefilter(versions, [column]);
    const keys = PRIMARY_KEYS[table].join(" || '|' || ");
    for (const row of selectRows(db, `SELECT ${keys} AS entity_id, ${column} AS value FROM ${table} WHERE ${narrowed.sql}`, narrowed.params)) {
      const match = bestMatch(column, row['value'], versions);
      if (match !== null) note(kind, String(row['entity_id']), match, 'current');
    }
  }

  // What they held before: every stored event about a row of these tables.
  const narrowed = prefilter(versions, ['before', 'after']);
  const entities = [...new Set(KINDS.map((kind) => PLACES[kind].table))];
  for (const event of selectRows(
    db,
    `SELECT entity, entity_id, before, after FROM events
     WHERE entity IN (${entities.map((entity) => `'${entity}'`).join(', ')}) AND ${narrowed.sql}`,
    narrowed.params,
  )) {
    const entity = String(event['entity']);
    const entityId = String(event['entity_id']);
    for (const side of [parseRow(event['before']), parseRow(event['after'])]) {
      if (side === null) continue;
      for (const column of textColumnsOf(entity)) {
        const match = bestMatch(column, side[column], versions);
        if (match === null) continue;
        const kind = kindOf(tableNow(db, entity, entityId), column) ?? kindOf(entity, column);
        if (kind !== null) note(kind, entityId, match, 'history');
      }
    }
  }

  // Shorthand, now and before. There is little of it, so every event about it is read.
  const firstEvent = new Map<string, string>();
  for (const event of selectRows(db, `SELECT id, entity_id, before, after FROM events WHERE entity = 'aliases' ORDER BY seq`)) {
    const key = String(event['entity_id']);
    const eventId = firstEvent.get(key) ?? String(event['id']);
    firstEvent.set(key, eventId);
    for (const side of [parseRow(event['before']), parseRow(event['after'])]) {
      if (side === null) continue;
      const match = aliasMatch(side['term'], side['expansion'], versions);
      if (match === null) continue;
      const here = getRow(db, 'aliases', { term: side['term'] ?? null, expansion: side['expansion'] ?? null }) !== undefined;
      note('alias', eventId, match, here ? 'current' : 'history');
    }
  }

  const out: ScrubTarget[] = [];
  for (const { kind, entityId, match, where } of found.values()) {
    const ref = refOf(kind, entityId);
    if (ref === null) continue;
    if (kind === 'alias') {
      const alias = knownAlias(db, entityId);
      const here = alias !== null && getRow(db, 'aliases', { term: alias.term, expansion: alias.expansion }) !== undefined;
      out.push({ ...ref, text: here ? `${alias.term} → ${alias.expansion}` : null, nodeTitle: null, match, where });
      continue;
    }
    const { table, column } = PLACES[kind];
    const row = getRow(db, table, keyOf(table, entityId));
    const value = row?.[column];
    out.push({ ...ref, text: typeof value === 'string' ? value : null, nodeTitle: placeName(db, table, row), match, where });
  }
  out.sort((a, b) => {
    const order = ALL_KINDS.indexOf(a.kind) - ALL_KINDS.indexOf(b.kind);
    return order !== 0 ? order : refEntityId(a) < refEntityId(b) ? -1 : refEntityId(a) > refEntityId(b) ? 1 : 0;
  });
  return out.slice(0, MAX_TARGETS);
}

/**
 * The places a thought's text also sits, now or in an earlier version, for
 * the user to choose which to scrub with it: titles, bodies and fields of
 * nodes (merged-away ones included), step titles, other thoughts' text and
 * notes, link labels and targets, list-entry notes, list and period titles,
 * the names and paths of attached files, batch summaries, and shorthand.
 * The event log is searched as well as the rows, so a node made from the
 * thought and renamed since, or a link removed since, is offered too
 * (`where: 'history'`). Every wording the thought has had is looked for, in
 * any letter case. The rule is `matchOf`'s. Only the user may ask; anyone
 * else gets `forbidden`. An already scrubbed thought has none.
 *
 * A scrub changes what the database says about a file. The file itself is
 * the host's to remove.
 */
export function findScrubTargets(
  db: AtlasDb,
  input: FindScrubTargetsInput,
  options: { viewer?: Viewer } = {},
): ScrubTarget[] {
  const parsed = parseInput(findScrubTargetsInputSchema, input);
  requireUser('user', options.viewer ?? 'user');
  const thought = getRow(db, 'thoughts', { id: parsed.thoughtId });
  if (!thought) throw new RuleError('not_found', `No thought with id ${parsed.thoughtId}.`, { what: 'thought', id: parsed.thoughtId });
  return targetsFor(db, parsed.thoughtId, textVersions(db, parsed.thoughtId, String(thought['text'])));
}

// ------------------------------------------------------------------ scrub

export const scrubThoughtInputSchema = z
  .object({
    thoughtId: idSchema,
    /** Places from `findScrubTargets` to scrub too. */
    also: z.array(scrubTargetSchema).max(MAX_TARGETS).default([]),
  })
  .strict();
export type ScrubThoughtInput = z.input<typeof scrubThoughtInputSchema>;

/**
 * Why a place in `also` was left alone. `gone`: no such row, and nothing in
 * the log about it. `unverified`: neither the place nor any stored version
 * of it ever held any wording of the thought. `text_unknown`: the thought
 * already held the mark when the scrub ran and no earlier wording is stored
 * (a device's queued scrub replayed, or an edit that set the mark first), so
 * there was no text to check against.
 */
export type ScrubSkipReason = 'gone' | 'unverified' | 'text_unknown';

export interface ScrubResult {
  readonly thoughtId: string;
  /**
   * The places erased besides the thought: their current text where it held
   * the thought's, their history in any case. After the places in `also`
   * come the Inbox thoughts that held a copy aimed at one of them
   * (`thought_text`), which the scrub found itself.
   */
  readonly scrubbed: readonly ScrubTargetRef[];
  /**
   * The places among `scrubbed` whose current text was left as it is: only
   * an earlier version held the thought's text, so only the history went.
   */
  readonly keptCurrent: readonly ScrubTargetRef[];
  /** The places in `also` left alone, and why. */
  readonly skipped: readonly (ScrubTargetRef & { readonly reason: ScrubSkipReason })[];
  /** Thoughts whose note was about a scrubbed title, and whose note was masked with it. */
  readonly notesMasked: readonly string[];
  /**
   * Private Inbox thoughts written to say a place in `keptCurrent` was
   * changed on another device after the scrub was chosen (`KEPT_NOTICE`), or
   * that a chosen place was erased whole (`ERASED_NOTICE`).
   */
  readonly notices: readonly string[];
  /** How many stored events had text replaced. */
  readonly eventsRewritten: number;
}

/** The text and note of the Inbox thought that says a scrub left a changed place as it is. They quote nothing. */
export const KEPT_NOTICE = {
  text: 'A scrub left one place as it is now.',
  note: 'The place was changed on another device after the scrub was chosen. Its earlier wording is erased. What it holds now was kept: check that it is not what you meant to remove.',
} as const;

/**
 * The text and note of the Inbox thought that says a scrub erased a whole
 * place, because the thought it was chosen with had gone with the trash and
 * nothing was left to compare the place with. They quote nothing.
 */
export const ERASED_NOTICE = {
  text: 'A scrub erased the whole of one place.',
  note: 'The scrubbed thought was already gone: the trash was emptied on another device. Nothing was left to say which part of the place held its text, so all of the place was erased, any other text in it included.',
} as const;

const NOTICES = [KEPT_NOTICE, ERASED_NOTICE];
/** Notes that are only the system's own words: they quote nothing and name no place. */
const SYSTEM_NOTES = [...NOTICES.map((notice) => notice.note), EMPTIED_FILED_NOTE];

/**
 * What is left of a thought's note when the place it is about is erased: the
 * mark. The system's own words at its start stay, since they hold nothing to
 * erase and are all that explains the thought.
 */
export function erasedNote(note: string): string {
  const system = SYSTEM_NOTES.find((words) => note === words || note.startsWith(`${words}\n`));
  if (system === undefined) return SCRUBBED_MARK;
  return note === system ? note : `${system}\n\n${SCRUBBED_MARK}`;
}

/** Whether the row is a notice a scrub wrote, still as written: its text is no copy of anything. */
function isNotice(row: Row): boolean {
  return NOTICES.some((notice) => row['text'] === notice.text && typeof row['note'] === 'string' && row['note'].startsWith(notice.note));
}

/** Whether any stored version of this column of this row matched any wording of the thought. */
function historyHolds(db: AtlasDb, table: TableName, entityId: string, column: string, versions: readonly string[]): boolean {
  for (const entity of sameThing(table)) {
    for (const event of selectRows(db, `SELECT before, after FROM events WHERE entity = :entity AND entity_id = :id`, { entity, id: entityId })) {
      for (const side of [parseRow(event['before']), parseRow(event['after'])]) {
        if (side !== null && bestMatch(column, side[column], versions) !== null) return true;
      }
    }
  }
  return false;
}

function hasHistory(db: AtlasDb, table: TableName, entityId: string): boolean {
  return sameThing(table).some(
    (entity) => selectRow(db, `SELECT 1 AS found FROM events WHERE entity = :entity AND entity_id = :id LIMIT 1`, { entity, id: entityId }) !== undefined,
  );
}

/** Whether emptying the trash removed this row: its text is already gone from the log, so nothing is left to check. */
function emptiedAway(db: AtlasDb, table: TableName, entityId: string): boolean {
  return sameThing(table).some(
    (entity) =>
      selectRow(
        db,
        `SELECT 1 AS found FROM events WHERE entity = :entity AND entity_id = :id AND op = 'trash.empty' AND after IS NULL LIMIT 1`,
        { entity, id: entityId },
      ) !== undefined,
  );
}

/**
 * Whether the thought went with a trash that the scrubbing device had not
 * seen emptied: it chose the scrub, and checked the places, while it still
 * held the thought. Only an operation from a device says what it had seen
 * (`Tx.baseSeq`), so this never holds for a scrub sent any other way.
 */
function emptiedUnseen(tx: Tx, thoughtId: string): boolean {
  if (tx.baseSeq === null) return false;
  const unseen = unseenEvents(tx.db, { base: tx.baseSeq, deviceId: tx.deviceId });
  return (
    selectRow(
      tx.db,
      `SELECT 1 AS found FROM events e
       WHERE e.entity = 'thoughts' AND e.entity_id = :id AND e.op = 'trash.empty' AND e.after IS NULL AND ${unseen.sql} LIMIT 1`,
      { id: thoughtId, ...unseen.params },
    ) !== undefined
  );
}

/**
 * Whether a change the scrubbing device had not seen wrote this column: the
 * row made, or the column changed, by another device after the scrub's base.
 * Only an operation from a device says what it had seen (`Tx.baseSeq`).
 */
function changedUnseen(tx: Tx, table: TableName, entityId: string, column: string): boolean {
  if (tx.baseSeq === null) return false;
  const unseen = unseenEvents(tx.db, { base: tx.baseSeq, deviceId: tx.deviceId });
  for (const entity of sameThing(table)) {
    for (const event of selectRows(
      tx.db,
      `SELECT e.before, e.after FROM events e WHERE e.entity = :entity AND e.entity_id = :id AND ${unseen.sql}`,
      { entity, id: entityId, ...unseen.params },
    )) {
      const before = parseRow(event['before']);
      const after = parseRow(event['after']);
      if (after !== null && (before === null || before[column] !== after[column])) return true;
    }
  }
  return false;
}

/**
 * The new value of a scrubbed place: copies of any wording of the thought
 * replaced by the mark, and only those. Null when the value holds none: it
 * may be typed text that is not the secret, so it is kept and only its
 * history goes.
 */
function scrubbedValue(tx: Tx, table: TableName, column: string, row: Row, versions: readonly string[]): string | null {
  const value = row[column];
  if (typeof value !== 'string') return null;
  let next = value;
  let matched = false;
  for (const text of versions) {
    if (valueMatch(column, next, text) === null) continue;
    matched = true;
    next = column === 'fields' ? scrubFields(next, text) : scrubText(next, text);
  }
  if (!matched) return null;
  if (table === 'links' && column === 'to_ref' && next !== value) {
    // A node keeps one link to each place, so a second scrubbed link of the
    // same kind would collide; the link's own id keeps it apart.
    const taken = selectRow(
      tx.db,
      `SELECT 1 AS found FROM links WHERE from_node = :from AND to_kind = :kind AND to_ref = :ref AND id <> :id`,
      { from: String(row['from_node']), kind: String(row['to_kind']), ref: next, id: String(row['id']) },
    );
    if (taken) return `${SCRUBBED_MARK} ${String(row['id'])}`;
  }
  return next;
}

/** Writes the scrubbed value, or logs the row as it is, so the scrub has an event for every row it erases. */
function writeScrubbed(tx: Tx, table: TableName, key: Row, row: Row, patch: Row): void {
  const changed = Object.keys(patch).some((column) => patch[column] !== row[column]);
  if (changed) updateRow(tx, table, key, patch);
  else logRowAsIs(tx, table, key);
}

/** Nodes and steps under any of these (descendants, and the steps of an item), the ids themselves included. */
function underAny(db: AtlasDb, ids: readonly string[]): string[] {
  if (ids.length === 0) return [];
  return selectRows(
    db,
    `WITH RECURSIVE under(id) AS (
       SELECT value FROM json_each(:ids)
       UNION SELECT n.id FROM nodes n JOIN under u ON n.parent_id = u.id
     )
     SELECT id FROM under UNION SELECT s.id FROM steps s JOIN under u ON s.item_id = u.id`,
    { ids: JSON.stringify(ids) },
  ).map((row) => String(row['id']));
}

/**
 * Thoughts whose note is about one of these rows (`note_about`, set when an
 * operation's text was kept as a note because what it was aimed at had
 * changed), other than `except`. Their note may repeat what was erased, so
 * it goes too: the row's note (`erasedNote`) and its history.
 */
export function thoughtsWithNotesAbout(db: AtlasDb, ids: readonly string[], except: readonly string[] = []): string[] {
  if (ids.length === 0) return [];
  return selectRows(
    db,
    `SELECT id FROM thoughts
     WHERE note_about IN (SELECT value FROM json_each(:ids))
       AND id NOT IN (SELECT value FROM json_each(:except))
     ORDER BY id`,
    { ids: JSON.stringify(ids), except: JSON.stringify(except) },
  ).map((row) => String(row['id']));
}

/** Erases a thought's note (`erasedNote`; its history goes by the operation's rewrite), with an event either way. */
export function maskNote(tx: Tx, thoughtId: string): void {
  const row = getRow(tx.db, 'thoughts', { id: thoughtId });
  if (!row) return;
  writeScrubbed(tx, 'thoughts', { id: thoughtId }, row, typeof row['note'] === 'string' ? { note: erasedNote(row['note']) } : {});
}

/** The texts among these worth comparing with: not empty, and not the mark. Longest first. */
function textsOf(values: readonly string[]): string[] {
  const texts = new Map<string, string>();
  for (const value of values) {
    const text = value.trim();
    if (text !== '' && !text.includes(SCRUBBED_MARK)) texts.set(fold(text), value);
  }
  return [...texts.values()].sort((a, b) => b.length - a.length);
}

/**
 * Whether the thought was written, with its note, by an operation of the
 * device now scrubbing: the conflict policy's Inbox thought for that device's
 * own edit. Only an operation from a device says whose it is.
 */
function madeByOwnRedirect(tx: Tx, thoughtId: string): boolean {
  if (tx.baseSeq === null || tx.deviceId === null) return false;
  // With a base of 0, the events a device "had seen" are exactly its own.
  const others = unseenEvents(tx.db, { base: 0, deviceId: tx.deviceId });
  return (
    selectRow(
      tx.db,
      `SELECT 1 AS found FROM events e
       WHERE e.entity = 'thoughts' AND e.entity_id = :id AND e.before IS NULL
         AND json_extract(e.after, '$.note_about') IS NOT NULL AND NOT ${others.sql} LIMIT 1`,
      { id: thoughtId, ...others.params },
    ) !== undefined
  );
}

/**
 * Removes shorthand chosen in a scrub, whole: an alias is one short piece of
 * text, and its key is that text. Returns why it was left alone, or null
 * when it is to be recorded as erased. One that an earlier run of the same
 * scrub already erased (a device's queued scrub run again) is removed
 * without a check, since its text is no longer there to check; so is every
 * one when the scrub's thought went with the trash (`unchecked`).
 */
function scrubAlias(tx: Tx, eventId: string, versions: readonly string[], unchecked: boolean): ScrubSkipReason | null {
  const alias = knownAlias(tx.db, eventId);
  if (alias === null) return 'gone';
  if (!alias.erased && !unchecked) {
    if (versions.length === 0) return 'text_unknown';
    if (aliasMatch(alias.term, alias.expansion, versions) === null) return 'unverified';
  }
  const key = { term: alias.term, expansion: alias.expansion };
  if (getRow(tx.db, 'aliases', key)) deleteRow(tx, 'aliases', key);
  return null;
}

/**
 * Scrubs a thought: its text (and its note) becomes `SCRUBBED_MARK`, and
 * every stored event about it loses them. Each place in `also` is scrubbed
 * too, if it holds or ever held the thought's text: any wording the thought
 * has had that is still stored, in any letter case (by `matchOf`, now or in
 * the log). Exactly the copies of the text in it become the mark, what else
 * it holds stays, and its history goes. Shorthand is removed whole.
 *
 * A place whose earlier version held the text but which holds none of it
 * now keeps what it holds; only its history goes, and it is listed in
 * `keptCurrent`. When the scrub came from a device that had not seen the
 * change (another device made it after the scrub was chosen), a private
 * Inbox thought says so (`KEPT_NOTICE`): it names the place by id in
 * `note_about` and quotes nothing.
 *
 * A place that never held the text, or one that is gone with no history, is
 * left alone and reported in `skipped`; so is every place when the thought
 * already holds the mark and no earlier wording is stored, since then the
 * text is not known. A place that emptying the trash already removed is
 * recorded as erased, so every copy agrees on what the scrub covered. A
 * scrubbed node or step title also masks the note of every thought whose
 * note was about it or about a row under it; a notice an earlier scrub wrote
 * about it keeps its words, which quote nothing. A thought whose note is about
 * a scrubbed node or step, and whose own text holds a wording of the
 * scrubbed thought (an edit aimed there that went to the Inbox), loses those
 * copies as well, and is listed in `scrubbed` as a `thought_text` place.
 *
 * A scrub from a device that had not seen the trash emptied still runs when
 * the emptying removed the thought, for the places chosen with it: the
 * thought's own text went with the trash. No wording of it is left to check
 * a place against, so each chosen place is erased whole, with its history,
 * and a private Inbox thought says so (`ERASED_NOTICE`); one that another
 * device changed unseen keeps what it holds, as above. In every other case
 * a thought that is not there is `not_found`, and nothing is erased: a
 * scrub with no base (the HTTP API, the command line), or from a device that
 * had seen the emptying, names places nobody checked.
 *
 * Only the user may scrub; an agent or the system is `forbidden`. It cannot
 * be undone. Operation name `thought.scrub`.
 */
export function scrubThought(db: AtlasDb, ctx: OperationContext, input: ScrubThoughtInput): ScrubResult {
  const parsed = parseInput(scrubThoughtInputSchema, input);
  const result = mutate(db, ctx, 'thought.scrub', (tx): ScrubResult => {
    requireUser(tx.actor, tx.viewer);
    const thoughtId = parsed.thoughtId;
    const thought = getRow(tx.db, 'thoughts', { id: thoughtId });
    // A thought that emptying the trash removed (on another device, unseen
    // by the one that chose this scrub) has lost its text already, in the row
    // and in the log. The places chosen with it have not, so the scrub still
    // runs for them. A thought missing for any other reason is refused.
    const emptied = thought === undefined && emptiedUnseen(tx, thoughtId);
    if (thought === undefined && !emptied) {
      throw new RuleError('not_found', `No thought with id ${thoughtId}.`, { what: 'thought', id: thoughtId });
    }
    // Scrubbing a thought that is already scrubbed is not refused: a device
    // that runs its own queued scrub again after taking it out (rebase) finds
    // the thought already marked, and the record and rewrite still go out.
    const versions = thought === undefined ? [] : textVersions(tx.db, thoughtId, String(thought['text']));
    const known = versions.length > 0;
    // Every change to a row is gathered first and written once, so each row
    // the scrub touches has exactly one event of the scrub's: the rewrite
    // keeps that event's `after` as the row now is, and an earlier event of
    // the same scrub could still hold text a later change removed.
    const writes = new Map<string, { table: TableName; key: Row; row: Row; patch: Row }>();
    const change = (table: TableName, entityId: string, row: Row, patch: Row): void => {
      const id = `${table}\u0000${entityId}`;
      const existing = writes.get(id);
      if (existing) Object.assign(existing.patch, patch);
      else writes.set(id, { table, key: keyOf(table, entityId), row, patch: { ...patch } });
    };
    if (thought !== undefined) {
      change('thoughts', thoughtId, thought, thought['note'] !== null ? { text: SCRUBBED_MARK, note: SCRUBBED_MARK } : { text: SCRUBBED_MARK });
    }
    /** With the thought emptied away: what the chosen places held, the only wordings of the text left to compare with. */
    const held: string[] = [];
    /** With the thought emptied away: the chosen nodes and steps that are gone too, so nothing says what they held. */
    const goneRows: string[] = [];

    const seen = new Set<string>();
    const scrubbed: ScrubTargetRef[] = [];
    const keptCurrent: ScrubTargetRef[] = [];
    const skipped: (ScrubTargetRef & { reason: ScrubSkipReason })[] = [];
    const recorded: { kind: ScrubTargetKind; entityId: string }[] = [];
    /** Row ids to tell the user about: kept as they are, and changed where the scrubbing device had not seen. */
    const toTell: string[] = [];
    /** Row ids to tell the user about: a whole place in them was erased. */
    const erasedWhole = new Set<string>();
    for (const target of parsed.also) {
      const entityId = refEntityId(target);
      const key = `${target.kind}\u0000${entityId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (target.kind === 'alias') {
        const reason = scrubAlias(tx, entityId, versions, emptied);
        if (reason !== null) {
          skipped.push({ ...target, reason });
        } else {
          scrubbed.push(target);
          recorded.push({ kind: 'alias', entityId });
        }
        continue;
      }
      const { table, column } = PLACES[target.kind];
      if (table === 'thoughts' && entityId === thoughtId) {
        // The thought itself: its text and note are scrubbed in any case.
        scrubbed.push(target);
        continue;
      }
      if (emptied) {
        // Nothing is left to check the place against. It was checked on the
        // device that chose it, so it is erased whole, with its history. One
        // that another device changed since, unseen, may hold other text
        // now: that is kept, its history goes, and the user is told.
        const row = getRow(tx.db, table, keyOf(table, entityId));
        if (row === undefined) {
          if (!emptiedAway(tx.db, table, entityId) && !hasHistory(tx.db, table, entityId)) {
            skipped.push({ ...target, reason: 'gone' });
            continue;
          }
          if (table === 'nodes' || table === 'steps') goneRows.push(entityId);
        } else if (changedUnseen(tx, table, entityId, column)) {
          change(table, entityId, row, {});
          keptCurrent.push(target);
          toTell.push(entityId);
        } else {
          const value = row[column];
          const mark = markFor(table, column, row);
          if (typeof value === 'string') held.push(...(column === 'fields' ? fieldStrings(value) : [value]));
          const erases = mark !== undefined && typeof value === 'string' && value !== mark;
          change(table, entityId, row, erases ? { [column]: mark } : {});
          // An empty place loses nothing, and neither does one that already holds the mark.
          if (erases && value.trim() !== '') erasedWhole.add(entityId);
        }
        scrubbed.push(target);
        recorded.push({ kind: target.kind, entityId });
        continue;
      }
      if (!known) {
        skipped.push({ ...target, reason: 'text_unknown' });
        continue;
      }
      const row = getRow(tx.db, table, keyOf(table, entityId));
      const next = row === undefined ? null : scrubbedValue(tx, table, column, row, versions);
      const verified = next !== null || historyHolds(tx.db, table, entityId, column, versions);
      if (!verified && !(row === undefined && emptiedAway(tx.db, table, entityId))) {
        skipped.push({ ...target, reason: row === undefined && !hasHistory(tx.db, table, entityId) ? 'gone' : 'unverified' });
        continue;
      }
      if (row !== undefined && next !== null) {
        change(table, entityId, row, { [column]: next });
      } else if (row !== undefined) {
        // Only an earlier version held the text. What the place holds now is
        // kept, and its history goes; the row is logged so the rewrite has an
        // event of this scrub to stop at.
        change(table, entityId, row, {});
        keptCurrent.push(target);
        if (changedUnseen(tx, table, entityId, column)) toTell.push(entityId);
      }
      // A row that is gone keeps only its history to erase.
      scrubbed.push(target);
      recorded.push({ kind: target.kind, entityId });
    }

    const titles = recorded.filter((target) => target.kind === 'node_title' || target.kind === 'step_title').map((target) => target.entityId);
    const notes = thoughtsWithNotesAbout(tx.db, underAny(tx.db, titles), [thoughtId]);
    for (const id of notes) {
      const row = getRow(tx.db, 'thoughts', { id });
      if (row) change('thoughts', id, row, typeof row['note'] === 'string' ? { note: erasedNote(row['note']) } : {});
    }

    // Text aimed at an erased place that went to the Inbox instead (the place
    // was trashed, emptied, or changed level on another device) is a copy of
    // what was typed there: a thought whose note is about a scrubbed node or
    // step, and whose text holds a wording of the scrubbed thought, loses
    // those copies too. It is recorded as a place of its own, so every copy
    // and the log rewrite cover it.
    const erasedRows = recorded
      .filter((target) => target.kind !== 'alias' && ['nodes', 'steps'].includes(PLACES[target.kind].table))
      .map((target) => target.entityId);
    const wordings = emptied ? textsOf(held) : versions;
    const already = new Set(recorded.filter((target) => target.kind === 'thought_text').map((target) => target.entityId));
    for (const id of thoughtsWithNotesAbout(tx.db, underAny(tx.db, erasedRows), [thoughtId])) {
      if (already.has(id)) continue;
      const row = getRow(tx.db, 'thoughts', { id });
      if (!row || isNotice(row)) continue;
      let next = scrubbedValue(tx, 'thoughts', 'text', row, wordings);
      // With the thought and the place both emptied away, nothing says what
      // the text was. A thought the scrubbing device's own operation made
      // for that place (its edit, sent to the Inbox) is erased whole.
      if (next === null && emptied && goneRows.includes(String(row['note_about'])) && madeByOwnRedirect(tx, id)) next = SCRUBBED_MARK;
      if (next === null) continue;
      change('thoughts', id, row, { text: next });
      const copy = { kind: 'thought_text' as const, id };
      scrubbed.push(copy);
      recorded.push({ kind: copy.kind, entityId: id });
    }
    for (const write of writes.values()) writeScrubbed(tx, write.table, write.key, write.row, write.patch);

    // After the notes above are chosen, so a notice is not masked by the scrub that writes it.
    const tell = (notice: { readonly text: string; readonly note: string }, about: string): string =>
      String(
        insertRow(tx, 'thoughts', {
          id: tx.newId(),
          text: notice.text,
          captured_at: tx.now,
          source: 'app',
          status: 'inbox',
          privacy: 'none',
          note: notice.note,
          note_about: about,
        })['id'],
      );
    const notices = [...toTell.map((about) => tell(KEPT_NOTICE, about)), ...[...erasedWhole].map((about) => tell(ERASED_NOTICE, about))];

    // Last, so the rewrite applies to every event above, the scrub's own included.
    recordEvent(tx, SCRUB_RECORD, thoughtId, null, {
      thought_id: thoughtId,
      targets: JSON.stringify(recorded),
      notes: JSON.stringify(notes),
    });
    const rows = recorded.filter((target): target is { kind: ScrubPlaceKind; entityId: string } => target.kind !== 'alias');
    forgetKeptInputs(
      tx.db,
      [
        { entity: 'thoughts', entityId: thoughtId },
        ...rows.map((target) => ({ entity: PLACES[target.kind].table, entityId: target.entityId })),
        ...notes.map((id) => ({ entity: 'thoughts', entityId: id })),
      ],
      [thoughtId, ...rows.map((target) => target.entityId.split('|')).flat()],
      wordings,
    );
    const eventsRewritten = eraseForOperation(tx.db, tx.opId);
    return { thoughtId, scrubbed, keptCurrent, skipped, notesMasked: notes, notices, eventsRewritten };
  });
  purgeFreedText(db);
  return result;
}

// ------------------------------------------------------- scrubs not yet seen

/** One place typed text sits: a column of a row. A list entry's id is `listId|nodeId`. */
export interface ScrubbedPlace {
  readonly table: string;
  readonly entityId: string;
  readonly column: string;
}

function placeKey(table: string, entityId: string, column: string): string {
  return `${table === 'steps' ? 'nodes' : table}\u0000${entityId}\u0000${column}`;
}

/**
 * Whether a scrub the device had not seen erased any of these places. It is
 * decided from the scrub records in the log and where they sit against the
 * device's base, never from what a place holds: the mark typed by hand is
 * only text, and a scrub the device had seen leaves the place free to edit.
 */
export function scrubbedUnseen(db: AtlasDb, seen: Seen, places: readonly ScrubbedPlace[]): boolean {
  if (places.length === 0) return false;
  const wanted = new Set(places.map((place) => placeKey(place.table, place.entityId, place.column)));
  const unseen = unseenEvents(db, seen);
  for (const event of selectRows(
    db,
    `SELECT e.after FROM events e WHERE e.entity = :record AND e.op = 'thought.scrub' AND ${unseen.sql}`,
    { record: SCRUB_RECORD, ...unseen.params },
  )) {
    const after = parseRow(event['after']);
    if (after === null) continue;
    let record: ScrubRecord;
    try {
      record = readScrubRecord(after);
    } catch {
      continue;
    }
    for (const row of record.rows) {
      for (const column of row.columns) if (wanted.has(placeKey(row.table, row.entityId, column))) return true;
    }
  }
  return false;
}

/** The typed-text columns of a stored row that hold a copy of the text, by the rule that offers scrub targets. */
export function columnsHolding(entity: string, row: Row, text: string): string[] {
  return textColumnsOf(entity).filter((column) => valueMatch(column, row[column], text) !== null);
}
