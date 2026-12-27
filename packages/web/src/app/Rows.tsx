import { RequestItem } from './item-request.js';
import { useContext, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  useNavigation,
  useCommand,
  useCommandWhen,
  useDetailView,
  useRoutineState,
  canGoOnDoNext,
  type NodeRow,
  type NodeActions,
  type ListEntryRow,
  type RoutineState,
  type ItemRow,
  type Selection,
  type DetailActions,
  type DetailData,
} from '../index.js';
import { Button, Card, Empty, RowMarks } from '../ui/controls.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Row } from '../ui/row.js';
import { focusedRow, rowsInView, useCommandWithin, useCursorRow, useDeleteKey } from './row-focus.js';

export function useRowKeys(enabled = true, search = false) {
  const cursor = useCursorRow();
  function move(offset: number) {
    const rows = rowsInView();
    const from = cursor();
    const at = rows.findIndex((row) => row === from);
    rows[Math.max(0, Math.min(rows.length - 1, at + offset))]?.focus();
  }
  useCommand('list.next', () => move(1), enabled);
  useCommand('list.previous', () => move(-1), enabled);
  useCommand('list.first', () => move(-Infinity), enabled);
  useCommand('list.last', () => move(Infinity), enabled);
  useCommand('search.next', () => move(1), search);
  useCommand('search.previous', () => move(-1), search);
  useCommandWhen(
    'list.open',
    () => focusedRow()?.click(),
    () => enabled && !!focusedRow(),
  );
}
export function useVisit() {
  const { select, navigate, selected } = useNavigation();
  return (row: NodeRow) =>
    row.kind === 'item' ? select(selected === row.id ? null : row.id) : navigate(row.to.route, { selected: row.to.selected });
}
export function Offer({ data, actions }: { data: DetailData; actions: DetailActions }) {
  const action = useAction();
  return data.routineOffer ? (
    <div className="offer">
      <b>Done three times</b>
      <p>Make “{data.row.title}” a routine?</p>
      <div className="actions">
        <Button disabled={action.busy} onClick={() => action.run(() => actions.makeRoutine(data.row.id))}>
          Make routine
        </Button>
        <Button onClick={() => actions.keepAsTask(data.row.id)}>Keep as task</Button>
      </div>
      {action.problem}
    </div>
  ) : null;
}
export function AfterFinish({ id }: { id: string }) {
  const view = useDetailView(id);
  return (
    <>
      <ReadStatus view={view} label="routine suggestion" />
      {view.data && <Offer data={view.data} actions={view.actions} />}
    </>
  );
}
/** Whether the row has a box to tick, and what ticking it does: a routine is logged once a day, any other thing to do is finished or reopened. */
export function finishOf(
  row: NodeRow,
  routine: RoutineState | null | undefined,
  actions: Pick<NodeActions, 'logRoutine' | 'toggleDone'>,
  run: ReturnType<typeof useAction>['run'],
  finished?: () => void,
) {
  if (!row.doable) return undefined;
  if (row.itemType !== 'routine') return () => void run(() => actions.toggleDone(row), finished);
  return routine && !routine.doneToday ? () => void run(() => actions.logRoutine(row.id)) : undefined;
}
/** What `D` does to a row: takes it off Do next, or adds it if it can be there, as the control in the panel does. */
function doNextOf(row: NodeRow, actions: Pick<NodeActions, 'addToDoNext' | 'removeFromDoNext'>, run: ReturnType<typeof useAction>['run']) {
  if (row.flags.onDoNext) return () => void run(() => actions.removeFromDoNext(row.id));
  return canGoOnDoNext(row.node) ? () => void run(() => actions.addToDoNext(row.id)) : undefined;
}
/** `D` for a screen whose rows are plain buttons with their item's id, not an `Entry`. Returns what to show when it is refused. */
export function useDoNextKey(rows: readonly (NodeRow | null)[], actions: Pick<NodeActions, 'addToDoNext' | 'removeFromDoNext'>) {
  const action = useAction();
  const toggle = () => {
    // An `Entry` on the same screen has its id on the element around its cursor, and answers by itself.
    const id = focusedRow()?.dataset.i;
    const row = rows.find((one) => one?.id === id);
    return row ? doNextOf(row, actions, action.run) : undefined;
  };
  useCommandWhen('item.doNext', () => toggle()?.(), () => !!toggle(), () => 'focused');
  return action.problem;
}
/** The commands every row answers to while it has the cursor. */
export function useRowCommands(
  cursor: RefObject<Element | null>,
  {
    row,
    actions,
    action,
    finish,
    enabled = true,
  }: {
    row: NodeRow;
    actions: NodeActions;
    action: Pick<ReturnType<typeof useAction>, 'run'>;
    finish?: () => void;
    enabled?: boolean;
  },
) {
  const request = useContext(RequestItem);
  const item = enabled && !!request && row.kind === 'item';
  useCommandWithin(cursor, 'item.toggleDone', () => finish?.(), enabled && !!finish);
  useCommandWithin(cursor, 'item.rename', () => request?.({ id: row.id, control: 'edit' }), item);
  useCommandWithin(cursor, 'item.move', () => request?.({ id: row.id, control: 'move' }), item);
  useCommandWithin(cursor, 'item.schedule', () => request?.({ id: row.id, control: 'schedule' }), item && !row.done);
  useCommandWithin(cursor, 'item.promote', () => request?.({ id: row.id, control: 'promote' }), item);
  useDeleteKey(cursor, row, () => void action.run(() => actions.trash(row.id)), enabled);
  useCommandWithin(cursor, 'item.archive', () => void action.run(() => actions.archive(row.id)), enabled && !row.flags.archived);
}
export function RoutineDone({ routine, log, busy }: { routine: RoutineState | null | undefined; log?: () => void; busy: boolean }) {
  return routine?.doneToday ? (
    <span className="pill next routine-done">Done today</span>
  ) : (
    <Button className="routine-done" onClick={log} disabled={busy || !log}>
      Done
    </Button>
  );
}
export type Listing = { actions: NodeActions; selection?: Selection; local?: boolean; when?: boolean; /** False where `D` is not this row's: on Do next, only the candidates answer it. */ doNextKey?: boolean };
type EntryProps = { row: NodeRow & Partial<Pick<ItemRow, 'routine'>> & Partial<Pick<ListEntryRow, 'progress'>>; children?: ReactNode } & Listing;
function RoutineEntry(props: EntryProps) {
  const view = useRoutineState(props.row.node);
  return (
    <>
      <ReadStatus view={view} label="routine" />
      {view.data && <EntryBody {...props} row={{ ...props.row, routine: view.data }} />}
    </>
  );
}
export function Entry(props: EntryProps) {
  return props.row.itemType === 'routine' && !props.row.routine ? <RoutineEntry {...props} /> : <EntryBody {...props} />;
}
function EntryBody({ row, actions, selection, local, when, doNextKey = true, children }: EntryProps) {
  const { selected } = useNavigation(),
    visit = useVisit(),
    action = useAction();
  const cursor = useRef<HTMLDivElement>(null),
    [finished, setFinished] = useState(false);
  const routine = row.routine;
  const finish = finishOf(row, routine, actions, action.run, () => setFinished(!row.done));
  useRowCommands(cursor, { row, actions, action, finish, enabled: !selection });
  const toggleDoNext = doNextOf(row, actions, action.run);
  useCommandWithin(cursor, 'item.doNext', () => toggleDoNext?.(), doNextKey && !selection && !!toggleDoNext);
  if (selection && row.kind === 'item')
    return (
      <label className="choice">
        <input data-cursor="" data-i={row.id} type="checkbox" checked={selection.isSelected(row.id)} onChange={() => selection.toggle(row.id)} />
        <span>
          <RowMarks row={row} />
          {row.title}
          <span className="meta">{row.homeLabel}</span>
        </span>
      </label>
    );
  return (
    <>
      <Row
        row={row}
        selected={selected === row.id}
        open={() => visit(row)}
        ref={cursor}
        local={local}
        when={when}
        routine={routine}
        finish={finish}
        problem={action.problem}
        listing
      >
        {row.itemType === 'routine' && <RoutineDone routine={routine} log={finish} busy={action.busy} />}
        {row.progress && (
          <span className="meta">
            {row.progress.done} of {row.progress.total} done
          </span>
        )}
        {children}
      </Row>
      {finished && row.done && <AfterFinish id={row.id} />}
    </>
  );
}
export function Entries({ title, rows, empty = 'No entries.', ...props }: Listing & { title: string; rows: readonly NodeRow[]; empty?: string }) {
  return (
    <Card
      label={title}
      header={
        <>
          {title}
          <span className="n">{rows.length}</span>
        </>
      }
    >
      {rows.map((row) => (
        <Entry key={row.id} row={row} {...props} />
      ))}
      {!rows.length && <Empty>{empty}</Empty>}
    </Card>
  );
}
