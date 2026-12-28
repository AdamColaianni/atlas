import { useContext, useLayoutEffect, useRef, useState } from 'react';
import {
  useCommand,
  useRoutineState,
  useDoNextView,
  useNavigation,
  type CarryGroup,
  type DoNextActions,
  type DoNextData,
  type NodeRow,
} from '../index.js';
import { Button, Card, Empty, IconButton, Quiet, WindowButtons } from '../ui/controls.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Icon, Landscape } from '../ui/icons.js';
import { Dialog } from '../ui/overlay.js';
import { Row } from '../ui/row.js';
import { Ordered, useDrag } from './Work.js';
import { RequestItem } from './item-request.js';
import { useFolds } from './paging.js';
import { useCommandWithin } from './row-focus.js';
import { AfterFinish, Entry, RoutineDone, finishOf, useRowCommands, useRowKeys, useVisit } from './Rows.js';

function Carry({ groups, actions, close }: { groups: readonly CarryGroup[]; actions: DoNextActions; close: () => void }) {
  const action = useAction();
  return (
    <Dialog title={groups.length === 1 ? groups[0]!.label : 'Carry all to…'} close={close}>
      <div className="confirm">
        {groups.map((group) => (
          <div className="carry" key={group.period.id}>
            {groups.length > 1 && (
              <b>
                {group.label} · {group.period.range}
              </b>
            )}
            <WindowButtons
              choices={group.choices}
              disabled={action.busy}
              onChoose={(choice) => action.run(() => actions.carryAll(group.period.id, choice.window), close)}
            />
          </div>
        ))}
        {action.problem}
        <div className="btns">
          <Button onClick={close}>Cancel</Button>
        </div>
      </div>
    </Dialog>
  );
}

type Section = 'today' | 'overdue' | 'slipped' | 'candidate';
type Fold = Exclude<Section, 'candidate'> | 'open' | 'routines' | 'returning';
function DayRow({ row, section, actions, full }: { row: NodeRow; section: Section; actions: DoNextActions; full: (title: string) => void }) {
  const { selected } = useNavigation();
  const { id } = row;
  const visit = useVisit();
  const request = useContext(RequestItem);
  const cursor = useRef<HTMLDivElement>(null);
  // A routine's node says when it was last done, and so whether that was today.
  const routine = useRoutineState(row.itemType === 'routine' ? row.node : null).data;
  const action = useAction();
  const { run, busy, problem } = action;
  const open = () => visit(row);
  const finish = finishOf(row, routine, actions, run);
  // A project is scheduled in its settings on its area's page, where opening it leads.
  const reschedule = () => (row.kind === 'item' ? request?.({ id, control: 'schedule' }) : open());
  const add = () => {
    void run(() => actions.addToDoNext(id));
  };
  const now = () =>
    run(async () => {
      const result = await actions.resolveSlip(id, { kind: 'do_now' });
      if (result.ok && result.value?.addedToDoNext === false) full(row.title);
      return result;
    });
  useRowCommands(cursor, { row, actions, action, finish });
  useCommandWithin(cursor, 'item.schedule', reschedule, section === 'slipped' && row.kind !== 'item');
  useCommandWithin(cursor, 'item.doNext', add, section === 'candidate');
  const step = (direction: 'up' | 'down') => void run(async () => {
    const result = await actions.step(id, direction);
    return result.status === 'refused' || result.status === 'uncertain'
      ? { ok: false, error: result.error, uncertain: result.status === 'uncertain' }
      : null;
  });
  useCommandWithin(cursor, 'item.moveDown', () => step('down'), section === 'today', selected === id ? id : null);
  useCommandWithin(cursor, 'item.moveUp', () => step('up'), section === 'today', selected === id ? id : null);
  return (
    <Row row={row} selected={selected === id} open={open} finish={finish} routine={routine} problem={problem} ref={cursor}>
      {row.itemType === 'routine' && <RoutineDone routine={routine} log={finish} busy={busy} />}
      {section === 'today' && (
        <IconButton
          name="close"
          label={'Remove ' + row.title + ' from Do next'}
          disabled={busy}
          onClick={() => run(() => actions.removeFromDoNext(id))}
        />
      )}
      {section === 'slipped' && (
        <>
          <Button data-add="" disabled={busy} onClick={now}>
            Do now
          </Button>
          <Button data-resched="" onClick={reschedule}>
            New window
          </Button>
          <Button disabled={busy} onClick={() => run(() => actions.resolveSlip(id, { kind: 'someday' }))}>
            Someday
          </Button>
          <Button disabled={busy} onClick={() => run(() => actions.archive(id))}>
            Archive
          </Button>
        </>
      )}
      {section === 'candidate' && (
        <Button data-add="" disabled={busy} onClick={add}>
          + Do next
        </Button>
      )}
    </Row>
  );
}

