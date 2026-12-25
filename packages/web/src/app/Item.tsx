import { Offer } from './Rows.js';
import { usePanelCommand, type ItemRequest } from './item-request.js';
import { Fragment, useState, useEffect } from 'react';
import { Link, useDetailView, useLevelChange, useNavigation, type LinkRow, type ThoughtCard } from '../index.js';
import { Button, Lock, RowLock, Quiet, Settings, Switch, IconButton } from '../ui/controls.js';
import { Icon } from '../ui/icons.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Dialog, SidePanel } from '../ui/overlay.js';
import { WindowBadge, Deadline } from '../ui/row.js';
import { Undo } from './Undo.js';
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
      <span className="pill">{row.itemType}</span>
      {topic.data?.row.isProject && <span className="pill proj">in a project</span>}
    </>
  );
  return (
    <>
      <Settings label="Item settings" badges={badges}>
        <Quiet onClick={() => edit('edit')}>
          <Icon name="pen" />
          Edit details
        </Quiet>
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
      {action.problem}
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

function Facts({ data, actions, edit }: SectionProps) {
  const { row, waiting, cameBack } = data;
  const action = useAction();
  return (
    <dl>
      <dt>State</dt>
      <dd>
        {data.stateLabel}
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
      {row.deadline && (
        <>
          <dt>Deadline</dt>
          <dd>
            <Deadline value={row.deadline} />
          </dd>
        </>
      )}
      {data.fields.map((field) => (
        <Fragment key={field.name}>
          <dt>{field.label}</dt>
          <dd>{field.display}</dd>
        </Fragment>
      ))}
      {data.body && (
        <>
          <dt>Notes</dt>
          <dd>{data.body}</dd>
        </>
      )}
      <dt>Lives in</dt>
      <dd>{row.homeLabel}</dd>
      <dt>On lists</dt>
      <dd>{data.lists.map((list) => list.title).join(', ') || 'none'}</dd>
    </dl>
  );
}

function Linked({ link }: { link: LinkRow }) {
  const { select } = useNavigation();
  const { open, text } = link;
  if (open.kind === 'node') return <Quiet onClick={() => select(open.to.selected)}>{text}</Quiet>;
  const href = open.kind === 'folder' ? 'file://' + encodeURI(open.path) : open.kind === 'url' ? open.href : null;
  return href ? (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {text}
    </a>
  ) : (
    <span>{text}</span>
  );
}

export function Links({ data, actions, edit }: SectionProps) {
  const action = useAction();
  return (
    <div className="sub links">
      <div className="split">
        <b>Links</b>
        <Quiet onClick={() => edit('link')}>
          <Icon name="plus" />
          Add link
        </Quiet>
      </div>
      {data.links.outgoing.map((link) => (
        <div key={link.id} className="linkrow">
          <Icon name={link.open.kind === 'url' ? 'open' : link.open.kind === 'folder' ? 'folder' : 'link'} />
          <Linked link={link} />
          <IconButton name="close" label={'Remove link to ' + link.text} onClick={() => action.run(() => actions.unlink(link.id))} />
        </div>
      ))}
      {action.problem}
    </div>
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
    { routine, row } = data;
  if (!routine) return null;
  const log = (day?: string) => action.run(() => actions.logRoutine(row.id, day));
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
      <div className="split">
        <DayInput id="lastDone" required date={routine.lastDone?.day.date ?? null} commit={log} />
        {routine.doneToday ? (
          <span className="pill next">Done today</span>
        ) : (
          <Button className="pri" disabled={action.busy} onClick={() => log()}>
            Done today
          </Button>
        )}
      </div>
      {action.problem}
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
      <Facts {...props} />
      {data.scheduling && <Schedule {...props} {...focus} form={data.scheduling} newPeriod={() => setKind('period')} />}
      <DoNextControl {...props} />
      <Links {...props} />
      {data.thoughts.length > 0 && (
        <div className="sub">
          <b>Original thought{data.thoughts.length > 1 ? 's' : ''}</b>
          {data.thoughts.map((thought) => (
            <ThoughtBlock key={thought.id} thought={thought} edit={() => setKind(thought)} />
          ))}
        </div>
      )}
      <Offer {...props} />
      <History entries={data.history} />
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
