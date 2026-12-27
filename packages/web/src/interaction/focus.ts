import { fieldKind, isComposing } from './shortcuts.js';

/**
 * Focus for things that open over or beside the page: the capture dialog,
 * the detail panel, a menu. They form a stack. Opening one remembers where
 * focus was and moves it inside; closing puts it back, in whatever order
 * they close. Escape closes the top one only: always for a modal one, and
 * for a panel beside the page unless the key was typed in a field outside
 * it. Escape pressed while text is being composed closes nothing. A modal
 * one keeps Tab inside it. With nothing for Escape to close, whatever has the
 * focus loses it (`dropFocus`).
 *
 * Nothing here draws anything: a component gives its container element and
 * says when it opens and closes.
 */

export interface OverlayOptions {
  /** Called when Escape, or `closeTop`, asks this overlay to close. The owner then closes it. */
  readonly onClose: () => void;
  /** Keeps Tab inside the container. For a dialog; not for a panel beside the page. */
  readonly modal?: boolean;
  /** Where focus goes when it opens. Default: the first thing inside that takes focus, else the container. */
  readonly initialFocus?: () => FocusTarget | null | undefined;
  /** Where focus goes when it closes. Default: where it was when this opened. */
  readonly returnFocus?: () => FocusTarget | null | undefined;
  /** Leave focus where it is on opening (a panel that opens while the user keeps working in the list). */
  readonly keepFocus?: boolean;
}

/** The part of an element the manager uses. */
export interface FocusTarget {
  focus(options?: { preventScroll?: boolean }): void;
  /** False once the element has left the page. Left out, it is taken to be there. */
  readonly isConnected?: boolean;
}

/** The part of a keyboard event the stack reads. */
export interface OverlayKeyPress {
  readonly key: string;
  readonly shiftKey?: boolean;
  readonly isComposing?: boolean;
  readonly target?: unknown;
}

export interface FocusContainer extends FocusTarget {
  contains(other: unknown): boolean;
  querySelectorAll(selectors: string): ArrayLike<FocusTarget & { readonly offsetParent?: unknown; getAttribute?(name: string): string | null }>;
}

/** The part of `document` the manager uses. */
export interface FocusDocument {
  readonly activeElement: unknown;
  /** Where focus falls when the element that had it is removed. */
  readonly body?: unknown;
}

export const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(',');

interface Entry {
  readonly id: number;
  readonly container: FocusContainer;
  readonly options: OverlayOptions;
  /** Where focus was when it opened. Replaced when that place closes first. */
  opener: FocusTarget | null;
}

function isFocusTarget(value: unknown): value is FocusTarget {
  return typeof value === 'object' && value !== null && typeof (value as { focus?: unknown }).focus === 'function';
}

export class OverlayStack {
  private readonly entries: Entry[] = [];
  private readonly listeners = new Set<() => void>();
  private nextId = 1;
  private dropped = false;
  private readonly doc: FocusDocument;

  constructor(doc: FocusDocument) {
    this.doc = doc;
  }

  /** How many are open. */
  get depth(): number {
    return this.entries.length;
  }

  /** Whether the top overlay is modal: the page behind it should be inert. */
  get modalOpen(): boolean {
    return this.entries.some((entry) => entry.options.modal === true);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getDepth = (): number => this.entries.length;

  /** Opens an overlay on top. Returns the function that closes it and puts focus back. */
  open(container: FocusContainer, options: OverlayOptions): () => void {
    const active = this.doc.activeElement;
    const entry: Entry = { id: this.nextId++, container, options, opener: isFocusTarget(active) ? active : null };
    this.entries.push(entry);
    if (options.keepFocus !== true) this.focusInside(entry);
    this.changed();
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      const index = this.entries.indexOf(entry);
      if (index === -1) return;
      const wasTop = index === this.entries.length - 1;
      this.entries.splice(index, 1);
      const target = options.returnFocus?.() ?? entry.opener;
      // Anything opened from inside this one would give focus back to an element that is going away: it gives it to this one's place instead.
      for (const later of this.entries.slice(index)) {
        if (later.opener !== null && container.contains(later.opener)) later.opener = target;
      }
      // Focus goes back only if it is still inside what closed (or nowhere): the user may have moved on.
      const now = this.doc.activeElement;
      const within = container.contains(now);
      // By the time a component's cleanup runs, its elements are gone and focus has fallen to the body: that counts as nowhere.
      const nowhere = now === null || now === undefined || now === this.doc.body || !isFocusTarget(now);
      if (within || (wasTop && nowhere)) this.restore(target);
      this.changed();
    };
  }

