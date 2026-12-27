import { useRef, useState } from 'react';
import {
  filterPicks,
  formKey,
  useFormDraft,
  isRhythm,
  RHYTHMS,
  RHYTHM_LABELS,
  linkAddressProblem,
  linkCandidates,
  mergeCandidates,
  moveTargets,
  periodFormProblem,
  useFrame,
  useNavigation,
  useNodePicker,
  usePeriodActions,
  useScrubView,
  type PeriodCard,
  type DetailActions,
  type DetailData,
  type ThoughtCard,
  type ScrubPlace,
} from '../index.js';
import { Button, DateField, Empty, RowMarks, typeLabel } from '../ui/controls.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Dialog, Editor, UNCHANGED } from '../ui/overlay.js';
import { MoveWarning } from './Picks.js';
import { ServerNote } from './NodeDetails.js';

export type ItemProps = { data: DetailData; actions: DetailActions };
type Props = ItemProps & { close: () => void };
export type EditKind = 'edit' | 'wait' | 'period' | 'move' | 'merge' | 'link' | 'erase' | ThoughtCard;

export function PeriodEditor({ close, data, period: current }: { close: () => void; data?: DetailData; period?: PeriodCard }) {
  // The dates as they were when it opened: what was left alone is not sent, whatever became of it since.
  const [period] = useState(current);
  const archive = useAction();
  const { createAndSelect, create, edit, archive: archivePeriod } = usePeriodActions();
  const frame = useFrame();
  const [problem, setProblem] = useState('');
  return (
    <Editor
      draftKey={period ? formKey.editPeriod(period.id) : data ? formKey.periodFor(data.row.id) : formKey.period}
      saved={current && { title: current.title, start: current.start.date, end: current.end.date }}
      title={period ? 'Edit period' : 'New period'}
      close={close}
      disabled={!frame.data || archive.busy}
      footer={
        period &&
        !period.archived && (
          <div className="archive">
            <button type="button" disabled={archive.busy} onClick={() => archive.run(() => archivePeriod(period.id), close)}>
              Archive period
            </button>
            <p className="note">Removes it from window choices. Its list and timeline history stay.</p>
            {archive.problem}
          </div>
        )
      }
      submit={period ? 'Save changes' : data ? 'Create and select' : 'Create period'}
      save={async (values, changed, options) => {
        const form = { title: String(values.get('title')), startDate: String(values.get('start')), endDate: String(values.get('end')) };
        if (!frame.data) return null;
        const issue = periodFormProblem(form, frame.data.today.date, !!data);
        setProblem(issue?.message ?? '');
        if (issue) return null;
        if (data) return createAndSelect(data.row.id, form, options);
        if (!period) return create(form, options);
        return Object.keys(changed).length ? edit(period.id, { title: changed.title, startDate: changed.start, endDate: changed.end }) : UNCHANGED;
      }}
    >
      <ReadStatus view={frame} label="today’s date" />
      {data && <p>Schedule “{data.row.title}” for this period.</p>}
      <label>
        Name
        <input className="control" required defaultValue={period?.title} name="title" />
      </label>
      <div className="period-dates">
        <label>
          Start date
          <DateField required defaultValue={period?.start.date} name="start" />
        </label>
        <label>
          End date
          <DateField required defaultValue={period?.end.date} name="end" />
        </label>
      </div>
      {current && <p className="impact">{current.moveNote}</p>}

      {problem && (
        <p className="notice" role="status">
          {problem}
        </p>
      )}
    </Editor>
  );
}

