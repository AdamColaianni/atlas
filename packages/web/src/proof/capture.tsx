import { useState, type ReactNode } from 'react';
import { CommandScope, ITEM_TYPES, useCapture, useCaptureCommands, useCommand, useOverlay } from '../index.js';
import type { ItemType } from '@atlas/core/browser';
import { Act, Plain, TextAct } from './parts.js';

/** The capture dialog: the text, what it may repeat, and the answers. */
function CaptureBody(): ReactNode {
  const view = useCapture();
  const [topicId, setTopicId] = useState('');
  const [itemType, setItemType] = useState<ItemType | ''>('');
  const data = view.data;
  useCaptureCommands();
  useCommand('capture.place', () => {
    if (data?.canAnswer !== true || topicId === '') return false;
    void view.actions.placeNew({ kind: 'item', topicId, ...(itemType !== '' ? { itemType } : {}) });
    return true;
  });
  if (data === null) return <p>Loading…</p>;
  const { actions } = view;

  if (data.again !== null) {
    return (
      <>
        <p>You finished "{data.again.row.title}". Do it again?</p>
        <Act label="Do it again" run={() => actions.doAgain()} />
        <Act label="No" run={() => actions.declineAgain()} />
      </>
    );
  }
  return (
    <>
      <label>
        Thought{' '}
        <textarea data-testid="capture-text" value={data.text} readOnly={data.thought !== null} onChange={(event) => actions.setText(event.target.value)} />
      </label>
      {data.refusal !== null && (
        <p role="alert">
          {data.uncertain ? 'This may have been saved' : 'Refused'} ({data.refusal.code}): {data.refusal.message}
        </p>
      )}
      <h3>It may be{data.matching ? ' (looking…)' : ''}</h3>
      <ul data-testid="capture-matches">
        {data.matches.map((match) => (
          <li key={match.row.id}>
            {match.row.addressLabel} <small>[{match.reasonLabel}{match.done ? ' · finished' : ''}{match.archived ? ' · archived' : ''}]</small>
            <Act label="Same" disabled={!data.canAnswer} run={() => actions.same(match.row.id)} />
            {data.highlighted?.row.id === match.row.id ? ' (highlighted) ' : ' '}
            {match.done && <Act label="Do it again" disabled={!data.canAnswer} run={() => actions.again(match.row.id)} />}
            <Act label="Add to notes" disabled={!data.canAnswer} run={() => actions.partOf(match.row.id)} />
            <Act label="Link as new" disabled={!data.canAnswer} run={() => actions.related(match.row.id)} />
          </li>
        ))}
      </ul>
      <fieldset>
        <legend>New</legend>
        <label>
          Topic{' '}
          <select data-testid="capture-topic" value={topicId} onChange={(event) => setTopicId(event.target.value)}>
            <option value="">…</option>
            {data.places.map((area) => (
              <optgroup key={area.id} label={area.title}>
                {area.topics.map((topic) => (
                  <option key={topic.id} value={topic.id}>
                    {topic.title}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label>
          Type{' '}
          <select value={itemType} onChange={(event) => setItemType(event.target.value as ItemType | '')}>
            <option value="">the topic's own</option>
            {ITEM_TYPES.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </select>
        </label>
        <Act
          label="New item here"
          disabled={!data.canAnswer || topicId === ''}
          run={() => actions.placeNew({ kind: 'item', topicId, ...(itemType !== '' ? { itemType } : {}) })}
        />
        {data.places.map((area) => (
          <Act key={area.id} label={`New topic in ${area.title}`} disabled={!data.canAnswer} run={() => actions.placeNew({ kind: 'topic', areaId: area.id })} />
        ))}
      </fieldset>
      <Act label="Highlight next match (Ctrl+j)" run={() => actions.highlightNext()} />
      <Act label="Highlight match before (Ctrl+k)" run={() => actions.highlightPrevious()} />
      <TextAct label="New area (role, current)" placeholder="Name" run={(title) => actions.newArea({ title, state: 'current', kind: 'role' })} />
      {data.places.map((area) => (
        <TextAct key={area.id} label={`New topic in ${area.title}`} placeholder="Name" run={(title) => actions.newTopic(area.id, title)} />
      ))}
      <Plain label="New area form" value={data.newArea} />
      <Act label="Later (Inbox)" disabled={!data.canAnswer && data.thought === null} run={() => actions.later()} />
      <Act label="Close (keeps what is typed)" run={() => actions.cancel()} />
      {data.draft !== '' && <Act label="Discard what is typed" run={() => actions.discard()} />}
    </>
  );
}

export function CaptureDialog(): ReactNode {
  const view = useCapture();
  const open = view.data?.open === true;
  const ref = useOverlay<HTMLDivElement>(open, { onClose: () => view.actions.cancel(), modal: true });
  if (!open) return null;
  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label="Capture" tabIndex={-1} data-testid="capture">
      <CommandScope>
        <CaptureBody />
      </CommandScope>
    </div>
  );
}
