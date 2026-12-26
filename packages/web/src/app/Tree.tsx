import { Link, useTreeView, useNavigation, useCommand, type TreeAreaRow, type TreeActions } from '../index.js';
import { RowLock } from '../ui/controls.js';
import { ReadStatus } from '../ui/feedback.js';
import { Icon } from '../ui/icons.js';
import { AreasHeader } from './AreasHeader.js';
import { Entry } from './Rows.js';
import { useWork, useDrag, OrderRows } from './Work.js';

function Areas({ rows, actions, order }: { rows: readonly TreeAreaRow[]; actions: TreeActions; order: boolean }) {
  const drag = useDrag();
  const link = (area: TreeAreaRow) => (
    <Link key={area.id} className={area.chosen ? 'r on' : 'r'} data-cursor="" to={area.choose}>
      <RowLock row={area} />
      {area.title}
      <span>{area.topics}</span>
    </Link>
  );
  return order ? <OrderRows rows={rows} actions={actions} drag={drag} link={link} /> : rows.map(link);
}

export default function Tree({ phone }: { phone: boolean }) {
  const { route, navigate } = useNavigation(),
    view = useTreeView(route.name === 'tree' ? route : {}),
    { data, actions } = view;
  // The tree reorders and does not select.
  const work = useWork([], actions, { reorder: true }),
    drag = useDrag();
  function across(n: number) {
    if (!data) return;
    if (phone) {
      navigate(
        n < 0
          ? ((data.depth === 2 ? data.area?.choose : { name: 'tree' }) ?? { name: 'tree' })
          : ((data.depth === 0 ? data.area?.choose : data.topic?.choose) ?? route),
      );
      return;
    }
    const cols = Array.from(document.querySelectorAll('#view .col'));
    const at = cols.findIndex((c) => c.contains(document.activeElement));
    const col = cols[Math.max(0, (at < 0 ? data.depth : at) + n)];
    (col?.querySelector<HTMLElement>('.on') ?? col?.querySelector<HTMLElement>('[data-cursor]'))?.focus();
  }
  useCommand('tree.left', () => across(-1));
  useCommand('tree.right', () => across(1));
  const order = work.mode === 'order';
  return (
    <>
      <AreasHeader page="tree" view={view} reorder={data && work.bar} />
      <ReadStatus view={view} label="tree" />
      {data && (
        <>
          <div className="treepath">
            <Link to={{ name: 'tree' }}>Areas</Link>
            {data.depth > 0 && data.area && (
              <>
                <Icon name="right" />
                <Link to={data.area.choose}>
                  <RowLock row={data.area} />
                  {data.area.title}
                </Link>
              </>
            )}
            {data.depth === 2 && data.topic && (
              <>
                <Icon name="right" />
                <RowLock row={data.topic.row} />
                {data.topic.title}
              </>
            )}
          </div>
          <div className="cols" data-step={data.depth}>
            <div hidden={phone && data.depth !== 0} className="col">
              <h5>Areas</h5>
              {(['current', 'reference', 'archived'] as const).map((group) => (
                <div key={group}>
                  <div className="sep">{group === 'archived' ? 'archive' : group}</div>
                  <Areas rows={data.areas[group]} actions={actions} order={order} />
                </div>
              ))}
            </div>
            <div hidden={phone && data.depth !== 1} className="col">
              <h5>Topics in {data.area?.title}</h5>
              {order ? (
                <OrderRows rows={data.topics.map((t) => t.row)} actions={actions} drag={drag} />
              ) : (
                data.topics.map((t) => (
                  <Link key={t.id} data-cursor="" className={t.chosen ? 'r on' : 'r'} to={t.choose}>
                    <RowLock row={t.row} />
                    {t.title}
                    {t.isProject && ' ◆'}
                    <span>{t.counts.items}</span>
                  </Link>
                ))
              )}
            </div>
            <div hidden={phone && data.depth !== 2} className="col">
              <h5>Items{data.topic && ' in ' + data.topic.title}</h5>
              {order ? (
                <OrderRows rows={data.items} actions={actions} drag={drag} />
              ) : (
                data.items.map((row) => <Entry key={row.id} row={row} actions={actions} local />)
              )}
            </div>
          </div>
        </>
      )}
    </>
  );
}
