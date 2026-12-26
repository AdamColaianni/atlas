import { z } from 'zod';
import { resolveClock } from './clock.js';
import { parseInput, selectRows, type AtlasDb } from './events.js';
import { placeholders } from './internal.js';
import { requireThought } from './privacy.js';
import { listInbox } from './queries.js';
import { NODE_OF_DOC, privacyClause, selectNodes, thoughtOwnPrivacyClause, thoughtPrivacyClause } from './rows.js';
import { idSchema, type NodeView, type ReadOptions, type Viewer } from './types.js';

/**
 * Finding the existing node a new thought repeats. Three stages:
 *
 * 1. `tokenize` reduces text to comparable words. Of a long text only the
 *    start is read (`MATCH_TEXT_LIMIT`).
 * 2. The full-text index, the alias table, and the index's vocabulary (for
 *    near-miss spellings) produce candidate nodes without reading every row.
 * 3. `scoreMatch` scores each candidate's title against the thought and says
 *    why it matched.
 *
 * Matching by meaning is not done here. A connected agent supplies those
 * candidates through `extraCandidates`, and they are merged into the result.
 */

export const matchReasonSchema = z.enum(['same wording', 'close spelling', 'shares words', 'shorthand', 'same meaning']);
export type MatchReason = z.infer<typeof matchReasonSchema>;

const STOP_WORDS = new Set(
  'a an the to of and or for with on in at my me i it is be do get this that about from up out more some what how so'.split(
    ' ',
  ),
);

/**
 * The most characters the matcher reads of one text: the thought or query
 * being matched, and each stored thought it is compared with. Matching runs
 * on the request path, and without a limit its work grows with the length of
 * the text (and of every stored text it meets). A candidate is scored by its
 * title, which holds 500 characters at most and is made from a thought's
 * first line, and a capture is normally a line or a paragraph, so the start
 * of a long text is the part that can match. 2,000 characters is four times
 * the longest title. A text no longer than this is read whole, exactly as
 * before. The stored text is never cut: this limits what is read, not what
 * is kept.
 */
export const MATCH_TEXT_LIMIT = 2000;

const OUTER_SPACE = /^[ \t\n\r]+|[ \t\n\r]+$/g;

/**
 * How many of a text's distinct long words (five letters or more) are
 * looked up among indexed words one typo away. A line or a paragraph has
 * far fewer; the first hundred of a longer text are used.
 */
export const MATCH_TYPO_WORDS = 100;

export interface MatchText {
  /** The part that is read word by word. */
  readonly read: string;
  /** What is left unread: empty unless the text is long. */
  readonly rest: string;
  /** The text is long and has no white space within the limit, so `read` ends inside a word. */
  readonly cutInWord: boolean;
}

/**
 * The part of a text the matcher reads, and what it leaves unread. White
 * space around the text is not counted. A long text is read up to the last
 * whole word within `MATCH_TEXT_LIMIT`; with no white space there, it is cut
 * at the limit, inside a word (`cutInWord`), and such a text is the same
 * wording as another only when the two are the same text.
 */
export function matchText(text: string): MatchText {
  const whole = text.replace(OUTER_SPACE, '');
  if (whole.length <= MATCH_TEXT_LIMIT) return { read: whole, rest: '', cutInWord: false };
  const window = whole.slice(0, MATCH_TEXT_LIMIT + 1);
  const lastSpace = Math.max(window.lastIndexOf(' '), window.lastIndexOf('\n'), window.lastIndexOf('\t'), window.lastIndexOf('\r'));
  const read = lastSpace > 0 ? window.slice(0, lastSpace) : window.slice(0, MATCH_TEXT_LIMIT);
  return { read, rest: whole.slice(read.length), cutInWord: lastSpace <= 0 };
}

/** Scores given to the fixed cases. Word-overlap scores fall between 0.45 and about 1.4. */
const SAME_WORDING_SCORE = 3;
const DEFAULT_EXTERNAL_SCORE = 1;

/**
 * Lowercases, drops punctuation and filler words, and trims a trailing
 * "ing", "ed", or "s" from words longer than four letters.
 */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9$\- ]/g, ' ')
    .split(/\s+/)
    .filter((word) => word !== '' && !STOP_WORDS.has(word))
    .map((word) => (word.length > 4 ? word.replace(/(ing|ed|s)$/, '') : word));
}

/**
 * Edit distance between two words, for telling whether they are one typo
 * apart. Words whose lengths differ by more than one return 9 without being
 * compared.
 */
