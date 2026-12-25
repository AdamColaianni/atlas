import type { WindowInput } from '@atlas/core/browser';
import type { OperationCall } from '../data/runtime.js';
import type { ReadStore } from '../data/store.js';

/**
 * Giving a slipped thing another window answers its slip, and a slip is
 * counted once, whatever control the answer came from. Archiving it answers
 * it too. Core counts it in `resolveSlip` and not in `setWindow`,
 * `clearWindow`, or `archiveNode`, so every action that schedules or archives
 * passes its calls through `countSlips` before they run. A screen never
 * chooses between the two.
 */

/** The call that gives a node a window, or with null takes its window away. */
export function windowCall(nodeId: string, window: WindowInput | null): OperationCall {
  return window === null ? { name: 'clearWindow', input: { nodeId } } : { name: 'setWindow', input: { nodeId, window } };
}

/** The node whose slip a call would answer, or null. */
function answers(call: OperationCall): string | null {
  return call.name === 'setWindow' || call.name === 'clearWindow' || call.name === 'archiveNode' ? call.input.nodeId : null;
}

/**
 * The same calls, with each one that reschedules or archives a slipped thing counted as
 * the answer to its slip. Core has no "no window" answer, so clearing a
 * slipped window is Someday (which counts it), then the clear. Rejects with a
 * `FacadeError` when the copy cannot say what has slipped: nothing has run.
 */
export async function countSlips(reads: ReadStore, calls: readonly OperationCall[]): Promise<OperationCall[]> {
  const ids = [...new Set(calls.flatMap((call) => answers(call) ?? []))];
  if (ids.length === 0) return [...calls];
  const nodes = await reads.load('getNodes', { ids, includeTrashed: true });
  return calls.flatMap((call): OperationCall[] => {
    const nodeId = answers(call);
    if (nodeId === null || nodes[nodeId]?.slipped !== true) return [call];
    if (call.name === 'archiveNode') return [{ name: 'resolveSlip', input: { nodeId, decision: { kind: 'archive' } } }];
    if (call.name === 'clearWindow') return [{ name: 'resolveSlip', input: { nodeId, decision: { kind: 'someday' } } }, call];
    if (call.name !== 'setWindow') return [call];
    const { window } = call.input;
    return [{ name: 'resolveSlip', input: { nodeId, decision: window.kind === 'someday' ? { kind: 'someday' } : { kind: 'new_window', window } } }];
  });
}
