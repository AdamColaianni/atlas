// @vitest-environment jsdom
import { serveFacade } from '@atlas/sync';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AtlasRuntime } from '../data/runtime.js';
import { createFacadeClient } from '../facade/client.js';
import { createMemoryChannel } from '../facade/memory-channel.js';
import { CommandScope, useOverlay } from '../interaction/interaction.js';
import { Router } from '../routing/router.js';
import { providers, renderView, type RenderedView } from '../test/render.js';
import { createFlakyWorld, createWorld, type FlakyWorld, type World } from '../test/world.js';
import { CaptureProvider, choosePlace, useCapture, useCaptureCommands, useCaptureState, type CaptureActions, type CaptureData } from './capture.js';
import { useInboxView } from './thoughts.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});

const open = (): Promise<RenderedView<CaptureData, CaptureActions>> => renderView(world.runtime, () => useCaptureState(0));
const inbox = async (): Promise<string[]> => (await world.facade.read('listInbox')).map((thought) => thought.text);
const node = async (nodeId: string) => (await world.facade.read('getNode', { nodeId })).node;

describe('capture', () => {
  it('matches while typing, through core, and writes nothing', async () => {
    const view = await open();
    expect(view.data).toMatchObject({ open: false, matches: [], canAnswer: false });
    await view.act((actions) => actions.begin());
    expect(view.data).toMatchObject({ open: true, text: '', canAnswer: false });
    expect(view.data.places.map((area) => area.title)).toEqual(['Garden', 'Bike', 'Community choir', 'Recipes']);
    expect(view.data.places[1]?.topics.map((topic) => topic.title)).toEqual(['Maintenance', 'Rides']);

    await view.act((actions) => actions.setText('replace rear tire'));
    await view.until((data) => data.matches.length > 0 && !data.matching);
    expect(view.data.matches[0]).toMatchObject({ row: { id: world.ids.items.rearTire }, done: false });
    expect(view.data.matches[0]?.row.addressLabel).toBe('Bike › Maintenance › Replace the rear tire');
    expect(view.data.canAnswer).toBe(true);

    // The user's shorthand is core's to expand.
    await view.act((actions) => actions.setText('compost'));
    await view.until((data) => !data.matching && data.matches[0]?.row.title === 'Order compost');
    expect(view.data.matches[0]).toMatchObject({ done: true });

    await view.act((actions) => actions.cancel());
    expect(view.data.open).toBe(false);
    expect(await inbox()).toHaveLength(3);
    expect(world.runtime.undoable.get()).toBeNull();
  });

  it('"same" stores the thought exactly as typed and counts the repeat', async () => {
    const { ids } = world;
    const view = await open();
    await view.act((actions) => actions.begin('  Rear tire again!  '));
    const outcome = await view.act((actions) => actions.same(ids.items.rearTire));
    expect(outcome?.ok).toBe(true);
    expect(view.data.open).toBe(false);
    expect((await node(ids.items.rearTire)).repeatCount).toBe(1);
    const detail = await world.facade.read('getNode', { nodeId: ids.items.rearTire });
    expect(detail.thoughts.map((thought) => thought.text)).toContain('  Rear tire again!  ');
    expect(await inbox()).toHaveLength(3);
    // Undo takes the answer back and leaves the thought, in the Inbox: nothing typed is lost.
    expect(world.runtime.undoable.get()).toMatchObject({ kind: 'operation', name: 'resolveAsSame' });
    await view.act(() => world.runtime.undoLast());
    expect(await inbox()).toContain('  Rear tire again!  ');
  });

  it('offers "do it again" when the thing was finished', async () => {
    const { ids } = world;
    const view = await open();
    await view.act((actions) => actions.begin('order compost'));
    await view.act((actions) => actions.same(ids.items.compost));
    await view.until((data) => data.again !== null);
    expect(view.data).toMatchObject({ open: true, canAnswer: false, again: { row: { id: ids.items.compost, done: true } } });
    const again = await view.act((actions) => actions.doAgain());
    expect(again?.ok).toBe(true);
    expect(view.data.open).toBe(false);
    if (again?.ok !== true) return;
    expect(again.value!.node).toMatchObject({ status: 'open', title: 'Order compost' });
    expect(again.value!.node.id).not.toBe(ids.items.compost);
  });

  it('"no" to doing it again closes with the repeat still counted', async () => {
    const { ids } = world;
    const view = await open();
    await view.act((actions) => actions.begin('order compost'));
    await view.act((actions) => actions.same(ids.items.compost));
    await view.until((data) => data.again !== null);
    await view.act((actions) => actions.declineAgain());
    expect(view.data.open).toBe(false);
    expect((await node(ids.items.compost)).repeatCount).toBe(1);
  });

  it('"part of" adds the words to the notes and makes no step, "related" a linked item, and "new" an item, a topic, or an area', async () => {
    const { ids, facade } = world;
    const view = await open();

    const before = await facade.read('getNode', { nodeId: ids.items.raisedBed });
    await view.act((actions) => actions.begin('sand the boards'));
    const part = await view.act((actions) => actions.partOf(ids.items.raisedBed));
    expect(part?.ok).toBe(true);
    const after = await facade.read('getNode', { nodeId: ids.items.raisedBed });
    // The words are in the notes, the thought is kept as one of the item's originals, and the checklist is as it was.
    expect(after.node.body).toBe('sand the boards');
    expect(after.thoughts.map((thought) => [thought.text, thought.resolution])).toContainEqual(['sand the boards', 'part']);
    expect(after.steps.map((step) => step.title)).toEqual(before.steps.map((step) => step.title));
    // A second one goes on a new line after the first.
    await view.act((actions) => actions.begin('with 120 grit'));
    await view.act((actions) => actions.partOf(ids.items.raisedBed));
    expect((await facade.read('getNode', { nodeId: ids.items.raisedBed })).node.body).toBe('sand the boards\n\nwith 120 grit');

    await view.act((actions) => actions.begin('spare inner tube'));
    const related = await view.act((actions) => actions.related(ids.items.rearTire, { itemType: 'task' }));
    expect(related?.ok).toBe(true);
    if (related?.ok !== true || related.value === null || !('node' in related.value)) throw new Error('no node');
    expect(related.value.node).toMatchObject({ title: 'spare inner tube', parentId: ids.topics.maintenance, itemType: 'task' });
    const links = (await facade.read('getNode', { nodeId: related.value.node.id })).links;
    expect([...links.outgoing.map((link) => link.target?.id), ...links.incoming.map((link) => link.source.id)]).toContain(ids.items.rearTire);

    await view.act((actions) => actions.begin('plant garlic in october'));
    const item = await view.act((actions) => actions.placeNew({ kind: 'item', topicId: ids.topics.planting, itemType: 'task' }));
    expect(item?.ok === true && item.value !== null && 'node' in item.value && item.value.node).toMatchObject({ kind: 'item', parentId: ids.topics.planting, title: 'plant garlic in october' });

    await view.act((actions) => actions.begin('Greenhouse'));
    const topic = await view.act((actions) => actions.placeNew({ kind: 'topic', areaId: ids.areas.garden }));
    expect(topic?.ok === true && topic.value !== null && 'node' in topic.value && topic.value.node).toMatchObject({ kind: 'topic', parentId: ids.areas.garden, title: 'Greenhouse' });

    await view.act((actions) => actions.begin('Allotment'));
    const area = await view.act((actions) => actions.placeNew({ kind: 'area', areaKind: 'area' }));
    expect(area?.ok === true && area.value !== null && 'node' in area.value && area.value.node).toMatchObject({ kind: 'area', title: 'Allotment' });
    expect(await inbox()).toHaveLength(3);
  });

  it('"later" leaves it in the Inbox, and that can be undone', async () => {
    const view = await open();
    await view.act((actions) => actions.begin('look into rain barrels'));
    const later = await view.act((actions) => actions.later());
    expect(later?.ok).toBe(true);
    expect(view.data.open).toBe(false);
    expect(await inbox()).toContain('look into rain barrels');
    expect(world.runtime.undoable.get()).toMatchObject({ name: 'captureThought' });
    // And undone it is: the capture is taken back, and nothing is on offer after.
    const undone = await view.act(() => world.runtime.undoLast());
    expect(undone?.ok).toBe(true);
    expect(await inbox()).not.toContain('look into rain barrels');
    expect(await inbox()).toHaveLength(3);
    expect(world.runtime.undoable.get()).toBeNull();
  });

  it('a refused answer keeps the thought and does not store it twice', async () => {
    const { ids } = world;
    const view = await open();
    await view.act((actions) => actions.begin('where does this go'));
    const refused = await view.act((actions) => actions.placeNew({ kind: 'item', topicId: '01HZZZZZZZZZZZZZZZZZZZZZZZ' }));
    expect(refused?.ok).toBe(false);
    expect(view.data.open).toBe(true);
    expect(view.data.refusal?.code).toBe('not_found');
    // It is stored now, and capture carries on with that thought.
    await view.until((data) => data.thought !== null);
    expect(view.data.thought?.text).toBe('where does this go');
    const placed = await view.act((actions) => actions.placeNew({ kind: 'item', topicId: ids.topics.tools }));
    expect(placed?.ok).toBe(true);
    const everywhere = await world.facade.read('search', { query: 'where does this go' });
    expect(everywhere.filter((hit) => hit.kind === 'thought')).toHaveLength(1);
    expect(await inbox()).toHaveLength(3);
  });

  it('answers nothing while there is no text', async () => {
    const view = await open();
    await view.act((actions) => actions.begin('   '));
    expect(view.data.canAnswer).toBe(false);
    expect(await view.act((actions) => actions.same(world.ids.items.rearTire))).toBeNull();
    expect(await view.act((actions) => actions.later())).toBeNull();
    expect((await node(world.ids.items.rearTire)).repeatCount).toBe(0);
    expect(await inbox()).toHaveLength(3);
  });

  it('places a thought already in the Inbox, writing only the answer', async () => {
    const { ids } = world;
    const view = await open();
    await view.act((actions) => actions.beginFor(ids.thoughts.seedsAgain));
    await view.until((data) => data.thought !== null && data.matches.length > 0);
    expect(view.data).toMatchObject({ text: 'start the tomato seeds indoors', canAnswer: true });
    expect(view.data.matches[0]?.row.id).toBe(ids.items.tomatoSeeds);
    // Its wording is not changed from here.
    await view.act((actions) => actions.setText('something else'));
    expect(view.data.text).toBe('start the tomato seeds indoors');
    await view.act((actions) => actions.same(ids.items.tomatoSeeds));
    expect(await inbox()).toEqual(['ask Maria about the concert folders', 'new bell for the bike']);
    expect((await node(ids.items.tomatoSeeds)).repeatCount).toBe(1);

    // "Later" on an Inbox thought leaves it where it is.
    await view.act((actions) => actions.beginFor(ids.thoughts.bikeBell));
    await view.until((data) => data.thought !== null);
    expect(await view.act((actions) => actions.later())).toBeNull();
    expect(await inbox()).toHaveLength(2);
  });
});

