import { DONE_AGAIN_LABEL, POSSIBLE_DUPLICATE_LABEL } from './capture.js';
import { resolveClock } from './clock.js';
import { parseInput, selectRows, type AtlasDb } from './events.js';
import { privacyClause, selectNodes, type ReadAt } from './rows.js';
import { getSetting } from './settings.js';
import { readOptionsSchema, type NodeView, type ReadOptions } from './types.js';

/**
 * Structure warnings: signs that the tree is split too finely, or that a
 * task is really a routine. They are reported as data for a screen or an
 * agent to act on. Nothing here blocks or changes anything.
 */

/** Done again this many times, an item is offered as a routine. */
export const ROUTINE_CANDIDATE_TIMES = 3;

export interface StructureWarnings {
  /** The `topic_warning_threshold` setting the areas were tested against. */
  readonly topicWarningThreshold: number;
  /** Current topics that hold exactly one current item. */
  readonly singleItemTopics: { readonly topic: NodeView; readonly item: NodeView }[];
  /** Current areas with more current topics than the threshold. Most crowded first. */
  readonly crowdedAreas: { readonly area: NodeView; readonly topics: number }[];
  /**
   * Things done again `ROUTINE_CANDIDATE_TIMES` or more times through
   * `doAgain`. `node` is the newest occurrence, the one to turn into a
   * routine; `occurrences` are the ids of all of them, oldest first.
   */
  readonly routineCandidates: {
    readonly node: NodeView;
    readonly timesDoneAgain: number;
    readonly occurrences: string[];
  }[];
  /**
   * Nodes sync kept from a second resolution of one thought (R5): `node` was
   * made by the resolution that reached the server second, `of` is the node
   * the first filed the thought under. Each pair once. A pair with either
   * side hidden from the reader, in the trash, or merged away is left out.
   */
  readonly possibleDuplicates: { readonly node: NodeView; readonly of: NodeView }[];
}

const CURRENT = `v.is_trashed = 0 AND v.merged_into IS NULL AND v.is_archived = 0`;
/** A child of a current node that is current itself. Counted only when the viewer may see it. */
const CURRENT_CHILD = `c.trashed_at IS NULL AND c.archived_at IS NULL AND c.merged_into IS NULL`;

export function getWarnings(db: AtlasDb, options: ReadOptions = {}): StructureWarnings {
  const parsed = parseInput(readOptionsSchema, options);
  const today = { today: resolveClock(db, parsed.now).today, viewer: parsed.viewer };
  const visible = privacyClause(parsed.viewer);
  const threshold = getSetting(db, 'topic_warning_threshold');

  const singleItemTopics = selectNodes(
    db,
    `v.kind = 'topic' AND ${CURRENT} AND ${visible}
     AND (SELECT count(*) FROM node_view c WHERE c.parent_id = v.id AND ${CURRENT_CHILD} AND ${privacyClause(parsed.viewer, 'c')}) = 1`,
    {},
    today,
    'v.area_title, v.position, v.id',
  ).flatMap((topic) => {
    const [item] = selectNodes(db, `v.parent_id = :id AND ${CURRENT} AND ${visible}`, { id: topic.id }, today);
    return item ? [{ topic, item }] : [];
  });

  const topicCounts = new Map<string, number>();
  for (const row of selectRows(
    db,
    `SELECT c.parent_id AS area_id, count(*) AS topics FROM node_view c
     WHERE c.kind = 'topic' AND ${CURRENT_CHILD} AND ${privacyClause(parsed.viewer, 'c')}
     GROUP BY c.parent_id HAVING count(*) > :threshold`,
    { threshold },
  )) {
    topicCounts.set(String(row['area_id']), Number(row['topics']));
  }
  const crowdedAreas = selectNodes(db, `v.kind = 'area' AND ${CURRENT} AND ${visible}`, {}, today)
    .flatMap((area) => {
      const topics = topicCounts.get(area.id);
      return topics === undefined ? [] : [{ area, topics }];
    })
    .sort((a, b) => b.topics - a.topics);

  return {
    topicWarningThreshold: threshold,
    singleItemTopics,
    crowdedAreas,
    routineCandidates: routineCandidates(db, today, visible),
    possibleDuplicates: possibleDuplicates(db, today, visible),
  };
}

/**
 * Sync links the two nodes both ways; the pair is reported once. The node
 * from the second resolution is the one the server created later, by the
 * `seq` of the event that created it: creation times are the devices' own
 * and say nothing about which reached the server first.
 */
function createdSeq(db: AtlasDb, id: string): number {
  const row = selectRows(db, `SELECT min(seq) AS seq FROM events WHERE entity = 'nodes' AND entity_id = :id AND before IS NULL`, { id })[0];
  return Number(row?.['seq'] ?? 0);
}

function possibleDuplicates(db: AtlasDb, today: ReadAt, visible: string): StructureWarnings['possibleDuplicates'] {
  const live = (id: string): NodeView | undefined =>
    selectNodes(db, `v.id = :id AND v.is_trashed = 0 AND v.merged_into IS NULL AND ${visible}`, { id }, today)[0];
  const seen = new Set<string>();
  const pairs: StructureWarnings['possibleDuplicates'] = [];
  for (const row of selectRows(
    db,
    `SELECT from_node, to_ref FROM links WHERE to_kind = 'node' AND label = :label ORDER BY from_node, to_ref`,
    { label: POSSIBLE_DUPLICATE_LABEL },
  )) {
    const a = String(row['from_node']);
    const b = String(row['to_ref']);
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const first = live(a);
    const second = live(b);
    if (!first || !second) continue;
    pairs.push(createdSeq(db, a) > createdSeq(db, b) ? { node: first, of: second } : { node: second, of: first });
  }
  return pairs.sort((x, y) => x.node.id.localeCompare(y.node.id));
}

/**
 * `doAgain` links each new occurrence to the one before it. Occurrences
 * joined by those links, directly or through each other, are one thing done
 * several times.
 */
function routineCandidates(db: AtlasDb, today: ReadAt, visible: string): StructureWarnings['routineCandidates'] {
  const group = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    for (let next = group.get(root); next !== undefined && next !== root; next = group.get(root)) root = next;
    group.set(id, root);
    return root;
  };
  for (const row of selectRows(db, `SELECT from_node, to_ref FROM links WHERE to_kind = 'node' AND label = :label`, {
    label: DONE_AGAIN_LABEL,
  })) {
    const a = find(String(row['from_node']));
    const b = find(String(row['to_ref']));
    if (a !== b) group.set(a, b);
  }

  const members = new Map<string, NodeView[]>();
  for (const id of [...group.keys()]) {
    const [node] = selectNodes(db, `v.id = :id AND v.is_trashed = 0 AND v.merged_into IS NULL AND ${visible}`, { id }, today);
    if (!node) continue;
    const root = find(id);
    members.set(root, [...(members.get(root) ?? []), node]);
  }

  const candidates: StructureWarnings['routineCandidates'] = [];
  for (const nodes of members.values()) {
    nodes.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const newest = nodes[nodes.length - 1];
    const timesDoneAgain = nodes.length - 1;
    if (!newest || timesDoneAgain < ROUTINE_CANDIDATE_TIMES || newest.itemType === 'routine') continue;
    candidates.push({ node: newest, timesDoneAgain, occurrences: nodes.map((node) => node.id) });
  }
  return candidates.sort((a, b) => b.timesDoneAgain - a.timesDoneAgain || a.node.id.localeCompare(b.node.id));
}
