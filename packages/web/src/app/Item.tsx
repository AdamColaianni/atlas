import { Offer, finishOf } from './Rows.js';
import { usePanelCommand, type ItemRequest } from './item-request.js';
import { Fragment, useState, useEffect } from 'react';
import { Link, useDetailView, useLevelChange, useNavigation, YEARLY, type ThoughtCard } from '../index.js';
import { Button, Lock, RowLock, Quiet, Settings, Switch, typeLabel } from '../ui/controls.js';
import { Icon } from '../ui/icons.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Dialog, SidePanel } from '../ui/overlay.js';
import { WindowBadge, Deadline } from '../ui/row.js';
import { Undo } from './Undo.js';
import { Links, Merged, Notes, RoutineLog, ServerNote } from './NodeDetails.js';
import { History } from './History.js';
import { ItemDialog, type EditKind, type ItemProps } from './ItemDialogs.js';
import { Schedule, DayInput, DoNextControl, type FocusRequest } from './Schedule.js';

type SectionProps = ItemProps & { edit: (kind: EditKind) => void };
function Options({ data, actions, edit, promoteRequested }: SectionProps & { promoteRequested?: boolean }) {
  const { row, privacy } = data;
  const { id } = row;
  const { select } = useNavigation();
  const close = () => select(null);
  const level = useLevelChange(id);
  const [types, showTypes] = useState(false);
  usePanelCommand('item.changeType', () => showTypes(true));
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (promoteRequested) setConfirm(true);
  }, [promoteRequested]);
  const up = level.data?.up;
  const action = useAction();
  const promote = useAction();
  const remove = () => {
    void action.run(() => actions.trash(id), close);
  };
  const archive = () => {
    void action.run(() => actions.archive(id), close);
  };
  usePanelCommand('item.trash', remove);
  usePanelCommand('item.archive', archive, !row.flags.archived);
  usePanelCommand('item.promote', () => setConfirm(true), !!up);
  const topic = useDetailView(row.node.topicId);
  const badges = (
    <>
      <span className="pill">{row.itemType && typeLabel(row.itemType)}</span>
      <span className="project-badge">
        {topic.data?.row.isProject && <span className="pill proj">in a project</span>}
      </span>
    </>
  );
  return (
    <>
      {types && (
        <Dialog title="Change type" withClose close={() => showTypes(false)}>
          <div className="confirm">
            <div className="btns">
              {data.typeChoices.map((type) => (
                <Button key={type} id={'type-' + type} aria-pressed={type === row.itemType} disabled={action.busy}
                  onClick={() => type !== row.itemType && action.run(() => actions.changeType(id, type), () => showTypes(false))}>
                  {typeLabel(type, true)}
                </Button>
              ))}
            </div>
            <p className="note">Fields that no longer apply stay in history.</p>
            {action.problem}
          </div>
        </Dialog>
      )}
      <Settings label="Item settings" badges={badges}>
        <div className="actions">
          <Quiet onClick={() => edit('edit')}>
            <Icon name="pen" />
            Edit details
          </Quiet>
          <Quiet id="change-type" onClick={() => showTypes(true)}>Change type</Quiet>
        </div>
        <div className="actions node-actions">
          <Button onClick={() => edit('move')}>Move…</Button>
          {up && <Button onClick={() => setConfirm(true)}>{up.label}</Button>}
          <Button onClick={() => edit('merge')}>Merge…</Button>
          {row.flags.archivedItself ? (
            <Button onClick={() => action.run(() => actions.restore(id))}>Restore</Button>
          ) : (
            <Button onClick={archive}>Archive</Button>
          )}
          <span className="actions">
            <Button className="action" onClick={remove}>
              Delete
            </Button>
          </span>
        </div>
        <ReadStatus view={level} label="level options" />
        <div className="access">
          <div>
            <b>{!privacy.agentsCanRead && <RowLock row={row} />}AI agents can read</b>
            <div className="meta">{privacy.label}</div>
          </div>
          <Switch
            label={'AI agents can read · ' + row.title}
            checked={privacy.agentsCanRead}
            disabled={!privacy.canChange || action.busy}
            onClick={() => action.run(() => actions.setPrivate(id, privacy.agentsCanRead))}
          />
        </div>
        {data.erase.available && (
          <button className="erase" onClick={() => edit('erase')}>
            Erase a secret from thought and history…
          </button>
        )}
      </Settings>
      {!types && action.problem}
      {confirm && up && (
        <Dialog title={up.question} close={() => setConfirm(false)}>
          <div className="confirm">
            <p>{up.description}</p>
            <p className="note">{up.note}</p>
            {promote.problem}
            <div className="btns">
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
              <Button className="pri" onClick={() => promote.run(level.actions.promote, close)}>
                {up.submit}
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}

function ItemDate({ data, actions }: ItemProps) {
  const action = useAction();
  const date = useAction();
  const { row } = data;
  const { dated } = row;
  if (row.itemType === 'person') return dated && (
    <>
      <dt>Birthday</dt>
      <dd><time dateTime={dated.stored.date}>{dated.stored.label}</time></dd>
      {dated.next && (
        <>
          <dt>Next</dt>
          <dd>
            <time dateTime={dated.next.date}>{dated.next.label}</time> <span className="pill">Yearly</span>
          </dd>
        </>
      )}
    </>
  );

  // Repetition can be set before the first date. Blurring the field to click
  // the switch can start both writes together, so each has its own busy state.
  const yearly = dated?.yearly ?? row.node.fields['repeats'] === YEARLY;
  return (
    <>
      <dt className="item-date-label"><label htmlFor="item-date">Date</label></dt>
      <dd className="item-date">
        <div className="access">
          <DayInput id="item-date" date={dated?.stored.date ?? null}
            commit={(value) => date.run(() => actions.setDate(row.id, value || null))} />
          <label htmlFor="yearly">
            <Switch
              id="yearly"
              label="Repeats every year"
              checked={yearly}
              disabled={action.busy}
              onClick={() => action.run(() => actions.setYearly(row.id, !yearly))}
            />
            Repeats every year
          </label>
        </div>
        <span className="meta occurrence" aria-live="polite">
          {!yearly ? 'One-time date' : dated?.next && <time dateTime={dated.next.date}>Next · {dated.next.label}</time>}
        </span>
        {date.problem}
        {action.problem}
      </dd>
    </>
  );
}

function Facts({ data, actions, edit }: SectionProps) {
  const { row, waiting, cameBack } = data;
  const { select } = useNavigation();
  const dateField = row.itemType === 'date' ? 'date' : row.itemType === 'person' && row.dated ? 'birthday' : null;
  const action = useAction();
  const again = () => void action.run(async () => {
    const result = await actions.doAgain(row.id);
    if (result.ok && result.value) select(result.value.node.id);
    return result;
  });
  usePanelCommand('item.again', again, row.done);
  const finish = finishOf(row, data.routine, actions, action.run);
  usePanelCommand('item.toggleDone', () => finish?.(), !!finish);
  return (
    <dl>
      <dt>State</dt>
      <dd>
        {data.stateLabel}
        {row.done && <Button id="do-again" disabled={action.busy} onClick={again}>Do it again</Button>}
        {waiting.canMark && (
          <Quiet data-wait="" onClick={() => edit('wait')}>
            Mark waiting…
          </Quiet>
        )}
        {waiting.isWaiting && (
          <Quiet data-ready="" onClick={() => action.run(() => actions.clearWaiting(row.id))}>
            Clear waiting
          </Quiet>
        )}
        {action.problem}
      </dd>
      {(row.itemType === 'task' || row.window) && (
        <>
          <dt>Window</dt>
          <dd>{row.window ? <WindowBadge window={row.window} slipped={row.flags.slipped} /> : <span className="note">No window yet</span>}</dd>
          <dt>Came back</dt>
          <dd>
            {cameBack.times ? (
              <>
                <span className="rp">×{cameBack.times}</span> You typed this thought {cameBack.times} more {cameBack.times === 1 ? 'time' : 'times'}{' '}
                after the first.
              </>
            ) : (
              'Once.'
            )}
          </dd>
        </>
      )}
      {!data.routine && row.deadline && (
        <>
          <dt>Deadline</dt>
          <dd>
            <Deadline value={row.deadline} />
          </dd>
        </>
      )}
      {dateField && <ItemDate data={data} actions={actions} />}
      <Notes body={data.body} fields={data.fields.filter((field) => field.name !== dateField)} />
      <dt>Lives in</dt>
      <dd>{row.homeLabel}</dd>
      <dt>On lists</dt>
      <dd>{data.lists.map((list) => list.title).join(', ') || 'None'}</dd>
    </dl>
  );
}

/** One thought in its own words, or the mark and the time it was erased. */
export function ThoughtBlock({ thought, edit }: { thought: ThoughtCard; edit: () => void }) {
  return (
    <div className="src">
      <div>
        {thought.private && <Lock />}
        {thought.scrubbed ? <span className="pill">scrubbed</span> : thought.text}
      </div>
      <ServerNote thought={thought} />
      {thought.scrubbed ? (
        <div className="meta">Scrubbed{thought.scrubbedAt && ' · ' + thought.scrubbedAt.label}</div>
      ) : (
        <Quiet onClick={edit}>Edit wording…</Quiet>
      )}
    </div>
  );
}

function Rhythm({ data, actions }: ItemProps) {
  const action = useAction(),
    due = useAction(),
    { routine, row } = data;
  if (!routine) return null;
  const { date, overdue } = routine.nextDue;
  const log = (day?: string) => action.run(() => actions.logRoutine(row.id, day));
  const setDue = (value: string) => due.run(() => actions.setDeadline(row.id, value || null));
  return (
    <div className="dateform sub">
      <b>Rhythm</b>
      <div className="btns" id="rhythm">
        {routine.rhythmChoices.map((c) => (
          <Button key={c.value} aria-pressed={c.current} disabled={action.busy} onClick={() => action.run(() => actions.setRhythm(row.id, c.value))}>
            {c.label}
          </Button>
        ))}
      </div>
      <label htmlFor="lastDone">Last done</label>
      <div className="split routine-date">
        <DayInput id="lastDone" required max={routine.latestLogDay} date={routine.lastDone?.day.date ?? null} commit={log} />
        {routine.doneToday ? (
          <span className="pill next">Done today</span>
        ) : (
          <Button className="pri" disabled={action.busy} onClick={() => log()}>
            Done today
          </Button>
        )}
      </div>
      {action.problem}
      <div className="due-heading">
        <label htmlFor="deadline">Next due</label>
        <span id="next-due-status" aria-live="polite">
          {!date ? (
            <span className="meta">No date set</span>
          ) : overdue ? (
            <span className="due late">
              <Icon name="deadline" />
              Overdue
            </span>
          ) : null}
        </span>
      </div>
      <div className="split routine-date">
        <DayInput id="deadline" describedBy="next-due-status" date={date?.date ?? null} commit={setDue} />
        {date && (
          <Quiet id="clear-next-due" aria-label="Clear next due" disabled={due.busy} onClick={() => setDue('')}>
            Clear
          </Quiet>
        )}
      </div>
      {due.problem}
    </div>
  );
}
function Details({ data, actions, request, ...focus }: ItemProps & FocusRequest & { request?: ItemRequest }) {
  const [kind, setKind] = useState<EditKind | null>(null);
  useEffect(() => {
    if (request && request.control !== 'schedule') {
      if (request.control !== 'promote') setKind(request.control);
      focus.focused();
    }
  }, [request]);
  const props = { data, actions, edit: setKind };
  const { row } = data;
  usePanelCommand('item.rename', () => setKind('edit'));
  usePanelCommand('item.move', () => setKind('move'));
  return (
    <>
      <div className="crumb">
        {row.home.map((part, index) => (
          <Fragment key={part.id}>
            {index > 0 && ' › '}
            <Link to={part.to.route} selected={part.to.selected}>
              {part.title}
            </Link>
          </Fragment>
        ))}
      </div>
      <h3>
        {row.flags.private && <Lock label={data.privacy.label} />}
        {row.title}
      </h3>
      <Options {...props} promoteRequested={request?.control === 'promote'} />
      {row.flags.archived && (
        <div className="split">
          <span className="pill">Archived</span>
          {data.archivedThrough && <span className="meta">Through {data.archivedThrough.title}</span>}
        </div>
      )}
      <Rhythm {...props} />
      <RoutineLog data={data} />
      <Facts {...props} />
      {data.scheduling && <Schedule {...props} {...focus} form={data.scheduling} newPeriod={() => setKind('period')} />}
      <DoNextControl {...props} />
      <Links links={data.links} owner={row.id} add={() => setKind('link')} unlink={actions.unlink} />
      <Merged data={data} />
      {data.thoughts.length > 0 && (
        <div className="sub">
          <b>Original thought{data.thoughts.length > 1 ? 's' : ''}</b>
          {data.thoughts.map((thought) => (
            <ThoughtBlock key={thought.id} thought={thought} edit={() => setKind(thought)} />
          ))}
        </div>
      )}
      <Offer {...props} />
      <History owner={row.id} entries={data.history} mergedFrom={data.mergedFrom} />
      {kind && <ItemDialog data={data} actions={actions} kind={kind} close={() => setKind(null)} />}
    </>
  );
}

export function Item({
  id,
  phone,
  keepFocus,
  ...focus
}: FocusRequest & { id: string; phone: boolean; keepFocus?: boolean; request?: ItemRequest }) {
  const { select } = useNavigation();
  const view = useDetailView(id);
  return (
    <SidePanel phone={phone} keepFocus={keepFocus} close={() => select(null)}>
      {phone && <Undo />}
      <ReadStatus view={view} label="details">
        <div className="placeholder" />
        <div className="placeholder" />
      </ReadStatus>
      {view.data &&
        (view.data.row.kind === 'item' && !view.data.row.flags.trashed ? (
          <Details data={view.data} actions={view.actions} {...focus} />
        ) : (
          <h3>{view.data.row.title}</h3>
        ))}
    </SidePanel>
  );
}
