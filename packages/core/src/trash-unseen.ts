import { TRASHED_THOUGHT, getRow, insertRow, logRowAsIs, selectRows, thoughtInTrash, updateRow, type AtlasDb, type Tx } from './events.js';
import type { VisibilityRefs } from './privacy.js';
import { erasedNote, SCRUBBED_MARK } from './scrub.js';
import { EMPTIED_FILED_NOTE, EMPTIED_NOTE_KEPT, escapePattern, PART, withoutPlaces } from './sync-notes.js';
import { refsReadable } from './sync-places.js';
import { unseenEvents } from './sync-seen.js';
import { fieldLines } from './sync-text.js';
import type { Row } from './types.js';

/**
 * What emptying the trash must not delete unseen.
 *
 * Emptying the trash deletes for real, but only what the user saw in the
 * trash on the device where they emptied it. A device says what it had
 * seen with its base (`Tx.baseSeq`, see `sync-seen.ts`). Anything another
 * device added or typed under the emptied nodes after that base was never on
 * that screen, so its text is kept: it goes to the Inbox, each piece as a
 * thought with a note that says the place was emptied. The note names
 * nothing that was erased. The rows themselves still go with the rest.
 *
 * - A node, step, link, or list-entry note made there unseen: its text.
 * - A node moved or merged in unseen, with everything under it: its text.
 * - A title, notes, fields, a step's title, a link's label, or a thought's
 *   wording typed unseen into something that was already there: the new text.
 * - A thought filed there unseen: the thought itself goes back to the Inbox,
 *   with its files.
 * - A note the server added unseen to a thought that goes, one in the trash
 *   itself included: what was added, since it may hold typed text that is
 *   nowhere else.
 * - A file attached unseen: its record moves to an Inbox thought.
 *
 * The same rule decides what is emptied at all (`trashedUnseen`): a node,
 * step, or thought another device put in the trash after the base was never seen there,
 * so it stays in the trash. And a note the server wrote on an Inbox thought
 * after the base, about something emptied, is kept, since it may hold typed
 * text that is nowhere else (`notesKeptUnseen`); it no longer names the place
 * by any title it has had, and no longer says it is in the trash.
 *
 * A rescued thought is private unless agents could read everything its text
 * was about, by the rule the conflict policy uses for the thoughts it writes.
 *
 * A change made any other way (HTTP, the command line) carries no base, and
 * nothing is rescued: everything in the trash goes, as it was asked.
 *
 * The same text ends in the Inbox whichever device reaches the server
 * first: when the trash is emptied first, the other device's operations
 * find their target gone and the conflict policy sends their text to the
 * Inbox (`sync-policy.ts`). Only the wording of the notes differs.
 */

export interface TrashRescue {
  /** Thoughts sent back to the Inbox: not to be deleted. */
  readonly keptThoughts: ReadonlySet<string>;
  /** Inbox thoughts written or sent back. */
  readonly sentToInbox: number;
}

const NONE: TrashRescue = { keptThoughts: new Set(), sentToInbox: 0 };

/** The second line of every note: what happened to the place. It names nothing. */
export const EMPTIED_NOTE = 'It was under something in the trash. The trash was emptied on another device that had not seen it.';
/** The same, for what was added to a thought that was in the trash itself. */
export const EMPTIED_THOUGHT_NOTE = 'The thought was in the trash. The trash was emptied on another device that had not seen this.';
export { EMPTIED_FILED_NOTE, EMPTIED_NOTE_KEPT } from './sync-notes.js';

/**
 * The trashed nodes, removed steps, and trashed thoughts the emptying device
 * never saw in the trash: the last change that put each there is one it had not seen (another
 * device trashed it, or restored it and trashed it again, after the base).
 * They are not emptied; they stay in the trash for the device to see. One
 * that sits under something the device did see trashed still goes with it.
 * Empty when the change did not come from a device.
 */
