import { createContext } from 'react';
import { useNavigation, type CommandId } from '../index.js';
import { useCommandOf } from './row-focus.js';

/** A row command can open a particular control in the detail panel. */
export type ItemRequest = { id: string; control: 'edit' | 'move' | 'schedule' | 'promote' };
export const RequestItem = createContext<((request: ItemRequest) => void) | null>(null);

/**
 * The panel's own commands act on the open item wherever the focus is. A key
 * that rows answer to as well belongs to a row that has the cursor
 * (`useCommandOf`).
 */
export function usePanelCommand(command: CommandId, run: () => void, enabled = true) {
  const { selected } = useNavigation();
  useCommandOf(() => !!document.activeElement?.closest('#detail'), command, run, enabled, selected);
}
