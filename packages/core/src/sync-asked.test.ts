import { describe, expect, test } from 'vitest';
import { addAlias, removeAlias } from './aliases.js';
import { trashThought, captureThought, editThought, resolveAsNew, resolveAsSame, setThoughtPrivacy } from './capture.js';
import { DO_NEXT_LIST_ID } from './database.js';
import { markDone, setWaiting } from './doing.js';
import { startBatch } from './events.js';
import { buildFixture, FIXTURE_TODAY, UNKNOWN_ID, type Fixture } from './fixtures.js';
import { ulid } from './ids.js';
import { promoteTopic } from './levels.js';
import { addLink, linkRelated, removeLink } from './links.js';
import { addToDoNext, archiveList, createList } from './lists.js';
import { addListEntry, addStep, demoteArea, demoteTopic } from './made-before.js';
import { operationNames, operations, type OperationInput, type OperationName } from './operations.js';
import { setSetting } from './settings.js';
import { editStep, removeStep, tickStep } from './steps.js';
import { asAskedOf } from './sync-asked.js';
import { alreadyAsAsked, hasAlreadyRule } from './sync-policy.js';
import { archivePeriod, editPeriod, setDeadline, setWindow } from './time.js';
import {
  archiveNode,
  changeItemType,
  createItem,
  createTopic,
  editNode,
  emptyTrash,
  mergeNodes,
  moveNode,
  promoteItem,
  renameNode,
  setAreaState,
  setProject,
  trashNode,
} from './tree.js';
import { undoBatch, undoOperation } from './undo.js';

/**
 * For every operation in the registry, what makes its drop one that lost
 * nothing (`asAskedOf`). Each case builds the state the server is in when it
 * has dropped the operation, and gives the operation as it was asked: once
 * where that state is what it asked for, and once or more where it is not.
 */

type Build<N extends OperationName> = (f: Fixture) => OperationInput<N>;
interface Case<N extends OperationName> {
  /** The code the server answers with. It matters only to the operations that ask the policy's own rule. */
  readonly code: string;
  readonly so: readonly Build<N>[];
  readonly not: readonly Build<N>[];
}

type Decided = { readonly [N in OperationName]: Case<N> | 'never' };

const thoughtIn = (f: Fixture, text = 'call the boatyard'): string => captureThought(f.db, f.ctx, { text, matchLimit: 0 }).thought.id;
const removed = (f: Fixture, nodeId: string): string => {
  trashNode(f.db, f.ctx, { nodeId });
  emptyTrash(f.db, f.ctx, { nodeIds: [nodeId] });
  return nodeId;
};
/** A step of the varnish refresh. */
const stepOf = (f: Fixture, title = 'Clean the scraper'): string => addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title }).id;
const day = (date: string) => ({ kind: 'day' as const, date });