/** How many "Keeps coming back" holds: the most repeated ones. */
const RETURNING = 8;
function Day({ data, actions }: { data: DoNextData; actions: DoNextActions }) {
  const [ordering, order] = useState(false);
  const drag = useDrag();
  const canOrder = data.entries.length > 1;
  useCommand('list.reorder', () => order(!ordering), canOrder);
  const [carry, setCarry] = useState(false);
  const folds = useFolds<Fold>();
  const [full, setFull] = useState('');
  const { slipped, openWindows, oftenRepeated } = data.candidates;
  const today = folds.shown('today', data.entries);
  const known = useRef(data.entries);
  useLayoutEffect(() => {
    // Something added past the fold opens the rest, so it is in sight.
    const before = new Set(known.current.map((row) => row.id));
    known.current = data.entries;
    if (data.entries.slice(today.length).some((row) => !before.has(row.id))) folds.unfold('today');
  }, [data.entries]);
  const step: DoNextActions['step'] = (id, direction) => {
    // A step past the fold opens the rest, so the row moved stays in sight and keeps the focus.
    if (direction === 'down' && today.length < data.entries.length && id === today.at(-1)?.id) folds.unfold('today');
    return actions.step(id, direction);
  };
  useRowKeys();
  const rows = (list: readonly NodeRow[], section: Section, fold: Fold, empty = 'None.') =>
    list.length ? (
      <>
        {folds.shown(fold, list).map((row) => (
          <DayRow key={row.id} row={row} section={section} actions={{ ...actions, step }} full={setFull} />
        ))}
        {folds.toggle(fold, list.length)}
      </>
    ) : (
      <Empty>{empty}</Empty>
    );
  return (
    <>
      <Card className="daily" label="Today">
        <div className="todayhead">
          <Landscape />
          <h2>Today</h2>
          <div className="meter">
            {data.slots.length <= 7 && data.slots.map((filled, i) => <i aria-hidden="true" key={i} className={filled ? 'full' : ''} />)}
            <span>
              {data.entries.length} of {data.limit}
              {data.over > 0 && ' · over limit'}
            </span>
          </div>
          {canOrder && (
            <Quiet id="order-today" aria-pressed={ordering} onClick={() => order(!ordering)}>
              {ordering ? 'Done' : 'Reorder'}
            </Quiet>
          )}
        </div>
        {ordering && canOrder ? (
          <>
            {today.map((row, index) => (
              <Ordered key={row.id} row={row} index={index} count={data.entries.length} drag={drag}
                step={(direction) => step(row.id, direction)}
                drop={(moving, at) => actions.drop(moving.id, { at, nodeId: row.id })} />
            ))}
            {folds.toggle('today', data.entries.length)}
          </>
        ) : rows(data.entries, 'today', 'today', 'Nothing picked yet. Choose from the candidates below.')}
      </Card>
      {full && (
        <div className="notice" role="status">
          “{full}” was scheduled for today. Do next was full.<Quiet onClick={() => setFull('')}>Dismiss</Quiet>
        </div>
      )}
      {data.routineOffers.map(({ row }) => (
        <AfterFinish key={row.id} id={row.id} />
      ))}
      {data.overdue.length > 0 && (
        <>
          <h2 className="slipped">
            <Icon name="deadline" />
            Overdue
          </h2>
          <Card label="Overdue">{rows(data.overdue, 'overdue', 'overdue')}</Card>
        </>
      )}
      <h2 className="slipped">
        <Icon name="slip" />
        Slipped <span className="pill warn">{slipped.length}</span>
        {data.carry.length > 0 && (
          <Quiet data-carry="" onClick={() => setCarry(true)}>
            Carry all to…
          </Quiet>
        )}
      </h2>
      <Card label="Slipped" className="dayslip">
        {rows(slipped, 'slipped', 'slipped', 'Nothing slipped.')}
      </Card>
      <h2>
        <Icon name="open" />
        Window open now <span className="pill">{openWindows.length}</span>
      </h2>
      <Card label="Window open now">{rows(openWindows, 'candidate', 'open')}</Card>
      {data.routines.length > 0 && (
        <>
          <h2>
            <Icon name="routine" />
            Routines <span className="pill">{data.routines.length}</span>
          </h2>
          <Card label="Routines">
            {folds.shown('routines', data.routines).map((row) => (
              <Entry key={row.id} row={row} actions={actions} doNextKey={false} />
            ))}
            {folds.toggle('routines', data.routines.length)}
          </Card>
        </>
      )}
      <h2>
        <Icon name="repeat" />
        Keeps coming back
      </h2>
      <Card label="Keeps coming back">{rows(oftenRepeated.slice(0, RETURNING), 'candidate', 'returning')}</Card>
      {carry && <Carry groups={data.carry} actions={actions} close={() => setCarry(false)} />}
    </>
  );
}

export function DoNext() {
  const view = useDoNextView();
  return (
    <div className="day" aria-busy={view.refreshing}>
      <div className="head">
        <h1>Do next</h1>
        {view.data && (
          <span className="date">
            <Icon name="date" />
            {view.data.today.long}
          </span>
        )}
      </div>
      <ReadStatus view={view} label="Do next">
        <div className="placeholder" />
        <div className="placeholder" />
        <div className="placeholder" />
      </ReadStatus>
      {view.data && <Day data={view.data} actions={view.actions} />}
    </div>
  );
}
