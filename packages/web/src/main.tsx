import { StrictMode, Suspense, lazy, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { AtlasRuntime } from './data/runtime.js';
import { connect, NoChannelError, type Connection } from './facade/connect.js';
import { forgetPageKey, parsePageKey, storePageKey, storedPageKey, type HostAddress, type KeyStorage } from './facade/page-key.js';

import { App as Workspace } from './app/App.js';
import { proofRequested } from './app/proof-flag.js';
import { PageKeyForm } from './proof/page-key.js';
import { Router } from './routing/router.js';

/**
 * The page's entry. It picks the channel to the local copy in one place
 * (`facade/connect.ts`) and hands everything else a runtime.
 *
 * A shell (the Linux or Android app) hands the page its channel. In a plain
 * browser, in development, the page asks for the page key the development
 * host printed (`facade/page-key.ts`). The key is never read from the URL or
 * from the build's environment.
 */
const proof = proofRequested();
const App = proof ? lazy(async () => ({ default: (await import('./proof/App.js')).App })) : Workspace;
if (!proof) void import('./ui/atlas.css');
const root = createRoot(document.getElementById('root') as HTMLElement);

function storage(): KeyStorage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

interface Opened {
  readonly connection: Connection;
  readonly runtime: AtlasRuntime;
  readonly router: Router;
}

function Entry(): ReactNode {
  const [refused, setRefused] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);

  const open = (key: HostAddress | null): Opened | null => {
    try {
      const connection = connect({
        shell: globalThis.__ATLAS__,
        key,
        onRefused: () => {
          // The host did not issue this key (it was restarted, say): drop it and ask again.
          forgetPageKey(storage());
          setOpened(null);
          setRefused(true);
        },
      });
      return { connection, runtime: new AtlasRuntime({ facade: connection.facade, channel: connection.channel }), router: new Router(window) };
    } catch (error) {
      if (!(error instanceof NoChannelError)) setFailure(error instanceof Error ? error.message : String(error));
      return null;
    }
  };

  const [first] = useState(() => open(storedPageKey(storage())));
  const current = opened ?? (refused ? null : first);

  if (failure !== null) return <p role="alert">{failure}</p>;
  if (current !== null)
    return (
      <StrictMode>
        <Suspense fallback={<p>Loading Atlas…</p>}>
          <App runtime={current.runtime} router={current.router} />
        </Suspense>
      </StrictMode>
    );
  return (
    <PageKeyForm
      refused={refused}
      onKey={(text) => {
        const key = parsePageKey(text);
        if (key === null) return false;
        const next = open(key);
        if (next === null) return false;
        storePageKey(storage(), key);
        setRefused(false);
        setOpened(next);
        return true;
      }}
    />
  );
}

// Opening the saved channel creates a socket. Keep that initializer outside
// Strict Mode's double render, while checking both screen trees inside it.
root.render(<Entry />);
