import { describe, expect, test } from 'vitest';
import { addAttachment } from './attachments.js';
import { captureThought, editThought, resolveAsPart } from './capture.js';
import { latestEventSeq, selectRows } from './events.js';
import { addLink } from './links.js';
import { ulid } from './ids.js';
import { addListEntry, createList, pinList, renameList, restoreList } from './lists.js';
import { listInbox, listLists } from './queries.js';
import { ERASED_NOTICE, KEPT_NOTICE } from './scrub.js';
import { addStep } from './steps.js';
import { applyForSync } from './sync-policy.js';
import { recordSyncOp } from './sync/state.js';
import { createItem, editNode, emptyTrash, renameNode, trashNode } from './tree.js';
import { undoOperation } from './undo.js';
import {
  AREA_GOES,
  ASKED_PRIVATE,
  ASKED_STATES,
  HIDDEN_TITLES,
  LIST_TYPED,
  STATES,
  TYPED,
  agentFinds,
  agentReadable,
  device,
  hideCar,
  namesHidden,
  setUp,
} from './sync-sweep-cases.js';

/**
 * When anything an operation names is hidden from agents, or its input asks
 * for privacy, nothing it typed and no hidden title can be read by an agent
 * afterwards: not in the Inbox, a node, a thought, a list, search, warnings,
 * or history.
 */

/** Each of these runs every typed operation against one state: seconds of work, and more when every core is busy. */
const SWEEP_MS = 60_000;

describe('sweep: nothing typed about a private thing, and no private title, reaches an agent', () => {
  for (const [stateName, state] of Object.entries(STATES)) {
    test(`private Boat: ${stateName}`, () => {
      const leaks: string[] = [];
      for (const [opName, typed] of Object.entries(TYPED)) {
        const s = setUp(stateName);
        hideCar(s.f);
        // Whether it names something hidden, as the device saw it when it made the change.
        const [name, input] = typed.send(s);
        if (!namesHidden(s.f.db, name, input)) continue;
        state(s);
        const result = applyForSync(s.f.db, device(s.batch !== undefined ? { batchId: s.batch } : {}), name, input);
        const readable = agentReadable(s.f.db);
        for (const text of [...typed.tokens.filter((token) => token !== 'TOKURL'), ...HIDDEN_TITLES]) {
          if (agentFinds(s.f.db, text, readable)) leaks.push(`${opName}: ${text} (${result.outcome} ${result.code ?? ''})`);
        }
      }
      expect(leaks).toEqual([]);
    }, SWEEP_MS);
  }
  for (const [stateName, state] of Object.entries(ASKED_STATES)) {
    test(`asked for privacy: ${stateName}`, () => {
      const leaks: string[] = [];
      for (const [opName, typed] of Object.entries(ASKED_PRIVATE)) {
        const s = setUp(stateName);
        state(s);
        const [name, input] = typed.send(s);
        const result = applyForSync(s.f.db, device(s.batch !== undefined ? { batchId: s.batch } : {}), name, input);
        for (const token of typed.tokens) {
          if (agentFinds(s.f.db, token)) leaks.push(`${opName}: ${token} (${result.outcome} ${result.code ?? ''})`);
        }
      }
      expect(leaks).toEqual([]);
    }, SWEEP_MS);
  }
});

/**
 * A list has no privacy of its own: it is hidden because the area it is
 * pinned to is. Whatever the other device typed on a list in the private
 * area, or pinned there, before the area was removed or made a topic of an
 * open area, stays out of an agent's reach: the list is unpinned and
 * archived, and is still hidden.
 */