export function trashedUnseen(tx: Tx): {
  readonly nodes: ReadonlySet<string>;
  readonly steps: ReadonlySet<string>;
  readonly thoughts: ReadonlySet<string>;
} {
  const nodes = new Set<string>();
  const steps = new Set<string>();
  const thoughts = new Set<string>();
  if (tx.baseSeq === null) return { nodes, steps, thoughts };
  const unseen = unseenEvents(tx.db, { base: tx.baseSeq, deviceId: tx.deviceId });
  const filled = (column: string) => (json: string) => `(json_extract(${json}, '$.${column}') IS NOT NULL)`;
  for (const [entity, inTrash, into] of [
    ['nodes', filled('trashed_at'), nodes],
    ['steps', filled('removed_at'), steps],
    ['thoughts', thoughtInTrash, thoughts],
  ] as const) {
    // In `seq` order, so the last change that put each one in the trash decides.
    for (const event of selectRows(
      tx.db,
      `SELECT e.entity_id, ${unseen.sql} AS unseen FROM events e
       WHERE e.entity = '${entity}' AND e.after IS NOT NULL
         AND ${inTrash('e.after')}
         AND (e.before IS NULL OR NOT ${inTrash('e.before')})
       ORDER BY e.seq`,
      unseen.params,
    )) {
      const id = String(event['entity_id']);
      if (Number(event['unseen']) !== 0) into.add(id);
      else into.delete(id);
    }
  }
  return { nodes, steps, thoughts };
}

/** A title in an address that nothing records any more: it left the log when what bore it was emptied earlier. */
const UNKNOWN = '\u0000';

/**
 * The full addresses each emptied node and step has had, as a pattern for
 * `withoutPlaces`, made for one text: null when the text holds none of them.
 *
 * A note names a place as it was called when the note was written, and the
 * place, or anything above it, may have been renamed or moved since. So the
 * log is read for every title each has had, with what it sat under then, and
 * the same for everything above. A place that is still there is matched only
 * if it has an address one of the emptied ones has had, not for sharing a
 * title. Read before anything is removed, while the log holds the titles.
 */
function goneAddresses(
  db: AtlasDb,
  doomed: { readonly nodes: readonly string[]; readonly steps: readonly string[] },
): (text: string) => string | null {
  const ids = new Set([...doomed.nodes, ...doomed.steps]);
  /** For each node and step, the titles it has had and the parent it had under each. */
  const known = new Map<string, Map<string, { readonly title: string; readonly parent: string | null }>>();
  const read = new Set<string>();
  for (let next = [...ids]; next.length > 0; ) {
    const parents = new Set<string>();
    for (const id of next) read.add(id);
    for (const event of selectRows(
      db,
      `SELECT entity_id, before, after FROM events
       WHERE entity IN ('nodes', 'steps') AND entity_id IN (SELECT value FROM json_each(:ids))`,
      { ids: JSON.stringify(next) },
    )) {
      const id = String(event['entity_id']);
      for (const row of [parseRow(event['before']), parseRow(event['after'])]) {
        const title = row?.['title'];
        if (row === null || typeof title !== 'string' || title === '') continue;
        const above = row['item_id'] ?? row['parent_id'];
        const parent = typeof above === 'string' ? above : null;
        if (parent !== null) parents.add(parent);
        const names = known.get(id) ?? new Map<string, { title: string; parent: string | null }>();
        names.set(`${parent ?? ''}|${title}`, { title, parent });
        known.set(id, names);
      }
    }
    next = [...parents].filter((id) => !read.has(id));
  }
  return (text) => {
    /** The addresses of one node or step that the text may hold (few, however much is emptied). */
    const addressesOf = (id: string, depth: number): string[] => {
      // Area, topic, item, step: nothing sits deeper, so a longer chain only mixes places held at different times.
      if (depth > 3) return [];
      const names = known.get(id);
      if (names === undefined) return [UNKNOWN];
      const out = new Set<string>();
      for (const { title, parent } of names.values()) {
        const own = depth > 0 && title === SCRUBBED_MARK ? UNKNOWN : title;
        if (own !== UNKNOWN && !text.includes(own)) continue;
        for (const above of parent === null ? [''] : addressesOf(parent, depth + 1)) {
          const address = parent === null ? own : `${above}${PART}${own}`;
          if (address.includes(UNKNOWN) || text.includes(address)) out.add(address);
        }
      }
      return [...out];
    };
    const addresses = new Set([...ids].flatMap((id) => (known.has(id) ? addressesOf(id, 0) : [])));
    if (addresses.size === 0) return null;
    // Longest first, so none stops at a shorter one, and the ones known in full before the rest.
    return [...addresses]
      .sort((a, b) => Number(a.includes(UNKNOWN)) - Number(b.includes(UNKNOWN)) || b.length - a.length)
      .map((address) => address.split(UNKNOWN).map(escapePattern).join('[^\\n]+?'))
      .join('|');
  };
}