const count = (sql: string, ...params: string[]): number => Number(world.db.prepare(sql).get(...params)?.['n']);
const thoughtsWith = (text: string): number => count('SELECT count(*) AS n FROM thoughts WHERE text = ?', text);

describe('one answer at a time', () => {
  it('two answers in one tick store the thought once and answer it once', async () => {
    const view = await open();
    await view.act((actions) => actions.begin('buy a kettle'));
    const [first, second] = await view.act((actions) => Promise.all([actions.later(), actions.later()]));
    expect(first?.ok).toBe(true);
    expect(second).toBeNull();
    expect(thoughtsWith('buy a kettle')).toBe(1);

    await view.act((actions) => actions.begin('answer twice kettle'));
    const answers = await view.act((actions) =>
      Promise.all([actions.placeNew({ kind: 'item', topicId: world.ids.topics.toBuy }), actions.placeNew({ kind: 'item', topicId: world.ids.topics.toBuy }), actions.same(world.ids.items.rearTire), actions.later()]),
    );
    expect(answers.map((answer) => (answer === null ? null : answer.ok))).toEqual([true, null, null, null]);
    expect(thoughtsWith('answer twice kettle')).toBe(1);
    expect(count('SELECT count(*) AS n FROM nodes WHERE title = ?', 'answer twice kettle')).toBe(1);
    expect((await node(world.ids.items.rearTire)).repeatCount).toBe(0);
  });

  it('"do it again" asked twice makes one new occurrence', async () => {
    const { ids } = world;
    const view = await open();
    await view.act((actions) => actions.begin('order compost'));
    await view.act((actions) => actions.same(ids.items.compost));
    await view.until((data) => data.again !== null);
    const before = count('SELECT count(*) AS n FROM nodes');
    const [first, second] = await view.act((actions) => Promise.all([actions.doAgain(), actions.doAgain()]));
    expect(first?.ok).toBe(true);
    expect(second).toBeNull();
    expect(count('SELECT count(*) AS n FROM nodes')).toBe(before + 1);
  });
});

