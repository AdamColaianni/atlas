import type { OperationInput, OperationName, OperationResult } from '@atlas/core';

/**
 * A small made-up dataset, built through the same operations the screens
 * run: a person with a garden, a bike, and a choir. Nothing here is real.
 * The development host seeds an offline copy with it, and the tests use it.
 *
 * It imports nothing that runs: the caller passes `run`, so the seed works
 * on a sync engine, and on anything else that runs registry operations.
 */

export type SeedRun = <N extends OperationName>(name: N, input: OperationInput<N>) => OperationResult<N>;

export interface SeedIds {
  readonly areas: Record<'garden' | 'bike' | 'choir' | 'recipes' | 'oldFlat', string>;
  readonly topics: Record<'planting' | 'tools' | 'toBuy' | 'maintenance' | 'rides' | 'people' | 'schedule' | 'bread' | 'movingOut', string>;
  readonly items: Record<
    | 'tomatoSeeds'
    | 'raisedBed'
    | 'compost'
    | 'hoseSplitter'
    | 'shears'
    | 'mowerBlade'
    | 'rearTire'
    | 'oilChain'
    | 'brake'
    | 'frontWheel'
    | 'riverLoop'
    | 'charityRide'
    | 'trainForRide'
    | 'innerTube'
    | 'maria'
    | 'concert'
    | 'loaf'
    | 'ryeNote'
    | 'seedCatalog'
    | 'mulchPlan'
    | 'returnKeys',
    string
  >;
  readonly steps: Record<'cutBoards' | 'screwFrame' | 'fillSoil', string>;
  readonly periods: Record<'spring' | 'summer', string>;
  readonly lists: Record<'errands' | 'waiting', string>;
  readonly thoughts: Record<'seedsAgain' | 'askMaria' | 'bikeBell', string>;
}

