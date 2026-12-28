import { Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  AtlasProvider,
  CaptureProvider,
  InteractionProvider,
  RouterProvider,
  Link,
  usePanelKind,
  useAreaPage,
  formatHash,
  useCapture,
  useCommand,
  useFrame,
  useNavigation,
  useThemePreference,
  type AtlasRuntime,
  type FrameData,
  type FrameView,
  type NavEntry,
  type Router,
  type Route,
  type CommandId,
} from '../index.js';
import { IconButton, Lock } from '../ui/controls.js';
import { Icon } from '../ui/icons.js';
import { Boundary, Broken, Loaded, code, warm } from '../ui/boundary.js';
import { CopyStatus, ReadStatus } from '../ui/feedback.js';
import { SidePanel, useModal } from '../ui/overlay.js';
import { Capture } from './Capture.js';
import { Commands } from './Commands.js';
import { RequestItem, type ItemRequest } from './item-request.js';
import { useKeptFocus } from './row-focus.js';
import { Undo } from './Undo.js';
const item = code(async () => ({ default: (await import('./Item.js')).Item }));

const phoneMedia = () => globalThis.matchMedia?.('(max-width:820px), (pointer:coarse) and (max-width:1000px) and (max-height:500px)');
function listen(listener: () => void) {
  const media = phoneMedia();
  media?.addEventListener('change', listener);
  return () => media?.removeEventListener('change', listener);
}
const isPhone = () => phoneMedia()?.matches ?? false;

function NavLink({ entry, dock = false, close }: { entry: NavEntry; dock?: boolean; close?: () => void }) {
  const { route } = useNavigation();
  const { name, label, count, of, attention } = entry;
  return (
    <Link
      to={entry.route}
      onClick={close}
      title={label}
      aria-label={count === null ? label : label + ' ' + count + (of === null ? '' : ' of ' + of)}
      className={route.name === name ? 'on' : ''}
    >
      <Icon name={name === 'changes' ? 'changed' : name} />
      {label}
      {!dock && count !== null && (
        <span className={attention ? 'hot' : ''}>
          {count}
          {of !== null && '/' + of}
        </span>
      )}
    </Link>
  );
}

function Sidebar({ frame, menu, close }: { frame: FrameView; menu: boolean; close: () => void }) {
  const { route } = useNavigation();
  const hide = useRef<HTMLButtonElement>(null);
  const ref = useModal<HTMLElement>(menu, { modal: true, onClose: close, initialFocus: () => hide.current });
  const data = frame.data;
  const small = data?.navigationCollapsed;
  const links = (entries: readonly NavEntry[]) => entries.map((entry) => <NavLink key={entry.name} entry={entry} close={close} />);
  return (
    <aside id="sidebar" ref={ref} role={menu ? 'dialog' : undefined} aria-modal={menu || undefined} aria-label="Navigation">
      <div className="brand">
        <Link id="workspace" to={{ name: 'next' }} onClick={close} aria-label="Atlas · Do next">
          <svg viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">
            <path d="M2 26 14 4q2-3 4 0l12 22h-6L16 11 8 26Z" />
            <path d="M11 26 16 17 21 26Z" />
          </svg>
          Atlas
        </Link>
        <IconButton
          name={small ? 'right' : 'left'}
          label={small ? 'Expand navigation' : 'Collapse navigation'}
          id="th"
          aria-controls="nav"
          aria-expanded={!small}
          onClick={frame.actions.toggleNavigation}
        />
        <IconButton name="close" className="phone" id="hide" label="Close menu" ref={hide} onClick={close} />
      </div>
      <nav id="nav" aria-label="Screens">
        <div className="places">
          {data && (
            <>
              {links(data.groups.main)}
              <h4>Structure</h4>
              {links(data.groups.structure)}
              {(['current', 'reference', 'archived'] as const).map((group) => (
                <Fragment key={group}>
                  <h4>{group === 'archived' ? 'archive' : group}</h4>
                  {data.areas[group].map((area) => (
                    <Link
                      key={area.id}
                      to={area.route}
                      onClick={close}
                      aria-label={area.title + (area.private ? ' · Private' : '')}
                      title={area.title}
                      data-initial={area.initials}
                      className={'area' + (route.name === 'area' && route.areaId === area.id ? ' on' : '')}
                    >
                      <Icon name="folder" />
                      {area.private && <Lock />}
                      <span className="name">{area.title}</span>
                      <span>{area.open || ''}</span>
                    </Link>
                  ))}
                </Fragment>
              ))}
            </>
          )}
        </div>
        <div className="workspace">{data && links(data.groups.foot)}</div>
      </nav>
    </aside>
  );
}

