import type { NodeView, SearchHit, Thought } from '@atlas/core/browser';
import { useMemo, useRef, useState } from 'react';
import { SKIP, useRead, useReadMany } from '../data/hooks.js';
import type { ReadSnapshot } from '../data/store.js';
import { useNodeActions, type NodeActions } from './actions.js';
import { useRowContext } from './context.js';
import { rowOf, snippetParts, thoughtCard, viewModel, type Destination, type NodeRow, type SnippetPart, type ThoughtCard, type ViewModel } from './shapes.js';

/**
 * Search across areas, topics, items, their notes, and every original
 * thought. Finished and archived things are found too. Each result says its
 * kind, where it lives, and whether it is archived.
 */

/** What every result says, whatever it is. */
interface HitCommon {
  readonly key: string;
  /** "Area", "Topic", "Item · task", "Notes", "Original thought", "Thought". */
  readonly kindLabel: string;
  /** Where it lives: the address above it, the item it is filed under, "Inbox", or "Trash" (only when `includeTrashed` asks for it). */
  readonly where: string;
  /** Archived itself or inside something archived. A loose thought never is. */
  readonly archived: boolean;
  /** Hidden from agents: the lock beside it. */
  readonly private: boolean;
  /** Where the result leads: the node's place with it open, or the Inbox with the thought open. */
  readonly to: Destination;
  /** The id `sel` carries when it is opened: a node's, or a loose thought's. */
  readonly openId: string;
  readonly snippet: readonly SnippetPart[];
}

export type SearchHitRow =
  | (HitCommon & {
      readonly kind: 'node';
      readonly row: NodeRow;
      /** `title`: the words are in its name. `notes`: they are in its notes (or an area's summary) and not in its name. */
      readonly matched: 'title' | 'notes';
    })
  | (HitCommon & {
      readonly kind: 'thought';
      readonly thought: ThoughtCard;
      /** The node the thought was filed under, if any. An Inbox thought has none. */
      readonly row: NodeRow | null;
    });

export interface SearchData {
  readonly query: string;
  /** Best first, nodes and thoughts together, as core ranked them; as many as have been asked for (`actions.loadMore`). */
  readonly hits: readonly SearchHitRow[];
  /** How many results there are in all, those not in `hits` yet included. */
  readonly total: number;
  /** There are results after the last one in `hits`. */
  readonly hasMore: boolean;
  /** How many of `hits` are of each kind. */
  readonly counts: { readonly areas: number; readonly topics: number; readonly items: number; readonly thoughts: number };
  /** The node ids in the order shown, for the keyboard. */
  readonly order: readonly string[];
  /** Every hit's key in the order shown, for `n` and `N`. */
  readonly keys: readonly string[];
  /** The query holds no word to search for. */
  readonly empty: boolean;
}

export interface SearchOptions {
  /** How many are listed at first, and how many more each `loadMore` adds. Default 30, at most 200. */
  readonly limit?: number;
  readonly includeTrashed?: boolean;
}

export interface SearchViewActions extends NodeActions {
  /**
   * Adds the next results below the ones in `hits`. Those stay as they are
   * while the next are read (the view is `refreshing`). After a failure, it
   * tries again. It does nothing when `hasMore` is false.
   */
  loadMore(): void;
}

export type SearchView = ViewModel<SearchData, SearchViewActions>;

