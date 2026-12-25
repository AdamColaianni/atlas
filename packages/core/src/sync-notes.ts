import { itemTypeSchema, type ItemType } from './types.js';

/**
 * The notes on Inbox thoughts, written and read back in one place.
 *
 * A note holds two kinds of text: the policy's own words, which may name a
 * place by its address, and what someone typed, which is kept as typed. When
 * a place is removed for good its titles must leave the first kind and the
 * second must not change, so nothing may guess which is which from the words.
 *
 * Two things tell them apart instead:
 *
 * - Where each part of a note begins. A note grows by whole parts, and each
 *   write of it is in the log, so the parts are read from there (`partsOf`
 *   in trash-unseen.ts), never looked for in the text.
 * - The order inside a part. Every line that can name a place comes before
 *   the first typed character: the head (`PlaceWords` and an address), the
 *   reason, and the line for the topic a resolution named. `withoutPlaces`
 *   reads those from the front and stops there.
 *
 * `placeNote` and `laterNote` are the only writers of a part that can name a
 * node or step, and the compiler holds the policy to the words listed here.
 */

/** What an operation meant for a node or step was to do. The address follows. */
const PLACE_WORDS = [
  'Same as',
  'Part of',
  'A new item related to',
  'A new item for',
  'A new topic for',
  'A new project topic for',
  'Do again:',
  'A new title for',
  'New notes for',
  'Fields for',
  'A change to',
  'A new state for',
  'Project or not, for',
  'A move of',
  'A new place for',
  'Promote',
  'Demote',
  'Merge',
  'Archive',
  'Restore',
  'Trash',
  'A step of',
  'A new title for the step',
  'Tick the step',
  'Untick the step',
  'A new place for the step',
  'Remove the step',
  'Restore the step',
  'Done:',
  'Reopen',
  'Done once:',
  'Waiting on this, for',
  'A window for',
  'Clear the window of',
  'A deadline for',
  'Clear the deadline of',
  'A slip decision for',
  'A new list pinned to',
  'A note on a list entry for',
  'Off a list:',
  'A new place on a list for',
  'Do next:',
  'Off Do next:',
  'A link on',
  'A related link on',
  'Attached to',
] as const;

export type PlaceWords = (typeof PLACE_WORDS)[number] | `A new item (${ItemType}) for`;

/** Between the parts of an address (see `toNodeView`), and before a step's title. */
export const PART = ' › ';
/** What stands in a note for a place that is gone or cannot be named. */
export const SOMETHING_GONE = 'something no longer there';

const RELATED: PlaceWords = 'A new item related to';
const IN_TOPIC = 'In the topic it named: ';
/** Said when a related item named no topic, so the line after the reason always says which. */
const SAME_TOPIC = 'In the same topic.';
const LATER = ' it, typed later: ';

/** Added to a note kept because the emptying device had not seen it. */
export const EMPTIED_NOTE_KEPT =
  'The place this note was about was in the trash. The trash was emptied on another device that had not seen this note.';
/** The note on a thought sent back to the Inbox. */
export const EMPTIED_FILED_NOTE =
  'It was filed under something in the trash. The trash was emptied on another device that had not seen it there.';

export interface PlaceNote {
  /** What it was, with the address when there is one: "Part of Boat › Upkeep, as a step". */
  readonly head: string;
  /** What happened to the place, as a sentence. */
  readonly reason: string;
  /** For a related item: the address of the topic it named, or null when it named none. Undefined for anything else. */
  readonly topic?: string | null | undefined;
  /** The policy's other lines, which name no place. */
  readonly details: readonly string[];
  /** What was typed, last: nothing after it names a place. */
  readonly typed: readonly string[];
}

/** One part of a note: what an operation was meant to do, where, what happened there, and what was typed. */
export function placeNote(note: PlaceNote): string {
  const topic = note.topic === undefined ? [] : [note.topic === null ? SAME_TOPIC : `${IN_TOPIC}${note.topic}`];
  return [`${note.head}.`, note.reason, ...topic, ...note.details, ...note.typed].join('\n');
}

