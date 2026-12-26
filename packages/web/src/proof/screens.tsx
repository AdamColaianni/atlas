import { useState, type ReactNode } from 'react';
import {
  AREA_KINDS,
  Link,
  addDays,
  useAreaPage,
  useAreasView,
  useChangesWeek,
  useByTypeView,
  useCapture,
  useCommand,
  useDoNextView,
  useHistoryView,
  useInboxView,
  useListsView,
  useNavigation,
  useScrubView,
  useSearchView,
  useSelection,
  useSettingsView,
  useTimelineRange,
  useTimelineView,
  useTrashView,
  useTreeView,
  useWhatChangedView,
  weekStart,
  type AreaCard,
  type HistoryEntry,
  type ListDetail,
  type Route,
  type SnippetPart,
  type ThoughtCard,
  type TypeFilter,
} from '../index.js';
import { PeopleScreen, PeriodsScreen } from './more.js';
import { Act, BulkBar, ChoiceAct, Plain, Ready, Row, TextAct } from './parts.js';

/** One plain component per route. Each shows its view model's data and offers each action as a button or a form. */

// ---------------------------------------------------------------- Do next

export function DoNextScreen(): ReactNode {
  const view = useDoNextView();
  return (
    <section aria-labelledby="h-next">
      <h1 id="h-next">Do next</h1>
      <Ready view={view}>
        {(data, actions) => (
          <>
            <p>
              {data.today.long}. {data.entries.length} of {data.limit}
              {data.over > 0 ? `, ${data.over} over the limit` : `, room for ${data.room}`}.
            </p>
            <ol data-testid="do-next">
              {data.entries.map((row) => (
                <Row key={row.id} row={row} actions={actions}>
                  <Act label="Up" run={() => actions.step(row.id, 'up')} />
                  <Act label="Down" run={() => actions.step(row.id, 'down')} />
                </Row>
              ))}
            </ol>
            {data.overdue.length > 0 && (
              <>
                <h2>Overdue</h2>
                <ul data-testid="overdue">
                  {data.overdue.map((row) => (
                    <Row key={row.id} row={row} actions={actions} />
                  ))}
                </ul>
              </>
            )}
            {data.routineOffers.map((offer) => (
              <p key={offer.row.id}>
                Done again {offer.times} times: make “{offer.row.title}” a routine? <Act label="Keep as task" run={() => actions.keepAsTask(offer.row.id)} />
              </p>
            ))}
            <h2>Slipped</h2>
            {data.carry.map((group) => (
              <fieldset key={group.period.id} data-testid="carry">
                <legend>{group.label}</legend>
                {group.choices.map((choice) => (
                  <Act key={choice.key} label={choice.detail === null ? choice.label : `${choice.label} · ${choice.detail}`} run={() => actions.carryAll(group.period.id, choice.window)} />
                ))}
              </fieldset>
            ))}
            <ul>
              {data.candidates.slipped.map((row) => (
                <Row key={row.id} row={row} actions={actions}>
                  <Act label="Do now" run={() => actions.resolveSlip(row.id, { kind: 'do_now' })} />
                  <Act label="Next week" run={() => actions.resolveSlip(row.id, { kind: 'new_window', window: { kind: 'week', start: weekStart(addDays(data.today.date, 7)) } })} />
                  <Act label="Someday" run={() => actions.resolveSlip(row.id, { kind: 'someday' })} />
                  <Act label="Archive it" run={() => actions.resolveSlip(row.id, { kind: 'archive' })} />
                </Row>
              ))}
            </ul>
            <h2>Window open now</h2>
            <ul>
              {data.candidates.openWindows.map((row) => (
                <Row key={row.id} row={row} actions={actions}>
                  <Act label="Add first" run={() => actions.addAt(row.id, 'start')} />
                </Row>
              ))}
            </ul>
            <h2>Came back often</h2>
            <ul>
              {data.candidates.oftenRepeated.map((row) => (
                <Row key={row.id} row={row} actions={actions} />
              ))}
            </ul>
          </>
        )}
      </Ready>
    </section>
  );
}

// --------------------------------------------------------------- Timeline

