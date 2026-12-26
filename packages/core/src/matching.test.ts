import { describe, expect, test } from 'vitest';
import { addAlias } from './aliases.js';
import { captureThought, resolveAsSame } from './capture.js';
import { markDone } from './doing.js';
import { buildFixture, buildHiddenWorld, FIXTURE_TODAY, UNKNOWN_ID } from './fixtures.js';
import {
  INBOX_MATCHES_LIMIT,
  MATCH_TEXT_LIMIT,
  MATCH_TYPO_WORDS,
  editDistance,
  findInboxMatches,
  findMatches,
  matchText,
  scoreMatch,
  tokenize,
  withinOneEdit,
  type AliasTable,
} from './matching.js';
import { listInbox } from './queries.js';
import { archiveNode, createItem, editNode, mergeNodes, trashNode } from './tree.js';

const noAliases: AliasTable = new Map();
const candidate = (title: string, context = '', extra: { isTask?: boolean; repeatCount?: number } = {}) => ({
  titleTokens: tokenize(title),
  contextTokens: tokenize(context),
  isTask: extra.isTask ?? false,
  repeatCount: extra.repeatCount ?? 0,
});

describe('tokenize', () => {
  test('lowercases, drops punctuation and filler words, trims simple endings', () => {
    expect(tokenize('Mend the Marionettes for Lampfest!')).toEqual(['mend', 'marionette', 'lampfest']);
    expect(tokenize('Reading & studying')).toEqual(['read', 'study']);
    expect(tokenize('fixed bugs')).toEqual(['fix', 'bugs']);
  });

  test('keeps hyphens and dollar signs, and short words whole', () => {
    expect(tokenize('two-tone costs $50')).toEqual(['two-tone', 'cost', '$50']);
    expect(tokenize('the of and')).toEqual([]);
  });
});

describe('editDistance', () => {
  test('counts single edits and gives up on very different lengths', () => {
    expect(editDistance('marionette', 'marionette')).toBe(0);
    expect(editDistance('marionett', 'marionette')).toBe(1);
    expect(editDistance('marionitte', 'marionette')).toBe(1);
    expect(editDistance('pepper', 'copper')).toBe(2);
    expect(editDistance('end', 'marionette')).toBe(9);
  });
});

describe('scoreMatch', () => {
  test('same wording wins outright', () => {
    expect(scoreMatch(tokenize('the varnish refresh'), candidate('Varnish refresh'), noAliases)).toEqual({ score: 3, reason: 'same wording' });
  });

  test('shared words, with a bonus for tasks and for repeats', () => {
    const plain = scoreMatch(tokenize('marionette mend'), candidate('Mend the marionette for Lampfest'), noAliases);
    const task = scoreMatch(tokenize('marionette mend'), candidate('Mend the marionette for Lampfest', '', { isTask: true, repeatCount: 4 }), noAliases);
    expect(plain).toEqual({ score: 1, reason: 'shares words' });
    expect(task?.score).toBeCloseTo(1.32);
  });

  test('a word found only in the address counts half, and alone is not enough', () => {
    expect(scoreMatch(tokenize('boat'), candidate('Varnish refresh', 'Boat › Upkeep'), noAliases)).toBeNull();
    expect(scoreMatch(tokenize('boat varnish'), candidate('Varnish refresh', 'Boat › Upkeep'), noAliases)?.score).toBe(0.75);
  });

  test('close spelling needs five letters on both sides', () => {
    expect(scoreMatch(tokenize('marionett'), candidate('Mend the marionette'), noAliases)?.reason).toBe('close spelling');
    expect(scoreMatch(tokenize('oers'), candidate('Sand the oars'), noAliases)).toBeNull();
  });

  test('shorthand expands through the alias table and outranks close spelling as the reason', () => {
    const aliases: AliasTable = new Map([['sw', [['sea', 'witch']]]]);
    expect(scoreMatch(tokenize('sw'), candidate('Read the Sea Witch cue list'), aliases)).toEqual({ score: 1, reason: 'shorthand' });
    expect(scoreMatch(tokenize('sw'), candidate('Read the Witch book'), aliases)).toBeNull();
  });

  test('too little overlap is no match, and very long titles are marked down', () => {
    expect(scoreMatch(tokenize('book flights home soon'), candidate('Book the plumber'), noAliases)).toBeNull();
    const long = candidate('one two three four five six seven eight nine ten eleven twelve thirteen varnish');
    expect(scoreMatch(tokenize('varnish'), long, noAliases)?.score).toBeCloseTo(0.85);
  });
});