export function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 1) return 9;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      row[j] = Math.min((previous[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, substitution);
    }
    previous = row;
  }
  return previous[b.length] ?? 0;
}

/**
 * Whether two words are one edit apart at most (a letter changed, added, or
 * left out): what `editDistance(a, b) <= 1` says, found in one pass and with
 * nothing allocated, since it runs for every indexed word.
 */
export function withinOneEdit(a: string, b: string): boolean {
  if (a.length > b.length) return withinOneEdit(b, a);
  if (b.length - a.length > 1) return false;
  let at = 0;
  while (at < a.length && a.charCodeAt(at) === b.charCodeAt(at)) at++;
  if (at === a.length) return true;
  // The first difference is a changed letter (same length) or a letter `b` has and `a` lacks; the rest must agree.
  const skip = a.length === b.length ? 1 : 0;
  for (let i = at + skip, j = at + 1; j < b.length; i++, j++) {
    if (a.charCodeAt(i) !== b.charCodeAt(j)) return false;
  }
  return true;
}

function isCloseSpelling(a: string, b: string): boolean {
  return a.length >= 5 && b.length >= 5 && withinOneEdit(a, b);
}

/** A word and every word made by leaving one letter out of it. Two words one edit apart share one of these. */
function nearForms(word: string): string[] {
  const forms = [word];
  for (let i = 0; i < word.length; i++) forms.push(word.slice(0, i) + word.slice(i + 1));
  return forms;
}

/** Shorthand term to its expansions, each expansion already tokenized. */
export type AliasTable = ReadonlyMap<string, readonly (readonly string[])[]>;

export function loadAliases(db: AtlasDb): AliasTable {
  const table = new Map<string, string[][]>();
  for (const row of selectRows(db, `SELECT term, expansion FROM aliases`)) {
    const term = String(row['term']);
    const expansion = tokenize(String(row['expansion']));
    if (expansion.length === 0) continue;
    table.set(term, [...(table.get(term) ?? []), expansion]);
  }
  return table;
}

export interface ScoreInput {
  readonly titleTokens: readonly string[];
  /** Tokens of the area and topic the node lives in. A hit there counts half. */
  readonly contextTokens: readonly string[];
  readonly isTask: boolean;
  readonly repeatCount: number;
}

export interface Score {
  readonly score: number;
  readonly reason: MatchReason;
}

/**
 * Scores one candidate title against the thought's tokens, or returns null
 * when they do not match well enough to show.
 */
export function scoreMatch(query: readonly string[], candidate: ScoreInput, aliases: AliasTable): Score | null {
  const title = candidate.titleTokens;
  if (query.length === 0 || title.length === 0) return null;
  if (title.join(' ') === query.join(' ')) return { score: SAME_WORDING_SCORE, reason: 'same wording' };

  let hits = 0;
  let reason: MatchReason = 'shares words';
  for (const word of query) {
    if (title.includes(word)) {
      hits += 1;
    } else if (candidate.contextTokens.includes(word)) {
      hits += 0.5;
    } else if (aliases.get(word)?.some((expansion) => expansion.every((part) => title.includes(part)))) {
      hits += 1;
      reason = 'shorthand';
    } else if (title.some((other) => isCloseSpelling(word, other))) {
      hits += 0.9;
      if (reason === 'shares words') reason = 'close spelling';
    }
  }
  const share = hits / query.length;
  if (share < 0.45 || hits < 0.9) return null;
  const score =
    share +
    (candidate.isTask ? 0.2 : 0) +
    Math.min(0.2, candidate.repeatCount * 0.03) -
    (title.length > 12 ? 0.15 : 0);
  return { score, reason };
}

export const externalCandidateSchema = z.object({
  nodeId: idSchema,
  reason: matchReasonSchema.default('same meaning'),
  /** Same wording scores 3; word overlap scores between 0.45 and about 1.4. */
  score: z.number().min(0).max(10).default(DEFAULT_EXTERNAL_SCORE),
});
export type ExternalCandidate = z.input<typeof externalCandidateSchema>;

export const findMatchesInputSchema = z
  .object({
  /** The text to match. Give this or `thoughtId`. */
  text: z.string().optional(),
  /** Match the text of this thought instead. */
  thoughtId: idSchema.optional(),
  limit: z.number().int().min(1).max(50).default(4),
  /** Candidates found elsewhere, for example by an agent matching on meaning. */
  extraCandidates: z.array(externalCandidateSchema).default([]),
  /** Nodes to leave out, for example the one being edited. */
  excludeNodeIds: z.array(idSchema).default([]),
  })
  .refine((input) => (input.text === undefined) !== (input.thoughtId === undefined), 'Give the text to match, or a thought id, not both.');
