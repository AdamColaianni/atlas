import { z } from 'zod';
import { RuleError } from './errors.js';
import { insertRow, mutate, parseInput, updateRow, type AtlasDb, type Tx } from './events.js';
import { movePinnedLists } from './lists.js';
import { positionsAfter } from './position.js';
import { followMergedAnchor, hiddenNodeTest, loadNode, nodeSiblings, positionFor, requireNode, selectNodes } from './rows.js';
import { rememberedDestination } from './tree.js';
import { demoteTopicIn, firstInTheWay, firstNotSimple, guardContents, mergeNodesIn } from './tree.js';
import {
  areaKindSchema,
  areaStateSchema,
  idSchema,
  itemTypeSchema,
  placementSchema,
  statusSchema,
  type NodeView,
  type OperationContext,
} from './types.js';

/**
 * Moving a node between the top two levels: a topic becomes an area, and an
 * area becomes a topic. The node keeps its id, so its lists, links, thoughts,
 * window, deadline, privacy, and history follow it. What one level holds and
 * the other cannot is kept in the node's `fields` (`wasTopic`, `wasArea`), so
 * going back restores it.
 */

/** The title of the topic made to hold a promoted topic's items. */
export const GENERAL_TOPIC_TITLE = 'General';

const wasTopicSchema = z.object({
  areaId: idSchema,
  isProject: z.boolean(),
  defaultType: itemTypeSchema.nullable(),
  status: statusSchema.nullable(),
  doneAt: z.string().nullable(),
  /**
   * The General topic the topic's items went to, or null when it held none.
   * Sync sends a new or moved item aimed at the old topic there (U3),
   * since the title General may have been changed since.
   */
  generalTopicId: idSchema.nullable().optional(),
});

/**
 * The General topic a promoted topic's items went to, from the area's stored
 * `fields.wasTopic`, or null when the area was never a topic or the topic
 * held no items.
 */
export function generalTopicOf(fields: Readonly<Record<string, unknown>>): string | null {
  const wasTopic = wasTopicSchema.safeParse(fields['wasTopic']);
  return wasTopic.success ? (wasTopic.data.generalTopicId ?? null) : null;
}

/**
 * What an area held that a topic cannot: its kind and its state (current or
 * reference). Whether it was archived needs no entry here: `archived_at`
 * stays on the node at every level.
 */
const wasAreaSchema = z.object({ areaKind: areaKindSchema, areaState: areaStateSchema.catch('current') });

/** The node as the actor sees it, for the result. */
function view(tx: Tx, nodeId: string): NodeView {
  return loadNode(tx.db, nodeId, tx);
}

/** The node as stored, for deciding what to write. */
function stored(tx: Tx, nodeId: string): NodeView {
  return requireNode(tx.db, nodeId, tx, { allowTrashed: true });
}

/** Every row directly under a node, in order: archived, trashed, and merged-away ones too. */
function allChildren(tx: Tx, parentId: string): NodeView[] {
  return selectNodes(tx.db, `v.parent_id = :id`, { id: parentId }, tx.today);
}

// ---------------------------------------------------------- topic to area

export const promoteTopicInputSchema = z.object({
  topicId: idSchema,
  /** Defaults to the kind it had if it was an area before, then to `area`. */
  areaKind: areaKindSchema.optional(),
  /** Defaults to the state it had if it was an area before, then to `current`. An archived topic becomes an archived area. */
  areaState: areaStateSchema.optional(),
  /** Where the new area goes among the areas. */
  place: placementSchema.default('end'),
});
export type PromoteTopicInput = z.input<typeof promoteTopicInputSchema>;

export interface PromoteTopicResult {
  readonly area: NodeView;
  /** The topic made under the new area to hold the topic's items. Null when the topic held none. */
  readonly generalTopic: NodeView | null;
  /** Ids of the items now in the General topic, in their order: every item the topic held. */
  readonly movedToGeneral: string[];
}

/**
 * Turns a topic into an area. An area holds topics, not items, so the
 * topic's items move, unchanged (steps and all), into one new topic named
 * "General" under the new area. No item changes level. A topic with no items
 * becomes an area with no topics.
 *
 * Nothing is lost: a project topic's status and its default type, which an
 * area cannot hold, are kept in `fields.wasTopic`. An archived topic stays
 * archived, so it becomes an archived area. `demoteArea` on the result merges
 * General back into the topic, so the two are each other's reverse.
 */
