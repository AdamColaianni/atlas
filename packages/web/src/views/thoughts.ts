import { INBOX_MATCHES_LIMIT, scrubTargetRef, type AtlasEvent, type MatchCandidate, type MatchReason, type ScrubTarget, type ScrubTargetKind, type ScrubTargetRef } from '@atlas/core/browser';
import { useMemo } from 'react';
import { SCRUBBED_MARK } from '../core-values.js';
import { SKIP, useRead, useReadMany, useRun } from '../data/hooks.js';
import type { RunOutcome } from '../data/runtime.js';
import type { InstantValue } from '../format/dates.js';
import { useRowContext } from './context.js';
import { historyOf, rowOf, thoughtCard, viewModel, type Destination, type HistoryEntry, type NodeRow, type RowContext, type ThoughtCard, type ViewModel } from './shapes.js';

// --------------------------------------------------------------- matches

/** An existing node a thought may repeat. */
export interface MatchCard {
  readonly row: NodeRow;
  /** Why it matched, as core says it. */
  readonly reason: MatchReason;
  /** The same, to show: "Same wording", "Close spelling", "Shares words", "Your shorthand", "Same meaning". */
  readonly reasonLabel: string;
  readonly score: number;
  /** Finished: choosing "same" still counts the repeat, and "do it again" can be offered. */
  readonly done: boolean;
  readonly doneAt: InstantValue | null;
  readonly archived: boolean;
}

const REASON_LABELS: Readonly<Record<MatchReason, string>> = {
  'same wording': 'Same wording',
  'close spelling': 'Close spelling',
  'shares words': 'Shares words',
  shorthand: 'Your shorthand',
  'same meaning': 'Same meaning',
};

export function matchCard(match: MatchCandidate, context: RowContext): MatchCard {
  return {
    row: rowOf(match.node, context),
    reason: match.reason,
    reasonLabel: REASON_LABELS[match.reason],
    score: match.score,
    done: match.done,
    doneAt: match.doneAt === null ? null : context.format.instant(match.doneAt),
    archived: match.archived,
  };
}

// --------------------------------------------------------------- actions

export interface ThoughtActions {
  /** Moves an Inbox thought to the trash. `returnToInbox` brings it back. */
  trash(thoughtId: string): Promise<RunOutcome<'trashThought'>>;
  /** Changes the wording. Every earlier wording stays in history. */
  edit(thoughtId: string, text: string): Promise<RunOutcome<'editThought'>>;
  /** Hides the thought from agents, or shows it again. */
  setPrivate(thoughtId: string, isPrivate: boolean): Promise<RunOutcome<'setThoughtPrivacy'>>;
  /** Puts a resolved or trashed thought back in the Inbox. */
  returnToInbox(thoughtId: string): Promise<RunOutcome<'returnThoughtToInbox'>>;
  /**
   * Removes a secret captured by mistake: the thought's text, and the places
   * in `also`, are replaced by a mark here and in history. It cannot be undone.
   */
  scrub(thoughtId: string, also?: readonly ScrubTargetRef[]): Promise<RunOutcome<'scrubThought'>>;
}

export function useThoughtActions(): ThoughtActions {
  const { run } = useRun();
  return useMemo(
    (): ThoughtActions => ({
      trash: (thoughtId) => run('trashThought', { thoughtId }),
      edit: (thoughtId, text) => run('editThought', { thoughtId, text }),
      setPrivate: (thoughtId, isPrivate) => run('setThoughtPrivacy', { thoughtId, privacy: isPrivate ? 'none' : null }),
      returnToInbox: (thoughtId) => run('returnThoughtToInbox', { thoughtId }),
      scrub: (thoughtId, also = []) => run('scrubThought', { thoughtId, also: [...also] }),
    }),
    [run],
  );
}

/** When each thought's text was erased, by its id, from the events that recorded it. */
export function scrubTimes(events: readonly AtlasEvent[]): ReadonlyMap<string, string> {
  return new Map(events.filter((event) => event.op === 'thought.scrub' && event.entity === 'thoughts').map((event) => [event.entityId, event.at]));
}

// ----------------------------------------------------------------- inbox

export interface InboxEntry extends ThoughtCard {
  /** The existing node it most likely repeats: the proposed address. Null when nothing matches. */
  readonly closest: MatchCard | null;
  /**
   * Where the whole entry leads: the Inbox with this thought's panel open
   * (`useThoughtView`). Place and Move to Trash are the entry's own two controls
   * and do not open it.
   */
  readonly to: Destination;
  /** It can be placed: its text was not erased. */
  readonly canPlace: boolean;
}

