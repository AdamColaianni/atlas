import type { NodeView, Thought } from '@atlas/core/browser';
import { useMemo } from 'react';
import { SKIP, useRead } from '../data/hooks.js';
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
  /** Where it lives: the address above it, the item it is filed under, "Inbox", or "Unfiled". */
  readonly where: string;
  /** Archived itself or inside something archived; for a loose thought, archived out of the Inbox. */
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
  /** Best first, nodes and thoughts together, as core ranked them. */
  readonly hits: readonly SearchHitRow[];
  readonly counts: { readonly areas: number; readonly topics: number; readonly items: number; readonly thoughts: number };
  /** The node ids in the order shown, for the keyboard. */
  readonly order: readonly string[];
  /** Every hit's key in the order shown, for `n` and `N`. */
  readonly keys: readonly string[];
  /** The query holds no word to search for. */
  readonly empty: boolean;
}

export interface SearchOptions {
  /** Default 30, at most 200. */
  readonly limit?: number;
  readonly includeTrashed?: boolean;
}

export type SearchView = ViewModel<SearchData, NodeActions>;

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
  return thought.status === 'inbox' ? 'Inbox' : 'Unfiled';
}

export function useSearchView(query: string, options: SearchOptions = {}): SearchView {
  const { context, reads } = useRowContext();
  const text = query.trim();
  const hits = useRead(
    'search',
    text === ''
      ? SKIP
      : { query: text, ...(options.limit !== undefined ? { limit: options.limit } : {}), ...(options.includeTrashed !== undefined ? { includeTrashed: options.includeTrashed } : {}) },
  );
  const actions = useNodeActions();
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
              key: `node:${hit.node.id}`,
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
            key: `thought:${hit.thought.id}`,
            thought: card,
            row,
            kindLabel: row === null ? 'Thought' : 'Original thought',
            where: thoughtWhere(hit.thought, row),
            archived: row === null ? hit.thought.status === 'archived' : row.flags.archived,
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
          counts: { areas: kind('area'), topics: kind('topic'), items: kind('item'), thoughts: rows.filter((row) => row.kind === 'thought').length },
          order: [...new Set(rows.flatMap((row) => (row.row === null ? [] : [row.row.id])))],
          keys: rows.map((row) => row.key),
          empty: text === '',
        };
      }),
    [reads, context, hits, actions, text],
  );
}
