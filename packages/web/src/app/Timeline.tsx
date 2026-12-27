import { useRef, useLayoutEffect, type CSSProperties, type ReactNode } from 'react';
import {
  Link,
  useNavigation,
  useOverlay,
  useCommand,
  daysBetween,
  useTimelineRange,
  useTimelineView,
  type TimelineData,
  type TimelineGroup,
  type TimelineActions,
} from '../index.js';
import { Quiet, IconButton, Lock, RowLock, Card, yearlyLabel } from '../ui/controls.js';
import { Icon } from '../ui/icons.js';
import { Deadline, WindowLabel } from '../ui/row.js';
import { ReadStatus, CopyStatus } from '../ui/feedback.js';
import { Entries, Entry, useDoNextKey, useVisit, useRowKeys } from './Rows.js';
import { Undo } from './Undo.js';

const DAY = 11;
function lanes() {
  const ends: number[] = [];
  return {
    get size() {
      return ends.length;
    },
    place(x: number, width: number) {
      let i = 0;
      while ((ends[i] ?? -Infinity) > x) i++;
      ends[i] = x + width;
      return i;
    },
  };
}
function widthOf(label: string) {
  return Math.min(340, label.length * 8 + 28);
}
function spanStyle(left: number, width: number, top: number, duration: number): CSSProperties & { '--dur': string } {
  return { left, width, top, '--dur': duration + 'px' };
}
/** `name`: what its marks belong to, said before them when focus enters the row. */
function Track({ children, width, height, label, name }: { children: ReactNode; width: number; height: number; label: ReactNode; name?: string }) {
  return (
    <div className="tlrow" role={name && 'group'} aria-label={name}>
      <div className="tllab">{label}</div>
      <div className="tltrack" style={{ width, minHeight: height }}>
        {children}
      </div>
    </div>
  );
}
/** A mark's accessible name: what it shows, its dates, and its lock. */
const said = (...parts: (string | false | null)[]) => parts.filter(Boolean).join(' · ');
function AreaTrack({ group, x, width, grid }: { group: TimelineGroup; x: (day: string) => number; width: number; grid: ReactNode }) {
  const { area } = group,
    { navigate, selected } = useNavigation(),
    visit = useVisit(),
    plan = lanes(),
    done = lanes();
  const bars = group.bars.map((bar) => {
    const left = Math.max(0, x(bar.start)),
      duration = x(bar.end) + DAY - left,
      short = duration < 160;
    const relative = bar.kind === 'single' && bar.span.row.window?.relative ? bar.span.row.window : null;
    const length = short ? duration + widthOf(bar.title) + (relative ? 230 : 0) : duration;
    const top = 10 + 40 * plan.place(left, length + 6),
      grouped = bar.kind === 'period-group';
    const active = grouped ? bar.spans.some((s) => s.row.id === selected) : bar.span.row.id === selected;
    return (
      <button
        key={bar.key}
        data-cursor=""
        data-i={grouped ? undefined : bar.span.row.id}
        data-bar={grouped ? undefined : bar.span.row.id}
        className={'bar' + (grouped ? ' agg' : '') + (short ? ' short' : '') + (bar.slipped ? ' slip' : '') + (active ? ' selected' : '')}
        style={spanStyle(left, length, top, duration)}
        title={said(bar.slipped && 'Slipped', bar.title, bar.range)}
        aria-label={said(bar.slipped && 'Slipped', bar.title, bar.range, bar.kind === 'single' && bar.span.row.privateLabel)}
        onClick={() => (grouped ? navigate(bar.to.route) : visit(bar.span.row))}
      >
        <span>
          {grouped ? <Icon name="stack" /> : bar.slipped ? <Icon name="slip" /> : null}
          {!grouped && <RowLock row={bar.span.row} />}
          <em>{bar.title}</em>
          {relative && <WindowLabel window={relative} />}
        </span>
      </button>
    );
  });
  const deadlines = group.deadlines.map(({ row, date, overdue }) => {
    const left = x(date.date),
      top = 10 + 40 * plan.place(left, Math.min(374, widthOf(row.title) + 168));
    return (
      <button data-cursor="" data-i={row.id} key={row.id} className={'deadpoint' + (overdue ? ' late' : '')} style={{ left, top }} onClick={() => visit(row)}>
        {row.deadline && <Deadline value={row.nextDue ?? row.deadline} />}
        <RowLock row={row} />
        <em>· {row.title}</em>
      </button>
    );
  });
  const finished = group.finished.map(({ row, day }) => {
    const left = x(day.date) - 17,
      top = 8 + plan.size * 40 + done.place(left, 34) * 34;
    return (
      <button
        key={row.id}
        data-cursor=""
        data-i={row.id}
        className="tick"
        title={said('Finished ' + day.label, row.title)}
        aria-label={said('Finished ' + day.label, row.title, row.privateLabel)}
        style={{ left, top }}
        onClick={() => visit(row)}
      />
    );
  });
  return (
    <Track
      name={area.title}
      label={
        <>
          <Link to={area.route}>
            {area.private && <Lock />}
            {area.title}
          </Link>
          <small>{group.label}</small>
        </>
      }
      width={width}
      height={16 + plan.size * 40 + done.size * 34}
    >
      {grid}
      {bars}
      {deadlines}
      {finished}
    </Track>
  );
}
function Manage({ data }: { data: TimelineData }) {
  return (
    <Link className="sectionlink" to={data.managePeriods}>
      <Icon name="settings" />
      Manage periods
    </Link>
  );
}
function Chart({ data, actions }: { data: TimelineData; actions: TimelineActions }) {
  const { select, navigate } = useNavigation(),
    { range } = data;
  const x = (day: string) => daysBetween(range.from, day) * DAY,
    width = x(range.to) + DAY;
  const marked = data.groups.flatMap((group) => [
    ...group.bars.flatMap((bar) => (bar.kind === 'single' ? [bar.span.row] : [])),
    ...[...group.deadlines, ...group.finished].map(({ row }) => row),
  ]);
  const problem = useDoNextKey(marked, actions);
  const periodLanes = lanes(),
    dates = lanes();
  const periods = data.periods.map((p) => {
    const left = Math.max(0, x(p.start)),
      duration = x(p.end) + DAY - left,
      need = widthOf(p.label),
      narrow = duration < need;
    const length = narrow ? duration + need : duration;
    return (
      <button
        key={p.id}
        className={'band p' + (p.current ? ' cur' : '') + (narrow ? ' narrow' : '')}
        title={p.label + ' · ' + p.range}
        aria-label={'View list · ' + p.label}
        style={spanStyle(left, length, periodLanes.place(left, length) * 36, duration)}
        onClick={() => navigate(p.to)}
      >
        <span>{p.label}</span>
      </button>
    );
  });
  const flags = data.datedItems.map((d) => {
    const label = d.yearly ? yearlyLabel(d.row) : '';
    const left = x(d.date.date),
      top = 28 + dates.place(left, widthOf(d.title) + 32 + (label ? widthOf(label) : 0)) * 34;
    return (
      <button
        data-cursor=""
        data-i={d.nodeId}
        className="mk"
        key={d.nodeId + d.date.date}
        style={{ left, top }}
        onClick={() => select(d.nodeId)}
        title={said(d.date.label, label)}
        aria-label={said(d.title, d.date.label, label, d.privateLabel)}
      >
        <Icon name="flag" />
        <RowLock row={d} />
        {said(d.title, label)}
      </button>
    );
  });
  const lines = data.months.map((m) => <div className="vline" key={m.month} style={{ left: x(m.start) }} />);
  const today = (label: boolean) =>
    data.todayInRange && (
      <div className="todayl" style={{ left: x(data.today.date) }}>
        {label && <b>Today · {data.today.label}</b>}
      </div>
    );
  return (
    <>
      <div className="legend">
        <div className="timeline-key">
          <span>
            <i className="key" />
            Scheduled
          </span>
          <span>
            <i className="key grouped" />
            Period group
          </span>
          <span>
            <i className="key finished" />
            Finished
          </span>
          {!!flags.length && (
            <span>
              <Icon name="flag" />
              Dated items
            </span>
          )}
          <span>
            <Icon name="deadline" />
            Deadline
          </span>
        </div>
        <span className="free">{data.unscheduledLabel}</span>
      </div>
      {problem}
      <div className="tlwrap" id="tlw" role="region" tabIndex={0} aria-label="Tasks by area and date">
        <div className="tl">
          <div className="tlhead">
            <Track label={<Manage data={data} />} width={width} height={36 * Math.max(1, periodLanes.size)}>
              {periods}
            </Track>
            <Track label="Month" width={width} height={38}>
              {data.months.map((m) => (
                <div className="band" key={m.month} style={{ left: x(m.start), width: x(m.end) - x(m.start) + DAY }}>
                  <span>{m.label}</span>
                </div>
              ))}
            </Track>
          </div>
          {!!flags.length && (
            <Track name="Dated items" label="Dated items" width={width} height={36 + dates.size * 34}>
              {lines}
              {today(true)}
              {flags}
            </Track>
          )}
          {data.groups.map((g) => (
            <AreaTrack
              key={g.area.id}
              group={g}
              x={x}
              width={width}
              grid={
                <>
                  {lines}
                  {today(false)}
                </>
              }
            />
          ))}
        </div>
      </div>
      <div id="timeline-attention" className="timeline-attention">
        {!!data.overdueRows.length && <Entries title="Overdue" rows={data.overdueRows} actions={actions} />}
        {!!data.slipped.length && <Entries title="Slipped" rows={data.slipped} actions={actions} />}
      </div>
    </>
  );
}
function Agenda({ data, actions }: { data: TimelineData; actions: TimelineActions }) {
  const { select } = useNavigation(),
    visit = useVisit();
  return (
    <>
      <div className="split">
        <span className="meta">{data.today.long}</span>
        <Manage data={data} />
      </div>
      <div className="vt">
        {!!data.overdueRows.length && (
          <>
            <h2 className="overdue">
              <Icon name="deadline" />
              Overdue
            </h2>
            <Card label="Overdue">
              {data.overdueRows.map((row) => (
                <Entry key={row.id} row={row} actions={actions} />
              ))}
            </Card>
          </>
        )}
        {!!data.slipped.length && (
          <>
            <h2 className="overdue">Slipped</h2>
            <Card label="Slipped">
              {data.slipped.map((row) => (
                <Entry row={row} key={row.id} actions={actions} />
              ))}
            </Card>
          </>
        )}
        {data.agenda.map((m) => (
          <div key={m.month.month}>
            <h2>{m.month.label}</h2>
            <Card label={m.month.label}>
              {m.periods.map((p) => (
                <Link key={p.id} className={'period-row ' + p.status} to={p.to}>
                  <b>{p.title}</b>
                  <span className="meta">{p.range}</span>
                  <span className="meta">{p.countsLabel}</span>
                </Link>
              ))}
              {m.events.map((e) => {
                const due = e.kind === 'deadline',
                  { row } = e;
                return (
                  <button key={e.kind + e.nodeId} className={due ? 'ev dead' : 'ev entry'} onClick={() => (due && row ? visit(row) : select(e.nodeId))}>
                    <Icon name={due ? 'deadline' : 'flag'} /> {due && row?.nextDue && 'Next due '}{e.date.label} · {due && !row?.nextDue && 'Due · '}
                    <RowLock row={e} />
                    {e.title}
                    {e.yearly && ' · ' + yearlyLabel(row)}
                  </button>
                );
              })}
              {m.rows.map((row) => (
                <Entry key={row.id} row={row} actions={actions} />
              ))}
            </Card>
          </div>
        ))}
        {!!data.finishedRecently.length && (
          <details>
            <summary>
              <Icon name="right" />
              Finished since {data.months[0]?.label} · {data.finishedRecently.length}
            </summary>
            <Card label="Finished">
              {data.finishedRecently.map((row) => (
                <Entry key={row.id} row={row} actions={actions} when />
              ))}
            </Card>
          </details>
        )}
      </div>
    </>
  );
}
export default function Timeline({ phone, full, setFull }: { phone: boolean; full: boolean; setFull: (on: boolean) => void }) {
  const control = useTimelineRange(),
    view = useTimelineView(control.range, { periodCounts: phone }),
    { data } = view;
  const ref = useOverlay<HTMLDivElement>(full, { onClose: () => setFull(false), keepFocus: true }),
    offset = useRef<number | null>(null);
  const left = data ? Math.max(0, daysBetween(data.range.from, data.today.date) * DAY - 198) : 0;
  useLayoutEffect(() => {
    const el = document.getElementById('tlw');
    if (el) {
      el.scrollLeft = offset.current ?? left;
      offset.current = null;
    }
  }, [data?.range.from, left, phone]);
  function pan(n: number) {
    const el = document.getElementById('tlw');
    if (!el) return;
    offset.current = n ? el.scrollLeft : null;
    if (n) control.pan(n);
    else {
      el.scrollLeft = left;
      control.toToday();
    }
  }
  useCommand('timeline.earlier', () => pan(-1), !phone);
  useCommand('timeline.later', () => pan(1), !phone);
  useCommand('timeline.today', () => pan(0), !phone);
  useCommand('timeline.fullScreen', () => setFull(!full));
  useRowKeys();
  return (
    <>
      <div ref={ref} className="timeline-head">
        <h1>Timeline</h1>
        <div className="timeline-tools">
          {full && <Undo />}
          <Quiet onClick={() => setFull(!full)}>
            <Icon name={full ? 'shrink' : 'expand'} />
            {full ? 'Exit full screen' : 'Full screen'}
          </Quiet>
          {!phone && (
            <div className="tools">
              <IconButton name="left" label="Earlier" onClick={() => pan(-1)} />
              <button onClick={() => pan(0)}>Today</button>
              <IconButton name="right" label="Later" onClick={() => pan(1)} />
            </div>
          )}
        </div>
      </div>
      {full && <CopyStatus />}
      <ReadStatus view={view} label="timeline" />
      {data && (phone ? <Agenda data={data} actions={view.actions} /> : <Chart data={data} actions={view.actions} />)}
    </>
  );
}
