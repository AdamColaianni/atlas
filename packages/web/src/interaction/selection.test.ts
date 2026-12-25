import { describe, expect, it } from 'vitest';
import { EMPTY_SELECTION, clickAction, moveAction, moveCursor, selectionReducer, type SelectionAction, type SelectionState } from './selection.js';

const order = ['a', 'b', 'c', 'd', 'e'];
const apply = (actions: readonly SelectionAction[], from: SelectionState = EMPTY_SELECTION): SelectionState => actions.reduce(selectionReducer, from);

describe('selection', () => {
  it('selects one with a plain click', () => {
    expect(apply([clickAction('b', order), clickAction('d', order)])).toEqual({ ids: ['d'], anchor: 'd', cursor: 'd' });
  });

  it('adds and removes with Ctrl or Cmd', () => {
    const two = apply([clickAction('b', order), clickAction('d', order, { ctrlKey: true })]);
    expect(two.ids).toEqual(['b', 'd']);
    expect(apply([clickAction('b', order, { metaKey: true })], two).ids).toEqual(['d']);
  });

  it('selects a range from the anchor with Shift, in either direction, and re-ranges from the same anchor', () => {
    const down = apply([clickAction('b', order), clickAction('d', order, { shiftKey: true })]);
    expect(down.ids).toEqual(['b', 'c', 'd']);
    expect(down.anchor).toBe('b');
    const up = apply([clickAction('a', order, { shiftKey: true })], down);
    expect([...up.ids].sort()).toEqual(['a', 'b']);
    expect(up.cursor).toBe('a');
  });

  it('a range with nothing selected selects the one clicked', () => {
    expect(apply([clickAction('c', order, { shiftKey: true })]).ids).toEqual(['c']);
  });

  it('selects all and clears, keeping the cursor', () => {
    const all = apply([clickAction('c', order), { type: 'all', order }]);
    expect(all.ids).toEqual(order);
    expect(apply([{ type: 'clear' }], all)).toEqual({ ids: [], anchor: null, cursor: 'c' });
  });

  it('drops rows that are no longer shown', () => {
    const three = apply([clickAction('b', order), clickAction('d', order, { shiftKey: true })]);
    const pruned = selectionReducer(three, { type: 'prune', order: ['a', 'c', 'd'] });
    expect(pruned.ids).toEqual(['c', 'd']);
    expect(pruned.anchor).toBeNull();
    // Nothing to drop: the same object, so nothing renders again.
    expect(selectionReducer(pruned, { type: 'prune', order: ['a', 'c', 'd'] })).toBe(pruned);
  });

  it('moves the cursor and stays put at either end', () => {
    expect(moveCursor(order, null, 'next')).toBe('a');
    expect(moveCursor(order, 'a', 'previous')).toBe('a');
    expect(moveCursor(order, 'e', 'next')).toBe('e');
    expect(moveCursor(order, 'c', 'first')).toBe('a');
    expect(moveCursor(order, 'c', 'last')).toBe('e');
    expect(moveCursor([], null, 'next')).toBeNull();
    expect(moveCursor(order, 'gone', 'next')).toBe('a');
  });

  it('the keyboard selects as it moves, extends with Shift, and only moves with Ctrl', () => {
    let state = apply([clickAction('b', order)]);
    const step = (to: 'next' | 'previous', modifiers = {}): void => {
      const action = moveAction(state, order, to, modifiers);
      if (action !== null) state = selectionReducer(state, action);
    };
    step('next');
    expect(state.ids).toEqual(['c']);
    step('next', { shiftKey: true });
    step('next', { shiftKey: true });
    expect(state.ids).toEqual(['c', 'd', 'e']);
    step('previous', { ctrlKey: true });
    expect(state.cursor).toBe('d');
    expect(state.ids).toEqual(['c', 'd', 'e']);
    expect(moveAction(EMPTY_SELECTION, [], 'next')).toBeNull();
  });
});
