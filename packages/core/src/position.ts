/**
 * Fractional string positions. A row's place among its siblings is a string
 * that sorts by plain byte order, and a new string can always be made between
 * any two, so reordering writes one row.
 *
 * A position is an integer part followed by an optional fraction, both in
 * base 62. The first character of the integer part gives its length ('a' is
 * two characters, 'b' three, 'Z' two below 'a', 'Y' three, and so on), which
 * keeps appended positions short: a0, a1, ... az, b00, b01.
 */

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/**
 * Thrown when no position exists on the asked side: before the smallest
 * position there is. Every other failure here means a position string is
 * not one this module made.
 */
export class NoRoomError extends Error {
  constructor(message = 'No position before the smallest one.') {
    super(message);
    this.name = 'NoRoomError';
  }
}
const ZERO = '0';
const SMALLEST_INTEGER = 'A' + ZERO.repeat(26);

function digitAt(text: string, index: number): number {
  const value = DIGITS.indexOf(text.charAt(index));
  if (value < 0) throw new Error(`Invalid position: ${text}`);
  return value;
}

/** A fraction strictly between `a` and `b`. `b === null` means the upper end. */
function midpoint(a: string, b: string | null): string {
  if (b !== null && a >= b) throw new Error(`Positions out of order: ${a} >= ${b}`);
  if (b !== null) {
    let shared = 0;
    while ((a.charAt(shared) || ZERO) === b.charAt(shared)) shared++;
    if (shared > 0) {
      return b.slice(0, shared) + midpoint(a.slice(shared), b.slice(shared));
    }
  }
  const digitA = a ? digitAt(a, 0) : 0;
  const digitB = b !== null ? digitAt(b, 0) : DIGITS.length;
  if (digitB - digitA > 1) {
    return DIGITS.charAt(Math.round(0.5 * (digitA + digitB)));
  }
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS.charAt(digitA) + midpoint(a.slice(1), null);
}

function integerLength(head: string): number {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 'a'.charCodeAt(0) + 2;
  if (head >= 'A' && head <= 'Z') return 'Z'.charCodeAt(0) - head.charCodeAt(0) + 2;
  throw new Error(`Invalid position head: ${head}`);
}

function integerPart(position: string): string {
  const length = integerLength(position.charAt(0));
  if (length > position.length) throw new Error(`Invalid position: ${position}`);
  return position.slice(0, length);
}

function incrementInteger(integer: string): string | null {
  const head = integer.charAt(0);
  const digits = integer.slice(1).split('');
  let carry = true;
  for (let i = digits.length - 1; carry && i >= 0; i--) {
    const next = DIGITS.indexOf(digits[i] ?? ZERO) + 1;
    if (next === DIGITS.length) {
      digits[i] = ZERO;
    } else {
      digits[i] = DIGITS.charAt(next);
      carry = false;
    }
  }
  if (!carry) return head + digits.join('');
  if (head === 'Z') return 'a' + ZERO;
  if (head === 'z') return null;
  const nextHead = String.fromCharCode(head.charCodeAt(0) + 1);
  if (nextHead > 'a') digits.push(ZERO);
  else digits.pop();
  return nextHead + digits.join('');
}

function decrementInteger(integer: string): string | null {
  const head = integer.charAt(0);
  const digits = integer.slice(1).split('');
  const last = DIGITS.charAt(DIGITS.length - 1);
  let borrow = true;
  for (let i = digits.length - 1; borrow && i >= 0; i--) {
    const next = DIGITS.indexOf(digits[i] ?? ZERO) - 1;
    if (next === -1) {
      digits[i] = last;
    } else {
      digits[i] = DIGITS.charAt(next);
      borrow = false;
    }
  }
  if (!borrow) return head + digits.join('');
  if (head === 'a') return 'Z' + last;
  if (head === 'A') return null;
  const nextHead = String.fromCharCode(head.charCodeAt(0) - 1);
  if (nextHead < 'Z') digits.push(last);
  else digits.pop();
  return nextHead + digits.join('');
}

/**
 * A position strictly between `before` and `after`. Pass null for an open
 * end: `positionBetween(null, null)` is the first position in an empty list,
 * `positionBetween(last, null)` appends, `positionBetween(null, first)`
 * prepends.
 */
export function positionBetween(before: string | null, after: string | null): string {
  if (before !== null && after !== null && before >= after) {
    throw new Error(`Positions out of order: ${before} >= ${after}`);
  }
  if (before === null) {
    if (after === null) return 'a' + ZERO;
    const afterInteger = integerPart(after);
    const afterFraction = after.slice(afterInteger.length);
    if (afterInteger === SMALLEST_INTEGER) {
      // A fraction of only zeros is the bottom of the smallest integer: nothing sorts below it.
      if (/^0*$/.test(afterFraction)) throw new NoRoomError();
      return afterInteger + midpoint('', afterFraction);
    }
    if (afterInteger < after) return afterInteger;
    const lower = decrementInteger(afterInteger);
    if (lower === null) throw new NoRoomError();
    return lower;
  }
  const beforeInteger = integerPart(before);
  const beforeFraction = before.slice(beforeInteger.length);
  if (after === null) {
    const higher = incrementInteger(beforeInteger);
    return higher === null ? beforeInteger + midpoint(beforeFraction, null) : higher;
  }
  const afterInteger = integerPart(after);
  const afterFraction = after.slice(afterInteger.length);
  if (beforeInteger === afterInteger) {
    return beforeInteger + midpoint(beforeFraction, afterFraction);
  }
  const higher = incrementInteger(beforeInteger);
  if (higher !== null && higher < after) return higher;
  return beforeInteger + midpoint(beforeFraction, null);
}

/** `count` ascending positions after `before`, for filling a list in order. */
export function positionsAfter(before: string | null, count: number): string[] {
  const positions: string[] = [];
  let last = before;
  for (let i = 0; i < count; i++) {
    last = positionBetween(last, null);
    positions.push(last);
  }
  return positions;
}