function Header({ frame, menu, showMenu, phone, sheet }: { frame: FrameView; menu: boolean; showMenu: () => void; phone: boolean; sheet: boolean }) {
  const { route, selected, navigate } = useNavigation();
  const capture = useCapture();
  const cap = useRef<HTMLInputElement>(null);
  const q = useRef<HTMLInputElement>(null);
  /** Where leaving search returns to: the screen, and the item open beside it. */
  const beforeSearch = useRef<{ route: Route; selected: string | null }>({ route: { name: 'next' }, selected: null });
  const [searching, setSearching] = useState(false);
  const query = route.name === 'search' ? route.query : '';
  const [text, setText] = useState(query);
  useEffect(() => {
    if (route.name !== 'search') beforeSearch.current = { route, selected };
  }, [route, selected]);
  // Opening an item changes the address too, and leaves what is typed here alone.
  const screen = formatHash(route);
  useEffect(() => {
    setText(query);
    setSearching(route.name === 'search');
  }, [query, screen]);
  const search = (on: boolean) => {
    setSearching(on);
    if (!on) {
      setText('');
      if (route.name === 'search') navigate(beforeSearch.current.route, { selected: beforeSearch.current.selected });
    }
  };
  useCommand('search.open', () => {
    setSearching(true);
    q.current?.focus();
  });
  useCommand('capture.open', () => {
    setSearching(false);
    cap.current?.focus();
  });
  useLayoutEffect(() => {
    if (searching) q.current?.focus();
    else if (phone && document.activeElement === q.current) cap.current?.focus();
  }, [searching, phone]);
  return (
    <div className={'top' + (phone && searching ? ' searching' : '')}>
      <IconButton className="phone" name="menu" label="Navigation" id="menu" aria-controls="sidebar" aria-expanded={menu} onClick={showMenu} />
      <form
        className="field capture"
        onSubmit={(e) => {
          e.preventDefault();
          if (!capture.data?.draft.trim()) return;
          // Closing capture gives the focus back to where it was opened from. That is the field, also after a press on the arrow: a key typed there would act on the open item.
          cap.current?.focus();
          capture.actions.begin();
        }}
      >
        <span id="pen">
          <Icon name="pen" />
        </span>
        <input
          id="cap"
          ref={cap}
          placeholder="Capture a thought…"
          aria-label="Capture a thought"
          autoComplete="off"
          enterKeyHint="go"
          value={capture.data?.open ? '' : (capture.data?.draft ?? '')}
          onChange={(e) => capture.actions.setText(e.target.value)}
          readOnly={!capture.data || capture.data.busy}
        />
        <kbd>C</kbd>
        <IconButton id="send" type="submit" name="send" label="Review thought" />
      </form>
      <form
        className="field search"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          navigate({ name: 'search', query: text });
        }}
      >
        <Icon name="search" />
        <input
          id="q"
          ref={q}
          type="search"
          aria-label="Search Atlas"
          placeholder="Search Atlas"
          autoComplete="off"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <kbd>/</kbd>
      </form>
      <IconButton name={searching ? 'close' : 'search'} label="Toggle search" aria-pressed={searching} className="phone" onClick={() => search(!searching)} />
      {!sheet && <Undo />}
      <CopyStatus header />
      {capture.error && !capture.data?.open && !frame.error && <ReadStatus view={capture} label="capture" />}
    </div>
  );
}

