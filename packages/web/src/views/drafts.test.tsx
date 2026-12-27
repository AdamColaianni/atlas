// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { forgetDevicePreferences, opensPlaced } from '../data/device.js';
import { FORM_DRAFT, formKey } from '../data/form-drafts.js';
import { AtlasRuntime } from '../data/runtime.js';
import { useFormDraft } from '../data/use-form-draft.js';
import { createFacadeClient } from '../facade/client.js';
import { createMemoryChannel } from '../facade/memory-channel.js';
import { providers, renderView, type RenderedView } from '../test/render.js';
import { createFlakyWorld, createWorld, made, type World } from '../test/world.js';
import { serveFacade } from '@atlas/sync';
import { CAPTURE_DRAFT } from '../data/capture-draft.js';
import { choosePlace, destinationOf, topicFor, useCaptureState, type CaptureActions, type CaptureData } from './capture.js';
import { entriesStillThere, listFormKey } from './lists.js';
import { usePeriodActions } from './periods.js';
import { useSettingsView } from './settings.js';

/** What is typed and not saved: it is there after the app was closed, it goes when it is done with, and it leaves the device before text is erased. */

const stored = new Map<string, string>();
let stuck = false;
const storage = {
  getItem: (key: string): string | null => stored.get(key) ?? null,
  setItem: (key: string, value: string): void => void stored.set(key, value),
  removeItem: (key: string): void => {
    if (!stuck) stored.delete(key);
  },
};
const had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

let world: World;
const opened: (() => void)[] = [];
beforeEach(() => {
  stored.clear();
  stuck = false;
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  world = createWorld();
});
afterEach(() => {
  cleanup();
  for (const close of opened.splice(0)) close();
  world.close();
  if (had !== undefined) Object.defineProperty(globalThis, 'localStorage', had);
});

/** The app closed and opened again on the same copy: a new page, which holds only what the device's storage does. */
function reopened(): AtlasRuntime {
  cleanup();
  forgetDevicePreferences();
  const channel = createMemoryChannel();
  const host = serveFacade({ engine: world.engine, db: world.db, viewer: 'user', post: channel.deliver, clock: () => world.now });
  channel.serve((request) => host.handle(request));
  const facade = createFacadeClient(channel);
  const runtime = new AtlasRuntime({ facade, channel });
  runtime.start();
  opened.push(() => {
    runtime.stop();
    facade.close();
    host.close();
  });
  return runtime;
}

const settled = (): Promise<void> => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
const capture = (runtime: AtlasRuntime): Promise<RenderedView<CaptureData, CaptureActions>> => renderView(runtime, () => useCaptureState(0));
const inbox = async (): Promise<string[]> => (await world.facade.read('listInbox')).map((thought) => thought.text);
const events = async (): Promise<number> => (await world.facade.read('listVisibleEvents', { limit: 5000 })).length;

describe('the thought being typed', () => {
  it('is there after the app was closed, also when capture was cancelled, and is no data', async () => {
    const before = await events();
    const first = await capture(world.runtime);
    await first.act((actions) => actions.begin());
    await first.act((actions) => actions.setText('oil the  gate hinges'));
    await first.act((actions) => actions.cancel());
    const second = await capture(reopened());
    expect(second.data).toMatchObject({ open: false, draft: 'oil the  gate hinges' });
    expect(await events()).toBe(before);

    await second.act((actions) => actions.begin());
    await second.act((actions) => actions.later());
    expect(await inbox()).toContain('oil the  gate hinges');
    expect(stored.has(`atlas.${CAPTURE_DRAFT}`)).toBe(false);
    expect((await capture(reopened())).data.draft).toBe('');
  });

  it('is gone once it was placed, and once it was discarded', async () => {
    const { ids } = world;
    const view = await capture(world.runtime);
    await view.act((actions) => actions.begin('hose reel'));
    expect(stored.get(`atlas.${CAPTURE_DRAFT}`)).toContain('hose reel');
    await view.act((actions) => actions.placeNew({ kind: 'item', topicId: ids.topics.toBuy }));
    expect(stored.has(`atlas.${CAPTURE_DRAFT}`)).toBe(false);
    await view.act((actions) => actions.begin('never mind'));
    await view.act((actions) => actions.discard());
    expect(stored.has(`atlas.${CAPTURE_DRAFT}`)).toBe(false);
  });

  it('is stored once when the app was closed before the answer came', async () => {
    const flaky = await createFlakyWorld();
    try {
      const view = await capture(flaky.runtime);
      await view.act((actions) => actions.begin('order seed trays'));
      flaky.loseAnswers();
      await act(async () => {
        void view.actions.later();
        await flaky.settle();
      });
      // It is on the copy, no answer came, and the draft on the device holds the id it went out under.
      expect(JSON.parse(stored.get(`atlas.${CAPTURE_DRAFT}`) ?? '{}')).toMatchObject({ text: 'order seed trays', opId: expect.any(String) });
      cleanup();
      forgetDevicePreferences();
      const again = await capture(flaky.world.runtime);
      await again.until((data) => data.draft === '');
      expect(stored.has(`atlas.${CAPTURE_DRAFT}`)).toBe(false);
      const texts = (await flaky.world.facade.read('listInbox')).map((thought) => thought.text);
      expect(texts.filter((text) => text === 'order seed trays')).toHaveLength(1);
    } finally {
      flaky.close();
    }
  });
});

