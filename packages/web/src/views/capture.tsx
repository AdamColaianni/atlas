import { ulid, type AreaKind, type AreaState, type ItemType, type NewNodeTarget, type NodeView, type OperationInput, type OperationName, type OperationResult } from '@atlas/core/browser';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { readCaptureDraft, writeCaptureDraft } from '../data/capture-draft.js';
import { opensPlaced } from '../data/device.js';
import { SKIP, useAtlas, useRead, useReadMany } from '../data/hooks.js';
import type { RunOutcome } from '../data/runtime.js';
import type { ReadSnapshot } from '../data/store.js';
import { facadeError, toFacadeError, type FacadeError } from '../facade/client.js';
import { ITEM_TYPES } from '../core-values.js';
import { useCommand } from '../interaction/interaction.js';
import type { MakeOptions } from './actions.js';
import { NEW_AREA_FORM, type NewAreaForm } from './areas.js';
import { useRowContext } from './context.js';
import { rowOf, thoughtCard, viewModel, type NodeRow, type ThoughtCard, type ViewModel } from './shapes.js';
import { matchCard, type MatchCard } from './thoughts.js';

/**
 * Capture: a thought typed anywhere, and the one question that places it.
 *
 * While the user types, the matches are core's (`findMatches` on the text), and
 * nothing is written. The thought is stored, exactly as typed, at the
 * moment of the answer: same, do it again, add to notes, link as new, new
 * here, or later. The screens make no checklist steps. An area or a topic
 * that matches is no repeat: the thought can be put in it (`destinationOf`).
 * When its own words match nothing useful (a bare link, say), the user can
 * type other words to look for (`setSearch`): the matches are then theirs, and
 * an answer still places the thought. Those words are stored nowhere.
 * Cancel writes nothing and keeps what is typed for the next time capture
 * opens, also after the app was closed (on the device; it never syncs);
 * only `discard` throws it away. The same flow places a thought already in
 * the Inbox (`beginFor`), where only the answer is written.
 *
 * Placing never moves the app: after an answer the view from before (the
 * Inbox, say) is still shown. Nothing here navigates.
 */

export interface PlaceArea {
  readonly id: string;
  readonly title: string;
  readonly topics: readonly { readonly id: string; readonly title: string; readonly isProject: boolean; readonly defaultType: ItemType | null }[];
}

/** `topicId` when no topic may be suggested: one has to be chosen. */
const NO_TOPIC = '';

/** What was picked in the place fields; what was left alone is absent. */
export interface PlaceChoice {
  readonly areaId?: string;
  readonly topicId?: string;
  readonly itemType?: ItemType;
}

/**
 * Where "Place as new" puts the thing and what type it gets: what was picked,
 * and for the rest the home of the first match, else the first place there
 * is, with the topic's own type. An area picked by hand keeps the first
 * match's topic only when it is in that area.
 */
export function choosePlace(
  data: Pick<CaptureData, 'places' | 'matches' | 'typeChoices'>,
  choice: PlaceChoice = {},
): { readonly area: PlaceArea | null; readonly topic: PlaceArea['topics'][number] | null; readonly itemType: ItemType | null } {
  const like = data.matches[0]?.row.node;
  const area = data.places.find((one) => one.id === (choice.areaId ?? like?.areaId)) ?? (choice.areaId === undefined ? data.places[0] : undefined);
  const topic = area?.topics.find((one) => one.id === (choice.topicId ?? like?.topicId)) ?? (choice.topicId === undefined ? area?.topics[0] : undefined);
  return { area: area ?? null, topic: topic ?? null, itemType: choice.itemType ?? topic?.defaultType ?? data.typeChoices[0] ?? null };
}

/**
 * Which of an area's topics a new thing goes in when only the area was said:
 * one whose own type is the thing's type, before any project topic, and for a
 * task the one called "To-dos" before any other. With none of that type, the
 * first topic. Null for an area with no topics.
 */
export function topicFor(topics: PlaceArea['topics'], itemType: ItemType): PlaceArea['topics'][number] | null {
  const fitting = topics.filter((topic) => !topic.isProject && (topic.defaultType ?? 'task') === itemType);
  return (itemType === 'task' ? fitting.find((topic) => topic.title === 'To-dos') : undefined) ?? fitting[0] ?? topics[0] ?? null;
}

/** A match that is an area or a topic: "Put in this area" and "Put in this topic", in place of Same, Add to notes, and Link as new. */
export interface MatchDestination {
  /** "Put in this area" or "Put in this topic". `actions.putIn` with the match's id does it, at once. */
  readonly label: string;
  /** It was pressed, and the area has no topic to put anything in, or only finished projects: the place fields hold the area, for a topic to be chosen or made there. */
  readonly picked: boolean;
  /** It can be put there: neither archived nor gone. While the places are read, nothing is said against it. */
  readonly available: boolean;
}

