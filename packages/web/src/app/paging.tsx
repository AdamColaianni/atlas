import { useLayoutEffect, useRef, useState } from 'react';
import type { ViewModel } from '../index.js';
import { Quiet } from '../ui/controls.js';
import { ReadStatus } from '../ui/feedback.js';
import { Icon } from '../ui/icons.js';

/** How many rows a section shows until the rest is asked for. */
export const SECTION_LIMIT = 5;

/** Which sections of a screen show all their rows, and the control after a section's last row that shows or folds the rest. */
export function useFolds<Section extends string>() {
  const [open, setOpen] = useState<Partial<Record<Section, boolean>>>({});
  const toggled = useRef<{ button: HTMLButtonElement; last: Element | null } | null>(null);

  useLayoutEffect(() => {
    if (!toggled.current) return;
    const { button, last } = toggled.current;
    toggled.current = null;
    if (button.getAttribute('aria-expanded') === 'false') {
      button.parentElement!.scrollIntoView?.({ block: 'nearest' });
    } else if (button === document.activeElement) {
      // Continue at the first new row without scrolling the earlier ones away.
      const first = last?.nextElementSibling as HTMLElement;
      (first.matches('[data-cursor]') ? first : (first.querySelector<HTMLElement>('[data-cursor], summary') ?? first)).focus({ preventScroll: true });
    }
  }, [open]);

  const unfold = (section: Section) => setOpen((now) => ({ ...now, [section]: true }));
  const shown = <Row,>(section: Section, rows: readonly Row[]) => (open[section] ? rows : rows.slice(0, SECTION_LIMIT));
  function toggle(section: Section, count: number) {
    if (count <= SECTION_LIMIT) return null;
    const all = !!open[section];
    return (
      <Quiet
        data-changes-fold=""
        aria-expanded={all}
        onClick={({ currentTarget }) => {
          toggled.current = { button: currentTarget, last: currentTarget.previousElementSibling };
          setOpen({ ...open, [section]: !all });
        }}
      >
        <Icon name={all ? 'up' : 'down'} />
        {all ? 'Show recent' : 'Show all ' + count}
      </Quiet>
    );
  }
  return { open, unfold, shown, toggle };
}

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