describe('a form', () => {
  const form = (runtime: AtlasRuntime, key: string) => renderHook(() => useFormDraft(key), { wrapper: providers(runtime) });
  const saved = { title: 'Tools', notes: '' };

  it('begins with what was typed after the app was closed, and with nothing once it was saved or cancelled', async () => {
    const { ids } = world;
    const key = formKey.edit(ids.items.shears);
    const before = await events();
    const first = form(world.runtime, key);
    act(() => first.result.current.keep(saved, { ...saved, notes: 'left shelf' }));
    const runtime = reopened();
    const second = form(runtime, key);
    expect(second.result.current).toMatchObject({ kept: true, values: { notes: 'left shelf' } });
    expect(await events()).toBe(before);

    // Refused: it stays. Saved: it goes.
    const now = { ...saved, notes: 'left shelf' };
    await act(() => second.result.current.submit(now, () => runtime.run('editNode', { nodeId: ids.items.shears, body: 'x'.repeat(200_000) })));
    expect(second.result.current.kept).toBe(true);
    await act(() => second.result.current.submit(now, () => runtime.run('editNode', { nodeId: ids.items.shears, body: now.notes })));
    expect(second.result.current.kept).toBe(false);
    expect(stored.has(`atlas.${FORM_DRAFT}`)).toBe(false);

    act(() => second.result.current.keep(saved, { ...saved, title: 'Hand tools' }));
    act(() => second.result.current.drop());
    expect(form(reopened(), key).result.current.kept).toBe(false);
  });

  it('makes a thing once, also when the app was closed before the answer came', async () => {
    const flaky = await createFlakyWorld();
    try {
      const now = { title: 'Allotment' };
      const first = form(flaky.runtime, formKey.area);
      act(() => first.result.current.keep({ title: '' }, now));
      flaky.loseAnswers();
      await act(async () => {
        void first.result.current.submit(now, (opId) => flaky.runtime.run('createArea', { title: now.title, areaKind: 'area' }, { opId }));
        await flaky.settle();
      });
      cleanup();
      forgetDevicePreferences();
      const { runtime, facade } = flaky.world;
      const later = new AtlasRuntime({ facade });
      const second = form(later, formKey.area);
      await settled();
      // It was made, so its form begins empty.
      expect(second.result.current.kept).toBe(false);
      expect((await runtime.read('listAreas')).filter(({ area }) => area.title === 'Allotment')).toHaveLength(1);
      later.stop();
    } finally {
      flaky.close();
    }
  });

  it('goes on with the period it made when scheduling to it was refused', async () => {
    const { ids, runtime } = world;
    const period = { title: 'Autumn 2027', startDate: '2027-09-01', endDate: '2027-11-30' };
    const hook = renderHook(() => ({ draft: useFormDraft(formKey.periodFor('0000000000000000000000GONE')), periods: usePeriodActions() }), { wrapper: providers(runtime) });
    const make = (nodeId: string) => act(() => hook.result.current.draft.submit(period, (opId) => hook.result.current.periods.createAndSelect(nodeId, period, { opId })));
    expect(await make('0000000000000000000000GONE')).toMatchObject({ ok: false });
    expect(await make(ids.items.brake)).toMatchObject({ ok: true });
    expect((await runtime.read('listPeriods')).filter((one) => one.title === period.title)).toHaveLength(1);
  });

  it('is off the device before a scrub is sent, and goes when it was about what was erased', async () => {
    const { ids, runtime } = world;
    const thoughtId = ids.thoughts.bikeBell;
    const words = form(runtime, formKey.words(thoughtId));
    act(() => words.result.current.keep({ text: 'new bell for the bike' }, { text: 'new bell for the bike, code 4711' }));
    expect(stored.get(`atlas.${FORM_DRAFT}`)).toContain('4711');
    const seen: boolean[] = [];
    world.channel.serve((request) => {
      if ((request as { name?: string }).name === 'scrubThought') seen.push(stored.has(`atlas.${FORM_DRAFT}`));
      world.host.handle(request);
    });
    await act(async () => void (await runtime.run('scrubThought', { thoughtId })));
    expect(seen).toEqual([false]);
    expect(words.result.current.kept).toBe(false);
    expect([...stored.values()].join()).not.toContain('4711');
  });

  it('comes back to the device when nothing was erased, and nothing is erased while it cannot leave', async () => {
    const { ids, runtime } = world;
    const edit = form(runtime, formKey.edit(ids.items.shears));
    act(() => edit.result.current.keep(saved, { ...saved, notes: 'half typed' }));
    await act(async () => void (await runtime.run('scrubThought', { thoughtId: '0000000000000000000000GONE' })));
    expect(stored.get(`atlas.${FORM_DRAFT}`)).toContain('half typed');

    stuck = true;
    let outcome: unknown;
    await act(async () => {
      outcome = await runtime.run('scrubThought', { thoughtId: ids.thoughts.bikeBell });
    });
    expect(outcome).toMatchObject({ ok: false, uncertain: false, error: { code: 'draft_stays' } });
    expect(await inbox()).toContain('new bell for the bike');
  });
});