/** How a match is offered as a place. Null for an item, which is answered. */
export function destinationOf(data: Pick<CaptureData, 'places' | 'placesRead' | 'choice'>, match: MatchCard): MatchDestination | null {
  const { kind, node } = match.row;
  if (kind === 'item') return null;
  const place = data.places.find((one) => one.id === (kind === 'area' ? node.id : node.areaId));
  return {
    label: kind === 'area' ? 'Put in this area' : 'Put in this topic',
    picked: kind === 'area' && data.choice.areaId === node.id && (place?.topics.length === 0 || data.choice.topicId === NO_TOPIC),
    available: !match.archived && (data.placesRead.status !== 'ready' || place !== undefined),
  };
}

/** Where the last answer put the thought, to say once capture has closed. */
export interface PlacedNotice {
  /** "Placed in Garden › To buy." */
  readonly message: string;
  /** The item it went to or became, to open beside the current screen. Null when there is none, for an Inbox thought (the Inbox goes on), and when "Open the new item after placing a thought" is off on this device. */
  readonly openId: string | null;
}

/** "You finished this. Do it again?", offered after "same" on a finished thing. */
export interface AgainOffer {
  readonly row: NodeRow;
}

/**
 * How one of capture's own reads stands, so the dialog can say so beside
 * the part it feeds and offer Retry. A failure here never closes capture,
 * never touches what is typed, and never stops "Decide later".
 */
export interface CaptureRead {
  /**
   * `idle`: nothing is asked for now (capture is closed, or nothing is
   * typed). `loading`: asked, no answer yet. `ready`: the data shown is the
   * latest. `error`: the latest try failed; what was shown before it, if
   * anything, is still shown beside the error.
   */
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  /** What went wrong with the latest try. Null unless `status` is `error`. */
  readonly error: FacadeError | null;
  /** A newer answer is on its way; what is shown is still the last one. */
  readonly refreshing: boolean;
  /** Runs the failed reads again now. Does nothing when none failed. */
  retry(): void;
}

const noRetry = (): void => undefined;
const IDLE_READ: CaptureRead = Object.freeze({ status: 'idle', error: null, refreshing: false, retry: noRetry });

/** Several reads as one `CaptureRead`: an error if any failed, loading until all are in. */
function captureRead(snapshots: readonly ReadSnapshot<unknown>[], asked: boolean): CaptureRead {
  if (!asked) return IDLE_READ;
  const failed = snapshots.filter((snapshot) => snapshot.status === 'error');
  const first = failed[0];
  if (first !== undefined) {
    return {
      status: 'error',
      error: first.error ?? facadeError('internal', 'The read failed.'),
      refreshing: false,
      retry: () => {
        for (const snapshot of failed) snapshot.retry();
      },
    };
  }
  if (snapshots.some((snapshot) => snapshot.status === 'loading')) return { status: 'loading', error: null, refreshing: false, retry: noRetry };
  return { status: 'ready', error: null, refreshing: snapshots.some((snapshot) => snapshot.refreshing), retry: noRetry };
}

export interface CaptureData {
  readonly open: boolean;
  /** What the dialog shows: what is typed so far, or, when placing a thought that exists, its text. */
  readonly text: string;
  /**
   * What is typed and not stored yet. It outlives the dialog: closing keeps
   * it, opening shows it again, and placing an Inbox thought meanwhile leaves
   * it alone. It goes only when it is stored or when `actions.discard` is called.
   */
  readonly draft: string;
  /** The Inbox thought being placed, or the one just stored when its answer was refused. Null while typing a new one. */
  readonly thought: ThoughtCard | null;
  /**
   * The words typed in the search box, as typed; '' when there are none. While
   * they are not blank, `matches` are theirs and not the thought's own. They
   * only find things: an answer is always about the thought. They are never
   * stored, and are '' each time capture opens, closes, or takes an answer. A
   * refused answer leaves them, so its match stays in view.
   */
  readonly search: string;
  /** Existing things it may repeat, best first; or, while `search` is not blank, what those words find. */
  readonly matches: readonly MatchCard[];
  /**
   * The match Enter answers "same" for, and Ctrl+j / Ctrl+k move: the first
   * unless it was moved. Null when nothing matches.
   */
  readonly highlighted: MatchCard | null;
  /** Its place among `matches`, from 0. -1 when nothing matches. */
  readonly highlightedIndex: number;
  /**
   * The matches shown are for earlier text, or not yet for what is in the
   * search box; newer ones are on their way. It stays true when the matches
   * could not be read, since what is shown is then not for what is typed:
   * read `matchesRead` to tell "looking" from "failed".
   */
  readonly matching: boolean;
  /**
   * The read behind `matches` (core's `findMatches`), the search's while
   * there is one. On `error`, `matches` still holds the last ones found, and
   * Enter stays off.
   */
  readonly matchesRead: CaptureRead;
  /** Where something new can go: current areas with their topics. */
  readonly places: readonly PlaceArea[];
  /** What was picked in the place fields (`actions.choose`), for `choosePlace`. Empty each time capture opens. */
  readonly choice: PlaceChoice;
  /** An area or a topic is among the matches. The question is then "Matches", not "Is this the same thing?", and the fields' heading "Choose a home", not "Something different?". */
  readonly hasDestinations: boolean;
  /**
   * The reads behind `places`: the list of areas, and each area's topics. On
   * `error`, `places` holds the areas that could be read, so it may be
   * incomplete until `placesRead.retry()` succeeds.
   */
  readonly placesRead: CaptureRead;
  readonly again: AgainOffer | null;
  /** The read behind `again.row`, the finished thing "do it again?" names. On `error`, `again` is null though the offer stands. */
  readonly againRead: CaptureRead;
  /** An answer can be given: there is text, and nothing is on its way. */
  readonly canAnswer: boolean;
  readonly busy: boolean;
  /** The last refusal, with the rule's code. */
  readonly refusal: FacadeError | null;
  /**
   * The last answer got no reply, so it may have applied: `refusal` then
   * holds what is known, and the dialog says "this may have been saved"
   * instead of calling it refused. Answering again is safe: the thought is
   * stored once, under one id.
   */
  readonly uncertain: boolean;
  /** The match the last answer was about, however it was given, so a refusal can be shown beside it. Null when it was about no match. */
  readonly answered: string | null;
  /** Set each time an answer closes capture: a new object every time. Null before the first, and while capture is open. */
  readonly placed: PlacedNotice | null;
  /** The types a new item can be given. */
  readonly typeChoices: readonly ItemType[];
  /** For "+ New area…" inside capture: the kinds with their starting topics. */
  readonly newArea: NewAreaForm;
}