export function promoteTopic(db: AtlasDb, ctx: OperationContext, input: PromoteTopicInput): PromoteTopicResult {
  const parsed = parseInput(promoteTopicInputSchema, input);
  return mutate(db, ctx, 'topic.promote', (tx) => {
    const topic = requireNode(tx.db, parsed.topicId, tx, { kind: 'topic' });
    guardContents(tx, topic.id);
    const formerAreaId = topic.areaId;
    // Every row under it: archived, trashed, and merged-away ones too, since none may be left under an area.
    const children = allChildren(tx, topic.id);

    // An area is under nothing, so it would lose the privacy its area gave it.
    const areaPrivate = topic.effectivePrivacy === 'none' && topic.privacy !== 'none';

    // The items leave first: a node cannot change level while anything sits under it.
    let generalId: string | null = null;
    if (children.length > 0) {
      generalId = tx.newId();
      insertRow(tx, 'nodes', {
        id: generalId,
        kind: 'topic',
        parent_id: formerAreaId,
        title: GENERAL_TOPIC_TITLE,
        position: positionFor(nodeSiblings(tx.db, formerAreaId), 'end'),
        is_project: 0,
        default_type: topic.defaultType,
        created_at: tx.now,
        updated_at: tx.now,
      });
      // Positions are kept, so the items stay in the order they were in.
      for (const child of children) updateRow(tx, 'nodes', { id: child.id }, { parent_id: generalId });
    }

    const wasArea = wasAreaSchema.safeParse(topic.fields['wasArea']);
    const fields = { ...topic.fields };
    delete fields['wasArea'];
    fields['wasTopic'] = {
      areaId: formerAreaId,
      isProject: topic.isProject === true,
      defaultType: topic.defaultType,
      status: topic.status,
      doneAt: topic.doneAt,
      generalTopicId: generalId,
    } satisfies z.input<typeof wasTopicSchema>;
    updateRow(tx, 'nodes', { id: topic.id }, {
      kind: 'area',
      parent_id: null,
      position: positionFor(nodeSiblings(tx.db, null), followMergedAnchor(tx.db, parsed.place), topic.id, hiddenNodeTest(tx.db, tx.viewer)),
      area_state: parsed.areaState ?? (wasArea.success ? wasArea.data.areaState : 'current'),
      area_kind: parsed.areaKind ?? (wasArea.success ? wasArea.data.areaKind : 'area'),
      is_project: null,
      default_type: null,
      status: null,
      done_at: null,
      ...(areaPrivate ? { privacy: 'none' } : {}),
      fields: JSON.stringify(fields),
    });

    // Then General comes back under the new area as its only topic.
    if (generalId !== null) {
      updateRow(tx, 'nodes', { id: generalId }, { parent_id: topic.id, position: positionsAfter(null, 1)[0] ?? null });
    }

    return {
      area: view(tx, topic.id),
      generalTopic: generalId === null ? null : view(tx, generalId),
      movedToGeneral: children.map((child) => child.id),
    };
  });
}

// ---------------------------------------------------------- area to topic

export const demoteAreaInputSchema = z.object({
  areaId: idSchema,
  /** The area the new topic goes into. Defaults to the area it was promoted out of. */
  intoAreaId: idSchema.optional(),
  place: placementSchema.default('end'),
});
export type DemoteAreaInput = z.input<typeof demoteAreaInputSchema>;

export interface DemoteAreaResult {
  readonly topic: NodeView;
  /** Set when the area had one topic: that topic was merged into the new topic, and its id now leads there. */
  readonly mergedTopicId: string | null;
  /** Ids of the area's topics that became items. */
  readonly becameItems: string[];
  /** Lists that were pinned to the area and are now pinned to the area the topic went into. */
  readonly listsRepinned: number;
  /**
   * Lists that were pinned to the area and are now unpinned and archived: the area was hidden from agents and the
   * one the topic went into is not, and a list has no privacy of its own. They stay hidden from agents until pinned again.
   */
  readonly listsArchived: number;
}

/**
 * Turns an area into a topic of another area. A topic holds items, not
 * topics, so what the area holds has to come down a level with it. The rule:
 *
 * 1. An area with no topics becomes an empty topic.
 * 2. An area with exactly one topic (not archived, not trashed) always
 *    works: that topic is merged into the new topic, as `mergeNodes` does,
 *    so its items become the new topic's items and its id redirects.
 * 3. Otherwise every topic must be able to become an item, which it can
 *    when it holds no items (the test `demoteTopic` uses). If any topic
 *    fails the test the whole change is refused with `not_simple` and
 *    nothing is touched. Replayed from before checklist steps were
 *    withdrawn, a topic's items become steps when they are simple enough.
 *
 * The area's kind and state are kept in `fields.wasArea`.
 */