export function TimelineScreen(): ReactNode {
  const control = useTimelineRange();
  const view = useTimelineView(control.range);
  useCommand('timeline.earlier', () => control.pan(-1));
  useCommand('timeline.later', () => control.pan(1));
  useCommand('timeline.today', () => control.toToday());
  return (
    <section aria-labelledby="h-timeline">
      <h1 id="h-timeline">Timeline</h1>
      <Act label="Earlier" run={() => control.pan(-1)} />
      <Act label="Today" run={() => control.toToday()} />
      <Act label="Later" run={() => control.pan(1)} />
      <Ready view={view}>
        {(data, actions) => (
          <>
            <p>
              {data.range.from} to {data.range.to}. Today is {data.today.label}
              {data.todayInRange ? '' : ' (outside the range)'}. Months: {data.months.map((month) => month.label).join(', ')}. {data.unscheduled} open with no window.
            </p>
            <h2>Periods</h2>
            <ul>
              {data.periods.map((period) => (
                <li key={period.id}>
                  {period.title}: {period.start} to {period.end}
                  {period.current ? ' (now)' : ''}
                </li>
              ))}
            </ul>
            <h2>Dates and deadlines</h2>
            <ul>
              {data.flags.map((flag) => (
                <li key={`${flag.kind}:${flag.nodeId}`}>
                  {flag.date.label}: {flag.title} ({flag.kind}, {flag.address}){' '}
                  <Link to={flag.to.route} selected={flag.to.selected}>
                    open
                  </Link>
                </li>
              ))}
            </ul>
            {data.groups.map((group) => (
              <section key={group.area.id}>
                <h2>
                  <Link to={group.area.route}>{group.area.title}</Link> ({group.counts.planned} planned, {group.counts.finished} finished)
                </h2>
                <ul>
                  {group.spans.map((span) => (
                    <Row key={span.row.id} row={span.row} actions={actions}>
                      {' '}
                      <small>
                        {span.start} to {span.end} ({span.kind})
                      </small>
                      {span.movable && (
                        <>
                          <Act label="Earlier by one" run={() => actions.step(span.row.node, 'earlier')} />
                          <Act label="Later by one" run={() => actions.step(span.row.node, 'later')} />
                          <Act label="A week later" run={() => actions.shift(span.row.node, 7)} />
                        </>
                      )}
                      <Act label="To today" run={() => actions.drop([span.row.id], { onto: 'day', date: data.today.date })} />
                      <Act label="To this month" run={() => actions.drop([span.row.id], { onto: 'month', date: data.today.date })} />
                      <Act label="Unschedule" run={() => actions.drop([span.row.id], { onto: 'unscheduled' })} />
                      {data.periods.map((period) => (
                        <Act key={period.id} label={`To ${period.title}`} run={() => actions.drop([span.row.id], { onto: 'period', periodId: period.id })} />
                      ))}
                    </Row>
                  ))}
                </ul>
                {group.finished.length > 0 && (
                  <p>
                    Finished: {group.finished.map((done) => `${done.row.title} (${done.day.label})`).join(', ')}
                  </p>
                )}
              </section>
            ))}
            <Plain
              label="Period row, dated items, bars, jumps, phone agenda"
              testId="timeline-more"
              value={{
                periods: data.periods,
                datedItems: data.datedItems,
                bars: data.groups.map((group) => ({ area: group.area.title, label: group.label, bars: group.bars.map((bar) => `${bar.kind}: ${bar.title} (${bar.start} to ${bar.end})`) })),
                slippedJump: { count: data.slippedJump.count, first: data.slippedJump.first?.title ?? null },
                overdue: { count: data.overdue.count, first: data.overdue.first?.title ?? null },
                unscheduledLabel: data.unscheduledLabel,
                agenda: data.agenda.map((month) => ({ month: month.month.label, periods: month.periods, events: month.events, rows: month.rows.map((row) => row.title) })),
              }}
            />
            <h2>Slipped</h2>
            <ul>
              {data.slipped.map((row) => (
                <Row key={row.id} row={row} actions={actions} />
              ))}
            </ul>
          </>
        )}
      </Ready>
    </section>
  );
}

// ------------------------------------------------------------------ Inbox

function Scrub({ thoughtId }: { readonly thoughtId: string }): ReactNode {
  const view = useScrubView(thoughtId);
  const [chosen, setChosen] = useState<readonly number[]>([]);
  return (
    <Ready view={view}>
      {(data, actions) => (
        <fieldset>
          <legend>Scrub a secret: cannot be undone</legend>
          {data.places.map((place, index) => (
            <label key={index}>
              <input
                type="checkbox"
                checked={chosen.includes(index)}
                onChange={() => setChosen(chosen.includes(index) ? chosen.filter((one) => one !== index) : [...chosen, index])}
              />
              {place.kind} {place.where ?? ''}: {place.text ?? '(gone)'} ({place.match}, {place.held})
            </label>
          ))}
          <Act
            label="Scrub it"
            run={() =>
              actions.scrub(
                thoughtId,
                data.places.filter((_, index) => chosen.includes(index)).map((place) => place.ref),
              )
            }
          />
        </fieldset>
      )}
    </Ready>
  );
}