type Resolved<N extends OperationName> = RunOutcome<N> | RunOutcome<'captureThought'> | null;

export interface CaptureActions {
  /**
   * Opens capture. Text typed earlier and not stored is still there; `text`,
   * when given, starts an empty capture or goes on a new line after what is
   * there. Nothing typed is ever replaced.
   */
  begin(text?: string): void;
  /** Opens it for a thought already in the Inbox. Text typed and not stored is kept for later. */
  beginFor(thoughtId: string): void;
  setText(text: string): void;
  /**
   * The words in the search box, which take the place of the thought's own for
   * finding matches; blank brings the thought's own matches back. The highlight
   * goes to the first match. Does nothing while capture is closed or offers
   * "do it again?".
   */
  setSearch(text: string): void;
  /** Closes it. Nothing typed and unanswered is written, and nothing typed is thrown away: it is there when capture opens again. */
  cancel(): void;
  /** Throws away what is typed and closes. The one way typed text is dropped without being stored. */
  discard(): void;
  /** It is that existing thing, come back: the repeat is counted. */
  same(nodeId: string): Promise<Resolved<'resolveAsSame'>>;
  /** It belongs to that thing: the words are added to its notes, on a new line, and the thought is kept as one of its originals. */
  partOf(nodeId: string): Promise<Resolved<'resolveAsPart'>>;
  /** "Do it again", on a finished match: a new open occurrence, linked to the finished one, with this thought as its original. */
  again(nodeId: string): Promise<Resolved<'doAgain'>>;
  /** A place or a type picked in the fields. It takes the place of what was picked before, and stores nothing. */
  choose(choice: PlaceChoice): void;
  /** Moves the highlight among the matches. It stops at either end. */
  highlightNext(): void;
  highlightPrevious(): void;
  /** Highlights one match (the pointer over it, or focus on it). */
  highlight(nodeId: string): void;
  /**
   * "+ New area…" and "+ New topic…" in the place fields: makes it, and
   * capture stays open with what was typed. The new place is then among
   * `places`; the result carries its id, for the dialog to select it.
   */
  newArea(input: { title: string; state: AreaState; kind: AreaKind }, options?: MakeOptions): Promise<RunOutcome<'createArea'>>;
  newTopic(areaId: string, title: string, options?: MakeOptions): Promise<RunOutcome<'createTopic'>>;
  /** A new item, linked to that thing. It goes to the same topic unless one is given. */
  related(nodeId: string, extra?: { readonly topicId?: string; readonly title?: string; readonly itemType?: ItemType }): Promise<Resolved<'resolveAsRelated'>>;
  /** Something new: an item in a topic, a topic in an area, or an area. */
  placeNew(target: NewNodeTarget): Promise<Resolved<'resolveAsNew'>>;
  /**
   * "Put in this area" and "Put in this topic", on a match that is one: a new
   * item there, of the type picked, else the topic's own type, else a task.
   * An area's topic is `topicFor`'s, and never a finished project. An area
   * with no other topic stores nothing and is picked in the place fields,
   * where a topic can be chosen or made.
   */
  putIn(nodeId: string): Promise<Resolved<'resolveAsNew'>>;
  /** Stores it and leaves it in the Inbox. */
  later(): Promise<RunOutcome<'captureThought'> | null>;
  /** Answers the "do it again?" offer with yes. */
  doAgain(): Promise<RunOutcome<'doAgain'> | null>;
  /** Answers it with no. */
  declineAgain(): void;
  clearRefusal(): void;
}