/**
 * The parts a thought's note was written in, each with the blank line before
 * it, so together they are the note. A note only grows, and each write of it
 * is an event, so a part ends where an earlier version of the note did. What
 * was typed is never read to find this out.
 *
 * The exception is a note an earlier version of Atlas kept when the trash was
 * emptied: it was written again whole, and its history erased. It is known by
 * the line added to it then, and is divided at its blank lines.
 */
function partsOf(db: AtlasDb, thoughtId: string, note: string): string[] {
  const ends = new Set<number>([note.length]);
  for (const event of selectRows(db, `SELECT after FROM events WHERE entity = 'thoughts' AND entity_id = :id AND after IS NOT NULL`, {
    id: thoughtId,
  })) {
    const was = parseRow(event['after'])?.['note'];
    if (typeof was === 'string' && was !== '' && note.startsWith(was) && note[was.length] === '\n') ends.add(was.length);
  }
  const parts: string[] = [];
  let from = 0;
  for (const end of [...ends].sort((a, b) => a - b)) {
    parts.push(note.slice(from, end));
    from = end;
  }
  return parts.flatMap((part) => (KEPT_WHOLE.test(part) ? part.split(BEFORE_PART) : [part]));
}

const KEPT_WHOLE = new RegExp(`[^\\n]\\n+(?:${[EMPTIED_NOTE_KEPT, EMPTIED_FILED_NOTE].map(escapePattern).join('|')})$`, 'u');
const BEFORE_PART = new RegExp(`(?=\\n\\n)|(?=\\n${escapePattern(EMPTIED_NOTE_KEPT)}$)`, 'u');

/** A note's parts with the addresses of what is being emptied taken out, and everything typed as it was. */
function reworded(db: AtlasDb, gone: (text: string) => string | null, thoughtId: string, note: string): string[] {
  const pattern = gone(note);
  return partsOf(db, thoughtId, note).map((part) => {
    if (pattern === null) return part;
    const text = part.replace(/^\n+/u, '');
    return `${part.slice(0, part.length - text.length)}${withoutPlaces(text, pattern)}`;
  });
}

/**
 * Writes a kept note, in its parts: one event for each, the last with the
 * rest of the change. Emptying the trash erases the note's earlier history,
 * and with it where each part ended, so the parts are logged again for the
 * next time a place the note names is emptied. None of these events holds a
 * title that was taken out.
 */
export function writeKeptNote(tx: Tx, thoughtId: string, parts: readonly string[], patch: Row = {}): void {
  const key = { id: thoughtId };
  let note = '';
  for (const part of parts.slice(0, -1)) {
    note += part;
    if (getRow(tx.db, 'thoughts', key)?.['note'] === note) logRowAsIs(tx, 'thoughts', key);
    else updateRow(tx, 'thoughts', key, { note });
  }
  updateRow(tx, 'thoughts', key, { ...patch, note: parts.join('') });
}

/** Which of these thoughts had their note written, or added to, where the emptying device had not seen it. */
function notesWrittenUnseen(tx: Tx, thoughtIds: readonly string[]): Set<string> {
  const written = new Set<string>();
  if (tx.baseSeq === null || thoughtIds.length === 0) return written;
  const unseen = unseenEvents(tx.db, { base: tx.baseSeq, deviceId: tx.deviceId });
  for (const event of selectRows(
    tx.db,
    `SELECT e.entity_id, e.before, e.after FROM events e
     WHERE e.entity = 'thoughts' AND e.entity_id IN (SELECT value FROM json_each(:ids)) AND e.after IS NOT NULL AND ${unseen.sql}`,
    { ids: JSON.stringify(thoughtIds), ...unseen.params },
  )) {
    const after = parseRow(event['after']);
    const before = parseRow(event['before']);
    if (typeof after?.['note'] === 'string' && (before?.['note'] ?? null) !== after['note']) written.add(String(event['entity_id']));
  }
  return written;
}

/**
 * The notes to keep, of the thoughts whose note is about something being
 * emptied (`note_about`): those the server wrote after the emptying device's
 * base, on another device's operation. Such a note can hold typed text that
 * is nowhere else (a step's title typed with a thought), so it is not erased
 * unseen. It is kept without the address of what was emptied, which the
 * device did see and asked to delete (`reworded`), and a line says why.
 * Returns the new note by thought id, in its parts (`writeKeptNote`). Read
 * before anything is removed. Empty when the change did not come from a device.
 */
