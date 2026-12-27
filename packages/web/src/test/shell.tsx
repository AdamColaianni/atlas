import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { serveFacade } from '@atlas/sync';
import { AtlasRuntime, CaptureProvider, Router, createFacadeClient, createMemoryChannel, forgetDevicePreferences, formatHash, type Route } from '../index.js';
import { providers } from './render.js';
import { createWorld, type World } from './world.js';
import { Shell } from '../app/App.js';

/** The whole app over a seeded copy, at one address. */
export async function openShell({
  at = { name: 'next' },
  selected = null,
  world = createWorld(),
  runtime = world.runtime,
}: { at?: Route; selected?: string | null; world?: World; runtime?: AtlasRuntime } = {}) {
  // Closing a panel goes back in history, which jsdom does a moment later: let the last test's step back arrive first.
  await new Promise((resolve) => setTimeout(resolve, 10));
  window.history.replaceState(null, '', formatHash(at, selected));
  forgetDevicePreferences();
  const router = new Router(window);
  render(
    <CaptureProvider delayMs={0}>
      <Shell />
    </CaptureProvider>,
    { wrapper: providers(runtime, router) },
  );
  await waitFor(() => {
    if (!document.querySelector('#view h1') || document.querySelector('#view .loading, #nav:not(:has(.area))')) throw Error('The screen is not in yet.');
  });
  return { world, router };
}
export const node = async (world: World, nodeId: string) => (await world.facade.read('getNode', { nodeId })).node;
/** A key as the browser sends it: to whatever has focus. Returns whether its default was left to happen. */
export const press = (key: string, more: object = {}) => {
  let left = true;
  act(() => {
    const target = document.activeElement ?? document.body;
    left = fireEvent.keyDown(target, { key, ...more });
    fireEvent.keyUp(target, { key, ...more });
  });
  return left;
};
/** The button that is the row itself, in a section when one is named. */
export const row = (title: string, section?: string) => {
  const scope = section ? within(screen.getByRole('region', { name: section })) : within(document.getElementById('view')!);
  return scope.getByText(title, { selector: '.core *, .core' }).closest('button')!;
};
export const focus = (element: HTMLElement) => act(() => element.focus());
/** Presses a button as a person at the keyboard does: focus first. */
export const use = (element: HTMLElement) => {
  focus(element);
  fireEvent.click(element);
};
export const button = (label: string, within_: HTMLElement = document.body) => within(within_).getByText<HTMLButtonElement>(label, { selector: 'button' });
export const panel = () => document.getElementById('detail')!;
export const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
export const settle = (ms = 40) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
/** `arrow`: opened with the arrow button beside the field, not with Enter in it. */
export async function capture(text: string, arrow = false) {
  type('Capture a thought', text);
  focus(screen.getByLabelText('Capture a thought'));
  if (arrow) use(screen.getByLabelText('Review thought'));
  else fireEvent.submit(screen.getByLabelText('Capture a thought').closest('form')!);
  const dialog = await screen.findByRole('dialog');
  await waitFor(() => {
    if (/Looking for matches|Loading/.test(dialog.textContent)) throw Error('Still matching.');
  });
  return dialog;
}
export const noDialog = () =>
  waitFor(() => {
    if (document.querySelector('.dlg')) throw Error('A dialog is open.');
  });
/** The same copy, reached by a page whose answers can be lost: a change then applies and its outcome is not known. */
export function losingAnswers(world: World) {
  const channel = createMemoryChannel();
  let lost = false;
  const host = serveFacade({
    engine: world.engine,
    db: world.db,
    viewer: 'user',
    post: (message) => {
      if (!lost || message.kind !== 'reply') channel.deliver(message);
    },
    clock: () => world.now,
  });
  channel.serve((request) => host.handle(request));
  const runtime = new AtlasRuntime({ facade: createFacadeClient(channel), channel, timeoutMs: 40, reads: { timeoutMs: 40 } });
  runtime.start();
  return {
    runtime,
    lose: (on: boolean) => {
      lost = on;
    },
    close: () => {
      runtime.stop();
      host.close();
    },
  };
}
