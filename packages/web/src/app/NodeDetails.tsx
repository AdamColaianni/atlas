import { Fragment, useState } from 'react';
import { isRhythm, RHYTHM_LABELS } from '../index.js';
import type { DetailActions, DetailData, LinkRow, LinkRows, ThoughtCard } from '../index.js';
import { IconButton, Quiet, Yearly, typeLabel } from '../ui/controls.js';
import { WindowLabel } from '../ui/row.js';
import { useAction } from '../ui/feedback.js';
import { Icon } from '../ui/icons.js';
import { useVisit } from './Rows.js';

type NotesProps = Pick<DetailData, 'body' | 'fields'>;

export function Notes({ body, fields }: NotesProps) {
  return (
    <>
      {fields.map((field) => (
        <Fragment key={field.name}>
          <dt>{field.name === 'rhythm' ? 'Rhythm' : field.label}</dt>
          <dd>{field.name === 'rhythm' && isRhythm(field.text) ? RHYTHM_LABELS[field.text] : field.display}</dd>
        </Fragment>
      ))}
      {body && (
        <>
          <dt>Notes</dt>
          <dd>{body}</dd>
        </>
      )}
    </>
  );
}

export function ServerNote({ thought }: { thought: ThoughtCard }) {
  return thought.note ? (
    <span className="server-note">
      <b>Note from Atlas</b> {thought.note}
    </span>
  ) : null;
}

function Linked({ link, incoming }: { link: LinkRow; incoming: boolean }) {
  const visit = useVisit();
  const { open, text, node } = link;
  const id = 'link-' + (incoming ? 'from-' : 'to-') + link.id;
  if (node)
    return (
      <Quiet id={id} onClick={() => visit(node)}>
        <Yearly row={node} />
        {link.label && link.label !== node.title ? node.title + ' · ' + link.label : text}
      </Quiet>
    );
  const href = open.kind === 'folder' ? 'file://' + encodeURI(open.path) : open.kind === 'url' ? open.href : null;
  return href ? (
    <a id={id} href={href} target="_blank" rel="noopener noreferrer">
      {text}
    </a>
  ) : (
    <span>{open.kind === 'other' && text !== link.ref ? text + ' · ' + link.ref : text}</span>
  );
}

type LinkProps = {
  links: LinkRows;
  owner: string;
  add?: () => void;
  unlink?: DetailActions['unlink'];
};

export function Links({ links, owner, add, unlink }: LinkProps) {
  const action = useAction();
  const incoming = links.incoming.filter((link) => !link.mutual);
  if (!add && !links.outgoing.length && !incoming.length) return null;
  function line(link: LinkRow, from: boolean) {
    return (
      <div key={link.id} className="linkrow">
        <Icon name={link.open.kind === 'url' ? 'open' : link.open.kind === 'folder' ? 'folder' : 'link'} />
        <div className="link-target">
          <span className="meta">{from ? 'Linked from' : link.mutual ? 'Linked both ways' : 'Links to'}</span>
          <Linked link={link} incoming={from} />
        </div>
        {!from && unlink && (
          <IconButton id={'unlink-' + link.id} name="close" label={'Remove link to ' + link.text} onClick={() => action.run(() => unlink(link.id))} />
        )}
      </div>
    );
  }
  return (
    <div className="sub links">
      {add && (
        <div className="split">
          {!!(links.outgoing.length || incoming.length) && <b>Links</b>}
          <Quiet id={'add-link-' + owner} onClick={add}>
            <Icon name="plus" />
            Add link
          </Quiet>
        </div>
      )}
      {links.outgoing.map((link) => line(link, false))}
      {incoming.map((link) => line(link, true))}
      {action.problem}
    </div>
  );
}

export function RoutineLog({ data }: { data: DetailData }) {
  const [open, set] = useState(false);
  const log = data.routineLog;
  if (!log.length) return data.routine ? <div className="routine-log meta">Never done</div> : null;
  return (
    <div className="routine-log">
      <Quiet id={'routine-log-' + data.row.id} aria-expanded={open} onClick={() => set(!open)}>
        <Icon name={open ? 'down' : 'right'} />
        Routine log · {log.length}
      </Quiet>
      {open && (
        <ol>
          {log.map((time, index) => (
            <li key={index}>
              <time dateTime={time.at}>{time.day.label}</time>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function Merged({ data }: { data: DetailData }) {
  if (!data.mergedFrom.length) return null;
  return (
    <div className="sub merged">
      <b>Merged into this {data.row.kind}</b>
      {data.mergedFrom.map(({ row, body, fields, mergedAt, droppedLinks }) => (
        <article key={row.id}>
          <Yearly row={row} />
          <b>{row.title}</b> <span className="pill">{row.itemType ? typeLabel(row.itemType) : row.isProject ? 'project' : row.kind}</span>
          {mergedAt && <div className="meta">Merged {mergedAt.label}</div>}
          {(fields.length > 0 || body || row.window || row.deadline || row.rhythm || row.waitingOn) && (
            <dl className="node-notes">
              <Notes body={body} fields={fields} />
              {row.rhythm && (
                <>
                  <dt>Rhythm</dt>
                  <dd>{row.rhythm.label}</dd>
                </>
              )}
              {row.waitingOn && (
                <>
                  <dt>Waiting on</dt>
                  <dd>{row.waitingOn}</dd>
                </>
              )}
              {row.window && (
                <>
                  <dt>Window</dt>
                  <dd>
                    <WindowLabel window={row.window} />
                    {(row.window.period || row.window.relative) && row.window.range && ' · ' + row.window.range}
                  </dd>
                </>
              )}
              {row.deadline && (
                <>
                  <dt>{row.nextDue ? 'Next due' : 'Deadline'}</dt>
                  <dd>{row.deadline.label}</dd>
                </>
              )}
            </dl>
          )}
          {droppedLinks.length > 0 && (
            <>
              <div className="meta">Not carried over</div>
              <dl className="node-notes">
                {droppedLinks.map(({ other, label }, index) => (
                  <Fragment key={index}>
                    <dt>Link label</dt>
                    <dd>
                      {other && <b>{other.title}</b>}
                      {label && <span className="link-label">{label}</span>}
                    </dd>
                  </Fragment>
                ))}
              </dl>
            </>
          )}
        </article>
      ))}
    </div>
  );
}
