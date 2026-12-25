import type { AreaState } from '@atlas/core/browser';
import { useMemo } from 'react';
import { useNavigationWidth } from '../data/device.js';
import { useRead, useSyncMark } from '../data/hooks.js';
import type { SyncMark } from '../data/runtime.js';
import type { DateValue } from '../format/dates.js';
import { ROUTE_NAMES, ROUTES, type Route, type RouteDefinition, type RouteName } from '../routing/routes.js';
import { useRowContext } from './context.js';
import { privacyOf, viewModel, type ViewModel } from './shapes.js';

/** The frame around every screen: the navigation with its counts, and the areas in their three groups. */

export interface NavEntry {
  readonly name: RouteName;
  readonly route: Route;
  readonly label: string;
  readonly group: RouteDefinition['group'];
  /** The number shown beside it, or null. */
  readonly count: number | null;
  /** For Do next: the limit, so it can read "2 / 5". */
  readonly of: number | null;
  /** Something here is waiting to be dealt with (the Inbox holds thoughts; Do next is over its limit). */
  readonly attention: boolean;
}

export interface AreaLink {
  readonly id: string;
  readonly title: string;
  readonly route: Route;
  /** Things to do that are open or waiting. */
  readonly open: number;
  readonly slipped: number;
  readonly state: AreaState;
  readonly archived: boolean;
  /** Hidden from agents: the lock beside its name. */
  readonly private: boolean;
  /** Two letters for the narrow rail: the first letters of its first two words ("and" and "the" skipped), or two letters of its one word. */
  readonly initials: string;
}

/** The letters the narrow rail shows for an area. */
export function areaInitials(title: string): string {
  const words = title.trim().split(/\s+/).filter((word) => word !== '' && !['and', 'the'].includes(word.toLowerCase()));
  const [first, second] = words;
  if (first !== undefined && second !== undefined) return ((first[0] ?? '') + (second[0] ?? '')).toUpperCase();
  const word = first ?? title.trim();
  if (word === '') return '';
  return ((word[0] ?? '') + (word.length > 1 ? (word[Math.floor(word.length / 2)] ?? '') : '')).toUpperCase();
}

/**
 * The connection mark in the header. Nothing is shown while connected, or
 * while it is not known; otherwise one of eight states. A rejected token
 * and a copy pointed at another server lead to Settings, where each is
 * put right; a server that is behind has nothing to do there.
 */
export interface ConnectionValue {
  readonly state: 'connected' | 'unknown' | 'offline' | 'update' | 'token' | 'behind' | 'giving' | 'restoring' | 'disagrees' | 'other-server';
  /** Something is shown in the header. */
  readonly shown: boolean;
  /** The header's words. Null when nothing is shown. */
  readonly message: string | null;
  /** The words for Settings: "Connected", "Offline", "Update needed", "Token rejected", "Server is behind this device", "Bringing the server up to date", "The server is being restored", "Server and this device disagree", "This copy belongs to another server", or "Checking". */
  readonly label: string;
  /** Set where Settings is the place to act (a rejected token, another server's address): the mark is a link to it. */
  readonly settings: Route | null;
}

const CONNECTIONS: Readonly<Record<SyncMark, ConnectionValue>> = {
  connected: { state: 'connected', shown: false, message: null, label: 'Connected', settings: null },
  unknown: { state: 'unknown', shown: false, message: null, label: 'Checking', settings: null },
  offline: { state: 'offline', shown: true, message: 'Offline · Saved here. Changes sync automatically when online.', label: 'Offline', settings: null },
  'needs-update': { state: 'update', shown: true, message: 'Update Atlas to sync again.', label: 'Update needed', settings: null },
  'signed-out': { state: 'token', shown: true, message: 'Token rejected · Open Settings', label: 'Token rejected', settings: { name: 'settings' } },
  // Sync has stopped and nothing was removed here. There is nothing to do about it in Settings.
  'server-behind': { state: 'behind', shown: true, message: 'Server is behind this device · Sync stopped', label: 'Server is behind this device', settings: null },
  // The server was put back from a backup (docs/restore.md). Nothing to do here in any of the three: the queue is kept.
  'giving-record': { state: 'giving', shown: true, message: 'Bringing the server up to date', label: 'Bringing the server up to date', settings: null },
  'server-restoring': { state: 'restoring', shown: true, message: 'The server is being restored', label: 'The server is being restored', settings: null },
  'server-disagrees': { state: 'disagrees', shown: true, message: 'Server and this device disagree · Sync stopped', label: 'Server and this device disagree', settings: null },
  // The address in Settings names a server this copy does not belong to.
  'wrong-server': { state: 'other-server', shown: true, message: 'This copy belongs to another server · Open Settings', label: 'This copy belongs to another server', settings: { name: 'settings' } },
};

