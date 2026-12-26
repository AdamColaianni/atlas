import { useLayoutEffect, useState } from 'react';
import type { ViewModel } from '../index.js';
import { ReadStatus } from '../ui/feedback.js';

type Request = { button: HTMLButtonElement; last: Element | null };

export function usePaging(view: ViewModel<unknown, unknown>, label: string) {
  const [request, setRequest] = useState<Request | null>(null);

  useLayoutEffect(() => {
    if (!request || view.refreshing || (view.data && view.error)) return;
    const { button, last } = request;
    // Continue from the first new row only if focus hasn't moved elsewhere.
    const next = last?.nextElementSibling;
    const focused = document.activeElement === button || (!button.isConnected && document.activeElement === document.body);
    if (focused && next instanceof HTMLElement && next !== button) {
      (next.querySelector('summary') ?? next).focus({ preventScroll: true });
    }
    setRequest(null);
  }, [request, view.data, view.error, view.refreshing]);

  function more(id: string, text: string, load: () => void) {
    const here = request?.button.id === id;
    return (
      <button
        type="button"
        id={id}
        className="more"
        style={{ overflowAnchor: 'none' }}
        aria-disabled={view.refreshing}
        aria-live="polite"
        onClick={({ currentTarget }) => {
          if (view.refreshing) return;
          setRequest({ button: currentTarget, last: currentTarget.previousElementSibling });
          load();
        }}
      >
        {here && view.refreshing ? 'Loading…' : here && view.error ? 'Couldn’t load more. Retry' : text}
      </button>
    );
  }

  // A failed page retries in place, without a second control above the list.
  return { more, status: request && view.data ? null : <ReadStatus view={view} label={label} /> };
}
