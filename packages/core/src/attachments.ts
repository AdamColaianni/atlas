import { z } from 'zod';
import { insertRow, mutate, parseInput, type AtlasDb } from './events.js';
import { requireThought } from './privacy.js';
import { requireNode, toAttachment } from './rows.js';
import { editable, refuseWithdrawn } from './sync-replay.js';
import { idSchema, type Attachment, type OperationContext } from './types.js';

/**
 * Records a file that belongs to a thought or a node. Only the record ever
 * lived here. The feature was withdrawn: a new record is refused, the ones
 * made before stay, and an operation that made one before still replays.
 */

export const addAttachmentInputSchema = z
  .object({
    thoughtId: idSchema.optional(),
    nodeId: idSchema.optional(),
    filename: z.string().trim().min(1).max(500),
    mime: z.string().trim().min(1).max(200),
    sha256: z.string().regex(/^[0-9a-f]{64}$/, 'Expected a lowercase hex SHA-256.'),
    /** Path relative to the attachments folder. */
    path: z.string().trim().min(1).max(2000),
  })
  .refine(
    (input) => (input.thoughtId === undefined) !== (input.nodeId === undefined),
    'An attachment belongs to a thought or to a node, not both.',
  );
export type AddAttachmentInput = z.input<typeof addAttachmentInputSchema>;

export function addAttachment(db: AtlasDb, ctx: OperationContext, input: AddAttachmentInput): Attachment {
  const parsed = parseInput(addAttachmentInputSchema, input);
  return mutate(db, ctx, 'attachment.add', (tx) => {
    refuseWithdrawn('attachment');
    const nodeId = parsed.nodeId === undefined ? null : requireNode(tx.db, parsed.nodeId, tx, editable()).id;
    if (parsed.thoughtId !== undefined) requireThought(tx, parsed.thoughtId);
    return toAttachment(
      insertRow(tx, 'attachments', {
        id: tx.newId(),
        thought_id: parsed.thoughtId ?? null,
        node_id: nodeId,
        filename: parsed.filename,
        mime: parsed.mime,
        sha256: parsed.sha256,
        path: parsed.path,
      }),
    );
  });
}
