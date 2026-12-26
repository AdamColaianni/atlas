import { useRef, useState } from 'react';
import { Link, useNavigation, useListsView, useOverlay, type ListDetail, type ListsActions, type ListCard } from '../index.js';
import { Button, Card, Quiet } from '../ui/controls.js';
import { Icon } from '../ui/icons.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Entries } from './Rows.js';
import { Ordered, useWork } from './Work.js';
import { ListForm } from './ListForm.js';

function ListLink({ list }: { list: ListCard & { entryCount?: number } }) {
  return (
    <Link data-cursor="" className="lineup entry" to={list.to}>
      <div>
        <b>{list.title}</b>
        <div className="meta">
          {list.placeLabel} · {list.ruleLabel}
          {list.entryCount !== undefined && ' · ' + list.entryCount + (list.entryCount === 1 ? ' entry' : ' entries')}
        </div>
      </div>
      <Icon name="right" />
    </Link>
  );
}
function Detail({ list, actions }: { list: ListDetail; actions: ListsActions }) {
  const [editing, set] = useState(false),
    [form, show] = useState<'edit' | 'add' | null>(null);
  const button = useRef<HTMLButtonElement>(null),
    ref = useOverlay<HTMLDivElement>(editing, { keepFocus: true, onClose: () => set(false), returnFocus: () => button.current });
  const action = useAction();
  const byId = new Map([...list.left, ...list.finished, ...list.archivedEntries].map((r) => [r.id, r]));
  const all = list.order.flatMap((id) => byId.get(id) ?? []);
  const entries = all.filter((r) => r.bucket !== 'archived');
  const work = useWork(entries, actions);
  return (
    <div className="book" ref={ref}>
      <div className="crumb">
        <Link to={{ name: 'lists' }}>Lists</Link> › {list.placeLabel}
      </div>
      <div className="head">
        <h1>{list.title}</h1>
        {list.archived ? (
          <Button aria-label={'Restore ' + list.title} onClick={() => action.run(() => actions.restoreList(list.id))}>
            Restore
          </Button>
        ) : (
          <Quiet ref={button} aria-expanded={editing} onClick={() => set(!editing)}>
            <Icon name="settings" />
            List settings
          </Quiet>
        )}
      </div>
      {editing && (
        <div className="area-options">
          {list.kind !== 'period' && <Button onClick={() => show('edit')}>Rename or pin…</Button>}
          {!list.computed && <Button onClick={() => show('add')}>Add entries…</Button>}
          <Button
            onClick={() =>
              action.run(
                () => actions.archiveList(list.id),
                () => set(false),
              )
            }
          >
            Archive list
          </Button>
        </div>
      )}
      {action.problem}
      {editing && !list.computed ? (
        <Card label="Entries">
          {all.map((row, index) => (
            <Ordered
              key={row.id}
              row={row}
              note={row.note}
              index={index}
              count={all.length}
              step={(d) => actions.step(list, row.id, d)}
            >
              <Quiet
                aria-label={'Remove ' + row.title}
                disabled={action.busy}
                onClick={() => action.run(() => actions.removeEntry(list.id, row.id))}
              >
                Remove
              </Quiet>
            </Ordered>
          ))}
        </Card>
      ) : (
        <>
          {!list.archived && work.bar}
          <Entries title={list.computed ? list.ruleLabel : 'Entries'} rows={entries} actions={actions} selection={work.selection} />
          {!!list.archivedEntries.length && <Entries title="Archived" rows={list.archivedEntries} actions={actions} />}
        </>
      )}
      {form && <ListForm list={list} append={form === 'add'} close={() => show(null)} />}
    </div>
  );
}
export default function Lists() {
  const { route } = useNavigation(),
    view = useListsView(route.name === 'lists' ? route.listId : undefined),
    { data, actions } = view,
    [open, set] = useState(false);
  const work = useWork(data?.chosen ? [] : (data?.periodLists.flatMap((l) => [...l.left, ...l.finished]) ?? []), actions);
  return (
    <>
      <ReadStatus view={view} label="lists" />
      {data &&
        (data.chosen ? (
          <Detail key={data.chosen.id} list={data.chosen} actions={actions} />
        ) : (
          <>
            <div className="head">
              <h1>Lists</h1>
              <div className="actions">
                <Link className="sectionlink" to={{ name: 'people' }}>
                  <Icon name="person" />
                  People
                </Link>
                <Button onClick={() => set(true)}>
                  <Icon name="plus" />
                  New list
                </Button>
              </div>
            </div>
            <p className="lede">Checking off a task here marks it done everywhere.</p>
            {!!(data.own.length + data.archivedLists.length) && (
              <Card label="Lists">
                {data.own.map((l) => (
                  <ListLink key={l.id} list={l} />
                ))}
                {!!data.archivedLists.length && (
                  <details className="review">
                    <summary>
                      <Icon name="right" />
                      Archived · {data.archivedLists.length}
                    </summary>
                    {data.archivedLists.map((l) => (
                      <ListLink key={l.id} list={l} />
                    ))}
                  </details>
                )}
              </Card>
            )}
            {data.periodLists.map((l, i) => (
              <div key={l.id}>
                <div className="split">
                  <h2>
                    {l.title}
                    <span className="pill">period list</span>
                  </h2>
                  {i === 0 && work.bar}
                </div>
                <Entries title="Left to do" rows={l.left} actions={actions} selection={work.selection} empty="Nothing left to do." />
                <Entries title="Finished" rows={l.finished} when actions={actions} selection={work.selection} empty="Nothing finished yet." />
              </div>
            ))}
            {open && <ListForm close={() => set(false)} />}
          </>
        ))}
    </>
  );
}
