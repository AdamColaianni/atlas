import { Component, useEffect, useReducer, useState, type ComponentType, type ReactNode } from 'react';

type Failed = (retry: () => void) => ReactNode;

/** Holds an error thrown while its children render, so nothing outside it goes away. */
export class Boundary extends Component<{ children: ReactNode; failed: Failed }, { broken: boolean }> {
  override state = { broken: false };
  static getDerivedStateFromError() {
    return { broken: true };
  }
  retry = () => this.setState({ broken: false });
  override render() {
    return this.state.broken ? this.props.failed(this.retry) : this.props.children;
  }
}

export function Broken({ what, retry }: { what: string; retry: () => void }) {
  return (
    <div className="notice" role="status">
      <span>Couldn’t show {what}. Nothing you saved is affected.</span>
      <button className="sectionlink" onClick={retry}>
        Retry
      </button>
    </div>
  );
}

/**
 * A part of the app whose code is fetched apart from the rest. `load` fetches it once and keeps the answer; a fetch that
 * fails is forgotten, so the next call tries again.
 *
 * This does not use React's `lazy` and `Suspense`: after showing a fallback React waits 300 ms before it reveals what
 * replaced it, which held every screen's first visit behind "Loading…" for that long.
 */
export type Code<P> = { Part: ComponentType<P> | null; load: () => Promise<ComponentType<P>> };
export function code<P>(load: () => Promise<{ default: ComponentType<P> }>): Code<P> {
  let fetching: Promise<ComponentType<P>> | null = null;
  const made: Code<P> = {
    Part: null,
    load: () =>
      (fetching ??= load().then(
        (module) => (made.Part = module.default),
        (error: unknown) => {
          fetching = null;
          throw error;
        },
      )),
  };
  return made;
}

/** Fetches the code of parts before they are asked for, so their first showing does not wait. A failure here is left for the showing to report. */
export function warm(parts: Iterable<{ load: () => Promise<unknown> }>): void {
  for (const part of parts) part.load().catch(() => {});
}

function Fetched<P extends object>({ of, props, loading }: { of: Code<P>; props: P; loading: ReactNode }) {
  const [got, setGot] = useState<{ Part: ComponentType<P> } | { error: unknown } | null>(() => (of.Part ? { Part: of.Part } : null));
  useEffect(() => {
    if (of.Part) return;
    let shown = true;
    of.load().then(
      (Part) => shown && setGot({ Part }),
      (error: unknown) => shown && setGot({ error }),
    );
    return () => {
      shown = false;
    };
  }, [of]);
  if (got === null) return loading;
  if ('error' in got) throw got.error;
  return <got.Part {...props} />;
}

/** Shows such a part. When its code does not arrive, or it fails while rendering, it alone says so, and Retry fetches and renders it again. */
export function Loaded<P extends object>({
  of,
  props,
  loading,
  failed,
}: {
  of: Code<P>;
  props: P;
  loading: ReactNode;
  failed: Failed;
}) {
  const [attempt, again] = useReducer((count: number) => count + 1, 0);
  return (
    <Boundary
      failed={(retry) =>
        failed(() => {
          again();
          retry();
        })
      }
    >
      <Fetched key={attempt} of={of} props={props} loading={loading} />
    </Boundary>
  );
}
