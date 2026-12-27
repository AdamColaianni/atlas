import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { FOCUSABLE, fieldKind, useCommandWhen, useNavigation, useOverlays, type CommandId, type NodeRow } from '../index.js';

/**
 * The keyboard cursor is focus: the row that holds focus has it. With the
 * focus on no row, the keys act on what is open: the item in the panel, else
 * the settings opened last. Nothing here remembers any other row for a
 * command to act on.
 */

/** Keys that rows answer to. While another row or another place's open settings has the focus, they are its own, also when it has no answer. */
const ROW_KEYS: ReadonlySet<CommandId> = new Set<CommandId>([
  'item.toggleDone',
  'item.rename',
  'item.move',
  'item.schedule',
  'item.promote',
  'item.trash',
  'item.archive',
  'item.moveUp',
  'item.moveDown',
  'item.again',
  'item.doNext',
]);
const idOf = (row: Element | null) => row?.closest<HTMLElement>('[data-i]')?.dataset.i;
/** The place whose open settings hold the focus. */
const settingsInFocus = () => {
  const place = document.activeElement?.closest<HTMLElement>('#view [data-settings]');
  return place?.querySelector('[data-options][aria-expanded="true"]') ? place.dataset.settings : undefined;
};
const typing = () => fieldKind({ target: document.activeElement }) !== null;

/**
 * A command of one thing. It acts while the focus is inside what shows the
 * thing, and while the thing is open (`open`) wherever the focus is, unless
 * the key is another row's. It is asked at the press: an element that is
 * removed while it has focus reports no blur.
 */
export function useCommandOf(inside: () => boolean, command: CommandId, run: () => void, enabled: boolean, open: string | null) {
  const { selected } = useNavigation();
  const free = () => {
    if (open === null || (command === 'overlay.close' && typing())) return false;
    const rowKey = ROW_KEYS.has(command);
    const row = rowKey ? focusedRow() : null;
    if (row) return idOf(row) === open;
    const settings = settingsInFocus();
    if (settings === open) return true;
    if (rowKey && settings) return false;
    // The item in the panel comes before any settings that are open.
    return open === selected || !document.getElementById('detail');
  };
  useCommandWhen(command, () => run(), () => enabled && (inside() || free()), () => (inside() ? 'focused' : 'open'));
}

/** `open`: the id of the thing `container` shows, while that is open. Left out, the command acts only from inside. */
export function useCommandWithin(container: RefObject<Element | null>, command: CommandId, run: () => void, enabled = true, open: string | null = null) {
  useCommandOf(() => !!container.current?.contains(document.activeElement), command, run, enabled, open);
}

/**
 * What `d d` deletes, in one place: a focused item, and a focused topic with
 * its items. Never an area, which only its Delete button in Area settings
 * deletes. A topic only with the focus on it: all its items go too.
 */
const deletedByKey: Readonly<Record<NodeRow['kind'], boolean>> = { item: true, topic: true, area: false };
export function useDeleteKey(container: RefObject<Element | null>, { kind }: Pick<NodeRow, 'kind'>, remove: () => void, enabled = true) {
  useCommandWithin(container, 'item.trash', remove, enabled && deletedByKey[kind]);
}

const cursorOf = (row: Element | null | undefined) => (row?.matches('[data-cursor]') ? (row as HTMLElement) : row?.querySelector<HTMLElement>('[data-cursor]'));
/** The cursor of the row that holds focus, also when focus is on one of the row's other buttons. */
export function focusedRow() {
  const active = document.activeElement?.closest('#view *');
  return active ? (active.closest<HTMLElement>('[data-cursor]') ?? cursorOf(active.closest('.it, .lineup, .period-row')) ?? null) : null;
}
/** The row that j, k, and v start from: the one with the cursor, else the open item's. */
export function useCursorRow() {
  const { selected } = useNavigation();
  return () => focusedRow() ?? (selected === null ? null : (rowsInView().find((row) => idOf(row) === selected) ?? null));
}
export function rowsInView() {
  // A row is out of sight only in a hidden column or a closed fold. Asking the browser for each row's style would lay out the page on every key.
  return Array.from(document.querySelectorAll<HTMLElement>('#view [data-cursor]')).filter((row) => !row.closest('[hidden], details:not([open])'));
}

