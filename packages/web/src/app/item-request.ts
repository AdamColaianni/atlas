import { createContext } from 'react';
import { useCommandWhen, type CommandId } from '../index.js';

/** A row command can open a particular control in the detail panel. */
export type ItemRequest = { id: string; control: 'edit' | 'move' | 'schedule' | 'promote' };
export const RequestItem = createContext<((request: ItemRequest) => void) | null>(null);

/**
 * The panel's own commands act on the open item only while focus is inside
 * the panel. It stays open beside the rows, and there the same keys belong
 * to the row that has the cursor.
 */
export function usePanelCommand(command: CommandId, run: () => void, enabled = true) {
  useCommandWhen(command, () => run(), () => enabled && !!document.activeElement?.closest('#detail'));
}