describe('what is typed is never thrown away', () => {
  it('opening capture again, placing an Inbox thought, and closing all keep the text', async () => {
    const { ids } = world;
    const view = await open();
    await view.act((actions) => actions.begin());
    await view.act((actions) => actions.setText('a long thought typed with care'));
    // `c` again, or a button that opens capture.
    await view.act((actions) => actions.begin());
    expect(view.data.text).toBe('a long thought typed with care');
    // Opened with text from elsewhere: it goes after what is there.
    await view.act((actions) => actions.begin('and one more thing'));
    expect(view.data.text).toBe('a long thought typed with care\nand one more thing');
    await view.act((actions) => actions.setText('a long thought typed with care'));

    // "Place" on an Inbox thought while that text is still unsaved.
    await view.act((actions) => actions.beginFor(ids.thoughts.bikeBell));
    await view.until((data) => data.thought !== null);
    expect(view.data.text).toBe('new bell for the bike');
    expect(view.data.draft).toBe('a long thought typed with care');
    await view.act((actions) => actions.placeNew({ kind: 'item', topicId: ids.topics.maintenance }));
    expect(view.data.open).toBe(false);
    expect(view.data.draft).toBe('a long thought typed with care');

    // Escape and Cancel.
    await view.act((actions) => actions.begin());
    expect(view.data.text).toBe('a long thought typed with care');
    await view.act((actions) => actions.cancel());
    expect(view.data).toMatchObject({ open: false, draft: 'a long thought typed with care' });
    await view.act((actions) => actions.begin());
    expect(view.data.text).toBe('a long thought typed with care');
    expect(thoughtsWith('a long thought typed with care')).toBe(0);

    // Stored at last: the draft is spent.
    await view.act((actions) => actions.later());
    expect(view.data.draft).toBe('');
    expect(thoughtsWith('a long thought typed with care')).toBe(1);
  });

  it('only discard drops it, and discard stores nothing', async () => {
    const view = await open();
    await view.act((actions) => actions.begin('never mind this'));
    await view.act((actions) => actions.discard());
    expect(view.data).toMatchObject({ open: false, draft: '', text: '' });
    await view.act((actions) => actions.begin());
    expect(view.data.text).toBe('');
    expect(thoughtsWith('never mind this')).toBe(0);
  });

  it('Escape while text is being composed cancels the composition and leaves capture open', async () => {
    function Dialog(): ReactNode {
      const view = useCapture();
      const isOpen = view.data?.open === true;
      const ref = useOverlay<HTMLDivElement>(isOpen, { onClose: () => view.actions.cancel(), modal: true });
      if (!isOpen) return <button onClick={() => view.actions.begin()}>open</button>;
      return (
        <div ref={ref} role="dialog" tabIndex={-1}>
          <textarea aria-label="thought" value={view.data?.text ?? ''} onChange={(event) => view.actions.setText(event.target.value)} />
        </div>
      );
    }
    const Providers = providers(world.runtime);
    render(
      <Providers>
        <CaptureProvider delayMs={0}>
          <Dialog />
        </CaptureProvider>
      </Providers>,
    );
    fireEvent.click(await screen.findByText('open'));
    const field = await screen.findByLabelText('thought');
    fireEvent.change(field, { target: { value: 'にほん' } });
    field.focus();
    fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(field, { key: 'Process' });
    expect(screen.queryByRole('dialog')).not.toBeNull();
    // A real Escape closes it, and the text is there when it opens again.
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(await screen.findByText('open'));
    expect(((await screen.findByLabelText('thought')) as HTMLTextAreaElement).value).toBe('にほん');
  });
});

describe('a refused answer', () => {
  it('never shows capture as loading again', async () => {
    const seen: string[] = [];
    const view = await renderView(world.runtime, () => {
      const one = useCaptureState(0);
      seen.push(one.status);
      return one;
    });
    await view.act((actions) => actions.begin('refused answer text'));
    seen.length = 0;
    const refused = await view.act((actions) => actions.same('01HZZZZZZZZZZZZZZZZZZZZZZZ'));
    expect(refused?.ok).toBe(false);
    await view.until((data) => data.thought !== null);
    expect(seen.length).toBeGreaterThan(1);
    expect(new Set(seen)).toEqual(new Set(['ready']));
    expect(view.data).toMatchObject({ open: true, text: 'refused answer text', refusal: { code: 'not_found' } });
    expect(thoughtsWith('refused answer text')).toBe(1);
  });
});

describe('capture when the copy\'s answer is lost', () => {
  let flaky: FlakyWorld | undefined;
  afterEach(() => {
    cleanup();
    flaky?.close();
    flaky = undefined;
  });
  const stored = (text: string): number => Number(flaky?.world.db.prepare('SELECT count(*) AS n FROM thoughts WHERE text = ?').get(text)?.['n']);

  it('the host forgot the request: the thought is stored once, placed, and capture closes', async () => {
    flaky = await createFlakyWorld();
    const { runtime, world: device } = flaky;
    const view = await renderView(runtime, () => useCaptureState(0));
    await view.act((actions) => actions.begin('typed once, host forgot'));
    let answer: ReturnType<CaptureActions['placeNew']> | undefined;
    await act(async () => {
      flaky?.loseAnswers();
      answer = view.actions.placeNew({ kind: 'item', topicId: device.ids.topics.toBuy });
      await flaky?.settle();
      flaky?.drop();
      flaky?.comeBack({ forgot: true });
      await answer;
      await flaky?.settle();
    });
    const outcome = await answer;
    expect(outcome?.ok).toBe(true);
    expect(stored('typed once, host forgot')).toBe(1);
    expect(Number(device.db.prepare('SELECT count(*) AS n FROM nodes WHERE title = ?').get('typed once, host forgot')?.['n'])).toBe(1);
    await view.until((data) => !data.open);
    expect(view.data).toMatchObject({ open: false, draft: '', refusal: null });
  });

  it('the page was refused mid-capture: it is not called refused-and-gone, the text stays, and it is stored once', async () => {
    flaky = await createFlakyWorld();
    const { runtime } = flaky;
    const view = await renderView(runtime, () => useCaptureState(0));
    await view.act((actions) => actions.begin('typed once, secret changed'));
    let answer: ReturnType<CaptureActions['later']> | undefined;
    await act(async () => {
      flaky?.loseAnswers();
      answer = view.actions.later();
      await flaky?.settle();
      flaky?.drop();
      flaky?.refuseNext();
      await answer;
      await flaky?.settle();
    });
    const outcome = await answer;
    expect(outcome).toMatchObject({ ok: false, uncertain: true, error: { code: 'refused' } });
    expect(stored('typed once, secret changed')).toBe(1);
    // Nothing typed is lost, and capture is still open on it.
    expect(view.rendered.result.current.data).toMatchObject({ open: true, draft: 'typed once, secret changed', busy: false });
  });
});