type Place = {
  /** What had focus. */
  control: HTMLElement;
  /** The view or the panel it was in. Null for a dialog, the header, or the navigation. */
  region: 'view' | 'detail' | null;
  section: Element | null;
  /** The button that opened the settings it was in. */
  opener: HTMLElement | null;
  /** Where focus goes when the control is gone, best first: its own row, the rows after it, the rows before it. In the panel, its controls in the same order. */
  next: { element: HTMLElement; id?: string; section: Element | null }[];
};
function placeOf(control: HTMLElement): Place {
  const region = control.closest('#view') ? 'view' : control.closest('#detail') ? 'detail' : null;
  if (!region) return { control, region, section: null, opener: null, next: [] };
  const all = region === 'view' ? rowsInView() : Array.from(document.querySelectorAll<HTMLElement>('#detail :is(' + FOCUSABLE + ')'));
  const own = region === 'view' ? (focusedRow() ?? control) : control;
  const after = all.filter((one) => one === own || own.compareDocumentPosition(one) & Node.DOCUMENT_POSITION_FOLLOWING);
  const before = all.filter((one) => !after.includes(one)).reverse();
  return {
    control,
    region,
    section: control.closest('section'),
    opener: control.closest('[data-settings]')?.querySelector<HTMLElement>('[data-options]') ?? null,
    next: [...after, ...before].map((element) => ({
      element,
      id: element.closest<HTMLElement>('[data-i]')?.dataset.i,
      section: element.closest('section'),
    })),
  };
}
function headingOf(section: Element | null) {
  const before = section?.previousElementSibling;
  return (
    section?.querySelector<HTMLElement>('h1, h2, h3, header') ??
    (before?.matches('h2') ? (before as HTMLElement) : null) ??
    document.querySelector<HTMLElement>('#view h1')
  );
}
/** Where focus goes from a place whose control is gone. */
function successor({ control, region, section, opener, next }: Place) {
  // The panel or a dialog closed, and what opened it is still there.
  if (control.isConnected && !control.matches(':disabled')) return control;
  if (region === 'detail') return next.find(({ element }) => element.isConnected && element.matches(FOCUSABLE))?.element;
  // A control in the settings of a topic or an area went. The rows after it are other things, so focus goes to the settings' own button.
  if (opener?.isConnected) return opener;
  const here = section?.isConnected ? section : null;
  for (const { element, id, section: home } of next) {
    if (here && home !== here) continue;
    if (element.isConnected) return element;
    // The same row drawn another way: a checkbox while selecting.
    const same = id && Array.from((here ?? document).querySelectorAll<HTMLElement>('[data-i]')).find((row) => row.dataset.i === id && row.closest('#view'));
    const cursor = same && cursorOf(same);
    if (cursor) return cursor;
  }
  const heading = headingOf(here);
  if (heading && !heading.matches(FOCUSABLE)) heading.tabIndex = -1;
  return heading;
}

/**
 * Keeps focus on the page when an action takes away the control that had it.
 * It goes to the row itself if it is still there, else the next row, else
 * the one before, else the section's heading; in the panel, to the next
 * control; in a topic's or an area's settings, to the button that opened
 * them. Inside a dialog the focus manager places it. `screen` changes when
 * the app goes to another screen, where none of this applies.
 */
export function useKeptFocus(screen: string) {
  const overlays = useOverlays();
  const last = useRef<Place | null>(null);
  /** The last place among the rows, for when the panel or a dialog closes and the row it came from is gone. */
  const inView = useRef<Place | null>(null);
  useLayoutEffect(() => {
    last.current = null;
    inView.current = null;
  }, [screen]);
  useEffect(() => {
    /** Something that takes no focus was pressed, so the page has none because the user left it. */
    let left = false;
    const onFocus = (e: FocusEvent) => {
      if (!(e.target instanceof HTMLElement)) return;
      left = false;
      last.current = placeOf(e.target);
      if (last.current.region === 'view') inView.current = last.current;
    };
    const nowhere = () => !document.activeElement || document.activeElement === document.body;
    const onPress = () => {
      left = nowhere();
    };
    const check = () => {
      if (!nowhere()) return;
      const place = last.current;
      if (!place) return;
      const { control, region } = place;
      if (control.isConnected) {
        // It was only disabled while its action ran, or a dialog that was pressed beside is still open.
        if ((!(left || overlays.focusDropped) || overlays.modalOpen) && !control.matches(':disabled') && !control.closest('[inert]')) control.focus();
        return;
      }
      if (region === 'detail' && document.getElementById('detail')) return successor(place)?.focus();
      if (overlays.modalOpen) return overlays.contain();
      if (left || overlays.focusDropped) return;
      const from = region === 'view' ? place : inView.current;
      // Rows are reached from the keyboard, so the ring shows wherever focus is put. Not every TypeScript DOM library names the option.
      const visible: FocusOptions & { focusVisible: boolean } = { focusVisible: true };
      if (from) successor(from)?.focus(visible);
    };
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    const stop = overlays.subscribe(() => queueMicrotask(check));
    document.addEventListener('focusin', onFocus);
    document.addEventListener('pointerup', onPress, true);
    return () => {
      observer.disconnect();
      stop();
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('pointerup', onPress, true);
    };
  }, [overlays]);
}
