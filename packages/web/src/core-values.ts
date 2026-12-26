import { areaKindSchema, areaStateSchema, itemTypeSchema, knownSettings, type KnownSettings } from '@atlas/core/browser';

/**
 * The values of core's that the screens need at run time, taken from
 * `@atlas/core/browser` (the entry with no Node in it). The constants are
 * core's own, re-exported; the lists are read off core's schemas, so nothing
 * here can drift from core.
 */
export { DO_NEXT_LIST_ID, DOABLE_ITEM_TYPES, GENERAL_TOPIC_TITLE, PRIMARY_KEYS, PULLED_FORWARD, RHYTHMS, SCRUBBED_MARK, STARTER_TOPICS, YEARLY, isRhythm, isUlid, ulid, type Rhythm, type TableName } from '@atlas/core/browser';

export const ITEM_TYPES = itemTypeSchema.options;
export const AREA_KINDS = areaKindSchema.options;
export const AREA_STATES = areaStateSchema.options;

/** The values the `timeline_opens` setting allows. */
export const TIMELINE_OPENS: readonly KnownSettings['timeline_opens'][] = knownSettings.timeline_opens.unwrap().options;
