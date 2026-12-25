/**
 * What the native screens hear (`src-tauri/gen/android/ui`), made from what
 * the facade says. The screens are Kotlin; the rules about what a message
 * means for a screen are the ones the web screens use, and there is one copy
 * of them, in `packages/web`. So they are applied here, and Kotlin is told
 * the outcome:
 *
 * - a change notice carries the names of the reads it can affect
 *   (`packages/web/src/data/affects.ts`), and none of the changed rows. One
 *   that the user's own tap made comes with the answers as well (`made.ts`);
 * - what is new without being a change (when the devices were last heard
 *   from) comes as `again`, with the reads to run again and nothing else;
 * - a refusal carries the sentence to show (`packages/web/src/views/refusals.ts`);
 * - the sync state is the one mark a screen may show (`syncMarkOf`), and the
 *   trouble the app must tell of in words.
 *
 * Everything else passes as it is. Messages are text, so neither the page's
 * bridge nor the browser has to read one.
 */
import type { FacadeError, FacadeOutbound, FacadeState } from '@atlas/sync/client';
import { readsAffectedBy } from '../../web/src/data/affects.ts';
import { syncMarkOf } from '../../web/src/data/runtime.ts';
import { refusalText } from '../../web/src/views/refusals.ts';
import type { Made } from './made.ts';

/** The codes of `lastError` that the user can act on or must know of: the journal's, and the settings file's. The rest is in the mark. */
const TOLD = /^(journal|config)_/;

function stateFor({ status, lastError }: FacadeState): object {
  return { kind: 'state', mark: syncMarkOf(status, lastError?.code ?? null), trouble: lastError !== null && TOLD.test(lastError.code) ? (lastError.message ?? null) : null };
}

export interface NativeScreens {
  /** Notes what was asked, and gives it back as the facade takes it. Null when it is not a message at all. */
  asked(text: string): unknown;
  /** The facade's message as text for the native side. */
  told(message: FacadeOutbound | Made): string;
}

export function nativeScreens(): NativeScreens {
  /** The requests for the state: their answer is told as the state itself. */
  const states = new Set<number>();
  return {
    asked(text) {
      let request: { readonly kind?: unknown; readonly id?: unknown } | null;
      try {
        request = JSON.parse(text) as typeof request;
      } catch {
        return null;
      }
      if (request?.kind === 'state' && typeof request.id === 'number') states.add(request.id);
      return request;
    },
    told(message) {
      if (message.kind === 'made') return JSON.stringify(message);
      if (message.kind === 'state') return JSON.stringify(stateFor(message.state));
      if (message.kind === 'change') {
        const { notice } = message;
        const reads = readsAffectedBy(notice);
        if (notice.lastSeen === true && reads !== 'all') return JSON.stringify({ kind: 'again', reads: [...reads] });
        return JSON.stringify({ kind: 'change', opId: notice.source === 'local' ? (notice.opId ?? null) : null, wrote: notice.everything || notice.changed.length > 0, reads: reads === 'all' ? null : [...reads] });
      }
      if (message.ok) return JSON.stringify(states.delete(message.id) ? stateFor(message.value as FacadeState) : message);
      const { code, message: words, details = {} } = message.error;
      return JSON.stringify({ kind: 'reply', id: message.id, ok: false, error: { code, message: refusalText({ code, message: words, details } as FacadeError) } });
    },
  };
}