describe('capture tried again after an answer that never came', () => {
  /** A runtime whose copy acts on every request and, while `mute`, says nothing back. */
  function quietCopy(): { runtime: AtlasRuntime; mute(on: boolean): void; close(): void } {
    const channel = createMemoryChannel();
    let muted = false;
    const host = serveFacade({ engine: world.engine, db: world.db, viewer: 'user', post: (message) => (muted && (message as { kind: string }).kind === 'reply' ? undefined : channel.deliver(message)), clock: () => world.now });
    channel.serve((request) => host.handle(request));
    const runtime = new AtlasRuntime({ facade: createFacadeClient(channel), channel, timeoutMs: 40, reads: { timeoutMs: 40 } });
    return { runtime, mute: (on) => void (muted = on), close: () => host.close() };
  }

  it('finds the thought it stored the first time, and does not store it again', async () => {
    const copy = quietCopy();
    const view = await renderView(copy.runtime, () => useCaptureState(0));
    await view.act((actions) => actions.begin('stored the first time'));
    copy.mute(true);
    let first: Awaited<ReturnType<CaptureActions['later']>> = null;
    await act(async () => {
      first = await view.actions.later();
    });
    expect(first).toMatchObject({ ok: false, uncertain: true, error: { code: 'timeout' } });
    expect(thoughtsWith('stored the first time')).toBe(1);
    // No answer came: the dialog says it may have been saved, not that it was refused.
    expect(view.rendered.result.current.data).toMatchObject({ open: true, draft: 'stored the first time', refusal: { code: 'timeout' }, uncertain: true });

    copy.mute(false);
    let second: Awaited<ReturnType<CaptureActions['later']>> = null;
    await act(async () => {
      second = await view.actions.later();
    });
    expect(second).toMatchObject({ ok: true });
    expect(thoughtsWith('stored the first time')).toBe(1);
    await waitFor(() => expect(view.rendered.result.current.data).toMatchObject({ open: false, draft: '' }));
    copy.close();
  });

  it('keeps the stored thought as typed, and stores changed words as a thought of their own', async () => {
    const copy = quietCopy();
    const view = await renderView(copy.runtime, () => useCaptureState(0));
    await view.act((actions) => actions.begin('first wording'));
    copy.mute(true);
    await act(async () => {
      await view.actions.later();
    });
    copy.mute(false);
    await act(async () => {
      view.actions.setText('second wording');
    });
    let placed: Awaited<ReturnType<CaptureActions['placeNew']>> = null;
    await act(async () => {
      placed = await view.actions.placeNew({ kind: 'item', topicId: world.ids.topics.toBuy });
    });
    expect(placed).toMatchObject({ ok: true });
    // The first words were stored though no answer came. They stay in the Inbox as typed:
    // rewording that thought could replace it with an unrelated one.
    expect(thoughtsWith('first wording')).toBe(1);
    expect(thoughtsWith('second wording')).toBe(1);
    expect(count('SELECT count(*) AS n FROM nodes WHERE title = ?', 'second wording')).toBe(1);
    copy.close();
  });
});

