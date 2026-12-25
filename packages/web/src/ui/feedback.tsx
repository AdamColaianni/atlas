import { useState, useRef, useEffect, type ReactNode } from 'react';
import { refusalText, useCopyLink, type CaptureRead, type ActionResult, type RunOutcome, type ViewModel } from '../index.js';
import { Icon } from './icons.js';

export type Outcome = ActionResult | RunOutcome | null;
type Failure = Extract<ActionResult, { ok: false }>;

export function Problem({ failure }: { failure: Pick<Failure, 'error' | 'uncertain'> }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [failure.error]);
  return failure.uncertain ? (
    <div ref={ref} role="status" className="notice unknown">
      <Icon name="open" />
      No answer came back. This change may have applied. Check the item or its history before repeating it.
    </div>
  ) : (
    <div ref={ref} role="status" className="notice">
      <Icon name="deadline" />
      {refusalText(failure.error)}
    </div>
  );
}

/** How long the note at the foot of the screen stays. */
const TOAST_MS = 2600;
/** Says one thing at the foot of the screen for a moment. A new `notice` object says it again. */
export function Toast({ notice }: { notice: { readonly message: string } | null }) {
  const [shown, setShown] = useState<typeof notice>(null);
  useEffect(() => {
    setShown(notice);
    if (!notice) return undefined;
    const timer = setTimeout(() => setShown(null), TOAST_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  return (
    <div id="toast" role="status" className={shown ? 'on' : ''}>
      {shown?.message}
    </div>
  );
}

/** One instance per row, dialog or group of related controls. */
export function useAction() {
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  async function run(action: () => Promise<Outcome>, done?: () => void) {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const result = await action();
      if (result?.ok) done?.();
      else if (result) setFailure(result);
    } finally {
      setBusy(false);
    }
  }
  return { run, busy, clear: () => setFailure(null), uncertain: failure?.uncertain ?? false, problem: failure && <Problem failure={failure} /> };
}

export function CopyStatus({ header = false }: { header?: boolean }) {
  const link = useCopyLink();
  return link === 'unreachable' ? (
    <div role="status" className={header ? 'signal disconnected' : 'notice'}>
      <Icon name="offline" />
      <span>Can’t reach the local copy. Reconnecting…</span>
    </div>
  ) : null;
}

export function ReadStatus({ view, label, children }: { view: ViewModel<unknown, unknown> | CaptureRead; label: string; children?: ReactNode }) {
  const link = useCopyLink();
  if (view.error && link !== 'unreachable')
    return (
      <div className="notice" role="status">
        <span>
          Couldn’t {'data' in view && view.data ? 'refresh' : 'load'} {label}. {refusalText(view.error)}
        </span>
        <button className="sectionlink" onClick={view.retry}>
          Retry
        </button>
      </div>
    );
  if (view.status !== 'loading') return null;
  return (
    <div className="loading" role="status">
      Loading {label}…{children}
    </div>
  );
}