export function connectionOf(mark: SyncMark): ConnectionValue {
  return CONNECTIONS[mark];
}

export interface FrameData {
  /** Every screen in the navigation, in the route table's order. One area, search, periods, and people are reached another way. */
  readonly nav: readonly NavEntry[];
  /**
   * The same entries as the navigation lays them out: `main` (Do next,
   * Timeline, What changed, Inbox, Lists, By type), `structure` (All areas,
   * Tree), and `foot` (Trash, Settings), which stays in place while the rest
   * scrolls. `dock`: the phone's four shortcuts.
   */
  readonly groups: { readonly main: readonly NavEntry[]; readonly structure: readonly NavEntry[]; readonly foot: readonly NavEntry[]; readonly dock: readonly NavEntry[] };
  /** Archived is a flag, not a state: an archived area shows here and returns to its own group when restored. */
  readonly areas: { readonly current: readonly AreaLink[]; readonly reference: readonly AreaLink[]; readonly archived: readonly AreaLink[] };
  readonly today: DateValue;
  /** For the one small mark: see `SyncMark`. */
  readonly sync: SyncMark;
  /** The same, ready to show: nothing, or one of the eight disconnected states. */
  readonly connection: ConnectionValue;
  /** The navigation is collapsed to its narrow rail. Kept on this device (`actions.setNavigationCollapsed`). */
  readonly navigationCollapsed: boolean;
}

export interface FrameActions {
  /** The chevron beside Atlas: collapses the navigation to its rail, or widens it again. */
  toggleNavigation(): void;
  setNavigationCollapsed(collapsed: boolean): void;
}

export type FrameView = ViewModel<FrameData, FrameActions>;

/** The phone dock's four screens. */
const DOCK: readonly RouteName[] = ['next', 'timeline', 'inbox', 'tree'];

export function useFrame(): FrameView {
  const { context, reads } = useRowContext();
  const areas = useRead('listAreas');
  const inbox = useRead('listInbox');
  const lists = useRead('listLists');
  const doNext = useRead('getDoNext');
  const sync = useSyncMark();
  const width = useNavigationWidth();
  const { toggle, setCollapsed, collapsed } = width;
  const actions = useMemo((): FrameActions => ({ toggleNavigation: toggle, setNavigationCollapsed: setCollapsed }), [toggle, setCollapsed]);
  return useMemo(
    () =>
      viewModel([...reads, areas, inbox, lists, doNext], actions, (): FrameData | null => {
        if (context === null || areas.data === undefined || inbox.data === undefined || lists.data === undefined || doNext.data === undefined) return null;
        const next = doNext.data;
        const counts: Partial<Record<RouteName, Pick<NavEntry, 'count' | 'of' | 'attention'>>> = {
          next: { count: next.entries.length, of: next.limit, attention: next.over > 0 },
          inbox: { count: inbox.data.length, of: null, attention: inbox.data.length > 0 },
          // Do next is a list too, and has its own screen.
          lists: { count: lists.data.filter((list) => list.kind !== 'system').length, of: null, attention: false },
          areas: { count: areas.data.filter((entry) => entry.area.archivedAt === null).length, of: null, attention: false },
        };
        const links = areas.data.map(
          ({ area, counts: areaCounts }): AreaLink => ({
            id: area.id,
            title: area.title,
            route: { name: 'area', areaId: area.id },
            open: areaCounts.open,
            slipped: areaCounts.slipped,
            state: area.areaState ?? 'current',
            archived: area.archivedAt !== null,
            private: !privacyOf(area).agentsCanRead,
            initials: areaInitials(area.title),
          }),
        );
        const nav = ROUTE_NAMES.filter((name) => ROUTES[name].group !== 'none').map(
          (name): NavEntry => ({
            name,
            route: { name } as Route,
            label: ROUTES[name].label,
            group: ROUTES[name].group,
            ...(counts[name] ?? { count: null, of: null, attention: false }),
          }),
        );
        return {
          nav,
          groups: {
            main: nav.filter((entry) => entry.group === 'main'),
            structure: nav.filter((entry) => entry.group === 'structure'),
            foot: nav.filter((entry) => entry.group === 'system'),
            dock: DOCK.flatMap((name) => nav.filter((entry) => entry.name === name)),
          },
          areas: {
            current: links.filter((link) => !link.archived && link.state === 'current'),
            reference: links.filter((link) => !link.archived && link.state === 'reference'),
            archived: links.filter((link) => link.archived),
          },
          today: context.format.date(context.format.today),
          sync,
          connection: connectionOf(sync),
          navigationCollapsed: collapsed,
        };
      }),
    [reads, context, areas, inbox, lists, doNext, sync, collapsed, actions],
  );
}
