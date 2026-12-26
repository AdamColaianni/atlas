import { useState } from 'react';
import { Link, filterPeople, usePeopleView, useNavigation } from '../index.js';
import { Card, Empty, RowLock, RowMarks } from '../ui/controls.js';
import { ReadStatus } from '../ui/feedback.js';
import { Icon } from '../ui/icons.js';
import { Entries } from './Rows.js';
import { useWork } from './Work.js';
export default function People() {
  const { route } = useNavigation(),
    view = usePeopleView(route.name === 'people' ? (route.personId ?? null) : null),
    { data, actions } = view;
  const work = useWork(data?.open ?? [], actions),
    [q, set] = useState('');
  const people = filterPeople(data?.people ?? [], q);
  return (
    <div className="book">
      <div className="crumb">
        <Link to={{ name: 'lists' }}>Lists</Link> › People
      </div>
      <ReadStatus view={view} label="people" />
      {data &&
        (data.person ? (
          <>
            <h1>
              <RowLock row={data.person} />
              {data.person.title}
            </h1>
            {work.bar}
            <Entries actions={actions} rows={data.open} title="Open" selection={work.selection} />
          </>
        ) : (
          <>
            <h1>Open work with…</h1>
            <p>
              <input
                type="search"
                className="control"
                placeholder="Filter by name or area"
                aria-label="Filter people"
                value={q}
                onChange={(e) => set(e.target.value)}
              />
            </p>
            <Card label="People">
              {people.map((p) => (
                <Link data-cursor="" className="lineup entry" key={p.id} to={p.open}>
                  <div>
                    <RowMarks row={p} />
                    {p.title}
                    <div className="meta">{p.homeLabel}</div>
                  </div>
                  <Icon name="right" />
                </Link>
              ))}
              {!people.length && <Empty>{data.people.length ? 'No matches.' : 'No people yet.'}</Empty>}
            </Card>
          </>
        ))}
    </div>
  );
}
