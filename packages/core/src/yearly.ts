import { addDays, isDateString } from './dates.js';
import { RuleError } from './errors.js';
import type { Dated, JsonObject, Node } from './types.js';

/**
 * Dates that come round every year. A date item holds one date in
 * `fields.date`, and `fields.repeats: 'yearly'` makes it come round. A
 * person's birthday, in `fields.birthday`, always does. What is stored is
 * never rewritten: the days a thing falls on are worked out when it is read.
 */

/** What `fields.repeats` may hold. */
export const YEARLY = 'yearly';

/** Refuses any `fields.repeats` but `yearly`. Null deletes the key in an edit. An edit asks it of any node: a date item that is a topic for now keeps its fields. */
export function checkRepeats(fields: JsonObject | undefined): void {
  const repeats = fields?.['repeats'];
  if (repeats === undefined || repeats === null || repeats === YEARLY) return;
  throw new RuleError('invalid_input', `fields.repeats is "${YEARLY}", or is left out for a date that does not repeat.`, { key: 'repeats' });
}

/** Refuses a date item's `fields.date` that is no real day. Null deletes the key in an edit. */
export function checkDate(fields: JsonObject | undefined): void {
  const date = fields?.['date'];
  if (date === undefined || date === null || (typeof date === 'string' && isDateString(date))) return;
  throw new RuleError('invalid_input', 'fields.date is a day that exists, as YYYY-MM-DD, or is left out for no date.', { key: 'date' });
}

/** The stored date of a date item, or a person's birthday, and whether it repeats. Null for anything without a valid one. */
export function storedDateOf(node: Pick<Node, 'itemType' | 'fields'>): Omit<Dated, 'next'> | null {
  if (node.itemType !== 'date' && node.itemType !== 'person') return null;
  const date = node.fields[node.itemType === 'date' ? 'date' : 'birthday'];
  if (typeof date !== 'string' || !isDateString(date)) return null;
  return { date, repeats: node.itemType === 'person' || node.fields['repeats'] === YEARLY ? YEARLY : null };
}

const yearOf = (date: string): number => Number(date.slice(0, 4));

/** The day a yearly date falls on in one year: February 29 is February 28 in a year without one. */
function dayIn(year: number, date: string): string {
  const day = `${String(year).padStart(4, '0')}${date.slice(4)}`;
  return isDateString(day) ? day : `${day.slice(0, 5)}02-28`;
}

/**
 * Every day it falls on from `from` to `to`, both included, oldest first. A
 * yearly date item begins at its stored date. A birthday is in every year,
 * since the year stored may be only a guess.
 */
export function daysBetween(node: Pick<Node, 'itemType' | 'fields'>, from: string, to: string): string[] {
  const stored = storedDateOf(node);
  if (stored === null) return [];
  if (stored.repeats === null) return stored.date >= from && stored.date <= to ? [stored.date] : [];
  const start = node.itemType === 'date' && stored.date > from ? stored.date : from;
  const days: string[] = [];
  for (let year = yearOf(start); year <= yearOf(to); year++) {
    const day = dayIn(year, stored.date);
    if (day >= start && day <= to) days.push(day);
  }
  return days;
}

/** A range of more years than this has no end a reader means: it asks for everything from a day on. */
const LONGEST_RANGE = 100;
/** The last year a stored date can name. */
const LAST_YEAR = 9999;

interface Range {
  readonly from: string;
  readonly to: string;
}

/**
 * Every day it falls on in a range, for the timeline. A range with no real
 * end (`LONGEST_RANGE`), which the Android app asks for, would hold thousands
 * of days for each, so there they stop a year after today, or after the range
 * begins when that is later: each comes once from there on. One that begins
 * after that still gives its first day.
 */
export function daysInRange(node: Pick<Node, 'itemType' | 'fields'>, range: Range, today: string): string[] {
  const stored = storedDateOf(node);
  if (stored === null || stored.repeats === null) return daysBetween(node, range.from, range.to);
  const until = lastRepeatDay(range, today);
  return daysBetween(node, range.from, node.itemType === 'date' && stored.date > until ? (stored.date < range.to ? stored.date : range.to) : until);
}

function lastRepeatDay(range: Range, today: string): string {
  const start = range.from > today ? range.from : today;
  if (yearOf(range.to) - yearOf(range.from) <= LONGEST_RANGE || yearOf(start) >= LAST_YEAR) return range.to;
  const last = addDays(dayIn(yearOf(start) + 1, start), -1);
  return last < range.to ? last : range.to;
}

/** What a node says of its date: as stored, whether it repeats, and the first day from today on that it falls on. */
export function datedOf(node: Pick<Node, 'itemType' | 'fields'>, today: string): Dated | null {
  const stored = storedDateOf(node);
  if (stored === null) return null;
  if (stored.repeats === null) return { ...stored, next: stored.date >= today ? stored.date : null };
  const year = yearOf(today);
  return { ...stored, next: daysBetween(node, today, `${Math.min(Math.max(year, yearOf(stored.date)) + 1, LAST_YEAR)}-12-31`)[0] ?? null };
}
