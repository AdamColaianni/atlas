import { useEffect, useRef, useState } from 'react';
import { shorthandProblem, useSettingsView, type SettingsActions, type SettingsData } from '../index.js';
import { Button, Card, Quiet, Switch } from '../ui/controls.js';
import { useDraft } from '../ui/draft.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Icon } from '../ui/icons.js';
import { Editor } from '../ui/overlay.js';
type FieldProps = { data: SettingsData; actions: SettingsActions };
/** Keep a pending edit only while typing. On refusal, show the value in use beside the reason. */
function Limit({ data, actions }: FieldProps) {
  const field = useDraft(String(data.doNextLimit)),
    action = useAction();
  const save = (text: string) => void action.run(async () => {
    const result = await actions.setDoNextLimit(text);
    if (!result.ok) field.restore();
    return result;
  });
  return (
    <>
      <div className="lineup">
        <div>
          <label htmlFor="limit">Do next limit</label>
          <div className="meta">Default 5</div>
        </div>
        <input
          className="control setting"
          type="number"
          min="1"
          max="50"
          id="limit"
          value={field.draft}
          readOnly={action.busy}
          onChange={(e) => {
            action.clear();
            field.type(e.target.value);
          }}
          onBlur={() => field.send(field.draft, save)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') field.send(field.draft, save, true);
            else if (e.key === 'Escape') {
              e.currentTarget.value = String(data.doNextLimit);
              field.restore();
              action.clear();
            }
          }}
        />
      </div>
      {action.problem}
    </>
  );
}
const zoneKey = (name: string) => name.toLowerCase().replaceAll('_', ' ');

