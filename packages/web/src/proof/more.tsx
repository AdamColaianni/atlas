import { useState, type ReactNode } from 'react';
import {
  filterPicks,
  levelDestinations,
  linkCandidates,
  mergeCandidates,
  moveDestinations,
  periodFormProblem,
  useLevelChange,
  useNavigation,
  useNodePicker,
  useOverlay,
  usePeopleView,
  usePeriodPage,
  usePeriodsView,
  useScrubView,
  useThoughtView,
  Link,
  type DetailActions,
  type NodeRow,
  type PeriodActions,
  type PeriodCard,
  type PickRow,
} from '../index.js';
import { Act, Plain, Ready, Row, TextAct } from './parts.js';
import { HistoryEntries } from './screens.js';

/** More parts of the proof page: periods, people, the thought panel, level changes, and the pickers. */

// ---------------------------------------------------------------- periods

function PeriodForm({ label, run, forScheduling = false, today }: { readonly label: string; readonly run: (form: { title: string; startDate: string; endDate: string }) => unknown; readonly forScheduling?: boolean; readonly today: string }): ReactNode {
  const [title, setTitle] = useState('');
  const [startDate, setStart] = useState('');
  const [endDate, setEnd] = useState('');
  const form = { title, startDate, endDate };
  const problem = periodFormProblem(form, today, forScheduling);
  return (
    <fieldset>
      <legend>{label}</legend>
      <input aria-label={`${label}: name`} placeholder="Name" value={title} onChange={(event) => setTitle(event.target.value)} />
      <input aria-label={`${label}: start`} placeholder="YYYY-MM-DD" value={startDate} onChange={(event) => setStart(event.target.value)} />
      <input aria-label={`${label}: end`} placeholder="YYYY-MM-DD" value={endDate} onChange={(event) => setEnd(event.target.value)} />
      <Act label={label} disabled={problem !== null} run={() => run(form)} />
      {problem !== null && <small> {problem.message}</small>}
    </fieldset>
  );
}

function PeriodLine({ card, actions }: { readonly card: PeriodCard; readonly actions: PeriodActions }): ReactNode {
  return (
    <li data-period={card.id}>
      <Link to={card.to}>{card.title}</Link>{' '}
      <small>
        [{card.statusLabel} · {card.range} · {card.countsLabel}] {card.moveNote}
      </small>{' '}
      <TextAct label="Rename period" initial={card.title} keep run={(title) => actions.edit(card.id, { title })} />
      <TextAct label="New end date" placeholder="YYYY-MM-DD" run={(endDate) => actions.edit(card.id, { endDate })} />
      {!card.archived && <Act label="Archive period" run={() => actions.archive(card.id)} />}
    </li>
  );
}