export type FindMatchesInput = z.input<typeof findMatchesInputSchema>;

export interface MatchCandidate {
  readonly node: NodeView;
  /** Where it lives: `Area › Topic`. */
  readonly address: string;
  readonly reason: MatchReason;
  readonly score: number;
  /** Finished. The caller can offer "do it again". */
  readonly done: boolean;
  readonly doneAt: string | null;
  /** Archived itself or inside something archived. */
  readonly archived: boolean;
  /** `local` came from this module; `external` was supplied by the caller. */
  readonly origin: 'local' | 'external';
}

function quote(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

/** A long word of the full-text index, as the matcher compares it: its stem, and the stem's near forms. */
interface IndexedWord {
  readonly term: string;
  readonly stem: string;
  readonly forms: readonly string[];
}

/**
 * What every text matched in one call shares: the reader, today's date, the
 * shorthand table, and the index's long words. Each is read once, however
 * many texts the call matches, and the long words only when a text has one.
 */
interface Matcher {
  readonly db: AtlasDb;
  readonly viewer: Viewer | undefined;
  readonly today: string;
  readonly aliases: AliasTable;
  /** The indexed words of five letters or more whose stem is that long too, in the index's order. */
  longWords(): readonly IndexedWord[];
}

function matcher(db: AtlasDb, options: ReadOptions): Matcher {
  let words: IndexedWord[] | null = null;
  return {
    db,
    viewer: options.viewer,
    today: resolveClock(db, options.now).today,
    aliases: loadAliases(db),
    longWords() {
      if (words === null) {
        words = [];
        for (const row of selectRows(db, `SELECT term FROM search_vocab WHERE length(term) >= 5`)) {
          const term = String(row['term']);
          const stem = tokenize(term)[0];
          if (stem !== undefined && stem.length >= 5) words.push({ term, stem, forms: nearForms(stem) });
        }
      }
      return words;
    },
  };
}

/**
 * Builds the full-text query that gathers candidates: every word of the
 * thought as a prefix, the words its shorthand expands to, and indexed words
 * one typo away from a word of the thought.
 */
function candidateQuery(shared: Matcher, query: readonly string[]): string | null {
  const { aliases } = shared;
  const prefixes = new Set<string>();
  const exact = new Set<string>();
  const addPieces = (token: string): void => {
    for (const piece of token.split(/[^a-z0-9]+/)) if (piece !== '') prefixes.add(piece);
  };
  for (const word of query) {
    addPieces(word);
    for (const expansion of aliases.get(word) ?? []) expansion.forEach(addPieces);
  }
  // The thought's long words, each once, up to `MATCH_TYPO_WORDS`, under each of their near forms. An indexed word
  // one typo away shares a near form with one of them, so each indexed word costs a few lookups, however many
  // words the thought has.
  const near = new Map<string, string[]>();
  const long = new Set<string>();
  for (const word of query) {
    if (word.length < 5 || long.has(word)) continue;
    if (long.size === MATCH_TYPO_WORDS) break;
    long.add(word);
    for (const form of nearForms(word)) {
      const words = near.get(form);
      if (words === undefined) near.set(form, [word]);
      else words.push(word);
    }
  }
  if (long.size > 0) {
    for (const { term, stem, forms } of shared.longWords()) {
      if (forms.some((form) => near.get(form)?.some((word) => word !== stem && withinOneEdit(word, stem)))) exact.add(term);
    }
  }
  const terms = [...[...prefixes].map((piece) => `${quote(piece)}*`), ...[...exact].map(quote)];
  return terms.length === 0 ? null : `title : (${terms.join(' OR ')})`;
}

const CANDIDATE_POOL = 300;

/** What `matchText` leaves unread of a stored thought, trimmed. Read only for a long thought whose start matched. */
function restOfThought(db: AtlasDb, thoughtId: string): string {
  const row = selectRows(db, `SELECT text FROM thoughts WHERE id = :id`, { id: thoughtId })[0];
  return row === undefined ? '' : matchText(String(row['text'])).rest.trim();
}

/** The address without the node's own title: where it lives. */
function homeAddress(node: NodeView): string {
  if (node.kind === 'area') return '';
  if (node.kind === 'topic') return node.areaTitle;
  return `${node.areaTitle} › ${node.topicTitle ?? ''}`;
}

/**
 * Existing nodes a thought may repeat, best first. Finished and archived
 * nodes are included and flagged; trashed and merged-away nodes are not.
 */
export function findMatches(db: AtlasDb, input: FindMatchesInput, options: ReadOptions = {}): MatchCandidate[] {
  const parsed = parseInput(findMatchesInputSchema, input);
  let text = parsed.text ?? '';
  if (parsed.thoughtId !== undefined) {
    // A hidden thought is refused as missing.
    text = requireThought({ db, viewer: options.viewer }, parsed.thoughtId).text;
  }
  return matchesOf(matcher(db, options), text, parsed);
}

/** The most Inbox thoughts `findInboxMatches` matches in one call. */
export const INBOX_MATCHES_LIMIT = 200;

export const findInboxMatchesInputSchema = z.object({
  /** How many Inbox thoughts to pass over first, in the Inbox's order (oldest first). */
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(INBOX_MATCHES_LIMIT).default(INBOX_MATCHES_LIMIT),
});
export type FindInboxMatchesInput = z.input<typeof findInboxMatchesInputSchema>;

export interface InboxMatch {
  readonly thoughtId: string;
  /** The existing node the thought most likely repeats: the first of `findMatches` for it. Null when nothing matches. */
  readonly closest: MatchCandidate | null;
}

/**
 * The closest match of every thought in the Inbox, in the Inbox's order: for
 * each thought `listInbox` gives this reader, what `findMatches` with that
 * thought and a limit of one returns. The shorthand table and the index's
 * words are read once for the whole call. One call handles at most
 * `INBOX_MATCHES_LIMIT` thoughts; `offset` reaches the rest.
 *
 * The thoughts are the reader's Inbox and the matches are `findMatches`'s,
 * so an agent gets no thought and no node hidden from it.
 */
export function findInboxMatches(db: AtlasDb, input: FindInboxMatchesInput = {}, options: ReadOptions = {}): InboxMatch[] {
  const parsed = parseInput(findInboxMatchesInputSchema, input);
  const thoughts = listInbox(db, options).slice(parsed.offset, parsed.offset + parsed.limit);
  if (thoughts.length === 0) return [];
  const shared = matcher(db, options);
  return thoughts.map((thought) => ({
    thoughtId: thought.id,
    closest: matchesOf(shared, thought.text, { limit: 1, extraCandidates: [], excludeNodeIds: [] })[0] ?? null,
  }));
}

/** The matches of one text, with what the call shares. */
function matchesOf(
  shared: Matcher,
  text: string,
  parsed: Pick<z.output<typeof findMatchesInputSchema>, 'limit' | 'extraCandidates' | 'excludeNodeIds'>,
): MatchCandidate[] {
  const { db, aliases } = shared;
  const options = { viewer: shared.viewer };
  const today = { today: shared.today, viewer: shared.viewer };
  // Only the start of a long text is read (`MATCH_TEXT_LIMIT`), so the work does not grow with its length.
  const asked = matchText(text);
  const query = tokenize(asked.read);
  const wording = query.join(' ');
  const excluded = new Set(parsed.excludeNodeIds);
  const visible = `v.is_trashed = 0 AND v.merged_into IS NULL AND ${privacyClause(options.viewer)}`;
  const found = new Map<string, MatchCandidate>();

  const toCandidate = (node: NodeView, score: Score, origin: MatchCandidate['origin']): MatchCandidate => ({
    node,
    address: homeAddress(node),
    reason: score.reason,
    score: score.score,
    done: node.status === 'done',
    doneAt: node.doneAt,
    archived: node.isArchived,
    origin,
  });

  const ftsQuery = query.length === 0 ? null : candidateQuery(shared, query);
  if (ftsQuery !== null) {
    // The pool holds only what can lead to a match for this reader: filled first and tested after, it could be all
    // trashed, hidden, or unfiled things. The inner limit takes nothing away. It keeps the ranking a step of its own,
    // so the test runs down the ranked list and stops when the pool is full, and not on every document that matches.
    const hits = selectRows(
      db,
      `SELECT d.kind AS kind, d.ref_id AS ref_id
       FROM (
         SELECT s.kind, s.ref_id FROM search JOIN search_docs s ON s.doc_id = search.rowid
         WHERE search MATCH :query ORDER BY bm25(search), s.kind, s.ref_id LIMIT -1
       ) d
       WHERE (d.kind = 'node' OR EXISTS (SELECT 1 FROM thoughts t WHERE t.id = d.ref_id AND ${thoughtOwnPrivacyClause(options.viewer)}))
         AND EXISTS (SELECT 1 FROM node_view v WHERE v.id = ${NODE_OF_DOC} AND ${visible})
       LIMIT :pool`,
      { query: ftsQuery, pool: CANDIDATE_POOL },
    );
    const nodeIds = new Set<string>();
    const thoughtIds: string[] = [];
    for (const hit of hits) {
      if (hit['kind'] === 'node') nodeIds.add(String(hit['ref_id']));
      else thoughtIds.push(String(hit['ref_id']));
    }
    // A thought that was filed leads to its node. One worded the same way as
    // the new thought makes that node a same-wording match.
    const sameWordingNodes = new Set<string>();
    if (thoughtIds.length > 0) {
      const { sql, params } = placeholders('t', thoughtIds);
      // Of each stored thought, the same start is read. `trim` and `substr` leave one character past the limit, so
      // `matchText` cuts it where it would cut the whole text. SQLite's text functions stop at a NUL character and
      // count characters where JavaScript counts UTF-16 units, so only plain ASCII text with no NUL (as many
      // characters as bytes) is cut there; any other comes whole and `matchText` cuts it here.
      for (const row of selectRows(
        db,
        `SELECT t.id AS id, t.node_id AS node_id,
                CASE WHEN length(t.text) = length(CAST(t.text AS BLOB)) THEN substr(trim(t.text, :space), 1, :most) ELSE t.text END AS start
         FROM thoughts t LEFT JOIN node_view v ON v.id = t.node_id
         WHERE t.node_id IS NOT NULL AND t.id IN (${sql}) AND ${thoughtPrivacyClause(options.viewer)}`,
        { ...params, space: ' \t\n\r', most: MATCH_TEXT_LIMIT + 1 },
      )) {
        const nodeId = String(row['node_id']);
        nodeIds.add(nodeId);
        if (sameWordingNodes.has(nodeId)) continue;
        const stored = matchText(String(row['start']));
        if ((stored.rest === '') !== (asked.rest === '')) continue;
        // A cut inside a word says nothing about the words on either side of it: then the starts must be the same text.
        const startsAlike = asked.cutInWord || stored.cutInWord ? stored.read === asked.read : tokenize(stored.read).join(' ') === wording;
        if (!startsAlike) continue;
        // Two long texts that start alike are the same wording only when the rest, which is not read word by word, is the same text.
        if (asked.rest === '' || restOfThought(db, String(row['id'])) === asked.rest.trim()) sameWordingNodes.add(nodeId);
      }
    }
    const { sql, params } = placeholders('n', [...nodeIds]);
    for (const node of selectNodes(db, `v.id IN (${sql}) AND ${visible}`, params, today)) {
      if (excluded.has(node.id)) continue;
      const score = sameWordingNodes.has(node.id)
        ? { score: SAME_WORDING_SCORE, reason: 'same wording' as const }
        : scoreMatch(
            query,
            {
              titleTokens: tokenize(node.title),
              contextTokens: tokenize(homeAddress(node)),
              isTask: node.itemType === 'task',
              repeatCount: node.repeatCount,
            },
            aliases,
          );
      if (score !== null) found.set(node.id, toCandidate(node, score, 'local'));
    }
  }

  if (parsed.extraCandidates.length > 0) {
    const wanted = parsed.extraCandidates.filter((extra) => !excluded.has(extra.nodeId));
    const { sql, params } = placeholders('x', wanted.map((extra) => extra.nodeId));
    const nodes = new Map(selectNodes(db, `v.id IN (${sql}) AND ${visible}`, params, today).map((node) => [node.id, node]));
    for (const extra of wanted) {
      const node = nodes.get(extra.nodeId);
      const existing = found.get(extra.nodeId);
      if (!node || (existing && existing.score >= extra.score)) continue;
      found.set(node.id, toCandidate(node, { score: extra.score, reason: extra.reason }, 'external'));
    }
  }

  return [...found.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(a.done) - Number(b.done) ||
        Number(a.archived) - Number(b.archived) ||
        b.node.updatedAt.localeCompare(a.node.updatedAt) ||
        a.node.id.localeCompare(b.node.id),
    )
    .slice(0, parsed.limit);
}