/** The words of a query as core's search reads them: letters and digits, lower case. */
function wordsOf(query: string): string[] {
  return query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * Whether a node was found by its name or by its notes.
 *
 * Computed here for want of a core field: a search hit carries the node and
 * a snippet, and not which text matched. The test is core's own for the
 * query (every word, the last as a prefix), run against the title.
 */
export function matchedIn(node: Pick<NodeView, 'title'>, query: string): 'title' | 'notes' {
  const words = wordsOf(query);
  const title = wordsOf(node.title);
  const found = words.every((word, index) => (index === words.length - 1 ? title.some((one) => one.startsWith(word)) : title.includes(word)));
  return found ? 'title' : 'notes';
}

const KIND_LABELS = { area: 'Area', topic: 'Topic', item: 'Item' } as const;

function thoughtWhere(thought: Thought, node: NodeRow | null): string {
  if (node !== null) return node.addressLabel;
  return thought.status === 'inbox' ? 'Inbox' : 'Trash';
}

/** How many results are listed at first, and how many more each `loadMore` adds. */
export const SEARCH_PAGE = 30;
/** The most hits one read gives. */
const HITS_AT_ONCE = 200;

type SearchAsked = { readonly query: string; readonly includeTrashed?: boolean };

interface FoundHits {
  /** Everything listed so far, as one read. While the next page is on its way, what is listed stays and this is `refreshing`. */
  readonly read: ReadSnapshot<readonly SearchHit[]>;
  readonly total: number;
  readonly hasMore: boolean;
  loadMore(): void;
}

const hitKey = (hit: SearchHit): string => (hit.kind === 'node' ? `node:${hit.node.id}` : `thought:${hit.thought.id}`);

/** The first `wanted` pages of a search as one list; `wanted` null means every page. Each page is a read of its own, so a longer list never reads the earlier pages again. */
function useSearchHits(asked: SearchAsked | null, size: number, wanted: number | null): Omit<FoundHits, 'loadMore'> & { readonly pages: number } {
  const key = JSON.stringify(asked);
  const first = useRead('searchPage', asked === null ? SKIP : { ...asked, limit: size, offset: 0 });
  const count = asked === null ? 0 : (wanted ?? Math.ceil((first.data?.total ?? 0) / size));
  const rest = useReadMany(
    'searchPage',
    // `key` stands for `asked`, which is a new object on every render.
    useMemo(() => (asked === null ? [] : Array.from({ length: Math.max(0, count - 1) }, (_, page) => ({ ...asked, limit: size, offset: (page + 1) * size }))), [key, size, count]),
  );
  return useMemo(() => {
    const all = [first, ...rest];
    // Up to the first page that is not in yet: a later one never stands above a gap.
    const gap = all.findIndex((page) => page.data === undefined);
    const here = gap === -1 ? all : all.slice(0, gap);
    if (here.length === 0) return { read: { ...first, data: undefined }, total: 0, hasMore: false, pages: 0 };
    // Each page is read again by itself after a change, so for a moment one hit can be on two of them.
    const hits = new Map<string, SearchHit>();
    for (const hit of here.flatMap((page) => page.data?.hits ?? [])) if (!hits.has(hitKey(hit))) hits.set(hitKey(hit), hit);
    const failed = all.filter((page) => page.status === 'error');
    return {
      read: {
        status: failed.length > 0 ? 'error' : 'ready',
        data: [...hits.values()],
        error: failed[0]?.error ?? null,
        refreshing: all.some((page) => page.refreshing || page.status === 'loading'),
        retry: () => {
          for (const page of failed) page.retry();
        },
      },
      total: first.data?.total ?? 0,
      hasMore: here.at(-1)?.data?.hasMore ?? false,
      pages: here.length,
    };
  }, [first, rest]);
}

/** A search a page at a time. Another search starts from its first page. */
function useSearchPages(asked: SearchAsked | null, size: number): FoundHits {
  const key = JSON.stringify([asked, size]);
  const [reached, setReached] = useState({ key, pages: 1 });
  if (reached.key !== key) setReached({ key, pages: 1 });
  const { pages, ...found } = useSearchHits(asked, size, reached.key === key ? reached.pages : 1);
  const { read, hasMore } = found;
  return useMemo(
    () => ({
      ...found,
      loadMore: () => {
        if (!hasMore) return;
        if (read.status === 'error') read.retry();
        setReached({ key, pages: pages + 1 });
      },
    }),
    // `found` is `read`, `total`, and `hasMore`.
    [read, hasMore, found.total, pages, key],
  );
}

/** Every hit of a search, however many. There is no list until all of it is in, and after a change the last whole one stays until the next is. */
export function useEveryHit(query: string | null): ReadSnapshot<readonly SearchHit[]> {
  const { read, hasMore } = useSearchHits(query === null ? null : { query }, HITS_AT_ONCE, null);
  const whole = useRef<{ query: string | null; hits: readonly SearchHit[] | undefined }>({ query, hits: undefined });
  if (whole.current.query !== query) whole.current = { query, hits: undefined };
  if (read.data !== undefined && !hasMore) whole.current.hits = read.data;
  const hits = whole.current.hits;
  return useMemo(() => {
    if (read.data === undefined || hits === read.data) return read;
    if (hits !== undefined) return { ...read, data: hits };
    return read.status === 'error' ? { ...read, data: undefined } : { ...read, status: 'loading', data: undefined, refreshing: false };
  }, [read, hits]);
}

export function useSearchView(query: string, options: SearchOptions = {}): SearchView {
  const { context, reads } = useRowContext();
  const text = query.trim();
  const { read: hits, total, hasMore, loadMore } = useSearchPages(
    text === '' ? null : { query: text, ...(options.includeTrashed !== undefined ? { includeTrashed: options.includeTrashed } : {}) },
    options.limit ?? SEARCH_PAGE,
  );
  const nodeActions = useNodeActions();
  const actions = useMemo((): SearchViewActions => ({ ...nodeActions, loadMore }), [nodeActions, loadMore]);
  return useMemo(
    () =>
      viewModel(text === '' ? reads : [...reads, hits], actions, (): SearchData | null => {
        if (context === null) return null;
        const rows = (hits.data ?? []).map((hit): SearchHitRow => {
          if (hit.kind === 'node') {
            const row = rowOf(hit.node, context);
            const matched = matchedIn(hit.node, text);
            return {
              kind: 'node',
              key: hitKey(hit),
              row,
              matched,
              kindLabel: matched === 'notes' ? 'Notes' : row.itemType !== null ? `${KIND_LABELS.item} · ${row.itemType}` : KIND_LABELS[row.kind],
              // A name is found where it lives; notes are found in the thing itself.
              where: matched === 'notes' ? row.addressLabel : row.kind === 'area' ? 'All areas' : row.homeLabel,
              archived: row.flags.archived,
              private: row.flags.private,
              to: row.to,
              openId: row.id,
              snippet: snippetParts(hit.snippet),
            };
          }
          const row = hit.node === null ? null : rowOf(hit.node, context);
          const card = thoughtCard(hit.thought, context);
          return {
            kind: 'thought',
            key: hitKey(hit),
            thought: card,
            row,
            kindLabel: row === null ? 'Thought' : 'Original thought',
            where: thoughtWhere(hit.thought, row),
            archived: row?.flags.archived ?? false,
            private: card.private || (row?.flags.private ?? false),
            to: row === null ? { route: { name: 'inbox' }, selected: hit.thought.id } : row.to,
            openId: row === null ? hit.thought.id : row.id,
            snippet: snippetParts(hit.snippet),
          };
        });
        const kind = (wanted: string): number => rows.filter((row) => row.kind === 'node' && row.row.kind === wanted).length;
        return {
          query: text,
          hits: rows,
          total,
          hasMore,
          counts: { areas: kind('area'), topics: kind('topic'), items: kind('item'), thoughts: rows.filter((row) => row.kind === 'thought').length },
          order: [...new Set(rows.flatMap((row) => (row.row === null ? [] : [row.row.id])))],
          keys: rows.map((row) => row.key),
          empty: text === '',
        };
      }),
    [reads, context, hits, total, hasMore, actions, text],
  );
}
