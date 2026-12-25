import type { ChangeNotice, FacadeState, SyncStatus } from '@atlas/sync/client';

/**
 * Checks of what the copy sends that is not a reply: its sync state and its
 * change notices. The client under this (`@atlas/sync/client`) checks only
 * that each is an object, so the shapes are checked here, once, where the
 * messages enter the screens. Nothing past this point casts them.
 */

/** Makes sure a list names every member of a union, and nothing else. */
type Exactly<U, T extends readonly U[]> = [U] extends [T[number]] ? T : never;
const all =
  <U,>() =>
  <const T extends readonly U[]>(values: Exactly<U, T>): T =>
    values;

/** Every status the engine has. A status added to sync fails the typecheck here. */
export const SYNC_STATUSES = all<SyncStatus>()(['offline', 'connecting', 'catching-up', 'live', 'needs-update', 'signed-out', 'error']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/** The sync state, or null when the value is not one. */
export function parseFacadeState(raw: unknown): FacadeState | null {
  if (!isRecord(raw)) return null;
  const { status, pending, held, lastError } = raw;
  if (typeof status !== 'string' || !(SYNC_STATUSES as readonly string[]).includes(status)) return null;
  if (!isCount(pending) || !isCount(held)) return null;
  let error: FacadeState['lastError'] = null;
  if (lastError !== null && lastError !== undefined) {
    if (!isRecord(lastError) || typeof lastError['code'] !== 'string') return null;
    const message = lastError['message'];
    if (message !== undefined && typeof message !== 'string') return null;
    error = { code: lastError['code'], ...(message !== undefined ? { message } : {}) };
  }
  return { status: status as SyncStatus, pending, held, lastError: error };
}

/** A change notice, or null when the value is not one. */
export function parseChangeNotice(raw: unknown): ChangeNotice | null {
  if (!isRecord(raw)) return null;
  const { source, changed, everything, failing, answered, fastPath, opId, lastSeen } = raw;
  if (source !== 'local' && source !== 'server' && source !== 'snapshot') return null;
  if (typeof everything !== 'boolean' || typeof fastPath !== 'boolean') return null;
  if (!Array.isArray(changed) || !Array.isArray(failing) || !Array.isArray(answered)) return null;
  const rows: ChangeNotice['changed'][number][] = [];
  for (const row of changed as unknown[]) {
    if (!isRecord(row) || typeof row['entity'] !== 'string' || typeof row['entityId'] !== 'string') return null;
    rows.push({ entity: row['entity'], entityId: row['entityId'] });
  }
  const failures: ChangeNotice['failing'][number][] = [];
  for (const one of failing as unknown[]) {
    if (!isRecord(one)) return null;
    const { opId: id, name, code, message } = one;
    if (typeof id !== 'string' || typeof name !== 'string' || typeof code !== 'string' || typeof message !== 'string') return null;
    failures.push({ opId: id, name, code, message });
  }
  if (!(answered as unknown[]).every((id) => typeof id === 'string')) return null;
  if (opId !== undefined && typeof opId !== 'string') return null;
  if (lastSeen !== undefined && lastSeen !== true) return null;
  return {
    source,
    changed: rows,
    everything,
    failing: failures,
    answered: answered as string[],
    fastPath,
    ...(opId !== undefined ? { opId } : {}),
    ...(lastSeen === true ? { lastSeen } : {}),
  };
}

/**
 * What a notice that cannot be read becomes: "read everything again". A
 * stale screen is a bug and an extra refresh is not.
 */
export const READ_EVERYTHING: ChangeNotice = Object.freeze({
  source: 'snapshot',
  changed: [],
  everything: true,
  failing: [],
  answered: [],
  fastPath: false,
});
