import { useState } from 'react';
import { Link, useByTypeView, useNavigation } from '../index.js';
import { Card, Empty, typeLabel } from '../ui/controls.js';
import { ReadStatus } from '../ui/feedback.js';
import { Entry, useRowKeys } from './Rows.js';
export default function Types() {
  const { route } = useNavigation(),
    view = useByTypeView(route.name === 'types' ? route.type : undefined),
    { data } = view;
  const [all, set] = useState(false);
  useRowKeys();
  return (
    <>
      <h1>By type</h1>
      <p className="lede">Find items of the same type across all areas.</p>
      <ReadStatus view={view} label="types" />
      {data && (
        <>
          <div className="btns">
            {data.tabs.map((tab) => (
              <Link key={tab.type} className={tab.chosen ? 'btn pri' : 'btn'} aria-current={tab.chosen ? 'page' : undefined} to={tab.route}>
                {typeLabel(tab.type)} {tab.count}
              </Link>
            ))}
          </div>
          <Card label={typeLabel(data.type)}>
            {data.projects.map((row) => (
              <Entry key={row.id} row={row} actions={view.actions}>
                {row.tasks.open} open
              </Entry>
            ))}
            {data.rows.slice(0, all ? undefined : 60).map((row) => (
              <Entry key={row.id} row={row} actions={view.actions} />
            ))}
            {!all && data.rows.length > 60 && (
              <button className="more" onClick={() => set(true)}>
                Show all {data.rows.length}
              </button>
            )}
            {!data.order.length && <Empty>No entries.</Empty>}
          </Card>
        </>
      )}
    </>
  );
}