describe('placing a thought stays on the same screen', () => {
  it('placed from the Inbox, the view is still the Inbox: the address does not change and no item opens', async () => {
    const { ids } = world;
    window.location.hash = '#inbox';
    const router = new Router(window);
    const pushed: string[] = [];
    const stop = router.subscribe(() => pushed.push(window.location.hash));
    const hook = renderHook(() => ({ capture: useCaptureState(0), inbox: useInboxView() }), { wrapper: providers(world.runtime, router) });
    await waitFor(() => expect(hook.result.current.inbox.status).toBe('ready'));
    const entries = window.history.length;

    await act(async () => hook.result.current.capture.actions.beginFor(ids.thoughts.bikeBell));
    await waitFor(() => expect(hook.result.current.capture.data?.thought).not.toBeNull());
    let placed: Awaited<ReturnType<CaptureActions['placeNew']>> = null;
    await act(async () => {
      placed = await hook.result.current.capture.actions.placeNew({ kind: 'item', topicId: ids.topics.maintenance });
      await world.settle();
    });
    expect(placed).toMatchObject({ ok: true });
    await waitFor(() => expect(hook.result.current.inbox.data?.thoughts.map((thought) => thought.id)).not.toContain(ids.thoughts.bikeBell));
    expect(router.location()).toEqual({ route: { name: 'inbox' }, selected: null });
    expect(window.location.hash).toBe('#inbox');
    expect(window.history.length).toBe(entries);
    expect(pushed).toEqual([]);

    // Every other answer, and a new capture, too.
    for (const answer of [
      (actions: CaptureActions) => actions.same(ids.items.tomatoSeeds),
      (actions: CaptureActions) => actions.partOf(ids.items.raisedBed),
      (actions: CaptureActions) => actions.related(ids.items.rearTire),
      (actions: CaptureActions) => actions.later(),
    ]) {
      await act(async () => hook.result.current.capture.actions.begin('another thought for the test'));
      await act(async () => {
        await answer(hook.result.current.capture.actions);
        await world.settle();
      });
    }
    expect(router.location()).toEqual({ route: { name: 'inbox' }, selected: null });
    expect(pushed).toEqual([]);
    stop();
  });

  it('capture and the Inbox import nothing that can navigate', () => {
    for (const file of ['./capture.tsx', './thoughts.ts']) {
      const text = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(text, file).not.toMatch(/from '\.\.\/routing\/router/);
      expect(text, file).not.toMatch(/useNavigation|useRouter|navigate\(|\.select\(|location\.hash|history\.(push|replace|back|go)/);
    }
  });
});

describe('capture\'s keys', () => {
  function Dialog({ multiline }: { readonly multiline: boolean }): ReactNode {
    const view = useCapture();
    const isOpen = view.data?.open === true;
    const ref = useOverlay<HTMLDivElement>(isOpen, { onClose: () => view.actions.cancel(), modal: true });
    if (!isOpen) return <button onClick={() => view.actions.begin()}>open</button>;
    return (
      <div ref={ref} role="dialog" tabIndex={-1}>
        <CommandScope>
          <Keys />
          {multiline ? (
            <textarea aria-label="thought" value={view.data?.text ?? ''} onChange={(event) => view.actions.setText(event.target.value)} />
          ) : (
            <input aria-label="thought" value={view.data?.text ?? ''} onChange={(event) => view.actions.setText(event.target.value)} />
          )}
          <output>{view.data?.matching === true ? 'looking' : `matches:${view.data?.matches.length ?? 0}`}</output>
        </CommandScope>
      </div>
    );
  }
  function Keys(): null {
    useCaptureCommands();
    return null;
  }
  const show = (multiline: boolean): void => {
    const Providers = providers(world.runtime);
    render(
      <Providers>
        <CaptureProvider delayMs={0}>
          <Dialog multiline={multiline} />
        </CaptureProvider>
      </Providers>,
    );
  };

  it('Enter in a one-line capture field answers "same as the first match", once the matches shown are for what is typed', async () => {
    const { ids } = world;
    show(false);
    fireEvent.click(await screen.findByText('open'));
    const field = await screen.findByLabelText('thought');
    field.focus();
    // Nothing typed, nothing matched: Enter does nothing.
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(true);
    fireEvent.change(field, { target: { value: 'replace rear tire' } });
    // The matches are still on their way: Enter is not an answer yet.
    fireEvent.keyDown(field, { key: 'Enter' });
    expect((await node(ids.items.rearTire)).repeatCount).toBe(0);
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/^matches:[1-9]/));
    // Choosing a candidate while composing is not an answer either.
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    expect(screen.queryByRole('dialog')).not.toBeNull();
    // Handled: the default is prevented.
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await world.settle();
    expect((await node(ids.items.rearTire)).repeatCount).toBe(1);
    expect(thoughtsWith('replace rear tire')).toBe(1);
  });

  it('Enter in a multi-line capture field is a new line; Ctrl+Enter stores it for later from there', async () => {
    const { ids } = world;
    show(true);
    fireEvent.click(await screen.findByText('open'));
    const field = await screen.findByLabelText('thought');
    field.focus();
    fireEvent.change(field, { target: { value: 'replace rear tire' } });
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/^matches:[1-9]/));
    // Not handled: the browser types the new line.
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(true);
    expect(screen.queryByRole('dialog')).not.toBeNull();
    expect((await node(ids.items.rearTire)).repeatCount).toBe(0);
    // Ctrl+I was the old key: it is the field's own now.
    expect(fireEvent.keyDown(field, { key: 'i', ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true })).toBe(false);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await world.settle();
    expect(await inbox()).toContain('replace rear tire');
  });

  it('Ctrl+j and Ctrl+k move the highlight, and Enter answers "same" for the highlighted match', async () => {
    show(false);
    fireEvent.click(await screen.findByText('open'));
    const field = await screen.findByLabelText('thought');
    field.focus();
    fireEvent.change(field, { target: { value: 'charity ride' } });
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/^matches:[2-9]/));
    const matches = (await world.facade.read('findMatches', { text: 'charity ride', limit: 6 })).map((match) => match.node.id);
    const second = matches[1];
    if (second === undefined) throw new Error('the seed should give two matches');
    // Up from the first stays on the first; down goes to the second. Both are handled, so the field types nothing.
    expect(fireEvent.keyDown(field, { key: 'k', ctrlKey: true })).toBe(false);
    expect(fireEvent.keyDown(field, { key: 'j', ctrlKey: true })).toBe(false);
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await world.settle();
    expect((await node(second)).repeatCount).toBe(1);
    expect((await node(matches[0] ?? '')).repeatCount).toBe(0);
  });

  it('Escape closes capture and keeps what was typed', async () => {
    show(false);
    fireEvent.click(await screen.findByText('open'));
    const field = await screen.findByLabelText('thought');
    field.focus();
    fireEvent.change(field, { target: { value: 'half a thought' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await inbox()).not.toContain('half a thought');
    fireEvent.click(await screen.findByText('open'));
    expect(((await screen.findByLabelText('thought')) as HTMLInputElement).value).toBe('half a thought');
  });
});

