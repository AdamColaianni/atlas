// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { serveFacade } from '@atlas/sync';
import { createFacadeClient } from '../facade/client.js';
import { createMemoryChannel } from '../facade/memory-channel.js';
import { useDropRunner } from '../interaction/use-drop.js';
import { providers } from '../test/render.js';
import { createWorld, type World } from '../test/world.js';
import { SKIP, useAtlas, useCopyLink, useRead, useReadMany, useRun, useSyncMark } from './hooks.js';
import { AtlasRuntime, outcomeKind } from './runtime.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});

function Count({ label }: { readonly label: string }): ReactNode {
  const inbox = useRead('listInbox');
  return <p data-testid={label}>{inbox.data?.length ?? inbox.status}</p>;
}

describe('useRead', () => {
  it('shares one read between components, and refreshes both after a change', async () => {
    const Wrapper = providers(world.runtime);
    render(
      <Wrapper>
        <Count label="a" />
        <Count label="b" />
      </Wrapper>,
    );
    expect(screen.getByTestId('a').textContent).toBe('loading');
    await waitFor(() => expect(screen.getByTestId('a').textContent).toBe('3'));
    expect(screen.getByTestId('b').textContent).toBe('3');
    const fetched = world.runtime.reads.fetches;
    // One fetch served both, plus the provider's own check of the date.
    expect(fetched).toBeLessThanOrEqual(2);

    await act(async () => {
      await world.runtime.run('captureThought', { text: 'one more', matchLimit: 0 });
    });
    await waitFor(() => expect(screen.getByTestId('a').textContent).toBe('4'));
    expect(screen.getByTestId('b').textContent).toBe('4');
  });

  it('keeps the last data while a newer copy is on its way', async () => {
    const hook = renderHook(() => useRead('listInbox'), { wrapper: providers(world.runtime) });
    await waitFor(() => expect(hook.result.current.status).toBe('ready'));
    const seen: { refreshing: boolean; length: number | undefined }[] = [];
    const stop = world.runtime.reads.subscribe('listInbox', undefined, () => {
      const snapshot = world.runtime.reads.snapshot('listInbox');
      seen.push({ refreshing: snapshot.refreshing, length: snapshot.data?.length });
    });
    await act(async () => {
      await world.runtime.run('captureThought', { text: 'one more', matchLimit: 0 });
      await world.settle();
    });
    stop();
    expect(seen[0]).toEqual({ refreshing: true, length: 3 });
    expect(seen[seen.length - 1]).toEqual({ refreshing: false, length: 4 });
  });

  it('does not refresh a read the change could not have touched', async () => {
    const hook = renderHook(() => ({ aliases: useRead('listAliases'), inbox: useRead('listInbox') }), { wrapper: providers(world.runtime) });
    await waitFor(() => expect(hook.result.current.inbox.status).toBe('ready'));
    const aliases = hook.result.current.aliases.data;
    await act(async () => {
      await world.runtime.run('captureThought', { text: 'one more', matchLimit: 0 });
      await world.settle();
    });
    await waitFor(() => expect(hook.result.current.inbox.data).toHaveLength(4));
    expect(hook.result.current.aliases.data).toBe(aliases);
  });

  it('keeps the same object when a refresh brings the same data, so nothing renders again', async () => {
    const hook = renderHook(() => useRead('listAliases'), { wrapper: providers(world.runtime) });
    await waitFor(() => expect(hook.result.current.status).toBe('ready'));
    const before = hook.result.current.data;
    await act(async () => {
      world.runtime.reads.refreshAll();
      await world.settle();
    });
    expect(hook.result.current.data).toBe(before);
  });

  it('skips a read until it has an input, and follows the input', async () => {
    const { ids } = world;
    const hook = renderHook(({ nodeId }: { nodeId: string | null }) => useRead('getNode', nodeId === null ? SKIP : { nodeId }), {
      wrapper: providers(world.runtime),
      initialProps: { nodeId: null as string | null },
    });
    await world.settle();
    expect(hook.result.current.status).toBe('loading');
    hook.rerender({ nodeId: ids.items.brake });
    await waitFor(() => expect(hook.result.current.data?.node.title).toBe('Fix the squeaky brake'));
    hook.rerender({ nodeId: ids.items.maria });
    await waitFor(() => expect(hook.result.current.data?.node.title).toBe('Maria (alto section lead)'));
  });

  it('gives a failed read as an error with the code, not as an exception', async () => {
    const hook = renderHook(() => useRead('getNode', { nodeId: '01HZZZZZZZZZZZZZZZZZZZZZZZ' }), { wrapper: providers(world.runtime) });
    await waitFor(() => expect(hook.result.current.status).toBe('error'));
    expect(hook.result.current.error?.code).toBe('not_found');
  });

  it('reads several inputs of one read at once', async () => {
    const { ids } = world;
    const inputs = [{ areaId: ids.areas.garden }, { areaId: ids.areas.bike }];
    const hook = renderHook(() => useReadMany('getAreaTree', inputs), { wrapper: providers(world.runtime) });
    await waitFor(() => expect(hook.result.current.every((one) => one.status === 'ready')).toBe(true));
    expect(hook.result.current.map((one) => one.data?.area.title)).toEqual(['Garden', 'Bike']);
  });
});

