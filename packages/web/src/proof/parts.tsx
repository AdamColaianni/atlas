import { createContext, useCallback, useContext, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import type { NodeActions, NodeRow, ViewModel } from '../index.js';
import { Link, useNavigation, type Selection } from '../index.js';

/**
 * Parts of the proof page. The proof page shows that every view model's
 * data arrives and every action runs. It has no look and is not the app:
 * the screens replace it.
 */

// ---------------------------------------------------------------- outcome

type Reporter = (label: string, result: unknown) => void;
const ReportContext = createContext<Reporter>(() => undefined);

/** Says in words what became of an action, whatever shape its outcome has. */
export function describeOutcome(result: unknown): string {
  if (result === null || result === undefined) return 'nothing to do';
  if (typeof result !== 'object') return 'done';
  const one = result as { ok?: boolean; error?: { code: string; message: string }; refused?: number; status?: string; reason?: string; uncertain?: boolean };
  if (one.status === 'not_offered') return `not offered (${one.reason ?? ''})`;
  // No answer came: it may have applied. Never worded as a refusal.
  if ((one.status === 'uncertain' || one.uncertain === true) && one.error) return `this may have applied (${one.error.code}): ${one.error.message}`;
  if (one.status === 'refused' && one.error) return `refused (${one.error.code}): ${one.error.message}`;
  if (one.ok === false && one.error) return `refused (${one.error.code}): ${one.error.message}`;
  if (typeof one.refused === 'number' && one.refused > 0) return `done, ${one.refused} refused`;
  return 'done';
}

export function ReportProvider({ children }: { readonly children: ReactNode }): ReactNode {
  const [line, setLine] = useState('');
  const report = useCallback<Reporter>((label, result) => setLine(`${label}: ${describeOutcome(result)}`), []);
  return (
    <ReportContext.Provider value={report}>
      {children}
      <p role="status" data-testid="outcome">
        {line}
      </p>
    </ReportContext.Provider>
  );
}

/** Runs an action and reports what came back. */
export function useAct(): (label: string, run: () => unknown) => void {
  const report = useContext(ReportContext);
  return useCallback(
    (label, run) => {
      void Promise.resolve()
        .then(run)
        .then(
          (result) => report(label, result),
          (error: unknown) => report(label, { ok: false, error: { code: 'thrown', message: String(error) } }),
        );
    },
    [report],
  );
}

/** One action as a plain button. */
export function Act({ label, run, disabled }: { readonly label: string; readonly run: () => unknown; readonly disabled?: boolean }): ReactNode {
  const act = useAct();
  return (
    <button type="button" disabled={disabled} onClick={() => act(label, run)}>
      {label}
    </button>
  );
}

/** One action that takes a line of text, as a plain form. */
export function TextAct({
  label,
  run,
  initial = '',
  placeholder,
  keep = false,
}: {
  readonly label: string;
  readonly run: (text: string) => unknown;
  readonly initial?: string;
  readonly placeholder?: string;
  /** Keep the text after it ran (a rename); otherwise the field empties (an add). */
  readonly keep?: boolean;
}): ReactNode {
  const act = useAct();
  const [text, setText] = useState(initial);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    act(label, () => run(text));
    if (!keep) setText('');
  };
  return (
    <form onSubmit={submit}>
      <label>
        {label} <input value={text} placeholder={placeholder} onChange={(event) => setText(event.target.value)} />
      </label>
      <button type="submit">{label}</button>
    </form>
  );
}

/** One action that takes a choice, as a plain form. */
export function ChoiceAct<T extends string>({
  label,
  choices,
  run,
}: {
  readonly label: string;
  readonly choices: readonly { readonly value: T; readonly label: string }[];
  readonly run: (value: T) => unknown;
}): ReactNode {
  const act = useAct();
  const [value, setValue] = useState<T | ''>('');
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (value !== '') act(label, () => run(value));
      }}
    >
      <label>
        {label}{' '}
        <select value={value} onChange={(event) => setValue(event.target.value as T | '')}>
          <option value="">…</option>
          {choices.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" disabled={value === ''}>
        {label}
      </button>
    </form>
  );
}

// ------------------------------------------------------------------ plain

/** Raw core objects a view model carries beside its own fields; left out of a dump, which would repeat them. */
const RAW = new Set(['node', 'thought', 'list', 'period', 'row', 'span', 'spans']);

/** Any piece of a view model's data, as text: the plainest proof that it arrives. */
export function Plain({ label, value, testId }: { readonly label: string; readonly value: unknown; readonly testId?: string }): ReactNode {
  return (
    <details data-testid={testId}>
      <summary>{label}</summary>
      <pre>{JSON.stringify(value, (key, inner: unknown) => (RAW.has(key) ? undefined : inner), 1)}</pre>
    </details>
  );
}

// ------------------------------------------------------------- view model

