import { addDays, addMonths } from './dates.js';
import type { Node, RhythmStep } from './types.js';

/**
 * How often a routine comes round. The rhythm is kept in the item's
 * `fields.rhythm`, which holds any text; these six are the ones Atlas can
 * count with. Any other text, or none, has no step.
 */
export const RHYTHMS = ['daily', 'weekly', 'every-two-weeks', 'monthly', 'every-six-months', 'yearly'] as const;
export type Rhythm = (typeof RHYTHMS)[number];

/** How far one turn of each rhythm goes. */
export const RHYTHM_STEPS: Readonly<Record<Rhythm, RhythmStep>> = {
  daily: { unit: 'day', count: 1 },
  weekly: { unit: 'day', count: 7 },
  'every-two-weeks': { unit: 'day', count: 14 },
  monthly: { unit: 'month', count: 1 },
  'every-six-months': { unit: 'month', count: 6 },
  yearly: { unit: 'month', count: 12 },
};

export function isRhythm(value: unknown): value is Rhythm {
  return (RHYTHMS as readonly unknown[]).includes(value);
}

/** The step of a routine's rhythm. Null when its rhythm has none, and for anything that is not a routine. */
export function rhythmStepOf(node: Pick<Node, 'itemType' | 'fields'>): RhythmStep | null {
  const rhythm = node.fields['rhythm'];
  return node.itemType === 'routine' && isRhythm(rhythm) ? RHYTHM_STEPS[rhythm] : null;
}

/** The date one step after another. Months from a day the month they lead to does not have end on that month's last day. */
export function addRhythmStep(date: string, step: RhythmStep): string {
  return step.unit === 'day' ? addDays(date, step.count) : addMonths(date, step.count);
}
