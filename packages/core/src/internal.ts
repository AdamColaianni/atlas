import { DO_NEXT_LIST_ID } from './database.js';
import { deleteRow, selectRows, type AtlasDb, type Tx } from './events.js';

/** Helpers shared by several operation modules. Not exported from the package. */

/** Ids of everything under a node: an area's topics and items, a topic's items. */
export function descendantIds(db: AtlasDb, nodeId: string): string[] {
  return selectRows(
    db,
    `SELECT id FROM nodes
     WHERE parent_id = :id OR parent_id IN (SELECT id FROM nodes WHERE parent_id = :id)`,
    { id: nodeId },
  ).map((row) => String(row['id']));
}

/** Takes nodes off Do next. Finishing, archiving, and trashing all do this. */
export function dropFromDoNext(tx: Tx, nodeIds: readonly string[]): void {
  for (const nodeId of nodeIds) {
    const entries = selectRows(
      tx.db,
      `SELECT list_id, node_id FROM list_entries WHERE list_id = :list AND node_id = :node`,
      { list: DO_NEXT_LIST_ID, node: nodeId },
    );
    for (const entry of entries) deleteRow(tx, 'list_entries', entry);
  }
}

export function placeholders(prefix: string, values: readonly string[]): { sql: string; params: Record<string, string> } {
  const params: Record<string, string> = {};
  values.forEach((value, index) => {
    params[`${prefix}${index}`] = value;
  });
  const sql = values.length === 0 ? 'NULL' : values.map((_, index) => `:${prefix}${index}`).join(', ');
  return { sql, params };
}
