import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type Ref } from 'react';
import {
  choosePlace,
  useCapture,
  useCaptureCommands,
  useCommand,
  type CaptureData,
  type CaptureActions,
  type PlaceArea,
  type PlaceChoice,
} from '../index.js';
import { Button, RowMarks } from '../ui/controls.js';
import { Problem, ReadStatus, Toast } from '../ui/feedback.js';
import { Icon } from '../ui/icons.js';
import { Dialog, Editor } from '../ui/overlay.js';
import { ServerNote } from './NodeDetails.js';

type BodyProps = { data: CaptureData; actions: CaptureActions };
export function NewPlace({
  data,
  actions,
  parent,
  close,
  created,
}: {
  data: Pick<CaptureData, 'newArea'>;
  actions: Pick<CaptureActions, 'newArea'> & Partial<Pick<CaptureActions, 'newTopic'>>;
  parent?: Pick<PlaceArea, 'id' | 'title'>;
  close: () => void;
  created: (id: string) => void;
}) {
  const { kinds, states } = data.newArea;
  const [kind, setKind] = useState(kinds[0]);
  const [state, setState] = useState(states[0]);
  const noun = parent ? 'topic' : 'area';
  return (
    <Editor
      title={'New ' + noun}
      submit={'Create ' + noun}
      close={close}
      save={async (values) => {
        const title = String(values.get('title')).trim();
        if (!state || !kind) return null;
        if (parent && !actions.newTopic) return null;
        const result =
          parent && actions.newTopic ? await actions.newTopic(parent.id, title) : await actions.newArea({ title, kind: kind.kind, state });
        if (result.ok && result.value) created(result.value.id);
        return result;
      }}
    >
      {parent && <p>In {parent.title}</p>}
      <label>
        Name
        <input name="title" className="control" required />
      </label>
      {!parent && (
        <>
          <div className="period-dates">
            <label>
              State
              <select name="state" value={state} onChange={(e) => setState(states.find((s) => s === e.target.value))}>
                {states.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
            <label>
              Kind
              <select name="kind" value={kind?.kind} onChange={(e) => setKind(kinds.find((k) => k.kind === e.target.value))}>
                {kinds.map((k) => (
                  <option key={k.kind}>{k.kind}</option>
                ))}
              </select>
            </label>
          </div>
          <p className="impact">{kind?.preview}</p>
        </>
      )}
    </Editor>
  );
}

function Choices({ data, actions, answer }: BodyProps & { answer: Ref<HTMLButtonElement> }) {
  const { matchesRead, placesRead, againRead } = data;
  const [choice, choose] = useState<PlaceChoice>({});
  const [creating, setCreating] = useState<'topic' | 'area' | null>(null);
  /** "+ New…" reached with the arrow keys: shown in the field, and opened with Enter. */
  const [offered, setOffered] = useState<'topic' | 'area' | null>(null);
  const { area, topic, itemType } = choosePlace(data, choice);
  const canPlace = data.canAnswer && !!topic && !!itemType && !creating && !offered;
  const place = () => {
    if (canPlace) void actions.placeNew({ kind: 'item', topicId: topic.id, itemType });
  };
  const create = (kind: 'topic' | 'area') => {
    setOffered(null);
    setCreating(kind);
  };
  // A closed list changes at every arrow press, so passing over "+ New…" is not choosing it. A change made while such a
  // key is down is a step through the list; one made with the pointer, or with Enter in the open list, is a choice.
  const stepping = useRef(false);
  const list = (kind: 'topic' | 'area', pick: (id: string) => void) => ({
    onKeyDown: (e: KeyboardEvent) => {
      stepping.current = e.key !== 'Enter' && e.key !== ' ';
      if (e.key === 'Enter' && offered === kind) {
        e.preventDefault();
        create(kind);
      }
    },
    onKeyUp: () => {
      stepping.current = false;
    },
    onBlur: () => {
      stepping.current = false;
    },
    onChange: (e: ChangeEvent<HTMLSelectElement>) => {
      if (e.target.value !== '+') {
        setOffered(null);
        pick(e.target.value);
      } else if (stepping.current) setOffered(kind);
      else create(kind);
    },
  });
  useCaptureCommands();
  useCommand('capture.place', place, canPlace);
  const highlight = useRef<HTMLElement>(null);
  const field = useRef<HTMLDivElement>(null);
  const previous = useRef<string | null>(null);
  const highlighted = data.highlighted?.row.id;
  useEffect(() => {
    if (data.matching || !highlighted || highlighted === previous.current) return;
    const active = document.activeElement;
    if (active === field.current || active?.closest('.cand:not(.highlight)') || active?.matches('.cand')) {
      highlight.current?.focus({ preventScroll: true });
      highlight.current?.scrollIntoView?.({ block: 'nearest' });
    }
    previous.current = highlighted;
  }, [highlighted, data.matching]);
  const problem = data.refusal && <Problem failure={{ error: data.refusal, uncertain: data.uncertain }} />;
  if (!data.again && againRead.status !== 'idle')
    return (
      <>
        <ReadStatus view={againRead} label="finished item" />
        <Button ref={answer} onClick={actions.declineAgain}>
          Cancel
        </Button>
      </>
    );
  if (data.again)
    return (
      <>
        <p className="note">You finished “{data.again.row.title}”.</p>
        {problem}
        <div className="btns">
          <Button ref={answer} className="pri" disabled={data.busy} onClick={() => actions.doAgain()}>
            Do it again
          </Button>
          <Button onClick={actions.declineAgain}>No</Button>
        </div>
      </>
    );
  return (
    <>
      <div className="th" ref={field} tabIndex={-1}>
        <Icon name="pen" />
        <span>
          {data.text}
          {data.thought && <ServerNote thought={data.thought} />}
        </span>
      </div>
      {matchesRead.error ? (
        <ReadStatus view={matchesRead} label="matches" />
      ) : data.matching ? (
        <p className="note" role="status">
          Looking for matches…
        </p>
      ) : (
        <p className="note">
          {data.matches.length
            ? 'Same counts a repeat. Part of it adds your words to the item’s notes. Related keeps a separate item.'
            : 'No matching items found.'}
        </p>
      )}
      {data.matches.map(({ row, reasonLabel, done, doneAt, archived }) => {
        const selected = highlighted === row.id;
        const button = (label: string, run: (id: string) => Promise<unknown>, primary = false) => (
          <Button
            className={primary ? 'pri' : ''}
            disabled={!data.canAnswer || data.matching}
            data-again={label === 'Do it again' ? '' : undefined}
            onClick={() => void run(row.id)}
          >
            {label}
          </Button>
        );
        return (
          <section
            className={'cand' + (selected ? ' highlight' : '')}
            key={row.id}
            tabIndex={-1}
            aria-label={row.title}
            ref={selected ? highlight : undefined}
            onFocus={() => {
              if (!selected) actions.highlight(row.id);
            }}
          >
            <div className="meta">
              <span className="why">{reasonLabel}</span>
              {done && 'Finished ' + (doneAt?.day.label ?? '')}
              {archived && 'Archived'} {row.window?.label}
              {row.repeatCount > 0 && ' · repeated ×' + row.repeatCount}
            </div>
            <div>
              <b>
                <RowMarks row={row} />
                {row.title}
              </b>
              <p className="note">{row.homeLabel}</p>
            </div>
            <div className="btns">
              {done && button('Do it again', actions.again, true)}
              {button('Same', actions.same, !done)}
              {button('Part of it', actions.partOf)}
              {button('Related', actions.related)}
            </div>
            {data.answered === row.id && problem}
          </section>
        );
      })}
      <div className="place">
        <b>{data.matches.length ? 'Something different?' : 'Choose a home'}</b>
        <ReadStatus view={placesRead} label="areas and topics" />
        <div className="rowf">
          <label>
            Area
            <select
              value={offered === 'area' ? '+' : (area?.id ?? '')}
              {...list('area', (areaId) => choose({ areaId, itemType: choice.itemType }))}
            >
              {!area && (
                <option disabled value="">
                  Choose an area
                </option>
              )}
              {data.places.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.title}
                </option>
              ))}
              <option value="+">+ New area…</option>
            </select>
          </label>
          <label>
            Topic
            <select
              value={offered === 'topic' ? '+' : (topic?.id ?? '')}
              disabled={!area}
              {...list('topic', (topicId) => choose({ ...choice, topicId }))}
            >
              {!topic && (
                <option disabled value="">
                  Choose a topic
                </option>
              )}
              {area?.topics.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
              <option value="+">+ New topic…</option>
            </select>
          </label>
          <label>
            Type
            <select
              value={itemType ?? ''}
              onChange={(e) => choose({ ...choice, itemType: data.typeChoices.find((t) => t === e.target.value) })}
            >
              {data.typeChoices.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
          </label>
        </div>
        {!data.matches.some((m) => m.row.id === data.answered) && problem}
        <div className="btns">
          <Button className="pri" disabled={!canPlace} onClick={place}>
            Place as new
          </Button>
          <Button
            disabled={!data.canAnswer}
            onClick={() => void actions.later()}
          >
            Decide later in Inbox
          </Button>
          <Button data-cancel="" onClick={actions.cancel}>
            Cancel
          </Button>
        </div>
      </div>
      {creating && (
        <NewPlace
          data={data}
          actions={actions}
          parent={creating === 'topic' ? (area ?? undefined) : undefined}
          close={() => setCreating(null)}
          created={(id) => choose(creating === 'area' ? { areaId: id, itemType: choice.itemType } : { ...choice, areaId: area?.id, topicId: id })}
        />
      )}
    </>
  );
}

/** `placed`: opens the item a thought went to beside the current screen. Capture itself goes nowhere. */
export function Capture({ placed }: { placed?: (id: string) => void }) {
  const view = useCapture();
  const { data, actions } = view;
  const answer = useRef<HTMLButtonElement>(null);
  const notice = data?.placed ?? null;
  useEffect(() => {
    if (notice?.openId) placed?.(notice.openId);
    // Once for each answer.
  }, [notice]);
  return (
    <>
      <Toast notice={notice} />
      {/* Open an Inbox thought with its words and note together, before showing any controls below them. */}
      {data?.open && (data.text !== '' || data.againRead.status !== 'idle') && (
        <Dialog
          withClose
          title={data.againRead.status !== 'idle' ? 'Do it again?' : data.matches.length ? 'Is this the same thing?' : 'New thought'}
          close={actions.cancel}
          initial={() => answer.current ?? document.querySelector<HTMLElement>('.cand.highlight') ?? document.querySelector<HTMLElement>('.th')}
        >
          <ReadStatus view={view} label="capture" />
          <Choices data={data} actions={actions} answer={answer} />
        </Dialog>
      )}
    </>
  );
}
