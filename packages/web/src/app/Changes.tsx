import { useChangesWeek, useWhatChangedView, type ChangeEntry, type WhatChangedData } from '../index.js';
import { Button, Card, IconButton, RowLock, Empty } from '../ui/controls.js';
import { ReadStatus } from '../ui/feedback.js';
import { Icon } from '../ui/icons.js';
import { Batch } from './History.js';
import { useRowKeys, useVisit } from './Rows.js';
export default function Changes() {
  const week = useChangesWeek(),
    view = useWhatChangedView({ range: week.range ?? undefined }),
    { data } = view,
    visit = useVisit();
  useRowKeys();
  function group(label: string, icon: string, rows: readonly ChangeEntry[] | WhatChangedData['slipped']) {
    return (
      <>
        <h2>
          <Icon name={icon} />
          {label}
          <span className="pill">{rows.length}</span>
        </h2>
        <Card label={label}>
          {rows.map((entry) => (
            <button className="entry lineup" data-cursor="" key={entry.row.id} onClick={() => visit(entry.row)}>
              <span>
                <RowLock row={entry.row} />
                {entry.row.title}
                <span className="meta">{entry.row.homeLabel}</span>
              </span>
              <span className="meta when">{'at' in entry ? entry.at.day.label : entry.endedOn.label}</span>
              <Icon name="right" />
            </button>
          ))}
          {!rows.length && <Empty>None this week.</Empty>}
        </Card>
      </>
    );
  }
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
      <ReadStatus view={view} label="changes" />
      {data && (
        <div className="pages">
          <div>
            {group('Added', 'pen', data.added)}
            {group('Finished', 'next', data.finished)}
          </div>
          <div>
            {group('Slipped', 'slip', data.slipped)}
            {!!data.agentBatches.length && (
              <>
                <h2>
                  <Icon name="stack" />
                  Agent changes
                </h2>
                <div className="group topic">
                  {data.agentBatches.map((b) => (
                    <Batch key={b.id} id={b.id} card={b} undo={view.actions.undoBatch} />
                  ))}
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
    </div>
  );
}
