import type { NodeView } from '@atlas/core/browser';
import { useMemo } from 'react';
import { SKIP, useRead } from '../data/hooks.js';
import type { Route } from '../routing/routes.js';
import { useNodeActions, type NodeActions } from './actions.js';
import { useRowContext } from './context.js';
import { useEveryHit } from './search.js';
import { missingView, rowOf, viewModel, type NodeRow, type ViewModel } from './shapes.js';

/** People: pick a person and see everything open that involves them. */

/** Why something is listed under a person. */
export type InvolvedBy = 'link' | 'waiting' | 'mention';

export interface InvolvedRow extends NodeRow {
  /** Every reason it is here: linked to the person, waiting on them, or naming them in its title or notes. */
  readonly by: readonly InvolvedBy[];
}

export interface PeopleData {
  /** Every person in Atlas, to pick from. */
  readonly people: readonly (NodeRow & { readonly open: Route })[];
  /** The person the address names, or null while none is picked. */
  readonly person: NodeRow | null;
  /** The name matched in titles, notes, and "waiting on": the person's title up to a colon or a dash. */
  readonly name: string | null;
  /** Everything not finished that involves the person, linked things first. Empty while none is picked. */
  readonly open: readonly InvolvedRow[];
  readonly order: readonly string[];
}

export type PeopleView = ViewModel<PeopleData, NodeActions>;

/** "Maria: alto section lead" is found by "Maria"; so is "Maria — choir". */
export function personName(title: string): string {
  return (title.split(/:| — | – | - | \(/)[0] ?? title).trim();
}

/** The filter field: people whose name or address holds the text, whatever its case. An empty filter keeps everyone. */
export function filterPeople<T extends Pick<NodeRow, 'addressLabel'>>(people: readonly T[], filter: string): T[] {
  const wanted = filter.trim().toLowerCase();
  return people.filter((person) => person.addressLabel.toLowerCase().includes(wanted));
}

/**
 * Everything open that involves one person.
 *
 * Put together here from three core reads, for want of one that answers
 * the question: the person's links both ways
 * (`getNode`), everything waiting whose "waiting on" names them
 * (`listWaiting`), and everything whose title or notes name them (`searchPage`,
 * read to its end).
 * A thing is open when it is not finished; archived
 * things are left out.
 */
export function usePeopleView(personId: string | null): PeopleView {
  const { context, reads } = useRowContext();
  const people = useRead('listByType', { itemType: 'person' });
  const person = useRead('getNode', personId === null ? SKIP : { nodeId: personId });
  const name = person.data === undefined ? null : personName(person.data.node.title);
  const waiting = useRead('listWaiting', personId === null ? SKIP : undefined);
  const mentions = useEveryHit(name === null || name === '' ? null : name);
  const actions = useNodeActions();
  return useMemo(() => {
    if (personId !== null && person.status === 'ready' && person.data !== undefined && person.data.node.itemType !== 'person') {
      return missingView<PeopleData, NodeActions>(actions, 'That is not a person.', { personId });
    }
    const needed = personId === null ? [...reads, people] : [...reads, people, person, waiting, ...(name === null || name === '' ? [] : [mentions])];
    return viewModel(needed, actions, (): PeopleData | null => {
      if (context === null || people.data === undefined) return null;
      const peopleRows = people.data.map((node) => ({ ...rowOf(node, context), open: { name: 'people', personId: node.id } as Route }));
      if (personId === null) return { people: peopleRows, person: null, name: null, open: [], order: [] };
      if (person.data === undefined || waiting.data === undefined || name === null) return null;
      const self = person.data.node;
      const found = new Map<string, { node: NodeView; by: Set<InvolvedBy> }>();
      const add = (node: NodeView, by: InvolvedBy): void => {
        if (node.id === self.id || node.status === 'done' || node.isArchived || node.isTrashed) return;
        const entry = found.get(node.id) ?? { node, by: new Set<InvolvedBy>() };
        entry.by.add(by);
        found.set(node.id, entry);
      };
      for (const { target } of person.data.links.outgoing) if (target !== null) add(target, 'link');
      for (const { source } of person.data.links.incoming) add(source, 'link');
      const wanted = name.toLowerCase();
      for (const node of waiting.data) {
        const on = node.fields['waitingOn'];
        if (wanted !== '' && typeof on === 'string' && on.toLowerCase().includes(wanted)) add(node, 'waiting');
      }
      for (const hit of mentions.data ?? []) if (hit.kind === 'node') add(hit.node, 'mention');
      const rank = (by: ReadonlySet<InvolvedBy>): number => (by.has('link') ? 0 : by.has('waiting') ? 1 : 2);
      const open = [...found.values()]
        .sort((a, b) => rank(a.by) - rank(b.by) || (a.node.address < b.node.address ? -1 : a.node.address > b.node.address ? 1 : 0))
        .map(({ node, by }): InvolvedRow => ({ ...rowOf(node, context), by: [...by] }));
      return { people: peopleRows, person: rowOf(self, context), name, open, order: open.map((row) => row.id) };
    });
  }, [reads, context, people, person, waiting, mentions, name, personId, actions]);
}