describe('answers that arrive together', () => {
  it('render the page once for the whole burst, and an answer in a later turn renders it again', async () => {
    const { ids } = world;
    const inputs = [{ areaId: ids.areas.garden }, { areaId: ids.areas.bike }];
    const nodes = Object.values(ids.items).map((nodeId) => ({ nodeId }));
    let renders = 0;
    function Page(): ReactNode {
      renders++;
      const trees = useReadMany('getAreaTree', inputs);
      const details = useReadMany('getNode', nodes);
      const inbox = useRead('listInbox');
      const aliases = useRead('listAliases');
      const all = [...trees, ...details, inbox, aliases];
      return (
        <p data-testid="page">
          {all.filter((read) => read.status === 'ready').length} of {all.length}, {inbox.data?.length ?? 'no'} thoughts{inbox.refreshing ? ', refreshing' : ''}
        </p>
      );
    }
    const Wrapper = providers(world.runtime);
    const sent = world.runtime.reads.fetches;
    render(
      <Wrapper>
        <Page />
      </Wrapper>,
    );
    const reads = nodes.length + 4;
    expect(reads).toBeGreaterThan(12);
    expect(screen.getByTestId('page').textContent).toBe(`0 of ${reads}, no thoughts`);
    const mounted = renders;
    await act(async () => {
      await world.settle();
    });
    // Every read was sent and answered by itself, and the page rendered once for all of them.
    expect(world.runtime.reads.fetches - sent).toBeGreaterThanOrEqual(reads);
    expect(screen.getByTestId('page').textContent).toBe(`${reads} of ${reads}, 3 thoughts`);
    expect(renders - mounted).toBe(1);

    // A later turn: the reads a change touches are marked at once, and their answers render once more.
    const before = renders;
    await act(async () => {
      await world.runtime.run('captureThought', { text: 'one more', matchLimit: 0 });
      await world.settle();
    });
    expect(screen.getByTestId('page').textContent).toBe(`${reads} of ${reads}, 4 thoughts`);
    expect(renders - before).toBe(2);
  });
});

describe('useRun', () => {
  it('returns the result, or the refusal as a value it also keeps', async () => {
    const { ids } = world;
    const hook = renderHook(() => useRun(), { wrapper: providers(world.runtime) });
    let done: Awaited<ReturnType<typeof hook.result.current.run<'markDone'>>> | undefined;
    await act(async () => {
      done = await hook.result.current.run('markDone', { nodeId: ids.items.rearTire });
    });
    expect(done?.ok).toBe(true);
    expect(hook.result.current.refusal).toBeNull();
    expect(hook.result.current.busy).toBe(false);

    await act(async () => {
      done = await hook.result.current.run('markDone', { nodeId: '01HZZZZZZZZZZZZZZZZZZZZZZZ' });
    });
    expect(done?.ok).toBe(false);
    expect(hook.result.current.refusal?.code).toBe('not_found');
    act(() => hook.result.current.clearRefusal());
    expect(hook.result.current.refusal).toBeNull();
  });

  it('is busy while an operation is on its way', async () => {
    const hook = renderHook(() => useRun(), { wrapper: providers(world.runtime) });
    let running: Promise<unknown> = Promise.resolve();
    act(() => {
      running = hook.result.current.run('captureThought', { text: 'x', matchLimit: 0 });
    });
    expect(hook.result.current.busy).toBe(true);
    await act(async () => {
      await running;
    });
    expect(hook.result.current.busy).toBe(false);
  });

  it('the same call made twice in one tick runs once, and both callers get its outcome', async () => {
    const { ids } = world;
    const hook = renderHook(() => useRun(), { wrapper: providers(world.runtime) });
    const items = async (): Promise<number> => (await world.facade.read('search', { query: 'double click kettle' })).length;
    let outcomes: unknown[] = [];
    await act(async () => {
      const { run, runBatch } = hook.result.current;
      outcomes = await Promise.all([
        run('createItem', { topicId: ids.topics.toBuy, title: 'double click kettle' }),
        run('createItem', { topicId: ids.topics.toBuy, title: 'double click kettle' }),
        runBatch('Archive one', [{ name: 'archiveNode', input: { nodeId: ids.items.brake } }]),
        runBatch('Archive one', [{ name: 'archiveNode', input: { nodeId: ids.items.brake } }]),
      ]);
    });
    expect(outcomes[0]).toBe(outcomes[1]);
    expect(outcomes[2]).toBe(outcomes[3]);
    expect(outcomes[2]).toMatchObject({ ok: true, refused: 0 });
    expect(await items()).toBe(1);
    expect(hook.result.current.busy).toBe(false);
    // A different call is its own, and the same call later runs again.
    await act(async () => {
      await hook.result.current.run('createItem', { topicId: ids.topics.toBuy, title: 'double click kettle' });
    });
    expect(await items()).toBe(2);
  });
});