export type CaptureView = ViewModel<CaptureData, CaptureActions>;

/** How long typing rests before the matches are asked for again. */
export const MATCH_DELAY_MS = 150;
const MATCH_LIMIT = 6;

interface State {
  readonly open: boolean;
  /** Typed and not stored. */
  readonly draft: string;
  /** What is in the search box. Never kept on the device. */
  readonly search: string;
  /** The thought being placed, when it exists already. `text` is its wording when it was typed here. */
  readonly placing: { readonly thoughtId: string; readonly text: string | null } | null;
  /** `counted`: what to say when the answer is no, since the repeat is counted already. */
  readonly again: { readonly nodeId: string; readonly counted: PlacedNotice; readonly fromInbox: boolean } | null;
  readonly busy: boolean;
  readonly refusal: FacadeError | null;
  readonly uncertain: boolean;
  readonly answered: string | null;
  readonly placed: PlacedNotice | null;
  /** The highlighted match's node id, once the highlight was moved. Null: the first match. */
  readonly highlight: string | null;
  readonly choice: PlaceChoice;
}

const NO_CHOICE: PlaceChoice = Object.freeze({});
const CLOSED: State = { choice: NO_CHOICE, open: false, draft: '', search: '', placing: null, again: null, busy: false, refusal: null, uncertain: false, answered: null, placed: null, highlight: null };

/** `text` after what is typed already, on its own line; never in place of it. */
function joined(draft: string, text: string | undefined): string {
  if (text === undefined || text === '' || text === draft) return draft;
  return draft.trim() === '' ? text : `${draft}\n${text}`;
}

type Captured = { readonly ok: true; readonly thoughtId: string; readonly outcome: RunOutcome<'captureThought'> } | { readonly ok: false; readonly outcome: RunOutcome<'captureThought'> };

const NEW_OCCURRENCE = 'New occurrence linked to the finished item.';
const placeTopic = (topic: NodeView): PlaceArea['topics'][number] => ({ id: topic.id, title: topic.title, isProject: topic.isProject === true, defaultType: topic.defaultType });
const inTheInbox = (): PlacedNotice => ({ message: 'Waiting in the Inbox.', openId: null });

/** The address of the place a node lives in: "Garden › To buy". */
function homeOf(node: NodeView): string {
  if (node.kind === 'area') return 'All areas';
  return node.kind === 'topic' || node.topicTitle === null ? node.areaTitle : `${node.areaTitle} › ${node.topicTitle}`;
}