export interface InboxData {
  /** Oldest first. */
  readonly thoughts: readonly InboxEntry[];
  readonly count: number;
}

export type InboxView = ViewModel<InboxData, ThoughtActions>;

/** Unsorted thoughts, each with the place it most likely belongs. Placing one goes through capture (`useCapture().actions.beginFor`). */
export function useInboxView(): InboxView {
  const { context, reads } = useRowContext();
  const inbox = useRead('listInbox');
  // One read for every thought's closest match, sent beside the Inbox's own. Core handles a bounded run of the Inbox a call, so a longer Inbox takes one read more for each further run.
  const runs = Math.max(1, Math.ceil((inbox.data?.length ?? 0) / INBOX_MATCHES_LIMIT));
  const matches = useReadMany(
    'findInboxMatches',
    useMemo(() => Array.from({ length: runs }, (_, run) => ({ offset: run * INBOX_MATCHES_LIMIT })), [runs]),
  );
  const erased = useReadMany(
    'listVisibleEvents',
    useMemo(() => (inbox.data ?? []).filter((thought) => thought.text === SCRUBBED_MARK).map((thought) => ({ entity: 'thoughts', entityId: thought.id, all: true as const })), [inbox.data]),
  );
  const actions = useThoughtActions();
  return useMemo(
    () =>
      viewModel([...reads, inbox, ...matches], actions, (): InboxData | null => {
        if (context === null || inbox.data === undefined) return null;
        const scrubbed = scrubTimes(erased.flatMap((read) => read.data ?? []));
        const closest = new Map(matches.flatMap((read) => read.data ?? []).map((match) => [match.thoughtId, match.closest]));
        const thoughts = inbox.data.map((thought): InboxEntry => {
          const best = closest.get(thought.id) ?? null;
          const card = thoughtCard(thought, context, scrubbed.get(thought.id));
          return { ...card, closest: best === null ? null : matchCard(best, context), to: { route: { name: 'inbox' }, selected: thought.id }, canPlace: !card.scrubbed };
        });
        return { thoughts, count: thoughts.length };
      }),
    [reads, context, inbox, matches, erased, actions],
  );
}

// --------------------------------------------------------- thought panel

export interface ThoughtPanelData {
  readonly thought: ThoughtCard;
  /** "Inbox thought", "Trashed thought", or "Original thought". */
  readonly heading: string;
  /** The item it was filed under, when it was. An Inbox thought has none. */
  readonly filedUnder: NodeRow | null;
  /** The "AI agents can read" switch for the thought itself (`actions.setPrivate`). */
  readonly agentsCanRead: boolean;
  /** Its wording can be edited, and its text erased: it was not erased already. */
  readonly canEdit: boolean;
  readonly canErase: boolean;
  /** Everything that happened to it, newest first: captured, reworded, made private, erased. */
  readonly history: readonly HistoryEntry[];
}

export type ThoughtPanelView = ViewModel<ThoughtPanelData, ThoughtActions>;

/**
 * One thought, for the panel that opens from an Inbox entry or from a
 * search result that is a loose thought: its words, its privacy switch, the
 * erase line, and its history.
 */
export function useThoughtView(thoughtId: string | null): ThoughtPanelView {
  const { context, reads } = useRowContext();
  const thought = useRead('getThought', thoughtId === null ? SKIP : { thoughtId });
  const events = useRead('listVisibleEvents', thoughtId === null ? SKIP : { entity: 'thoughts', entityId: thoughtId, all: true });
  const nodeId = thought.data?.nodeId ?? null;
  const node = useRead('getNodes', nodeId === null ? SKIP : { ids: [nodeId], includeTrashed: true });
  const actions = useThoughtActions();
  return useMemo(
    () =>
      viewModel([...reads, thought, events], actions, (): ThoughtPanelData | null => {
        if (context === null || thought.data === undefined || events.data === undefined) return null;
        const card = thoughtCard(thought.data, context, scrubTimes(events.data).get(thought.data.id));
        const under = nodeId === null ? undefined : node.data?.[nodeId];
        return {
          thought: card,
          heading: card.status === 'trashed' ? 'Trashed thought' : card.status === 'inbox' ? 'Inbox thought' : 'Original thought',
          filedUnder: under === undefined ? null : rowOf(under, context),
          agentsCanRead: !card.private,
          canEdit: !card.scrubbed,
          canErase: !card.scrubbed,
          history: historyOf(
            [...events.data].sort((a, b) => b.seq - a.seq),
            context,
          ),
        };
      }),
    [reads, context, thought, events, node.data, nodeId, actions],
  );
}

