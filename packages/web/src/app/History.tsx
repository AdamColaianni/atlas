import { useState } from 'react';
import { TYPE_FIELDS, useHistoryView, type BatchCard, type BatchLine, type HistoryEntry, type MergedRow } from '../index.js';
import { Button, Quiet, RowLock } from '../ui/controls.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Icon } from '../ui/icons.js';

const previewLength = 180;
const long = (text: string | null) => text !== null && text.length > previewLength;
const changed = { title: 'Title', notes: 'Notes', field: 'Field', thought: 'Thought', link: 'Link', entryNote: 'Entry note' };
// History can include fields from a type the item no longer has.
const fieldLabels = new Map([
  ['waitingOn', 'Waiting on'],
  ['rhythm', 'Rhythm'],
]);
for (const { name, label } of Object.values(TYPE_FIELDS).flat()) fieldLabels.set(name, label);

function Wording({ entry, owner }: { entry: HistoryEntry; owner: string }) {
  const [full, setFull] = useState(false);
  if (!entry.wording.length) return null;
  const display = (text: string | null) => {
    if (text === null || text === '') return <i>None</i>;
    if (full || !long(text)) return text;
    return text.slice(0, previewLength).replace(/[\uD800-\uDBFF]$/, '') + '…';
  };
  return (
    <div className="wording">
      {entry.wording.map(({ what, field, before, after }, index) => (
        <div key={index}>
          <b>{field === null ? changed[what] : fieldLabels.get(field) ?? field}</b>
          <div><span>Before</span> {display(before)}</div>
          <div><span>After</span> {display(after)}</div>
        </div>
      ))}
      {entry.wording.some(({ before, after }) => long(before) || long(after)) && (
        <Quiet id={'wording-' + owner + '-' + entry.opId} aria-expanded={full} onClick={() => setFull(!full)}>
          {full ? 'Show less' : 'Show full text'}
        </Quiet>
      )}
    </div>
  );
}

function BatchEdit({ line, owner }: { line: BatchLine; owner: string }) {
  // A short rename already gives both titles in the batch sentence.
  const first = line.wording[0];
  const rename = line.op === 'node.rename' && first?.what === 'title';
  if (rename && line.wording.length === 1 && !long(first.before) && !long(first.after)) return line.text;
  return (
    <>
      {rename ? line.label : line.text}
      <Wording entry={line} owner={owner} />
    </>
  );
}

export function Batch({
  id,
  entries,
  formerByOp,
  owner,
  card,
  undo,
}: {
  id: string;
  entries?: readonly HistoryEntry[];
  formerByOp?: ReadonlyMap<string, string>;
  owner: string;
  card: BatchCard;
  undo?: ReturnType<typeof useHistoryView>['actions']['undoBatch'];
}) {
  const [open, setOpen] = useState(false);
  // The batch's lines are read when it is opened. Its card is in the list of batches every one of these shares.
  const view = useHistoryView(open ? id : null);
  const batch = view.data?.chosen ?? card;
  const lines = view.data?.chosen?.entries;
  const action = useAction();
  const shown = new Set(lines?.map((line) => line.opId));
  const remaining = lines && entries ? entries.filter((entry) => entry.wording.length && !shown.has(entry.opId)) : [];
  const count = (lines?.length ?? 0) + remaining.length;
  return (
    <div className="review">
      <div className="split">
        <details open={open} aria-busy={open && view.status === 'loading'}>
          <summary
            onClick={(e) => {
              e.preventDefault();
              setOpen(!open);
            }}
          >
            <Icon name="right" />
            <span>
              {batch.actor.label} · {lines ? count + (count === 1 ? ' change' : ' changes') : 'Changes'}
            </span>
          </summary>
          {open && view.error && <ReadStatus view={view} label="changes" />}
          {lines && (
            <ol>
              {lines.map((line) => (
                <li key={line.opId}>
                  <Former title={formerByOp?.get(line.opId)} />
                  <RowLock row={line} />
                  <BatchEdit line={line} owner={owner} />
                </li>
              ))}
              {remaining.map((entry) => (
                <li key={entry.opId}>
                  <Event entry={entry} owner={owner} former={formerByOp?.get(entry.opId)} />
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
      {action.problem}
    </div>
  );
}

function Former({ title }: { title?: string }) {
  return title ? <div className="former">Merged from “{title}”</div> : null;
}

function Event({ entry, owner, former }: { entry: HistoryEntry; owner: string; former?: string }) {
  return (
    <article>
      <Former title={former} />
      {entry.label}
      <Wording entry={entry} owner={owner} />
      <div className="meta">{[entry.actor.label, entry.device?.name, entry.at.label].filter(Boolean).join(' · ')}</div>
    </article>
  );
}

type HistoryProps = { entries: readonly HistoryEntry[]; owner: string; mergedFrom?: readonly MergedRow[] };

export function History(props: HistoryProps & { cards?: readonly BatchCard[] }) {
  if (!props.cards && props.entries.some((entry) => entry.batchId)) return <BatchHistory {...props} />;
  return <HistoryList {...props} />;
}

function BatchHistory(props: HistoryProps) {
  const view = useHistoryView();
  if (view.status === 'loading') return null;
  return (
    <>
      <ReadStatus view={view} label="batches" />
      <HistoryList {...props} cards={view.data?.batches} />
    </>
  );
}

function HistoryList({ entries, owner, cards, mergedFrom }: HistoryProps & { cards?: readonly BatchCard[] }) {
  const [all, setAll] = useState(false);
  // Expanded batches read their lines separately. Only the node's own history carries the former ids.
  const titles = new Map(mergedFrom?.map(({ row }) => [row.id, row.title]));
  const formerByOp = new Map<string, string>();
  // A batch takes one place in the short list, even when several lines belong to it.
  const groups = new Map<string, HistoryEntry[]>();
  for (const entry of entries) {
    const title = entry.formerNodeId && titles.get(entry.formerNodeId);
    if (title) formerByOp.set(entry.opId, title);
    const key = entry.batchId ?? entry.opId;
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  if (!groups.size) return null;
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
          .map((group) => {
            const entry = group[0]!;
            const card = entry.batchId && cards?.find((one) => one.id === entry.batchId);
            // A batch older than the available summaries still has its local entries.
            return card ? (
              <Batch key={card.id} entries={group} formerByOp={formerByOp} owner={owner} id={card.id} card={card} />
            ) : (
              group.map((one) => <Event key={one.opId} entry={one} owner={owner} former={formerByOp.get(one.opId)} />)
            );
          })}
      </div>
    </div>
  );
}
