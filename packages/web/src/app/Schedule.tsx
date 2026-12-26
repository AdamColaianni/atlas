import { useEffect, useRef } from 'react';
import { usePanelCommand } from './item-request.js';
import type { SchedulingData, WindowChoice } from '../index.js';
import { Button, DateField, Quiet, WindowButtons } from '../ui/controls.js';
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
          if (!e.repeat && field.validity.valid) save(field, true);
        } else if (e.key === 'Escape' && (draft !== saved || field.validity.badInput)) {
          e.preventDefault();
          restore(field);
        }
      }}
    />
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
  const focus = () => ref.current?.querySelector<HTMLButtonElement>('[data-win]')?.focus();
  usePanelCommand('item.schedule', focus, row.kind === 'item');
  useEffect(() => {
    if (focusSchedule) {
      // Let the enclosing side panel establish initial focus first.
      queueMicrotask(focus);
      focused();
    }
  }, [focusSchedule, focused]);
  const choose = (window: WindowInput | null) => run(() => actions.schedule(id, window));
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
          />
        </div>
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
        {problem}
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
