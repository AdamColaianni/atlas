// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { forgetDevicePreferences, readDevicePreference, useDeviceIdSet, useDevicePreference, useNavigationWidth, useThemePreference, writeDevicePreference } from './device.js';

/** The device's storage, stood in for: the test runtime offers none of its own. */
const stored = new Map<string, string>();
const working = {
  getItem: (key: string): string | null => stored.get(key) ?? null,
  setItem: (key: string, value: string): void => void stored.set(key, value),
  removeItem: (key: string): void => void stored.delete(key),
};
const broken = {
  getItem: (): string | null => {
    throw new Error('storage is off');
  },
  setItem: (): void => {
    throw new Error('storage is off');
  },
  removeItem: (): void => {
    throw new Error('storage is off');
  },
};
const had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const install = (value: unknown): void => void Object.defineProperty(globalThis, 'localStorage', { value, configurable: true, writable: true });

beforeEach(() => {
  stored.clear();
  install(working);
  forgetDevicePreferences();
});
afterEach(() => {
  cleanup();
  if (had !== undefined) Object.defineProperty(globalThis, 'localStorage', had);
});

describe('preferences kept on the device', () => {
  it('are stored under one prefix, read back by a new page, and shared by every reader', () => {
    const a = renderHook(() => useDevicePreference('example'));
    const b = renderHook(() => useDevicePreference('example'));
    expect(a.result.current[0]).toBeNull();
    act(() => a.result.current[1]('one'));
    expect(b.result.current[0]).toBe('one');
    expect(stored.get('atlas.example')).toBe('one');
    forgetDevicePreferences();
    expect(readDevicePreference('example')).toBe('one');
    act(() => b.result.current[1](null));
    expect(a.result.current[0]).toBeNull();
    expect(stored.has('atlas.example')).toBe(false);
  });

  it('still hold a choice for the page when storage is off, and never throw', () => {
    install(broken);
    expect(readDevicePreference('nav')).toBeNull();
    const width = renderHook(() => useNavigationWidth());
    expect(width.result.current.collapsed).toBe(false);
    act(() => width.result.current.toggle());
    expect(width.result.current.collapsed).toBe(true);
    install(undefined);
    forgetDevicePreferences();
    expect(readDevicePreference('nav')).toBeNull();
    expect(() => writeDevicePreference('nav', 'wide')).not.toThrow();
  });

  it('keep the navigation wide unless it was collapsed', () => {
    const width = renderHook(() => useNavigationWidth());
    expect(width.result.current.collapsed).toBe(false);
    act(() => width.result.current.setCollapsed(true));
    expect(stored.get('atlas.nav')).toBe('collapsed');
    act(() => width.result.current.toggle());
    expect(width.result.current.collapsed).toBe(false);
    expect(stored.get('atlas.nav')).toBe('wide');
  });

  it('follow the system\'s theme until one is chosen', () => {
    const theme = renderHook(() => useThemePreference());
    expect(theme.result.current).toMatchObject({ theme: 'light', chosen: null });
    act(() => theme.result.current.set('dark'));
    expect(theme.result.current).toMatchObject({ theme: 'dark', chosen: 'dark' });
    act(() => theme.result.current.set(null));
    expect(theme.result.current.chosen).toBeNull();
    // Something else in storage is not a theme.
    stored.set('atlas.theme', 'sepia');
    forgetDevicePreferences();
    expect(renderHook(() => useThemePreference()).result.current.chosen).toBeNull();
  });

  it('keep a set of ids, and read a damaged one as empty', () => {
    const set = renderHook(() => useDeviceIdSet('declined'));
    expect([...set.result.current.ids]).toEqual([]);
    act(() => set.result.current.add('a'));
    act(() => set.result.current.add('a'));
    act(() => set.result.current.add('b'));
    expect([...set.result.current.ids]).toEqual(['a', 'b']);
    act(() => set.result.current.remove('a'));
    expect(JSON.parse(stored.get('atlas.declined') ?? '')).toEqual(['b']);
    stored.set('atlas.declined', '{not json');
    forgetDevicePreferences();
    expect([...renderHook(() => useDeviceIdSet('declined')).result.current.ids]).toEqual([]);
  });
});
