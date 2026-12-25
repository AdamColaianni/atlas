import { z } from 'zod';
import { RuleError } from './errors.js';
import { deleteRow, insertRow, mutate, parseInput, selectRow, type AtlasDb, type Tx } from './events.js';
import { requireLink } from './privacy.js';
import { requireNode, toLink } from './rows.js';
import { editable } from './sync-replay.js';
import { idSchema, linkKindSchema, type Link, type LinkKind, type OperationContext } from './types.js';

/**
 * Links from a node to another node, a URL, a folder, a repo, a person, or
 * an agent thread. The tree is the structure; links are
 * extra pointers.
 */

const labelSchema = z.string().trim().min(1).max(500);

export const addLinkInputSchema = z.object({
  fromNode: idSchema,
  toKind: linkKindSchema,
  /** A node id for `node` and `person`, otherwise free text. */
  toRef: z.string().trim().min(1).max(4000),
  label: labelSchema.optional(),
});
export type AddLinkInput = z.input<typeof addLinkInputSchema>;

export function addLinkIn(
  tx: Tx,
  input: { fromNode: string; toKind: LinkKind; toRef: string; label?: string | undefined },
): Link {
  // A link is an addition to a node: on the sync path it reaches the trash at either end (U1).
  const from = requireNode(tx.db, input.fromNode, tx, editable());
  let toRef = input.toRef;
  if (input.toKind === 'node' || input.toKind === 'person') {
    const target = requireNode(tx.db, input.toRef, tx, editable());
    if (input.toKind === 'person' && target.itemType !== 'person') {
      throw new RuleError('wrong_type', `"${target.title}" is not a person.`, { nodeId: target.id });
    }
    if (target.id === from.id) throw new RuleError('invalid_input', 'A node cannot link to itself.');
    toRef = target.id;
  }
  const existing = selectRow(
    tx.db,
    `SELECT id FROM links WHERE from_node = :from_node AND to_kind = :to_kind AND to_ref = :to_ref`,
    { from_node: from.id, to_kind: input.toKind, to_ref: toRef },
  );
  if (existing) {
    throw new RuleError('duplicate', 'That link already exists.', { linkId: String(existing['id']) });
  }
  return toLink(
    insertRow(tx, 'links', {
      id: tx.newId(),
      from_node: from.id,
      to_kind: input.toKind,
      to_ref: toRef,
      label: input.label ?? null,
    }),
  );
}

export function addLink(db: AtlasDb, ctx: OperationContext, input: AddLinkInput): Link {
  const parsed = parseInput(addLinkInputSchema, input);
  return mutate(db, ctx, 'link.add', (tx) => addLinkIn(tx, parsed));
}

/** Links two nodes as related: one `node` link in each direction. */
export function linkRelatedIn(tx: Tx, nodeId: string, otherId: string, label?: string): [Link, Link] {
  return [
    addLinkIn(tx, { fromNode: nodeId, toKind: 'node', toRef: otherId, label }),
    addLinkIn(tx, { fromNode: otherId, toKind: 'node', toRef: nodeId, label }),
  ];
}

export const linkRelatedInputSchema = z.object({
  nodeId: idSchema,
  otherId: idSchema,
  label: labelSchema.optional(),
});
export type LinkRelatedInput = z.input<typeof linkRelatedInputSchema>;

export function linkRelated(db: AtlasDb, ctx: OperationContext, input: LinkRelatedInput): [Link, Link] {
  const parsed = parseInput(linkRelatedInputSchema, input);
  return mutate(db, ctx, 'link.related', (tx) => linkRelatedIn(tx, parsed.nodeId, parsed.otherId, parsed.label));
}

export const removeLinkInputSchema = z.object({ linkId: idSchema });
export type RemoveLinkInput = z.input<typeof removeLinkInputSchema>;

/** Removes a link. A link is a pointer; what it pointed at is untouched. */
export function removeLink(db: AtlasDb, ctx: OperationContext, input: RemoveLinkInput): void {
  const parsed = parseInput(removeLinkInputSchema, input);
  mutate(db, ctx, 'link.remove', (tx) => {
    const link = requireLink(tx, parsed.linkId);
    deleteRow(tx, 'links', { id: link.id });
  });
}