function ThoughtLine({ thought, children }: { readonly thought: ThoughtCard; readonly children?: ReactNode }): ReactNode {
  return (
    <>
      <q>{thought.text}</q>{' '}
      <small>
        [{thought.capturedAt.label}
        {thought.device === null ? '' : ` · ${thought.device}`}
        {thought.fromAgent ? ' · from an agent' : ''}
        {thought.private ? ' · private' : ''}]
      </small>
      {thought.note !== null && <p>{thought.note}</p>}
      {children}
    </>
  );
}

export function InboxScreen(): ReactNode {
  const view = useInboxView();
  const capture = useCapture();
  const [scrubbing, setScrubbing] = useState<string | null>(null);
  return (
    <section aria-labelledby="h-inbox">
      <h1 id="h-inbox">Inbox</h1>
      <Ready view={view}>
        {(data, actions) => (
          <>
            <p>{data.count} unsorted.</p>
            <ul data-testid="inbox">
              {data.thoughts.map((thought) => (
                <li key={thought.id} data-thought={thought.id}>
                  <ThoughtLine thought={thought}>
                    {thought.closest !== null && (
                      <small>
                        {' '}
                        Closest: {thought.closest.row.addressLabel} ({thought.closest.reasonLabel})
                      </small>
                    )}{' '}
                    <Link to={thought.to.route} selected={thought.to.selected}>
                      open its panel
                    </Link>{' '}
                    <Act label="Place" disabled={!thought.canPlace} run={() => capture.actions.beginFor(thought.id)} />
                    <Act label="Archive" run={() => actions.trash(thought.id)} />
                    <Act label={thought.private ? 'Show to agents' : 'Hide from agents'} run={() => actions.setPrivate(thought.id, !thought.private)} />
                    <Act label="Scrub…" run={() => setScrubbing(scrubbing === thought.id ? null : thought.id)} />
                    <TextAct label="Reword" initial={thought.text} keep run={(text) => actions.edit(thought.id, text)} />
                    {scrubbing === thought.id && <Scrub thoughtId={thought.id} />}
                  </ThoughtLine>
                </li>
              ))}
            </ul>
          </>
        )}
      </Ready>
    </section>
  );
}

// ------------------------------------------------------------------ Lists

function ListBlock({ list, actions }: { readonly list: ListDetail; readonly actions: ReturnType<typeof useListsView>['actions'] }): ReactNode {
  return (
    <section>
      <h2>
        <Link to={list.to}>{list.title}</Link>{' '}
        <small>
          [{list.kind}
          {list.pinnedTo === null ? '' : ` · in ${list.pinnedTo.title ?? 'an area'}`}
          {list.period === null ? '' : ` · ${list.period.title}`}]
        </small>
      </h2>
      <TextAct label="Rename list" initial={list.title} keep run={(title) => actions.renameList(list.id, title)} />
      <Act label="Archive list" run={() => actions.archiveList(list.id)} />
      <ul>
        {[...list.left, ...list.finished, ...list.archivedEntries].map((row) => (
          <Row key={row.id} row={row} actions={actions}>
            {' '}
            <small>
              {row.bucket}
              {row.note === null ? '' : ` · ${row.note}`}
              {row.inherited ? ` · from ${row.inheritedFrom ?? 'its topic'}` : ''}
              {row.progress === null ? '' : ` · ${row.progress.done}/${row.progress.total}`}
            </small>
            {!list.computed && (
              <>
                <Act label="Up" run={() => actions.step(list, row.id, 'up')} />
                <Act label="Down" run={() => actions.step(list, row.id, 'down')} />
                <Act label="Off the list" run={() => actions.removeEntry(list.id, row.id)} />
              </>
            )}
          </Row>
        ))}
      </ul>
    </section>
  );
}

export function ListsScreen({ listId }: { readonly listId?: string }): ReactNode {
  const view = useListsView(listId);
  return (
    <section aria-labelledby="h-lists">
      <h1 id="h-lists">Lists</h1>
      <Ready view={view}>
        {(data, actions) => (
          <>
            <TextAct label="New list" placeholder="Title" run={(title) => actions.create(title)} />
            <TextAct label="New list of waiting things" placeholder="Title" run={(title) => actions.createRule(title, { status: 'waiting' })} />
            {data.ruleChoices.people.map((person) => (
              <Act key={person.id} label={`New list: linked to ${person.title}`} run={() => actions.createRule(`With ${person.title}`, person.rule)} />
            ))}
            <Link to={{ name: 'people' }}>People: open work with someone</Link>
            <Plain
              label="Lists: own, period lists, rule choices, pin choices"
              testId="lists-more"
              value={{
                own: data.own.map((list) => `${list.title} · ${list.placeLabel} · ${list.ruleLabel} · ${list.entryCount} entries`),
                periodLists: data.periodLists.map((list) => `${list.title}: ${list.left.length} left, ${list.finished.length} finished`),
                ruleChoices: data.ruleChoices,
                pinChoices: data.pinChoices,
              }}
            />
            {(data.chosen === null ? data.lists : [data.chosen]).map((list) => (
              <ListBlock key={list.id} list={list} actions={actions} />
            ))}
            <h2>Archived lists</h2>
            <ul>
              {data.archivedLists.map((list) => (
                <li key={list.id}>
                  {list.title} <Act label="Restore list" run={() => actions.restoreList(list.id)} />
                </li>
              ))}
            </ul>
          </>
        )}
      </Ready>
    </section>
  );
}

