import { useState, type ReactNode } from 'react';
import { RHYTHMS, useDetailView, useNavigation, useOverlay } from '../index.js';
import { LevelChangeBlock, PickerBlock } from './more.js';
import { Act, ChoiceAct, Plain, Ready, Row, TextAct, rowFacts } from './parts.js';
import { HistoryEntries } from './screens.js';

/** The item open beside the screen: everything about one node, and everything that can be done to it. */
export function DetailPanel({ nodeId }: { readonly nodeId: string }): ReactNode {
  const view = useDetailView(nodeId);
  const { select } = useNavigation();
  const ref = useOverlay<HTMLElement>(true, { onClose: () => select(null), keepFocus: true });
  const [mergeInto, setMergeInto] = useState('');
  return (
    <aside ref={ref} tabIndex={-1} aria-label="Item" data-testid="detail">
      <Act label="Close" run={() => select(null)} />
      <Ready view={view}>
        {(data, actions) => {
          const { row } = data;
          return (
            <>
              <h2>{row.title}</h2>
              <p>
                {row.address.map((part) => part.title).join(' › ')} <small>[{rowFacts(row)}]</small>
              </p>
              {data.redirectedFrom !== null && <p>This is what the item asked for was merged into.</p>}
              {data.body !== null && <p>{data.body}</p>}
              <TextAct label="Rename" initial={row.title} keep run={(title) => actions.rename(row.id, title)} />
              <TextAct label="Set text" initial={data.body ?? ''} keep run={(body) => actions.edit({ nodeId: row.id, body: body === '' ? null : body })} />
              {row.doable && <Act label={row.done ? 'Reopen' : 'Finish'} run={() => actions.toggleDone(row)} />}
              {row.done && <Act label="Do it again" run={() => actions.doAgain(row.id)} />}
              <p data-testid="detail-state">
                State: {data.stateLabel}. Agents: {data.privacy.label}
              </p>
              <Act label={data.privacy.agentsCanRead ? 'Make private' : 'Let agents read'} disabled={!data.privacy.canChange} run={() => actions.setPrivate(row.id, data.privacy.agentsCanRead)} />
              {data.waiting.canMark && <TextAct label="Waiting on" placeholder="who or what" run={(on) => actions.setWaiting(row.id, on === '' ? undefined : on)} />}
              {data.waiting.isWaiting && <Act label="Clear waiting" run={() => actions.clearWaiting(row.id)} />}
              <TextAct label="Edit details: notes" initial={data.editable.notes} keep run={(notes) => actions.editDetails({ nodeId: row.id, notes })} />
              {data.editable.fields.map((field) => (
                <TextAct key={field.name} label={`Edit details: ${field.label}`} initial={field.text} keep run={(text) => actions.editDetails({ nodeId: row.id, fields: { [field.name]: text === '' ? null : text } })} />
              ))}
              {data.routine !== null && (
                <fieldset>
                  <legend>
                    Routine: {data.routine.rhythm.label}. Last done: {data.routine.lastDone?.day.label ?? 'never'}
                    {data.routine.doneToday ? ' (done today)' : ''}
                  </legend>
                  {RHYTHMS.map((rhythm) => (
                    <Act key={rhythm} label={`Rhythm: ${rhythm}`} run={() => actions.setRhythm(row.id, rhythm)} />
                  ))}
                  <Act label="Done today" disabled={data.routine.doneToday} run={() => actions.logRoutine(row.id)} />
                  <TextAct label="Last done on" placeholder="YYYY-MM-DD" run={(date) => actions.logRoutine(row.id, date)} />
                </fieldset>
              )}
              {data.routineOffer !== null && (
                <p>
                  Done again {data.routineOffer.times} times. <Act label="Make routine" run={() => actions.makeRoutine(row.id)} /> <Act label="Keep as task" run={() => actions.keepAsTask(row.id)} />
                </p>
              )}
              <Plain label="Fields, scheduling, erase, archived through" value={{ fields: data.fields, scheduling: data.scheduling, erase: data.erase, archivedThrough: data.archivedThrough, canDoNext: data.canDoNext }} testId="detail-more" />
              <LevelChangeBlock nodeId={row.id} />
              <PickerBlock node={row} actions={actions} />
              {row.doable && !row.done && (row.flags.onDoNext ? <Act label="Off Do next" run={() => actions.removeFromDoNext(row.id)} /> : <Act label="To Do next" run={() => actions.addToDoNext(row.id)} />)}
              {row.flags.archivedItself || row.flags.trashed ? <Act label="Restore" run={() => actions.restore(row.id)} /> : <Act label="Archive" run={() => actions.archive(row.id)} />}
              <Act label="Trash" run={() => actions.trash(row.id)} />
              <Act label="Promote" run={() => actions.promote(row)} />
              <Act label="Demote" run={() => actions.demote(row)} />
              {row.kind === 'topic' && <Act label={row.isProject ? 'Not a project' : 'Make a project'} run={() => actions.setProject(row.id, !row.isProject)} />}
              {data.typeChoices.length > 0 && <ChoiceAct label="Change type" choices={data.typeChoices.map((type) => ({ value: type, label: type }))} run={(type) => actions.changeType(row.id, type)} />}

              {data.windowChoices.length > 0 && (
                <fieldset>
                  <legend>When will you get to it? {row.window === null ? 'No window.' : row.window.label}</legend>
                  {data.windowChoices.map((choice) => (
                    <Act key={choice.key} label={choice.current ? `${choice.label} (now)` : choice.label} run={() => actions.setWindow(row.id, choice.window)} />
                  ))}
                  <TextAct label="Or a single date" placeholder="YYYY-MM-DD" initial={data.scheduling?.singleDate ?? ''} run={(date) => actions.setSingleDate(row.id, date)} />
                  <Act label="No window" run={() => actions.clearWindow(row.id)} />
                </fieldset>
              )}
              <TextAct label="Deadline" placeholder="YYYY-MM-DD, or empty for none" initial={row.deadline?.date ?? ''} keep run={(date) => actions.setDeadline(row.id, date === '' ? null : date)} />
              {data.anchor !== null && <p>Counts back from: {data.anchor.addressLabel}</p>}


              {data.children.length > 0 && (
                <>
                  <h3>Inside it</h3>
                  <ul>
                    {data.children.map((child) => (
                      <Row key={child.id} row={child} />
                    ))}
                  </ul>
                </>
              )}

              <h3>Links</h3>
              <ul>
                {data.links.outgoing.map((link) => (
                  <li key={link.id}>
                    to {link.kind}: {link.text} <small>[{link.open.kind}]</small> <Act label="Remove link" run={() => actions.unlink(link.id)} />
                  </li>
                ))}
                {data.links.incoming.map((link) => (
                  <li key={link.id}>from: {link.node?.addressLabel ?? link.ref}</li>
                ))}
              </ul>
              <TextAct label="Add a web link" placeholder="https://…" run={(url) => actions.addUrl(row.id, url)} />
              <TextAct label="Add a folder" placeholder="/absolute/path" run={(path) => actions.addFolder(row.id, path)} />
              <TextAct label="Related to (node id)" run={(other) => actions.linkRelated(row.id, other)} />

              <h3>On lists</h3>
              <ul>
                {data.lists.map((list) => (
                  <li key={list.id}>
                    {list.title}
                    {list.note === null ? '' : `: ${list.note}`}
                  </li>
                ))}
              </ul>

              {data.routineLog.length > 0 && <p>Done: {data.routineLog.map((entry) => entry.label).join(', ')}</p>}
              {data.attachments.length > 0 && <p>{data.attachments.length} attachments</p>}

              <h3>Thoughts it came from</h3>
              <p>
                Came back {data.cameBack.times} times{data.cameBack.since === null ? '' : ` since ${data.cameBack.since.day.label}`}.
              </p>
              <ul>
                {data.thoughts.map((thought) => (
                  <li key={thought.id}>
                    <q>{thought.text}</q> <small>{thought.capturedAt.label}</small> <Act label="Back to the Inbox" run={() => actions.thought.returnToInbox(thought.id)} />
                    {!thought.scrubbed && <TextAct label="Edit wording" initial={thought.text} keep run={(text) => actions.thought.edit(thought.id, text)} />}
                  </li>
                ))}
              </ul>

              <form
                onSubmit={(event) => {
                  event.preventDefault();
                }}
              >
                <label>
                  Merge into (node id) <input value={mergeInto} onChange={(event) => setMergeInto(event.target.value)} />
                </label>
                <Act label="Merge" disabled={mergeInto === ''} run={() => actions.merge(row.id, mergeInto)} />
              </form>
              <TextAct label="Move to (topic or area id)" run={(parent) => actions.move(row.id, parent)} />

              <h3>History</h3>
              <HistoryEntries entries={data.history} />
            </>
          );
        }}
      </Ready>
    </aside>
  );
}
