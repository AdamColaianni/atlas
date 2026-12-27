import { describe, expect, test } from 'vitest';
import { latestEventSeq } from './events.js';
import { buildFixture, ruleCode, type Fixture } from './fixtures.js';
import { getNode, getTimeline, listByType, search, timelineFlags } from './queries.js';
import { setSetting } from './settings.js';
import { archiveNode, changeItemType, createItem, demoteTopic, editNode, promoteItem, trashNode } from './tree.js';

const NOW = { now: new Date('2025-07-19T15:00:00.000Z') };

function person(f: Fixture, birthday: string): string {
  return createItem(f.db, f.ctx, { topicId: f.topics.houseJobs, title: 'Pim', itemType: 'person', fields: { birthday } }).id;
}

function days(f: Fixture, id: string, from: string, to: string, options: Parameters<typeof timelineFlags>[2] = NOW): string[] {
  const flags = timelineFlags(f.db, { from, to }, options).filter((flag) => flag.nodeId === id);
  expect(getTimeline(f.db, { from, to }, options).flags.filter((flag) => flag.nodeId === id)).toEqual(flags);
  return flags.map((flag) => flag.date);
}

describe('dates that come round every year', () => {
  test('a birthday is on its month and day in each year of a range, one before the year stored too', () => {
    const f = buildFixture();
    const id = person(f, '1990-04-02');
    expect(days(f, id, '2025-01-01', '2028-12-31')).toEqual(['2025-04-02', '2026-04-02', '2027-04-02', '2028-04-02']);
    expect(days(f, id, '1989-01-01', '1989-12-31')).toEqual(['1989-04-02']);
    expect(days(f, id, '2025-04-02', '2025-04-02')).toEqual(['2025-04-02']);
    expect(days(f, id, '2025-04-03', '2026-04-01')).toEqual([]);
    expect(timelineFlags(f.db, { from: '2026-04-01', to: '2026-04-30' }, NOW)).toEqual([
      { kind: 'date', date: '2026-04-02', repeats: 'yearly', itemType: 'person', nodeId: id, title: 'Pim', address: 'House › Around the house › Pim', private: false },
    ]);
  });

  test('a date item repeats from its stored date on, and only once it is asked to', () => {
    const f = buildFixture();
    const id = f.items.lampfest;
    const wide = ['2023-01-01', '2027-12-31'] as const;
    expect(days(f, id, ...wide)).toEqual(['2025-09-20']);
    expect(getNode(f.db, id, NOW).node.dated).toEqual({ date: '2025-09-20', repeats: null, next: '2025-09-20' });
    editNode(f.db, f.ctx, { nodeId: id, fields: { repeats: 'yearly' } });
    expect(days(f, id, ...wide)).toEqual(['2025-09-20', '2026-09-20', '2027-09-20']);
    editNode(f.db, f.ctx, { nodeId: id, fields: { repeats: null } });
    expect(days(f, id, ...wide)).toEqual(['2025-09-20']);
    expect(getNode(f.db, id, { now: new Date('2026-01-01T12:00:00.000Z') }).node.dated).toEqual({ date: '2025-09-20', repeats: null, next: null });
  });

  test('February 29 is February 28 in a year without one', () => {
    const f = buildFixture();
    const id = person(f, '1992-02-29');
    expect(days(f, id, '2025-01-01', '2028-12-31')).toEqual(['2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29']);
    expect(days(f, id, '2028-02-28', '2028-02-28')).toEqual([]);
    expect(getNode(f.db, id, { now: new Date('2027-03-01T12:00:00.000Z') }).node.dated?.next).toBe('2028-02-29');
  });

  test('a range that crosses new year takes in both sides of it', () => {
    const f = buildFixture();
    const [december, january] = [person(f, '1980-12-30'), person(f, '1985-01-02')];
    const flags = timelineFlags(f.db, { from: '2026-12-20', to: '2027-01-10' }, NOW);
    expect(flags.map((flag) => [flag.nodeId, flag.date])).toEqual([[december, '2026-12-30'], [january, '2027-01-02']]);
    expect(getNode(f.db, january, { now: new Date('2026-12-31T12:00:00.000Z') }).node.dated?.next).toBe('2027-01-02');
  });

  test('a range with no real end gives each once from today on, and still one that begins later', () => {
    const f = buildFixture();
    const id = person(f, '1990-07-19');
    expect(days(f, id, '2025-05-01', '9999-12-31')).toEqual(['2025-07-19']);
    expect(days(f, id, '2025-07-20', '9999-12-31')).toEqual(['2026-07-19']);
    editNode(f.db, f.ctx, { nodeId: f.items.lampfest, fields: { date: '2030-09-20', repeats: 'yearly' } });
    expect(days(f, f.items.lampfest, '2025-05-01', '9999-12-31')).toEqual(['2030-09-20']);
    // The last year there is does not stop a read.
    editNode(f.db, f.ctx, { nodeId: f.items.lampfest, fields: { date: '9999-12-31' } });
    expect(getNode(f.db, f.items.lampfest, NOW).node.dated?.next).toBe('9999-12-31');
    expect(days(f, f.items.lampfest, '9999-01-01', '9999-12-31')).toEqual(['9999-12-31']);
  });

  test('the next one is counted from today in the time zone of the settings', () => {
    const f = buildFixture();
    const id = person(f, '1990-07-19');
    // July 20 in UTC, and still the evening of July 19 there.
    const late = { now: new Date('2025-07-20T01:30:00.000Z') };
    expect(getNode(f.db, id, late).node.dated?.next).toBe('2026-07-19');
    setSetting(f.db, f.ctx, { key: 'timezone', value: 'America/Sao_Paulo' });
    expect(getNode(f.db, id, late).node.dated?.next).toBe('2025-07-19');
  });

  test('an agent never sees one that is private, and archived and trashed ones are left out for everyone', () => {
    const f = buildFixture();
    const id = person(f, '1990-04-02');
    const agent = { ...NOW, viewer: 'agent' as const };
    const range = ['2025-01-01', '2027-12-31'] as const;
    expect(days(f, id, ...range, agent)).toHaveLength(3);
    editNode(f.db, f.ctx, { nodeId: id, privacy: 'none' });
    expect(days(f, id, ...range, agent)).toEqual([]);
    const seen = JSON.stringify([timelineFlags(f.db, { from: range[0], to: range[1] }, agent), listByType(f.db, { itemType: 'person' }, agent), search(f.db, { query: 'Pim' }, agent)]);
    expect(seen).not.toContain(id);
    expect(seen).not.toContain('-04-02');
    expect(days(f, id, ...range)).toHaveLength(3);
    // The owner is told that it is private.
    const flags = getTimeline(f.db, { from: range[0], to: range[1] }, NOW).flags;
    expect(flags.filter((flag) => flag.private).map((flag) => flag.nodeId)).toEqual([id, id, id]);
    archiveNode(f.db, f.ctx, { nodeId: id });
    expect(days(f, id, ...range)).toEqual([]);
    editNode(f.db, f.ctx, { nodeId: f.items.lampfest, fields: { repeats: 'yearly' } });
    trashNode(f.db, f.ctx, { nodeId: f.items.lampfest });
    expect(days(f, f.items.lampfest, ...range)).toEqual([]);
  });

  test('reading writes nothing: the stored date stays', () => {
    const f = buildFixture();
    const id = person(f, '1990-04-02');
    editNode(f.db, f.ctx, { nodeId: f.items.lampfest, fields: { repeats: 'yearly' } });
    const seq = latestEventSeq(f.db);
    const later = { now: new Date('2031-01-01T12:00:00.000Z') };
    days(f, id, '2025-01-01', '2035-12-31', later);
    expect(getNode(f.db, id, later).node).toMatchObject({ fields: { birthday: '1990-04-02' }, dated: { date: '1990-04-02', next: '2031-04-02' } });
    expect(getNode(f.db, f.items.lampfest, later).node).toMatchObject({ fields: { date: '2025-09-20', repeats: 'yearly' }, dated: { date: '2025-09-20', next: '2031-09-20' } });
    expect(latestEventSeq(f.db)).toBe(seq);
  });

  test('a date item takes only a day that exists, however the field is sent, also while it is a topic', () => {
    const f = buildFixture();
    const id = f.items.lampfest;
    const topicId = f.topics.performances;
    for (const date of ['soon-ish', '2027-02-31', '', 20270228]) {
      expect(ruleCode(() => editNode(f.db, f.ctx, { nodeId: id, fields: { date } }))).toBe('invalid_input');
      expect(ruleCode(() => createItem(f.db, f.ctx, { topicId, title: 'Fair', itemType: 'date', fields: { date } }))).toBe('invalid_input');
      expect(ruleCode(() => changeItemType(f.db, f.ctx, { itemId: f.items.plumber, itemType: 'date', fields: { date } }))).toBe('invalid_input');
    }
    expect(getNode(f.db, id, NOW).node.fields).toEqual({ date: '2025-09-20' });
    // Of anything else it is a field like any other.
    expect(editNode(f.db, f.ctx, { nodeId: f.items.plumber, fields: { date: 'in June' } }).fields).toMatchObject({ date: 'in June' });
    promoteItem(f.db, f.ctx, { itemId: id });
    expect(ruleCode(() => editNode(f.db, f.ctx, { nodeId: id, fields: { date: 'soon-ish' } }))).toBe('invalid_input');
    expect(editNode(f.db, f.ctx, { nodeId: id, fields: { date: null } }).fields).not.toHaveProperty('date');
  });

  test('only "yearly" is taken, however the field is sent, also while a date item is a topic', () => {
    const f = buildFixture();
    const id = f.items.lampfest;
    const topicId = f.topics.performances;
    expect(ruleCode(() => editNode(f.db, f.ctx, { nodeId: id, fields: { repeats: 'monthly' } }))).toBe('invalid_input');
    expect(ruleCode(() => createItem(f.db, f.ctx, { topicId, title: 'Fair', fields: { date: '2025-09-20', repeats: true } }))).toBe('invalid_input');
    expect(ruleCode(() => changeItemType(f.db, f.ctx, { itemId: f.items.plumber, itemType: 'date', fields: { repeats: 'often' } }))).toBe('invalid_input');
    expect(getNode(f.db, id, NOW).node.fields).toEqual({ date: '2025-09-20' });
    expect(ruleCode(() => editNode(f.db, f.ctx, { nodeId: f.items.plumber, fields: { repeats: 'often' } }))).toBe('invalid_input');
    promoteItem(f.db, f.ctx, { itemId: id });
    expect(ruleCode(() => editNode(f.db, f.ctx, { nodeId: id, fields: { repeats: 'weekly' } }))).toBe('invalid_input');
    editNode(f.db, f.ctx, { nodeId: id, fields: { repeats: 'yearly' } });
    expect(demoteTopic(f.db, f.ctx, { topicId: id, intoTopicId: topicId })).toMatchObject({ itemType: 'date', dated: { repeats: 'yearly' } });
  });
});