const destinations = ['next', 'timeline', 'changes', 'inbox', 'lists', 'types', 'areas', 'tree', 'periods', 'people', 'settings', 'trash'] as const;
function Go({ name }: { name: (typeof destinations)[number] }) {
  const { navigate } = useNavigation();
  useCommand(`go.${name}` satisfies CommandId, () => navigate({ name }));
  return null;
}

const thought = code(async () => ({ default: (await import('./Inbox.js')).Thought }));
type ScreenProps = { phone: boolean; full: boolean; setFull: (on: boolean) => void };
const screens = {
  next: code<ScreenProps>(async () => ({ default: (await import('./DoNext.js')).DoNext })),
  inbox: code<ScreenProps>(() => import('./Inbox.js')),
  areas: code<ScreenProps>(() => import('./Areas.js')),
  area: code<ScreenProps>(() => import('./Area.js')),
  tree: code<ScreenProps>(() => import('./Tree.js')),
  timeline: code<ScreenProps>(() => import('./Timeline.js')),
  periods: code<ScreenProps>(() => import('./Periods.js')),
  lists: code<ScreenProps>(() => import('./Lists.js')),
  people: code<ScreenProps>(() => import('./People.js')),
  types: code<ScreenProps>(() => import('./Types.js')),
  search: code<ScreenProps>(() => import('./Search.js')),
  changes: code<ScreenProps>(() => import('./Changes.js')),
  trash: code<ScreenProps>(() => import('./Trash.js')),
  settings: code<ScreenProps>(() => import('./Settings.js')),
};

/** The tree is one screen whatever is chosen in it: choosing keeps the place on the page, the focus, and Reorder. Any other address is a screen of its own. */
const screenOf = (route: Route) => (route.name === 'tree' ? 'tree' : formatHash(route));

const OFFLINE_AFTER_MS = 2000;
/**
 * What the line above the page says. The line takes room, so "offline" has to
 * last a moment first: until then the line stays as it was, and a connection
 * that comes straight back moves nothing. Anything else is said at once.
 */