function addDays(date: string, days: number): string {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

/** `today` is `YYYY-MM-DD`; every date in the data is counted from it. */
export function seed(run: SeedRun, today: string): SeedIds {
  const area = (title: string, areaKind: 'role' | 'asset' | 'area' | 'reference', areaState: 'current' | 'reference' = 'current', body?: string): string =>
    run('createArea', { title, areaKind, areaState, ...(body !== undefined ? { body } : {}) }).id;
  const topic = (areaId: string, title: string, extra: Partial<OperationInput<'createTopic'>> = {}): string =>
    run('createTopic', { areaId, title, ...extra }).id;
  const item = (topicId: string, title: string, extra: Partial<OperationInput<'createItem'>> = {}): string =>
    run('createItem', { topicId, title, ...extra }).id;

  const areas = {
    garden: area('Garden', 'area', 'current', 'The back yard beds and what grows in them.'),
    bike: area('Bike', 'asset', 'current', 'The blue commuter bike.'),
    choir: area('Community choir', 'role'),
    recipes: area('Recipes', 'reference', 'reference', 'Things worth cooking again.'),
    oldFlat: area('Old flat', 'area'),
  };

  const periods = {
    spring: run('createPeriod', { title: 'Spring 2027', startDate: addDays(today, -20), endDate: addDays(today, 60) }).id,
    summer: run('createPeriod', { title: 'Summer 2027', startDate: addDays(today, 61), endDate: addDays(today, 150) }).id,
  };

  const topics = {
    planting: topic(areas.garden, 'Spring planting', { isProject: true, body: 'Everything that has to be in the ground before the last frost.' }),
    tools: topic(areas.garden, 'Tools', { defaultType: 'fact' }),
    toBuy: topic(areas.garden, 'To buy', { defaultType: 'task' }),
    maintenance: topic(areas.bike, 'Maintenance', { defaultType: 'task' }),
    rides: topic(areas.bike, 'Rides'),
    people: topic(areas.choir, 'People', { defaultType: 'person' }),
    schedule: topic(areas.choir, 'Schedule', { defaultType: 'date' }),
    bread: topic(areas.recipes, 'Bread'),
    movingOut: topic(areas.oldFlat, 'Moving out'),
  };
  run('setWindow', { nodeId: topics.planting, window: { kind: 'period', periodId: periods.spring } });

  const items = {
    tomatoSeeds: item(topics.planting, 'Start tomato seeds indoors'),
    raisedBed: item(topics.planting, 'Build the raised bed'),
    compost: item(topics.planting, 'Order compost'),
    hoseSplitter: item(topics.toBuy, 'Buy a hose splitter'),
    shears: item(topics.tools, 'Pruning shears are in the shed drawer'),
    mowerBlade: item(topics.tools, 'Sharpen the mower blade', { itemType: 'task' }),
    rearTire: item(topics.maintenance, 'Replace the rear tire'),
    oilChain: item(topics.maintenance, 'Oil the chain', { itemType: 'routine' }),
    brake: item(topics.maintenance, 'Fix the squeaky brake'),
    frontWheel: item(topics.maintenance, 'True the front wheel'),
    riverLoop: item(topics.rides, 'River loop with Ines', { itemType: 'idea' }),
    charityRide: item(topics.rides, 'Charity ride', { itemType: 'date', fields: { date: addDays(today, 30) } }),
    trainForRide: item(topics.rides, 'Train for the charity ride', { itemType: 'task' }),
    innerTube: item(topics.maintenance, 'Patch the inner tube'),
    maria: item(topics.people, 'Maria (alto section lead)', { fields: { knownFrom: 'choir' } }),
    concert: item(topics.schedule, 'Spring concert', { fields: { date: addDays(today, 45) } }),
    loaf: item(topics.bread, 'No-knead loaf', { itemType: 'link', fields: { url: 'https://example.com/no-knead-loaf' } }),
    ryeNote: item(topics.bread, '"More caraway than you think" (the rye note)', { itemType: 'keepsake' }),
    seedCatalog: item(topics.toBuy, 'Old seed catalog order'),
    mulchPlan: item(topics.planting, 'Winter mulch plan'),
    returnKeys: item(topics.movingOut, 'Return the spare keys'),
  };

  const steps = {
    cutBoards: run('addStep', { itemId: items.raisedBed, title: 'Cut the boards to length' }).id,
    screwFrame: run('addStep', { itemId: items.raisedBed, title: 'Screw the frame together' }).id,
    fillSoil: run('addStep', { itemId: items.raisedBed, title: 'Fill with soil' }).id,
  };
  run('tickStep', { stepId: steps.cutBoards, done: true });

  // Time: one of each kind of window, a slipped one, and a deadline.
  run('setWindow', { nodeId: items.raisedBed, window: { kind: 'week', start: addDays(today, -2) } });
  run('setWindow', { nodeId: items.hoseSplitter, window: { kind: 'day', date: addDays(today, -5) } });
  run('setWindow', { nodeId: items.rearTire, window: { kind: 'month', month: today.slice(0, 7) } });
  run('setDeadline', { nodeId: items.rearTire, deadline: addDays(today, 6) });
  run('setWindow', { nodeId: items.frontWheel, window: { kind: 'someday' } });
  run('setWindow', { nodeId: items.trainForRide, window: { kind: 'relative', nodeId: items.charityRide, days: 21 } });
  run('setWaiting', { nodeId: items.brake, waitingOn: 'the shop to call back' });
  run('logRoutine', { itemId: items.oilChain });
  run('markDone', { nodeId: items.compost });
  run('markDone', { nodeId: items.innerTube });
  run('linkRelated', { nodeId: items.rearTire, otherId: items.charityRide });
  run('addLink', { fromNode: items.maria, toKind: 'url', toRef: 'https://example.com/choir-roster', label: 'roster' });

  // Thoughts that came back: the repeat count is the trace they leave.
  const repeat = (nodeId: string, text: string, times: number): void => {
    for (let i = 0; i < times; i++) {
      const { thought } = run('captureThought', { text });
      run('resolveAsSame', { thoughtId: thought.id, nodeId });
    }
  };
  repeat(items.hoseSplitter, 'hose splitter', 4);
  repeat(items.mowerBlade, 'sharpen mower blade', 3);

  run('addToDoNext', { nodeId: items.raisedBed });
  run('addToDoNext', { nodeId: items.rearTire });

  const lists = {
    errands: run('createList', { title: 'Weekend errands', nodeIds: [items.hoseSplitter, items.rearTire] }).id,
    waiting: run('createList', { title: 'Everything waiting', kind: 'rule', rule: { status: 'waiting' } }).id,
  };

  run('trashNode', { nodeId: items.seedCatalog });
  run('archiveNode', { nodeId: items.mulchPlan });
  run('archiveNode', { nodeId: areas.oldFlat });
  run('addAlias', { term: 'lbs', expansion: 'local bike shop' });

  const thoughts = {
    seedsAgain: run('captureThought', { text: 'start the tomato seeds indoors' }).thought.id,
    askMaria: run('captureThought', { text: 'ask Maria about the concert folders' }).thought.id,
    bikeBell: run('captureThought', { text: 'new bell for the bike' }).thought.id,
  };

  return { areas, topics, items, steps, periods, lists, thoughts };
}
