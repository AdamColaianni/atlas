import type { KeyboardEvent, ReactNode, Ref } from 'react';
import { useRead, useCommands, type NodeRow, type SlippedRow, type RoutineState, type WindowValue, type DeadlineValue, type NextDueValue } from '../index.js';
import { RowLock, Yearly, typeLabel } from './controls.js';
import { Icon } from './icons.js';

export function PeriodBadge({
  period,
  slipped = false,
  range,
}: {
  period: NonNullable<WindowValue['period']>;
  slipped?: boolean;
  range: string | null;
}) {
  return (
    <span className={slipped ? 'w slip' : 'w'} title={range ?? undefined}>
      <Icon name={slipped ? 'slip' : 'date'} />
      {slipped && 'Slipped · '}
      {period.title}
    </span>
  );
}

// The shared row has the anchor id even on screens without the full scheduling form.
function RelativeLabel({ relative }: { relative: NonNullable<WindowValue['relative']> }) {
  const { anchorId, days } = relative;
  const { data } = useRead('getNodes', { ids: anchorId ? [anchorId] : [] });
  const anchor = anchorId ? data?.[anchorId] : null;
  const text = days + (days === 1 ? ' day before ' : ' days before ') + (anchor?.title ?? 'a date');
  return <span className="relative-label" title={text}>{text}</span>;
}
export function WindowLabel({ window }: { window: WindowValue }) {
  return window.relative?.anchorId ? <RelativeLabel relative={window.relative} /> : window.label;
}

export function WindowBadge({ window, slipped = false }: { window: WindowValue; slipped?: boolean }) {
  if (window.period) return <PeriodBadge period={window.period} slipped={slipped} range={window.range} />;
  return (
    <span className={'w' + (slipped ? ' slip' : window.kind === 'someday' ? ' some' : '')} title={window.range ?? undefined}>
      <Icon name={slipped ? 'slip' : 'date'} />
      {slipped && 'Slipped · '}
      <WindowLabel window={window} />
    </span>
  );
}
export function Deadline({ value }: { value: DeadlineValue | NextDueValue }) {
  const routine = 'step' in value;
  const date = routine ? value.date : value;
  if (!date) return <span className="meta">No date set</span>;
  return (
    <span className={value.overdue ? 'due late' : 'due'}>
      <Icon name="deadline" />
      {value.overdue && 'Overdue · '}
      {routine ? 'Next due ' : !value.overdue && 'Due '}
      {date.label}
    </span>
  );
}
export function RoutineSummary({ row, routine }: { row: NodeRow; routine?: RoutineState | null }) {
  if (!row.rhythm || !row.nextDue) return null;
  return (
    <span className="routine-summary">
      {/* The empty span splits the text into two flex items while keeping the summary searchable as one string. */}
      <span>{row.rhythm.label} · <span />{routine?.lastDone ? 'Last done ' + routine.lastDone.day.label : 'Never done'}</span>
      <Deadline value={row.nextDue} />
    </span>
  );
}

export function Row({
  row,
  selected,
  open,
  finish,
  children,
  problem,
  ref,
  local,
  when,
  routine,
  listing,
}: {
  row: NodeRow & Partial<Pick<SlippedRow, 'slips'>>;
  selected: boolean;
  open: () => void;
  finish?: () => void;
  children?: ReactNode;
  problem?: ReactNode;
  local?: boolean;
  when?: boolean;
  routine?: RoutineState | null;
  listing?: boolean;
  ref?: Ref<HTMLDivElement>;
}) {
  const { flags } = row;
  const commands = useCommands();
  // The row's title is a button, and a button takes Space as a click, which would open the row. Space is "mark done"
  // here: the press goes to the shortcut table as if it came from the row itself.
  const space = (e: KeyboardEvent) => {
    if (e.key !== ' ' || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    e.preventDefault();
    if (e.type === 'keydown') commands.handleKey({ key: e.key, repeat: e.repeat, isComposing: e.nativeEvent.isComposing });
  };
  return (
    <div
      ref={ref}
      data-i={row.id}
      className={'it' + (selected ? ' sel' : '') + (row.done ? ' done' : '')}
      onClick={(e) => {
        if (e.currentTarget === e.target) open();
      }}
    >
      {finish ? (
        <button
          data-log={row.rhythm ? '' : undefined}
          className="box"
          onClick={finish}
          aria-label={`${row.rhythm ? 'Log' : row.done ? 'Reopen' : 'Finish'} ${row.title}`}
        >
          <Icon name={row.rhythm ? 'routine' : row.done ? 'done' : 'task'} />
        </button>
      ) : (
        <span className="glyph">
          <Icon name={routine?.doneToday ? 'done' : (row.itemType ?? row.kind)} />
        </span>
      )}
      <button className="core" data-cursor="" aria-expanded={selected} onClick={open} onKeyDown={space} onKeyUp={space}>
        <span className="ty">{row.itemType ? typeLabel(row.itemType) : row.isProject ? 'project' : row.kind}</span>
        <span className="tt">
          <RowLock row={row} />
          {row.title}
          <RoutineSummary row={row} routine={routine} />
          {!local && <small>{row.homeLabel}</small>}
          {row.slips?.ask && <span className="slip-question">Slipped {row.slips.times} times. Still worth doing?</span>}
          {when && row.doneAt && <small>Finished {row.doneAt.day.label}</small>}
        </span>
        <span className="bad">
          {listing && flags.onDoNext && (
            <span className="pill next">
              <Icon name="next" />
              Do next
            </span>
          )}
          {flags.pulledForward && <span className="pill next">Pulled forward</span>}
          {row.repeatCount > 0 && (
            <span className="rp" title="Times this thought came back">
              <Icon name="repeat" />×{row.repeatCount}
            </span>
          )}
          {row.state === 'waiting' ? (
            <span className="pill">
              <Icon name="open" />
              Waiting{row.waitingOn && ' · ' + row.waitingOn}
            </span>
          ) : (
            row.window && <WindowBadge window={row.window} slipped={flags.slipped} />
          )}
          <Yearly row={row} />
          {!row.nextDue && row.deadline && <Deadline value={row.deadline} />}
        </span>
      </button>
      <div className="actions">{children}</div>
      {problem}
    </div>
  );
}
