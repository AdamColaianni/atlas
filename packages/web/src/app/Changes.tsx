import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useChangesWeek, useNodeActions, useWhatChangedView, type ChangesSection, type WhatChangedView } from '../index.js';
import { Button, Card, IconButton, Quiet, RowMarks, Empty } from '../ui/controls.js';
import { usePaging } from './paging.js';
import { Icon } from '../ui/icons.js';
import { Batch } from './History.js';
import { useDoNextKey, useRowKeys, useVisit } from './Rows.js';

const recent = 5;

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
  const [expanded, setExpanded] = useState<Partial<Record<ChangesSection, boolean>>>({});
  const toggled = useRef<HTMLButtonElement | null>(null);
  const { data } = view,
    { more, status } = usePaging(view, 'changes'),
    visit = useVisit();
  useRowKeys();
  const problem = useDoNextKey(data ? [...data.added, ...data.finished, ...data.slipped].map((entry) => entry.row) : [], useNodeActions());

  useLayoutEffect(() => {
    const button = toggled.current;
    toggled.current = null;
    if (!button) return;
    const card = button.parentElement!;
    if (button.getAttribute('aria-expanded') === 'false') {
      card.scrollIntoView?.({ block: 'nearest' });
    } else if (button === document.activeElement) {
      // Continue at the first new row without scrolling the earlier ones away.
      const first = card.children[recent] as HTMLElement;
      (first.querySelector('summary') ?? first).focus({ preventScroll: true });
    }
  }, [expanded]);

  // A large week can span several reads. Keep fetching the opened section until it is complete.
  useEffect(() => {
    if (!data || view.refreshing || view.error) return;
    const next = (Object.keys(expanded) as ChangesSection[]).find((section) => expanded[section] && data.hasMore[section]);
    if (next) view.actions.loadMore(next);
  }, [expanded, data, view]);

  function toggle(section: ChangesSection) {
    if (!data) return null;
    const count = data.counts[section];
    const all = !!expanded[section];
    const show = 'Show all ' + count;
    if (data.hasMore[section]) {
      return more('changes-more-' + section, count > recent ? show : 'Show more', () => {
        if (count > recent) setExpanded({ ...expanded, [section]: true });
        view.actions.loadMore(section);
      });
    }
    if (count <= recent) return null;
    return (
      <Quiet
        data-changes-fold=""
        aria-expanded={all}
        onClick={({ currentTarget }) => {
          toggled.current = currentTarget;
          setExpanded({ ...expanded, [section]: !all });
        }}
      >
        <Icon name={all ? 'up' : 'down'} />
        {all ? 'Show recent' : show}
      </Quiet>
    );
  }

  function group(section: Exclude<ChangesSection, 'agentBatches'>, label: string, icon: string) {
    if (!data) return null;
    const rows = data[section].slice(0, expanded[section] ? undefined : recent);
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
                  {data.agentBatches.slice(0, expanded.agentBatches ? undefined : recent).map((b) => (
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
