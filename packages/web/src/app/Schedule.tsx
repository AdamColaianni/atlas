import { useEffect, useRef, useState } from 'react';
import { usePanelCommand } from './item-request.js';
import { addMonths, daysBefore, daysBeforeProblem, formKey, monthOf, useFormDraft, type SchedulingData, type WindowChoice } from '../index.js';
import { Button, DateField, Empty, IconButton, Quiet, RowMarks, WindowButtons } from '../ui/controls.js';
import { Dialog, Editor } from '../ui/overlay.js';
import { useCommandWithin } from './row-focus.js';
import { Icon } from '../ui/icons.js';
import { useDraft } from '../ui/draft.js';
import { useAction } from '../ui/feedback.js';
import type { ItemProps } from './ItemDialogs.js';

type WindowInput = WindowChoice['window'];
export type FocusRequest = { focusSchedule: boolean; focused: () => void };
/**
 * A date that saves itself: on Enter, and on leaving the field. Escape puts
 * the saved date back and leaves the panel open; with nothing typed it
 * closes the panel, as anywhere else in it. `required`: it cannot be emptied.
 */
export function DayInput({
  id,
  date,
  commit,
  describedBy,
  max,
  required = false,
}: {
  id: string;
  date: string | null;
  commit: (date: string) => void;
  describedBy?: string;
  max?: string;
  required?: boolean;
}) {
  const saved = date ?? '';
  const { draft, type, restore: putBack, send } = useDraft(saved);
  const restore = (field: HTMLInputElement) => {
    // A half-typed date has no value of its own, so React does not see it change.
    field.value = saved;
    putBack();
  };
  const save = (field: HTMLInputElement, again: boolean) => {
    if (!field.validity.valid) return restore(field);
    send(draft, commit, again);
  };
  return (
    <DateField
      id={id}
      aria-describedby={describedBy}
      required={required}
      max={max}
      value={draft}
      onChange={(e) => type(e.target.value)}
      onBlur={(e) => save(e.currentTarget, false)}
      onKeyDown={(e) => {
        const field = e.currentTarget;
        if (e.key === 'Enter') {
          e.preventDefault();
          if (!e.repeat) save(field, true);
        } else if (e.key === 'Escape' && (draft !== saved || field.validity.badInput)) {
          e.preventDefault();
          restore(field);
        }
      }}
    />
  );
}

function RelativeWindow({ data, actions, form, close }: ItemProps & { form: SchedulingData; close: () => void }) {
  const { anchors, current } = form.relative;
  const key = formKey.relative(data.row.id);
  const { values } = useFormDraft(key);
  const [before] = useState({ days: current?.days.toString() ?? '', anchorId: current?.anchorId ?? '' });
  const [text, type] = useState(values.days ?? before.days);
  const [id, pick] = useState(values.anchorId ?? before.anchorId);
  const [query, filter] = useState('');
  const days = daysBefore(text);
  const anchor = anchors?.find((one) => one.id === id);
  return (
    <Editor title="Before an item’s date" submit="Set window" close={close} draftKey={key}
      saved={{ days: current?.days.toString() ?? '', anchorId: current?.anchorId ?? '' }}
      fields={{
        before,
        now: { days: text, anchorId: id },
        restore: (name, value) => name === 'days' ? type(value) : pick(value),
        display: (name, value) => name !== 'anchorId' || !value ? value
          : anchors?.find((one) => one.id === value)?.title ?? 'Unavailable date',
      }}
      disabled={!days || !anchor}
      save={async () => days && anchor ? actions.scheduleBefore(data.row.id, anchor.id, days) : null}>
      <p className="note">The window moves with the item’s date or deadline.</p>
      {!anchors ? <Empty>Loading…</Empty> : !anchors.length ? (
        <Empty>No dated items yet. Give another item a date or deadline first.</Empty>
      ) : (
        <>
          <label>Days before
            <input id="days-before" className="control" inputMode="numeric" name="days" value={text}
              onChange={(e) => type(e.target.value)} aria-describedby="days-problem" />
          </label>
          <div id="days-problem" className="action" role="status">{daysBeforeProblem(text)}</div>
          {anchors.length > 5 && (
            <input className="control" id="filter-anchors" type="search" aria-label="Filter items" placeholder="Filter by name or date"
              value={query} onChange={(e) => filter(e.target.value)} />
          )}
          <div className="group choices">
            {anchors.filter(({ title, dateLabel, date, row }) =>
              [title, dateLabel, date.date, row.homeLabel].join(' ').toLowerCase().includes(query.trim().toLowerCase()),
            ).map((one) => (
              <label className="choice" key={one.id}>
                <input type="radio" id={'anchor-' + one.id} name="anchorId" value={one.id} checked={id === one.id} onChange={() => pick(one.id)} />
                <span><RowMarks row={one.row} />{one.title}<span className="meta">{one.dateLabel} · {one.row.homeLabel}</span></span>
              </label>
            ))}
          </div>
        </>
      )}
    </Editor>
  );
}