describe('findMatches', () => {
  test('finds the same wording and gives the address', () => {
    const f = buildFixture();
    const [best] = findMatches(f.db, { text: 'varnish refresh' });
    expect(best).toMatchObject({ reason: 'same wording', address: 'Boat › Upkeep', done: false, archived: false, origin: 'local' });
    expect(best?.node.id).toBe(f.items.refreshVarnish);
  });

  test('finds shared words, close spelling, and shorthand, each with its reason', () => {
    const f = buildFixture();
    const reasonFor = (text: string): [string | undefined, string | undefined] => {
      const [best] = findMatches(f.db, { text });
      return [best?.node.title, best?.reason];
    };
    expect(reasonFor('marionette mending')).toEqual(['Mend the marionette for Lampfest', 'shares words']);
    expect(reasonFor('mend the marionete')).toEqual(['Mend the marionette for Lampfest', 'close spelling']);
    expect(reasonFor('mn')).toEqual(['Mend the marionette for Lampfest', 'shorthand']);
    expect(reasonFor('sw')).toEqual(['Read the Sea Witch cue list', 'shorthand']);
  });

  test('an alias added later is used', () => {
    const f = buildFixture();
    expect(findMatches(f.db, { text: 'plb' })).toEqual([]);
    addAlias(f.db, f.ctx, { term: 'PLB', expansion: 'Plumber' });
    expect(findMatches(f.db, { text: 'plb' })[0]?.node.id).toBe(f.items.plumber);
  });

  test('a thought filed earlier with the same wording leads to its node', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'blocked drain' });
    resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.plumber });
    expect(findMatches(f.db, { text: 'Blocked drain!' })[0]).toMatchObject({ reason: 'same wording', address: 'House › Around the house' });
  });

  test('includes finished and archived nodes, flagged; leaves out trashed and merged ones', () => {
    const f = buildFixture();
    markDone(f.db, { ...f.ctx, now: new Date('2025-07-12T10:00:00Z') }, { nodeId: f.items.refreshVarnish });
    expect(findMatches(f.db, { text: 'varnish refresh' })[0]).toMatchObject({ done: true, doneAt: '2025-07-12T10:00:00.000Z' });

    archiveNode(f.db, f.ctx, { nodeId: f.topics.boatChandlery });
    expect(findMatches(f.db, { text: 'fender ropes' })[0]).toMatchObject({ archived: true, done: false });

    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    expect(findMatches(f.db, { text: 'book the plumber' })).toEqual([]);

    const dupe = createItem(f.db, f.ctx, { topicId: f.topics.workbench, title: 'Marionette mend' });
    mergeNodes(f.db, f.ctx, { loserId: dupe.id, survivorId: f.items.mendMarionette });
    expect(findMatches(f.db, { text: 'marionette mend' }).map((m) => m.node.id)).toEqual([f.items.mendMarionette]);
  });

  test('an open match is listed before a finished one with the same score', () => {
    const f = buildFixture();
    const again = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'Varnish refresh' });
    markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    expect(findMatches(f.db, { text: 'varnish refresh' }).map((m) => [m.node.id, m.done])).toEqual([
      [again.id, false],
      [f.items.refreshVarnish, true],
    ]);
  });

  test('takes candidates supplied from outside, such as matches by meaning', () => {
    const f = buildFixture();
    const matches = findMatches(f.db, {
      text: 'see the pipe doctor',
      extraCandidates: [{ nodeId: f.items.plumber }, { nodeId: UNKNOWN_ID }],
    });
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ reason: 'same meaning', origin: 'external', address: 'House › Around the house' });

    // A local match with a higher score is kept over the external one.
    const both = findMatches(f.db, { text: 'varnish refresh', extraCandidates: [{ nodeId: f.items.refreshVarnish, score: 2 }] });
    expect(both).toHaveLength(1);
    expect(both[0]).toMatchObject({ reason: 'same wording', origin: 'local' });
  });

  test('respects the limit, exclusions, and privacy', () => {
    const f = buildFixture();
    for (let i = 0; i < 6; i++) createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: `Varnish refresh ${i}` });
    expect(findMatches(f.db, { text: 'varnish refresh' })).toHaveLength(4);
    expect(findMatches(f.db, { text: 'varnish refresh', limit: 10 })).toHaveLength(7);
    expect(findMatches(f.db, { text: 'varnish refresh', excludeNodeIds: [f.items.refreshVarnish] })[0]?.reason).toBe('shares words');
    editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
    expect(findMatches(f.db, { text: 'varnish refresh' }, { viewer: 'agent' })).toEqual([]);
  });

  test('text with nothing to match on returns nothing', () => {
    const f = buildFixture();
    expect(findMatches(f.db, { text: 'the of and' })).toEqual([]);
    expect(findMatches(f.db, { text: '"" * ( ) :' })).toEqual([]);
  });
});

