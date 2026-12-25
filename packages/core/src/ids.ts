/**
 * ULIDs: 48 bits of time and 80 bits of randomness in Crockford base 32.
 * Each device generates its own ids, so rows can be created offline.
 *
 * The random source is `crypto.getRandomValues`, which every runtime core
 * runs in has (Node, a webview, a Worker), so nothing here needs Node.
 */

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** 16 base-32 digits = the 80 bits after the time. */
const RANDOM_DIGITS = 16;

function encodeTime(ms: number): string {
  let out = '';
  let rest = Math.max(0, Math.floor(ms));
  for (let i = 0; i < 10; i++) {
    out = ALPHABET.charAt(rest % 32) + out;
    rest = Math.floor(rest / 32);
  }
  return out;
}

function randomDigits(): number[] {
  const bytes = new Uint8Array(RANDOM_DIGITS);
  globalThis.crypto.getRandomValues(bytes);
  // Each byte's low five bits give one digit.
  return Array.from(bytes, (byte) => byte & 31);
}

function encodeDigits(digits: readonly number[]): string {
  return digits.map((d) => ALPHABET.charAt(d)).join('');
}

/** One ULID for the given time. */
export function ulid(time: Date | number = Date.now()): string {
  const ms = typeof time === 'number' ? time : time.getTime();
  return encodeTime(ms) + encodeDigits(randomDigits());
}

/**
 * Which of an operation's two id sequences: `rows` for the keys of rows it
 * creates, `events` for the ids of the events it writes. The two differ in
 * the top bit of the 80-bit part, so they never meet.
 */
export type IdLane = 'rows' | 'events';

const BITS = 80n;
const MASK = (1n << BITS) - 1n;
const LANE_BIT = 1n << (BITS - 1n);
/** Odd, so multiplying by them modulo 2^80 is one-to-one. */
const SCRAMBLE_A = 0x9e3779b97f4a7c15f39cn;
const SCRAMBLE_B = 0xbf58476d1ce4e5b9a7c3n;

function decode(digits: string): bigint {
  let value = 0n;
  for (const char of digits) value = (value << 5n) | BigInt(ALPHABET.indexOf(char));
  return value;
}

function encode(value: bigint): string {
  let out = '';
  for (let i = 0; i < RANDOM_DIGITS; i++) out = ALPHABET.charAt(Number((value >> BigInt(5 * i)) & 31n)) + out;
  return out;
}

/**
 * A fixed one-to-one shuffle of 80-bit values. Multiplying by an odd number
 * and xor-ing a value with itself shifted right are each one-to-one modulo
 * 2^80, so the whole is too. Values that differ by one land far apart, which
 * is what keeps two neighbouring operation ids from handing out the same ids.
 */
function scramble(value: bigint): bigint {
  let x = (value * SCRAMBLE_A) & MASK;
  x ^= x >> 41n;
  x = (x * SCRAMBLE_B) & MASK;
  x ^= x >> 37n;
  return x;
}

/**
 * The ids one operation hands out, derived from its operation id alone, so
 * the same operation id gives the same ids wherever the operation runs, even
 * if the server runs it at another time than the device did. The time part is
 * the operation id's own. The 80-bit part starts from the operation id's 80
 * bits passed through `scramble`, with the top bit cleared for `rows` and set
 * for `events`, and counts up by one before each id, so the first id is one
 * above the start and the ids sort in the order they were handed out.
 *
 * The scramble matters for operation ids made one after another in the same
 * millisecond, as a monotonic ULID generator makes them (R, R + 1, ...):
 * counted up from their raw bits, the second operation's first row would be
 * the first operation's second row.
 *
 * The count wraps within its lane rather than spill into the other one. That
 * takes 2^79 ids from one operation, so it never happens in practice.
 */
export function createIdFactory(opId: string = ulid(), lane: IdLane = 'rows'): () => string {
  if (!isUlid(opId)) throw new Error(`Not a ULID: ${opId}`);
  const prefix = opId.slice(0, 10);
  const laneBit = lane === 'rows' ? 0n : LANE_BIT;
  let count = (scramble(decode(opId.slice(10))) & (LANE_BIT - 1n)) | laneBit;
  return () => {
    count = (((count & (LANE_BIT - 1n)) + 1n) & (LANE_BIT - 1n)) | laneBit;
    return prefix + encode(count);
  };
}

export function isUlid(value: string): boolean {
  return ULID_PATTERN.test(value);
}
