import { Fragment, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import { describePress, isComposing, useCommand, useCommandList, useCommands, useCommandWhen, useOverlays, type CommandInfo } from '../index.js';
import { Dialog } from '../ui/overlay.js';

const keyNames: Readonly<Record<string, string>> = { ArrowDown: '↓', ArrowUp: '↑', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc' };

function Keys({ keys }: Pick<CommandInfo, 'keys'>) {
  return (
    <span className="command-keys">
      {keys.length === 0 && 'No shortcut'}
      {keys.map((key, i) => (
        <Fragment key={key}>
          {i > 0 && ' or '}
          <kbd>{keyNames[key] ?? key.replace('Mod+', 'Ctrl+')}</kbd>
        </Fragment>
      ))}
    </span>
  );
}

type Sheet = { kind: 'shortcuts' | 'commands'; entries: CommandInfo[] };

function Shortcuts({ entries, close }: { entries: CommandInfo[]; close: () => void }) {
  // The dialog has its own command scope, so the second ? belongs here.
  useCommand('shortcuts.show', close);
  const groups = new Set(entries.map((entry) => entry.group));
  return (
    <>
      <p className="note">Use Shift for capital letters. A space between keys means press one, then the other. Press ? or Esc to close.</p>
      <div id="shortcuts" tabIndex={0} role="region" aria-label="Shortcuts by group">
        <div className="shortcut-groups">
          {Array.from(groups, (group) => (
            <section key={group} data-group={group}>
              <h4>{group}</h4>
              {entries
                .filter((entry) => entry.group === group)
                .map(({ command, label, keys }) => (
                  <div key={command} className="command-row" data-command={command}>
                    <span>{label}</span>
                    <Keys keys={keys} />
                  </div>
                ))}
            </section>
          ))}
        </div>
      </div>
    </>
  );
}

const optionId = (entry: CommandInfo) => 'command-' + entry.command.replace('.', '-');

function CommandList({ entries, run }: { entries: CommandInfo[]; run: (entry: CommandInfo) => void }) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const words = query.trim().toLowerCase().split(/\s+/);
  const matches = entries.filter(({ label }) => words.every((word) => label.toLowerCase().includes(word)));
  const current = matches[index];
  const active = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    active.current?.scrollIntoView?.({ block: 'nearest' });
  }, [current, query]);

  const move = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isComposing(e.nativeEvent)) return;
    const key = describePress(e.nativeEvent);
    if (key === 'ArrowDown' || key === 'Mod+j') setIndex(Math.min(index + 1, Math.max(0, matches.length - 1)));
    else if (key === 'ArrowUp' || key === 'Mod+k') setIndex(Math.max(0, index - 1));
    else if (key === 'Enter') {
      if (current && !e.repeat) run(current);
    } else return;
    e.preventDefault();
  };
  return (
    <div id="commands">
      <input
        id="commandFilter"
        className="control"
        role="combobox"
        aria-label="Filter commands"
        placeholder="Filter commands"
        autoComplete="off"
        aria-autocomplete="list"
        aria-expanded="true"
        aria-controls="commandList"
        aria-activedescendant={current && optionId(current)}
        aria-describedby="commandHelp"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setIndex(0);
        }}
        onKeyDown={move}
      />
      <p className="note" id="commandHelp">
        ↓ or Ctrl+j to move down · ↑ or Ctrl+k to move up · Enter to run · Esc to close
      </p>
      <div id="commandList" role="listbox" aria-label="Commands">
        {matches.map((entry) => (
          <div
            key={entry.command}
            id={optionId(entry)}
            ref={entry === current ? active : undefined}
            className="command-row"
            role="option"
            data-command={entry.command}
            aria-selected={entry === current}
            aria-disabled={!entry.available}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => run(entry)}
          >
            <span>{entry.label}</span>
            {!entry.available && <span className="unavailable">Unavailable</span>}
            <Keys keys={entry.keys} />
          </div>
        ))}
      </div>
      {!matches.length && <p role="status">No matching commands.</p>}
    </div>
  );
}

export function Commands() {
  const list = useCommandList();
  const commands = useCommands();
  const overlays = useOverlays();
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const close = () => setSheet(null);
  // Read availability while the page still has its focus and command scope.
  useCommand('shortcuts.show', () => setSheet({ kind: 'shortcuts', entries: list() }));
  useCommand('commands.show', () => setSheet({ kind: 'commands', entries: list() }));
  // Escape goes straight to the stack. Offer the same action by name for an open panel or full-screen timeline.
  useCommandWhen('overlay.close', () => overlays.closeTop(), () => overlays.depth > 0);
  if (!sheet) return null;
  const shortcuts = sheet.kind === 'shortcuts';
  const run = (entry: CommandInfo) => {
    if (!entry.available) return;
    // Let Dialog restore the opener and its scope before asking which handler should run.
    flushSync(close);
    commands.run(entry.command);
  };
  return (
    <Dialog
      title={shortcuts ? 'Keyboard shortcuts' : 'Commands'}
      close={close}
      withClose
      initial={() => document.getElementById(shortcuts ? 'shortcuts' : 'commandFilter')}
    >
      {shortcuts ? <Shortcuts entries={sheet.entries} close={close} /> : <CommandList entries={sheet.entries} run={run} />}
    </Dialog>
  );
}