function Picker({ data, actions, close, kind }: Props & { kind: 'move' | 'merge' | 'link' }) {
  const { row } = data;
  const { select, navigate } = useNavigation();
  const topic = row.kind === 'topic';
  const [query, setQuery] = useState('');
  const draftKey = kind === 'link' ? formKey.link(row.id) : undefined;
  const { values } = useFormDraft(draftKey ?? '');
  const [target, setTarget] = useState(values.target ?? '');
  const [tab, setTab] = useState<'Related item' | 'URL' | 'Folder'>(
    values.tab === 'URL' || values.tab === 'Folder' ? values.tab : 'Related item',
  );
  const [typed, setTyped] = useState({ URL: values.URL ?? '', Folder: values.Folder ?? '' });
  const [problem, setProblem] = useState<string | null>(null);
  const picking = tab === 'Related item';
  const view = useNodePicker(picking);
  const choices = !view.data
    ? []
    : kind === 'move'
      ? moveTargets(view.data, [row])
      : kind === 'merge'
        ? mergeCandidates(view.data, row)
        : linkCandidates(view.data, row.id);
  const visible = filterPicks(choices, query);
  const title = { move: topic ? 'Move to another area' : 'Move to a topic', merge: 'Merge “' + row.title + '” into…', link: 'Add link' }[kind];
  return (
    <Editor
      title={title}
      draftKey={draftKey}
      fields={{ before: { tab: 'Related item', target: '', address: '' }, now: { tab, target, ...typed, address: '' } }}
      close={close}
      unsaved={!!(typed.URL || typed.Folder)}
      submit={{ move: 'Move', merge: 'Merge into selected item', link: 'Add link' }[kind]}
      disabled={picking && !visible.some((item) => item.id === target)}
      done={() => {
        close();
        if (kind === 'merge') select(target);
        if (kind === 'move' && topic) navigate({ name: 'area', areaId: target }, { selected: row.id });
      }}
      save={async (_, __, options) => {
        if (kind === 'move') return actions.move(row.id, target);
        if (kind === 'merge') return actions.merge(row.id, target);
        if (picking) return actions.linkRelated(row.id, target);
        const address = typed[tab].trim();
        const issue = linkAddressProblem(tab === 'URL' ? 'url' : 'folder', address);
        setProblem(issue);
        if (issue) return null;
        return tab === 'URL' ? actions.addUrl(row.id, address, undefined, options) : actions.addFolder(row.id, address, undefined, options);
      }}
    >
      {kind === 'move' && <p>{row.title}</p>}
      {kind === 'merge' && (
        <p>The selected item keeps its name and location. Both sets of thoughts, repeat counts, list entries and notes come together there.</p>
      )}
      {kind === 'link' && (
        <div className="btns">
          {(['Related item', 'URL', 'Folder'] as const).map((t) => (
            <Button
              key={t}
              aria-pressed={tab === t}
              onClick={() => {
                setTab(t);
                setProblem(null);
              }}
            >
              {t}
            </Button>
          ))}
        </div>
      )}
      {picking ? (
        <>
          <input
            type="search"
            data-filter=""
            className="control"
            placeholder="Filter by name or address"
            aria-label="Filter by name or address"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <ReadStatus view={view} label="places" />
          {view.data && (
            <div className="group choices">
              {visible.map((item) => (
                <label key={item.id} className="choice">
                  <input id={'destination-' + item.id} type="radio" name="target" value={item.id} checked={target === item.id} onChange={() => setTarget(item.id)} />
                  <span>
                    <RowMarks row={item.row} />
                    {item.title}
                    <span className="meta">
                      {item.kindLabel} · {item.address}
                    </span>
                    <MoveWarning destination={item} />
                  </span>
                </label>
              ))}
              {!visible.length && <Empty>No matches.</Empty>}
            </div>
          )}
        </>
      ) : (
        <label key={tab}>
          {tab === 'URL' ? 'URL' : 'Absolute folder path'}
          <input
            name="address"
            required
            className="control"
            type={tab === 'URL' ? 'url' : 'text'}
            value={typed[tab]}
            onChange={(e) => setTyped({ ...typed, [tab]: e.target.value })}
          />
        </label>
      )}
      {problem && (
        <p className="notice" role="status">
          {problem}
        </p>
      )}
    </Editor>
  );
}

