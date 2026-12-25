import { useState, useRef, useEffect, type ReactNode } from 'react';
import {
  useAreaPage,
  useDetailView,
  useLevelChange,
  useNavigation,
  useNodePicker,
  levelDestinations,
  mergeCandidates,
  NEW_AREA_FORM,
  Link,
  type NodeRow,
  type AreaPageData,
  type AreaPageActions,
  type TopicSection,
  type LevelChange,
} from '../index.js';
import { Button, Quiet, RowLock, Switch, Empty, Card } from '../ui/controls.js';
import { Icon } from '../ui/icons.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Editor, UNCHANGED } from '../ui/overlay.js';
import { WindowBadge, Deadline } from '../ui/row.js';
import { useWork, useDrag, Ordered, OrderRows } from './Work.js';
import { Picks } from './Picks.js';
import { NewPlace } from './Capture.js';
import { Entry } from './Rows.js';
import { useCommandWithin, useDeleteKey } from './row-focus.js';
import { Schedule } from './Schedule.js';
import { Links, ThoughtBlock } from './Item.js';
import { History } from './History.js';
import { ItemDialog, type EditKind, type ItemProps } from './ItemDialogs.js';

function Change({ row, change, close }: { row: NodeRow; change: LevelChange | 'merge'; close: () => void }) {
  const { navigate } = useNavigation(),
    detail = useDetailView(row.id),
    level = useLevelChange(row.id);
  const merging = change === 'merge',
    pick = merging || (!!change.destination && !change.blocked);
  const view = useNodePicker(pick),
    [chosen, set] = useState<string[]>([]);
  const choices = view.data ? (merging ? mergeCandidates(view.data, row) : levelDestinations(view.data, row)) : [];
  const target = choices.find((p) => p.id === chosen[0]);
  return (
    <Editor
      title={merging ? 'Merge “' + row.title + '” into…' : change.question}
      close={close}
      submit={merging ? 'Merge into selected ' + row.kind : change.submit}
      disabled={(pick && !target) || (!merging && !!change.blocked)}
      save={async () => {
        const result = merging
          ? target && (await detail.actions.merge(row.id, target.id))
          : change.direction === 'up'
            ? await level.actions.promote()
            : await level.actions.demote(target?.id);
        if (result?.ok) {
          close();
          if (merging && target) navigate(target.row.to.route, { selected: target.row.to.selected });
          else if (change !== 'merge' && change.direction === 'up') navigate({ name: 'area', areaId: row.id });
          else if (target) navigate(target.row.to.route, { selected: row.id });
        }
        return result ?? null;
      }}
    >
      {merging ? (
        <p>
          The selected {row.kind} keeps its name and location. Both sets of thoughts, repeat counts, contents and list entries come together there.
        </p>
      ) : (
        <>
          <p>{change.description}</p>
          <p className="note">{change.note}</p>
          {change.blocked && <p className="notice">{change.blocked.message}</p>}
        </>
      )}
      {pick && (
        <>
          <ReadStatus view={view} label="destinations" />
          <Picks choices={choices} chosen={chosen} change={set} />
        </>
      )}
    </Editor>
  );
}
function Rename({ row, actions, close }: { row: NodeRow; actions: ItemProps['actions']; close: () => void }) {
  const [title] = useState(row.title);
  return (
    <Editor
      title={'Rename ' + row.kind}
      submit="Save changes"
      close={close}
      save={async (_, changed) => (changed.title === undefined ? UNCHANGED : actions.rename(row.id, changed.title))}
    >
      <label>
        Name
        <input className="control" name="title" required defaultValue={title} />
      </label>
    </Editor>
  );
}
function SettingsBody({ data, actions }: ItemProps) {
  const { row, privacy, waiting } = data,
    { id } = row,
    area = row.kind === 'area',
    level = useLevelChange(id);
  const { navigate, select, selected } = useNavigation(),
    action = useAction();
  const [edit, set] = useState<EditKind | null>(null),
    [change, ask] = useState<LevelChange | 'merge' | null>(null),
    [rename, show] = useState(false);
  const controls = useRef<HTMLDivElement>(null);
  const remove = () => {
    void action.run(
      () => actions.trash(id),
      () => {
        if (area) navigate({ name: 'areas' });
        else if (selected === id) select(null);
      },
    );
  };
  const archive = () => {
    void action.run(
      () => (row.flags.archivedItself ? actions.restore(id) : actions.archive(id)),
      () => {
        if (selected === id) select(null);
      },
    );
  };
  useCommandWithin(controls, 'item.rename', () => show(true));
  useDeleteKey(controls, row, remove);
  useCommandWithin(controls, 'item.archive', archive);
  useCommandWithin(controls, 'item.promote', () => ask(level.data?.up ?? null), !!level.data?.up);
  useCommandWithin(controls, 'item.demote', () => ask(level.data?.down ?? null), !!level.data?.down);
  return (
    <>
      <div className={area ? 'area-options' : 'topic-options'} ref={controls}>
        {area ? (
          <div className="tools" role="group" aria-label="Area state">
            {NEW_AREA_FORM.states.map((state) => (
              <button
                key={state}
                disabled={action.busy}
                aria-pressed={row.node.areaState === state}
                onClick={() => action.run(() => actions.setAreaState(id, state))}
              >
                {state === 'current' ? 'Current' : 'Reference'}
              </button>
            ))}
          </div>
        ) : (
          <div className="access compact">
            Project
            <Switch
              label={'Project · ' + row.title}
              checked={row.isProject}
              disabled={action.busy}
              onClick={() => action.run(() => actions.setProject(id, !row.isProject))}
            />
          </div>
        )}
        <div className="access">
          <div>
            <b>{!privacy.agentsCanRead && <RowLock row={row} />}AI agents can read</b>
            {privacy.through && <div className="meta">{privacy.label}</div>}
          </div>
          <Switch
            label={'AI agents can read · ' + row.title}
            checked={privacy.agentsCanRead}
            disabled={action.busy || !privacy.canChange}
            onClick={() => action.run(() => actions.setPrivate(id, privacy.agentsCanRead))}
          />
        </div>
        {row.isProject && waiting.canMark && <Quiet onClick={() => set('wait')}>Mark waiting…</Quiet>}
        {row.isProject && waiting.isWaiting && <Quiet onClick={() => action.run(() => actions.clearWaiting(id))}>Clear waiting</Quiet>}
        <div className="actions node-actions">
          <Quiet onClick={() => show(true)}>Rename…</Quiet>
          {[level.data?.up, level.data?.down].map(
            (c) =>
              c && (
                <Button key={c.direction} onClick={() => ask(c)}>
                  {c.label}
                </Button>
              ),
          )}
          <Button onClick={() => ask('merge')}>Merge…</Button>
          <Button aria-label={(row.flags.archivedItself ? 'Restore ' : 'Archive ') + row.title} onClick={archive}>
            {row.flags.archivedItself ? 'Restore' : 'Archive'}
          </Button>
          <Button aria-label={'Delete ' + row.title} className="action" onClick={remove}>
            Delete
          </Button>
        </div>
        <ReadStatus view={level} label="level options" />
        {action.problem}
      </div>
      {row.isProject && (
        <>
          {data.scheduling && (
            <Schedule data={data} actions={actions} form={data.scheduling} newPeriod={() => set('period')} focusSchedule={false} focused={() => {}} />
          )}
          <Links data={data} actions={actions} edit={set} />
        </>
      )}
      {!!data.thoughts.length && (
        <div className="topic-options">
          {data.thoughts.map((t) => (
            <ThoughtBlock key={t.id} thought={t} edit={() => set(t)} />
          ))}
          <History entries={data.history} />
        </div>
      )}
      {change && <Change row={row} change={change} close={() => ask(null)} />}
      {rename && <Rename row={row} actions={actions} close={() => show(false)} />}
      {edit && <ItemDialog kind={edit} data={data} actions={actions} close={() => set(null)} />}
    </>
  );
}
function Options({ id }: { id: string }) {
  const view = useDetailView(id);
  return (
    <>
      <ReadStatus view={view} label="settings" />
      {view.data && <SettingsBody data={view.data} actions={view.actions} />}
    </>
  );
}
function useOptions(row: NodeRow) {
  const { selected, select } = useNavigation(),
    jump = selected === row.id;
  const [open, set] = useState(jump);
  const container = useRef<HTMLDivElement>(null),
    button = useRef<HTMLButtonElement>(null),
    label = row.kind === 'area' ? 'Area settings' : 'Settings';
  const close = () => {
    set(false);
    if (jump) select(null);
    button.current?.focus();
  };
  // Several can be open at once, so Escape closes the one that has the focus, and none when none has.
  useCommandWithin(container, 'overlay.close', close, open);
  useEffect(() => {
    if (jump) {
      set(true);
      button.current?.scrollIntoView?.({ block: 'nearest' });
      button.current?.focus();
    }
  }, [jump]);
  return {
    container: { ref: container, 'data-settings': '' },
    button: (
      <Quiet data-options="" ref={button} aria-expanded={open} aria-label={label + ' for ' + row.title} onClick={() => (open ? close() : set(true))}>
        <Icon name="settings" />
        {label}
      </Quiet>
    ),
    body: open && <Options id={row.id} />,
  };
}
function Fold({ count, children, expand = false }: { count: number; children: ReactNode; expand?: boolean }) {
  const [open, set] = useState(expand),
    button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (expand) set(true);
  }, [expand]);
  useCommandWithin(button, 'fold.toggle', () => set(!open));
  return count ? (
    <div className="fold">
      <Quiet ref={button} aria-expanded={open} onClick={() => set(!open)}>
        <Icon name={open ? 'down' : 'right'} />
        Archived · {count}
      </Quiet>
      {open && children}
    </div>
  ) : null;
}
type TopicProps = { topic: TopicSection; actions: AreaPageActions; work: ReturnType<typeof useWork> };
function Topic({ topic: t, actions, work }: TopicProps) {
  const { row } = t,
    options = useOptions(row),
    [all, set] = useState(false),
    items = t.archived ? t.items : t.listed;
  const limited = !all && !work.mode && items.length > 10;
  return (
    <section className="topic" aria-label={t.title}>
      <div {...options.container}>
        <header>
          <div className="topic-name">
            <span>
              <RowLock row={row} />
              {t.title}
            </span>
            {t.isProject && (
              <>
                <span className="pill proj">Project</span>
                {row.state === 'waiting' ? (
                  <span className="pill">Waiting · {row.waitingOn}</span>
                ) : (
                  row.window && <WindowBadge window={row.window} slipped={row.flags.slipped} />
                )}
                {row.deadline && <Deadline value={row.deadline} />}
              </>
            )}
            <span className={t.singleItem ? 'pill warn' : 'n'}>
              {t.countLabel}
            </span>
          </div>
          {options.button}
        </header>
        {options.body}
      </div>
      {items.slice(0, limited ? 10 : undefined).map((r) => (
        <Entry row={r} key={r.id} local actions={actions} selection={t.archived ? undefined : work.selection} />
      ))}
      {!items.length && <Empty>{t.items.length ? 'See Routines above.' : 'Empty topic.'}</Empty>}
      {limited && (
        <button className="more" onClick={() => set(true)}>
          Show all {items.length}
        </button>
      )}
      <Fold count={t.archivedItems.length}>
        {t.archivedItems.map((r) => (
          <Entry key={r.id} local row={r} actions={actions} />
        ))}
      </Fold>
    </section>
  );
}
function Page({ data, actions }: { data: AreaPageData; actions: AreaPageActions }) {
  const { area: a, topics } = data,
    options = useOptions(a.row),
    { selected } = useNavigation(),
    [create, set] = useState(false);
  const work = useWork(
      topics.flatMap((t) => t.items),
      actions,
      { reorder: true },
    ),
    drag = useDrag();
  return (
    <>
      <div className="area-bar">
        <div className="crumb">
          <Link to={{ name: 'areas' }}>All areas</Link> › {a.title}
        </div>
        {!work.mode && (
          <div className="actions">
            <Quiet onClick={() => set(true)}>
              <Icon name="plus" />
              New topic
            </Quiet>
            {work.bar}
          </div>
        )}
      </div>
      {work.mode && work.bar}
      <div {...options.container}>
        <div className="head">
          <div>
            <h1>
              <RowLock row={a.row} />
              {a.title}
            </h1>
            <p className="lede">{a.summary}</p>
          </div>
          <div className="btns area-actions">
            <span className="pill">{a.archived ? 'Archived' : a.state}</span>
            <span className="pill">kind: {a.kind}</span>
            {a.crowded && <span className="pill warn">{a.crowded.topics} topics · split?</span>}
            <Link className="btn" to={a.tree}>
              Open in tree
            </Link>
            {options.button}
          </div>
        </div>
        {options.body}
      </div>
      {data.pinnedLists.map((l) => (
        <Link className="lineup entry" key={l.id} to={l.to}>
          <b>{l.title}</b>
          <Icon name="right" />
        </Link>
      ))}
      {!!data.routines.length && work.mode !== 'order' && (
        <Card
          label="Routines"
          header={
            <>
              <Icon name="routine" />
              Routines<span className="n">{data.routines.length}</span>
            </>
          }
        >
          {data.routines.map((row) => (
            <Entry local key={row.id} row={row} actions={actions} selection={work.selection} />
          ))}
        </Card>
      )}
      {topics.map((t, index) =>
        work.mode === 'order' ? (
          <Card key={t.id} label={t.title}>
            <Ordered
              row={t.row}
              index={index}
              count={topics.length}
              drag={drag}
              step={(d) => actions.step(t.row.node, d)}
              drop={(moving, at) => actions.drop([moving.node], { at: moving.kind === 'item' ? 'inside' : at, node: t.row.node })}
            />
            <OrderRows rows={t.items} actions={actions} drag={drag} />
          </Card>
        ) : (
          <Topic key={t.id} topic={t} actions={actions} work={work} />
        ),
      )}
      <Fold count={data.archivedTopics.length} expand={data.archivedTopics.some((t) => t.id === selected)}>
        {data.archivedTopics.map((t) => (
          <Topic key={t.id} topic={t} actions={actions} work={work} />
        ))}
      </Fold>
      {create && (
        <NewPlace
          parent={a}
          actions={{ newArea: actions.newArea, newTopic: actions.createTopic }}
          data={{ newArea: NEW_AREA_FORM }}
          created={() => set(false)}
          close={() => set(false)}
        />
      )}
    </>
  );
}
export default function Area() {
  const { route } = useNavigation(),
    view = useAreaPage(route.name === 'area' ? route.areaId : null);
  return (
    <>
      <ReadStatus view={view} label="area" />
      {view.data && <Page data={view.data} actions={view.actions} />}
    </>
  );
}
