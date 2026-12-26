import { useState } from 'react';
import { Ordered, useDrag } from './Work.js';
import { Link, useAreasView, useCommand, useDropRunner, planTreeDrop, planTreeStep, type AreaCard } from '../index.js';
import { Quiet, RowLock } from '../ui/controls.js';
import { ReadStatus } from '../ui/feedback.js';
import { Icon } from '../ui/icons.js';
import { AreasHeader } from './AreasHeader.js';
import { useRowKeys } from './Rows.js';
function AreaOrder({ cards }: { cards: readonly AreaCard[] }) {
  const drag = useDrag();
  const { run } = useDropRunner();
  const order = cards.map((card) => card.id);
  return cards.map(({ row }, index) => (
    <Ordered key={row.id} row={row} index={index} count={cards.length} drag={drag}
      step={(direction) => run(planTreeStep(row.node, order, direction), 'Reorder areas')}
      drop={(moving, at) => run(planTreeDrop([moving.node], { at, node: row.node }, order), 'Reorder areas')} />
  ));
}

export default function Areas() {
  const view = useAreasView(),
    { data } = view;
  const [ordering, order] = useState(false);
  useRowKeys();
  useCommand('list.reorder', () => order(!ordering), !!data);
  return (
    <>
      <AreasHeader page="areas" view={view} reorder={
        <Quiet id="order-areas" disabled={!data} aria-pressed={ordering} onClick={() => order(!ordering)}>
          {ordering ? 'Done' : 'Reorder'}
        </Quiet>
      } />
      <ReadStatus view={view} label="areas" />
      {data &&
        (['current', 'reference', 'archived'] as const).map((group) => (
          <div key={group} className={'g-' + group}>
            <div className="gh">{group === 'archived' ? 'archive' : group}</div>
            {ordering ? <AreaOrder cards={data[group]} /> : <div className="grid">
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
            </div>}
          </div>
        ))}
    </>
  );
}
