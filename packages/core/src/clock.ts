import { dateInTimeZone, isTimeZone, machineTimeZone } from './dates.js';
import type { AtlasDb } from './sqlite.js';
import { statement } from './statements.js';

export interface Clock {
  /** The instant, ISO 8601 UTC. */
  readonly now: string;
  /** The calendar date in the configured time zone. Slips are judged against it. */
  readonly today: string;
  readonly instant: Date;
}

/**
 * The zone each open database falls back to when the `timezone` setting is
 * unset. The core never reads the environment: whoever opens the database
 * passes the zone in (`openDatabase(path, { timeZone })`), and a handle opened
 * without one uses the machine's zone.
 */
const fallbackZones = new WeakMap<AtlasDb, string>();

export function setFallbackTimeZone(db: AtlasDb, timeZone: string): void {
  if (!isTimeZone(timeZone)) throw new Error(`Unknown time zone: ${timeZone}`);
  fallbackZones.set(db, timeZone);
}

/** The zone this handle falls back to while the `timezone` setting is unset. */
export function fallbackTimeZone(db: AtlasDb): string {
  return fallbackZones.get(db) ?? machineTimeZone();
}

/** Where the zone that decides "today" came from. */
export type TimeZoneSource = 'setting' | 'default';

export interface EffectiveTimeZone {
  /** An IANA name, such as `America/Sao_Paulo`. */
  readonly timeZone: string;
  /** `setting` when the `timezone` setting is set; `default` when it falls back to the zone the database was opened with. */
  readonly source: TimeZoneSource;
}

/** The `timezone` setting, or the fallback zone when it is unset or unusable. */
export function effectiveTimeZone(db: AtlasDb): EffectiveTimeZone {
  const row = statement(db, `SELECT value FROM settings WHERE key = 'timezone'`).get();
  if (row && typeof row['value'] === 'string') {
    const parsed: unknown = JSON.parse(row['value']);
    if (typeof parsed === 'string' && isTimeZone(parsed)) return { timeZone: parsed, source: 'setting' };
  }
  return { timeZone: fallbackZones.get(db) ?? machineTimeZone(), source: 'default' };
}

/** Reads the effective time zone and fixes "now" for one call. */
export function resolveClock(db: AtlasDb, now: Date | undefined): Clock {
  const instant = now ?? new Date();
  const { timeZone } = effectiveTimeZone(db);
  return { now: instant.toISOString(), today: dateInTimeZone(instant, timeZone), instant };
}