describe('capture, answer by answer', () => {
  it('highlights the first match, moves among them, and goes back to the first when the words change', async () => {
    const view = await open();
    await view.act((actions) => actions.begin('charity ride'));
    await view.until((data) => data.matches.length > 1 && !data.matching);
    const ids = view.data.matches.map((match) => match.row.id);
    expect(view.data).toMatchObject({ highlightedIndex: 0, highlighted: { row: { id: ids[0] } } });
    await view.act((actions) => actions.highlightPrevious());
    expect(view.data.highlightedIndex).toBe(0);
    await view.act((actions) => actions.highlightNext());
    expect(view.data).toMatchObject({ highlightedIndex: 1, highlighted: { row: { id: ids[1] } } });
    for (let press = 0; press < 10; press++) await view.act((actions) => actions.highlightNext());
    expect(view.data.highlightedIndex).toBe(ids.length - 1);
    await view.act((actions) => actions.highlight(ids[0] ?? ''));
    expect(view.data.highlightedIndex).toBe(0);
    await view.act((actions) => actions.highlight('01HZZZZZZZZZZZZZZZZZZZZZZZ'));
    expect(view.data.highlightedIndex).toBe(0);
    await view.act((actions) => actions.highlightNext());
    await view.act((actions) => actions.setText('charity ride now'));
    expect(view.data.highlightedIndex).toBeLessThanOrEqual(0);
    await view.act((actions) => actions.setText(''));
    expect(view.data).toMatchObject({ highlighted: null, highlightedIndex: -1 });
  });

  it('"do it again" on a finished match makes a linked occurrence with the thought as its original', async () => {
    const { ids, facade } = world;
    const view = await open();
    await view.act((actions) => actions.begin('order compost again'));
    await view.until((data) => !data.matching && data.matches.some((match) => match.row.id === ids.items.compost));
    expect(view.data.matches.find((match) => match.row.id === ids.items.compost)).toMatchObject({ done: true });
    const outcome = await view.act((actions) => actions.again(ids.items.compost));
    if (outcome?.ok !== true || outcome.value === null || !('previous' in outcome.value)) throw new Error('no occurrence');
    const fresh = outcome.value.node;
    expect(fresh).toMatchObject({ title: 'Order compost', status: 'open', parentId: ids.topics.planting });
    expect(outcome.value.previous.id).toBe(ids.items.compost);
    const detail = await facade.read('getNode', { nodeId: fresh.id });
    expect(detail.thoughts.map((thought) => thought.text)).toEqual(['order compost again']);
    expect(detail.links.outgoing.map((entry) => entry.target?.id)).toEqual([ids.items.compost]);
    // Capture closed where it was, and the finished one counts no repeat.
    expect(view.data).toMatchObject({ open: false, draft: '' });
    expect((await node(ids.items.compost)).repeatCount).toBe(0);
    expect(world.runtime.undoable.get()).toMatchObject({ kind: 'operation', name: 'doAgain' });
  });

  it('makes a new area or a new topic from inside capture, and keeps what was typed', async () => {
    const view = await open();
    await view.act((actions) => actions.begin('borrow the ladder'));
    expect(view.data.newArea.kinds.find((kind) => kind.kind === 'asset')?.preview).toBe('Starts with Schedule, History, To buy, To-dos.');
    expect(view.data.typeChoices).toContain('task');
    const area = await view.act((actions) => actions.newArea({ title: 'House', state: 'current', kind: 'asset' }));
    if (!area.ok || area.value === null) throw new Error('no area');
    await view.until((data) => data.places.some((place) => place.id === area.value?.id));
    expect(view.data.places.find((place) => place.id === area.value.id)?.topics.map((topic) => topic.title)).toEqual(['Schedule', 'History', 'To buy', 'To-dos']);
    const topic = await view.act((actions) => actions.newTopic(area.value.id, 'Repairs'));
    if (!topic.ok || topic.value === null) throw new Error('no topic');
    await view.until((data) => data.places.find((place) => place.id === area.value?.id)?.topics.some((one) => one.id === topic.value?.id) === true);
    // Still open, with the words, and placing goes to the place just made.
    expect(view.data).toMatchObject({ open: true, draft: 'borrow the ladder', text: 'borrow the ladder' });
    const placed = await view.act((actions) => actions.placeNew({ kind: 'item', topicId: topic.value.id }));
    expect(placed?.ok).toBe(true);
    expect((await world.facade.read('getAreaTree', { areaId: area.value.id })).topics.find((one) => one.topic.id === topic.value.id)?.items.map((item) => item.node.title)).toEqual(['borrow the ladder']);
  });

  it('says a refusal is a refusal, and an answer that got no reply may have applied', async () => {
    const view = await open();
    await view.act((actions) => actions.begin('a thought'));
    const refused = await view.act((actions) => actions.same('01HZZZZZZZZZZZZZZZZZZZZZZZ'));
    expect(refused).toMatchObject({ ok: false, uncertain: false });
    expect(view.data).toMatchObject({ refusal: { code: 'not_found' }, uncertain: false });
    await view.act((actions) => actions.clearRefusal());
    expect(view.data).toMatchObject({ refusal: null, uncertain: false });
  });
});

