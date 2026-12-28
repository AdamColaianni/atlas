import type { ItemType } from '@atlas/core/browser';
import { ITEM_TYPES } from '../core-values.js';
import { isUlid, monthSchema } from '@atlas/core/browser';

/**
 * The address of every screen, as a hash: `#<path>?<query>`.
 *
 * The paths: `#next`, `#timeline`, `#inbox`, `#lists`, `#types/<type>`,
 * `#areas`, `#a/<area>`, `#tree/<area>`, the chosen topic in the tree
 * (`#tree/<area>/<topic>`), one list (`#lists/<list>`), search
 * (`#search?q=…`), `#trash`, `#settings`, `#changes` (`#changed` is read as
 * the same screen), the periods (`#periods`, and `#periods/<period>` for one
 * period's list or `#periods/YYYY-MM` for a month), and the open work that involves one person
 * (`#people/<person>`).
 *
 * The selected item, which the detail panel shows, is `sel=<id>` in the
 * query of any route, so it survives a reload and Back closes the panel.
 */

/** What By type can show: every item type, and project topics. */
export type TypeFilter = ItemType | 'project';
export const TYPE_FILTERS: readonly TypeFilter[] = ['task', 'project', ...ITEM_TYPES.filter((type) => type !== 'task')];

export type Route =
  | { readonly name: 'next' }
  | { readonly name: 'timeline' }
  | { readonly name: 'inbox' }
  | { readonly name: 'lists'; readonly listId?: string }
  | { readonly name: 'types'; readonly type?: TypeFilter }
  | { readonly name: 'areas' }
  | { readonly name: 'area'; readonly areaId: string }
  | { readonly name: 'tree'; readonly areaId?: string; readonly topicId?: string }
  | { readonly name: 'search'; readonly query: string }
  /** Manage periods, or the list for a named period or calendar month. */
  | { readonly name: 'periods'; readonly periodId?: string; readonly month?: string }
  /** Everything open that involves one person. Without a person: the people to pick from. */
  | { readonly name: 'people'; readonly personId?: string }
  | { readonly name: 'trash' }
  | { readonly name: 'settings' }
  | { readonly name: 'changes' };

export type RouteName = Route['name'];

/** Where the app is: the screen, and the item open beside it. */
export interface AppLocation {
  readonly route: Route;
  /** The node the detail panel shows, or null. */
  readonly selected: string | null;
}

export interface RouteDefinition {
  /** The path, with `:name` for a part that is a value and `:name?` for one that may be left out. */
  readonly pattern: string;
  /** The screen's name in navigation. */
  readonly label: string;
  /**
   * Which group of the navigation it belongs to. `main` and `structure` scroll;
   * `system` (Trash, Settings) stays at the foot. `none`: reached another way
   * (an area's page, search, periods from the timeline, people from Lists).
   */
  readonly group: 'main' | 'structure' | 'system' | 'none';
}

/** The one route table. Its order is the order of the navigation. */
export const ROUTES = {
  next: { pattern: 'next', label: 'Do next', group: 'main' },
  timeline: { pattern: 'timeline', label: 'Timeline', group: 'main' },
  changes: { pattern: 'changes', label: 'What changed', group: 'main' },
  inbox: { pattern: 'inbox', label: 'Inbox', group: 'main' },
  lists: { pattern: 'lists/:listId?', label: 'Lists', group: 'main' },
  types: { pattern: 'types/:type?', label: 'By type', group: 'main' },
  areas: { pattern: 'areas', label: 'All areas', group: 'structure' },
  tree: { pattern: 'tree/:areaId?/:topicId?', label: 'Tree', group: 'structure' },
  area: { pattern: 'a/:areaId', label: 'Area', group: 'none' },
  search: { pattern: 'search', label: 'Search', group: 'none' },
  periods: { pattern: 'periods/:periodIdOrMonth?', label: 'Periods', group: 'none' },
  people: { pattern: 'people/:personId?', label: 'People', group: 'none' },
  trash: { pattern: 'trash', label: 'Trash', group: 'system' },
  settings: { pattern: 'settings', label: 'Settings', group: 'system' },
} as const satisfies Record<RouteName, RouteDefinition>;