// ---------------------------------------------------------------- By type

export function ByTypeScreen({ type }: { readonly type?: TypeFilter }): ReactNode {
  const [archived, setArchived] = useState(false);
  const view = useByTypeView(type, { archived });
  const selection = useSelection(view.data?.order ?? []);
  return (
    <section aria-labelledby="h-types">
      <h1 id="h-types">By type</h1>
      <Ready view={view}>
        {(data, actions) => (
          <>
            <nav aria-label="Types">
              {data.tabs.map((tab) => (
                <span key={tab.type}>
                  <Link to={tab.route}>
                    {tab.type} ({tab.count})
                  </Link>{' '}
                </span>
              ))}
            </nav>
            <label>
              <input type="checkbox" checked={archived} onChange={() => setArchived(!archived)} /> Show archived
            </label>
            <BulkBar selection={selection} actions={actions} />
            <ul data-testid="by-type">
              {data.rows.map((row) => (
                <Row key={row.id} row={row} actions={actions} selection={selection} />
              ))}
              {data.projects.map((row) => (
                <Row key={row.id} row={row} actions={actions} selection={selection}>
                  {' '}
                  <small>
                    {row.tasks.done} done, {row.tasks.open} open
                  </small>
                </Row>
              ))}
            </ul>
          </>
        )}
      </Ready>
    </section>
  );
}

// ------------------------------------------------------------------ Areas

function AreaLine({ card, actions }: { readonly card: AreaCard; readonly actions: ReturnType<typeof useAreasView>['actions'] }): ReactNode {
  return (
    <li data-node={card.id}>
      <Link to={card.page}>{card.title}</Link>{' '}
      <small>
        [{card.kind ?? 'area'} · {card.counts.topics} topics · {card.counts.items} items · {card.counts.open} open · {card.counts.waiting} waiting · {card.counts.done} done ·{' '}
        {card.counts.slipped} slipped{card.crowded === null ? '' : ` · crowded: ${card.crowded.topics} topics, more than ${card.crowded.threshold}`}]
      </small>{' '}
      <Link to={card.tree}>tree</Link>
      {card.summary !== null && <p>{card.summary}</p>}
      <TextAct label="Rename" initial={card.title} keep run={(title) => actions.rename(card.id, title)} />
      {card.archived ? <Act label="Restore" run={() => actions.restore(card.id)} /> : <Act label="Archive" run={() => actions.archive(card.id)} />}
      <Act label={card.state === 'current' ? 'Make reference' : 'Make current'} run={() => actions.setAreaState(card.id, card.state === 'current' ? 'reference' : 'current')} />
      <Act label="To the top" run={() => actions.reorder(card.id, 'start')} />
      <Act label="Trash" run={() => actions.trash(card.id)} />
    </li>
  );
}

export function AreasScreen(): ReactNode {
  const view = useAreasView();
  return (
    <section aria-labelledby="h-areas">
      <h1 id="h-areas">All areas</h1>
      <Ready view={view}>
        {(data, actions) => (
          <>
            {AREA_KINDS.map((areaKind) => (
              <TextAct key={areaKind} label={`New ${areaKind} area`} placeholder="Title" run={(title) => actions.createArea({ title, areaKind })} />
            ))}
            {(['current', 'reference', 'archived'] as const).map((group) => (
              <section key={group}>
                <h2>{group}</h2>
                <ul data-testid={`areas-${group}`}>
                  {data[group].map((card) => (
                    <AreaLine key={card.id} card={card} actions={actions} />
                  ))}
                </ul>
              </section>
            ))}
          </>
        )}
      </Ready>
    </section>
  );
}