/** Holds one capture. Use `CaptureProvider` and `useCapture` so every view shares it. */
export function useCaptureState(delayMs: number = MATCH_DELAY_MS): CaptureView {
  const runtime = useAtlas();
  const { context, reads } = useRowContext();
  /** What was typed when the app was closed. */
  const [kept] = useState(readCaptureDraft);
  const [state, setState] = useState<State>(() => ({ ...CLOSED, draft: kept.text }));
  // The state as of this instant, not as of the last render: two answers in one tick must see each other.
  const now = useRef(state);
  /** A try to store the draft whose outcome is not known: it may be on the copy although no answer said so. */
  const attempt = useRef(kept.opId === null ? null : { opId: kept.opId, text: kept.text });
  /** What is typed, to the device, at each key and before it is sent. */
  const keep = useCallback(() => {
    const { draft } = now.current;
    writeCaptureDraft({ text: draft, opId: attempt.current?.text === draft ? attempt.current.opId : null });
  }, []);
  // What it holds was erased, so it goes from here too; or nothing was erased after all, and it is back.
  useEffect(
    () =>
      runtime.onCaptureDraft(({ text, opId }) => {
        attempt.current = opId === null ? null : { opId, text };
        now.current = { ...now.current, draft: text };
        setState(now.current);
      }),
    [runtime],
  );
  useEffect(() => {
    if (kept.opId === null) return;
    // The app was closed while it stored this. If it is stored, it is not a draft any more.
    runtime.rowsWrittenBy(kept.opId, 'thoughts').then(
      ([found]) => {
        if (found === undefined || attempt.current?.opId !== kept.opId || now.current.busy || now.current.draft !== kept.text) return;
        attempt.current = null;
        now.current = { ...now.current, draft: '' };
        setState(now.current);
        keep();
      },
      // It is asked again before it is stored.
      () => undefined,
    );
  }, [kept, runtime, keep]);

  // The text the matches are asked for trails the typing a little.
  const [asked, setAsked] = useState('');
  useEffect(() => {
    if (state.draft === asked) return undefined;
    if (delayMs <= 0) {
      setAsked(state.draft);
      return undefined;
    }
    const timer = setTimeout(() => setAsked(state.draft), delayMs);
    return () => clearTimeout(timer);
  }, [state.draft, asked, delayMs]);
  // So do the words searched for. With none there is nothing to wait for: the thought's own matches are back at once.
  const searching = state.search.trim();
  const [askedSearch, setAskedSearch] = useState('');
  useEffect(() => {
    if (searching === askedSearch) return undefined;
    if (delayMs <= 0 || searching === '') {
      setAskedSearch(searching);
      return undefined;
    }
    const timer = setTimeout(() => setAskedSearch(searching), delayMs);
    return () => clearTimeout(timer);
  }, [searching, askedSearch, delayMs]);

  const placing = state.placing?.thoughtId ?? null;
  const thought = useRead('getThought', state.open && placing !== null ? { thoughtId: placing } : SKIP);
  const wanted = asked.trim();
  const matches = useRead(
    'findMatches',
    !state.open || state.again !== null ? SKIP : placing !== null ? { thoughtId: placing, limit: MATCH_LIMIT } : wanted === '' ? SKIP : { text: wanted, limit: MATCH_LIMIT },
  );
  // Beside the thought's own matches, not in place of them, so those are still there when the search is cleared.
  const found = useRead('findMatches', !state.open || state.again !== null || searching === '' || askedSearch === '' ? SKIP : { text: askedSearch, limit: MATCH_LIMIT });
  // The last matches stay up while the next are fetched, so the list does not blink on every key.
  const own = useRef<typeof matches.data>(undefined);
  if (matches.data !== undefined) own.current = matches.data;
  if (!state.open || (placing === null && wanted === '')) own.current = undefined;
  const searched = useRef<typeof matches.data>(undefined);
  if (found.data !== undefined) searched.current = found.data;
  if (!state.open || searching === '') searched.current = undefined;
  /** What is on screen: what the search found, once it has found something out, else the thought's own. */
  const shown = useRef<typeof matches.data>(undefined);
  shown.current = searched.current ?? own.current;
  /** The ids of the matches shown, in order, for the highlight's moves. */
  const shownIds = useRef<readonly string[]>([]);
  shownIds.current = (shown.current ?? []).map((match) => match.node.id);

  const areas = useRead('listAreas', state.open ? undefined : SKIP);
  const areaIds = useMemo(() => (areas.data ?? []).filter((entry) => entry.area.archivedAt === null).map((entry) => ({ areaId: entry.area.id })), [areas.data]);
  const trees = useReadMany('getAreaTree', areaIds);
  const againNode = useRead('getNode', state.again === null ? SKIP : { nodeId: state.again.nodeId });

  const actions = useMemo((): CaptureActions => {
    const update = (change: (current: State) => State): void => {
      now.current = change(now.current);
      setState(now.current);
      keep();
    };
    const patch = (change: Partial<State>): void => update((current) => ({ ...current, ...change }));
    /** Takes the one turn there is. False when an answer is already on its way: the caller does nothing. */
    const takeTurn = (answered: string | null): boolean => {
      if (now.current.busy) return false;
      patch({ busy: true, refusal: null, uncertain: false, answered });
      return true;
    };

    /**
     * Stores the draft as a thought, exactly as typed, once. If an earlier
     * try may have stored it (no answer came), the copy's log is asked
     * first, and a try that is repeated carries the same operation id.
     */
    const capture = async (text: string, quiet: boolean): Promise<Captured> => {
      const earlier = attempt.current;
      let opId: string | undefined;
      if (earlier !== null) {
        let found: string | undefined;
        try {
          [found] = await runtime.rowsWrittenBy(earlier.opId, 'thoughts');
        } catch (error) {
          return { ok: false, outcome: { ok: false, error: toFacadeError(error), opId: earlier.opId, uncertain: false } };
        }
        if (found !== undefined && earlier.text === text) {
          // It was stored after all. That thought is the one to carry on with.
          attempt.current = null;
          return { ok: true, thoughtId: found, outcome: { ok: true, value: null, opId: earlier.opId } };
        }
        // Stored with other words: that thought stays in the Inbox as typed, and these words are a
        // thought of their own. Rewording it here could replace one thought with an unrelated one.
        // Not on the copy: the same words go again under the same id, so a slow first try cannot
        // land as a second thought.
        if (found === undefined && earlier.text === text) opId = earlier.opId;
        attempt.current = null;
      }
      opId ??= ulid();
      attempt.current = { opId, text };
      keep();
      // Matching was done while typing.
      const outcome = await runtime.run('captureThought', { text, matchLimit: 0 }, { quiet, opId });
      if (!outcome.ok) {
        // Refused by a rule, or never sent: nothing was stored, and nothing needs asking next time.
        if (!outcome.uncertain) {
          attempt.current = null;
          keep();
        }
        return { ok: false, outcome };
      }
      let thoughtId: string | undefined = outcome.value?.thought.id;
      if (thoughtId === undefined) {
        // Stored, and the answer lost on the way: the log says which thought it is.
        try {
          [thoughtId] = await runtime.rowsWrittenBy(opId, 'thoughts');
        } catch (error) {
          return { ok: false, outcome: { ok: false, error: toFacadeError(error), opId, uncertain: true } };
        }
        if (thoughtId === undefined) {
          return { ok: false, outcome: { ok: false, error: facadeError('internal', 'The thought was stored, but the copy could not say which it is.'), opId, uncertain: true } };
        }
      }
      attempt.current = null;
      return { ok: true, thoughtId, outcome };
    };

    const answer = async <N extends OperationName>(
      name: N,
      input: (thoughtId: string) => OperationInput<N>,
      /** The match it is about, or null. */
      about: string | null,
      /** What to say of it. `value` is null when it was applied and the answer was lost. */
      said: (value: OperationResult<N> | null) => { readonly message: string; readonly nodeId: string | null },
      finished?: (value: OperationResult<N>) => boolean,
    ): Promise<Resolved<N>> => {
      const before = now.current;
      if (before.placing === null && before.draft.trim() === '') return null;
      if (!takeTurn(about)) return null;
      // One that was typed here and stored, and then refused, is still one that was typed.
      const fromInbox = before.placing !== null && before.placing.text === null;
      let thoughtId: string;
      if (before.placing !== null) {
        thoughtId = before.placing.thoughtId;
      } else {
        const text = before.draft;
        // The resolution, not the capture, is what undo offers.
        const held = await capture(text, true);
        if (!held.ok) {
          patch({ busy: false, refusal: held.outcome.ok ? null : held.outcome.error, uncertain: !held.outcome.ok && held.outcome.uncertain });
          return held.outcome;
        }
        thoughtId = held.thoughtId;
        // From here on the thought exists: a refused answer must not store it twice. What was typed meanwhile stays typed.
        update((current) => ({ ...current, placing: { thoughtId: held.thoughtId, text }, draft: current.draft === text ? '' : current.draft }));
      }
      const outcome = await runtime.run(name, input(thoughtId));
      if (!outcome.ok) {
        patch({ busy: false, refusal: outcome.error, uncertain: outcome.uncertain });
        return outcome;
      }
      // Placed. Capture closes where it is: nothing here goes to where the thing went.
      const { message, nodeId } = said(outcome.value);
      const placed: PlacedNotice = { message, openId: fromInbox || !opensPlaced() ? null : nodeId };
      const again = outcome.value !== null && nodeId !== null && finished?.(outcome.value) === true ? { nodeId, counted: placed, fromInbox } : null;
      update((current) => ({ ...current, open: again !== null, search: '', placing: null, again, busy: false, refusal: null, uncertain: false, highlight: null, placed: again === null ? placed : null }));
      return outcome;
    };

    const place = (target: NewNodeTarget, about: string | null): Promise<Resolved<'resolveAsNew'>> =>
      answer(
        'resolveAsNew',
        (thoughtId) => ({ thoughtId, as: target }),
        about,
        (value) => ({ message: value === null ? 'Placed.' : `Placed in ${homeOf(value.node)}.`, nodeId: value?.node.id ?? null }),
      );

    /** The matches as shown now, for moving the highlight. */
    const move = (by: 1 | -1): void => {
      const ids = shownIds.current;
      if (ids.length === 0) return;
      const at = now.current.highlight === null ? 0 : Math.max(0, ids.indexOf(now.current.highlight));
      const next = ids[Math.min(ids.length - 1, Math.max(0, at + by))];
      if (next !== undefined) patch({ highlight: next });
    };

    return {
      begin: (text) => {
        if (now.current.busy) return;
        update((current) => ({ ...current, open: true, search: '', placing: null, again: null, refusal: null, uncertain: false, highlight: null, choice: NO_CHOICE, placed: null, draft: joined(current.draft, text) }));
      },
      beginFor: (thoughtId) => {
        if (now.current.busy) return;
        update((current) => ({ ...current, open: true, search: '', placing: { thoughtId, text: null }, again: null, refusal: null, uncertain: false, highlight: null, choice: NO_CHOICE, placed: null }));
      },
      setText: (text) => {
        // An Inbox thought's wording is changed with `editThought`, not here.
        // New words bring new matches: the highlight goes back to the first.
        if (now.current.placing === null) patch({ draft: text, highlight: null });
      },
      setSearch: (text) => {
        if (now.current.open && now.current.again === null) patch({ search: text, highlight: null });
      },
      cancel: () => update((current) => ({ ...current, open: false, search: '', placing: null, again: null, refusal: null, uncertain: false, highlight: null, placed: current.again?.counted ?? null })),
      discard: () => {
        attempt.current = null;
        update((current) => ({ ...current, open: false, draft: '', search: '', placing: null, again: null, refusal: null, uncertain: false, highlight: null }));
      },
      same: (nodeId) =>
        answer(
          'resolveAsSame',
          (thoughtId) => ({ thoughtId, nodeId }),
          nodeId,
          (value) => ({ message: `Counted as a repeat${value === null ? '' : ` (×${value.node.repeatCount})`}. Nothing new was created.`, nodeId: value?.node.id ?? nodeId }),
          (value) => value.wasDone,
        ),
      // Always a note: core can also add a checklist step, and the screens never make one.
      partOf: (nodeId) =>
        answer(
          'resolveAsPart',
          (thoughtId) => ({ thoughtId, nodeId, as: 'note' }),
          nodeId,
          (value) => ({ message: value === null ? 'Added to its notes.' : `Added to the notes for “${value.node.title.slice(0, 40)}”.`, nodeId: value?.node.id ?? nodeId }),
        ),
      again: (nodeId) =>
        answer(
          'doAgain',
          (thoughtId) => ({ nodeId, thoughtId }),
          nodeId,
          (value) => ({ message: NEW_OCCURRENCE, nodeId: value?.node.id ?? null }),
        ),
      choose: (choice) => patch({ choice }),
      highlightNext: () => move(1),
      highlightPrevious: () => move(-1),
      highlight: (nodeId) => {
        if (shownIds.current.includes(nodeId)) patch({ highlight: nodeId });
      },
      newArea: (input, options) => runtime.run('createArea', { title: input.title, areaKind: input.kind, areaState: input.state, starterTopics: true }, options),
      newTopic: (areaId, title, options) => runtime.run('createTopic', { areaId, title }, options),
      related: (nodeId, extra = {}) =>
        answer(
          'resolveAsRelated',
          (thoughtId) => ({
            thoughtId,
            relatedNodeId: nodeId,
            ...(extra.topicId !== undefined ? { topicId: extra.topicId } : {}),
            ...(extra.title !== undefined && extra.title !== '' ? { title: extra.title } : {}),
            ...(extra.itemType !== undefined ? { itemType: extra.itemType } : {}),
          }),
          nodeId,
          (value) => ({ message: 'Created next to the related item, and linked to it.', nodeId: value?.node.id ?? null }),
        ),
      placeNew: (target) => place(target, null),
      putIn: async (nodeId) => {
        const match = shown.current?.find((one) => one.node.id === nodeId)?.node;
        const picked = now.current.choice.itemType;
        if (match === undefined || match.kind === 'item') return null;
        const placeIn = (topic: Pick<NodeView, 'id' | 'defaultType'>) => place({ kind: 'item', topicId: topic.id, itemType: picked ?? topic.defaultType ?? 'task' }, nodeId);
        if (match.kind === 'topic') return placeIn(match);
        // The turn is taken while the area's topics are read, so nothing else is answered meanwhile.
        if (!takeTurn(nodeId)) return null;
        let topic: PlaceArea['topics'][number] | null;
        let finished: boolean;
        try {
          // What is archived or in the trash is not among these topics.
          const { topics } = await runtime.read('getAreaTree', { areaId: nodeId });
          topic = topicFor(topics.filter((one) => one.topic.status !== 'done').map((one) => placeTopic(one.topic)), picked ?? 'task');
          finished = topics.length > 0;
        } catch (error) {
          patch({ busy: false, refusal: toFacadeError(error), uncertain: false });
          return null;
        }
        patch({ busy: false });
        // Closed while it was read: nothing is placed.
        if (!now.current.open) return null;
        if (topic !== null) return placeIn(topic);
        patch({ choice: { areaId: nodeId, ...(finished ? { topicId: NO_TOPIC } : {}), ...(picked !== undefined ? { itemType: picked } : {}) } });
        return null;
      },
      later: async () => {
        const before = now.current;
        if (before.busy) return null;
        // An Inbox thought left for later stays where it is, and so does a stored one whose answer was refused.
        if (before.placing !== null || before.draft.trim() === '') {
          update((current) => ({ ...current, open: false, search: '', placing: null, again: null, refusal: null, placed: before.placing === null ? null : inTheInbox() }));
          return null;
        }
        if (!takeTurn(null)) return null;
        const text = before.draft;
        const held = await capture(text, false);
        if (!held.ok) {
          patch({ busy: false, refusal: held.outcome.ok ? null : held.outcome.error, uncertain: !held.outcome.ok && held.outcome.uncertain });
          return held.outcome;
        }
        update((current) => ({ ...current, open: false, search: '', busy: false, placing: null, highlight: null, placed: inTheInbox(), draft: current.draft === text ? '' : current.draft }));
        return held.outcome;
      },
      doAgain: async () => {
        const offer = now.current.again;
        if (offer === null || !takeTurn(null)) return null;
        // The thought is already filed under the finished one, as its repeat; the new occurrence is linked to it.
        const outcome = await runtime.run('doAgain', { nodeId: offer.nodeId });
        if (outcome.ok) {
          const placed: PlacedNotice = { message: NEW_OCCURRENCE, openId: offer.fromInbox || !opensPlaced() ? null : (outcome.value?.node.id ?? null) };
          update((current) => ({ ...current, open: false, again: null, busy: false, placed }));
        } else patch({ busy: false, refusal: outcome.error, uncertain: outcome.uncertain });
        return outcome;
      },
      declineAgain: () => update((current) => ({ ...current, open: false, again: null, refusal: null, placed: current.again?.counted ?? null })),
      clearRefusal: () => patch({ refusal: null, uncertain: false }),
    };
  }, [runtime, keep]);

  return useMemo(() => {
    // The thought's own read is waited for only to report its failure: while it loads, capture shows what it knows.
    const needed = state.open && placing !== null && thought.status !== 'loading' ? [...reads, thought] : reads;
    return viewModel(needed, actions, (): CaptureData | null => {
      if (context === null) return null;
      const card = placing !== null && thought.data !== undefined ? thoughtCard(thought.data, context) : null;
      const text = state.placing !== null ? (card?.text ?? state.placing.text ?? '') : state.draft;
      const cards = (shown.current ?? []).map((match) => matchCard(match, context));
      const at = cards.length === 0 ? -1 : Math.max(0, state.highlight === null ? 0 : cards.findIndex((one) => one.row.id === state.highlight));
      return {
        open: state.open,
        text,
        draft: state.draft,
        search: state.search,
        thought: card,
        matches: cards,
        highlighted: cards[at] ?? null,
        highlightedIndex: at,
        matching: state.open && state.again === null && (searching !== '' ? askedSearch !== searching || found.data === undefined : placing === null ? asked !== state.draft || (wanted !== '' && matches.data === undefined) : matches.data === undefined),
        matchesRead: captureRead([searching === '' ? matches : found], state.open && state.again === null && (searching !== '' || placing !== null || wanted !== '')),
        placesRead: captureRead([areas, ...trees], state.open),
        againRead: captureRead([againNode], state.again !== null),
        places: trees.flatMap((tree): PlaceArea[] =>
          tree.data === undefined
            ? []
            : [
                {
                  id: tree.data.area.id,
                  title: tree.data.area.title,
                  topics: tree.data.topics.map(({ topic }) => placeTopic(topic)),
                },
              ],
        ),
        choice: state.choice,
        hasDestinations: cards.some((one) => one.row.kind !== 'item'),
        again: state.again !== null && againNode.data !== undefined ? { row: rowOf(againNode.data.node, context) } : null,
        canAnswer: state.open && !state.busy && state.again === null && text.trim() !== '',
        busy: state.busy,
        refusal: state.refusal,
        uncertain: state.uncertain,
        answered: state.answered,
        placed: state.placed,
        typeChoices: ITEM_TYPES,
        newArea: NEW_AREA_FORM,
      };
    });
  }, [reads, context, state, placing, thought, matches, asked, wanted, found, askedSearch, searching, areas, trees, againNode, actions]);
}

