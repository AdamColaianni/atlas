import { useState, useRef, useLayoutEffect, type DragEvent, type ReactNode } from 'react';
import {
  useSelection,
  useCommand,
  useCommandWhen,
  useOverlays,
  useNavigation,
  fieldKind,
  useNodePicker,
  moveTargets,
  useWindowChoices,
  actionResult,
  SHORTCUTS,
  type NodeActions,
  type NodeRow,
  type AreaPageActions,
  type DropResult,
} from '../index.js';
import { Button, Quiet, IconButton, RowMarks, WindowButtons, DateField } from '../ui/controls.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Icon } from '../ui/icons.js';
import { Editor } from '../ui/overlay.js';
import { useRowKeys } from './Rows.js';
import { useCommandWithin, useCursorRow } from './row-focus.js';
import { ListForm } from './ListForm.js';

import { Picks } from './Picks.js';
type BulkProps = { rows: readonly NodeRow[]; actions: NodeActions; close: () => void; done: () => void };
function Move({ rows, actions, close, done }: BulkProps) {
  const picker = useNodePicker(),
    [ids, set] = useState<string[]>([]);
  const choices = picker.data ? moveTargets(picker.data, rows) : [];
  const target = choices.find((p) => p.id === ids[0]);
  return (
    <Editor
      title="Move to a topic"
      submit="Move"
      close={close}
      done={done}
      disabled={!target}
      save={async () =>
        target
          ? actionResult(
              await actions.moveMany(
                rows.map((r) => r.id),
                target.id,
              ),
            )
          : null
      }
    >
      <ReadStatus view={picker} label="topics" />
      <Picks choices={choices} chosen={ids} change={set} />
      {target && <p>{target.fullAddress}</p>}
    </Editor>
  );
}
/** A window or a single date is picked first, one replacing the other, and Schedule applies it to all of them. */
function Schedule({ rows, actions, close, done }: BulkProps) {
  const choices = useWindowChoices(),
    [key, choose] = useState<string | null>(null),
    [date, set] = useState('');
  const chosen = choices.find((choice) => choice.key === key);
  const window = date ? ({ kind: 'day', date } as const) : chosen?.window;
  return (
    <Editor
      title={'Schedule ' + rows.length + (rows.length === 1 ? ' item' : ' items')}
      submit="Schedule"
      close={close}
      done={done}
      unsaved={!!chosen}
      disabled={!window}
      save={async () =>
        window
          ? actionResult(
              await actions.scheduleMany(
                rows.map((r) => r.id),
                window,
              ),
            )
          : null
      }
    >
      <WindowButtons
        choices={choices.map((choice) => ({ ...choice, current: choice.key === key }))}
        onChoose={(choice) => {
          choose(choice.key);
          set('');
        }}
      />
      <label>
        Or a single date
        <DateField
          name="day"
          value={date}
          onChange={(e) => {
            choose(null);
            set(e.target.value);
          }}
        />
      </label>
    </Editor>
  );
}
/** The Select and Reorder modes over a screen's rows. Without rows there is nothing to select. */
export function useWork(rows: readonly NodeRow[], actions: NodeActions, { reorder = false }: { reorder?: boolean } = {}) {
  const [mode, set] = useState<'select' | 'order' | null>(null),
    [dialog, show] = useState<'move' | 'schedule' | 'list' | null>(null);
  const items = rows.filter((r) => r.kind === 'item'),
    selection = useSelection(items.map((r) => r.id)),
    action = useAction(),
    overlays = useOverlays(),
    ids = selection.ids;
  const done = () => {
    action.clear();
    selection.clear();
    show(null);
    set(null);
  };
  const props = { rows: items.filter((r) => selection.isSelected(r.id)), actions, done, close: () => show(null) };
  useRowKeys();
  const extend = (direction: 'next' | 'previous') => {
    set('select');
    selection.move(direction, { shiftKey: true });
  };
  useCommand('list.extendNext', () => extend('next'), !!items.length);
  useCommand('list.extendPrevious', () => extend('previous'), !!items.length);
  const cursor = useCursorRow();
  const focusedItem = () => {
    const id = cursor()?.closest<HTMLElement>('[data-i]')?.dataset.i;
    return id && items.some((i) => i.id === id) ? id : null;
  };
  const toggle = (range = false) => {
    const id = focusedItem();
    if (!id) return false;
    set('select');
    selection.click(id, { ctrlKey: true, shiftKey: range });
    return true;
  };
  useCommandWhen('list.toggle', () => toggle(), () => !!focusedItem());
  useCommandWhen('list.selectRange', () => toggle(true), () => !!focusedItem());
  useCommand(
    'list.selectAll',
    () => {
      set('select');
      selection.all();
    },
    !!items.length,
  );
  useCommand('list.clear', done, !!mode);
  // Escape in a field only leaves the field.
  useCommandWhen('overlay.close', done, () => mode === 'select' && !overlays.depth && fieldKind({ target: document.activeElement }) === null);
  useCommand('list.reorder', () => set(mode === 'order' ? null : 'order'), reorder && mode !== 'select');
  useCommand('item.schedule', () => show('schedule'), !!ids.length);
  useCommand('item.move', () => show('move'), !!ids.length);
  const add = () => void action.run(async () => {
    const result = await actions.addManyToDoNext(ids);
    if (result.added.length && result.notAdded.length) {
      selection.dispatch({ type: 'prune', order: result.notAdded });
    }
    return actionResult(result);
  }, done);
  useCommand('item.doNext', add, !!ids.length);
  const apply = (remove: boolean) => {
    void action.run(async () => actionResult(await (remove ? actions.trashMany(ids) : actions.archiveMany(ids))), done);
  };
  useCommand('item.trash', () => apply(true), !!ids.length);
  useCommand('item.archive', () => apply(false), !!ids.length);
  const bar = mode ? (
    <>
      <div className="workbar">
        <b>{mode === 'order' ? 'Reorder' : ids.length + ' selected'}</b>
        {!!ids.length && (
          <>
            <Button onClick={() => show('list')}>Make list</Button>
            <Button onClick={() => show('move')}>Move</Button>
            <Button onClick={() => show('schedule')}>Schedule</Button>
            <Button id="selected-do-next" disabled={action.busy} onClick={add}>+ Do next</Button>
            <Button disabled={action.busy} onClick={() => apply(false)}>
              Archive
            </Button>
            <Button className="action" disabled={action.busy} onClick={() => apply(true)}>
              Delete
            </Button>
          </>
        )}
        <Quiet onClick={done}>{mode === 'order' ? 'Done' : 'Cancel'}</Quiet>
      </div>
      {action.problem}
      {dialog === 'move' && <Move {...props} />}
      {dialog === 'schedule' && <Schedule {...props} />}
      {dialog === 'list' && <ListForm selected={ids} close={props.close} done={done} />}
    </>
  ) : (
    <div className="actions">
      {!!items.length && <Quiet id="select-items" onClick={() => set('select')}>Select</Quiet>}
      {reorder && <Quiet onClick={() => set('order')}>Reorder</Quiet>}
    </div>
  );
  return { bar, mode, selection: mode === 'select' ? selection : undefined };
}