describe('sweep: a list in a private area stays hidden when the area is removed or becomes a topic', () => {
  for (const [way, sends] of Object.entries(AREA_GOES)) {
    for (const start of ['global', 'pinned to the private area'] as const) {
      test(`${way}, the list ${start} to begin with`, () => {
        const leaks: string[] = [];
        const applied: string[] = [];
        for (const opName of LIST_TYPED) {
          const typed = TYPED[opName];
          if (typed === undefined) throw new Error(`No typed case named ${opName}.`);
          const s = setUp('areaDemoted');
          hideCar(s.f);
          renameList(s.f.db, s.f.ctx, { listId: s.list, title: 'HIDDENLIST' });
          addListEntry(s.f.db, s.f.ctx, { listId: s.list, nodeId: s.f.items.plumber, note: 'HIDDENNOTE' });
          if (start !== 'global') pinList(s.f.db, s.f.ctx, { listId: s.list, areaId: s.f.areas.boat });
          // The other device's change reached the server first.
          const [name, input] = typed.send(s);
          const first = applyForSync(s.f.db, device(), name, input);
          // Then the device that removes or demotes the area, which had not seen it.
          const contexts = sends(s).map(() => device());
          const results = sends(s).map(([goName, goInput], index) => applyForSync(s.f.db, contexts[index] ?? device(), goName, goInput));
          const went = results.every((result) => result.outcome === 'applied');
          if (went) applied.push(opName);
          const inCar = start !== 'global' || name === 'pinList';
          // A new name for a list that was never in the private area is nothing private.
          const tokens = inCar || name === 'createList' ? typed.tokens : [];
          const secret = [...tokens, ...HIDDEN_TITLES, ...(inCar ? ['HIDDENLIST', 'HIDDENNOTE'] : []), 'HIDDENLATER'];
          const putAway = (): string[] => selectRows(s.f.db, `SELECT id FROM lists WHERE hidden_from_agents = 1 ORDER BY id`).map((row) => String(row['id']));
          const check = (step: string): void => {
            const readable = agentReadable(s.f.db);
            for (const text of secret) {
              if (agentFinds(s.f.db, text, readable)) leaks.push(`${opName}, ${step}: ${text} (${first.outcome}, then ${results.map((r) => r.outcome).join(' ')})`);
            }
          };
          check('the area went');
          if (!went) continue;
          // Once the area went, no list is pinned anywhere: those that were in it were unpinned, never moved into the open area.
          for (const row of selectRows(s.f.db, `SELECT title FROM lists WHERE area_id IS NOT NULL`)) leaks.push(`${opName}: "${String(row['title'])}" is still pinned`);
          const lists = putAway();
          const agentSees = (): string[] => listLists(s.f.db, { includeArchived: true, viewer: 'agent' }).map((list) => list.id);
          // Each change, its undo, the undo of that (redo), and the undo of that: none shows a list that was put away.
          const thenUndoRedo = (step: string, opId: string): string => {
            let last = opId;
            for (const turn of ['made', 'undone', 'redone', 'undone again']) {
              if (turn !== 'made') last = undoOperation(s.f.db, s.f.ctx, last).opId;
              check(`${step}, ${turn}`);
              for (const list of lists) if (agentSees().includes(list)) leaks.push(`${opName}, ${step}, ${turn}: an agent lists a list that was put away`);
            }
            return last;
          };
          const goId = contexts.at(-1)?.opId ?? '';
          // Emptying the trash cannot be undone; a demote can, and its redo puts the lists away again.
          if (way === 'demoteArea') {
            undoOperation(s.f.db, s.f.ctx, thenUndoRedo('the demote', goId));
            expect(putAway()).toEqual(lists);
          }
          editNode(s.f.db, s.f.ctx, { nodeId: s.f.areas.cookbook, privacy: 'none' });
          for (const list of lists) {
            const made = (step: string, run: (ctx: typeof s.f.ctx) => void): void => {
              const opId = ulid();
              run({ ...s.f.ctx, opId });
              thenUndoRedo(step, opId);
            };
            made('a pin to another private area', (ctx) => void pinList(s.f.db, ctx, { listId: list, areaId: s.f.areas.cookbook, title: 'HIDDENLATER pinned' }));
            made('a restore', (ctx) => void restoreList(s.f.db, ctx, { listId: list }));
            made('a new name', (ctx) => void renameList(s.f.db, ctx, { listId: list, title: 'HIDDENLATER name' }));
            made('a pin to nowhere with a name', (ctx) => void pinList(s.f.db, ctx, { listId: list, areaId: null, title: 'HIDDENLATER global' }));
            if (selectRows(s.f.db, `SELECT 1 FROM lists WHERE id = :id AND kind = 'manual'`, { id: list }).length > 0) {
              made('a note on an entry', (ctx) => void addListEntry(s.f.db, ctx, { listId: list, nodeId: s.f.items.walnutLoaf, note: 'HIDDENLATER note' }));
            }
            expect(putAway()).toContain(list);
          }
        }
        expect(leaks).toEqual([]);
        // The area did go while a list was pinned to it. (A new list with entries from the area stops a demote: its items cannot become steps.)
        expect(applied).toEqual(expect.arrayContaining(['pinListNamed', 'pinList', 'createListPeriod']));
      });
    }
  }

  test('emptyTrash from a device that had not seen the pin: the list pinned to the private area after its base is archived and hidden', () => {
    const DEVICE = '0000000000000000000000DEV2';
    for (const title of [undefined, 'TOKA']) {
      const s = setUp('none');
      const { f } = s;
      f.db.exec(`INSERT INTO devices (id, name, kind, token_hash, created_at) VALUES ('${DEVICE}', 'pocket', 'phone', '${'b'.repeat(64)}', '2024-08-01T00:00:00.000Z')`);
      hideCar(f);
      const base = latestEventSeq(f.db);
      const own = (name: string, input: unknown): string => {
        const ctx = device({ baseSeq: base, deviceId: DEVICE });
        const result = applyForSync(f.db, ctx, name, input);
        recordSyncOp(f.db, { opId: ctx.opId ?? '', deviceId: DEVICE, actor: 'user', outcome: result.outcome, code: result.code ?? null, at: '2024-10-01T10:00:00.000Z' });
        return result.outcome;
      };
      expect(own('trashNode', { nodeId: f.areas.boat })).toBe('applied');
      // Another device, unseen by the one that empties: a pin to the area now in the trash, with a note typed after it.
      expect(applyForSync(f.db, device(), 'pinList', { listId: s.list, areaId: f.areas.boat, ...(title === undefined ? {} : { title }) }).outcome).toBe('applied');
      expect(applyForSync(f.db, device(), 'addListEntry', { listId: s.list, nodeId: f.items.plumber, note: 'TOKNOTE' }).outcome).toBe('applied');
      expect(own('emptyTrash', {})).toBe('applied');
      expect(selectRows(f.db, `SELECT area_id, archived_at IS NOT NULL AS archived, title FROM lists WHERE id = :id`, { id: s.list })).toEqual([
        { area_id: null, archived: 1, title: title ?? 'A list' },
      ]);
      const readable = agentReadable(f.db);
      expect(['TOKA', 'TOKNOTE', s.list, ...HIDDEN_TITLES].filter((text) => agentFinds(f.db, text, readable))).toEqual([]);
    }
  });
});

