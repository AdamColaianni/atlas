import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { CaptureProvider, Router, formatHash, type Route, type AtlasRuntime, type MemoryChannel } from '../index.js';
import { providers } from '../test/render.js';
import { CopyStatus } from '../ui/feedback.js';
import { Capture } from './Capture.js';

// Exercise the real read, retry and copy connection on the way into each screen.
export async function enter(
  world: { runtime: AtlasRuntime; channel: MemoryChannel; host: { handle: (request: unknown) => void }; settle: () => Promise<void> },
  route: Route,
  children: ReactNode,
) {
  window.history.replaceState(null, '', formatHash(route));
  const router = new Router(window);
  let fail = true;
  world.channel.serve((request) => {
    if (fail && request && typeof request === 'object' && 'name' in request && request.name === 'getSettings' && 'id' in request) {
      fail = false;
      world.channel.deliver({ kind: 'reply', id: request.id, ok: false, error: { code: 'invalid_input', message: 'Read interrupted.' } });
    } else world.host.handle(request);
  });
  render(
    <CaptureProvider delayMs={0}>
      <CopyStatus />
      <div id="view">{children}</div>
      <Capture />
    </CaptureProvider>,
    { wrapper: providers(world.runtime, router) },
  );
  screen.getByText(/Loading /);
  fireEvent.click(await screen.findByText('Retry'));
  await waitFor(() => {
    if (screen.queryByText(/Loading |Read interrupted/)) throw Error('Read still pending');
  });
  await act(() => world.settle());
  act(() => world.channel.setLink(false));
  screen.getAllByText(/reach the local copy/);
  await act(async () => {
    world.channel.setLink(true);
    await world.settle();
  });
  return router;
}
export const click = (label: string) => fireEvent.click(screen.getByText(label, { selector: 'button' }));
export const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