describe('capture\'s own reads, when one fails', () => {
  /** A runtime whose copy answers everything except the reads named in `failing`, which get no answer and time out. */
  function partlyDeaf(): { runtime: AtlasRuntime; failing: Set<string>; close(): void } {
    const channel = createMemoryChannel();
    const failing = new Set<string>();
    const host = serveFacade({ engine: world.engine, db: world.db, viewer: 'user', post: channel.deliver, clock: () => world.now });
    channel.serve((request) => {
      const asked = request as { kind?: string; name?: string };
      return asked.kind === 'read' && failing.has(asked.name ?? '') ? undefined : host.handle(request);
    });
    // No retry by itself: the view's own `retry` is what is tried.
    const runtime = new AtlasRuntime({ facade: createFacadeClient(channel), channel, reads: { timeoutMs: 30, retry: { initialMs: 1e9, maxMs: 1e9, factor: 1 } } });
    runtime.start();
    return { runtime, failing, close: () => (runtime.stop(), host.close()) };
  }

  it('shows a failed matches read beside the matches, keeps what is typed, and recovers on retry', async () => {
    const copy = partlyDeaf();
    const view = await renderView(copy.runtime, () => useCaptureState(0));
    expect(view.data).toMatchObject({ matchesRead: { status: 'idle', error: null }, placesRead: { status: 'idle' }, againRead: { status: 'idle' } });
    await view.act((actions) => actions.begin());
    // Open with nothing typed: no matches are asked for.
    expect(view.data.matchesRead.status).toBe('idle');
    copy.failing.add('findMatches');
    await view.act((actions) => actions.setText('replace rear tire'));
    await view.until((data) => data.matchesRead.status === 'error');
    expect(view.data.matchesRead).toMatchObject({ status: 'error', error: { code: 'timeout' }, refreshing: false });
    // The view itself is still ready, the words are there, and the places are whole.
    expect(view.view.status).toBe('ready');
    expect(view.data).toMatchObject({ open: true, text: 'replace rear tire', draft: 'replace rear tire', matches: [], canAnswer: true, placesRead: { status: 'ready', error: null } });
    expect(view.data.places.map((area) => area.title)).toEqual(['Garden', 'Bike', 'Community choir', 'Recipes']);

    copy.failing.clear();
    act(() => view.data.matchesRead.retry());
    await view.until((data) => data.matchesRead.status === 'ready' && data.matches.length > 0);
    expect(view.data).toMatchObject({ matchesRead: { status: 'ready', error: null }, matching: false, draft: 'replace rear tire' });
    expect(view.data.matches[0]?.row.id).toBe(world.ids.items.rearTire);

    // A later failure keeps the matches found before it beside the error.
    copy.failing.add('findMatches');
    act(() => copy.runtime.reads.refresh(['findMatches']));
    await view.until((data) => data.matchesRead.status === 'error');
    expect(view.data.matches[0]?.row.id).toBe(world.ids.items.rearTire);
    expect(view.data.draft).toBe('replace rear tire');

    // "Decide later" is not held up by it.
    const later = await view.act((actions) => actions.later());
    expect(later?.ok).toBe(true);
    expect(view.data).toMatchObject({ open: false, draft: '', matchesRead: { status: 'idle' } });
    expect(await inbox()).toContain('replace rear tire');
    copy.close();
  });

  it('shows a failed area-tree read beside the placement, keeps what is typed, and recovers on retry', async () => {
    const copy = partlyDeaf();
    copy.failing.add('getAreaTree');
    const view = await renderView(copy.runtime, () => useCaptureState(0));
    await view.act((actions) => actions.begin('a new bell'));
    await view.until((data) => data.placesRead.status === 'error');
    expect(view.data.placesRead).toMatchObject({ status: 'error', error: { code: 'timeout' } });
    expect(view.view.status).toBe('ready');
    // Nothing to place into yet, and the words and the matches are untouched.
    expect(view.data).toMatchObject({ open: true, draft: 'a new bell', places: [], canAnswer: true });
    await view.until((data) => data.matchesRead.status === 'ready');

    copy.failing.clear();
    act(() => view.data.placesRead.retry());
    await view.until((data) => data.placesRead.status === 'ready');
    expect(view.data.places.map((area) => area.title)).toEqual(['Garden', 'Bike', 'Community choir', 'Recipes']);
    expect(view.data.draft).toBe('a new bell');

    // The list of areas failing is the same failure, and "Decide later" still stores the thought.
    copy.failing.add('listAreas');
    act(() => copy.runtime.reads.refresh(['listAreas']));
    await view.until((data) => data.placesRead.status === 'error');
    expect(view.data.places.map((area) => area.title)).toEqual(['Garden', 'Bike', 'Community choir', 'Recipes']);
    const later = await view.act((actions) => actions.later());
    expect(later?.ok).toBe(true);
    expect(await inbox()).toContain('a new bell');
    copy.close();
  });

  it('says so when the finished thing behind "do it again?" cannot be read', async () => {
    const { ids } = world;
    const copy = partlyDeaf();
    const view = await renderView(copy.runtime, () => useCaptureState(0));
    await view.act((actions) => actions.begin('compost again'));
    copy.failing.add('getNode');
    await view.act((actions) => actions.same(ids.items.compost));
    await view.until((data) => data.againRead.status === 'error');
    expect(view.data).toMatchObject({ open: true, again: null, againRead: { error: { code: 'timeout' } } });
    copy.failing.clear();
    act(() => view.data.againRead.retry());
    await view.until((data) => data.again !== null);
    expect(view.data).toMatchObject({ again: { row: { id: ids.items.compost } }, againRead: { status: 'ready' } });
    copy.close();
  });
});

describe('where a new thing goes', () => {
  it('starts from the first match’s home, else the first place, with the topic’s own type', async () => {
    const { ids } = world;
    const view = await open();
    await view.act((actions) => actions.begin('Sketch oak trees'));
    await view.until((data) => !data.matching && data.placesRead.status === 'ready');
    expect(choosePlace(view.data)).toMatchObject({ area: { id: ids.areas.garden }, topic: { id: ids.topics.planting }, itemType: 'task' });

    await view.act((actions) => actions.setText('replace rear tire'));
    await view.until((data) => !data.matching && data.matches[0]?.row.id === ids.items.rearTire);
    expect(choosePlace(view.data)).toMatchObject({ area: { id: ids.areas.bike }, topic: { id: ids.topics.maintenance } });
    // What is picked wins, and what is not picked follows from it.
    expect(choosePlace(view.data, { areaId: ids.areas.choir })).toMatchObject({ area: { id: ids.areas.choir }, topic: { id: ids.topics.people }, itemType: 'person' });
    expect(choosePlace(view.data, { areaId: ids.areas.choir, topicId: ids.topics.schedule, itemType: 'idea' })).toMatchObject({ topic: { id: ids.topics.schedule }, itemType: 'idea' });
    // A place that is not there is not swapped for another one.
    expect(choosePlace(view.data, { areaId: 'gone' })).toMatchObject({ area: null, topic: null });
    expect(choosePlace({ ...view.data, places: [], matches: [] })).toMatchObject({ area: null, topic: null });
  });

  it('says where each answer put the thought, and what to open', async () => {
    const { ids } = world;
    const view = await open();
    const answer = async (text: string, give: (actions: CaptureActions) => Promise<unknown>) => {
      await view.act((actions) => actions.begin(text));
      expect(view.data.placed).toBeNull();
      await view.act(give);
      return view.data.placed;
    };
    expect(await answer('tire', (a) => a.same(ids.items.rearTire))).toEqual({ message: 'Counted as a repeat (×1). Nothing new was created.', openId: ids.items.rearTire });
    expect(await answer('with a spare', (a) => a.partOf(ids.items.rearTire))).toEqual({ message: 'Added to the notes for “Replace the rear tire”.', openId: ids.items.rearTire });
    const related = await answer('check the rim', (a) => a.related(ids.items.rearTire));
    expect(related?.message).toBe('Created next to the related item, and linked to it.');
    expect((await node(related!.openId!)).title).toBe('check the rim');
    const fresh = await answer('hose reel', (a) => a.placeNew({ kind: 'item', topicId: ids.topics.toBuy, itemType: 'task' }));
    expect(fresh?.message).toBe('Placed in Garden › To buy.');
    expect((await node(fresh!.openId!)).title).toBe('hose reel');
    expect(await answer('later then', (a) => a.later())).toEqual({ message: 'Waiting in the Inbox.', openId: null });
    // An Inbox thought is said, and nothing is opened over the Inbox.
    await view.act((actions) => actions.beginFor(ids.thoughts.bikeBell));
    await view.act((actions) => actions.placeNew({ kind: 'item', topicId: ids.topics.maintenance, itemType: 'task' }));
    expect(view.data.placed).toEqual({ message: 'Placed in Bike › Maintenance.', openId: null });
  });

  it('says the repeat was counted when the answer to doing it again is no, and the new one when it is yes', async () => {
    const { ids } = world;
    const view = await open();
    const same = async () => {
      await view.act((actions) => actions.begin('compost'));
      await view.act((actions) => actions.same(ids.items.compost));
      await view.until((data) => data.again !== null);
      expect(view.data.placed).toBeNull();
    };
    await same();
    await view.act((actions) => actions.declineAgain());
    expect(view.data.placed).toMatchObject({ message: 'Counted as a repeat (×1). Nothing new was created.', openId: ids.items.compost });
    await same();
    await view.act((actions) => actions.doAgain());
    expect(view.data.placed?.message).toBe('New occurrence linked to the finished item.');
    expect(await node(view.data.placed!.openId!)).toMatchObject({ title: 'Order compost', status: 'open' });
  });

  it('names the match an answer was refused for, and none for an answer about no match', async () => {
    const { ids } = world;
    const view = await open();
    await view.act((actions) => actions.begin('something'));
    await world.runtime.run('trashNode', { nodeId: ids.items.rearTire });
    await view.act((actions) => actions.same(ids.items.rearTire));
    expect(view.data).toMatchObject({ open: true, answered: ids.items.rearTire });
    expect(view.data.refusal).not.toBeNull();
    await view.act((actions) => actions.placeNew({ kind: 'item', topicId: 'nowhere', itemType: 'task' }));
    expect(view.data.answered).toBeNull();
    expect(view.data.refusal).not.toBeNull();
  });
});

