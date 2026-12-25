import { useCallback, useMemo, useReducer } from 'react';

/**
 * Selection in an ordered list of things: one, several, or a range. It has
 * no look and no DOM in it: a view gives the order its rows are shown in,
 * and gets back which are selected and what each gesture does.
 *
 * This is the working selection (what "archive these" acts on). The one
 * item open in the detail panel is part of the address instead; see
 * `routing/router.tsx`.
 */

export interface SelectionState {
  /** Selected ids, in the order they were selected. */
  readonly ids: readonly string[];
  /** Where a range starts: the last id selected on its own. */
  readonly anchor: string | null;
  /** The row the keyboard is on. It moves without changing what is selected. */
  readonly cursor: string | null;
}

export const EMPTY_SELECTION: SelectionState = Object.freeze({ ids: Object.freeze([]) as readonly string[], anchor: null, cursor: null });

export type SelectionAction =
  /** Select this one alone (a plain click, or moving with the arrow keys). */
  | { readonly type: 'only'; readonly id: string }
  /** Add or remove this one (Ctrl or Cmd click, or the toggle key). */
  | { readonly type: 'toggle'; readonly id: string }
  /** Select from the anchor to this one (Shift click, Shift arrow). `order` is the rows as shown. */
  | { readonly type: 'range'; readonly id: string; readonly order: readonly string[] }
  | { readonly type: 'all'; readonly order: readonly string[] }
  | { readonly type: 'clear' }
  /** Move the cursor without selecting (Ctrl arrow). */
  | { readonly type: 'cursor'; readonly id: string | null }
  /** Drop what is no longer shown, after the rows changed. */
  | { readonly type: 'prune'; readonly order: readonly string[] };

function between(order: readonly string[], a: string, b: string): string[] {
  const from = order.indexOf(a);
  const to = order.indexOf(b);
  if (from === -1 || to === -1) return to === -1 ? [] : [b];
  return from <= to ? order.slice(from, to + 1) : order.slice(to, from + 1).reverse();
}

export function selectionReducer(state: SelectionState, action: SelectionAction): SelectionState {
  switch (action.type) {
    case 'only':
      return { ids: [action.id], anchor: action.id, cursor: action.id };
    case 'toggle': {
      const has = state.ids.includes(action.id);
      const ids = has ? state.ids.filter((id) => id !== action.id) : [...state.ids, action.id];
      return { ids, anchor: has ? (ids[ids.length - 1] ?? null) : action.id, cursor: action.id };
    }
    case 'range': {
      const anchor = state.anchor ?? state.cursor ?? action.id;
      const ids = between(action.order, anchor, action.id);
      return { ids: ids.length === 0 ? [action.id] : ids, anchor, cursor: action.id };
    }
    case 'all':
      return { ids: [...action.order], anchor: action.order[0] ?? null, cursor: state.cursor ?? action.order[0] ?? null };
    case 'clear':
      return state.ids.length === 0 && state.anchor === null ? state : { ids: [], anchor: null, cursor: state.cursor };
    case 'cursor':
      return state.cursor === action.id ? state : { ...state, cursor: action.id };
    case 'prune': {
      const shown = new Set(action.order);
      const ids = state.ids.filter((id) => shown.has(id));
      const keep = (id: string | null): string | null => (id !== null && shown.has(id) ? id : null);
      if (ids.length === state.ids.length && keep(state.anchor) === state.anchor && keep(state.cursor) === state.cursor) return state;
      return { ids, anchor: keep(state.anchor), cursor: keep(state.cursor) };
    }
  }
}

/** The modifier keys of a click or a key press, as far as selection reads them. */
export interface Modifiers {
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
}

/** What a click on a row means, by its modifiers. */
export function clickAction(id: string, order: readonly string[], modifiers: Modifiers = {}): SelectionAction {
  if (modifiers.shiftKey === true) return { type: 'range', id, order };
  if (modifiers.ctrlKey === true || modifiers.metaKey === true) return { type: 'toggle', id };
  return { type: 'only', id };
}

export type MoveTo = 'next' | 'previous' | 'first' | 'last';

/** The id the cursor lands on when it moves. Stays put at either end; starts at the first row when nowhere. */
export function moveCursor(order: readonly string[], cursor: string | null, to: MoveTo): string | null {
  if (order.length === 0) return null;
  const last = order.length - 1;
  const at = cursor === null ? -1 : order.indexOf(cursor);
  const index = to === 'first' ? 0 : to === 'last' ? last : at === -1 ? 0 : Math.min(last, Math.max(0, at + (to === 'next' ? 1 : -1)));
  return order[index] ?? null;
}

/**
 * What moving the cursor means, by its modifiers: alone it selects the row
 * it lands on, with Shift it extends the range, with Ctrl or Cmd it moves
 * without selecting.
 */
export function moveAction(state: SelectionState, order: readonly string[], to: MoveTo, modifiers: Modifiers = {}): SelectionAction | null {
  const id = moveCursor(order, state.cursor, to);
  if (id === null) return null;
  if (modifiers.shiftKey === true) return { type: 'range', id, order };
  if (modifiers.ctrlKey === true || modifiers.metaKey === true) return { type: 'cursor', id };
  return { type: 'only', id };
}

export interface Selection {
  readonly ids: readonly string[];
  readonly count: number;
  readonly cursor: string | null;
  isSelected(id: string): boolean;
  /** For a row's click handler: pass the event, or its modifier keys. */
  click(id: string, modifiers?: Modifiers): void;
  /** For the keyboard: move the cursor, selecting as the modifiers say. */
  move(to: MoveTo, modifiers?: Modifiers): void;
  toggle(id: string): void;
  only(id: string): void;
  all(): void;
  clear(): void;
  dispatch(action: SelectionAction): void;
}

/** Selection over the rows a view shows, in the order it shows them. */
export function useSelection(order: readonly string[]): Selection {
  const [raw, dispatch] = useReducer(selectionReducer, EMPTY_SELECTION);
  // Rows that left the view are not selected, whatever the stored state says.
  const state = useMemo(() => selectionReducer(raw, { type: 'prune', order }), [raw, order]);
  const selected = useMemo(() => new Set(state.ids), [state.ids]);
  const click = useCallback((id: string, modifiers?: Modifiers) => dispatch(clickAction(id, order, modifiers)), [order]);
  const move = useCallback(
    (to: MoveTo, modifiers?: Modifiers) => {
      const action = moveAction(state, order, to, modifiers);
      if (action !== null) dispatch(action);
    },
    [state, order],
  );
  return useMemo(
    () => ({
      ids: state.ids,
      count: state.ids.length,
      cursor: state.cursor,
      isSelected: (id: string) => selected.has(id),
      click,
      move,
      toggle: (id: string) => dispatch({ type: 'toggle', id }),
      only: (id: string) => dispatch({ type: 'only', id }),
      all: () => dispatch({ type: 'all', order }),
      clear: () => dispatch({ type: 'clear' }),
      dispatch,
    }),
    [state, selected, click, move, order],
  );
}