export function AreaScreen({ areaId }: { readonly areaId: string }): ReactNode {
  const view = useAreaPage(areaId);
  const selection = useSelection(view.data?.order ?? []);
  const { select } = useNavigation();
  useCommand('list.next', (press) => selection.move('next', press ?? {}));
  useCommand('list.previous', (press) => selection.move('previous', press ?? {}));
  useCommand('list.open', () => {
    if (selection.cursor === null) return false;
    select(selection.cursor);
    return true;
  });
  return (
    <section aria-labelledby="h-area">
      <Ready view={view}>
        {(data, actions) => (
          <>
            <h1 id="h-area">{data.area.title}</h1>
            {data.area.summary !== null && <p>{data.area.summary}</p>}
            <TextAct label="New topic" placeholder="Title" run={(title) => actions.createTopic(data.area.id, title)} />
            <Act label={data.area.state === 'current' ? 'Make reference' : 'Make current'} run={() => actions.setAreaState(data.area.id, data.area.state === 'current' ? 'reference' : 'current')} />
            <Act label={data.area.privacy.agentsCanRead ? 'Make area private' : 'Let agents read area'} run={() => actions.setPrivate(data.area.id, data.area.privacy.agentsCanRead)} />
            <Plain label="Area: privacy, routines, pinned lists, topic order" value={{ privacy: data.area.privacy, routines: data.routines.map((item) => item.title), pinnedLists: data.pinnedLists, topicOrder: data.topicOrder }} testId="area-more" />
            <BulkBar selection={selection} actions={actions} />
            {[...data.topics, ...data.archivedTopics].map((topic) => (
              <section key={topic.id} data-node={topic.id}>
                <h2>
                  <a href={`#a/${data.area.id}?sel=${topic.id}`}>{topic.title}</a>{' '}
                  <small>
                    [{topic.isProject ? 'project · ' : ''}
                    {topic.counts.open} open · {topic.counts.done} done{topic.archived ? ' · archived' : ''}
                    {topic.singleItem ? ' · holds one item: merge it into another topic?' : ''}]
                  </small>
                </h2>
                {topic.prose !== null && <p>{topic.prose}</p>}
                <TextAct label="Add item" placeholder="Title" run={(title) => actions.createItem(topic.id, title)} />
                <Act label={topic.isProject ? 'Not a project' : 'Make a project'} run={() => actions.setProject(topic.id, !topic.isProject)} />
                <Act label="Topic up" run={() => actions.step(topic.row.node, 'up')} />
                <Act label="Topic down" run={() => actions.step(topic.row.node, 'down')} />
                <Act label={topic.privacy.agentsCanRead ? 'Make topic private' : 'Let agents read topic'} disabled={!topic.privacy.canChange} run={() => actions.setPrivate(topic.id, topic.privacy.agentsCanRead)} />
                <Plain label="Topic settings" value={{ privacy: topic.privacy, scheduling: topic.scheduling, waiting: topic.waiting, listed: topic.listed.map((item) => item.title) }} />
                <ul>
                  {topic.items.map((item) => (
                    <Row key={item.id} row={item} actions={actions} selection={selection}>
                      <Act label="Up" run={() => actions.step(item.node, 'up')} />
                      <Act label="Down" run={() => actions.step(item.node, 'down')} />
                      {item.rhythm !== null && (
                        <small>
                          {' '}
                          {item.rhythm.label} · last done {item.routine?.lastDone?.day.label ?? 'never'}
                        </small>
                      )}
                    </Row>
                  ))}
                </ul>
                {topic.archivedItems.length > 0 && (
                  <details>
                    <summary>{topic.archivedItems.length} archived</summary>
                    <ul>
                      {topic.archivedItems.map((item) => (
                        <Row key={item.id} row={item} actions={actions} />
                      ))}
                    </ul>
                  </details>
                )}
              </section>
            ))}
          </>
        )}
      </Ready>
    </section>
  );
}

// ------------------------------------------------------------------- Tree