/** What the id in the address (`sel`) names, so the app knows which panel to open. */
export type PanelKind = 'none' | 'loading' | 'node' | 'thought' | 'missing';

/**
 * Whether the selected id is a node or a thought. An Inbox entry and a
 * loose thought in the search results open the thought panel; everything
 * else opens the item panel.
 */
export function usePanelKind(selected: string | null): PanelKind {
  const node = useRead('getNodes', selected === null ? SKIP : { ids: [selected], includeTrashed: true });
  const isNode = selected !== null && node.data !== undefined && node.data[selected] !== undefined;
  const thought = useRead('getThought', selected === null || node.data === undefined || isNode ? SKIP : { thoughtId: selected });
  if (selected === null) return 'none';
  if (node.data === undefined) return node.status === 'error' ? 'missing' : 'loading';
  if (isNode) return 'node';
  if (thought.data !== undefined) return 'thought';
  return thought.status === 'error' ? 'missing' : 'loading';
}

// ----------------------------------------------------------------- scrub

export interface ScrubPlace {
  /** What to pass in `also` to scrub this place too. */
  readonly ref: ScrubTargetRef;
  /** What the place holds now; null when the row is gone. */
  readonly text: string | null;
  /** A name for where it is: the node's title, or null. */
  readonly where: string | null;
  /** `exact`: the place holds the thought's text or its first line. `contains`: it holds it among other text. */
  readonly match: ScrubTarget['match'];
  /** `current`: the place holds it now. `history`: only an earlier version did. */
  readonly held: ScrubTarget['where'];
  readonly kind: ScrubTargetRef['kind'];
  /** What kind of place it is, in words: "Title", "Notes", "Field", "Link", "List name". */
  readonly label: string;
  /** `where` with the thought's own text masked ("•••"), so the confirm step does not show the secret again. Null when there is no name. */
  readonly maskedWhere: string | null;
}

const PLACE_LABELS: Readonly<Record<ScrubTargetKind, string>> = {
  node_title: 'Title',
  node_body: 'Notes',
  node_fields: 'Field',
  step_title: 'Text inside an item',
  thought_text: 'Another thought',
  thought_note: 'A note on a thought',
  link_label: 'Link label',
  link_ref: 'Link',
  list_entry_note: 'Note on a list entry',
  list_title: 'List name',
  period_title: 'Period name',
  attachment_filename: 'File name',
  attachment_path: 'File path',
  batch_summary: 'Summary of a batch of changes',
  alias: 'Shorthand',
};

/** The secret's own text, masked, wherever it stands in a name shown beside the choice. */
export function maskSecret(shown: string | null, secret: string): string | null {
  if (shown === null) return null;
  const whole = secret.trim();
  const firstLine = (whole.split('\n')[0] ?? '').trim();
  let masked = shown;
  for (const text of [whole, firstLine]) if (text !== '') masked = masked.split(text).join('•••');
  return masked;
}

export interface ScrubData {
  readonly thought: ThoughtCard;
  /** Erasing is still possible: the thought's text was not erased already. */
  readonly canErase: boolean;
  /** Other places the thought's text was copied to, for the user to choose from. */
  readonly places: readonly ScrubPlace[];
}

export type ScrubView = ViewModel<ScrubData, Pick<ThoughtActions, 'scrub'>>;

/** What a scrub of this thought would reach, before it is confirmed. */
export function useScrubView(thoughtId: string | null): ScrubView {
  const { context, reads } = useRowContext();
  const thought = useRead('getThought', thoughtId === null ? SKIP : { thoughtId });
  const targets = useRead('findScrubTargets', thoughtId === null ? SKIP : { thoughtId });
  const { scrub } = useThoughtActions();
  const actions = useMemo(() => ({ scrub }), [scrub]);
  return useMemo(
    () =>
      viewModel([...reads, thought, targets], actions, (): ScrubData | null => {
        if (context === null || thought.data === undefined || targets.data === undefined) return null;
        return {
          thought: thoughtCard(thought.data, context),
          canErase: thought.data.text !== SCRUBBED_MARK,
          places: targets.data.map((target) => ({
            ref: scrubTargetRef(target),
            text: target.text,
            where: target.nodeTitle,
            match: target.match,
            held: target.where,
            kind: target.kind,
            label: PLACE_LABELS[target.kind],
            maskedWhere: maskSecret(target.nodeTitle, thought.data?.text ?? ''),
          })),
        };
      }),
    [reads, context, thought, targets, actions],
  );
}
