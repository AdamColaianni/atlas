import { z } from 'zod';
import { effectiveTimeZone, resolveClock, type TimeZoneSource } from './clock.js';
import { isTimeZone } from './dates.js';
import { RuleError } from './errors.js';
import { deleteRow, getRow, insertRow, mutate, parseInput, selectRows, updateRow, type AtlasDb } from './events.js';
import { readOptionsSchema, type OperationContext, type ReadOptions } from './types.js';

/**
 * Settings are key and JSON value. The keys the core reads are listed here
 * with their defaults; any other key is stored as given for the clients.
 */
export const knownSettings = {
  /** How many entries Do next may hold. */
  do_next_limit: z.number().int().min(1).max(50).default(5),
  /** An item that came back this many times, unscheduled, is a Do next candidate. */
  repeat_candidate_threshold: z.number().int().min(1).max(100).default(3),
  /** An area with more topics than this gets a warning. */
  topic_warning_threshold: z.number().int().min(1).max(1000).default(10),
  /**
   * IANA time zone that decides what "today" is. When unset, the zone the
   * database was opened with (the server's `ATLAS_TIMEZONE`, else the
   * machine's zone) applies, and reads report that zone.
   */
  timezone: z.string().refine(isTimeZone, 'Expected an IANA time zone name, such as America/Sao_Paulo.'),
  /** Whether the timeline reopens where it was left or around today. */
  timeline_opens: z.enum(['last', 'today']).default('today'),
} as const;

export type KnownSettingKey = keyof typeof knownSettings;
export type KnownSettings = { [K in KnownSettingKey]: z.output<(typeof knownSettings)[K]> };

function isKnownKey(key: string): key is KnownSettingKey {
  return Object.hasOwn(knownSettings, key);
}

/** One known setting, or its default when it was never set. */
export function getSetting<K extends KnownSettingKey>(db: AtlasDb, key: K): KnownSettings[K] {
  if (key === 'timezone') return effectiveTimeZone(db).timeZone as KnownSettings[K];
  const row = getRow(db, 'settings', { key });
  const stored: unknown = row && typeof row['value'] === 'string' ? JSON.parse(row['value']) : undefined;
  const parsed = knownSettings[key].safeParse(stored);
  return (parsed.success ? parsed.data : knownSettings[key].parse(undefined)) as KnownSettings[K];
}

/**
 * What `getSettings` reports besides the settings: the calendar date "today"
 * is, in the effective zone, and where that zone came from. These names are
 * not settings and cannot be set.
 */
export interface SettingsClock {
  /** `YYYY-MM-DD` in the effective time zone (the `timezone` key). */
  readonly today: string;
  /** `setting` when `timezone` is set; `default` when it is the zone the database was opened with. */
  readonly timezoneSource: TimeZoneSource;
}

const REPORTED_KEYS: ReadonlySet<string> = new Set(['today', 'timezoneSource']);

export type SettingsView = KnownSettings & SettingsClock & Record<string, unknown>;

/**
 * Every stored setting, with defaults filled in for the known keys, plus
 * `today` and `timezoneSource`. `timezone` is the zone in effect. `now`
 * decides the date, as for every read.
 */
export function getSettings(db: AtlasDb, options: ReadOptions = {}): SettingsView {
  const { now } = parseInput(readOptionsSchema, options);
  const all: Record<string, unknown> = {};
  for (const row of selectRows(db, `SELECT key, value FROM settings`)) {
    all[String(row['key'])] = JSON.parse(String(row['value']));
  }
  for (const key of Object.keys(knownSettings)) {
    if (isKnownKey(key)) all[key] = getSetting(db, key);
  }
  all['today'] = resolveClock(db, now).today;
  all['timezoneSource'] = effectiveTimeZone(db).source;
  return all as SettingsView;
}

export const setSettingInputSchema = z.object({
  key: z.string().min(1).max(100),
  /** Any JSON value. Null clears the setting back to its default. */
  value: z.json(),
});
export type SetSettingInput = z.input<typeof setSettingInputSchema>;

/** The one setting an agent may change: the zone "today" is counted in. */
export const AGENT_SETTINGS: ReadonlySet<string> = new Set(['timezone']);

/**
 * Sets one setting. An agent (an `agent:` actor) may set only `timezone`;
 * any other key is refused with `forbidden`, since the rest shape how the
 * user's own lists and warnings behave.
 */
export function setSetting(db: AtlasDb, ctx: OperationContext, input: SetSettingInput): void {
  const { key, value } = parseInput(setSettingInputSchema, input);
  if (ctx.actor.startsWith('agent:') && !AGENT_SETTINGS.has(key)) {
    throw new RuleError('forbidden', `An agent may set only the time zone. "${key}" is the user's to change.`, { key });
  }
  if (REPORTED_KEYS.has(key)) {
    throw new RuleError('invalid_input', `"${key}" is reported with the settings and cannot be set.`, { key });
  }
  if (value !== null && isKnownKey(key)) parseInput(knownSettings[key], value);
  mutate(db, ctx, 'setting.set', (tx) => {
    const existing = getRow(tx.db, 'settings', { key });
    if (value === null) {
      if (existing) deleteRow(tx, 'settings', { key });
    } else if (existing) {
      updateRow(tx, 'settings', { key }, { value: JSON.stringify(value) });
    } else {
      insertRow(tx, 'settings', { key, value: JSON.stringify(value) });
    }
  });
}