export function PeriodsScreen({ periodId }: { readonly periodId?: string }): ReactNode {
  const all = usePeriodsView();
  const page = usePeriodPage(periodId ?? null);
  if (periodId !== undefined) {
    return (
      <section aria-labelledby="h-period">
        <Ready view={page}>
          {(data, actions) => (
            <>
              <h1 id="h-period">{data.period.title}</h1>
              <p>
                {data.period.range} · {data.period.statusLabel} · {data.period.countsLabel}
              </p>
              {(['left', 'finished', 'kept'] as const).map((half) => (
                <section key={half}>
                  <h2>
                    {half === 'left' ? 'Left to do' : half === 'finished' ? 'Finished' : 'Lines kept as written'} ({data[half].length})
                  </h2>
                  <ul data-testid={`period-${half}`}>
                    {data[half].map((row) => (
                      <Row key={row.id} row={row} actions={actions} />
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
  return (
    <section aria-labelledby="h-periods">
      <h1 id="h-periods">Periods</h1>
      <Ready view={all}>
        {(data, actions) => (
          <>
            <PeriodForm label="New period" today={data.today} run={(form) => actions.create(form)} />
            {(['current', 'upcoming', 'past', 'archived'] as const).map((group) => (
              <section key={group}>
                <h2>{group}</h2>
                <ul data-testid={`periods-${group}`}>
                  {data[group].map((card) => (
                    <PeriodLine key={card.id} card={card} actions={actions} />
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

// ----------------------------------------------------------------- people

export function PeopleScreen({ personId }: { readonly personId?: string }): ReactNode {
  const view = usePeopleView(personId ?? null);
  return (
    <section aria-labelledby="h-people">
      <h1 id="h-people">People</h1>
      <Ready view={view}>
        {(data, actions) => (
          <>
            <ul data-testid="people">
              {data.people.map((person) => (
                <li key={person.id}>
                  <Link to={person.open}>{person.title}</Link>
                </li>
              ))}
            </ul>
            {data.person !== null && (
              <>
                <h2>Open work with {data.name}</h2>
                <ul data-testid="people-open">
                  {data.open.map((row) => (
                    <Row key={row.id} row={row} actions={actions}>
                      {' '}
                      <small>({row.by.join(', ')})</small>
                    </Row>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </Ready>
    </section>
  );
}

// ---------------------------------------------------------- thought panel

/** Erasing a secret from one thought: the matching places to choose among, and the confirm. */
export function ErasePanel({ thoughtId }: { readonly thoughtId: string }): ReactNode {
  const view = useScrubView(thoughtId);
  const [chosen, setChosen] = useState<readonly number[]>([]);
  return (
    <Ready view={view}>
      {(data, actions) => (
        <fieldset data-testid="erase">
          <legend>Erase this thought's text for good? This can't be undone.</legend>
          {data.places.length === 0 && <p>No matching item text found.</p>}
          {data.places.map((place, index) => (
            <label key={index}>
              <input type="checkbox" checked={chosen.includes(index)} onChange={() => setChosen(chosen.includes(index) ? chosen.filter((one) => one !== index) : [...chosen, index])} /> {place.label}:{' '}
              {place.maskedWhere ?? ''} ({place.match}, {place.held})
            </label>
          ))}
          <Act label="Erase permanently" disabled={!data.canErase} run={() => actions.scrub(thoughtId, data.places.filter((_, index) => chosen.includes(index)).map((place) => place.ref))} />
        </fieldset>
      )}
    </Ready>
  );
}

export function ThoughtPanel({ thoughtId }: { readonly thoughtId: string }): ReactNode {
  const view = useThoughtView(thoughtId);
  const { select } = useNavigation();
  const ref = useOverlay<HTMLElement>(true, { onClose: () => select(null), keepFocus: true });
  const [erasing, setErasing] = useState(false);
  return (
    <aside ref={ref} tabIndex={-1} aria-label="Thought" data-testid="thought-panel">
      <Act label="Close" run={() => select(null)} />
      <Ready view={view}>
        {(data, actions) => (
          <>
            <h2>{data.heading}</h2>
            <q>{data.thought.text}</q>
            {data.filedUnder !== null && <p>Filed under {data.filedUnder.addressLabel}</p>}
            {data.canEdit && <TextAct label="Edit wording" initial={data.thought.text} keep run={(text) => actions.edit(thoughtId, text)} />}
            <Act label={data.agentsCanRead ? 'Make private' : 'Let agents read'} run={() => actions.setPrivate(thoughtId, data.agentsCanRead)} />
            {data.canErase && <Act label="Erase a secret from thought and history…" run={() => setErasing(!erasing)} />}
            {erasing && <ErasePanel thoughtId={thoughtId} />}
            <h3>History</h3>
            <HistoryEntries entries={data.history} />
          </>
        )}
      </Ready>
    </aside>
  );
}

// ----------------------------------------------------- levels and pickers

export function LevelChangeBlock({ nodeId }: { readonly nodeId: string }): ReactNode {
  const view = useLevelChange(nodeId);
  return (
    <Ready view={view}>
      {(data, actions) => (
        <fieldset data-testid="level-change">
          <legend>Change level</legend>
          {data.up !== null && (
            <p>
              {data.up.question} {data.up.description} {data.up.note} <Act label={data.up.submit} run={() => actions.promote()} />
            </p>
          )}
          {data.upUnavailable !== null && <p>{data.upUnavailable}</p>}
          {data.down !== null && (
            <p>
              {data.down.question} {data.down.blocked?.message ?? data.down.description}{' '}
              {data.down.blocked === null && <TextAct label={`${data.down.submit} in (${data.down.destination ?? ''} id)`} run={(into) => actions.demote(into === '' ? undefined : into)} />}
              {data.down.blocked !== null && <Act label={`${data.down.submit} anyway (is refused)`} run={() => actions.demote()} />}
            </p>
          )}
        </fieldset>
      )}
    </Ready>
  );
}

function Picks({ rows, label, run }: { readonly rows: readonly PickRow[]; readonly label: string; readonly run: (row: PickRow) => unknown }): ReactNode {
  const [filter, setFilter] = useState('');
  const shown = filterPicks(rows, filter).slice(0, 8);
  return (
    <fieldset>
      <legend>{label}</legend>
      <input type="search" aria-label={`${label}: filter by name or address`} placeholder="Filter by name or address" value={filter} onChange={(event) => setFilter(event.target.value)} />
      {shown.length === 0 && <small> No matches.</small>}
      {shown.map((row) => (
        <Act key={row.id} label={`${row.title} (${row.kindLabel} · ${row.address})`} run={() => run(row)} />
      ))}
    </fieldset>
  );
}

/** Move, merge, link, and the level change's destination: each a filtered choice among the current tree. */
export function PickerBlock({ node, actions }: { readonly node: NodeRow; readonly actions: DetailActions }): ReactNode {
  const [open, setOpen] = useState(false);
  const picker = useNodePicker(open);
  if (!open) return <Act label="Move, merge, or link…" run={() => setOpen(true)} />;
  return (
    <Ready view={picker}>
      {(data) => (
        <div data-testid="pickers">
          {node.kind === 'item' && <Picks label="Move to a topic" rows={moveDestinations(data, [{ parentId: node.node.parentId }])} run={(to) => actions.move(node.id, to.id)} />}
          <Picks label={`Merge “${node.title}” into`} rows={mergeCandidates(data, node)} run={(survivor) => actions.merge(node.id, survivor.id)} />
          <Picks label="Add link: related item" rows={linkCandidates(data, node.id)} run={(other) => actions.linkRelated(node.id, other.id)} />
          {node.kind !== 'item' && <Picks label="Make a level lower, in" rows={levelDestinations(data, node)} run={(into) => actions.demote(node, into.id)} />}
          <Plain label="Picker counts" value={{ areas: data.areas.length, topics: data.topics.length, items: data.items.length }} />
        </div>
      )}
    </Ready>
  );
}
