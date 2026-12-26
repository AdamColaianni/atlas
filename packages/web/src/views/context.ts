import type { Period } from '@atlas/core/browser';
import { useMemo } from 'react';
import { PULLED_FORWARD } from '../core-values.js';
import { useRead } from '../data/hooks.js';
import type { ReadSnapshot } from '../data/store.js';
import { createFormatter } from '../format/dates.js';
import type { RowContext } from './shapes.js';

/**
 * What every row needs besides its node: the user's time zone and today
 * (from the settings), the periods by id (for a window's name), and what is
 * on Do next (for the badge). Three reads, shared by every view on screen.
 * A fourth, the areas, only names what a row is private through: no view
 * waits for it, and the lock says less until it is in.
 */
export interface RowContextState {
  /** Null until the three reads are in. */
  readonly context: RowContext | null;
  /** The reads behind it, to fold into a view model's state. */
  readonly reads: readonly ReadSnapshot<unknown>[];
}

export function useRowContext(): RowContextState {
  const settings = useRead('getSettings');
  const periods = useRead('listPeriods', { includeArchived: true });
  const doNext = useRead('getDoNext');
  const areas = useRead('listAreas');
  const context = useMemo((): RowContext | null => {
    if (settings.data === undefined || periods.data === undefined || doNext.data === undefined) return null;
    return {
      format: createFormatter({ timeZone: settings.data.timezone, today: settings.data.today }),
      periods: new Map<string, Period>(periods.data.map((period) => [period.id, period])),
      doNext: new Map(doNext.data.entries.map(({ entry }) => [entry.nodeId, entry.note === PULLED_FORWARD ? PULLED_FORWARD : null])),
      privateAreas: areas.data === undefined ? null : new Set(areas.data.filter(({ area }) => area.privacy === 'none').map(({ area }) => area.id)),
    };
  }, [settings.data, periods.data, doNext.data, areas.data]);
  return useMemo(() => ({ context, reads: [settings, periods, doNext] }), [context, settings, periods, doNext]);
}