export function demoteArea(db: AtlasDb, ctx: OperationContext, input: DemoteAreaInput): DemoteAreaResult {
  const parsed = parseInput(demoteAreaInputSchema, input);
  return mutate(db, ctx, 'area.demote', (tx) => {
    const area = requireNode(tx.db, parsed.areaId, tx, { kind: 'area' });
    guardContents(tx, area.id);
    const wasTopic = wasTopicSchema.safeParse(area.fields['wasTopic']);
    // The remembered area is stored, not asked for, so it is used only when the actor may see it.
    const destinationId =
      parsed.intoAreaId ?? rememberedDestination(tx, wasTopic.success ? wasTopic.data.areaId : null, 'area');
    if (destinationId === null) {
      throw new RuleError('cannot_demote', 'Say which area the topic should go into.', { nodeId: area.id });
    }
    const destination = requireNode(tx.db, destinationId, tx, { kind: 'area' });
    if (destination.id === area.id) {
      throw new RuleError('cannot_demote', 'An area cannot become a topic inside itself.', { nodeId: area.id });
    }

    const rows = allChildren(tx, area.id);
    const topics = rows.filter((row) => row.mergedInto === null);
    const only = topics.length === 1 ? topics[0] : undefined;
    const single = only !== undefined && only.archivedAt === null && only.trashedAt === null ? only : null;
    if (single === null) {
      for (const topic of topics) {
        const inTheWay = firstInTheWay(tx, topic);
        if (inTheWay !== null) {
          throw new RuleError(
            'not_simple',
            `"${area.title}" cannot become a topic: its topic "${topic.title}" would have to become an item, and ${inTheWay.message}`,
            { nodeId: area.id, topicId: topic.id, childId: inTheWay.childId },
          );
        }
        const blocker = firstNotSimple(tx, topic);
        if (blocker !== null) {
          throw new RuleError(
            'not_simple',
            `"${area.title}" cannot become a topic: its topic "${topic.title}" would have to become an item, and "${blocker.title}" would lose something as a step (${blocker.reason}). Merge or move its topics until one is left, or simplify their items.`,
            { nodeId: area.id, topicId: topic.id, childId: blocker.childId, reason: blocker.reason },
          );
        }
      }
    }

    // The topics step aside into the destination: a node cannot change level while anything sits under it.
    const siblings = nodeSiblings(tx.db, destination.id);
    const aside = positionsAfter(siblings[siblings.length - 1]?.position ?? null, rows.length);
    rows.forEach((row, index) => {
      updateRow(tx, 'nodes', { id: row.id }, { parent_id: destination.id, position: aside[index] ?? null });
    });
    // A topic holds no lists. Lists agents could not read here and could read there are put away instead.
    const lists = movePinnedLists(tx, area.id, destination.id);

    const fields = { ...area.fields };
    delete fields['wasTopic'];
    if (area.areaKind !== null && area.areaState !== null) {
      fields['wasArea'] = { areaKind: area.areaKind, areaState: area.areaState } satisfies z.input<typeof wasAreaSchema>;
    }
    const isProject = wasTopic.success && wasTopic.data.isProject;
    const status = isProject ? ((wasTopic.success ? wasTopic.data.status : null) ?? 'open') : null;
    updateRow(tx, 'nodes', { id: area.id }, {
      kind: 'topic',
      parent_id: destination.id,
      position: positionFor(nodeSiblings(tx.db, destination.id), followMergedAnchor(tx.db, parsed.place), area.id, hiddenNodeTest(tx.db, tx.viewer)),
      area_state: null,
      area_kind: null,
      is_project: isProject ? 1 : 0,
      default_type: wasTopic.success ? wasTopic.data.defaultType : null,
      status,
      done_at: status === 'done' ? ((wasTopic.success ? wasTopic.data.doneAt : null) ?? tx.now) : null,
      fields: JSON.stringify(fields),
    });

    const becameItems: string[] = [];
    if (single !== null) {
      mergeNodesIn(tx, stored(tx, single.id), stored(tx, area.id));
    } else {
      for (const topic of topics) {
        demoteTopicIn(tx, stored(tx, topic.id), stored(tx, area.id), { place: 'end' });
        becameItems.push(topic.id);
      }
    }
    return {
      topic: view(tx, area.id),
      mergedTopicId: single?.id ?? null,
      becameItems,
      listsRepinned: lists.moved,
      listsArchived: lists.putAway,
    };
  });
}