const CaptureContext = createContext<CaptureView | null>(null);

/** One capture for the whole app, so `c` anywhere and "place" in the Inbox open the same thing. */
export function CaptureProvider({ children, delayMs }: { readonly children: ReactNode; readonly delayMs?: number }): ReactNode {
  const view = useCaptureState(delayMs);
  return <CaptureContext.Provider value={view}>{children}</CaptureContext.Provider>;
}

export function useCapture(): CaptureView {
  const view = useContext(CaptureContext);
  if (view === null) throw new Error('useCapture needs a CaptureProvider above it.');
  return view;
}

export const useCaptureOpener = (): ((text?: string) => void) => {
  const { actions } = useCapture();
  return useCallback((text?: string) => actions.begin(text), [actions]);
};

/**
 * The capture dialog's keys that need nothing chosen on screen. Call it
 * from the dialog, inside its `CommandScope`.
 *
 * - Enter (`capture.same`) answers "same as the highlighted match". It
 *   fires from the capture field when that is a single-line field; in a
 *   multi-line field Enter is a new line. It is off while the matches shown
 *   are for earlier text or not yet for the search box, while an answer is
 *   on its way, and when nothing matches, so Enter never picks a match that
 *   was not seen. On an area or a topic it puts the thought there instead
 *   (`actions.putIn`).
 * - Ctrl+j and Ctrl+k (`capture.nextMatch`, `capture.previousMatch`) move
 *   the highlight among the matches.
 * - Ctrl+Enter (`capture.later`) decides later: the thought goes to the Inbox.
 * - Escape closes and keeps what was typed: give the dialog's overlay
 *   `onClose: actions.cancel`. `capture.close` is registered here as well,
 *   for the command list.
 *
 * "Place as new" (`capture.place`, Shift+Enter) needs the place chosen on
 * screen, so the dialog registers that one itself.
 */
export function useCaptureCommands(): void {
  const view = useCapture();
  const data = view.status === 'ready' ? view.data : null;
  const ready = data !== null && data.open && data.canAnswer;
  const chosen = data?.highlighted ?? null;
  const destination = data === null || chosen === null ? null : destinationOf(data, chosen);
  useCommand(
    'capture.same',
    () => {
      if (chosen === null) return;
      if (destination === null) void view.actions.same(chosen.row.id);
      else void view.actions.putIn(chosen.row.id);
    },
    ready && data.matching === false && chosen !== null && destination?.available !== false,
  );
  const several = data !== null && data.open && data.matches.length > 1;
  useCommand('capture.nextMatch', () => view.actions.highlightNext(), several);
  useCommand('capture.previousMatch', () => view.actions.highlightPrevious(), several);
  useCommand('capture.later', () => void view.actions.later(), ready);
  useCommand('capture.close', () => view.actions.cancel(), data !== null && data.open);
}
