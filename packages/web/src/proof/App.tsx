import { useState, type ReactNode } from 'react';
import {
  AtlasProvider,
  CaptureProvider,
  InteractionProvider,
  Link,
  RouterProvider,
  useCapture,
  useCommand,
  useCommandList,
  useCopyLink,
  useFrame,
  useModalOpen,
  useNavigation,
  usePanelKind,
  useUndo,
  type AtlasRuntime,
  type CommandInfo,
  type Route,
  type Router,
  type SyncMark,
} from '../index.js';
import { CaptureDialog } from './capture.js';
import { DetailPanel } from './detail.js';
import { ThoughtPanel } from './more.js';
import { Act, ReportProvider, useAct } from './parts.js';
import { Screen } from './screens.js';

/**
 * The proof page: every route, every view model's data, and every action,
 * as bare HTML. It proves the layers underneath and nothing about how the
 * app should look. The design replaces everything under `proof/`.
 */

const SYNC_WORDS: Readonly<Record<SyncMark, string>> = {
  unknown: '',
  connected: '',
  offline: 'Offline',
  'needs-update': 'Atlas needs an update to sync',
  'signed-out': 'This device is signed out',
  'server-behind': 'Server is behind this device',
  'giving-record': 'Bringing the server up to date',
  'server-restoring': 'The server is being restored',
  'server-disagrees': 'Server and this device disagree',
  'wrong-server': 'This copy belongs to another server',
};

const GO: readonly (readonly [Parameters<typeof useCommand>[0], Route])[] = [
  ['go.next', { name: 'next' }],
  ['go.timeline', { name: 'timeline' }],
  ['go.inbox', { name: 'inbox' }],
  ['go.lists', { name: 'lists' }],
  ['go.types', { name: 'types' }],
  ['go.areas', { name: 'areas' }],
  ['go.tree', { name: 'tree' }],
  ['go.changes', { name: 'changes' }],
  ['go.periods', { name: 'periods' }],
  ['go.people', { name: 'people' }],
  ['go.trash', { name: 'trash' }],
  ['go.settings', { name: 'settings' }],
];

function GoCommand({ command, to }: { readonly command: Parameters<typeof useCommand>[0]; readonly to: Route }): null {
  const { navigate } = useNavigation();
  useCommand(command, () => navigate(to));
  return null;
}

function UndoButton(): ReactNode {
  const undo = useUndo();
  const act = useAct();
  useCommand('undo', () => {
    if (undo.last === null) return false;
    act('Undo', () => undo.undo());
    return true;
  });
  if (undo.last === null) return null;
  return (
    <span data-testid="undo">
      <Act label={undo.last.kind === 'batch' ? `Undo: ${undo.batch?.summary ?? undo.last.summary}` : `Undo ${undo.last.name}`} run={() => undo.undo()} />
      <Act label="Dismiss" run={() => undo.dismiss()} />
    </span>
  );
}

function Shell(): ReactNode {
  const frame = useFrame();
  const { route, selected, navigate } = useNavigation();
  const capture = useCapture();
  const linked = useCopyLink();
  const modal = useModalOpen();
  const listCommands = useCommandList();
  const [query, setQuery] = useState(route.name === 'search' ? route.query : '');
  const [sheet, setSheet] = useState<readonly CommandInfo[] | null>(null);
  const [searchField, setSearchField] = useState<HTMLInputElement | null>(null);
  useCommand('capture.open', () => capture.actions.begin());
  useCommand('search.open', () => searchField?.focus());
  useCommand('shortcuts.show', () => setSheet(sheet === null ? listCommands() : null));
  useCommand('commands.show', () => setSheet(sheet === null ? listCommands() : null));
  const panel = usePanelKind(selected);

  return (
    <>
      {GO.map(([command, to]) => (
        <GoCommand key={command} command={command} to={to} />
      ))}
      <div inert={modal}>
        <header>
          <strong>Atlas</strong> <small>proof page, no design</small>{' '}
          {frame.data !== null && (
            <>
              <span>{frame.data.today.long}</span> <span data-testid="sync-mark">{SYNC_WORDS[frame.data.sync]}</span>{' '}
              <span data-testid="connection">{frame.data.connection.message ?? ''}</span>{' '}
              <Act label={frame.data.navigationCollapsed ? 'Expand navigation' : 'Collapse navigation'} run={() => frame.actions.toggleNavigation()} />
            </>
          )}
          {linked === 'unreachable' && <span role="status"> The local copy cannot be reached. Trying again…</span>}
          <Act label="Capture (c)" run={() => capture.actions.begin()} />
          <form
            role="search"
            onSubmit={(event) => {
              event.preventDefault();
              navigate({ name: 'search', query });
            }}
          >
            <label>
              Search (/) <input ref={setSearchField} type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
            </label>
            <button type="submit">Search</button>
          </form>
          <UndoButton />
        </header>
        <nav aria-label="Screens">
          {frame.data !== null && (
            <>
              <ul>
                {frame.data.nav.map((entry) => (
                  <li key={entry.name}>
                    <Link to={entry.route}>{entry.label}</Link>
                    {entry.count !== null && (
                      <small>
                        {' '}
                        {entry.count}
                        {entry.of === null ? '' : ` / ${entry.of}`}
                        {entry.attention ? ' !' : ''}
                      </small>
                    )}
                  </li>
                ))}
              </ul>
              {(['current', 'reference', 'archived'] as const).map((group) => (
                <ul key={group} aria-label={`${group} areas`}>
                  {frame.data.areas[group].map((area) => (
                    <li key={area.id}>
                      <Link to={area.route}>{area.title}</Link>{' '}
                      <small>
                        [{area.initials}
                        {area.private ? ' · private' : ''}]{' '}
                        {area.open} open{area.slipped > 0 ? `, ${area.slipped} slipped` : ''}
                      </small>
                    </li>
                  ))}
                </ul>
              ))}
            </>
          )}
        </nav>
        <main>
          <Screen route={route} />
        </main>
        {selected !== null && panel === 'node' && <DetailPanel key={selected} nodeId={selected} />}
        {selected !== null && panel === 'thought' && <ThoughtPanel key={selected} thoughtId={selected} />}
        {selected !== null && panel === 'missing' && <p role="status">What the address names is not there.</p>}
        {sheet !== null && (
          <section aria-label="Keyboard shortcuts">
            <h2>Keyboard shortcuts</h2>
            <table>
              <tbody>
                {sheet.map((command) => (
                  <tr key={command.command}>
                    <td>{command.group}</td>
                    <td>{command.label}</td>
                    <td>{command.keys.join(', ')}</td>
                    <td>{command.available ? '' : 'not here'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
      </div>
      <CaptureDialog />
    </>
  );
}

export function App({ runtime, router }: { readonly runtime: AtlasRuntime; readonly router: Router }): ReactNode {
  return (
    <AtlasProvider runtime={runtime}>
      <RouterProvider router={router}>
        <InteractionProvider>
          <ReportProvider>
            <CaptureProvider>
              <Shell />
            </CaptureProvider>
          </ReportProvider>
        </InteractionProvider>
      </RouterProvider>
    </AtlasProvider>
  );
}
