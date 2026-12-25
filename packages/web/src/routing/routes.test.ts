import { describe, expect, test } from 'vitest';
import { Router, type HashHost } from './router.js';
import { DEFAULT_ROUTE, formatHash, parseHash, ROUTE_NAMES, ROUTES, TYPE_FILTERS, type Route } from './routes.js';

const AREA = '01HAAAAAAAAAAAAAAAAAAAAAAA';
const TOPIC = '01HBBBBBBBBBBBBBBBBBBBBBBB';
const ITEM = '01HCCCCCCCCCCCCCCCCCCCCCCC';

describe('the route table', () => {
  test('reads the addresses', () => {
    expect(parseHash('').route).toEqual({ name: 'next' });
    expect(parseHash('#next').route).toEqual({ name: 'next' });
    expect(parseHash('#timeline').route).toEqual({ name: 'timeline' });
    expect(parseHash('#inbox').route).toEqual({ name: 'inbox' });
    expect(parseHash('#lists').route).toEqual({ name: 'lists' });
    expect(parseHash('#types/person').route).toEqual({ name: 'types', type: 'person' });
    expect(parseHash('#types/project').route).toEqual({ name: 'types', type: 'project' });
    expect(parseHash('#areas').route).toEqual({ name: 'areas' });
    expect(parseHash(`#a/${AREA}`).route).toEqual({ name: 'area', areaId: AREA });
    expect(parseHash('#tree').route).toEqual({ name: 'tree' });
    expect(parseHash(`#tree/${AREA}`).route).toEqual({ name: 'tree', areaId: AREA });
  });

  test('reads the added addresses', () => {
    expect(parseHash(`#tree/${AREA}/${TOPIC}`).route).toEqual({ name: 'tree', areaId: AREA, topicId: TOPIC });
    expect(parseHash(`#lists/${TOPIC}`).route).toEqual({ name: 'lists', listId: TOPIC });
    expect(parseHash('#search?q=rear+tire').route).toEqual({ name: 'search', query: 'rear tire' });
    expect(parseHash('#trash').route).toEqual({ name: 'trash' });
    expect(parseHash('#settings').route).toEqual({ name: 'settings' });
    expect(parseHash('#changes').route).toEqual({ name: 'changes' });
  });

  test('the selected item is part of the address on any route', () => {
    expect(parseHash(`#a/${AREA}?sel=${ITEM}`)).toEqual({ route: { name: 'area', areaId: AREA }, selected: ITEM });
    expect(parseHash(`#search?q=tire&sel=${ITEM}`)).toEqual({ route: { name: 'search', query: 'tire' }, selected: ITEM });
    expect(parseHash('#next?sel=not-an-id').selected).toBeNull();
  });

  test('what it does not understand is the default screen, and a malformed id is dropped', () => {
    expect(parseHash('#nowhere/at/all').route).toEqual(DEFAULT_ROUTE);
    expect(parseHash('#a/../../etc').route).toEqual({ name: 'areas' });
    expect(parseHash('#tree/nope').route).toEqual({ name: 'tree' });
    expect(parseHash('#types/dragon').route).toEqual({ name: 'types' });
    expect(parseHash('#a/%E0%A4%A').route).toEqual({ name: 'areas' });
  });

  test('every route writes an address that reads back the same', () => {
    const routes: Route[] = [
      { name: 'next' },
      { name: 'timeline' },
      { name: 'inbox' },
      { name: 'lists' },
      { name: 'lists', listId: TOPIC },
      { name: 'types' },
      ...TYPE_FILTERS.map((type): Route => ({ name: 'types', type })),
      { name: 'areas' },
      { name: 'area', areaId: AREA },
      { name: 'tree' },
      { name: 'tree', areaId: AREA },
      { name: 'tree', areaId: AREA, topicId: TOPIC },
      { name: 'search', query: 'a & b = c? #yes' },
      { name: 'search', query: '' },
      { name: 'trash' },
      { name: 'settings' },
      { name: 'changes' },
      { name: 'periods' },
      { name: 'periods', periodId: TOPIC },
      { name: 'people' },
      { name: 'people', personId: ITEM },
    ];
    expect(new Set(routes.map((route) => route.name))).toEqual(new Set(ROUTE_NAMES));
    for (const route of routes) {
      expect(parseHash(formatHash(route))).toEqual({ route, selected: null });
      expect(parseHash(formatHash(route, ITEM))).toEqual({ route, selected: ITEM });
    }
    expect(formatHash({ name: 'area', areaId: AREA })).toBe(`#a/${AREA}`);
    expect(ROUTES.area.pattern).toBe('a/:areaId');
  });

  test('periods, people, and the second address of What changed', () => {
    expect(parseHash('#periods').route).toEqual({ name: 'periods' });
    expect(parseHash(`#periods/${TOPIC}`).route).toEqual({ name: 'periods', periodId: TOPIC });
    expect(parseHash('#periods/nope').route).toEqual({ name: 'periods' });
    expect(parseHash(`#people/${ITEM}`).route).toEqual({ name: 'people', personId: ITEM });
    expect(parseHash('#changed').route).toEqual({ name: 'changes' });
    // The navigation's order: What changed sits with Do next and Timeline, Trash and Settings at the foot.
    expect(ROUTE_NAMES.filter((name) => ROUTES[name].group !== 'none')).toEqual(['next', 'timeline', 'changes', 'inbox', 'lists', 'types', 'areas', 'tree', 'trash', 'settings']);
  });
});