describe('a change whose outcome is not known', () => {
  /** A runtime whose copy acts on every request and, while muted, says nothing back. */
  function quietCopy(): { runtime: AtlasRuntime; mute(on: boolean): void; close(): void } {
    const channel = createMemoryChannel();
    let muted = false;
    const host = serveFacade({ engine: world.engine, db: world.db, viewer: 'user', post: (message) => (muted && (message as { kind: string }).kind === 'reply' ? undefined : channel.deliver(message)), clock: () => world.now });
    channel.serve((request) => host.handle(request));
    const runtime = new AtlasRuntime({ facade: createFacadeClient(channel), channel, timeoutMs: 40, reads: { timeoutMs: 40 } });
    return { runtime, mute: (on) => void (muted = on), close: () => host.close() };
  }

  it('is kept apart from a refusal: "this may have applied", with the id to try again under', async () => {
    const { ids } = world;
    const copy = quietCopy();
    const hook = renderHook(() => useRun(), { wrapper: providers(copy.runtime) });
    // A rule's refusal: nothing changed, and it is a refusal.
    await act(async () => {
      await hook.result.current.run('markDone', { nodeId: '01HZZZZZZZZZZZZZZZZZZZZZZZ' });
    });
    expect(hook.result.current).toMatchObject({ refusal: { code: 'not_found' }, uncertain: null });

    // The copy applies it and the answer never comes.
    copy.mute(true);
    let lost: Awaited<ReturnType<typeof hook.result.current.run<'renameNode'>>> | undefined;
    await act(async () => {
      lost = await hook.result.current.run('renameNode', { nodeId: ids.items.brake, title: 'Renamed without an answer' });
    });
    expect(lost).toMatchObject({ ok: false, uncertain: true });
    expect(outcomeKind(lost ?? { ok: true })).toBe('uncertain');
    // Not shown as refused: it did apply.
    expect(hook.result.current.refusal).toBeNull();
    expect(hook.result.current.uncertain).toMatchObject({ error: { code: 'timeout' }, operation: 'renameNode', opId: lost?.opId });
    expect((await world.facade.read('getNode', { nodeId: ids.items.brake })).node.title).toBe('Renamed without an answer');

    // Trying again under the same id cannot run it twice: the copy says it has it, and that is "applied".
    copy.mute(false);
    let again: Awaited<ReturnType<typeof hook.result.current.run<'renameNode'>>> | undefined;
    await act(async () => {
      again = await hook.result.current.run('renameNode', { nodeId: ids.items.brake, title: 'Renamed without an answer' }, { opId: lost?.opId ?? '' });
    });
    expect(again).toMatchObject({ ok: true, opId: lost?.opId });
    expect(outcomeKind(again ?? { ok: false })).toBe('applied');
    const renames = (await world.facade.read('listVisibleEventsForNode', { nodeId: ids.items.brake })).filter((event) => event.op === 'node.rename');
    expect(renames).toHaveLength(1);
    expect(hook.result.current).toMatchObject({ refusal: null, uncertain: null });

    // A batch with an operation that got no answer is uncertain too, and a drop says so.
    copy.mute(true);
    const drop = renderHook(() => useDropRunner(), { wrapper: providers(copy.runtime) });
    let dropped: Awaited<ReturnType<typeof drop.result.current.run>> | undefined;
    await act(async () => {
      dropped = await drop.result.current.run({ ok: true, calls: [{ name: 'archiveNode', input: { nodeId: ids.items.brake } }] }, 'Archive');
    });
    expect(dropped).toMatchObject({ status: 'uncertain', error: { code: 'timeout' } });
    expect(drop.result.current.uncertain?.operation).toBe('archiveNode');
    act(() => hook.result.current.clearRefusal());
    copy.close();
  });

  it('reads as refused, applied, or uncertain', () => {
    expect(outcomeKind({ ok: true })).toBe('applied');
    expect(outcomeKind({ ok: false, uncertain: false })).toBe('refused');
    expect(outcomeKind({ ok: false })).toBe('refused');
    expect(outcomeKind({ ok: false, uncertain: true })).toBe('uncertain');
  });
});