export function notesKeptUnseen(
  tx: Tx,
  thoughtIds: readonly string[],
  doomed: { readonly nodes: readonly string[]; readonly steps: readonly string[] },
): Map<string, readonly string[]> {
  const kept = new Map<string, readonly string[]>();
  const written = notesWrittenUnseen(tx, thoughtIds);
  if (written.size === 0) return kept;

  const gone = goneAddresses(tx.db, doomed);
  for (const id of thoughtIds) {
    if (!written.has(id)) continue;
    const note = getRow(tx.db, 'thoughts', { id })?.['note'];
    if (typeof note !== 'string') continue;
    kept.set(id, [...reworded(tx.db, gone, id, note), `\n${EMPTIED_NOTE_KEPT}`]);
  }
  return kept;
}

interface Logged {
  readonly unseen: boolean;
  readonly before: Row | null;
  readonly after: Row | null;
}

function parseRow(value: unknown): Row | null {
  return typeof value === 'string' ? (JSON.parse(value) as Row) : null;
}

/** A node and a step with one id are one thing at different times. */
function thing(entity: string, id: string): string {
  return `${entity === 'steps' ? 'nodes' : entity}\u0000${id}`;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

const KIND_WORD: Readonly<Record<string, string>> = { area: 'A new area', topic: 'A new topic', item: 'A new item' };

export function rescueUnseen(
  tx: Tx,
  doomed: { readonly nodes: readonly string[]; readonly steps: readonly string[]; readonly thoughts: readonly string[] },
): TrashRescue {
  if (tx.baseSeq === null) return NONE;
  const db = tx.db;
  const nodeIds = JSON.stringify(doomed.nodes);
  const nodes = selectRows(
    db,
    `SELECT n.id, n.kind, n.title, n.body, n.fields, n.parent_id, n.merged_into
     FROM nodes n WHERE n.id IN (SELECT value FROM json_each(:ids)) ORDER BY n.id`,
    { ids: nodeIds },
  );
  const steps = selectRows(db, `SELECT id, item_id, title FROM steps WHERE id IN (SELECT value FROM json_each(:ids)) ORDER BY id`, {
    ids: JSON.stringify(doomed.steps),
  });
  const thoughts = selectRows(db, `SELECT * FROM thoughts WHERE id IN (SELECT value FROM json_each(:ids)) ORDER BY id`, {
    ids: JSON.stringify(doomed.thoughts),
  });
  const links = selectRows(
    db,
    `SELECT id, from_node, to_kind, to_ref, label FROM links
     WHERE from_node IN (SELECT value FROM json_each(:ids))
        OR (to_kind IN ('node', 'person') AND to_ref IN (SELECT value FROM json_each(:ids)))
     ORDER BY id`,
    { ids: nodeIds },
  );
  const entries = selectRows(
    db,
    `SELECT list_id, node_id, note FROM list_entries WHERE node_id IN (SELECT value FROM json_each(:ids)) ORDER BY list_id, node_id`,
    { ids: nodeIds },
  );
  const attachments = selectRows(
    db,
    `SELECT id, thought_id, node_id, filename FROM attachments
     WHERE node_id IN (SELECT value FROM json_each(:nodes)) OR thought_id IN (SELECT value FROM json_each(:thoughts)) ORDER BY id`,
    { nodes: nodeIds, thoughts: JSON.stringify(doomed.thoughts) },
  );

  // Every stored event about any of those rows, with whether the emptying device had seen it.
  const pairs: [string, string][] = [];
  for (const id of [...doomed.nodes, ...doomed.steps]) pairs.push(['nodes', id], ['steps', id]);
  for (const id of doomed.thoughts) pairs.push(['thoughts', id]);
  for (const link of links) pairs.push(['links', String(link['id'])]);
  for (const entry of entries) pairs.push(['list_entries', `${String(entry['list_id'])}|${String(entry['node_id'])}`]);
  for (const attachment of attachments) pairs.push(['attachments', String(attachment['id'])]);
  const unseen = unseenEvents(db, { base: tx.baseSeq, deviceId: tx.deviceId });
  const logs = new Map<string, Logged[]>();
  for (const event of selectRows(
    db,
    `SELECT e.entity, e.entity_id, e.before, e.after, ${unseen.sql} AS unseen
     FROM events e JOIN json_each(:pairs) p ON e.entity = json_extract(p.value, '$[0]') AND e.entity_id = json_extract(p.value, '$[1]')
     ORDER BY e.seq`,
    { pairs: JSON.stringify(pairs), ...unseen.params },
  )) {
    const key = thing(String(event['entity']), String(event['entity_id']));
    const log = logs.get(key) ?? [];
    log.push({ unseen: Number(event['unseen']) !== 0, before: parseRow(event['before']), after: parseRow(event['after']) });
    logs.set(key, log);
  }
  if (![...logs.values()].some((log) => log.some((event) => event.unseen))) return NONE;

  const logOf = (entity: string, id: string): readonly Logged[] => logs.get(thing(entity, id)) ?? [];
  /** Nothing about it had been seen: it was made after the device's base, by someone else. */
  const madeUnseen = (entity: string, id: string): boolean => {
    const log = logOf(entity, id);
    return log.length > 0 && log.every((event) => event.unseen);
  };
  /** What an unseen change last set a column to, or null when no unseen change wrote it. */
  const typedUnseen = (entity: string, id: string, column: string): { value: string; before: Row | null } | null => {
    let value: string | null = null;
    let before: Row | null = null;
    let first = true;
    for (const event of logOf(entity, id)) {
      if (!event.unseen || event.after === null) continue;
      const set = event.after[column] ?? null;
      if (event.before !== null && (event.before[column] ?? null) === set) continue;
      // The row as it was before the first unseen change is what the device had seen.
      if (first) before = event.before;
      first = false;
      value = typeof set === 'string' ? set : null;
    }
    return value === null ? null : { value, before };
  };

  /**
   * What unseen changes added to a thought's note that is still in it, in order. A note only grows, so each change
   * added what stands after the note as it was; one that wrote the note anew holds all of it.
   */
  const noteAddedUnseen = (id: string): string[] => {
    let added: string[] = [];
    for (const event of logOf('thoughts', id)) {
      if (event.after === null) continue;
      const was = typeof event.before?.['note'] === 'string' ? event.before['note'] : '';
      const now = typeof event.after['note'] === 'string' ? event.after['note'] : '';
      if (was === now) continue;
      const grew = now.startsWith(was);
      if (!grew) added = [];
      if (event.unseen) added.push(grew ? now.slice(was.length) : now);
    }
    return added.map((part) => part.trim()).filter((part) => part !== '' && part !== SCRUBBED_MARK);
  };

  // Nodes that came under the emptied ones unseen (made, moved in, or merged in), with everything under them.
  const arrived = new Set<string>();
  for (const node of nodes) {
    const id = String(node['id']);
    const cameIn = logOf('nodes', id).some(
      (event) =>
        event.unseen &&
        event.before !== null &&
        event.after !== null &&
        (event.before['parent_id'] !== event.after['parent_id'] ||
          (event.after['merged_into'] !== null && event.before['merged_into'] !== event.after['merged_into'])),
    );
    if (madeUnseen('nodes', id) || cameIn) arrived.add(id);
  }
  for (let grew = arrived.size > 0; grew; ) {
    grew = false;
    for (const node of nodes) {
      const id = String(node['id']);
      const above = [node['parent_id'], node['merged_into']].some((up) => typeof up === 'string' && arrived.has(up));
      if (above && !arrived.has(id)) {
        arrived.add(id);
        grew = true;
      }
    }
  }

  /**
   * The privacy of a rescued thought, by the rule the conflict policy uses
   * for the thoughts it writes (`refsReadable`, read before anything is
   * removed): private unless agents could read everything the text was about.
   * That is the node it sat on, the thought it reworded or was attached to, a
   * link's other end, a list and its area. Anything that cannot be judged
   * counts as private.
   */
  const privacyFor = (refs: VisibilityRefs): 'none' | null => (refsReadable(db, refs) ? null : 'none');
  const ids = (...values: unknown[]): string[] => values.filter((value): value is string => typeof value === 'string');
  /** The node a piece of text sat on; with no node to judge by, private. */
  const onNode = (nodeId: unknown): VisibilityRefs => ({ nodes: typeof nodeId === 'string' ? [nodeId] : [''] });
  let sentToInbox = 0;
  const toInbox = (
    typed: string,
    what: string,
    about: VisibilityRefs,
    { details = [], noteAbout = null, emptied = EMPTIED_NOTE }: { details?: readonly string[]; noteAbout?: string | null; emptied?: string } = {},
  ): string => {
    sentToInbox++;
    const row = insertRow(tx, 'thoughts', {
      id: tx.newId(),
      text: typed,
      captured_at: tx.now,
      source: tx.actor.startsWith('agent:') ? 'agent' : 'app',
      status: 'inbox',
      privacy: privacyFor(about),
      note: [`${what}.`, emptied, ...details].join('\n'),
      note_about: noteAbout,
    });
    return String(row['id']);
  };
  const fieldsOf = (value: unknown): Record<string, unknown> => {
    try {
      const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : {};
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };

  for (const node of nodes) {
    const id = String(node['id']);
    const title = text(node['title']);
    const body = text(node['body']);
    if (arrived.has(id)) {
      const typed = title === null ? body : body === null ? title : `${title}\n\n${body}`;
      const fields = fieldLines(fieldsOf(node['fields'])).map((line) => `Field ${line}`);
      if (typed !== null) toInbox(typed, KIND_WORD[String(node['kind'])] ?? 'Something new', onNode(id), { details: fields });
      else if (fields.length > 0) toInbox(fields.join('\n'), 'Fields', onNode(id));
      continue;
    }
    const newTitle = typedUnseen('nodes', id, 'title');
    if (newTitle !== null && text(newTitle.value) !== null) toInbox(newTitle.value, 'A new title', onNode(id));
    const newBody = typedUnseen('nodes', id, 'body');
    if (newBody !== null && text(newBody.value) !== null) toInbox(newBody.value, 'New notes', onNode(id));
    const newFields = typedUnseen('nodes', id, 'fields');
    if (newFields !== null) {
      const was = fieldsOf(newFields.before?.['fields']);
      const now = fieldsOf(newFields.value);
      const changed = Object.fromEntries(Object.entries(now).filter(([key, value]) => JSON.stringify(was[key]) !== JSON.stringify(value)));
      const lines = fieldLines(changed);
      if (lines.length > 0) toInbox(lines.join('\n'), 'Fields', onNode(id));
    }
  }

  for (const step of steps) {
    const id = String(step['id']);
    const itemId = step['item_id'];
    if (madeUnseen('steps', id) || (typeof itemId === 'string' && arrived.has(itemId))) {
      const title = text(step['title']);
      if (title !== null) toInbox(title, 'A new step', onNode(itemId));
      continue;
    }
    const newTitle = typedUnseen('steps', id, 'title');
    if (newTitle !== null && text(newTitle.value) !== null) toInbox(newTitle.value, 'A new title for a step', onNode(itemId));
  }

  for (const link of links) {
    const id = String(link['id']);
    const from = link['from_node'];
    const typedTarget = link['to_kind'] !== 'node' && link['to_kind'] !== 'person';
    const label = text(link['label']);
    // Both ends: a label on a link to something hidden says something about it.
    const ends: VisibilityRefs = { nodes: typedTarget ? ids(from) : [...ids(from), String(link['to_ref'])] };
    if (madeUnseen('links', id) || (typeof from === 'string' && arrived.has(from))) {
      const target = typedTarget ? text(link['to_ref']) : null;
      if (target !== null) toInbox(target, 'A link', ends, { details: label === null ? [] : [`Label: ${label}`] });
      else if (label !== null) toInbox(label, 'A label for a link', ends);
      continue;
    }
    const newLabel = typedUnseen('links', id, 'label');
    if (newLabel !== null && text(newLabel.value) !== null) toInbox(newLabel.value, 'A label for a link', ends);
  }

  for (const entry of entries) {
    const id = `${String(entry['list_id'])}|${String(entry['node_id'])}`;
    const note = text(entry['note']);
    if (note === null) continue;
    if (madeUnseen('list_entries', id) || arrived.has(String(entry['node_id'])) || typedUnseen('list_entries', id, 'note') !== null) {
      toInbox(note, 'A note on a list entry', { nodes: [String(entry['node_id'])], lists: [String(entry['list_id'])] });
    }
  }

  const removed = new Set([...doomed.nodes, ...doomed.steps]);
  const aboutGone = (thought: Row): boolean => removed.has(String(thought['note_about']));
  const noted = thoughts.filter(aboutGone).map((thought) => String(thought['id']));
  const notesUnseen = notesWrittenUnseen(tx, noted);
  const gone = notesUnseen.size === 0 ? () => null : goneAddresses(db, doomed);
  /** What a thought that goes was in: the trash itself, or something there. */
  const emptiedNoteFor = (thought: Row | undefined): string => (thought?.['status'] === TRASHED_THOUGHT ? EMPTIED_THOUGHT_NOTE : EMPTIED_NOTE);
  const keptThoughts = new Set<string>();
  for (const thought of thoughts) {
    const id = String(thought['id']);
    const nodeId = thought['node_id'];
    // The last change to where it is filed: unseen, and the emptying device never saw it there.
    // One in the trash itself is filed nowhere: that the device saw it there was settled by `trashedUnseen`.
    let filedUnseen = madeUnseen('thoughts', id) || (typeof nodeId === 'string' && arrived.has(nodeId));
    if (!filedUnseen && typeof nodeId === 'string') {
      for (const event of logOf('thoughts', id)) {
        if (event.after === null) continue;
        const moved = event.before === null || event.before['node_id'] !== event.after['node_id'] || event.before['step_id'] !== event.after['step_id'];
        if (moved) filedUnseen = event.unseen;
      }
    }
    if (filedUnseen) {
      // An older note about something emptied is treated here as `emptyTrash` treats the others, with the row's other
      // changes: erased when the emptying device had seen it, else kept without the place's address. No event this
      // writes may hold the old note, since the erasure of the note's history leaves the operation's own events.
      const old = typeof thought['note'] === 'string' ? thought['note'] : null;
      let earlier: readonly string[] = [];
      if (old !== null) {
        if (!aboutGone(thought)) earlier = partsOf(db, id, old);
        else if (notesUnseen.has(id)) earlier = reworded(db, gone, id, old);
        // Of an erased note only the system's own words are left, if it had any.
        else earlier = [erasedNote(old)].filter((left) => left !== SCRUBBED_MARK && left !== EMPTIED_FILED_NOTE);
      }
      writeKeptNote(tx, id, [...earlier, `${earlier.length === 0 ? '' : '\n\n'}${EMPTIED_FILED_NOTE}`], {
        status: 'inbox',
        resolution: null,
        node_id: null,
        step_id: null,
        // In the Inbox its own privacy is all that hides it, so it takes the privacy of where it was.
        ...(privacyFor(onNode(nodeId)) === 'none' ? { privacy: 'none' } : {}),
      });
      keptThoughts.add(id);
      sentToInbox++;
      continue;
    }
    const emptied = emptiedNoteFor(thought);
    const wording = typedUnseen('thoughts', id, 'text');
    if (wording !== null && text(wording.value) !== null) toInbox(wording.value, 'A new wording for a thought', { thoughts: [id] }, { emptied });
    const noteAbout = thought['note_about'];
    let added = noteAddedUnseen(id);
    if (added.length > 0 && aboutGone(thought)) {
      // It must not bring back the address of a place that is being erased with it.
      const pattern = gone(String(thought['note']));
      if (pattern !== null) added = added.map((part) => withoutPlaces(part, pattern));
    }
    if (added.length > 0) {
      toInbox(added.join('\n\n'), 'A note on a thought', { thoughts: [id] }, {
        noteAbout: typeof noteAbout === 'string' && !aboutGone(thought) ? noteAbout : null,
        emptied,
      });
    }
  }

  for (const attachment of attachments) {
    const id = String(attachment['id']);
    const thoughtId = attachment['thought_id'];
    const nodeId = attachment['node_id'];
    if (typeof thoughtId === 'string' && keptThoughts.has(thoughtId)) continue;
    if (!madeUnseen('attachments', id) && !(typeof nodeId === 'string' && arrived.has(nodeId))) continue;
    // As private as what the file was attached to: the node, or the thought with where it is filed.
    const owner: VisibilityRefs = typeof nodeId === 'string' ? onNode(nodeId) : { thoughts: [typeof thoughtId === 'string' ? thoughtId : ''] };
    const emptied = emptiedNoteFor(thoughts.find((thought) => thought['id'] === thoughtId));
    const moved = toInbox(`File: ${String(attachment['filename'])}`, 'A file', owner, { emptied });
    updateRow(tx, 'attachments', { id }, { thought_id: moved, node_id: null });
  }

  return { keptThoughts, sentToInbox };
}