function LaterWindow({ later, close, choose, busy, problem }: {
  later: SchedulingData['later'];
  close: () => void;
  choose: (window: WindowInput) => void;
  busy: boolean;
  problem: React.ReactNode;
}) {
  const { current, firstMonth } = later;
  const saved = monthOf(current?.start?.date ?? '');
  const [browsed, browse] = useState(saved);
  const month = browsed > firstMonth ? browsed : firstMonth;
  const year = month.slice(0, 4);
  const { label, weeks, whole } = later.inMonth(month);
  const grid = useRef<HTMLDivElement>(null);
  return (
    <Dialog title="Later week or month" withClose close={close} initial={() => grid.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? null}>
      <div className="later-year">
        <IconButton name="left" label="Previous year" disabled={year === firstMonth.slice(0, 4)}
          onClick={() => browse(addMonths(month, -12))} />
        <b aria-live="polite">{year}</b>
        <IconButton name="right" label="Next year" disabled={year === '9999'} onClick={() => browse(addMonths(month, 12))} />
      </div>
      <div className="later-months" role="group" aria-label="Browse months" ref={grid}>
        {later.months(year).map((option) => (
          <Button key={option.month} disabled={option.month < firstMonth} aria-label={option.label}
            aria-pressed={option.month === month} onClick={() => browse(option.month)}>
            {option.label.slice(0, 3)}
          </Button>
        ))}
      </div>
      <div className="later-windows" role="group" aria-label="Set window">
        {whole ? (
          <Button data-win="" disabled={busy} aria-pressed={current?.kind === 'month' && saved === month}
            onClick={() => choose({ kind: 'month', month })}>All of {label}</Button>
        ) : <b>Weeks in {label}</b>}
        {weeks.map(({ start, label }) => (
          <Button data-win="" key={start} disabled={busy} aria-pressed={current?.kind === 'week' && current.start?.date === start}
            onClick={() => choose({ kind: 'week', start })}>{label}</Button>
        ))}
      </div>
      {problem}
    </Dialog>
  );
}

export function Schedule({
  data,
  actions,
  form,
  newPeriod,
  focusSchedule,
  focused,
}: ItemProps & FocusRequest & { form: SchedulingData; newPeriod: () => void }) {
  const { row } = data;
  const { id } = row;
  const suffix = row.kind === 'item' ? '' : '-' + id;
  const { problem, run, busy } = useAction();
  const ref = useRef<HTMLDivElement>(null);
  const [relative, show] = useState(false);
  const [later, showLater] = useState(false);
  const available = !!form.relative.anchors;
  useCommandWithin(ref, 'item.before', () => show(true), available && row.kind !== 'item', id);
  usePanelCommand('item.before', () => show(true), available && row.kind === 'item');
  const focus = () => ref.current?.querySelector<HTMLButtonElement>('[data-win]')?.focus();
  usePanelCommand('item.schedule', focus, row.kind === 'item');
  useEffect(() => {
    if (focusSchedule) {
      // Let the enclosing side panel establish initial focus first.
      queueMicrotask(focus);
      focused();
    }
  }, [focusSchedule, focused]);
  const choose = (window: WindowInput | null) => run(() => actions.schedule(id, window), () => showLater(false));
  const deadline = (value: string) => run(() => actions.setDeadline(id, value || null));
  return (
    <>
      <div className="dateform" data-owner={id} ref={ref}>
        <div>
          <div className="window-title">
            <b>When will you get to it?</b>
            <Quiet onClick={newPeriod}>
              <Icon name="plus" />
              New period
            </Quiet>
          </div>
          <WindowButtons
            choices={form.choices}
            disabled={busy}
            clear={form.canClear ? () => choose(null) : undefined}
            onChoose={({ window }) => choose(window)}
          >
            <Button data-win="" disabled={busy} aria-haspopup="dialog" aria-pressed={!!form.later.current}
              onClick={() => showLater(true)}>
              {form.later.current && <Icon name="pen" />}
              {form.later.current?.label ?? 'Later week or month…'}
            </Button>
            <Button id={'before-' + id} data-win="" disabled={busy || !available} aria-pressed={!!form.relative.current}
              onClick={() => show(true)}>
              {form.relative.current?.label ?? 'Before an item’s date…'}
            </Button>
          </WindowButtons>
          {later && <LaterWindow later={form.later} close={() => showLater(false)} choose={choose} busy={busy} problem={problem} />}
          {relative && <RelativeWindow data={data} actions={actions} form={form} close={() => show(false)} />}
        </div>
        {row.flags.windowOutsideTopic && (
          <div className="notice project-warning" role="status">
            <b>Outside the project window</b>
            <span>{form.outsideTopic?.range}</span>
          </div>
        )}
        <div className="dates">
          <div className="split">
            <label htmlFor={'oneDay' + suffix}>Or a single date</label>
            <DayInput
              id={'oneDay' + suffix}
              date={form.singleDate}
              commit={(date) => choose(date ? { kind: 'day', date } : null)}
            />
          </div>
          {!data.routine && (
            <div className="split">
              <div className="label">
                <label htmlFor={'deadline' + suffix}>
                  <Icon name="deadline" />
                  Deadline
                </label>
                {form.deadline && (
                  <button className="clear" aria-label="Clear deadline" onClick={() => deadline('')}>
                    Clear
                  </button>
                )}
              </div>
              <DayInput id={'deadline' + suffix} date={form.deadline?.date ?? null} commit={deadline} />
            </div>
          )}
        </div>
        {!later && problem}
      </div>
    </>
  );
}

export function DoNextControl({ data, actions }: ItemProps) {
  const action = useAction();
  const { row } = data;
  const on = row.flags.onDoNext;
  const toggle = () => {
    void action.run(() => (on ? actions.removeFromDoNext(row.id) : actions.addToDoNext(row.id)));
  };
  usePanelCommand('item.doNext', toggle, data.canDoNext || on);
  return data.canDoNext || on ? (
    <>
      <div className="btns">
        <Button className={on ? '' : 'pri'} disabled={action.busy} onClick={toggle}>
          {on ? 'Remove from Do next' : '+ Do next'}
        </Button>
      </div>
      {action.problem}
    </>
  ) : null;
}