export function TreeScreen({ areaId, topicId }: { readonly areaId?: string; readonly topicId?: string }): ReactNode {
  const view = useTreeView({ ...(areaId !== undefined ? { areaId } : {}), ...(topicId !== undefined ? { topicId } : {}) });
  return (
    <section aria-labelledby="h-tree">
      <h1 id="h-tree">Tree</h1>
      <Ready view={view}>
        {(data, actions) => (
          <>
            <h2>Areas</h2>
            <ul>
              {[...data.areas.current, ...data.areas.reference, ...data.areas.archived].map((area) => (
                <li key={area.id} aria-current={area.chosen ? 'true' : undefined}>
                  <Link to={area.choose}>{area.title}</Link> ({area.topics} topics)
                  <Act label="Up" run={() => actions.step(area.node, 'up')} />
                  <Act label="Down" run={() => actions.step(area.node, 'down')} />
                  <Act label="Demote to topic" run={() => actions.demote(area)} />
                </li>
              ))}
            </ul>
            <h2>Topics{data.area === null ? '' : ` in ${data.area.title}`}</h2>
            <ul>
              {data.topics.map((topic) => (
                <li key={topic.id} aria-current={topic.chosen ? 'true' : undefined}>
                  <Link to={topic.choose}>{topic.title}</Link> ({topic.counts.items} items)
                  <Act label="Up" run={() => actions.step(topic.row.node, 'up')} />
                  <Act label="Down" run={() => actions.step(topic.row.node, 'down')} />
                  <Act label="To the area before" run={() => actions.reparent(topic.row.node, 'previous')} />
                  <Act label="To the area after" run={() => actions.reparent(topic.row.node, 'next')} />
                  <Act label="Promote to area" run={() => actions.promote(topic.row)} />
                  <Act label="Demote to item" run={() => actions.demote(topic.row)} />
                </li>
              ))}
            </ul>
            <h2>Items{data.topic === null ? '' : ` in ${data.topic.title}`}</h2>
            <ul data-testid="tree-items">
              {data.items.map((item, index) => (
                <Row key={item.id} row={item} actions={actions}>
                  <Act label="Up" run={() => actions.step(item.node, 'up')} />
                  <Act label="Down" run={() => actions.step(item.node, 'down')} />
                  <Act label="To the topic before" run={() => actions.reparent(item.node, 'previous')} />
                  <Act label="To the topic after" run={() => actions.reparent(item.node, 'next')} />
                  <Act label="Promote to topic" run={() => actions.promote(item)} />
                  {data.items[index + 1] && (
                    <Act
                      label="Drop after the next"
                      run={() => {
                        const next = data.items[index + 1];
                        return next === undefined ? null : actions.drop([item.node], { at: 'after', node: next.node });
                      }}
                    />
                  )}
                </Row>
              ))}
            </ul>
          </>
        )}
      </Ready>
    </section>
  );
}

// ----------------------------------------------------------------- Search

function Snippet({ parts }: { readonly parts: readonly SnippetPart[] }): ReactNode {
  return <>{parts.map((part, index) => (part.match ? <mark key={index}>{part.text}</mark> : <span key={index}>{part.text}</span>))}</>;
}

export function SearchScreen({ query }: { readonly query: string }): ReactNode {
  const view = useSearchView(query);
  return (
    <section aria-labelledby="h-search">
      <h1 id="h-search">Search</h1>
      <Ready view={view}>
        {(data, actions) => (
          <>
            <p>
              {data.empty ? 'Type something to search for.' : `${data.hits.length} for "${data.query}"`} ({data.counts.items} items, {data.counts.topics} topics, {data.counts.areas}{' '}
              areas, {data.counts.thoughts} thoughts)
            </p>
            <ul data-testid="search">
              {data.hits.map((hit) =>
                hit.kind === 'node' ? (
                  <Row key={hit.key} row={hit.row} actions={actions}>
                    {' '}
                    <small>
                      [{hit.kindLabel}
                      {hit.archived ? ' · Archived' : ''} · {hit.where}]
                    </small>{' '}
                    <Snippet parts={hit.snippet} />
                  </Row>
                ) : (
                  <li key={hit.key}>
                    <small>
                      [{hit.kindLabel}
                      {hit.archived ? ' · Archived' : ''} · {hit.where}]
                    </small>{' '}
                    <Link to={hit.to.route} selected={hit.to.selected}>
                      open
                    </Link>{' '}
                    <Snippet parts={hit.snippet} /> {hit.row === null ? '(in the Inbox)' : <Link to={hit.row.to.route} selected={hit.row.to.selected}>{hit.row.addressLabel}</Link>}
                  </li>
                ),
              )}
            </ul>
          </>
        )}
      </Ready>
    </section>
  );
}

// ------------------------------------------------------------------ Trash

export function TrashScreen(): ReactNode {
  const view = useTrashView();
  const [sure, setSure] = useState(false);
  return (
    <section aria-labelledby="h-trash">
      <h1 id="h-trash">Trash</h1>
      <Ready view={view}>
        {(data, actions) => (
          <>
            <p>{data.count} in the trash.</p>
            <ul data-testid="trash">
              {data.nodes.map((row) => (
                <li key={row.id}>
                  {row.title} <small>{row.homeLabel}</small> <small>{row.trashedAt?.label ?? ''}</small>{' '}
                  <small>
                    {row.kindLabel} · {row.where} · with {row.under.topics} topics, {row.under.items} items
                  </small>{' '}
                  <Act label="Restore" run={() => actions.restore(row.id)} />
                </li>
              ))}
            </ul>
            <label>
              <input type="checkbox" checked={sure} onChange={() => setSure(!sure)} /> Delete these for good. This cannot be undone.
            </label>
            <Act
              label="Empty the trash"
              disabled={!sure || data.count === 0}
              run={() => {
                setSure(false);
                return actions.empty({ nodeIds: data.nodes.map((row) => row.id), thoughtIds: [] });
              }}
            />
          </>
        )}
      </Ready>
    </section>
  );
}

