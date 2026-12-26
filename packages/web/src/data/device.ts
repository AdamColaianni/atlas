import { useCallback, useMemo, useSyncExternalStore } from 'react';

/**
 * Preferences kept on this device and nowhere else: the width of the
 * navigation, the theme, which offers were declined, and what is typed and
 * not saved yet (`form-drafts.ts`, capture). They are not data, are
 * not synced, and are lost with the browser's storage; each has a default
 * that applies when nothing is stored or storage is off.
 */

const PREFIX = 'atlas.';
const listeners = new Map<string, Set<() => void>>();
/** What was last set here, for a device where storage is off: the choice then lasts until the page closes. */
const held = new Map<string, string | null>();

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** The stored text of a preference, or null. Never throws. */
export function readDevicePreference(key: string): string | null {
  if (held.has(key)) return held.get(key) ?? null;
  try {
    return storage()?.getItem(PREFIX + key) ?? null;
  } catch {
    return null;
  }
}

/** Stores a preference on this device. Null removes it. Never throws. */
export function writeDevicePreference(key: string, value: string | null): void {
  held.set(key, value);
  try {
    if (value === null) storage()?.removeItem(PREFIX + key);
    else storage()?.setItem(PREFIX + key, value);
  } catch {
    // Storage may be off or full; the choice then lasts until the page closes.
  }
  for (const listener of [...(listeners.get(key) ?? [])]) listener();
}

/** Removes a preference, and says whether the device's storage no longer holds it. */
export function removeDevicePreference(key: string): boolean {
  writeDevicePreference(key, null);
  try {
    return (storage()?.getItem(PREFIX + key) ?? null) === null;
  } catch {
    return false;
  }
}

function subscribe(key: string, listener: () => void): () => void {
  const set = listeners.get(key) ?? new Set();
  listeners.set(key, set);
  set.add(listener);
  return () => set.delete(listener);
}

/** For tests: forgets what was set in this page, so the next read is from storage. */
export function forgetDevicePreferences(): void {
  held.clear();
}

/** One preference as text, shared by every component that reads it. */
export function useDevicePreference(key: string): readonly [string | null, (value: string | null) => void] {
  const value = useSyncExternalStore(
    useCallback((listener: () => void) => subscribe(key, listener), [key]),
    () => readDevicePreference(key),
    () => readDevicePreference(key),
  );
  const set = useCallback((next: string | null) => writeDevicePreference(key, next), [key]);
  return [value, set] as const;
}

// ------------------------------------------------------------ navigation

export interface NavigationWidth {
  /** The navigation is the narrow rail of icons. */
  readonly collapsed: boolean;
  setCollapsed(collapsed: boolean): void;
  toggle(): void;
}

/** Whether the navigation is collapsed to its narrow rail. Kept on the device. Wide unless the user chose otherwise. */
export function useNavigationWidth(): NavigationWidth {
  const [value, set] = useDevicePreference('nav');
  const collapsed = value === 'collapsed';
  const setCollapsed = useCallback((next: boolean) => set(next ? 'collapsed' : 'wide'), [set]);
  const toggle = useCallback(() => set(readDevicePreference('nav') === 'collapsed' ? 'wide' : 'collapsed'), [set]);
  return useMemo(() => ({ collapsed, setCollapsed, toggle }), [collapsed, setCollapsed, toggle]);
}

// ----------------------------------------------------------------- theme

export type Theme = 'light' | 'dark';
export const THEMES: readonly Theme[] = ['light', 'dark'];

export interface ThemePreference {
  /** The theme in effect: the user's choice, or the system's when there is none. */
  readonly theme: Theme;
  /** What was chosen on this device, or null when nothing was. */
  readonly chosen: Theme | null;
  /** Null goes back to following the system. */
  set(theme: Theme | null): void;
}

function systemTheme(): Theme {
  try {
    return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches === true ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

/**
 * The theme, chosen in Settings and kept on the device. This only holds the
 * choice: putting it on the document is the app shell's.
 */
export function useThemePreference(): ThemePreference {
  const [value, set] = useDevicePreference('theme');
  const chosen: Theme | null = value === 'light' || value === 'dark' ? value : null;
  const theme = chosen ?? systemTheme();
  return useMemo(() => ({ theme, chosen, set }), [theme, chosen, set]);
}

// --------------------------------------------------------------- capture

/** Where "Open the new item after placing a thought" is kept. */
const OPEN_PLACED = 'capture.open-placed';

/** Whether the item a thought was placed in, or became, opens beside the screen. On unless it was switched off on this device. */
export function opensPlaced(): boolean {
  return readDevicePreference(OPEN_PLACED) !== 'off';
}

/** The setting behind `opensPlaced`, for Settings. Each device has its own; it never syncs. */
export function useOpenPlaced(): readonly [boolean, (open: boolean) => void] {
  const [value, set] = useDevicePreference(OPEN_PLACED);
  return [value !== 'off', useCallback((open: boolean) => set(open ? 'on' : 'off'), [set])] as const;
}

// -------------------------------------------------------------- id lists

function parse(text: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(text ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((one): one is string => typeof one === 'string') : [];
  } catch {
    return [];
  }
}

/** A set of ids kept on the device, for things declined here ("keep as a task"). */
export function useDeviceIdSet(key: string): { readonly ids: ReadonlySet<string>; add(id: string): void; remove(id: string): void } {
  const [value, set] = useDevicePreference(key);
  const ids = useMemo((): ReadonlySet<string> => new Set(parse(value)), [value]);
  const add = useCallback(
    (id: string) => {
      const now = parse(readDevicePreference(key));
      if (!now.includes(id)) set(JSON.stringify([...now, id].slice(-500)));
    },
    [key, set],
  );
  const remove = useCallback((id: string) => set(JSON.stringify(parse(readDevicePreference(key)).filter((one) => one !== id))), [key, set]);
  return useMemo(() => ({ ids, add, remove }), [ids, add, remove]);
}
