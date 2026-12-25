/** The entry of the Worker that makes SQLite quick (`warm.ts`). The page sends it one message, and hears nothing back. It ends when it is done. */
import { warmUp, type WarmUp } from './warm.ts';

const worker = globalThis as unknown as { onmessage: ((event: { readonly data: WarmUp }) => void) | null; close(): void };
worker.onmessage = ({ data }) => {
  // The start goes on without it.
  void warmUp(data)
    .catch(() => undefined)
    .then(() => worker.close());
};