const CASES: Decided = {
  captureThought: 'never',
  editThought: {
    code: 'not_found',
    so: [(f) => {
      const thoughtId = thoughtIn(f);
      editThought(f.db, f.ctx, { thoughtId, text: 'call the shop' });
      return { thoughtId, text: 'call the shop' };
    }],
    not: [(f) => ({ thoughtId: thoughtIn(f), text: 'call the shop' }), () => ({ thoughtId: UNKNOWN_ID, text: 'call the shop' })],
  },
  resolveAsSame: {
    code: 'thought_resolved',
    so: [(f) => {
      const thoughtId = thoughtIn(f);
      resolveAsSame(f.db, f.ctx, { thoughtId, nodeId: f.items.refreshVarnish });
      return { thoughtId, nodeId: f.items.refreshVarnish };
    }],
    not: [
      (f) => ({ thoughtId: thoughtIn(f), nodeId: f.items.refreshVarnish }),
      // In the trash it was filed nowhere, so nothing was counted.
      (f) => {
        const thoughtId = thoughtIn(f);
        trashThought(f.db, f.ctx, { thoughtId });
        return { thoughtId, nodeId: f.items.refreshVarnish };
      },
    ],
  },
  resolveAsPart: 'never',
  resolveAsRelated: 'never',
  resolveAsNew: 'never',
  trashThought: {
    code: 'thought_resolved',
    so: [(f) => {
      const thoughtId = thoughtIn(f);
      trashThought(f.db, f.ctx, { thoughtId });
      return { thoughtId };
    }],
    not: [(f) => ({ thoughtId: thoughtIn(f) })],
  },
  setThoughtPrivacy: {
    code: 'not_found',
    so: [(f) => {
      const thoughtId = thoughtIn(f);
      setThoughtPrivacy(f.db, f.ctx, { thoughtId, privacy: 'none' });
      return { thoughtId, privacy: 'none' };
    }],
    not: [(f) => ({ thoughtId: thoughtIn(f), privacy: 'none' }), () => ({ thoughtId: UNKNOWN_ID, privacy: null })],
  },
  returnThoughtToInbox: {
    code: 'invalid_input',
    so: [(f) => ({ thoughtId: thoughtIn(f) })],
    not: [(f) => {
      const thoughtId = thoughtIn(f);
      trashThought(f.db, f.ctx, { thoughtId });
      return { thoughtId };
    }],
  },
  scrubThought: 'never',
  doAgain: 'never',
  createArea: 'never',
  createTopic: 'never',
  createItem: 'never',
  renameNode: {
    code: 'not_found',
    so: [(f) => {
      renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'Full service' });
      return { nodeId: f.items.refreshVarnish, title: 'Full service' };
    }],
    not: [(f) => ({ nodeId: f.items.refreshVarnish, title: 'Full service' }), (f) => ({ nodeId: removed(f, f.items.refreshVarnish), title: 'Full service' })],
  },
  editNode: {
    code: 'wrong_kind',
    so: [
      (f) => {
        editNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, body: 'Use B-30', fields: { liters: 4 }, privacy: 'none' });
        return { nodeId: f.items.refreshVarnish, body: 'Use B-30', fields: { liters: 4, brand: null }, privacy: 'none' };
      },
      (f) => ({ nodeId: f.items.refreshVarnish, body: '' }),
      (f) => ({ nodeId: f.topics.boatUpkeep, defaultType: 'task' }),
      (f) => ({ nodeId: f.areas.boat, areaKind: 'asset' }),
    ],
    not: [
      (f) => ({ nodeId: f.items.refreshVarnish, body: 'Use B-30' }),
      (f) => ({ nodeId: f.items.refreshVarnish, fields: { liters: 4 } }),
      (f) => ({ nodeId: f.items.refreshVarnish, privacy: 'none' }),
      (f) => ({ nodeId: f.topics.boatUpkeep, defaultType: 'idea' }),
      (f) => ({ nodeId: f.areas.boat, areaKind: 'role' }),
      // One part is so and the other is not.
      (f) => {
        editNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, body: 'Use B-30' });
        return { nodeId: f.items.refreshVarnish, body: 'Use B-30', privacy: 'none' };
      },
    ],
  },
  setAreaState: {
    code: 'wrong_kind',
    so: [(f) => {
      setAreaState(f.db, f.ctx, { areaId: f.areas.boat, areaState: 'reference' });
      return { areaId: f.areas.boat, areaState: 'reference' };
    }],
    not: [(f) => ({ areaId: f.areas.boat, areaState: 'reference' })],
  },
  setProject: {
    code: 'wrong_kind',
    so: [(f) => {
      setProject(f.db, f.ctx, { topicId: f.topics.boatUpkeep, isProject: true });
      return { topicId: f.topics.boatUpkeep, isProject: true };
    }],
    not: [(f) => ({ topicId: f.topics.boatUpkeep, isProject: true })],
  },
  moveNode: {
    code: 'bad_parent',
    so: [
      (f) => {
        moveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery });
        return { nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery };
      },
      // The topic it was meant for went into another, and so did the item.
      (f) => {
        const spare = createTopic(f.db, f.ctx, { areaId: f.areas.boat, title: 'Spares' }).id;
        moveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, parentId: spare });
        mergeNodes(f.db, f.ctx, { loserId: spare, survivorId: f.topics.boatChandlery });
        return { nodeId: f.items.refreshVarnish, parentId: spare };
      },
    ],
    not: [
      (f) => ({ nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery }),
      (f) => ({ nodeId: removed(f, f.items.refreshVarnish), parentId: f.topics.boatChandlery }),
    ],
  },
  reorderNode: 'never',
  changeItemType: {
    code: 'wrong_kind',
    so: [
      (f) => {
        changeItemType(f.db, f.ctx, { itemId: f.items.refreshVarnish, itemType: 'idea' });
        return { itemId: f.items.refreshVarnish, itemType: 'idea' };
      },
      (f) => {
        changeItemType(f.db, f.ctx, { itemId: f.items.refreshVarnish, itemType: 'date', fields: { date: '2025-08-02' } });
        return { itemId: f.items.refreshVarnish, itemType: 'date', fields: { date: '2025-08-02' } };
      },
    ],
    not: [
      (f) => ({ itemId: f.items.refreshVarnish, itemType: 'idea' }),
      (f) => ({ itemId: f.items.lampfest, itemType: 'date', fields: { date: '2025-08-02' } }),
      (f) => ({ itemId: f.items.lampfest, itemType: 'date', fields: { date: null } }),
    ],
  },
  promoteItem: {
    code: 'wrong_kind',
    so: [(f) => {
      promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish });
      return { itemId: f.items.refreshVarnish };
    }],
    not: [(f) => ({ itemId: f.items.refreshVarnish })],
  },
  demoteTopic: {
    code: 'wrong_kind',
    so: [(f) => {
      const topicId = createTopic(f.db, f.ctx, { areaId: f.areas.boat, title: 'Spares' }).id;
      demoteTopic(f.db, f.ctx, { topicId, intoTopicId: f.topics.boatUpkeep });
      return { topicId, intoTopicId: f.topics.boatUpkeep };
    }],
    not: [
      (f) => ({ topicId: f.topics.boatChandlery, intoTopicId: f.topics.boatUpkeep }),
      (f) => {
        const topicId = createTopic(f.db, f.ctx, { areaId: f.areas.boat, title: 'Spares' }).id;
        demoteTopic(f.db, f.ctx, { topicId, intoTopicId: f.topics.boatChandlery });
        return { topicId, intoTopicId: f.topics.boatUpkeep };
      },
    ],
  },
  promoteTopic: {
    code: 'wrong_kind',
    so: [(f) => {
      promoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep });
      return { topicId: f.topics.boatUpkeep };
    }],
    not: [
      (f) => ({ topicId: f.topics.boatUpkeep }),
      (f) => {
        promoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, areaKind: 'asset' });
        return { topicId: f.topics.boatUpkeep, areaKind: 'work' };
      },
    ],
  },
  demoteArea: {
    code: 'wrong_kind',
    so: [(f) => {
      demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house });
      return { areaId: f.areas.cookbook, intoAreaId: f.areas.house };
    }],
    not: [
      (f) => ({ areaId: f.areas.cookbook, intoAreaId: f.areas.house }),
      (f) => {
        demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house });
        return { areaId: f.areas.cookbook, intoAreaId: f.areas.boat };
      },
    ],
  },
  mergeNodes: {
    code: 'merged',
    so: [(f) => {
      mergeNodes(f.db, f.ctx, { loserId: f.items.fenderRopes, survivorId: f.items.refreshVarnish });
      return { loserId: f.items.fenderRopes, survivorId: f.items.refreshVarnish };
    }],
    not: [
      (f) => ({ loserId: f.items.fenderRopes, survivorId: f.items.refreshVarnish }),
      // Merged into something else, and merged the other way round.
      (f) => {
        mergeNodes(f.db, f.ctx, { loserId: f.items.fenderRopes, survivorId: f.items.plumber });
        return { loserId: f.items.fenderRopes, survivorId: f.items.refreshVarnish };
      },
      (f) => {
        mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes });
        return { loserId: f.items.fenderRopes, survivorId: f.items.refreshVarnish };
      },
    ],
  },
  archiveNode: {
    code: 'is_archived',
    so: [(f) => {
      archiveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      return { nodeId: f.items.refreshVarnish };
    }],
    not: [(f) => ({ nodeId: f.items.refreshVarnish })],
  },
  restoreNode: {
    code: 'not_archived',
    so: [(f) => ({ nodeId: f.items.refreshVarnish })],
    not: [(f) => {
      archiveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      return { nodeId: f.items.refreshVarnish };
    }],
  },
  trashNode: {
    code: 'not_found',
    so: [
      (f) => {
        trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
        return { nodeId: f.items.refreshVarnish };
      },
      (f) => ({ nodeId: removed(f, f.items.refreshVarnish) }),
    ],
    not: [(f) => ({ nodeId: f.items.refreshVarnish })],
  },
  emptyTrash: {
    code: 'not_found',
    so: [
      (f) => {
        const stepId = stepOf(f);
        removeStep(f.db, f.ctx, { stepId });
        emptyTrash(f.db, f.ctx, { stepIds: [stepId] });
        return { nodeIds: [removed(f, f.items.fenderRopes)], stepIds: [stepId] };
      },
      () => ({}),
    ],
    not: [
      (f) => {
        trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
        return { nodeIds: [f.items.refreshVarnish] };
      },
      (f) => {
        trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
        return {};
      },
      (f) => {
        const stepId = stepOf(f);
        removeStep(f.db, f.ctx, { stepId });
        return { nodeIds: [removed(f, f.items.fenderRopes)], stepIds: [stepId] };
      },
    ],
  },
  addStep: 'never',
  editStep: {
    code: 'not_found',
    so: [(f) => {
      const stepId = stepOf(f);
      editStep(f.db, f.ctx, { stepId, title: 'Strip it warm' });
      return { stepId, title: 'Strip it warm' };
    }],
    not: [(f) => ({ stepId: stepOf(f), title: 'Strip it warm' })],
  },
  tickStep: {
    code: 'not_found',
    so: [
      (f) => {
        const stepId = stepOf(f);
        tickStep(f.db, f.ctx, { stepId, done: true });
        return { stepId, done: true };
      },
      (f) => ({ stepId: stepOf(f), done: false }),
    ],
    not: [(f) => ({ stepId: stepOf(f), done: true }), () => ({ stepId: UNKNOWN_ID, done: false })],
  },
  reorderStep: 'never',
  removeStep: {
    code: 'not_found',
    so: [
      (f) => {
        const stepId = stepOf(f);
        removeStep(f.db, f.ctx, { stepId });
        return { stepId };
      },
      (f) => {
        const stepId = stepOf(f);
        removed(f, f.items.refreshVarnish);
        return { stepId };
      },
    ],
    not: [(f) => ({ stepId: stepOf(f) })],
  },
  restoreStep: {
    code: 'not_archived',
    so: [(f) => ({ stepId: stepOf(f) })],
    not: [(f) => {
      const stepId = stepOf(f);
      removeStep(f.db, f.ctx, { stepId });
      return { stepId };
    }],
  },
  markDone: {
    code: 'already_done',
    so: [(f) => {
      markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      return { nodeId: f.items.refreshVarnish };
    }],
    not: [(f) => ({ nodeId: f.items.refreshVarnish })],
  },
  reopen: {
    code: 'not_done',
    so: [(f) => ({ nodeId: f.items.refreshVarnish })],
    not: [(f) => {
      markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      return { nodeId: f.items.refreshVarnish };
    }],
  },
  logRoutine: 'never',
  setWaiting: {
    code: 'already_done',
    so: [(f) => {
      setWaiting(f.db, f.ctx, { nodeId: f.items.refreshVarnish, waitingOn: 'the parts' });
      return { nodeId: f.items.refreshVarnish, waitingOn: 'the parts' };
    }],
    not: [
      (f) => ({ nodeId: f.items.refreshVarnish }),
      (f) => {
        setWaiting(f.db, f.ctx, { nodeId: f.items.refreshVarnish, waitingOn: 'the parts' });
        return { nodeId: f.items.refreshVarnish, waitingOn: 'the boatyard' };
      },
    ],
  },
  setWindow: {
    code: 'invalid_input',
    so: [
      (f) => {
        setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'week', start: '2025-07-21' } });
        return { nodeId: f.items.refreshVarnish, window: { kind: 'week', start: '2025-07-21' } };
      },
      (f) => {
        const window = { kind: 'period' as const, periodId: f.periods.autumn };
        setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window });
        return { nodeId: f.items.refreshVarnish, window };
      },
      (f) => {
        const window = { kind: 'relative' as const, nodeId: f.items.lampfest, days: 5 };
        setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window });
        return { nodeId: f.items.refreshVarnish, window };
      },
    ],
    not: [
      (f) => {
        setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: day('2025-07-21') });
        return { nodeId: f.items.refreshVarnish, window: { kind: 'week', start: '2025-07-21' } };
      },
      (f) => ({ nodeId: f.items.refreshVarnish, window: { kind: 'someday' } }),
      (f) => {
        setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'relative', nodeId: f.items.lampfest, days: 5 } });
        return { nodeId: f.items.refreshVarnish, window: { kind: 'relative', nodeId: f.items.lampfest, days: 6 } };
      },
    ],
  },
  clearWindow: {
    code: 'not_found',
    so: [(f) => ({ nodeId: f.items.refreshVarnish })],
    not: [
      (f) => {
        setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: day('2025-07-21') });
        return { nodeId: f.items.refreshVarnish };
      },
      () => ({ nodeId: UNKNOWN_ID }),
    ],
  },
  setDeadline: {
    code: 'not_found',
    so: [(f) => {
      setDeadline(f.db, f.ctx, { nodeId: f.items.refreshVarnish, deadline: '2025-08-02' });
      return { nodeId: f.items.refreshVarnish, deadline: '2025-08-02' };
    }],
    not: [(f) => ({ nodeId: f.items.refreshVarnish, deadline: '2025-08-02' })],
  },
  clearDeadline: {
    code: 'not_found',
    so: [(f) => ({ nodeId: f.items.refreshVarnish })],
    not: [(f) => {
      setDeadline(f.db, f.ctx, { nodeId: f.items.refreshVarnish, deadline: '2025-08-02' });
      return { nodeId: f.items.refreshVarnish };
    }],
  },
  createPeriod: 'never',
  editPeriod: {
    code: 'invalid_input',
    so: [(f) => {
      editPeriod(f.db, f.ctx, { periodId: f.periods.autumn, title: 'Autumn run', endDate: '2025-12-14' });
      return { periodId: f.periods.autumn, title: 'Autumn run', endDate: '2025-12-14' };
    }],
    not: [(f) => {
      editPeriod(f.db, f.ctx, { periodId: f.periods.autumn, title: 'Autumn run' });
      return { periodId: f.periods.autumn, title: 'Autumn run', endDate: '2025-12-14' };
    }],
  },
  archivePeriod: {
    code: 'is_archived',
    so: [(f) => {
      archivePeriod(f.db, f.ctx, { periodId: f.periods.autumn });
      return { periodId: f.periods.autumn };
    }],
    not: [(f) => ({ periodId: f.periods.autumn })],
  },
  restorePeriod: {
    code: 'not_archived',
    so: [(f) => ({ periodId: f.periods.autumn })],
    not: [
      (f) => {
        archivePeriod(f.db, f.ctx, { periodId: f.periods.autumn });
        return { periodId: f.periods.autumn };
      },
      () => ({ periodId: UNKNOWN_ID }),
    ],
  },
  carryPeriod: {
    code: 'not_found',
    so: [
      (f) => {
        setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'period', periodId: f.periods.autumn } });
        return { fromPeriodId: f.periods.summerTour, toPeriodId: f.periods.autumn, nodeIds: [f.items.refreshVarnish] };
      },
      (f) => ({ fromPeriodId: f.periods.summerTour, toPeriodId: f.periods.autumn }),
    ],
    not: [
      (f) => {
        setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'period', periodId: f.periods.summerTour } });
        return { fromPeriodId: f.periods.summerTour, toPeriodId: f.periods.autumn, nodeIds: [f.items.refreshVarnish] };
      },
      (f) => {
        setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'period', periodId: f.periods.summerTour } });
        return { fromPeriodId: f.periods.summerTour, toPeriodId: f.periods.autumn };
      },
    ],
  },
  resolveSlip: {
    code: 'not_slipped',
    so: [
      (f) => {
        archiveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
        return { nodeId: f.items.refreshVarnish, decision: { kind: 'archive' } };
      },
      (f) => {
        setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'someday' } });
        return { nodeId: f.items.refreshVarnish, decision: { kind: 'someday' } };
      },
      (f) => {
        setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: day('2025-07-30') });
        return { nodeId: f.items.refreshVarnish, decision: { kind: 'new_window', window: day('2025-07-30') } };
      },
      (f) => {
        setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: day(FIXTURE_TODAY) });
        addToDoNext(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
        return { nodeId: f.items.refreshVarnish, decision: { kind: 'do_now' } };
      },
    ],
    not: [
      (f) => ({ nodeId: f.items.refreshVarnish, decision: { kind: 'archive' } }),
      (f) => ({ nodeId: f.items.refreshVarnish, decision: { kind: 'someday' } }),
      (f) => ({ nodeId: f.items.refreshVarnish, decision: { kind: 'new_window', window: day('2025-07-30') } }),
      (f) => {
        setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: day(FIXTURE_TODAY) });
        return { nodeId: f.items.refreshVarnish, decision: { kind: 'do_now' } };
      },
    ],
  },
  createList: 'never',
  renameList: {
    code: 'not_found',
    so: [(f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands' }).id, title: 'Errands' })],
    not: [(f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands' }).id, title: 'Saturday' })],
  },
  pinList: {
    code: 'is_trashed',
    so: [
      (f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.boat }).id, areaId: f.areas.boat }),
      (f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands' }).id, areaId: null }),
      (f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.boat }).id, areaId: f.areas.boat, title: 'Errands' }),
      // The area asked for was merged into the one the list is pinned to.
      (f) => {
        const listId = createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.house }).id;
        mergeNodes(f.db, f.ctx, { loserId: f.areas.cookbook, survivorId: f.areas.house });
        return { listId, areaId: f.areas.cookbook };
      },
    ],
    not: [
      (f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.house }).id, areaId: f.areas.boat }),
      (f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.house }).id, areaId: null }),
      (f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands' }).id, areaId: f.areas.boat }),
      // The pin is there, the name sent with it is not.
      (f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.boat }).id, areaId: f.areas.boat, title: 'Saturday' }),
      () => ({ listId: UNKNOWN_ID, areaId: null }),
    ],
  },
  archiveList: {
    code: 'is_archived',
    so: [(f) => {
      const listId = createList(f.db, f.ctx, { title: 'Errands' }).id;
      archiveList(f.db, f.ctx, { listId });
      return { listId };
    }],
    not: [(f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands' }).id })],
  },
  restoreList: {
    code: 'not_archived',
    so: [(f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands' }).id })],
    not: [(f) => {
      const listId = createList(f.db, f.ctx, { title: 'Errands' }).id;
      archiveList(f.db, f.ctx, { listId });
      return { listId };
    }],
  },
  addListEntry: {
    code: 'already_listed',
    so: [(f) => {
      const listId = createList(f.db, f.ctx, { title: 'Errands' }).id;
      addListEntry(f.db, f.ctx, { listId, nodeId: f.items.refreshVarnish, note: 'before noon' });
      return { listId, nodeId: f.items.refreshVarnish, note: 'before noon' };
    }],
    not: [
      (f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands' }).id, nodeId: f.items.refreshVarnish }),
      (f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands', nodeIds: [f.items.refreshVarnish] }).id, nodeId: f.items.refreshVarnish, note: 'before noon' }),
    ],
  },
  removeListEntry: {
    code: 'not_listed',
    so: [(f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands' }).id, nodeId: f.items.refreshVarnish })],
    not: [(f) => ({ listId: createList(f.db, f.ctx, { title: 'Errands', nodeIds: [f.items.refreshVarnish] }).id, nodeId: f.items.refreshVarnish })],
  },
  reorderListEntry: 'never',
  addToDoNext: {
    code: 'already_listed',
    so: [(f) => {
      addToDoNext(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      return { nodeId: f.items.refreshVarnish };
    }],
    // Refused because it is done: it is not on the list.
    not: [(f) => {
      markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
      return { nodeId: f.items.refreshVarnish };
    }],
  },
  removeFromDoNext: {
    code: 'not_listed',
    so: [(f) => ({ nodeId: f.items.refreshVarnish })],
    not: [(f) => {
      addListEntry(f.db, f.ctx, { listId: DO_NEXT_LIST_ID, nodeId: f.items.refreshVarnish });
      return { nodeId: f.items.refreshVarnish };
    }],
  },
  addLink: {
    code: 'duplicate',
    so: [
      (f) => {
        const link = { fromNode: f.items.refreshVarnish, toKind: 'url' as const, toRef: 'https://shop.example.test', label: 'The shop' };
        addLink(f.db, f.ctx, link);
        return link;
      },
      // No label typed, whatever label it has. Both ends are looked up after merges.
      (f) => {
        addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'node', toRef: f.items.plumber, label: 'Same day' });
        mergeNodes(f.db, f.ctx, { loserId: f.items.watering, survivorId: f.items.plumber });
        return { fromNode: f.items.refreshVarnish, toKind: 'node', toRef: f.items.watering };
      },
    ],
    not: [
      (f) => {
        addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://shop.example.test', label: 'The shop' });
        return { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://shop.example.test', label: 'Their prices' };
      },
      (f) => ({ fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://shop.example.test' }),
    ],
  },
  linkRelated: {
    code: 'duplicate',
    so: [(f) => {
      linkRelated(f.db, f.ctx, { nodeId: f.items.refreshVarnish, otherId: f.items.fenderRopes, label: 'one trip' });
      return { nodeId: f.items.fenderRopes, otherId: f.items.refreshVarnish, label: 'one trip' };
    }],
    not: [
      // Linked one way only: the way back is lost.
      (f) => {
        addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'node', toRef: f.items.fenderRopes });
        return { nodeId: f.items.refreshVarnish, otherId: f.items.fenderRopes };
      },
      (f) => {
        linkRelated(f.db, f.ctx, { nodeId: f.items.refreshVarnish, otherId: f.items.fenderRopes, label: 'one trip' });
        return { nodeId: f.items.refreshVarnish, otherId: f.items.fenderRopes, label: 'same shop' };
      },
    ],
  },
  removeLink: {
    code: 'not_found',
    so: [(f) => {
      const linkId = addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://shop.example.test' }).id;
      removeLink(f.db, f.ctx, { linkId });
      return { linkId };
    }],
    not: [(f) => ({ linkId: addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://shop.example.test' }).id })],
  },
  addAttachment: 'never',
  startBatch: 'never',
  undoBatch: {
    code: 'already_undone',
    so: [
      (f) => {
        const batchId = startBatch(f.db, 'user', 'Tidy up', f.ctx.now).id;
        renameNode(f.db, { ...f.ctx, batchId }, { nodeId: f.items.refreshVarnish, title: 'Full service' });
        undoBatch(f.db, f.ctx, batchId);
        return { batchId };
      },
      () => ({ batchId: UNKNOWN_ID }),
    ],
    not: [(f) => ({ batchId: startBatch(f.db, 'user', 'Tidy up', f.ctx.now).id })],
  },
  undoOperation: {
    code: 'undo_conflict',
    so: [
      // Undone on the other device, for each kind of change: an edit, a creation, a removal, a capture, a filing.
      (f) => {
        const opId = ulid();
        renameNode(f.db, { ...f.ctx, opId }, { nodeId: f.items.refreshVarnish, title: 'Full service' });
        undoOperation(f.db, f.ctx, opId);
        return { opId };
      },
      (f) => {
        const opId = ulid();
        createItem(f.db, { ...f.ctx, opId }, { topicId: f.topics.boatUpkeep, title: 'Sand the oars' });
        undoOperation(f.db, f.ctx, opId);
        return { opId };
      },
      (f) => {
        const opId = ulid();
        const linkId = addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://shop.example.test' }).id;
        removeLink(f.db, { ...f.ctx, opId }, { linkId });
        undoOperation(f.db, f.ctx, opId);
        return { opId };
      },
      (f) => {
        const opId = ulid();
        captureThought(f.db, { ...f.ctx, opId }, { text: 'call the boatyard', matchLimit: 0 });
        undoOperation(f.db, f.ctx, opId);
        return { opId };
      },
      (f) => {
        const opId = ulid();
        resolveAsNew(f.db, { ...f.ctx, opId }, { thoughtId: thoughtIn(f), as: { kind: 'item', topicId: f.topics.boatUpkeep } });
        undoOperation(f.db, f.ctx, opId);
        return { opId };
      },
      // Never applied by the server: there is nothing to take back.
      () => ({ opId: UNKNOWN_ID }),
    ],
    not: [
      (f) => {
        const opId = ulid();
        renameNode(f.db, { ...f.ctx, opId }, { nodeId: f.items.refreshVarnish, title: 'Full service' });
        return { opId };
      },
      // Renamed again since: what the undo would have brought back is not there.
      (f) => {
        const opId = ulid();
        renameNode(f.db, { ...f.ctx, opId }, { nodeId: f.items.refreshVarnish, title: 'Full service' });
        renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'Varnish and brush' });
        return { opId };
      },
      (f) => {
        const opId = ulid();
        createItem(f.db, { ...f.ctx, opId }, { topicId: f.topics.boatUpkeep, title: 'Sand the oars' });
        return { opId };
      },
      (f) => {
        const opId = ulid();
        const linkId = addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://shop.example.test' }).id;
        removeLink(f.db, { ...f.ctx, opId }, { linkId });
        return { opId };
      },
      // Undone, then its thing removed for good: what the undo brought back is not there.
      (f) => {
        const opId = ulid();
        renameNode(f.db, { ...f.ctx, opId }, { nodeId: f.items.refreshVarnish, title: 'Full service' });
        undoOperation(f.db, f.ctx, opId);
        removed(f, f.items.refreshVarnish);
        return { opId };
      },
    ],
  },
  setSetting: {
    code: 'invalid_input',
    so: [
      (f) => {
        setSetting(f.db, f.ctx, { key: 'do_next_limit', value: 7 });
        return { key: 'do_next_limit', value: 7 };
      },
      () => ({ key: 'timeline_opens', value: null }),
    ],
    not: [(f) => {
      setSetting(f.db, f.ctx, { key: 'do_next_limit', value: 7 });
      return { key: 'do_next_limit', value: 6 };
    }],
  },
  addAlias: {
    code: 'duplicate',
    so: [(f) => {
      addAlias(f.db, f.ctx, { term: 'oc', expansion: 'varnish refresh' });
      return { term: 'oc', expansion: 'varnish refresh' };
    }],
    not: [() => ({ term: 'oc', expansion: 'varnish refresh' })],
  },
  removeAlias: {
    code: 'not_found',
    so: [(f) => {
      removeAlias(f.db, f.ctx, { term: 'mn', expansion: 'marionette' });
      return { term: 'mn', expansion: 'marionette' };
    }],
    not: [() => ({ term: 'mn', expansion: 'marionette' })],
  },
};

function asked(name: OperationName, code: string, build: Build<OperationName>): boolean {
  const f = buildFixture();
  const input = build(f);
  // A case with an input the operation would not take proves nothing.
  expect(operations[name].input.safeParse(input).success, `${name}: the input is well formed`).toBe(true);
  return alreadyAsAsked(f.db, { ctx: f.ctx, name, input, code });
}

describe('what a dropped operation asked for, and whether it is so', () => {
  test('every operation in the registry has a decision, and a case here that says the same', () => {
    expect(Object.keys(asAskedOf).sort()).toEqual([...operationNames].sort());
    expect(Object.keys(CASES).sort()).toEqual([...operationNames].sort());
    for (const name of operationNames) {
      const entry = asAskedOf[name];
      const never = typeof entry === 'object';
      expect(CASES[name] === 'never', name).toBe(never);
      if (never) expect(entry.never.length, `${name} says why`).toBeGreaterThan(20);
      // What the server itself may call already done is never left out here, and nothing leans on a rule that is not there.
      if (hasAlreadyRule(name)) expect(never, name).toBe(false);
      if (entry === 'policy') expect(hasAlreadyRule(name), name).toBe(true);
    }
  });

  for (const name of operationNames) {
    const decided = CASES[name] as Case<OperationName> | 'never';
    test(name, () => {
      if (decided === 'never') {
        expect(alreadyAsAsked(buildFixture().db, { ctx: { actor: 'user' }, name, input: {}, code: 'not_found' })).toBe(false);
        return;
      }
      expect(decided.so.length).toBeGreaterThan(0);
      expect(decided.not.length).toBeGreaterThan(0);
      decided.so.forEach((build, i) => expect(asked(name, decided.code, build), `${name}: as asked, case ${i}`).toBe(true));
      decided.not.forEach((build, i) => expect(asked(name, decided.code, build), `${name}: lost, case ${i}`).toBe(false));
    });
  }

  test('a name or an input that is not known is never as asked', () => {
    const f = buildFixture();
    expect(alreadyAsAsked(f.db, { ctx: f.ctx, name: 'noSuchThing', input: {}, code: 'not_found' })).toBe(false);
    expect(alreadyAsAsked(f.db, { ctx: f.ctx, name: 'renameNode', input: { nodeId: 7 }, code: 'not_found' })).toBe(false);
  });
});
