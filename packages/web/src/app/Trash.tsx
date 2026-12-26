import { useEffect, useRef, useState } from 'react';
import { emptyTrashLabel, useTrashView, type TrashRow, type TrashedThoughtRow, type TrashActions } from '../index.js';
import { Button, Card, Lock, Quiet, RowMarks } from '../ui/controls.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Dialog } from '../ui/overlay.js';
import { Icon } from '../ui/icons.js';
import { ServerNote } from './NodeDetails.js';
import { useRowKeys } from './Rows.js';

function Deleted({ row, actions }: { row: TrashRow; actions: TrashActions }) {
  const action = useAction();
  return (
    <>
      <div className="lineup">
        <span className="glyph">
          <Icon name={row.itemType ?? (row.kind === 'area' ? 'folder' : 'lists')} />
        </span>
        <div>
          <b>
            <RowMarks row={row} />
            {row.title}
          </b>
          <div className="meta">
            {row.kindLabel} · {row.where}
          </div>
        </div>
        <div className="meta stamp">{row.trashedAt?.label}</div>
        <Button
          data-cursor=""
          aria-label={'Restore ' + row.title}
          disabled={action.busy}
          onClick={() => action.run(() => actions.restore(row.id))}
        >
          Restore
        </Button>
      </div>
      {action.problem}
    </>
  );
}

const previewLength = 180;

function DeletedThought({ row, actions }: { row: TrashedThoughtRow; actions: TrashActions }) {
  const action = useAction();
  const [full, setFull] = useState(false);
  const long = row.text.length > previewLength;
  const preview = long ? row.text.slice(0, previewLength).replace(/[\uD800-\uDBFF]$/, '') + '…' : row.text;
  return (
    <>
      <div className="lineup trashed-thought">
        <span className="glyph">
          <Icon name="inbox" />
        </span>
        <div>
          <div className="tt">
            {row.private && <Lock />}
            {row.scrubbed ? <span className="pill">scrubbed</span> : full ? row.text : preview}
          </div>
          <ServerNote thought={row} />
          <div className="meta">
            Thought
            {long && (
              <Quiet id={'trash-text-' + row.id} aria-expanded={full} onClick={() => setFull(!full)}>
                {full ? 'Show less' : 'Show full text'}
              </Quiet>
            )}
          </div>
        </div>
        <div className="meta stamp">{row.trashedAt.label}</div>
        <Button
          id={'restore-thought-' + row.id}
          data-cursor=""
          aria-label={'Restore to the Inbox · ' + (row.scrubbed ? 'scrubbed thought' : preview)}
          disabled={action.busy}
          onClick={() => action.run(() => actions.restoreThought(row.id))}
        >
          Restore to the Inbox
        </Button>
      </div>
      {action.problem}
    </>
  );
}

export default function Trash() {
  const view = useTrashView(),
    { data, actions } = view,
    [asked, set] = useState<{ nodes: Set<string>; thoughts: Set<string> } | null>(null),
    cancel = useRef<HTMLButtonElement>(null),
    action = useAction();
  useRowKeys();
  const close = () => set(null);
  // What was listed when emptying was asked for, less what has left the trash since. Something trashed after that is not swept along.
  const nodeIds = asked && data ? data.nodes.filter((row) => asked.nodes.has(row.id)).map((row) => row.id) : [];
  const thoughtIds = asked && data ? data.thoughts.filter((row) => asked.thoughts.has(row.id)).map((row) => row.id) : [];
  const count = nodeIds.length + thoughtIds.length;
  const thoughtCount = thoughtIds.length === 1 ? '1 thought' : thoughtIds.length + ' thoughts';
  const nothingLeft = asked !== null && count === 0;
  useEffect(() => {
    if (nothingLeft) set(null);
  }, [nothingLeft]);
  return (
    <div className="book">
      <div className="head">
        <h1>Trash</h1>
        {!!data?.count && (
          <Button
            className="action"
            onClick={() => set({ nodes: new Set(data.nodes.map((row) => row.id)), thoughts: new Set(data.thoughts.map((row) => row.id)) })}
          >
            <Icon name="trash" />
            Empty trash
          </Button>
        )}
      </div>
      <ReadStatus view={view} label="trash" />
      {data &&
        (data.count ? (
          <Card
            label="Deleted"
            header={
              <>
                Deleted<span className="n">{data.count} in trash</span>
              </>
            }
          >
            {[...data.nodes, ...data.thoughts]
              .sort((a, b) => (b.trashedAt?.at ?? '').localeCompare(a.trashedAt?.at ?? ''))
              .map((row) =>
                'text' in row ? (
                  <DeletedThought key={'thought-' + row.id} row={row} actions={actions} />
                ) : (
                  <Deleted key={row.id} row={row} actions={actions} />
                ),
              )}
          </Card>
        ) : (
          <Card label="Empty" className="blank">
            <Icon name="trash" />
            <h3>Trash is empty</h3>
            <p>Deleted thoughts, areas, topics and items appear here.</p>
          </Card>
        ))}
      {data && count > 0 && (
        <Dialog title="Empty trash?" close={close} initial={() => cancel.current}>
          <div className="confirm">
            <p>
              {nodeIds.length === 0 ? (
                <>{count === 1 ? 'The listed thought' : 'All ' + count + ' listed thoughts'} will be permanently deleted.</>
              ) : (
                <>
                  {emptyTrashLabel(count)}{thoughtIds.length > 0 && ' (including ' + thoughtCount + ')'} and everything inside will be permanently deleted,
                  along with the thoughts filed there.
                </>
              )}{' '}
              The text will also be removed from history.
            </p>
            <b>This can’t be undone.</b>
            {action.problem}
            {!data.canEmpty && <ReadStatus view={view} label="trash" />}
            <div className="btns">
              <Button ref={cancel} onClick={close}>
                Cancel
              </Button>
              <Button
                disabled={action.busy || !data.canEmpty}
                className="pri action"
                onClick={() => action.run(() => actions.empty({ nodeIds, thoughtIds }), close)}
              >
                Empty trash
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