/** A window's hash and history, enough for the router. */
function fakeWindow(hash = ''): HashHost & { entries: string[]; back(): void } {
  const listeners = new Set<() => void>();
  const entries = [hash];
  const fire = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const host = {
    entries,
    location: {
      get hash(): string {
        return entries[entries.length - 1] ?? '';
      },
      set hash(next: string) {
        entries.push(next);
        queueMicrotask(fire);
      },
    },
    history: {
      replaceState(_data: unknown, _unused: string, url: string): void {
        entries[entries.length - 1] = url;
      },
      // As a browser does it: the entry goes, and `hashchange` comes later.
      back(): void {
        if (entries.length > 1) entries.pop();
        queueMicrotask(fire);
      },
    },
    addEventListener: (_type: 'hashchange', listener: () => void) => void listeners.add(listener),
    removeEventListener: (_type: 'hashchange', listener: () => void) => void listeners.delete(listener),
    back(): void {
      entries.pop();
      fire();
    },
  };
  return host;
}

describe('the router', () => {
  test('navigating changes the address and tells subscribers once', async () => {
    const host = fakeWindow('#next');
    const router = new Router(host);
    let calls = 0;
    router.subscribe(() => calls++);
    router.navigate({ name: 'area', areaId: AREA });
    expect(router.location().route).toEqual({ name: 'area', areaId: AREA });
    await Promise.resolve();
    expect(calls).toBe(1);
    expect(host.entries).toEqual(['#next', `#a/${AREA}`]);
  });

  test('opening an item adds an entry, so Back closes the panel and reload keeps it', () => {
    const host = fakeWindow(`#a/${AREA}`);
    const router = new Router(host);
    router.subscribe(() => undefined);
    router.select(ITEM);
    expect(host.entries).toEqual([`#a/${AREA}`, `#a/${AREA}?sel=${ITEM}`]);
    // A reload starts a new router on the same address.
    expect(new Router(host).location()).toEqual({ route: { name: 'area', areaId: AREA }, selected: ITEM });
    host.back();
    expect(router.location().selected).toBeNull();
  });

  test('moving from one open item to another replaces the entry', () => {
    const host = fakeWindow(`#a/${AREA}`);
    const router = new Router(host);
    router.select(ITEM);
    router.select(TOPIC);
    expect(host.entries).toEqual([`#a/${AREA}`, `#a/${AREA}?sel=${TOPIC}`]);
    router.select(null);
    expect(host.entries.at(-1)).toBe(`#a/${AREA}`);
  });

  test('closing the panel leaves no entry behind, so Back does not open it again', async () => {
    const host = fakeWindow('#inbox');
    const router = new Router(host);
    router.subscribe(() => undefined);
    router.navigate({ name: 'area', areaId: AREA });
    await Promise.resolve();
    router.select(ITEM);
    router.select(TOPIC);
    router.select(null);
    // Closed at once, whenever the browser gets round to its event.
    expect(router.location().selected).toBeNull();
    await Promise.resolve();
    expect(host.entries).toEqual(['#inbox', `#a/${AREA}`]);
    expect(host.entries.some((entry) => entry.includes('sel='))).toBe(false);
    // Back now leaves the area; it does not reopen the panel.
    host.back();
    expect(router.location()).toEqual({ route: { name: 'inbox' }, selected: null });

    // Open, close, open, close: still nothing to go back into.
    router.select(ITEM);
    router.select(null);
    await Promise.resolve();
    router.select(TOPIC);
    router.select(null);
    await Promise.resolve();
    expect(host.entries).toEqual(['#inbox']);
  });

  test('a panel that was open when the page loaded closes in place, without leaving the page', async () => {
    const host = fakeWindow(`#a/${AREA}?sel=${ITEM}`);
    const router = new Router(host);
    router.select(null);
    await Promise.resolve();
    expect(host.entries).toEqual([`#a/${AREA}`]);
    expect(router.location().selected).toBeNull();
  });

  test('Back pressed while the panel is open closes it, and closing afterwards goes nowhere', async () => {
    const host = fakeWindow(`#a/${AREA}`);
    const router = new Router(host);
    router.subscribe(() => undefined);
    router.select(ITEM);
    host.back();
    expect(router.location().selected).toBeNull();
    router.select(null);
    await Promise.resolve();
    expect(host.entries).toEqual([`#a/${AREA}`]);
  });

  test('navigating elsewhere closes the panel unless told to keep an item open', () => {
    const host = fakeWindow(`#a/${AREA}?sel=${ITEM}`);
    const router = new Router(host);
    router.navigate({ name: 'inbox' });
    expect(router.location()).toEqual({ route: { name: 'inbox' }, selected: null });
    router.navigate({ name: 'area', areaId: AREA }, { selected: ITEM });
    expect(router.location().selected).toBe(ITEM);
  });
});
