// @vitest-environment jsdom
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { facadeError } from '../facade/client.js';
import { renderView } from '../test/render.js';
import { createWorld, type World } from '../test/world.js';
import { explained, plainError, refusalText } from './refusals.js';
import { useNodeActions } from './actions.js';
import { useSettingsView } from './settings.js';
import { useTreeView } from './tree.js';
import { viewModel } from './shapes.js';

const ID = '01JZ0000000000000000000000';

describe('what a refusal says', () => {
  it('is the sentence for its code, not core’s message', () => {
    expect(refusalText(facadeError('not_found', `No node with id ${ID}.`))).toBe('It isn’t here any more. It may have been deleted.');
    expect(refusalText(facadeError('invalid_input', '✖ Too small: expected number to be >=1'))).toBe('Atlas can’t save that. Check what you entered.');
    expect(refusalText(facadeError('undo_conflict', `Cannot undo: nodes ${ID} had "title" changed since "node.rename".`))).toBe('Can’t undo this. Something in it changed again.');
    expect(refusalText(facadeError('undo_conflict', 'Cannot undo.', { loggedSince: true }))).toBe('This routine was logged again after that. Undo the later one first.');
  });

  it('is core’s message for a code it does not know, unless that holds an id', () => {
    expect(refusalText(facadeError('too_many_moons', 'The moon is full.'))).toBe('The moon is full.');
    expect(refusalText(facadeError('too_many_moons', `Moon ${ID} is full.`))).toBe('That couldn’t be done.');
  });

  it('is more exact where the action has a sentence of its own, also inside a batch', () => {
    const refused = { ok: false, opId: ID, uncertain: false, error: facadeError('undo_conflict', 'Cannot undo.') } as const;
    const said = explained(refused, 'undoBatch');
    expect(said.ok ? '' : refusalText(said.error)).toBe('Can’t undo this batch. One of its items changed again.');
    const late = { ...refused, error: facadeError('invalid_input', 'The new window has already ended.') };
    const batch = explained({ ok: true, batchId: ID, refused: 1, outcomes: [late] }, 'schedule');
    const [first] = batch.ok ? batch.outcomes : [];
    expect(first && !first.ok ? refusalText(first.error) : '').toBe('That date has already passed. Choose a later one.');
    expect(refusalText(plainError('not_found', 'That topic is not in this area.'))).toBe('That topic is not in this area.');
  });
});

describe('over a real copy', () => {
  let world: World;
  beforeEach(() => {
    world = createWorld();
  });
  afterEach(() => {
    cleanup();
    world.close();
  });

  it('a slipped thing given a date that has passed says so', async () => {
    const view = await renderView(world.runtime, () => viewModel([], useNodeActions(), () => ({})));
    const result = await view.act((actions) => actions.setSingleDate(world.ids.items.hoseSplitter, '2027-03-01'));
    expect(result.ok ? '' : refusalText(result.error)).toBe('That date has already passed. Choose a later one.');
  });

  it('a limit is refused in the same words here and by core, and text that is no number sends nothing', async () => {
    const view = await renderView(world.runtime, () => useSettingsView());
    const sentence = 'Choose a whole number from 1 to 50.';
    for (const text of ['', 'abc', '0', '51', '2.5']) {
      const result = await view.act((actions) => actions.setDoNextLimit(text));
      expect(result.ok ? '' : refusalText(result.error)).toBe(sentence);
    }
    expect((await view.act((actions) => actions.setDoNextLimit(' 50 '))).ok).toBe(true);
    // Core's own bounds are the ones in the sentence.
    expect((await world.runtime.run('setSetting', { key: 'do_next_limit', value: 51 })).ok).toBe(false);
  });

  it('a topic that is not in the area keeps the view’s own words', async () => {
    const view = await renderView(world.runtime, () => {
      const tree = useTreeView({ areaId: world.ids.areas.garden, topicId: world.ids.topics.rides });
      return viewModel([], {}, () => tree);
    });
    const tree = await view.until((data) => data.status === 'error');
    expect(tree.error && refusalText(tree.error)).toBe('That topic is not in this area.');
  });
});
