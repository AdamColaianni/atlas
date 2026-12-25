/**
 * jsdom has no `matchMedia`. This stands in for a phone: every query about a
 * narrow or a touch screen matches. Returns the function that puts back what
 * was there; `turn(false)` widens the screen while something is rendered.
 */
export function asPhone(): { turn(phone: boolean): void; restore(): void } {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'matchMedia');
  const listeners = new Set<() => void>();
  let phone = true;
  Object.defineProperty(globalThis, 'matchMedia', {
    configurable: true,
    value: (media: string) => ({
      media,
      get matches() {
        return phone && /max-width|pointer: ?coarse/.test(media);
      },
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    }),
  });
  return {
    turn: (to) => {
      phone = to;
      for (const listener of [...listeners]) listener();
    },
    restore: () => {
      if (before) Object.defineProperty(globalThis, 'matchMedia', before);
      else Reflect.deleteProperty(globalThis, 'matchMedia');
    },
  };
}
