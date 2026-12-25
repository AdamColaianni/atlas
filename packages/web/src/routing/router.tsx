import { createContext, useCallback, useContext, useMemo, useSyncExternalStore, type AnchorHTMLAttributes, type ReactNode } from 'react';
import { formatHash, parseHash, type AppLocation, type Route } from './routes.js';

/**
 * Navigation over the hash. A link is a plain `<a href="#…">`, so opening in
 * a new window, Back, and reload all work with no code of ours.
 */

/** The part of `window` the router uses, so a test can stand in for it. */
export interface HashHost {
  readonly location: { hash: string };
  readonly history: { replaceState(data: unknown, unused: string, url: string): void; back?(): void };
  addEventListener(type: 'hashchange', listener: () => void): void;
  removeEventListener(type: 'hashchange', listener: () => void): void;
}

export interface NavigateOptions {
  /** The item to open beside the screen. Left out, none is open. */
  readonly selected?: string | null;
  /** Replace the current history entry instead of adding one. */
  readonly replace?: boolean;
}

export class Router {
  private readonly host: HashHost;
  private readonly listeners = new Set<() => void>();
  private current: AppLocation;
  private hash: string;
  /**
   * Set while the history entry the app is on was added by opening the
   * panel here: the address of the entry beneath it. Closing the panel then
   * goes back to that entry, so Back never opens the panel again.
   */
  private opened: { readonly beneath: string } | null = null;
  /** The address a `history.back()` of ours is on its way to. The browser reports it later. */
  private awaiting: string | null = null;

  constructor(host: HashHost) {
    this.host = host;
    this.hash = host.location.hash;
    this.current = parseHash(this.hash);
  }

  readonly location = (): AppLocation => {
    // The address may have changed without an event reaching us yet.
    if (this.awaiting === null && this.host.location.hash !== this.hash) this.read();
    return this.current;
  };

  readonly subscribe = (listener: () => void): (() => void) => {
    if (this.listeners.size === 0) this.host.addEventListener('hashchange', this.onHashChange);
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.host.removeEventListener('hashchange', this.onHashChange);
    };
  };

  /** Goes to a screen. Adds a history entry, so Back returns. */
  navigate(route: Route, options: NavigateOptions = {}): void {
    if (options.replace !== true) this.opened = null;
    this.go(formatHash(route, options.selected ?? null), options.replace === true);
  }

  /**
   * Opens an item beside the current screen, or closes the panel with null.
   * Opening adds a history entry, so Back closes the panel; moving from one
   * open item to another replaces it, so Back does not walk through every
   * item looked at. Closing removes the panel's entry: it goes back to the
   * entry beneath when opening added one, and otherwise replaces the entry
   * in place. Either way Back, after closing, does not open the panel again.
   */
  select(nodeId: string | null): void {
    const { route, selected } = this.location();
    if (selected === nodeId) return;
    const hash = formatHash(route, nodeId);
    if (nodeId === null) {
      const opened = this.opened;
      this.opened = null;
      if (opened !== null && opened.beneath === hash && this.host.history.back !== undefined && this.awaiting === null) {
        // Show the closed panel now; the browser reports the new address later.
        this.awaiting = hash;
        this.hash = hash;
        this.current = parseHash(hash);
        this.host.history.back();
        for (const listener of [...this.listeners]) listener();
        return;
      }
      this.go(hash, true);
      return;
    }
    if (selected === null) {
      const beneath = this.host.location.hash;
      this.go(hash, false);
      this.opened = { beneath: beneath === '' ? '' : beneath };
      return;
    }
    this.go(hash, true);
  }

  private go(hash: string, replace: boolean): void {
    this.awaiting = null;
    if (hash === this.host.location.hash) return;
    if (replace) {
      this.host.history.replaceState(null, '', hash);
      this.changed();
    } else {
      this.host.location.hash = hash;
      // Browsers send `hashchange` later; reading now keeps `location()` right in between.
      this.changed();
    }
  }

  private readonly onHashChange = (): void => {
    if (this.awaiting !== null) {
      // Our own step back has arrived (or something else moved first): the address is the browser's again.
      this.awaiting = null;
    } else if (this.host.location.hash !== this.hash) {
      // Back, Forward, or a link: the entry the app is on is no longer the one opening the panel added.
      this.opened = null;
    }
    this.changed();
  };

  private read(): void {
    this.hash = this.host.location.hash;
    this.current = parseHash(this.hash);
  }

  private changed(): void {
    if (this.host.location.hash === this.hash) return;
    this.read();
    for (const listener of [...this.listeners]) listener();
  }
}

const RouterContext = createContext<Router | null>(null);

export function RouterProvider({ router, children }: { readonly router: Router; readonly children: ReactNode }): ReactNode {
  return <RouterContext.Provider value={router}>{children}</RouterContext.Provider>;
}

export function useRouter(): Router {
  const router = useContext(RouterContext);
  if (router === null) throw new Error('This component needs a <RouterProvider> above it.');
  return router;
}

/** Where the app is now. */
export function useLocation(): AppLocation {
  const router = useRouter();
  return useSyncExternalStore(router.subscribe, router.location, router.location);
}

export interface Navigation {
  readonly route: Route;
  /** The item open in the detail panel, or null. */
  readonly selected: string | null;
  navigate(route: Route, options?: NavigateOptions): void;
  /** Opens an item beside the current screen; null closes the panel. */
  select(nodeId: string | null): void;
  /** The address of a screen, for an `href`. */
  href(route: Route, selected?: string | null): string;
  /** The address of the current screen with this item open. */
  hrefSelecting(nodeId: string): string;
}

export function useNavigation(): Navigation {
  const router = useRouter();
  const { route, selected } = useLocation();
  const navigate = useCallback((to: Route, options?: NavigateOptions) => router.navigate(to, options), [router]);
  const select = useCallback((nodeId: string | null) => router.select(nodeId), [router]);
  return useMemo(
    () => ({
      route,
      selected,
      navigate,
      select,
      href: (to: Route, open: string | null = null) => formatHash(to, open),
      hrefSelecting: (nodeId: string) => formatHash(route, nodeId),
    }),
    [route, selected, navigate, select],
  );
}

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  readonly to: Route;
  /** The item to open beside the screen. */
  readonly selected?: string | null;
}

/** A plain anchor to a screen. It carries no look; `aria-current` marks the screen the app is on. */
export function Link({ to, selected = null, children, ...rest }: LinkProps): ReactNode {
  const { route } = useLocation();
  const href = formatHash(to, selected);
  const current = formatHash(route) === formatHash(to);
  return (
    <a href={href} aria-current={current ? 'page' : undefined} {...rest}>
      {children}
    </a>
  );
}
