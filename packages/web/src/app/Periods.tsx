import { useState } from 'react';
import { Link, useMonthPage, useNavigation, usePeriodPage, usePeriodsView, type PeriodCard } from '../index.js';
import { Button, Card } from '../ui/controls.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Icon } from '../ui/icons.js';
import { PeriodEditor } from './ItemDialogs.js';
import { Entries, useRowKeys } from './Rows.js';
import { useWork } from './Work.js';

function Manage() {
  useRowKeys();
  const view = usePeriodsView(),
    { data } = view,
    restore = useAction(),
    [edit, set] = useState<string | null>(null);
  const cards: readonly PeriodCard[] = data ? [...data.current, ...data.upcoming, ...data.past, ...data.archived] : [];
  return (
    <>
      <div className="head">
        <h1>Periods</h1>
        <Button className="pri" onClick={() => set('new')}>
          <Icon name="plus" />
          New period
        </Button>
      </div>
      <ReadStatus view={view} label="periods" />
      {restore.problem}
      {data &&
        (['current', 'upcoming', 'past', 'archived'] as const).map((group) =>
          data[group].length ? (
            <div key={group}>
              <h2>{data[group][0]?.statusLabel}</h2>
              <Card label={group}>
                {data[group].map((p) => (
                  <div className={'period-row ' + p.status} key={p.id}>
                    <Link to={p.to} data-cursor="">
                      <span>
                        <b>{p.title}</b>
                        <span className="meta">{p.range}</span>
                      </span>
                      <span className="meta">{p.countsLabel}</span>
                      <span className="open-list">
                        View list
                        <Icon name="right" />
                      </span>
                    </Link>
                    {p.archived && (
                      <Button
                        id={'restore-period-' + p.id}
                        aria-label={'Restore ' + p.title}
                        disabled={restore.busy}
                        onClick={() => restore.run(() => view.actions.restore(p.id))}
                      >
                        Restore
                      </Button>
                    )}
                    <Button aria-label={'Edit ' + p.title} onClick={() => set(p.id)}>
                      <Icon name="pen" />
                      Edit
                    </Button>
                  </div>
                ))}
              </Card>
            </div>
          ) : null,
        )}
      {edit && <PeriodEditor period={cards.find((card) => card.id === edit)} close={() => set(null)} />}
    </>
  );
}
function Period({ id }: { id: string }) {
  return <SchedulePage view={usePeriodPage(id)} />;
}
function Month({ month }: { month: string }) {
  return <SchedulePage view={useMonthPage(month)} label="month" />;
}
function SchedulePage({ view, label = 'period' }: { view: ReturnType<typeof useMonthPage>; label?: string }) {
  const { data, actions } = view;
  const work = useWork(data ? [...data.left, ...data.finished, ...data.kept] : [], actions);
  return (
    <>
      <ReadStatus view={view} label={label} />
      {data && (
        <>
          <div className="head"><h1>{data.period.title}</h1>{work.bar}</div>
          <p className="lede">
            {data.period.range} · {data.period.statusLabel}
          </p>
          <Entries title="Left to do" actions={actions} selection={work.selection} rows={data.left} empty="Nothing left to do." />
          <Entries title="Finished" actions={actions} selection={work.selection} rows={data.finished} when empty="Nothing finished yet." />
          {!!data.kept.length && <Entries title="Lines kept as written" actions={actions} selection={work.selection} rows={data.kept} />}
        </>
      )}
    </>
  );
}
export default function Periods() {
  const { route } = useNavigation();
  if (route.name !== 'periods') return null;
  return (
    <div className="book">
      <div className="crumb">
        <Link to={{ name: 'timeline' }}>Timeline</Link> › {route.month ? 'Months' : 'Periods'}
      </div>
      {route.month ? <Month month={route.month} /> : route.periodId ? <Period key={route.periodId} id={route.periodId} /> : <Manage />}
    </div>
  );
}