/** Shows a view model's state, and its data once it is there. */
export function Ready<Data, Actions>({
  view,
  children,
}: {
  readonly view: ViewModel<Data, Actions>;
  readonly children: (data: Data, actions: Actions) => ReactNode;
}): ReactNode {
  if (view.status === 'loading') return <p>Loading…</p>;
  if (view.status === 'error')
    return (
      <p role="alert">
        Could not read ({view.error.code}): {view.error.message} <button onClick={() => view.retry()}>Try again</button>
      </p>
    );
  return (
    <div aria-busy={view.refreshing}>
      {view.error !== null && (
        <p role="status">
          This may be out of date ({view.error.code}). <button onClick={() => view.retry()}>Try again</button>
        </p>
      )}
      {children(view.data, view.actions)}
    </div>
  );
}

// -------------------------------------------------------------------- row

type RowActions = Pick<NodeActions, 'finish' | 'reopen' | 'addToDoNext' | 'removeFromDoNext' | 'archive' | 'restore' | 'trash' | 'logRoutine'>;

/** The facts of a row, as text. */
export function rowFacts(row: NodeRow): string {
  const facts = [
    row.itemType ?? (row.isProject ? 'project' : row.kind),
    row.state,
    row.window === null ? null : `${row.window.label}${row.window.range === null ? '' : ` (${row.window.range})`}`,
    row.deadline === null ? null : `due ${row.deadline.label}${row.deadline.overdue ? ', overdue' : ''}`,
    row.waitingOn === null ? null : `waiting on ${row.waitingOn}`,
    row.repeatCount > 0 ? `came back ×${row.repeatCount}` : null,
    row.slipCount > 0 ? `slipped ×${row.slipCount}` : null,
    row.flags.onDoNext ? (row.flags.pulledForward ? 'on Do next, pulled forward' : 'on Do next') : null,
    row.flags.archived ? 'archived' : null,
    row.flags.private ? 'private' : null,
    row.flags.windowOutsideTopic ? 'window outside its topic' : null,
  ];
  return facts.filter((fact) => fact !== null).join(' · ');
}

/** A node as one line: where it is, what it is, and the actions every list offers. */
export function Row({
  row,
  actions,
  selection,
  children,
}: {
  readonly row: NodeRow;
  readonly actions?: RowActions;
  readonly selection?: Selection;
  readonly children?: ReactNode;
}): ReactNode {
  const { hrefSelecting } = useNavigation();
  return (
    <li data-node={row.id} aria-current={selection?.cursor === row.id ? 'true' : undefined}>
      {selection && (
        <input
          type="checkbox"
          aria-label={`Select ${row.title}`}
          checked={selection.isSelected(row.id)}
          onChange={() => selection.toggle(row.id)}
          onClick={(event) => {
            if (event.shiftKey) selection.click(row.id, { shiftKey: true });
          }}
        />
      )}{' '}
      <a href={hrefSelecting(row.id)}>{row.done ? <s>{row.title}</s> : row.title}</a> <small>{row.homeLabel}</small> <small>[{rowFacts(row)}]</small>{' '}
      <Link to={row.to.route} selected={row.to.selected}>
        in its area
      </Link>
      {actions && (
        <>
          {' '}
          {row.doable && (row.done ? <Act label="Reopen" run={() => actions.reopen(row.id)} /> : <Act label="Finish" run={() => actions.finish(row.id)} />)}
          {row.itemType === 'routine' && <Act label="Log once" run={() => actions.logRoutine(row.id)} />}
          {row.doable &&
            !row.done &&
            (row.flags.onDoNext ? (
              <Act label="Off Do next" run={() => actions.removeFromDoNext(row.id)} />
            ) : (
              <Act label="To Do next" run={() => actions.addToDoNext(row.id)} />
            ))}
          {row.flags.archivedItself || row.flags.trashed ? <Act label="Restore" run={() => actions.restore(row.id)} /> : <Act label="Archive" run={() => actions.archive(row.id)} />}
          {!row.flags.trashed && <Act label="Trash" run={() => actions.trash(row.id)} />}
        </>
      )}
      {children}
    </li>
  );
}

/** What can be done to several selected rows at once. */
export function BulkBar({
  selection,
  actions,
}: {
  readonly selection: Selection;
  readonly actions: Pick<NodeActions, 'archiveMany' | 'trashMany' | 'addManyToDoNext' | 'scheduleMany' | 'makeList'>;
}): ReactNode {
  const ids = selection.ids;
  const none = ids.length === 0;
  return useMemo(
    () => (
      <fieldset>
        <legend>{ids.length} selected</legend>
        <Act label="Select all" run={() => selection.all()} />
        <Act label="Clear" run={() => selection.clear()} disabled={none} />
        <Act label="Archive selected" run={() => actions.archiveMany(ids)} disabled={none} />
        <Act label="Trash selected" run={() => actions.trashMany(ids)} disabled={none} />
        <Act label="Selected to Do next" run={() => actions.addManyToDoNext(ids)} disabled={none} />
        <Act label="Selected to someday" run={() => actions.scheduleMany(ids, { kind: 'someday' })} disabled={none} />
        <TextAct label="Make a list from selected" placeholder="List title" run={(title) => actions.makeList(title, ids)} />
      </fieldset>
    ),
    [ids, none, selection, actions],
  );
}