export function Erase({ data, close }: { data: Pick<DetailData, 'erase'>; close: () => void }) {
  const [id, setId] = useState(data.erase.only);
  const cancel = useRef<HTMLButtonElement>(null);
  const view = useScrubView(id);
  const [also, setAlso] = useState<ScrubPlace['ref'][]>([]);
  const action = useAction();
  return (
    <Dialog title="Erase this thought’s text for good?" close={close} initial={() => cancel.current}>
      <div className="confirm">
        <p>
          If you captured a password or key by mistake, this replaces the entire thought and its text in history with a{' '}
          <span className="pill">scrubbed</span> mark. The time and author stay in history.
        </p>
        {!data.erase.only && (
          <>
            <b>Which original thought?</b>
            <div className="group" role="radiogroup" aria-label="Which original thought?">
              {data.erase.choices.map(({ thought, number }) => (
                <label className="choice" key={thought.id}>
                  <input
                    type="radio"
                    name="original"
                    checked={thought.id === id}
                    onChange={() => {
                      setId(thought.id);
                      setAlso([]);
                    }}
                  />
                  <span>
                    {thought.text}
                    <ServerNote thought={thought} />
                    <span className="meta">
                      Thought {number} · {thought.capturedAt.label}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </>
        )}
        {id && <ReadStatus view={view} label="matching text" />}
        {view.data && view.data.places.length > 0 && (
          <>
            <b>Erase matching text here too?</b>
            <div className="group">
              {view.data.places.map((place) => {
                const key = JSON.stringify(place.ref);
                const other = also.filter((ref) => JSON.stringify(ref) !== key);
                return (
                  <label key={key} className="choice">
                    <input
                      type="checkbox"
                      checked={other.length !== also.length}
                      onChange={(e) => setAlso(e.target.checked ? [...other, place.ref] : other)}
                    />
                    <span>
                      {place.label}
                      {place.maskedWhere && ' · ' + place.maskedWhere}
                      <span className="meta">
                        {place.held === 'history' ? 'History' : 'Current'} · {place.match === 'exact' ? 'Exact match' : 'Contains these words'}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          </>
        )}
        <b>This can’t be undone.</b>
        <p className="note">Older backups may still contain the text until they expire.</p>
        {action.problem}
        <div className="btns">
          <Button ref={cancel} onClick={close}>
            Cancel
          </Button>
          <Button
            className="pri action"
            disabled={action.busy || !view.data?.canErase || !!view.error || view.refreshing}
            onClick={() => id && action.run(() => view.actions.scrub(id, also), close)}
          >
            Erase permanently
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function EditDetails({ data, actions, close }: Props) {
  const { row } = data;
  // What it opened with. The fields keep showing this, and only what was changed from it is saved.
  const [editable] = useState(data.editable);
  const inputs = editable.fields.filter((f) => row.itemType !== 'date' || f.name !== 'date').map((f) => {
    const props = { id: 'field-' + row.id + '-' + f.name, name: 'field-' + f.name, className: 'control', defaultValue: f.text };
    return f.name === 'rhythm' ? (
      <label key={f.name}>
        Rhythm
        <select {...props}>
          {!isRhythm(f.text) && <option value={f.text}>{f.text}</option>}
          {RHYTHMS.map((value) => <option key={value} value={value}>{RHYTHM_LABELS[value]}</option>)}
        </select>
      </label>
    ) : (
      <label key={f.name}>
        {f.label}
        <input {...props} type={f.input} />
      </label>
    );
  });
  return (
    <Editor
      draftKey={row.kind === 'item' ? formKey.edit(row.id) : formKey.rename(row.id)}
      saved={{
        title: data.editable.title,
        notes: data.editable.notes,
        ...Object.fromEntries(data.editable.fields.map((field) => ['field-' + field.name, field.text])),
      }}
      title={'Edit ' + typeLabel(row.itemType ?? row.kind)}
      submit="Save changes"
      close={close}
      save={(_, { title, notes, ...rest }) => {
        const fields = Object.fromEntries(editable.fields.flatMap((f) => ('field-' + f.name in rest ? [[f.name, rest['field-' + f.name] || null]] : [])));
        return actions.editDetails({
          nodeId: row.id,
          ...(title !== undefined ? { title } : {}),
          ...(notes !== undefined ? { notes } : {}),
          ...(Object.keys(fields).length ? { fields } : {}),
        });
      }}
    >
      <label>
        Name
        <input name="title" required className="control" defaultValue={editable.title} />
      </label>
      {row.kind === 'item' && inputs}
      <label>
        Notes
        <textarea id={'notes-' + row.id} rows={3} name="notes" className="control" defaultValue={editable.notes} />
      </label>
      {row.kind !== 'item' && inputs}
    </Editor>
  );
}

export function ItemDialog(props: Props & { kind: EditKind }) {
  const { kind, close, data, actions } = props;
  const { row } = data;
  switch (kind) {
    case 'period':
      return <PeriodEditor {...props} />;
    case 'move':
    case 'merge':
    case 'link':
      return <Picker {...props} kind={kind} />;
    case 'erase':
      return <Erase {...props} />;
    case 'wait':
      return (
        <Editor draftKey={formKey.waiting(row.id)} title="Waiting on" submit="Mark waiting" close={close} save={(v) => actions.setWaiting(row.id, String(v.get('waiting')))}>
          <label>
            Person or event
            <input className="control" name="waiting" list="people" required />
          </label>
          <datalist id="people">
            {data.waiting.suggestions.map((name, index) => (
              <option key={index} value={name} />
            ))}
          </datalist>
          {/* Overdue warnings are not paused: a waiting thing past its deadline is overdue. */}
          <p className="note">Pauses slipped warnings. Dates stay in place.</p>
        </Editor>
      );
    case 'edit':
      return <EditDetails {...props} />;
    default:
      return (
        <Editor
          draftKey={formKey.words(kind.id)}
          saved={{ text: data.thoughts.find((thought) => thought.id === kind.id)?.text ?? kind.text }}
          title="Edit original thought"
          submit="Save wording"
          close={close}
          save={async (_, changed) => (changed.text === undefined ? UNCHANGED : actions.thought.edit(kind.id, changed.text))}
        >
          <label>
            Your words
            <textarea rows={3} name="text" className="control" required defaultValue={kind.text} />
          </label>
          <p className="note">Earlier wording stays in History.</p>
        </Editor>
      );
  }
}