export function useDrag() {
  return useRef<NodeRow | null>(null);
}
type Drag = ReturnType<typeof useDrag>;
const keyOf = (command: 'item.moveUp' | 'item.moveDown') => SHORTCUTS.find((shortcut) => shortcut.command === command)?.keys.join(' or ');
const REORDER_HINT = keyOf('item.moveDown') + ' moves it down, ' + keyOf('item.moveUp') + ' moves it up.';
export function Ordered({
  row,
  index,
  count,
  drag,
  step,
  drop,
  link,
  children,
}: {
  row: NodeRow;
  index: number;
  count: number;
  step: (direction: 'up' | 'down') => Promise<DropResult>;
  /** Left out, the row has its arrows and is not dragged. */
  drag?: Drag;
  drop?: (moving: NodeRow, at: 'before' | 'after') => Promise<DropResult>;
  link?: ReactNode;
  children?: ReactNode;
}) {
  const handle = useRef<HTMLDivElement>(null),
    action = useAction();
  const draggable = !!drag && !!drop;
  /** A step on its way: where the row was, and the arrow pressed for it, or none for the keyboard. */
  const stepped = useRef<{ index: number; arrow: 'up' | 'down' | null } | null>(null);
  const run = (task: () => Promise<DropResult>) => {
    void action.run(async () => {
      const result = await task();
      if (result.status !== 'done') stepped.current = null;
      return result.status === 'refused' || result.status === 'uncertain'
        ? { ok: false, error: result.error, uncertain: result.status === 'uncertain' }
        : null;
    });
  };
  const move = (direction: 'up' | 'down', arrow = false) => {
    if (action.busy) return;
    stepped.current = { index, arrow: arrow ? direction : null };
    run(() => step(direction));
  };
  // Moving the row's element takes focus from it, and an arrow at either end is disabled. Focus stays on the row all the same, for the next step.
  useLayoutEffect(() => {
    const from = stepped.current,
      row = handle.current;
    if (!from || !row || action.busy || from.index === index) return;
    stepped.current = null;
    const at = document.activeElement;
    if (at && at !== document.body && !row.contains(at)) return;
    const arrows = from.arrow ? Array.from(row.querySelectorAll<HTMLButtonElement>('[data-arrow]:not(:disabled)')) : [];
    (arrows.find((one) => one.dataset.arrow === from.arrow) ?? arrows[0] ?? row.querySelector<HTMLElement>('[data-cursor]') ?? row).focus();
  }, [index, action.busy]);
  const { selected } = useNavigation();
  const open = selected === row.id ? row.id : null;
  useCommandWithin(handle, 'item.moveUp', () => move('up'), true, open);
  useCommandWithin(handle, 'item.moveDown', () => move('down'), true, open);
  function receive(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    const moving = drag?.current,
      b = e.currentTarget.getBoundingClientRect();
    if (moving && drop) run(() => drop(moving, e.clientY < b.y + b.height / 2 ? 'before' : 'after'));
  }
  return (
    <>
      <div
        className={'ordered' + (row.kind === 'topic' ? ' topic-order' : '')}
        draggable={draggable && !globalThis.matchMedia?.('(pointer:coarse)').matches}
        onDragStart={(e) => {
          if (!drag) return;
          drag.current = row;
          e.dataTransfer.setData('text/plain', row.id);
        }}
        onDragEnd={() => {
          if (drag) drag.current = null;
        }}
        onDragOver={(e) => draggable && e.preventDefault()}
        onDrop={draggable ? receive : undefined}
        ref={handle}
        tabIndex={link ? -1 : 0}
        data-cursor={link ? undefined : ''}
        data-i={row.id}
        role="group"
        aria-label={row.title}
        title={REORDER_HINT}
      >
        {draggable && <Icon name="grip" />}
        <span>
          {link ?? <><RowMarks row={row} />{row.title}</>}
        </span>
        <div className="arrows">
          <IconButton id={'up-' + row.id} name="up" data-arrow="up" label={'Move ' + row.title + ' up'} disabled={!index || action.busy} onClick={() => move('up', true)} />
          <IconButton
            id={'down-' + row.id}
            name="down"
            data-arrow="down"
            label={'Move ' + row.title + ' down'}
            disabled={index === count - 1 || action.busy}
            onClick={() => move('down', true)}
          />
        </div>
        {children}
      </div>
      {action.problem}
    </>
  );
}
export function OrderRows<T extends NodeRow>({ rows, actions, drag, link }: {
  rows: readonly T[]; actions: Pick<AreaPageActions, 'step' | 'drop'>; drag: Drag; link?: (row: T) => ReactNode;
}) {
  return rows.map((row, index) => (
    <Ordered
      key={row.id}
      row={row}
      index={index}
      count={rows.length}
      link={link?.(row)}
      drag={drag}
      step={(d) => actions.step(row.node, d)}
      drop={(moving, at) => actions.drop([moving.node], { at: moving.kind === row.kind ? at : 'inside', node: row.node })}
    />
  ));
}