/**
 * Matching runs on the request path, so its work must not grow with the
 * length of the text: of a long text, and of each stored thought, only the
 * start is read. Nothing stored is cut.
 */
describe('the text the matcher reads is bounded', () => {
  /** The fixture with 30 stored thoughts of 100,000 characters each: a third filed under one item, a third under another, the rest in the Inbox. */
  function largeWorld() {
    let seed = 7;
    const random = (): number => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const syllables = 'ka lo mi re tu san vor del pim qua zet bro fen gul hix jad'.split(' ');
    const made = Array.from({ length: 2000 }, () =>
      Array.from({ length: 2 + Math.floor(random() * 3) }, () => syllables[Math.floor(random() * syllables.length)]).join(''),
    );
    const real = 'plumber varnish refresh fender ropes marionette lampfest walnut watering switch book mend the and for boat trip appointment schedule'.split(' ');
    const word = (): string => (random() < 0.15 ? real[Math.floor(random() * real.length)] : made[Math.floor(random() * random() * made.length)]) ?? '';
    const large = (chars: number): string => {
      let text = '';
      while (text.length < chars) text += word() + (random() < 0.08 ? '.\n' : ' ');
      return text.slice(0, chars);
    };
    const f = buildFixture();
    const texts: string[] = [];
    for (let i = 0; i < 30; i++) {
      const text = large(100_000);
      texts.push(text);
      const thought = captureThought(f.db, f.ctx, { text, matchLimit: 0 }).thought;
      if (i % 3 === 0) resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.plumber });
      if (i % 3 === 1) resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.walnutLoaf });
    }
    return { f, texts, large };
  }
  const shown = (matches: ReturnType<typeof findMatches>): unknown[] => matches.map((match) => [match.node.title, match.reason, Number(match.score.toFixed(4))]);

  test('a text within the limit is read whole, and a longer one up to its last whole word inside it', () => {
    const line = '  Book the plumber\n';
    expect(matchText(line)).toEqual({ read: 'Book the plumber', rest: '', cutInWord: false });
    const atLimit = 'varnish refresh '.repeat(200).slice(0, MATCH_TEXT_LIMIT);
    expect(matchText(atLimit)).toEqual({ read: atLimit.trimEnd(), rest: '', cutInWord: false });
    expect(tokenize(matchText(atLimit).read)).toEqual(tokenize(atLimit));
    const long = `${'word '.repeat(399)}wordy tail`;
    expect(long.length).toBeGreaterThan(MATCH_TEXT_LIMIT);
    expect(matchText(long)).toEqual({ read: `${'word '.repeat(399)}wordy`.slice(0, 2000), rest: ' tail', cutInWord: false });
    expect(matchText('x'.repeat(2500))).toEqual({ read: 'x'.repeat(MATCH_TEXT_LIMIT), rest: 'x'.repeat(500), cutInWord: true });
    // White space around a text does not make it long.
    expect(matchText(`\n\n${atLimit}${' '.repeat(5000)}`).rest).toBe('');
  });

  test('a 100,000-character capture against 30 stored thoughts of that size returns within 3 seconds, stores every character, and ordinary text matches as it does alone', { timeout: 120_000 }, () => {
    const { f, texts, large } = largeWorld();
    // The work does not depend on the length of either text: only the start of each is read (`MATCH_TEXT_LIMIT`).
    const text = large(100_000);
    for (const long of [text, 'plumber '.repeat(12_500)]) {
      const started = performance.now();
      const { thought } = captureThought(f.db, f.ctx, { text: long });
      expect(performance.now() - started).toBeLessThan(3000);
      expect(thought.text).toBe(long);
      const again = performance.now();
      findMatches(f.db, { thoughtId: thought.id });
      expect(performance.now() - again).toBeLessThan(3000);
    }

    // Ordinary text: the matches it has with no long thoughts stored. They come from the items' titles, so the number of
    // thoughts stored does not change them.
    const before: [string, unknown][] = [
      ['book the plumber', [['Book the plumber', 'same wording', 3]]],
      ['Book the plumber!', [['Book the plumber', 'same wording', 3]]],
      ['varnish refresh', [['Varnish refresh', 'same wording', 3]]],
      ['fender rops', [['Fender ropes', 'shares words', 0.7]]],
      ['mend marionette lampfest', [['Mend the marionette for Lampfest', 'same wording', 3]]],
      ['bake the walnut', [['Bake the walnut loaf', 'shares words', 1.2]]],
      ['watering and the plumber appointment', []],
      ['Need to get the varnish refreshed on the boat before the trip, and buy new fender ropes while I am there.', []],
      ['kalomi retusan nothing here matches', []],
      // The limit cuts the last word short: "fende".
      ['fender ropes ; '.repeat(200).slice(0, MATCH_TEXT_LIMIT), [['Fender ropes', 'close spelling', 1.1996]]],
    ];
    expect(before.map(([ordinary]) => [ordinary, shown(findMatches(f.db, { text: ordinary, limit: 10 }))])).toEqual(before);

    // A long text stored earlier and filed is still found as the same wording, by its whole text:
    expect(shown(findMatches(f.db, { text: texts[0] ?? '' }))[0]).toEqual(['Book the plumber', 'same wording', 3]);
    expect(shown(findMatches(f.db, { text: `\n${texts[0] ?? ''}  ` }))[0]).toEqual(['Book the plumber', 'same wording', 3]);
    // one that differs only in its last character is not the same wording, and one left in the Inbox leads nowhere.
    const reasons = (long: string): string[] => findMatches(f.db, { text: long }).map((match) => match.reason);
    expect(reasons(`${(texts[0] ?? '').slice(0, -1)}q`)).not.toContain('same wording');
    expect(reasons(`${texts[0] ?? ''} more`)).not.toContain('same wording');
    expect(reasons((texts[0] ?? '').slice(0, MATCH_TEXT_LIMIT - 100))).not.toContain('same wording');
    expect(reasons(texts[2] ?? '')).not.toContain('same wording');
  });

  test('one edit apart is found in one pass, and agrees with the edit distance on every pair tried', () => {
    let seed = 11;
    const random = (): number => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const word = (): string => Array.from({ length: Math.floor(random() * 8) }, () => 'abc'[Math.floor(random() * 3)]).join('');
    const pairs: [string, string][] = [['', ''], ['', 'a'], ['ab', 'ba'], ['plumber', 'plumbrs'], ['marionette', 'marionett'], ['abcde', 'xbcde'], ['abcde', 'abcdx']];
    for (let i = 0; i < 4000; i++) pairs.push([word(), word()]);
    const wrong = pairs.filter(([a, b]) => withinOneEdit(a, b) !== editDistance(a, b) <= 1 || withinOneEdit(b, a) !== withinOneEdit(a, b));
    expect(wrong).toEqual([]);
  });

  test('with a vocabulary of 20,000 words and a text of 14,000 distinct long ones, a match returns within 1.5 seconds; a misspelt line still finds its item', { timeout: 60_000 }, () => {
    const f = buildFixture();
    const distinct = (salt: string): string => Array.from({ length: 14_000 }, (_, i) => `w${i.toString(36)}${salt}abcd`).join(' ').slice(0, 100_000);
    captureThought(f.db, f.ctx, { text: distinct('a'), matchLimit: 0 });
    captureThought(f.db, f.ctx, { text: distinct('b'), matchLimit: 0 });
    for (const text of [distinct('c'), distinct('a')]) {
      const started = performance.now();
      findMatches(f.db, { text });
      expect(performance.now() - started).toBeLessThan(1500);
    }
    expect(findMatches(f.db, { text: 'book the plumbrs for lampfest' }).map((match) => [match.node.title, match.reason])).toEqual([
      ['Book the plumber', 'close spelling'],
    ]);
  });

  test('only the first hundred distinct long words of a text are looked up among near spellings', () => {
    const f = buildFixture();
    createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'Xanzibar' });
    const filler = (count: number): string => Array.from({ length: count }, (_, i) => `fq${String(i).padStart(3, '0')}`).join(' ');
    // The misspelt word, repeated so that enough of the text matches, after 99 and then 100 other long words.
    const found = (fillers: number): unknown => {
      const text = `${filler(fillers)} ${'zanzibar '.repeat(150)}`;
      expect(text.length).toBeLessThan(MATCH_TEXT_LIMIT);
      return findMatches(f.db, { text }).map((match) => [match.node.title, match.reason]);
    };
    expect(MATCH_TYPO_WORDS).toBe(100);
    expect(found(0)).toEqual([['Xanzibar', 'close spelling']]);
    expect(found(99)).toEqual([['Xanzibar', 'close spelling']]);
    expect(found(100)).toEqual([]);
  });

  test('a stored thought with a NUL character, or with letters outside ASCII, is still found as the same wording', () => {
    const f = buildFixture();
    const file = (text: string, nodeId: string): void => {
      const { thought } = captureThought(f.db, f.ctx, { text, matchLimit: 0 });
      resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId });
    };
    const nul = 'alpha\u0000beta plumber gamma';
    file(nul, f.items.watering);
    expect(findMatches(f.db, { text: nul })[0]).toMatchObject({ reason: 'same wording', node: { id: f.items.watering } });
    const longNul = `start\u0000 ${'lorem ipsum dolor sit amet '.repeat(100)} the end`;
    file(longNul, f.items.walnutLoaf);
    expect(findMatches(f.db, { text: longNul })[0]).toMatchObject({ reason: 'same wording', node: { id: f.items.walnutLoaf } });
    expect(findMatches(f.db, { text: `${longNul.slice(0, -1)}x` }).map((match) => match.reason)).not.toContain('same wording');
    const accents = `café ${'señor naïve über '.repeat(150)} fin`;
    file(accents, f.items.lampfest);
    expect(findMatches(f.db, { text: accents })[0]).toMatchObject({ reason: 'same wording', node: { id: f.items.lampfest } });
  });

  test('long texts with no white space within the limit are the same wording only when they are the same text', () => {
    const f = buildFixture();
    const start = 'x,'.repeat(998);
    const stored = `${start}foo!bar,tail,zebra`;
    const other = `${start}!foobar,tail,zebra`;
    // Cut at the limit, both leave the same rest and starts that reduce to the same words, yet they are different words.
    expect(matchText(stored).cutInWord).toBe(true);
    expect(matchText(stored).rest).toBe(matchText(other).rest);
    expect(tokenize(matchText(stored).read)).toEqual(tokenize(matchText(other).read));
    expect(tokenize(stored)).not.toEqual(tokenize(other));
    const { thought } = captureThought(f.db, f.ctx, { text: stored, matchLimit: 0 });
    resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.watering });
    const sameAs = (text: string): boolean => findMatches(f.db, { text, limit: 10 }).some((match) => match.node.id === f.items.watering && match.reason === 'same wording');
    expect(sameAs(stored)).toBe(true);
    expect(sameAs(`  ${stored}\n`)).toBe(true);
    expect(sameAs(other)).toBe(false);
  });
});

