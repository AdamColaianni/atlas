import { act, renderHook, waitFor, type RenderHookResult } from '@testing-library/react';
import type { ReactNode } from 'react';
import { AtlasProvider } from '../data/hooks.js';
import type { AtlasRuntime } from '../data/runtime.js';
import { InteractionProvider } from '../interaction/interaction.js';
import { Router, RouterProvider } from '../routing/router.js';
import type { ViewModel } from '../views/shapes.js';

/** The providers every hook lives under, around a test's hook or component. */
export function providers(runtime: AtlasRuntime, router: Router = new Router(window)): (props: { children: ReactNode }) => ReactNode {
  return function Providers({ children }) {
    return (
      <AtlasProvider runtime={runtime}>
        <RouterProvider router={router}>
          <InteractionProvider>{children}</InteractionProvider>
        </RouterProvider>
      </AtlasProvider>
    );
  };
}

type Ready<V> = V extends { status: 'ready' } ? V : never;

export interface RenderedView<Data, Actions> {
  /** The view model as of now. Throws unless it is ready. */
  readonly view: Ready<ViewModel<Data, Actions>>;
  readonly data: Data;
  readonly actions: Actions;
  readonly rendered: RenderHookResult<ViewModel<Data, Actions>, unknown>;
  /** Runs an action and waits until the view has settled again. */
  act<T>(run: (actions: Actions) => Promise<T> | T): Promise<T>;
  /** Waits until the data satisfies a check. */
  until(check: (data: Data) => boolean): Promise<Data>;
}

/** Renders a view-model hook over a runtime and waits until its data is in. */
export async function renderView<Data, Actions>(runtime: AtlasRuntime, hook: () => ViewModel<Data, Actions>, wrapper = providers(runtime)): Promise<RenderedView<Data, Actions>> {
  const rendered = renderHook(hook, { wrapper });
  const current = (): Ready<ViewModel<Data, Actions>> => {
    const view = rendered.result.current;
    if (view.status !== 'ready') throw new Error(`The view is ${view.status}${view.status === 'error' ? `: ${view.error.code} ${view.error.message}` : ''}.`);
    return view as Ready<ViewModel<Data, Actions>>;
  };
  const settled = (): Promise<void> => waitFor(() => {
    const view = current();
    if (view.refreshing) throw new Error('The view is still refreshing.');
  });
  await settled();
  return {
    get view() {
      return current();
    },
    get data() {
      return current().data;
    },
    get actions() {
      return rendered.result.current.actions;
    },
    rendered,
    async act(run) {
      let result!: Awaited<ReturnType<typeof run>>;
      await act(async () => {
        result = await run(rendered.result.current.actions);
        // Let the change notice arrive and the reads it touches start again.
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await settled();
      return result;
    },
    async until(check) {
      await waitFor(() => {
        if (!check(current().data)) throw new Error('The data does not satisfy the check yet.');
      });
      return current().data;
    },
  };
}