function Zone({ data, actions }: FieldProps) {
  const saved = data.timeZone.value;
  const action = useAction();
  const [query, setQuery] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const active = useRef<HTMLLIElement>(null);
  const open = query !== null;
  const filter = zoneKey(query ?? '');
  const matches = open ? [...new Set([saved, 'UTC', ...data.timeZone.choices])].filter((zone) => zoneKey(zone).includes(filter)) : [];
  const current = matches[index];

  useEffect(() => {
    active.current?.scrollIntoView?.({ block: 'nearest' });
  }, [current, index]);

  function search(value: string) {
    setQuery(value);
    setIndex(0);
  }
  function choose(zone: string) {
    setQuery(null);
    if (zone !== saved) void action.run(() => actions.set('timezone', zone));
  }
  return (
    <>
      <div className="lineup">
        <label htmlFor="zone">Time zone</label>
        <div className="setting zone">
          <input
            id="zone"
            className="control"
            role="combobox"
            autoComplete="off"
            aria-autocomplete="list"
            aria-expanded={open}
            aria-controls={open ? 'zones' : undefined}
            aria-activedescendant={current ? 'zone-' + index : undefined}
            readOnly={action.busy}
            placeholder={saved}
            value={query ?? saved}
            onFocus={() => search('')}
            onClick={() => { if (!open && !action.busy) search(''); }}
            onChange={(e) => search(e.currentTarget.value)}
            onBlur={() => setQuery(null)}
            onKeyDown={(e) => {
              if (action.busy || e.nativeEvent.isComposing) return;
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                if (!open) search('');
                else if (matches.length) setIndex((index + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
              } else if (open && (e.key === 'Enter' || e.key === 'Escape')) {
                e.preventDefault();
                if (e.key === 'Escape') setQuery(null);
                else if (current) choose(current);
              }
            }}
          />
          {open && (
            <ul id="zones" role="listbox" aria-label="Time zones">
              {matches.map((zone, i) => (
                <li key={zone} id={'zone-' + i} role="option" aria-selected={i === index}
                  ref={i === index ? active : undefined}
                  onMouseDown={(e) => e.preventDefault()} onClick={() => choose(zone)}>
                  {zone}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {action.problem}
    </>
  );
}
/** The server this copy syncs with. Saves on Enter and on leaving the field, as the limit does. */
function Server({ data, actions }: FieldProps) {
  const saved = data.server.missing ? '' : data.server.address,
    field = useDraft(saved),
    action = useAction();
  const save = (text: string) => void action.run(async () => {
    const result = await actions.setServerAddress(text);
    if (!result.ok) field.restore();
    return result;
  });
  return (
    <>
      <label className="lineup">
        <span>Server address{data.server.missing && <span className="meta">Not available yet.</span>}</span>
        <input
          className="control setting"
          type="url"
          disabled={data.server.missing}
          value={field.draft}
          readOnly={action.busy}
          onChange={(e) => {
            action.clear();
            field.type(e.target.value);
          }}
          onBlur={() => field.send(field.draft, save)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') field.send(field.draft, save, true);
            else if (e.key === 'Escape') {
              field.restore();
              action.clear();
            }
          }}
        />
      </label>
      {action.problem}
    </>
  );
}
/** The desktop's agent tools: whether they run, and their local secret onto the clipboard. The host copies it; it is never in the page. */
function AgentTools({ data, actions }: FieldProps) {
  const action = useAction(),
    [copied, setCopied] = useState(false),
    tools = data.agentTools;
  return (
    <>
      <div className="lineup">
        <div>
          Agent tools
          <span className="meta">{tools.missing ? 'Not available yet.' : tools.label}</span>
        </div>
        <Button
          disabled={tools.missing || !tools.running || action.busy}
          onClick={() => {
            setCopied(false);
            void action.run(() => actions.copyLocalSecret(), () => setCopied(true));
          }}
        >
          <Icon name="copy" />
          {copied ? 'Copied' : 'Copy local secret'}
        </Button>
      </div>
      {action.problem}
    </>
  );
}
function ReplaceToken({ actions, close }: { actions: SettingsActions; close: () => void }) {
  const field = useRef<HTMLInputElement>(null);
  const [filled, setFilled] = useState(false);
  // Leave the secret out of the editor's form snapshots. Only the field holds the draft.
  return (
    <Editor
      title="Replace device token"
      submit="Replace token"
      unsaved={filled}
      save={() => actions.replaceDeviceToken(field.current!.value)}
      close={() => {
        if (!field.current) return;
        field.current.value = '';
        close();
      }}
    >
      <p>Use the new token for this device to reconnect.</p>
      <label htmlFor="newToken">New token</label>
      <input
        ref={field}
        className="control"
        type="password"
        id="newToken"
        autoComplete="off"
        required
        onChange={(e) => setFilled(e.currentTarget.value !== '')}
      />
    </Editor>
  );
}

type Shorthand = SettingsData['shorthand'][number];

function ShorthandTable({ data, actions, refreshing }: FieldProps & { refreshing: boolean }) {
  // Show the replacement in the same row through both writes and their final read.
  // Keep the original key so a refusal can return to the draft with its message.
  const [held, setHeld] = useState<{ entries: readonly Shorthand[]; original: Shorthand; replacement: Shorthand } | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!saving && !refreshing) setHeld(null);
  }, [saving, refreshing]);
  const change: SettingsActions['changeShorthand'] = async (entry, term, expansion) => {
    setHeld({ entries: data.shorthand, original: entry, replacement: { term: term.trim().toLowerCase(), expansion: expansion.trim().toLowerCase() } });
    setSaving(true);
    try {
      const result = await actions.changeShorthand(entry, term, expansion);
      if (!result.ok) setHeld(null);
      return result;
    } finally {
      setSaving(false);
    }
  };
  const pending = saving || refreshing ? held : null;
  const entries = pending?.entries ?? data.shorthand;
  const row = { entries, actions, change, saving: pending !== null };
  return (
    <Card className="shorthand-table" label="Shorthand" header="Shorthand">
      <ShorthandRow {...row} />
      {entries.map((entry) => (
        <ShorthandRow
          key={JSON.stringify([entry.term, entry.expansion])}
          entry={entry}
          replacement={entry === pending?.original ? pending.replacement : undefined}
          {...row}
        />
      ))}
    </Card>
  );
}

type ShorthandProps = {
  entry?: Shorthand;
  replacement?: Shorthand | undefined;
  entries: readonly Shorthand[];
  actions: SettingsActions;
  change: SettingsActions['changeShorthand'];
  saving: boolean;
};

function ShorthandRow({ entry, replacement, entries, actions, change, saving }: ShorthandProps) {
  const action = useAction();
  const [editing, setEditing] = useState(!entry);
  const [term, setTerm] = useState(entry?.term ?? '');
  const [expansion, setExpansion] = useState(entry?.expansion ?? '');
  const [problem, setProblem] = useState<string | null>(null);
  const shown = replacement ?? entry;
  const showEditor = editing && !replacement;
  // A term can have more than one expansion in an existing table.
  const id = entry ? 'shorthand-' + entry.term + ':' + encodeURIComponent(entry.expansion) : 'shorthand-new';
  function reset() {
    setEditing(!entry);
    setTerm(entry?.term ?? '');
    setExpansion(entry?.expansion ?? '');
    setProblem(null);
    action.clear();
  }
  return (
    <form
      className="lineup shorthand"
      aria-label={shown ? shown.term + ' · ' + shown.expansion : 'New shorthand'}
      onChange={() => {
        action.clear();
        setProblem(null);
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (!editing || saving || action.busy) return;
        const message = shorthandProblem(term, expansion, entries, entry);
        if (message) return setProblem(message);
        void action.run(
          () => (entry ? change(entry, term, expansion) : actions.addShorthand(term, expansion)),
          reset,
        );
      }}
    >
      {shown && (
        <>
          <b className="short-word" aria-hidden={showEditor}>{shown.term}</b>
          <span className="expansion" aria-hidden={showEditor}>{shown.expansion}</span>
        </>
      )}
      {showEditor ? (
        <>
          <label className="short-word">
            {!entry && <span>Short word</span>}
            <input
              id={id + '-term'}
              className="control"
              aria-label="Short word"
              aria-describedby={id + '-problem'}
              autoFocus={!!entry}
              value={term}
              readOnly={action.busy}
              onChange={(e) => setTerm(e.target.value)}
            />
          </label>
          <label className="expansion">
            {!entry && <span>What it stands for</span>}
            <input
              id={id + '-expansion'}
              className="control"
              aria-label="What it stands for"
              aria-describedby={id + '-problem'}
              value={expansion}
              readOnly={action.busy}
              onChange={(e) => setExpansion(e.target.value)}
            />
          </label>
          <div className="actions">
            {entry && <Quiet id={id + '-cancel'} disabled={action.busy} onClick={reset}>Cancel</Quiet>}
            <Button id={id + (entry ? '-save' : '-add')} type="submit" className="pri" disabled={saving || action.busy}>
              {entry ? 'Save' : 'Add'}
            </Button>
          </div>
        </>
      ) : entry && (
        <div className="actions">
          <Button id={id + '-change'} disabled={saving || action.busy} onClick={() => setEditing(true)}>Change</Button>
          <Quiet id={id + '-delete'} disabled={saving || action.busy} onClick={() => action.run(() => actions.removeShorthand(entry.term, entry.expansion))}>
            Delete
          </Quiet>
        </div>
      )}
      <div id={id + '-problem'} className="shorthand-problem" aria-live="polite">
        {action.problem ?? problem}
      </div>
    </form>
  );
}

export default function Settings({ phone }: { phone: boolean }) {
  const view = useSettingsView(),
    { data, actions } = view,
    timeline = useAction();
  const [replacing, setReplacing] = useState(false);
  const hint = <span className="meta">Not available yet.</span>;
  return (
    <div className="book spread">
      <h1>Settings</h1>
      <ReadStatus view={view} label="settings" />
      {data && (
        <div className="pages">
          <div>
            <Card
              label="Connection"
              header={
                <>
                  <Icon name="link" />
                  Connection
                  <span className="n status">
                    <Icon name={data.connection.state === 'connected' ? 'next' : 'offline'} />
                    {data.connection.label}
                  </span>
                </>
              }
            >
              <Server data={data} actions={actions} />
              <div className="lineup">
                <div>
                  Device token
                  {/* Whether a token is set for the server above, in the view model's words; never the token. */}
                  {data.deviceToken.missing ? hint : (
                    <span className={data.deviceToken.set ? 'meta token-mask' : 'meta'}>{data.deviceToken.label}</span>
                  )}
                </div>
                <Button
                  disabled={data.deviceToken.missing}
                  onClick={(e) => {
                    // WebKit doesn't always focus a clicked button. Give the overlay its return target.
                    e.currentTarget.focus();
                    setReplacing(true);
                  }}
                >
                  Replace…
                </Button>
                {replacing && <ReplaceToken actions={actions} close={() => setReplacing(false)} />}
              </div>
              {!phone && <AgentTools data={data} actions={actions} />}
            </Card>
            <Card
              label="Preferences"
              header={
                <>
                  <Icon name="settings" />
                  Preferences
                </>
              }
            >
              <Limit data={data} actions={actions} />
              <div className="lineup">
                <label htmlFor="open-placed">Open the new item after placing a thought</label>
                <Switch id="open-placed" label="Open the new item after placing a thought"
                  checked={data.openPlaced} onClick={() => actions.setOpenPlaced(!data.openPlaced)} />
              </div>
              <label className="lineup">
                <span>Theme</span>
                <select
                  className="setting"
                  value={data.theme.value}
                  onChange={(e) => {
                    const choice = data.theme.choices.find((t) => t === e.target.value);
                    if (choice) actions.setTheme(choice);
                  }}
                >
                  {data.theme.choices.map((t) => (
                    <option key={t} value={t}>
                      {t === 'light' ? 'Light' : 'Dark'}
                    </option>
                  ))}
                </select>
              </label>
              <label className="lineup">
                <span>Open timeline</span>
                <select
                  className="setting"
                  disabled={timeline.busy}
                  value={data.timelineOpens}
                  onChange={(e) => {
                    const value = data.timelineOpensChoices.find((t) => t === e.target.value);
                    if (value) void timeline.run(() => actions.set('timeline_opens', value));
                  }}
                >
                  {data.timelineOpensChoices.map((t) => (
                    <option key={t} value={t}>
                      {data.timelineOpensLabels[t]}
                    </option>
                  ))}
                </select>
              </label>
              {timeline.problem}
              <Zone data={data} actions={actions} />
            </Card>
          </div>
          <div>
            <Card
              label="Devices"
              header={
                <>
                  <Icon name="devices" />
                  Devices<span className="n">Last seen</span>
                </>
              }
            >
              {data.devices.map((d) => (
                <div className="lineup" key={d.id}>
                  <div>
                    <b>{d.name}</b> {d.thisDevice && <span className="pill next">This device</span>}
                    <div className="meta">
                      {d.kind}
                      {d.revoked && ' · Revoked'}
                    </div>
                  </div>
                  <span className="meta">{d.lastSeenAt?.label ?? 'Never'}</span>
                </div>
              ))}
            </Card>
            <ShorthandTable data={data} actions={actions} refreshing={view.refreshing} />
          </div>
        </div>
      )}
    </div>
  );
}