describe('findInboxMatches: the closest match of every Inbox thought, in one call', () => {
  const ruleCode = (run: () => unknown): string | null => {
    try {
      run();
      return null;
    } catch (error) {
      return (error as { code?: string }).code ?? 'thrown';
    }
  };

  /** A world with hidden things, and an Inbox whose thoughts are worded like visible and hidden nodes alike. */
  function seeded() {
    const f = buildFixture();
    const w = buildHiddenWorld(f, FIXTURE_TODAY);
    addAlias(f.db, f.ctx, { term: 'plb', expansion: 'plumber' });
    // A filed thought, so the same wording leads to its node; and one filed under a hidden node.
    const filed = captureThought(f.db, f.ctx, { text: 'blocked drain', matchLimit: 0 }).thought;
    resolveAsSame(f.db, f.ctx, { thoughtId: filed.id, nodeId: f.items.plumber });
    markDone(f.db, f.ctx, { nodeId: f.items.hangCurtain });
    archiveNode(f.db, f.ctx, { nodeId: f.items.walnutLoaf });
    const texts = [
      'book the plumber',
      'blocked drain',
      'see the plb',
      'mend the marionett for lampfest',
      'hang the new curtain',
      'bake the walnut loaf',
      // Worded like nodes an agent may not read.
      'varnish refresh',
      'fender ropes',
      'valuation visit',
      'survey report papers',
      `${w.marker} filed note`,
      'pack the spare lamps and renew the stall permit',
      'the of and',
      'nothing like any of it xyzzy',
      'Watering',
    ];
    for (const text of texts) captureThought(f.db, f.ctx, { text, matchLimit: 0 });
    captureThought(f.db, f.ctx, { text: 'do the watering', matchLimit: 0, privacy: 'none' });
    return { f, w, texts };
  }

  test('for the user and for an agent, it equals findMatches with a limit of one for each thought of that reader\'s Inbox', () => {
    const { f, w, texts } = seeded();
    for (const viewer of ['user', 'agent'] as const) {
      const inbox = listInbox(f.db, { viewer });
      const expected = inbox.map((thought) => ({
        thoughtId: thought.id,
        closest: findMatches(f.db, { thoughtId: thought.id, limit: 1 }, { viewer })[0] ?? null,
      }));
      expect(findInboxMatches(f.db, {}, { viewer }), viewer).toEqual(expected);
    }
    // No viewer reads as the user.
    expect(findInboxMatches(f.db)).toEqual(findInboxMatches(f.db, {}, { viewer: 'user' }));

    const user = findInboxMatches(f.db, {}, { viewer: 'user' });
    const agent = findInboxMatches(f.db, {}, { viewer: 'agent' });
    // The hidden world's two Inbox thoughts, the ones made here, and the private one.
    expect(user).toHaveLength(texts.length + 3);
    // The agent's Inbox leaves out the two private thoughts, and its matches every hidden node.
    expect(agent).toHaveLength(user.length - 2);
    const hidden = new Set([...w.hidden.areas, ...w.hidden.topics, ...w.hidden.items, ...w.hidden.thoughts]);
    const text = JSON.stringify(agent);
    expect(text).not.toContain(w.marker);
    for (const id of hidden) expect(text).not.toContain(id);
    // The user is matched to those nodes: the equality above is not over an empty world.
    const userNodes = new Set(user.map((entry) => entry.closest?.node.id));
    expect([f.items.refreshVarnish, f.items.fenderRopes].every((id) => userNodes.has(id))).toBe(true);
    expect(user.filter((entry) => entry.closest !== null).length).toBeGreaterThan(agent.filter((entry) => entry.closest !== null).length);
    expect(user.some((entry) => entry.closest === null)).toBe(true);
    expect(new Set(user.map((entry) => entry.closest?.reason))).toEqual(new Set(['same wording', 'close spelling', 'shares words', 'shorthand', undefined]));
  });

  test('a call handles a bounded run of the Inbox, and the offset reaches the rest', () => {
    const { f } = seeded();
    const whole = findInboxMatches(f.db);
    expect(findInboxMatches(f.db, { limit: 5 })).toEqual(whole.slice(0, 5));
    expect(findInboxMatches(f.db, { offset: 5, limit: 5 })).toEqual(whole.slice(5, 10));
    expect(findInboxMatches(f.db, { offset: whole.length })).toEqual([]);
    expect(ruleCode(() => findInboxMatches(f.db, { limit: INBOX_MATCHES_LIMIT + 1 }))).toBe('invalid_input');
    expect(ruleCode(() => findInboxMatches(f.db, { offset: -1 }))).toBe('invalid_input');

    for (let i = 0; i < INBOX_MATCHES_LIMIT; i++) captureThought(f.db, f.ctx, { text: `errand number ${i}`, matchLimit: 0 });
    const first = findInboxMatches(f.db);
    expect(first).toHaveLength(INBOX_MATCHES_LIMIT);
    const rest = findInboxMatches(f.db, { offset: INBOX_MATCHES_LIMIT });
    expect([...first, ...rest].map((entry) => entry.thoughtId)).toEqual(listInbox(f.db).map((thought) => thought.id));
  });

  test('an empty Inbox gives nothing', () => {
    const f = buildFixture();
    expect(findInboxMatches(f.db)).toEqual([]);
  });
});

describe('what cannot be a match takes no place among the candidates', () => {
  test('hundreds of trashed, hidden, and unfiled things worded the same way leave the one that can be found', () => {
    const f = buildFixture();
    for (let n = 0; n < 160; n++) {
      trashNode(f.db, f.ctx, { nodeId: createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'zebra' }).id });
      createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'zebra', privacy: 'none' });
      captureThought(f.db, f.ctx, { text: 'zebra', matchLimit: 0 });
    }
    // Longer, so it ranks below every one of them.
    const live = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'Paint the zebra crossing by the harbor' });
    expect(findMatches(f.db, { text: 'zebra' }, { viewer: 'agent' }).map((match) => match.node.id)).toEqual([live.id]);
    const user = findMatches(f.db, { text: 'zebra', limit: 50 });
    expect(user).toHaveLength(50);
    expect(user.every((match) => !match.node.isTrashed)).toBe(true);
  });
});
