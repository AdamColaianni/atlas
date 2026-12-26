import { useState } from 'react';
import { entriesStillThere, listFormKey, useFormDraft, useNodePicker, listCandidates, useListForm, useNavigation, type ListDetail } from '../index.js';
import { Button, typeLabel } from '../ui/controls.js';
import { ReadStatus } from '../ui/feedback.js';
import { Editor, UNCHANGED } from '../ui/overlay.js';
import { Picks } from './Picks.js';
export function ListForm({
  close,
  done = close,
  selected,
  list,
  append = false,
}: {
  close: () => void;
  done?: () => void;
  selected?: readonly string[];
  list?: ListDetail;
  append?: boolean;
}) {
  const view = useListForm(),
    { actions, data } = view,
    { navigate } = useNavigation();
  const [opened] = useState(list);
  const draftKey = append ? undefined : listFormKey({ listId: list?.id, selected });
  const { values } = useFormDraft(draftKey ?? '');
  const [mode, set] = useState(values.mode ?? 'By hand'),
    [pin, setPin] = useState(values.pin ?? opened?.pinnedTo?.id ?? ''),
    [chosen, choose] = useState<string[]>(() => values.chosen?.split('\n').filter(Boolean) ?? []);
  const manual = mode === 'By hand',
    pick = append || (!list && !selected && manual);
  const picker = useNodePicker(pick),
    rules = data?.ruleChoices;
  const candidates = picker.data ? listCandidates(picker.data, list?.order ?? []) : null;
  const entries = pick ? entriesStillThere(chosen, candidates) : chosen;
  const choices =
    mode === 'Person'
      ? rules?.people.map((p) => ({ label: p.address, rule: p.rule }))
      : mode === 'Type'
        ? rules?.types.map((t) => ({ label: typeLabel(t.type, true), rule: t.rule }))
        : mode === 'State'
          ? rules?.states
          : mode === 'Period'
            ? rules?.periods.map((p) => ({ label: p.title, rule: p.rule }))
            : undefined;
  // A saved rule must keep its subject even when the choices change order.
  const rule = choices?.find((c) => JSON.stringify(c.rule) === chosen[0])?.rule;
  return (
    <Editor
      draftKey={draftKey}
      saved={list && { title: list.title, pin: list.pinnedTo?.id ?? '' }}
      fields={{
        restore: (name, value) => {
          if (name === 'pin') setPin(value);
        },
        display: (name, value) => name !== 'pin' ? value : !value ? 'Global'
          : data?.pinChoices.find((area) => area.id === value)?.title ?? (opened?.pinnedTo?.id === value ? opened.pinnedTo.title : null) ?? 'Unavailable area',
        before: { mode: 'By hand', pin: opened?.pinnedTo?.id ?? '', chosen: '', target: '', selection: selected?.join(',') ?? '' },
        now: { mode, pin, chosen: (entries ?? chosen).join('\n'), target: '', selection: selected?.join(',') ?? '' },
      }}
      title={append ? 'Add entries' : list ? 'List settings' : 'New list'}
      close={close}
      submit={append ? 'Add entries' : list ? 'Save changes' : 'Create list'}
      done={done}
      disabled={!data || !entries || (!manual && !rule) || (append && !entries.length)}
      save={async (v, changed, options) => {
        if (!entries) return null;
        if (append && list) return actions.addEntries(list.id, entries);
        const title = String(v.get('title')),
          areaId = String(v.get('pin') ?? '') || undefined;
        if (list) {
          if (changed.title === undefined && changed.pin === undefined) return UNCHANGED;
          return actions.changeList(list.id, {
            ...(changed.title === undefined ? {} : { title: changed.title }),
            ...(changed.pin === undefined ? {} : { areaId: changed.pin || null }),
          });
        }
        const result = selected
          ? await actions.makeList(title, selected, areaId, options)
          : rule
            ? await actions.createRule(title, rule, { areaId, ...options })
            : await actions.create(title, { areaId, nodeIds: entries, ...options });
        if (result.ok && result.value) navigate({ name: 'lists', listId: result.value.id });
        return result;
      }}
    >
      <ReadStatus view={view} label="list choices" />
      {!append && (
        <>
          <label>
            Name
            <input className="control" name="title" required defaultValue={opened?.title} />
          </label>
          <label>
            Location
            <select name="pin" value={pin} onChange={(e) => setPin(e.target.value)}>
              <option value="">Global</option>
              {list?.pinnedTo && !data?.pinChoices.some((a) => a.id === list.pinnedTo?.id) && (
                <option value={list.pinnedTo.id}>Pin to {list.pinnedTo.title ?? 'an area'}</option>
              )}
              {data?.pinChoices.map((a) => (
                <option key={a.id} value={a.id}>
                  Pin to {a.title}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {selected ? (
        <p>{selected.length} selected items</p>
      ) : (
        !list && (
          <>
            <p>Choose entries</p>
            <div className="btns">
              {['By hand', 'Person', 'Type', 'State', 'Period'].map((m) => (
                <Button
                  key={m}
                  aria-pressed={mode === m}
                  onClick={() => {
                    set(m);
                    choose([]);
                  }}
                >
                  {m}
                </Button>
              ))}
            </div>
          </>
        )
      )}
      {pick ? (
        <>
          <ReadStatus view={picker} label="entries" />
          <Picks multiple choices={candidates ?? []} chosen={entries ?? []} change={choose} />
        </>
      ) : (
        !manual && (
          <div className="group choices">
            {choices?.map((c, i) => (
              <label key={i} className="choice">
                <input name="target" type="radio" checked={chosen[0] === JSON.stringify(c.rule)} onChange={() => choose([JSON.stringify(c.rule)])} />
                {c.label}
              </label>
            ))}
          </div>
        )
      )}
    </Editor>
  );
}
