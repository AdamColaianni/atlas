/**
 * What the server keeps of an operation it refused. The input of such an
 * operation is stored whole, exactly as sent, so that what was typed is not
 * lost when the device lets go of it (`sync_ops.input`), and so that a scrub
 * or an emptied trash finds in it whatever it erases. It is never cut: any
 * cut could leave a piece of a text that a scrub no longer recognises. One
 * input is bounded by the largest message the socket takes.
 *
 * What is bounded is how much one device may have kept in an hour (the hub
 * counts it). Past that, an input is not kept at all; a marker with its size
 * and nothing it held is stored in its place.
 */

export interface KeptInput {
  /** What to store. */
  readonly input: unknown;
  /** Characters of JSON this adds to the database, or null when the input cannot be written as JSON. */
  readonly chars: number | null;
}

/** The input as sent, and its size. */
export function boundKeptInput(input: unknown): KeptInput {
  try {
    return { input, chars: JSON.stringify(input)?.length ?? 0 };
  } catch {
    // Nested too deep to write out. Nothing a device's own queue produces looks like this.
    return { input: notKept(null, 'The input was nested too deep to keep.'), chars: null };
  }
}

/** The marker stored in place of an input that is not kept: its size and why, and nothing it held. */
export function notKept(chars: number | null, why: string): { notKeptByServer: { chars: number | null; why: string } } {
  return { notKeptByServer: { chars, why } };
}