/** One part of a note: text typed later for something whose creation went to the Inbox. It names no place. */
export function laterNote(what: string, text: string, details: readonly string[]): string {
  return [`${what}${LATER}${text}`, ...details].join('\n');
}

export function escapePattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&');
}

const WORDS = [...PLACE_WORDS, ...itemTypeSchema.options.map((type): PlaceWords => `A new item (${type}) for`)]
  .sort((a, b) => b.length - a.length)
  .map(escapePattern)
  .join('|');
const AFTER = `(?:, as (?:a step|a note|${itemTypeSchema.options.join('|')}))?`;
/** The line after the head: a reason. Every other line that can follow a head starts with a word that is not one of these. */
const REASON = /\n(?:It|Its|The) /uy;
const IN_TRASH = /\n(?:It|Its item) is in the trash\.(?=\n|$)/uy;

/**
 * One part of a note with every place that `gone` matches taken out of the
 * lines that name places, and all else in it unchanged. `gone` is a pattern
 * for the full addresses of what was removed. A place under one of them that
 * is itself still there keeps the rest of its address. The line saying the
 * place is in the trash goes with its address, so a part read again may have
 * no reason.
 *
 * An older note for a related item has its topic line last, after the typed
 * title. It is known by having no topic line in front, and the line is read
 * from the end of the part.
 */
export function withoutPlaces(part: string, gone: string): string {
  if (new RegExp(`^(?:${WORDS})${LATER}`, 'u').test(part)) return part;
  const words = new RegExp(`^(${WORDS}) `, 'u').exec(part);
  if (words === null) return part;

  let out = '';
  let at = 0;
  /** Copies up to `to` as it is. */
  const keep = (to: number): void => {
    out += part.slice(at, to);
    at = to;
  };
  /** Reads `lead`, then an address, at the current position; whether the whole address was one that is gone. */
  const take = (lead: string, end: string): boolean => {
    for (const [pattern, whole] of [
      [`(${lead})(?:something in |in )?(?:${gone}|${SOMETHING_GONE})(?=${end})`, true],
      [`(${lead}(?:something in |in )?)(?:${gone})(?=${PART})`, false],
    ] as const) {
      const found = new RegExp(pattern, 'uy');
      found.lastIndex = at;
      const match = found.exec(part);
      if (match === null) continue;
      out += `${match[1] ?? ''}${SOMETHING_GONE}`;
      at = found.lastIndex;
      return whole;
    }
    return false;
  };
  /** Moves past the end of the sentence being read: just after its ".", or to the end of the part. */
  const endSentence = (): void => {
    const end = part.indexOf('.\n', at);
    keep(end === -1 ? part.length : end + 1);
  };

  const headGone = take(`(?:${WORDS}) `, `${AFTER}\\.(?:\\n|$)`);
  endSentence();
  IN_TRASH.lastIndex = REASON.lastIndex = at;
  const trashed = headGone ? IN_TRASH.exec(part) : null;
  if (trashed !== null) at += trashed[0].length;
  else if (REASON.test(part)) {
    take('\\nIt was merged into |\\nIt became a step of ', '\\.(?:\\n|$)');
    endSentence();
  }

  if (part.startsWith(`\n${IN_TOPIC}`, at)) take(`\\n${IN_TOPIC}`, '\\n|$');
  else if (words[1] === RELATED && !part.startsWith(`\n${SAME_TOPIC}`, at)) {
    const last = new RegExp(`\\n${IN_TOPIC}(?=(?:${gone})(?:${PART}[^\\n]*)?$)`, 'u').exec(part.slice(at));
    if (last !== null) {
      keep(at + last.index);
      take(`\\n${IN_TOPIC}`, '$');
    }
  }
  keep(part.length);
  return out;
}