export const ROUTE_NAMES = Object.keys(ROUTES) as RouteName[];

/** The screen an empty or unknown address shows. */
export const DEFAULT_ROUTE: Route = { name: 'next' };

const HEADS: ReadonlyMap<string, RouteName> = new Map<string, RouteName>([
  ...ROUTE_NAMES.map((name): [string, RouteName] => [ROUTES[name].pattern.split('/')[0] ?? name, name]),
  // A second address for What changed.
  ['changed', 'changes'],
]);

function isTypeFilter(value: string): value is TypeFilter {
  return (TYPE_FILTERS as readonly string[]).includes(value);
}

function decode(part: string | undefined): string | undefined {
  if (part === undefined || part === '') return undefined;
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
}

/** An id from the address, or undefined when it is not shaped like one. */
function id(part: string | undefined): string | undefined {
  const value = decode(part);
  return value !== undefined && isUlid(value) ? value : undefined;
}

function routeFrom(parts: readonly string[], query: URLSearchParams): Route {
  const name = HEADS.get(parts[0] ?? '');
  switch (name) {
    case undefined:
      return DEFAULT_ROUTE;
    case 'area': {
      const areaId = id(parts[1]);
      return areaId === undefined ? { name: 'areas' } : { name: 'area', areaId };
    }
    case 'tree': {
      const areaId = id(parts[1]);
      const topicId = areaId === undefined ? undefined : id(parts[2]);
      return { name: 'tree', ...(areaId !== undefined ? { areaId } : {}), ...(topicId !== undefined ? { topicId } : {}) };
    }
    case 'lists': {
      const listId = id(parts[1]);
      return { name: 'lists', ...(listId !== undefined ? { listId } : {}) };
    }
    case 'types': {
      const type = decode(parts[1]);
      return { name: 'types', ...(type !== undefined && isTypeFilter(type) ? { type } : {}) };
    }
    case 'search':
      return { name: 'search', query: query.get('q') ?? '' };
    case 'periods': {
      const month = monthSchema.safeParse(decode(parts[1]));
      if (month.success) return { name: 'periods', month: month.data };
      const periodId = id(parts[1]);
      return { name: 'periods', ...(periodId !== undefined ? { periodId } : {}) };
    }
    case 'people': {
      const personId = id(parts[1]);
      return { name: 'people', ...(personId !== undefined ? { personId } : {}) };
    }
    default:
      return { name };
  }
}

/** Reads an address. Anything it does not understand is the default screen; a malformed id is dropped. */
export function parseHash(hash: string): AppLocation {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const mark = raw.indexOf('?');
  const path = mark === -1 ? raw : raw.slice(0, mark);
  const query = new URLSearchParams(mark === -1 ? '' : raw.slice(mark + 1));
  const selected = query.get('sel');
  return {
    route: routeFrom(path.split('/').filter((part) => part !== ''), query),
    selected: selected !== null && isUlid(selected) ? selected : null,
  };
}

function pathOf(route: Route): string {
  switch (route.name) {
    case 'area':
      return `a/${route.areaId}`;
    case 'tree':
      return ['tree', ...(route.areaId !== undefined ? [route.areaId, ...(route.topicId !== undefined ? [route.topicId] : [])] : [])].join('/');
    case 'lists':
      return route.listId !== undefined ? `lists/${route.listId}` : 'lists';
    case 'types':
      return route.type !== undefined ? `types/${route.type}` : 'types';
    case 'periods':
      if (route.month !== undefined) return `periods/${route.month}`;
      return route.periodId !== undefined ? `periods/${route.periodId}` : 'periods';
    case 'people':
      return route.personId !== undefined ? `people/${route.personId}` : 'people';
    default:
      return route.name;
  }
}

/** Writes an address, `#` included. `parseHash(formatHash(x))` is `x`. */
export function formatHash(route: Route, selected: string | null = null): string {
  const query = new URLSearchParams();
  if (route.name === 'search' && route.query !== '') query.set('q', route.query);
  if (selected !== null) query.set('sel', selected);
  const tail = query.toString();
  return `#${pathOf(route)}${tail === '' ? '' : `?${tail}`}`;
}

export function sameRoute(a: Route, b: Route): boolean {
  return formatHash(a) === formatHash(b);
}