// --------------------------------------------------------------- Settings

export function SettingsScreen(): ReactNode {
  const view = useSettingsView();
  return (
    <section aria-labelledby="h-settings">
      <h1 id="h-settings">Settings</h1>
      <Ready view={view}>
        {(data, actions) => (
          <>
            <p data-testid="settings-more">
              Connection: {data.connection.label}. Theme: {data.theme.value}
              {data.theme.chosen ? '' : ' (the system\'s)'}.
            </p>
            {data.theme.choices.map((theme) => (
              <Act key={theme} label={`Theme: ${theme}`} run={() => actions.setTheme(theme)} />
            ))}
            <Act label="Theme: follow the system" run={() => actions.setTheme(null)} />
            <Plain label="Not offered by the facade yet" value={{ server: data.server, deviceToken: data.deviceToken, agentTools: data.agentTools }} />
            <dl>
              <dt>Today</dt>
              <dd>{data.today.long}</dd>
              <dt>Time zone</dt>
              <dd>
                {data.timeZone.value} ({data.timeZone.source})
              </dd>
              <dt>Do next holds</dt>
              <dd data-testid="do-next-limit">{data.doNextLimit}</dd>
              <dt>Timeline opens</dt>
              <dd>{data.timelineOpens}</dd>
              <dt>Offered for Do next after coming back</dt>
              <dd>{data.repeatCandidateThreshold} times</dd>
              <dt>Warn when an area has more topics than</dt>
              <dd>{data.topicWarningThreshold}</dd>
            </dl>
            <TextAct label="Set time zone" initial={data.timeZone.value} keep run={(zone) => actions.set('timezone', zone === '' ? null : zone)} />
            <TextAct label="Set Do next limit" initial={String(data.doNextLimit)} keep run={(text) => actions.set('do_next_limit', text === '' ? null : Number(text))} />
            <ChoiceAct label="Timeline opens" choices={data.timelineOpensChoices.map((value) => ({ value, label: value }))} run={(value) => actions.set('timeline_opens', value)} />
            <TextAct label="Set repeat threshold" initial={String(data.repeatCandidateThreshold)} keep run={(text) => actions.set('repeat_candidate_threshold', text === '' ? null : Number(text))} />
            <TextAct label="Set topic warning" initial={String(data.topicWarningThreshold)} keep run={(text) => actions.set('topic_warning_threshold', text === '' ? null : Number(text))} />
            <h2>Shorthand</h2>
            <ul>
              {data.shorthand.map((alias) => (
                <li key={`${alias.term}=${alias.expansion}`}>
                  {alias.term} = {alias.expansion} <Act label="Remove" run={() => actions.removeShorthand(alias.term, alias.expansion)} />
                </li>
              ))}
            </ul>
            <TextAct
              label="Add shorthand"
              placeholder="term = what it stands for"
              run={(text) => {
                const [term = '', ...rest] = text.split('=');
                return actions.addShorthand(term.trim(), rest.join('=').trim());
              }}
            />
            <h2>Devices</h2>
            <ul data-testid="devices">
              {data.devices.map((device) => (
                <li key={device.id}>
                  {device.name} <small>{device.kind}</small>
                  {device.thisDevice ? ' (this device)' : ''}
                  {device.revoked ? ' (signed out)' : ''} <small>{device.lastSeenAt?.label ?? ''}</small>
                </li>
              ))}
            </ul>
          </>
        )}
      </Ready>
    </section>
  );
}

// ----------------------------------------------------------- What changed

