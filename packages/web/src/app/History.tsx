import { useState } from 'react';
import { useHistoryView, type BatchCard, type HistoryEntry } from '../index.js';
import { Button, Quiet, RowLock } from '../ui/controls.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Icon } from '../ui/icons.js';

export function Batch({
  id,
  entry,
  card,
  undo,
}: {
  id: string;
  entry?: HistoryEntry;
  card?: BatchCard;
  undo?: ReturnType<typeof useHistoryView>['actions']['undoBatch'];
}) {
  const [open, setOpen] = useState(false);
  // The batch's lines are read when it is opened. Its card is in the list of batches every one of these shares.
  const view = useHistoryView(open ? id : null);
  const batch = view.data?.batches.find((one) => one.id === id) ?? card;
  const lines = view.data?.chosen?.entries;
  const action = useAction();
  return (
    <div className="review">
      {!open && <ReadStatus view={view} label="batch" />}
      {batch ? (
        <>
          <div className="split">
            <details open={open}>
              <summary
                onClick={(e) => {
                  e.preventDefault();
                  setOpen(!open);
                }}
              >
                <Icon name="right" />
                <span>
                  {batch.actor.label} · {lines ? lines.length + (lines.length === 1 ? ' change' : ' changes') : 'Changes'}
                </span>
              </summary>
              {open && <ReadStatus view={view} label="changes" />}
              {lines && (
                <ol>
                  {lines.map((line) => (
                    <li key={line.opId}>
                      <RowLock row={line} />
                      {line.text}
                    </li>
                  ))}
                </ol>
              )}
            </details>
            {batch.undone ? (
              <span className="pill">Undone</span>
            ) : (
              <Button disabled={action.busy} onClick={() => action.run(() => (undo ?? view.actions.undoBatch)(id))}>
                Undo
              </Button>
            )}
          </div>
          <div className="meta">{[batch.summary, batch.device?.name, batch.startedAt.label].filter(Boolean).join(' · ')}</div>
        </>
      ) : (
        view.data && entry && <Event entry={entry} />
      )}
      {action.problem}
    </div>
  );
}

function Event({ entry }: { entry: HistoryEntry }) {
  return (
    <article>
      {entry.label}
      <div className="meta">{[entry.actor.label, entry.device?.name, entry.at.label].filter(Boolean).join(' · ')}</div>
    </article>
  );
}

export function History({ entries }: { entries: readonly HistoryEntry[] }) {
  const [all, setAll] = useState(false);
  // A batch takes one place in the short list, even when several lines belong to it.
  const groups = new Map<string, HistoryEntry>();
  for (const entry of entries) {
    const key = entry.batchId ?? entry.opId;
    if (!groups.has(key)) groups.set(key, entry);
  }
  return (
    <div className="sub history">
      <div className="split">
        <h3>History</h3>
        {groups.size > 2 && (
          <Quiet data-history="" aria-expanded={all} onClick={() => setAll(!all)}>
            <Icon name="right" />
            {all ? 'Show recent' : 'Show all ' + groups.size}
          </Quiet>
        )}
      </div>
      <div className="log">
        {[...groups.values()]
          .slice(0, all ? undefined : 2)
          .map((entry) =>
            entry.batchId ? <Batch key={entry.batchId} entry={entry} id={entry.batchId} /> : <Event key={entry.opId} entry={entry} />,
          )}
      </div>
    </div>
  );
}
