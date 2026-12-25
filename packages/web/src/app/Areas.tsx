import { Link, useAreasView } from '../index.js';
import { RowLock } from '../ui/controls.js';
import { ReadStatus } from '../ui/feedback.js';
import { Icon } from '../ui/icons.js';
import { AreasHeader } from './AreasHeader.js';
import { useRowKeys } from './Rows.js';
export default function Areas() {
  const view = useAreasView(),
    { data } = view;
  useRowKeys();
  return (
    <>
      <AreasHeader page="areas" view={view} />
      <ReadStatus view={view} label="areas" />
      {data &&
        (['current', 'reference', 'archived'] as const).map((group) => (
          <div key={group} className={'g-' + group}>
            <div className="gh">{group === 'archived' ? 'archive' : group}</div>
            <div className="grid">
              {data[group].map((a) => (
                <Link key={a.id} data-cursor="" className="card" to={a.page}>
                  <b>
                    <Icon name="folder" />
                    <RowLock row={a.row} />
                    {a.title}
                  </b>
                  <p>{a.summary}</p>
                  <div className="meta">
                    <span>{a.counts.topics} topics</span>
                    <span>{a.counts.items} items</span>
                    {!!a.counts.open && (
                      <span>
                        <i>{a.counts.open}</i> open
                      </span>
                    )}
                    {!!a.scheduled && (
                      <span>
                        <i>{a.scheduled}</i> scheduled
                      </span>
                    )}
                    {!!a.counts.slipped && <span className="action">{a.counts.slipped} slipped</span>}
                  </div>
                </Link>
              ))}
            </div>
          </div>
        ))}
    </>
  );
}