describe('a batch whose steps depend on each other', () => {
  it('runs them in one batch, hands each outcome to the next, and undoes them together', async () => {
    const { ids, runtime } = world;
    const hook = renderHook(() => useRun(), { wrapper: providers(runtime) });
    let outcome: Awaited<ReturnType<typeof hook.result.current.runBatchWith>> | undefined;
    await act(async () => {
      outcome = await hook.result.current.runBatchWith('Make a topic and put an item in it', async (step) => {
        const made = await step({ name: 'createTopic', input: { areaId: ids.areas.bike, title: 'Lights' } });
        if (!made.ok || made.value === null) return;
        await step({ name: 'createItem', input: { topicId: (made.value as { id: string }).id, title: 'Rear light' } });
      });
    });
    expect(outcome).toMatchObject({ ok: true, refused: 0 });
    expect(outcome?.ok === true && outcome.outcomes).toHaveLength(2);
    const lights = (await world.facade.read('getAreaTree', { areaId: ids.areas.bike })).topics.find((topic) => topic.topic.title === 'Lights');
    expect(lights?.items.map((item) => item.node.title)).toEqual(['Rear light']);
    expect(runtime.undoable.get()).toMatchObject({ kind: 'batch', summary: 'Make a topic and put an item in it' });
    await act(async () => {
      await runtime.undoLast();
    });
    expect((await world.facade.read('getAreaTree', { areaId: ids.areas.bike })).topics.map((topic) => topic.topic.title)).not.toContain('Lights');

    // Steps that all fail leave nothing to undo, and the first refusal is kept.
    await act(async () => {
      outcome = await hook.result.current.runBatchWith('Nothing', async (step) => {
        await step({ name: 'archiveNode', input: { nodeId: '01HZZZZZZZZZZZZZZZZZZZZZZZ' } });
      });
    });
    expect(outcome).toMatchObject({ ok: true, refused: 1 });
    expect(hook.result.current.refusal?.code).toBe('not_found');
    expect(runtime.undoable.get()).toBeNull();
  });
});

describe('sync state', () => {
  it('exposes the mark and nothing else', async () => {
    const hook = renderHook(() => useSyncMark(), { wrapper: providers(world.runtime) });
    await waitFor(() => expect(hook.result.current).toBe('offline'));
    for (const [status, mark] of [
      ['live', 'connected'],
      ['needs-update', 'needs-update'],
      ['signed-out', 'signed-out'],
      ['catching-up', 'connected'],
    ] as const) {
      // What the copy sends when its state changes, counts and all; only the mark comes out.
      act(() => world.channel.deliver({ kind: 'state', state: { status, pending: 7, lastError: null, held: 2 } }));
      await waitFor(() => expect(hook.result.current).toBe(mark));
    }
    // A stop the screens have words for comes out as its own mark; any other stop is offline.
    for (const [code, mark] of [
      ['ahead_of_server', 'server-behind'],
      ['wrong_server', 'wrong-server'],
      ['wrong_device', 'offline'],
    ] as const) {
      act(() => world.channel.deliver({ kind: 'state', state: { status: 'error', pending: 7, lastError: { code, message: 'made up' }, held: 0 } }));
      await waitFor(() => expect(hook.result.current).toBe(mark));
    }
    expect(typeof hook.result.current).toBe('string');
  });

  it('useAtlas hands back the runtime itself, which holds nothing of the sync engine (see runtime.test.ts)', () => {
    const hook = renderHook(() => useAtlas(), { wrapper: providers(world.runtime) });
    expect(hook.result.current).toBe(world.runtime);
    for (const name of ['facade', 'failing', 'state', 'onState', 'retryHeld']) expect(name in hook.result.current, name).toBe(false);
  });

  it('says when the copy itself cannot be reached, and reads everything again when it is back', async () => {
    const hook = renderHook(() => ({ linked: useCopyLink(), inbox: useRead('listInbox') }), { wrapper: providers(world.runtime) });
    await waitFor(() => expect(hook.result.current.inbox.status).toBe('ready'));
    expect(hook.result.current.linked).toBe('reachable');
    act(() => world.channel.setLink(false));
    expect(hook.result.current.linked).toBe('unreachable');
    // A change made while the page could not hear of it.
    world.engine.run('captureThought', { text: 'while away', matchLimit: 0 });
    await world.settle();
    expect(hook.result.current.inbox.data).toHaveLength(3);
    act(() => world.channel.setLink(true));
    expect(hook.result.current.linked).toBe('reachable');
    await waitFor(() => expect(hook.result.current.inbox.data).toHaveLength(4));
  });
});