function useSettledConnection(connection: FrameData['connection'] | undefined) {
  const [settled, setSettled] = useState(connection?.state === 'offline' ? undefined : connection);
  const waiting = connection?.state === 'offline' && settled?.state !== 'offline';
  useEffect(() => {
    if (!waiting) return setSettled(connection);
    const timer = setTimeout(() => setSettled(connection), OFFLINE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [connection, waiting]);
  return waiting ? settled : connection;
}

export function Shell() {
  // Once the first screen is up, fetch the rest, so no later screen opens on "Loading…".
  useEffect(() => warm([...Object.values(screens), item, thought]), []);
  const frame = useFrame();
  const connection = useSettledConnection(frame.data?.connection);
  const { theme } = useThemePreference();
  const { route, selected, select } = useNavigation();
  const phone = useSyncExternalStore(listen, isPhone);
  const [menu, setMenu] = useState(false);
  const [request, setRequest] = useState<ItemRequest | null>(null);
  const show = (next: ItemRequest) => {
    setRequest(next);
    select(next.id);
  };
  /** The item capture opened by itself: focus stays in the capture field, ready for the next thought. */
  const placed = useRef<string | null>(null);
  useEffect(() => {
    if (request && request.id !== selected) setRequest(null);
    if (placed.current !== selected) placed.current = null;
  }, [selected, request]);
  const screen = screenOf(route);
  useKeptFocus(screen);
  const area = useAreaPage(route.name === 'area' && selected ? route.areaId : null);
  const inline = area.data && (area.data.area.id === selected || [...area.data.topics, ...area.data.archivedTopics].some((t) => t.id === selected));
  const panel = usePanelKind(inline ? null : selected);
  const sheet = phone && (panel === 'node' || panel === 'thought' || panel === 'missing');
  const [expanded, setExpanded] = useState(false);
  const full = expanded && route.name === 'timeline';
  useEffect(() => {
    if (route.name !== 'timeline') setExpanded(false);
    document.scrollingElement?.scrollTo?.(0, 0);
    // On a phone the tree shows one column at a time, and each begins at its top.
  }, [phone ? formatHash(route) : screen]);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    setMenu(false);
  }, [phone, route.name]);
  const closeMenu = () => setMenu(false);
  const failedPanel = (retry: () => void) => (
    <SidePanel phone={phone} close={() => select(null)}>
      <Broken what="these details" retry={retry} />
    </SidePanel>
  );
  return (
    <div className={frame.data?.navigationCollapsed && !phone ? 'narrow' : ''}>
      {destinations.map((name) => (
        <Go key={name} name={name} />
      ))}
      <div className={'app' + (full ? ' full' : '') + (menu ? ' menu' : '') + (sheet ? ' inspecting' : '')}>
        <div className="shade" onClick={() => (menu ? closeMenu() : select(null))} />
        <Sidebar frame={frame} menu={menu} close={closeMenu} />
        <main>
          <Header frame={frame} menu={menu} showMenu={() => setMenu(true)} phone={phone} sheet={sheet || full} />
          <div className="connection-line" role="status">
            {connection?.shown && (
              <>
                <Icon name="offline" />
                {connection.settings ? (
                  <Link to={connection.settings}>{connection.message}</Link>
                ) : connection.state === 'offline' ? 'Offline · Saved here' : connection.message}
              </>
            )}
          </div>
          <div className="body">
            <div id="view">
              {frame.error && <ReadStatus label="navigation" view={frame} />}
              <RequestItem.Provider value={show}>
                <Loaded
                  key={screen}
                  of={screens[route.name]}
                  props={{ phone, full, setFull: setExpanded }}
                  loading={
                    <div className="loading" role="status">
                      Loading…
                    </div>
                  }
                  failed={(retry) => <Broken what="this screen" retry={retry} />}
                />
              </RequestItem.Provider>
            </div>
            {panel === 'loading' && (
              <div role="status" className="loading">
                Loading details…
              </div>
            )}
            {selected && panel === 'thought' && (
              <Loaded key={selected} of={thought} props={{ id: selected, phone }} loading={null} failed={failedPanel} />
            )}
            {selected && (panel === 'node' || panel === 'missing') && (
              <Loaded
                key={selected}
                of={item}
                props={{
                  id: selected,
                  phone,
                  keepFocus: placed.current === selected,
                  request: request?.id === selected ? request : undefined,
                  focusSchedule: request?.control === 'schedule' && request.id === selected,
                  focused: () => setRequest(null),
                }}
                loading={<div role="status">Loading details…</div>}
                failed={failedPanel}
              />
            )}
          </div>
          <div className="dock" role="navigation" aria-label="Shortcuts">
            {frame.data?.groups.dock.map((entry) => (
              <NavLink key={entry.name} entry={entry} dock />
            ))}
          </div>
        </main>
      </div>
      <Commands />
      <Capture
        placed={(id) => {
          placed.current = id;
          document.getElementById('cap')?.focus();
          select(id);
        }}
      />
    </div>
  );
}
export function App({ runtime, router }: { runtime: AtlasRuntime; router: Router }) {
  return (
    <AtlasProvider runtime={runtime}>
      <RouterProvider router={router}>
        <InteractionProvider>
          <CaptureProvider>
            {/* The last resort. What is typed in capture is held by the provider above it, so it is there again after Retry. */}
            <Boundary failed={(retry) => <Broken what="Atlas" retry={retry} />}>
              <Shell />
            </Boundary>
          </CaptureProvider>
        </InteractionProvider>
      </RouterProvider>
    </AtlasProvider>
  );
}
