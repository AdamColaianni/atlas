import { useEffect, useRef, useState } from 'react';
import { emptyTrashLabel, useTrashView, type TrashRow, type TrashActions } from '../index.js';
import { Button, Card, RowLock } from '../ui/controls.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Dialog } from '../ui/overlay.js';
import { Icon } from '../ui/icons.js';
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
            <RowLock row={row} />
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
export default function Trash() {
  const view = useTrashView(),
    { data, actions } = view,
    [asked, set] = useState<readonly string[] | null>(null),
    cancel = useRef<HTMLButtonElement>(null),
    action = useAction();
  useRowKeys();
  const close = () => set(null);
  // What was listed when emptying was asked for, less what has left the trash since. Something trashed after that is not swept along.
  const listed = asked && data ? data.nodes.filter((row) => asked.includes(row.id)) : null;
  const nothingLeft = listed?.length === 0;
  useEffect(() => {
    if (nothingLeft) set(null);
  }, [nothingLeft]);
  return (
    <div className="book">
      <div className="head">
        <h1>Trash</h1>
        {!!data?.count && (
          <Button className="action" onClick={() => set(data.nodes.map((row) => row.id))}>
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
            {data.nodes.map((row) => (
              <Deleted key={row.id} row={row} actions={actions} />
            ))}
          </Card>
        ) : (
          <Card label="Empty" className="blank">
            <Icon name="trash" />
            <h3>Trash is empty</h3>
            <p>Deleted areas, topics and items appear here.</p>
          </Card>
        ))}
      {data && !!listed?.length && (
        <Dialog title="Empty trash?" close={close} initial={() => cancel.current}>
          <div className="confirm">
            <p>
              {emptyTrashLabel(listed.length)} and everything inside will be permanently deleted, including the thoughts filed there. Their text will also be
              removed from history.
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
                onClick={() => action.run(() => actions.empty({ nodeIds: listed.map((row) => row.id) }), close)}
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
