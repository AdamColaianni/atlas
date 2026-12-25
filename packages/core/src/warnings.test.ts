import { describe, expect, test } from 'vitest';
import { doAgain } from './capture.js';
import { markDone } from './doing.js';
import { buildFixture } from './fixtures.js';
import { setSetting } from './settings.js';
import { archiveNode, changeItemType, createItem, createTopic, editNode } from './tree.js';
import { getWarnings } from './warnings.js';

describe('structure warnings', () => {
  test('topics with exactly one current item', () => {
    const f = buildFixture();
    const titles = (): string[] => getWarnings(f.db).singleItemTopics.map((entry) => entry.topic.title);
    expect(titles()).toEqual(['Upkeep', 'Chandlery', 'Untried recipes', 'Stagecraft', 'Folding stage build', 'Performances']);
    expect(getWarnings(f.db).singleItemTopics[0]?.item.title).toBe('Varnish refresh');

    createItem(f.db, f.ctx, { topicId: f.topics.boatChandlery, title: 'Seat cushions' });
    archiveNode(f.db, f.ctx, { nodeId: f.items.plumber });
    createTopic(f.db, f.ctx, { areaId: f.areas.boat, title: 'Empty topic' });
    expect(titles()).toEqual(['Upkeep', 'Untried recipes', 'Around the house', 'Stagecraft', 'Folding stage build', 'Performances']);
  });

  test('areas with more topics than the setting allows', () => {
    const f = buildFixture();
    expect(getWarnings(f.db)).toMatchObject({ topicWarningThreshold: 10, crowdedAreas: [] });
    setSetting(f.db, f.ctx, { key: 'topic_warning_threshold', value: 2 });
    const crowded = getWarnings(f.db).crowdedAreas;
    expect(crowded.map((entry) => [entry.area.title, entry.topics])).toEqual([['Puppet theater', 4]]);
    archiveNode(f.db, f.ctx, { nodeId: f.topics.stagecraft });
    archiveNode(f.db, f.ctx, { nodeId: f.topics.performances });
    expect(getWarnings(f.db).crowdedAreas).toEqual([]);
  });

  test('something done again three times is offered as a routine', () => {
    const f = buildFixture();
    const occurrences = [f.items.refreshVarnish];
    const again = (minutes: number): void => {
      const ctx = f.at(`2025-07-19T15:${String(minutes).padStart(2, '0')}:00.000Z`);
      const current = occurrences.at(-1) ?? '';
      markDone(f.db, ctx, { nodeId: current });
      occurrences.push(doAgain(f.db, ctx, { nodeId: current }).node.id);
    };
    again(1);
    again(2);
    expect(getWarnings(f.db).routineCandidates).toEqual([]);
    again(3);
    const [candidate] = getWarnings(f.db).routineCandidates;
    expect(candidate).toMatchObject({ timesDoneAgain: 3, occurrences, node: { id: occurrences.at(-1), status: 'open' } });

    changeItemType(f.db, f.ctx, { itemId: occurrences.at(-1) ?? '', itemType: 'routine' });
    expect(getWarnings(f.db).routineCandidates).toEqual([]);
  });

  test('an agent is not warned about what it may not read', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
    const titles = getWarnings(f.db, { viewer: 'agent' }).singleItemTopics.map((entry) => entry.topic.title);
    expect(titles).toEqual(['Untried recipes', 'Stagecraft', 'Folding stage build', 'Performances']);
  });

  test('counts leave out what the agent may not read', () => {
    const f = buildFixture();
    // A second item in "Chandlery", hidden from agents: to an agent the topic still holds one item.
    const hidden = createItem(f.db, f.ctx, { topicId: f.topics.boatChandlery, title: 'Deck covers', privacy: 'none' });
    expect(getWarnings(f.db).singleItemTopics.map((entry) => entry.topic.title)).not.toContain('Chandlery');
    expect(getWarnings(f.db, { viewer: 'agent' }).singleItemTopics.map((entry) => entry.topic.title)).toContain('Chandlery');
    expect(hidden.effectivePrivacy).toBe('none');

    setSetting(f.db, f.ctx, { key: 'topic_warning_threshold', value: 3 });
    expect(getWarnings(f.db).crowdedAreas.map((entry) => entry.area.title)).toEqual(['Puppet theater']);
    editNode(f.db, f.ctx, { nodeId: f.topics.stagecraft, privacy: 'none' });
    expect(getWarnings(f.db, { viewer: 'agent' }).crowdedAreas).toEqual([]);
  });
});
