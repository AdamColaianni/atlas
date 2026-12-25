import { z } from 'zod';
import { RuleError } from './errors.js';
import { deleteRow, getRow, insertRow, mutate, parseInput, type AtlasDb } from './events.js';
import { toAlias } from './rows.js';
import type { Alias, OperationContext } from './types.js';

/**
 * Shorthand the matcher understands, such as `sw` for `sea witch`. A
 * client adds one when the person confirms a match the matcher missed.
 */

export const aliasInputSchema = z.object({
  /** One word, as typed in shorthand. */
  term: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9$-]+$/, 'A shorthand term is one word of letters and digits.'),
  /** What it stands for. */
  expansion: z.string().trim().toLowerCase().min(1).max(200),
});
export type AliasInput = z.input<typeof aliasInputSchema>;

export function addAlias(db: AtlasDb, ctx: OperationContext, input: AliasInput): Alias {
  const parsed = parseInput(aliasInputSchema, input);
  return mutate(db, ctx, 'alias.add', (tx) => {
    if (getRow(tx.db, 'aliases', parsed)) {
      throw new RuleError('duplicate', `"${parsed.term}" already stands for "${parsed.expansion}".`);
    }
    return toAlias(insertRow(tx, 'aliases', parsed));
  });
}

/**
 * Forgets a shorthand term. Only the user may: an agent adds shorthand while
 * it sorts the Inbox, but removing one changes how the user's own captures
 * match, so an agent is refused with `forbidden`. (An agent can still undo
 * its own `addAlias`, as it can undo any change it made.)
 */
export function removeAlias(db: AtlasDb, ctx: OperationContext, input: AliasInput): void {
  const parsed = parseInput(aliasInputSchema, input);
  if (ctx.actor.startsWith('agent:')) {
    throw new RuleError('forbidden', 'An agent may add shorthand but not remove it. The user can remove it.');
  }
  mutate(db, ctx, 'alias.remove', (tx) => deleteRow(tx, 'aliases', parsed));
}