describe('searching for the match', () => {
  const link = 'https://example.org/p/4821';

  it('puts what the search finds in place of the automatic matches, and the answer is about what was typed', async () => {
    const { ids } = world;
    const view = await open();
    await view.act((actions) => actions.begin('charity ride'));
    await view.until((data) => data.matches.length > 1 && !data.matching);
    const own = view.data.matches.map((match) => match.row.id);
    await view.act((actions) => actions.highlightNext());
    await view.act((actions) => actions.setSearch(' replace rear tire '));
    await view.until((data) => !data.matching);
    const found = (await world.facade.read('findMatches', { text: 'replace rear tire', limit: 6 })).map((match) => match.node.id);
    expect(view.data.matches.map((match) => match.row.id)).toEqual(found);
    expect(view.data).toMatchObject({ search: ' replace rear tire ', text: 'charity ride', highlightedIndex: 0, highlighted: { row: { id: ids.items.rearTire } }, matchesRead: { status: 'ready' } });
    // Cleared: the thought's own are back at once, with none of the search's in between.
    await view.act((actions) => actions.setSearch(''));
    expect(view.data.matches.map((match) => match.row.id)).toEqual(own);
    expect(view.data.matching).toBe(false);

    await view.act((actions) => actions.setText(link));
    await view.act((actions) => actions.setSearch('replace rear tire'));
    await view.until((data) => !data.matching && data.highlighted?.row.id === ids.items.rearTire);
    const outcome = await view.act((actions) => actions.partOf(view.data.highlighted!.row.id));
    expect(outcome?.ok).toBe(true);
    expect((await node(ids.items.rearTire)).body).toContain(link);
    expect((await node(ids.items.rearTire)).body).not.toContain('replace rear tire');
    expect(thoughtsWith(link)).toBe(1);
    expect(thoughtsWith('replace rear tire')).toBe(0);
    expect(view.data).toMatchObject({ open: false, search: '', draft: '' });
  });

  it('answers an Inbox thought with a result, and the next one opens with no search', async () => {
    const { ids } = world;
    const view = await open();
    await view.act((actions) => actions.beginFor(ids.thoughts.bikeBell));
    await view.act((actions) => actions.setSearch('tomato seeds'));
    await view.until((data) => !data.matching && data.highlighted?.row.id === ids.items.tomatoSeeds);
    await view.act((actions) => actions.same(ids.items.tomatoSeeds));
    const thoughts = (await world.facade.read('getNode', { nodeId: ids.items.tomatoSeeds })).thoughts;
    expect(thoughts.map((thought) => thought.id)).toContain(ids.thoughts.bikeBell);
    expect(view.data).toMatchObject({ open: false, search: '' });

    await view.act((actions) => actions.beginFor(ids.thoughts.seedsAgain));
    expect(view.data.search).toBe('');
    // Neither closing nor "do it again?" keeps it, and nothing is searched for while either stands.
    await view.act((actions) => actions.setSearch('compost'));
    await view.until((data) => !data.matching && data.matches.some((match) => match.row.id === ids.items.compost));
    await view.act((actions) => actions.same(ids.items.compost));
    await view.until((data) => data.again !== null);
    await view.act((actions) => actions.setSearch('tire'));
    expect(view.data.search).toBe('');
    await view.act((actions) => actions.declineAgain());
    await view.act((actions) => actions.begin(link));
    await view.act((actions) => actions.setSearch('tire'));
    await view.act((actions) => actions.cancel());
    expect(view.data).toMatchObject({ open: false, search: '', draft: link });
    await view.act((actions) => actions.setSearch('tire'));
    expect(view.data.search).toBe('');
  });

  it('is "matching" until the matches shown are for the words in the search box', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useCaptureState(300));
    await view.act((actions) => actions.beginFor(ids.thoughts.seedsAgain));
    await view.until((data) => !data.matching && data.matches[0]?.row.id === ids.items.tomatoSeeds);
    await view.act((actions) => actions.setSearch('replace rear tire'));
    expect(view.data).toMatchObject({ matching: true, highlighted: { row: { id: ids.items.tomatoSeeds } } });
    await view.until((data) => !data.matching);
    expect(view.data.highlighted?.row.id).toBe(ids.items.rearTire);
    await view.act((actions) => actions.setSearch('order compost'));
    expect(view.data).toMatchObject({ matching: true, highlighted: { row: { id: ids.items.rearTire } } });
    await view.until((data) => !data.matching);
    expect(view.data.highlighted?.row.id).toBe(ids.items.compost);
    // Cleared while newer words were still waited out.
    await view.act((actions) => actions.setSearch('order compost now'));
    await view.act((actions) => actions.setSearch(''));
    expect(view.data).toMatchObject({ matching: false, highlighted: { row: { id: ids.items.tomatoSeeds } } });
  });
});