describe('erased text and the drafts', () => {
  const SECRET = 'gate code 4711';
  const form = (runtime: AtlasRuntime, key: string) => renderHook(() => useFormDraft(key), { wrapper: providers(runtime) });
  const everything = (): string => [...stored.values()].join('\n');
  const capturedSecret = async (): Promise<string> => made(await world.runtime.run('captureThought', { text: SECRET, matchLimit: 0 })).thought.id;

  it('is in no draft after a scrub, whichever was typed last and whatever it is about', async () => {
    const { ids, runtime } = world;
    const thoughtId = await capturedSecret();
    made(await runtime.run('editNode', { nodeId: ids.items.shears, body: `left shelf, ${SECRET}` }));
    // About the place scrubbed with it; about nothing in the scrub, and holding the text; and one that has nothing to do with it.
    const notes = form(runtime, formKey.edit(ids.items.shears));
    const other = form(runtime, formKey.edit(ids.items.brake));
    const words = form(runtime, formKey.words(thoughtId));
    const free = form(runtime, formKey.area);
    act(() => free.result.current.keep({ title: '' }, { title: 'Allotment' }));
    act(() => other.result.current.keep({ notes: '' }, { notes: 'the GATE CODE 4711 again' }));
    act(() => words.result.current.keep({ text: SECRET }, { text: 'the gate' }));
    act(() => notes.result.current.keep({ notes: `left shelf, ${SECRET}` }, { notes: 'right shelf' }));
    await act(async () => void made(await runtime.run('scrubThought', { thoughtId, also: [{ kind: 'node_body', id: ids.items.shears }] })));
    expect([notes, other, words, free].map((one) => one.result.current.kept)).toEqual([false, false, false, true]);
    act(() => free.result.current.keep({ title: '' }, { title: 'Allotments' }));
    expect(everything()).not.toMatch(/4711/);
    expect(everything()).toContain('Allotments');
  });

  it('is not written back when the draft of another form is dropped', async () => {
    const { ids, runtime } = world;
    const first = form(runtime, formKey.edit(ids.items.shears));
    const second = form(runtime, formKey.edit(ids.items.brake));
    act(() => first.result.current.keep({ notes: '' }, { notes: 'one' }));
    act(() => second.result.current.keep({ notes: '' }, { notes: 'two' }));
    stored.clear();
    act(() => first.result.current.drop());
    expect(stored.has(`atlas.${FORM_DRAFT}`)).toBe(false);
  });

  it('gives every draft back when nothing was erased', async () => {
    const { ids, runtime } = world;
    const thoughtId = await capturedSecret();
    const view = await capture(runtime);
    await view.act((actions) => actions.begin(`${SECRET} please`));
    const words = form(runtime, formKey.words(thoughtId));
    act(() => words.result.current.keep({ text: SECRET }, { text: 'the gate' }));
    world.channel.serve((request) => {
      const { kind, id, name } = request as { kind: string; id: number; name?: string };
      if (kind === 'run' && name === 'scrubThought') world.channel.deliver({ kind: 'reply', id, ok: false, error: { code: 'forbidden', message: 'No.' } });
      else world.host.handle(request);
    });
    const outcome = await act(() => runtime.run('scrubThought', { thoughtId, also: [{ kind: 'node_body', id: ids.items.shears }] }));
    expect(outcome).toMatchObject({ ok: false, uncertain: false });
    expect(words.result.current.values).toEqual({ text: 'the gate' });
    expect(stored.get(`atlas.${FORM_DRAFT}`)).toContain('the gate');
    expect(view.data.draft).toBe(`${SECRET} please`);
    expect(stored.get(`atlas.${CAPTURE_DRAFT}`)).toContain(SECRET);
  });

  it('leaves capture when "Decide later" lost its answer and the thought was scrubbed', async () => {
    const flaky = await createFlakyWorld();
    try {
      const view = await capture(flaky.runtime);
      await view.act((actions) => actions.begin(SECRET));
      flaky.loseAnswers();
      await act(async () => {
        void view.actions.later();
        await flaky.settle();
      });
      expect(stored.get(`atlas.${CAPTURE_DRAFT}`)).toContain(SECRET);
      cleanup();
      forgetDevicePreferences();
      const { runtime, facade } = flaky.world;
      const thought = (await facade.read('listInbox')).find((one) => one.text === SECRET)!;
      // Reworded meanwhile: only the operation id still says that they are the same.
      made(await runtime.run('editThought', { thoughtId: thought.id, text: 'the gate' }));
      const seen: boolean[] = [];
      flaky.world.channel.serve((request) => {
        if ((request as { name?: string }).name === 'scrubThought') seen.push(stored.has(`atlas.${CAPTURE_DRAFT}`));
        flaky.world.host.handle(request);
      });
      made(await runtime.run('scrubThought', { thoughtId: thought.id }));
      expect(seen).toEqual([false]);
      expect(everything()).not.toContain('4711');
      expect((await capture(runtime)).data.draft).toBe('');
    } finally {
      flaky.close();
    }
  });

  it('leaves the open capture field too, and other words stay', async () => {
    const thoughtId = await capturedSecret();
    const view = await capture(world.runtime);
    await view.act((actions) => actions.begin(`note: ${SECRET}!`));
    await view.act(async () => void made(await world.runtime.run('scrubThought', { thoughtId })));
    expect(view.data.draft).toBe('');
    await view.act((actions) => actions.setText('hose reel'));
    await view.act(async () => void made(await world.runtime.run('scrubThought', { thoughtId: world.ids.thoughts.bikeBell })));
    expect(view.data.draft).toBe('hose reel');
    expect(stored.get(`atlas.${CAPTURE_DRAFT}`)).toContain('hose reel');
  });

  it('goes when another device scrubbed what a draft was started from', async () => {
    const { ids, runtime } = world;
    const thoughtId = await capturedSecret();
    made(await runtime.run('editNode', { nodeId: ids.items.shears, body: SECRET }));
    const notes = form(runtime, formKey.edit(ids.items.shears));
    const other = form(runtime, formKey.edit(ids.items.brake));
    act(() => other.result.current.keep({ title: 'Brake', notes: '' }, { title: 'Brakes', notes: '' }));
    act(() => notes.result.current.keep({ notes: SECRET }, { notes: `${SECRET}, side door` }));
    world.engine.run('scrubThought', { thoughtId, also: [{ kind: 'node_body', id: ids.items.shears }] });
    await act(async () => {
      world.channel.deliver({ kind: 'change', notice: { source: 'server', changed: [], everything: true, failing: [], answered: [], fastPath: false } });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(notes.result.current.kept).toBe(false);
    expect(other.result.current.kept).toBe(true);
    expect(everything()).not.toContain('4711');
  });
});

describe('a draft over a saved value that changed since', () => {
  it('says so for each field, with both texts, until the user chose', () => {
    const { ids } = world;
    const key = formKey.edit(ids.items.shears);
    const first = renderHook(() => useFormDraft(key), { wrapper: providers(world.runtime) });
    act(() => first.result.current.keep({ title: 'Shears', notes: 'left shelf' }, { title: 'Big shears', notes: 'left shelf, oi' }));
    const { result } = renderHook(() => useFormDraft(key), { wrapper: providers(reopened()) });
    const saved = { title: 'Shears', notes: 'left shelf\nblade is blunt' };
    expect(result.current.fields({ title: 'Shears', notes: 'left shelf' })).toMatchObject({ title: { changedSince: false }, notes: { changedSince: false } });
    expect(result.current.fields(saved)).toEqual({
      title: { typed: 'Big shears', saved: 'Shears', began: 'Shears', changedSince: false },
      notes: { typed: 'left shelf, oi', saved: 'left shelf\nblade is blunt', began: 'left shelf', changedSince: true },
    });
    // Typing on over the newer value does not settle it.
    act(() => result.current.keep(saved, { title: 'Big shears', notes: 'left shelf, oiled' }));
    expect(result.current.fields(saved)['notes']).toMatchObject({ typed: 'left shelf, oiled', changedSince: true });
    act(() => result.current.keepTyped('notes', saved.notes));
    expect(result.current.fields(saved)['notes']?.changedSince).toBe(false);
    expect(result.current.fields({ ...saved, notes: 'gone again' })['notes']?.changedSince).toBe(true);
    // The saved one taken: the field leaves the draft.
    act(() => result.current.keep(saved, { title: 'Big shears', notes: saved.notes }));
    expect(Object.keys(result.current.fields(saved))).toEqual(['title']);
  });
});

describe('what a draft is kept for', () => {
  it('is one selection, one list, or a new list, and only entries still there', () => {
    expect(listFormKey({ selected: ['b', 'a'] })).toBe(listFormKey({ selected: ['a', 'b'] }));
    expect(new Set([listFormKey({}), listFormKey({ listId: 'a' }), listFormKey({ selected: ['a'] }), listFormKey({ selected: ['a', 'b'] })]).size).toBe(4);
    expect(entriesStillThere(['c', 'gone', 'a'], [{ id: 'a' }, { id: 'b' }, { id: 'c' }])).toEqual(['c', 'a']);
    expect(entriesStillThere(['a'], null)).toBeNull();
  });
});

describe('what is typed on a device that becomes another one', () => {
  const typed = async (runtime: AtlasRuntime): Promise<void> => {
    const { result } = renderHook(() => useFormDraft(formKey.area), { wrapper: providers(runtime) });
    const view = await capture(runtime);
    await view.act((actions) => actions.begin('hose reel'));
    act(() => result.current.keep({ title: '' }, { title: 'Allotment' }));
    expect(stored.has(`atlas.${CAPTURE_DRAFT}`) && stored.has(`atlas.${FORM_DRAFT}`)).toBe(true);
  };
  const nothingStored = (): void => {
    expect(stored.has(`atlas.${CAPTURE_DRAFT}`)).toBe(false);
    expect(stored.has(`atlas.${FORM_DRAFT}`)).toBe(false);
  };

  it('goes when its token is replaced', async () => {
    const paired = createWorld({ hostCalls: () => ({ serverUrl: 'https://atlas.example.com', tokenSet: true }) });
    try {
      await typed(paired.runtime);
      await act(async () => void (await paired.runtime.host('getConnection')));
      expect(stored.has(`atlas.${FORM_DRAFT}`)).toBe(true);
      await act(async () => void (await paired.runtime.host('replaceDeviceToken', { token: 'atlas_new' })));
      nothingStored();
      expect(paired.runtime.forms.of(formKey.area)).toBeNull();
    } finally {
      paired.close();
    }
  });

  it('leaves the storage when the copy is replaced by a fresh one, and goes on in the page', async () => {
    const { runtime, channel } = world;
    await typed(runtime);
    await act(async () => {
      channel.deliver({ kind: 'change', notice: { source: 'snapshot', changed: [], everything: true, failing: [], answered: [], fastPath: false } });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    nothingStored();
    expect(runtime.forms.of(formKey.area)?.values).toEqual({ title: 'Allotment' });
  });

  it('goes when the app opens on a copy that is another device', async () => {
    await typed(world.runtime);
    await settled();
    expect((await capture(reopened())).data.draft).toBe('hose reel');
    await settled();
    stored.set('atlas.draft.device', '01HZZZZZZZZZZZZZZZZZZZZZZY');
    const runtime = reopened();
    await settled();
    nothingStored();
    expect(runtime.forms.of(formKey.area)).toBeNull();
  });
});

describe('"Open the new item after placing a thought"', () => {
  it('is on until it is switched off on this device, and never syncs', async () => {
    const { ids, runtime } = world;
    const before = await events();
    const settings = await renderView(runtime, () => useSettingsView());
    expect(settings.data.openPlaced).toBe(true);
    await settings.act((actions) => actions.setOpenPlaced(false));
    expect(settings.data.openPlaced).toBe(false);
    expect(await events()).toBe(before);
    expect(JSON.stringify(await world.facade.read('getSettings'))).not.toMatch(/open.?placed/i);

    const view = await capture(reopened());
    expect(opensPlaced()).toBe(false);
    await view.act((actions) => actions.begin('hose reel'));
    await view.act((actions) => actions.placeNew({ kind: 'item', topicId: ids.topics.toBuy }));
    expect(view.data.placed).toEqual({ message: 'Placed in Garden › To buy.', openId: null });
  });
});

describe('a thought that names an area or a topic', () => {
  const offered = async (text: string, nodeId: string) => {
    const view = await capture(world.runtime);
    await view.act((actions) => actions.begin(text));
    await view.until((data) => !data.matching && data.placesRead.status === 'ready' && data.matches.some((match) => match.row.id === nodeId));
    const match = view.data.matches.find((one) => one.row.id === nodeId)!;
    return { view, match };
  };

  it('is put in that topic at once, as a task, and leaves the field empty', async () => {
    const { ids } = world;
    const { view, match } = await offered('maintenance', ids.topics.maintenance);
    expect(view.data.hasDestinations).toBe(true);
    expect(destinationOf(view.data, match)).toEqual({ label: 'Put in this topic', picked: false, available: true });
    const outcome = await view.act((actions) => actions.putIn(ids.topics.maintenance));
    const node = outcome?.ok === true && outcome.value !== null && 'node' in outcome.value ? outcome.value.node : null;
    expect(node).toMatchObject({ kind: 'item', title: 'maintenance', itemType: 'task', topicId: ids.topics.maintenance });
    expect(view.data).toMatchObject({ open: false, draft: '', placed: { message: 'Placed in Bike › Maintenance.', openId: node?.id } });
    // Escape, and capture opened again, bring nothing back.
    await view.act((actions) => actions.cancel());
    await view.act((actions) => actions.begin());
    expect(view.data).toMatchObject({ open: true, draft: '', text: '' });
    expect(stored.has(`atlas.${CAPTURE_DRAFT}`)).toBe(false);
    expect(await inbox()).not.toContain('maintenance');
  });

  it('is put in that area, in the topic for things to do, or in one for the type picked', async () => {
    const { runtime } = world;
    const area = made(await runtime.run('createArea', { title: 'Orchard', areaKind: 'role', starterTopics: true }));
    const { view } = await offered('orchard', area.id);
    await view.act((actions) => actions.putIn(area.id));
    expect(view.data).toMatchObject({ open: false, draft: '', placed: { message: 'Placed in Orchard › To-dos.' } });
    await view.act((actions) => actions.begin('orchard'));
    await view.until((data) => !data.matching && data.matches.some((match) => match.row.id === area.id));
    await view.act((actions) => actions.choose({ itemType: 'idea' }));
    await view.act((actions) => actions.putIn(area.id));
    expect(view.data.placed?.message).toBe('Placed in Orchard › Ideas.');
  });

  it('gets the type picked, else the topic’s own, else task', async () => {
    const { runtime } = world;
    const area = made(await runtime.run('createArea', { title: 'Orchard', areaKind: 'work' }));
    const plans = made(await runtime.run('createTopic', { areaId: area.id, title: 'Grafting plans', defaultType: 'idea' }));
    const typeOf = async (text: string, nodeId: string, itemType?: 'fact') => {
      const { view } = await offered(text, nodeId);
      if (itemType) await view.act((actions) => actions.choose({ itemType }));
      const outcome = await view.act((actions) => actions.putIn(nodeId));
      return outcome?.ok === true && outcome.value !== null && 'node' in outcome.value ? outcome.value.node.itemType : null;
    };
    expect(await typeOf('grafting plans', plans.id)).toBe('idea');
    expect(await typeOf('grafting plans', plans.id, 'fact')).toBe('fact');
    // The area's only topic holds ideas.
    expect(await typeOf('orchard', area.id)).toBe('idea');
    expect(await typeOf('orchard', area.id, 'fact')).toBe('fact');
  });

  it('never goes to a topic of the area that is a finished project, archived, or in the trash', async () => {
    const { runtime } = world;
    const area = made(await runtime.run('createArea', { title: 'Orchard', areaKind: 'work' }));
    const topic = async (title: string, isProject = false) => made(await runtime.run('createTopic', { areaId: area.id, title, isProject })).id;
    await runtime.run('markDone', { nodeId: await topic('Old fence', true) });
    await runtime.run('archiveNode', { nodeId: await topic('Old notes') });
    await runtime.run('trashNode', { nodeId: await topic('To-dos') });
    const { view, match } = await offered('orchard', area.id);
    const before = await events();
    await view.act((actions) => actions.putIn(area.id));
    // None is left: nothing is stored, and no topic is suggested in the fields.
    expect(await events()).toBe(before);
    expect(view.data).toMatchObject({ open: true, busy: false, draft: 'orchard' });
    expect(destinationOf(view.data, match)).toMatchObject({ picked: true });
    expect(choosePlace(view.data, view.data.choice)).toMatchObject({ area: { id: area.id }, topic: null });
    await topic('New fence', true);
    await view.act((actions) => actions.putIn(area.id));
    expect(view.data.placed?.message).toBe('Placed in Orchard › New fence.');
  });

  it('stores nothing for an area with no topics, and picks it so that one can be made', async () => {
    const area = made(await world.runtime.run('createArea', { title: 'Orchard', areaKind: 'work' }));
    const { view, match } = await offered('orchard', area.id);
    const before = await events();
    await view.act((actions) => actions.putIn(area.id));
    expect(await events()).toBe(before);
    expect(view.data).toMatchObject({ open: true, busy: false, draft: 'orchard', choice: { areaId: area.id } });
    expect(destinationOf(view.data, match)).toMatchObject({ picked: true });
  });

  it('keeps the words when it is closed with nothing done', async () => {
    const { view } = await offered('maintenance', world.ids.topics.maintenance);
    await view.act((actions) => actions.cancel());
    expect(view.data).toMatchObject({ open: false, draft: 'maintenance' });
    expect((await capture(reopened())).data.draft).toBe('maintenance');
  });

  it('goes to a topic of its type before a project, and to the first topic when none is of it', () => {
    const topic = (title: string, defaultType: 'task' | 'fact' | null, isProject = false) => ({ id: title, title, isProject, defaultType });
    expect(topicFor([topic('Move', 'task', true), topic('Facts', 'fact'), topic('Loose', null), topic('To-dos', 'task')], 'task')?.title).toBe('To-dos');
    expect(topicFor([topic('Move', 'task', true), topic('Facts', 'fact'), topic('Loose', null)], 'task')?.title).toBe('Loose');
    expect(topicFor([topic('Facts', 'fact'), topic('Move', 'task', true)], 'task')?.title).toBe('Facts');
    expect(topicFor([], 'task')).toBeNull();
  });
});