  /** Whether this container is the top overlay. */
  isTop(container: FocusContainer): boolean {
    return this.entries[this.entries.length - 1]?.container === container;
  }

  /** Asks the top overlay to close. Returns whether there was one. */
  closeTop(): boolean {
    const top = this.entries[this.entries.length - 1];
    if (top === undefined) return false;
    top.options.onClose();
    return true;
  }

  /**
   * Handles a key press for the stack. Escape closes the top overlay; Tab
   * stays inside a modal one. Returns true when the press was used, and the
   * caller should prevent the default.
   */
  handleKey(press: OverlayKeyPress): boolean {
    const top = this.entries[this.entries.length - 1];
    if (top === undefined) return false;
    // Escape during composition cancels the composition, and is the field's alone.
    if (isComposing(press)) return false;
    if (press.key === 'Escape') {
      // A panel beside the page stays when Escape is typed in a field that is not part of it (a search box on the page).
      if (top.options.modal !== true && fieldKind(press) !== null && !top.container.contains(press.target)) return false;
      top.options.onClose();
      return true;
    }
    if (press.key !== 'Tab' || top.options.modal !== true) return false;
    const stops = this.stops(top.container);
    if (stops.length === 0) {
      top.container.focus({ preventScroll: true });
      return true;
    }
    const active = this.doc.activeElement;
    const first = stops[0];
    const last = stops[stops.length - 1];
    const outside = !top.container.contains(active);
    if (press.shiftKey === true && (active === first || active === top.container || outside)) {
      last?.focus();
      return true;
    }
    if (press.shiftKey !== true && (active === last || outside)) {
      first?.focus();
      return true;
    }
    return false;
  }

  /** Escape took the focus from what had it, and nothing has taken it since: the user left it, so nothing puts it back. */
  get focusDropped(): boolean {
    return this.dropped;
  }

  /**
   * Takes the focus from whatever has it. After what else runs on the same
   * press: a field that puts its saved value back on Escape, and saves on
   * losing focus, has it back by then.
   */
  dropFocus(): void {
    const had = this.doc.activeElement as { blur?: unknown } | null | undefined;
    if (had === null || had === undefined || had === this.doc.body || typeof had.blur !== 'function') return;
    queueMicrotask(() => {
      if (this.doc.activeElement !== had) return;
      this.dropped = true;
      (had as { blur(): void }).blur();
    });
  }

  /** Something took the focus. */
  focusTaken(): void {
    this.dropped = false;
  }

  /** Focus left the top modal overlay some other way (a click behind it): bring it back. */
  contain(): void {
    const top = this.entries[this.entries.length - 1];
    if (top === undefined || top.options.modal !== true) return;
    if (!top.container.contains(this.doc.activeElement)) this.focusInside(top);
  }

  /** Puts focus back: on the place given if it is still on the page, else inside whatever is now on top. */
  private restore(target: FocusTarget | null | undefined): void {
    if (target !== null && target !== undefined && target.isConnected !== false) {
      target.focus({ preventScroll: true });
      return;
    }
    const top = this.entries[this.entries.length - 1];
    if (top !== undefined) this.focusInside(top);
  }

  private stops(container: FocusContainer): FocusTarget[] {
    return Array.from(container.querySelectorAll(FOCUSABLE));
  }

  private focusInside(entry: Entry): void {
    const target = entry.options.initialFocus?.() ?? this.stops(entry.container)[0] ?? entry.container;
    target.focus({ preventScroll: true });
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
