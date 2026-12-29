import { useLayoutEffect, useRef, useState } from 'react';
import { formKey, useNavigation, useInboxView, useCapture, useThoughtView, type InboxEntry, type ThoughtActions, type ThoughtCard } from '../index.js';
import { Button, Lock, Switch, Card, Empty } from '../ui/controls.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { SidePanel, Editor, UNCHANGED } from '../ui/overlay.js';
import { ThoughtBlock } from './Item.js';
import { Erase } from './ItemDialogs.js';
import { History } from './History.js';
import { Undo } from './Undo.js';
import { ServerNote } from './NodeDetails.js';
import { useRowKeys } from './Rows.js';

function Wording({ id, text, actions, close }: { id: string; text: string; actions: ThoughtActions; close: () => void }) {
  const [opened] = useState(text);
  return (
    <Editor
      draftKey={formKey.words(id)}
      saved={{ text }}
      title="Edit wording"
      submit="Save changes"
      close={close}
      save={async (_, changed) => (changed.text === undefined ? UNCHANGED : actions.edit(id, changed.text))}
    >
      <label>
        Thought
        <textarea required name="text" className="control" defaultValue={opened} />
      </label>
    </Editor>
  );
}
/** What its controls call a thought: its words, or that they were erased. */
const nameOf = (thought: ThoughtCard) => (thought.scrubbed ? 'scrubbed thought' : thought.text);
export function Thought({ id, phone }: { id: string; phone: boolean }) {
  const view = useThoughtView(id),
    { data, actions } = view,
    action = useAction(),
    { select } = useNavigation();
  const [dialog, set] = useState<'edit' | 'erase' | null>(null);
  const close = () => set(null);
  return (
    <SidePanel label={data?.heading ?? 'Thought'} phone={phone} close={() => select(null)}>
      {phone && <Undo />}
      <ReadStatus view={view} label="thought" />
      {data && (
        <>
          <h3>{data.heading}</h3>
          <ThoughtBlock thought={data.thought} edit={() => set('edit')} />
          <div className="sub">
            <div className="access">
              <b>AI agents can read</b>
              <Switch
                label={'AI agents can read · ' + nameOf(data.thought)}
                checked={data.agentsCanRead}
                disabled={action.busy}
                onClick={() => action.run(() => actions.setPrivate(id, data.agentsCanRead))}
              />
            </div>
            {action.problem}
            {data.canErase && (
              <button className="erase" onClick={() => set('erase')}>
                Erase a secret from thought and history…
              </button>
            )}
          </div>
          <History owner={id} entries={data.history} />
          {dialog === 'edit' && (
            <Wording id={id} text={data.thought.text} actions={actions} close={close} />
          )}
          {dialog === 'erase' && <Erase data={{ erase: { only: id, available: data.canErase, choices: [] } }} close={close} />}
        </>
      )}
    </SidePanel>
  );
}
function Unsorted({ entry, trash }: { entry: InboxEntry; trash: ThoughtActions['trash'] }) {
  const { select, selected } = useNavigation(),
    capture = useCapture(),
    action = useAction();
  const open = selected === entry.id;
  return (
    <>
      <div className={'it inbox' + (open ? ' sel' : '')} onClick={() => select(open ? null : entry.id)}>
        <button className="core tt" data-cursor="" aria-expanded={open}>
          {entry.private && <Lock />}
          {entry.scrubbed ? <span className="pill">scrubbed</span> : entry.text}
          <ServerNote thought={entry} />
          <small>
            {entry.scrubbed ? 'Scrubbed' + (entry.scrubbedAt ? ' · ' + entry.scrubbedAt.label : '') : entry.capturedAt.label}
            {entry.closest && ' · closest: ' + entry.closest.row.addressLabel}
          </small>
        </button>
        <span
          className="bad"
          onClick={(e) => {
            if (e.target !== e.currentTarget) e.stopPropagation();
          }}
        >
          <Button
            className="action"
            aria-label={'Move to Trash · ' + nameOf(entry)}
            disabled={action.busy}
            onClick={() => action.run(() => trash(entry.id))}
          >
            Move to Trash
          </Button>
          {entry.canPlace && (
            <Button
              className="pri"
              aria-label={'Place ' + nameOf(entry)}
              onClick={() => {
                if (open) select(null);
                capture.actions.beginFor(entry.id);
              }}
            >
              Place…
            </Button>
          )}
        </span>
      </div>
      {action.problem}
    </>
  );
}
export default function Inbox() {
  const view = useInboxView(),
    { data } = view,
    { selected, select } = useNavigation();
  useRowKeys();
  // Close the panel in the same paint that removes its row, even if the write answers before the Inbox refresh.
  const leaving = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (leaving.current !== selected) leaving.current = null;
    if (leaving.current && data && !data.thoughts.some((entry) => entry.id === selected)) {
      leaving.current = null;
      select(null);
    }
  }, [data, selected, select]);
  async function trash(id: string) {
    if (selected === id) leaving.current = id;
    const result = await view.actions.trash(id);
    if (!result.ok && leaving.current === id) leaving.current = null;
    return result;
  }
  return (
    <>
      <h1>Inbox</h1>
      <p className="lede">Choose a home for each thought or move it to Trash.</p>
      <ReadStatus view={view} label="inbox" />
      {data && (
        <Card
          label="Unsorted"
          header={
            <>
              Unsorted<span className="n">{data.count}</span>
            </>
          }
        >
          {data.thoughts.map((entry) => (
            <Unsorted key={entry.id} entry={entry} trash={trash} />
          ))}
          {!data.count && <Empty>Inbox zero.</Empty>}
        </Card>
      )}
    </>
  );
}
