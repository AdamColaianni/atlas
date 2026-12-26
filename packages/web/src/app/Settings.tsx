import { useRef, useState } from 'react';
import { useSettingsView, type SettingsActions, type SettingsData } from '../index.js';
import { Button, Card } from '../ui/controls.js';
import { useDraft } from '../ui/draft.js';
import { ReadStatus, useAction } from '../ui/feedback.js';
import { Icon } from '../ui/icons.js';
import { Editor } from '../ui/overlay.js';
type FieldProps = { data: SettingsData; actions: SettingsActions };
/** Saves on Enter and on leaving the field. A value that is refused stays, with the reason under it; Escape puts the saved one back. */
function Limit({ data, actions }: FieldProps) {
  const field = useDraft(String(data.doNextLimit)),
    action = useAction();
  const save = (text: string) => void action.run(() => actions.setDoNextLimit(text));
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
/** A closed select changes on every arrow key. What the keys pass over is saved on Enter or on leaving; a choice made with the pointer at once. */
function Zone({ data, actions }: FieldProps) {
  const saved = data.timeZone.value,
    field = useDraft(saved),
    action = useAction(),
    keys = useRef(false);
  const save = (zone: string) => void action.run(() => actions.set('timezone', zone));
  return (
    <>
      <label className="lineup">
        <span>Time zone</span>
        <select
          className="setting"
          disabled={action.busy}
          value={field.draft}
          onPointerDown={() => {
            keys.current = false;
          }}
          onKeyDown={(e) => {
            keys.current = true;
            if (e.key === 'Enter') field.send(field.draft, save, true);
            else if (e.key === 'Escape') field.restore();
          }}
          onChange={(e) => {
            field.type(e.target.value);
            if (!keys.current) field.send(e.target.value, save);
          }}
          onBlur={() => {
            keys.current = false;
            field.send(field.draft, save);
          }}
        >
          {[...new Set([saved, field.draft, 'UTC', ...data.timeZone.choices])].map((zone) => (
            <option key={zone}>{zone}</option>
          ))}
        </select>
      </label>
      {action.problem}
    </>
  );
}
/** The server this copy syncs with. Saves on Enter and on leaving the field, as the limit does; a refused address stays, with the reason under it. */
function Server({ data, actions }: FieldProps) {
  const saved = data.server.missing ? '' : data.server.address,
    field = useDraft(saved),
    action = useAction();
  const save = (text: string) => void action.run(() => actions.setServerAddress(text));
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
            {!!data.shorthand.length && (
              <Card label="Shorthand" header="Shorthand">
                {data.shorthand.map(({ term, expansion }) => (
                  <div className="lineup shorthand" key={JSON.stringify([term, expansion])}>
                    <b>{term}</b>
                    <span>{expansion}</span>
                  </div>
                ))}
              </Card>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
