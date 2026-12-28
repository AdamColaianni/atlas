import { useEffect } from 'react';
import { useChangesWeek, useNodeActions, useWhatChangedView, type ChangesSection, type WhatChangedView } from '../index.js';
import { Button, Card, IconButton, RowMarks, Empty } from '../ui/controls.js';
import { SECTION_LIMIT, useFolds, usePaging } from './paging.js';
import { Icon } from '../ui/icons.js';
import { Batch } from './History.js';
import { useDoNextKey, useRowKeys, useVisit } from './Rows.js';

export default function Changes() {
  const week = useChangesWeek();
  const view = useWhatChangedView({ range: week.range ?? undefined });
  return (
    <div className="book spread">
      <div className="head">
        <h1>What changed</h1>
        <div className="tools">
          <IconButton name="left" label="Previous week" onClick={week.earlier} />
          <span className="period">{week.label}</span>
          <IconButton name="right" label="Next week" onClick={week.later} disabled={!week.canGoLater} />
        </div>
      </div>
      {week.canGoLater && <Button onClick={week.thisWeek}>This week</Button>}
      <Week key={week.range?.from} view={view} />
    </div>
  );
}

function Week({ view }: { view: WhatChangedView }) {
  const folds = useFolds<ChangesSection>(),
    expanded = folds.open;
  const { data } = view,
    { more, status } = usePaging(view, 'changes'),
    visit = useVisit();
  useRowKeys();
  const problem = useDoNextKey(data ? [...data.added, ...data.finished, ...data.slipped].map((entry) => entry.row) : [], useNodeActions());

  // A large week can span several reads. Keep fetching the opened section until it is complete.
  useEffect(() => {
    if (!data || view.refreshing || view.error) return;
    const next = (Object.keys(expanded) as ChangesSection[]).find((section) => expanded[section] && data.hasMore[section]);
    if (next) view.actions.loadMore(next);
  }, [expanded, data, view]);

  function toggle(section: ChangesSection) {
    if (!data) return null;
    const count = data.counts[section];
    if (data.hasMore[section]) {
      return more('changes-more-' + section, count > SECTION_LIMIT ? 'Show all ' + count : 'Show more', () => {
        if (count > SECTION_LIMIT) folds.unfold(section);
        view.actions.loadMore(section);
      });
    }
    return folds.toggle(section, count);
  }

  function group(section: Exclude<ChangesSection, 'agentBatches'>, label: string, icon: string) {
    if (!data) return null;
    const rows = folds.shown<(typeof data)[typeof section][number]>(section, data[section]);
    return (
      <>
        <h2>
          <Icon name={icon} />
          {label}{' '}
          <span className="pill">{data.counts[section]}</span>
        </h2>
        <Card label={label}>
          {rows.map((entry) => (
            <button className="entry lineup" data-cursor="" data-i={entry.row.id} key={entry.row.id} onClick={() => visit(entry.row)}>
              <span>
                <RowMarks row={entry.row} />
                {entry.row.title}
                <span className="meta">{entry.row.homeLabel}</span>
              </span>
              <span className="meta when">{'at' in entry ? entry.at.day.label : entry.endedOn.label}</span>
              <Icon name="right" />
            </button>
          ))}
          {toggle(section)}
          {!rows.length && <Empty>None this week.</Empty>}
        </Card>
      </>
    );
  }
  return (
    <>
      {status}
      {problem}
      {data && (
        <div className="pages">
          <div>
            {group('added', 'Added', 'pen')}
            {group('finished', 'Finished', 'next')}
          </div>
          <div>
            {group('slipped', 'Slipped', 'slip')}
            {!!data.agentBatches.length && (
              <>
                <h2>
                  <Icon name="stack" />
                  Agent changes{' '}
                  <span className="pill">{data.counts.agentBatches}</span>
                </h2>
                <div className="group topic">
                  {folds.shown('agentBatches', data.agentBatches).map((b) => (
                    <Batch key={b.id} id={b.id} owner={b.id} card={b} undo={view.actions.undoBatch} />
                  ))}
                  {toggle('agentBatches')}
                </div>
              </>
            )}
            {data.dropped.map((d) => (
              <p className="quiet" key={d.opId}>
                {d.text}
              </p>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