/**
 * Two rules write Inbox thoughts of their own, from text the sending device
 * never saw: emptying the trash keeps what was added under it unseen, and a
 * scrub says when a place it was sent for had been changed. Neither may show
 * an agent anything about a private place.
 */
describe('sweep: the Inbox thoughts the base rules write keep private things private', () => {
  /** The device that empties the trash. Its own operations are recorded for it, as the server records them. */
  const DEVICE = '0000000000000000000000DEV1';
  function withDevice(stateName: string): ReturnType<typeof setUp> {
    const s = setUp(stateName);
    s.f.db.exec(
      `INSERT INTO devices (id, name, kind, token_hash, created_at) VALUES ('${DEVICE}', 'pocket', 'phone', '${'a'.repeat(64)}', '2024-08-01T00:00:00.000Z')`,
    );
    return s;
  }
  /** The device's own operation, made at `base`, applied and recorded. */
  function own(s: ReturnType<typeof setUp>, base: number, name: string, input: unknown): ReturnType<typeof applyForSync> {
    const ctx = device({ baseSeq: base, deviceId: DEVICE });
    const result = applyForSync(s.f.db, ctx, name, input);
    recordSyncOp(s.f.db, { opId: ctx.opId ?? '', deviceId: DEVICE, actor: 'user', outcome: result.outcome, code: result.code ?? null, at: '2024-10-01T10:00:00.000Z' });
    return result;
  }

  test('what was typed unseen under a private topic, kept when the trash is emptied', () => {
    const s = withDevice('none');
    const { f } = s;
    hideCar(f);
    const base = latestEventSeq(f.db);
    // Another device, after what the emptying device had seen: every kind of typed text under the topic.
    renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'TOKTITLE' });
    editNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, body: 'TOKBODY', fields: { k: 'TOKFIELD' } });
    addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'TOKSTEP' });
    createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'TOKITEM', body: 'TOKITEMBODY' });
    addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://TOKREF.test', label: 'TOKLABEL' });
    resolveAsPart(f.db, f.ctx, { thoughtId: s.thought, nodeId: f.items.refreshVarnish, as: 'step', title: 'TOKPART' });
    // Then the emptying device's own trashing arrives, and its emptying.
    expect(own(s, base, 'trashNode', { nodeId: f.topics.boatUpkeep }).outcome).toBe('applied');
    const typed = ['TOKTITLE', 'TOKBODY', 'TOKFIELD', 'TOKSTEP', 'TOKITEM', 'TOKITEMBODY', 'TOKLABEL', 'TOKPART', 'TOKTHOUGHT'];

    const result = own(s, base, 'emptyTrash', { nodeIds: [f.topics.boatUpkeep] });
    expect(result.outcome).toBe('applied');
    const inbox = listInbox(f.db);
    const held = inbox.map((thought) => `${thought.text}\n${thought.note ?? ''}`).join('\n');
    expect(typed.filter((text) => !held.includes(text))).toEqual([]);
    // All of it came from a private place, so every thought that holds it is private, and none names the place.
    expect(inbox.filter((thought) => thought.privacy !== 'none').map((thought) => thought.text)).toEqual([]);
    const readable = agentReadable(f.db);
    expect([...typed, ...HIDDEN_TITLES].filter((text) => agentFinds(f.db, text, readable))).toEqual([]);
    expect(HIDDEN_TITLES.filter((title) => held.includes(title))).toEqual([]);
  });

  test('what was typed unseen about private things under a public topic, kept when the trash is emptied', () => {
    const s = withDevice('none');
    const { f } = s;
    hideCar(f);
    // A private thought filed under a public item, and a list pinned to the private area.
    const filed = captureThought(f.db, f.ctx, { text: 'TOKFILED', privacy: 'none' }).thought.id;
    resolveAsPart(f.db, f.ctx, { thoughtId: filed, nodeId: f.items.plumber, as: 'note' });
    const list = createList(f.db, f.ctx, { title: 'HIDDENLIST', areaId: f.areas.boat }).id;
    const base = latestEventSeq(f.db);
    // Another device, unseen: every way to type about something private while under the public topic.
    editThought(f.db, f.ctx, { thoughtId: filed, text: 'TOKWORDING' });
    addAttachment(f.db, f.ctx, { thoughtId: filed, filename: 'TOKFILE.pdf', mime: 'application/pdf', sha256: 'a'.repeat(64), path: 'ab/TOKPATH.pdf' });
    addLink(f.db, f.ctx, { fromNode: f.items.plumber, toKind: 'node', toRef: f.items.refreshVarnish, label: 'TOKLABEL' });
    addListEntry(f.db, f.ctx, { listId: list, nodeId: f.items.plumber, note: 'TOKENTRY' });
    createItem(f.db, f.ctx, { topicId: f.topics.houseJobs, title: 'TOKASKED', privacy: 'none' });
    // And one piece that is about nothing private, which stays open.
    addStep(f.db, f.ctx, { itemId: f.items.plumber, title: 'OPENSTEP' });
    expect(own(s, base, 'trashNode', { nodeId: f.topics.houseJobs }).outcome).toBe('applied');
    expect(own(s, base, 'emptyTrash', { nodeIds: [f.topics.houseJobs] }).outcome).toBe('applied');

    const typed = ['TOKWORDING', 'TOKFILE.pdf', 'TOKLABEL', 'TOKENTRY', 'TOKASKED'];
    const inbox = listInbox(f.db);
    const held = inbox.map((thought) => `${thought.text}\n${thought.note ?? ''}`).join('\n');
    expect([...typed, 'OPENSTEP'].filter((text) => !held.includes(text))).toEqual([]);
    // (TOKTHOUGHT is the fixture's own Inbox thought, about nothing.)
    expect(inbox.filter((thought) => thought.privacy !== 'none').map((thought) => thought.text).sort()).toEqual(['OPENSTEP', 'TOKTHOUGHT']);
    // The file's record moved to its private Inbox thought.
    const file = selectRows(f.db, `SELECT a.node_id, t.status, t.privacy, t.text FROM attachments a JOIN thoughts t ON t.id = a.thought_id WHERE a.filename = 'TOKFILE.pdf'`);
    expect(file).toEqual([{ node_id: null, status: 'inbox', privacy: 'none', text: 'File: TOKFILE.pdf' }]);
    const readable = agentReadable(f.db);
    expect([...typed, 'TOKPATH', 'TOKFILED', 'HIDDENLIST', ...HIDDEN_TITLES].filter((text) => agentFinds(f.db, text, readable))).toEqual([]);
    expect(agentFinds(f.db, 'OPENSTEP', readable)).toBe(true);
    expect([...HIDDEN_TITLES, 'HIDDENLIST'].filter((title) => held.includes(title))).toEqual([]);
  });

  test('a note kept because the emptying device had not seen it stays as private as it was', () => {
    const s = withDevice('none');
    const { f } = s;
    hideCar(f);
    const base = latestEventSeq(f.db);
    trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    // Unseen: a thought filed under the hidden, trashed item as a step. The policy keeps the step's title in a private note.
    expect(
      applyForSync(f.db, device(), 'resolveAsPart', { thoughtId: s.thought, nodeId: f.items.refreshVarnish, as: 'step', title: 'TOKPART' }).outcome,
    ).toBe('redirected');
    expect(own(s, base, 'trashNode', { nodeId: f.topics.boatUpkeep }).outcome).toBe('applied');
    expect(own(s, base, 'emptyTrash', {}).outcome).toBe('applied');
    const kept = listInbox(f.db).find((thought) => thought.id === s.thought);
    expect(kept?.note).toContain('TOKPART');
    expect(kept?.privacy).toBe('none');
    expect(HIDDEN_TITLES.filter((title) => (kept?.note ?? '').includes(title))).toEqual([]);
    const readable = agentReadable(f.db);
    expect(['TOKPART', 'TOKTHOUGHT', ...HIDDEN_TITLES].filter((text) => agentFinds(f.db, text, readable))).toEqual([]);
  });

  test('the note that a scrubbed place kept its new text', () => {
    const s = setUp('none');
    const { f } = s;
    hideCar(f);
    const copy = captureThought(f.db, f.ctx, { text: 'HIDDENITEM', privacy: 'none' }).thought.id;
    const base = latestEventSeq(f.db);
    renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'HIDDENRENAMED' });
    const result = applyForSync(f.db, device({ baseSeq: base }), 'scrubThought', {
      thoughtId: copy,
      also: [{ kind: 'node_title', id: f.items.refreshVarnish }],
    });
    expect(result.outcome).toBe('applied');
    const notices = selectRows(f.db, `SELECT text, note, privacy, note_about FROM thoughts WHERE note_about IS NOT NULL`);
    expect(notices).toEqual([{ text: KEPT_NOTICE.text, note: KEPT_NOTICE.note, privacy: 'none', note_about: f.items.refreshVarnish }]);
    const readable = agentReadable(f.db);
    expect([KEPT_NOTICE.text, 'HIDDENRENAMED', 'HIDDENITEM', f.items.refreshVarnish].filter((text) => agentFinds(f.db, text, readable))).toEqual([]);
    expect(listInbox(f.db, { viewer: 'agent' }).map((thought) => thought.text)).not.toContain(KEPT_NOTICE.text);
  });

  test('the note that a whole place was erased', () => {
    const s = withDevice('none');
    const { f } = s;
    hideCar(f);
    const copy = captureThought(f.db, f.ctx, { text: 'HIDDENITEM', privacy: 'none' }).thought.id;
    resolveAsPart(f.db, f.ctx, { thoughtId: copy, nodeId: f.items.plumber, as: 'note' });
    const base = latestEventSeq(f.db);
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    emptyTrash(f.db, f.ctx, { nodeIds: [f.items.plumber] });
    const also = [{ kind: 'node_title', id: f.items.refreshVarnish }];
    // An agent is refused in the same words for a thought that was emptied and one that never was.
    const asAgent = (thoughtId: string): unknown => {
      const r = applyForSync(f.db, device({ actor: 'agent:claude', baseSeq: base }), 'scrubThought', { thoughtId, also });
      return [r.outcome, r.code];
    };
    expect(asAgent(copy)).toEqual(['dropped', 'forbidden']);
    expect(asAgent(copy)).toEqual(asAgent('01ZZZZZZZZZZZZZZZZZZZZZZZZ'));
    expect(own(s, base, 'scrubThought', { thoughtId: copy, also }).outcome).toBe('applied');
    expect(selectRows(f.db, `SELECT text, note, privacy, note_about FROM thoughts WHERE note_about IS NOT NULL`)).toEqual([
      { text: ERASED_NOTICE.text, note: ERASED_NOTICE.note, privacy: 'none', note_about: f.items.refreshVarnish },
    ]);
    const readable = agentReadable(f.db);
    expect([ERASED_NOTICE.text, 'HIDDENITEM', f.items.refreshVarnish].filter((text) => agentFinds(f.db, text, readable))).toEqual([]);
  });

  test('the same note about a public place is private too: it quotes nothing, and says a scrub happened', () => {
    const s = setUp('none');
    const { f } = s;
    const title = 'PUBLICSECRET';
    renameNode(f.db, f.ctx, { nodeId: f.items.plumber, title });
    const copy = captureThought(f.db, f.ctx, { text: title }).thought.id;
    const base = latestEventSeq(f.db);
    renameNode(f.db, f.ctx, { nodeId: f.items.plumber, title: 'Plumber again' });
    applyForSync(f.db, device({ baseSeq: base }), 'scrubThought', { thoughtId: copy, also: [{ kind: 'node_title', id: f.items.plumber }] });
    expect(selectRows(f.db, `SELECT privacy FROM thoughts WHERE note_about = :id`, { id: f.items.plumber })).toEqual([{ privacy: 'none' }]);
    expect(agentFinds(f.db, KEPT_NOTICE.text)).toBe(false);
    expect(agentFinds(f.db, title)).toBe(false);
  });
});