export function HistoryEntries({ entries, onUndo }: { readonly entries: readonly HistoryEntry[]; readonly onUndo?: (opId: string) => unknown }): ReactNode {
  return (
    <ol>
      {entries.map((entry) => (
        <li key={entry.opId}>
          {entry.at.label}: {entry.label} ({entry.actor.label}
          {entry.device === null ? '' : `, ${entry.device.name}`}) {onUndo && <Act label="Undo this" run={() => onUndo(entry.opId)} />}
          <ul>
            {entry.changes.map((change) => (
              <li key={change.seq}>
                {change.kind} {change.entity}: {change.fields.map((field) => `${field.name}: ${JSON.stringify(field.before)} → ${JSON.stringify(field.after)}`).join('; ')}
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ol>
  );
}

export function ChangesScreen(): ReactNode {
  const week = useChangesWeek();
  const view = useWhatChangedView(week.range === null ? {} : { range: week.range });
  const [batchId, setBatchId] = useState<string | null>(null);
  const history = useHistoryView(batchId);
  const capture = useCapture();
  return (
    <section aria-labelledby="h-changes">
      <h1 id="h-changes">What changed</h1>
      <Act label="Previous week" run={() => week.earlier()} /> <span data-testid="changes-week">{week.label ?? ''}</span>{' '}
      <Act label="Next week" disabled={!week.canGoLater} run={() => week.later()} /> <Act label="This week" run={() => week.thisWeek()} />
      <Ready view={view}>
        {(data) => (
          <>
            <Plain label="Counts and quiet lines" value={{ counts: data.counts, dropped: data.dropped.map((line) => line.text) }} />
            <h2>Sent to the Inbox</h2>
            <ul>
              {data.redirected.map((thought) => (
                <li key={thought.id}>
                  <ThoughtLine thought={thought}>
                    <Act label="Place" run={() => capture.actions.beginFor(thought.id)} />
                  </ThoughtLine>
                </li>
              ))}
            </ul>
            <h2>Possible duplicates</h2>
            <ul>
              {data.possibleDuplicates.map(({ kept, of }) => (
                <li key={kept.id}>
                  {kept.addressLabel} may repeat {of.addressLabel}
                </li>
              ))}
            </ul>
            <p>
              {data.range.from.label} to {data.range.to.label}
            </p>
            {(['added', 'finished'] as const).map((kind) => (
              <section key={kind}>
                <h2>{kind}</h2>
                <ul data-testid={`changes-${kind}`}>
                  {data[kind].map((entry) => (
                    <li key={entry.row.id}>
                      {entry.row.addressLabel} <small>{entry.at.label}</small> <small>{entry.actor.label}</small>
                      {entry.thisDevice || entry.device === null ? '' : ` (${entry.device.name})`}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            <h2>slipped</h2>
            <ul data-testid="changes-slipped">
              {data.slipped.map((entry) => (
                <li key={entry.row.id}>
                  {entry.row.addressLabel} <small>{entry.endedOn.label}</small>
                </li>
              ))}
            </ul>
            <h2>Not kept</h2>
            <ul data-testid="changes-dropped">
              {data.dropped.map((line) => (
                <li key={line.opId}>
                  <small>
                    {line.operation} on {line.title ?? 'something'} was not kept ({line.code}) {line.at.label}
                  </small>
                </li>
              ))}
            </ul>
          </>
        )}
      </Ready>
      <h2>History</h2>
      <Ready view={history}>
        {(data, actions) => (
          <>
            <ul data-testid="batches">
              {data.batches.map((batch) => (
                <li key={batch.id}>
                  {batch.startedAt.label}: {batch.summary} ({batch.actor.label}
                  {batch.device === null ? '' : `, ${batch.device.name}`}){batch.undone ? ' (undone)' : ''}{' '}
                  <Act label="What it changed" run={() => setBatchId(batchId === batch.id ? null : batch.id)} />
                  <Act label="Undo it" disabled={batch.undone} run={() => actions.undoBatch(batch.id)} />
                </li>
              ))}
            </ul>
            {data.chosen !== null && <HistoryEntries entries={data.chosen.entries} onUndo={(opId) => actions.undoOperation(opId)} />}
          </>
        )}
      </Ready>
    </section>
  );
}

/** The screen an address names. */
export function Screen({ route }: { readonly route: Route }): ReactNode {
  switch (route.name) {
    case 'next':
      return <DoNextScreen />;
    case 'timeline':
      return <TimelineScreen />;
    case 'inbox':
      return <InboxScreen />;
    case 'lists':
      return <ListsScreen {...(route.listId !== undefined ? { listId: route.listId } : {})} />;
    case 'types':
      return <ByTypeScreen {...(route.type !== undefined ? { type: route.type } : {})} />;
    case 'areas':
      return <AreasScreen />;
    case 'area':
      return <AreaScreen areaId={route.areaId} />;
    case 'tree':
      return <TreeScreen {...(route.areaId !== undefined ? { areaId: route.areaId } : {})} {...(route.topicId !== undefined ? { topicId: route.topicId } : {})} />;
    case 'search':
      return <SearchScreen query={route.query} />;
    case 'trash':
      return <TrashScreen />;
    case 'settings':
      return <SettingsScreen />;
    case 'changes':
      return <ChangesScreen />;
    case 'periods':
      return <PeriodsScreen {...(route.periodId !== undefined ? { periodId: route.periodId } : {})} />;
    case 'people':
      return <PeopleScreen {...(route.personId !== undefined ? { personId: route.personId } : {})} />;
  }
}
