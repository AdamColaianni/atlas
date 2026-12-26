import { addAttachment as addAttachmentNow } from './attachments.js';
import { resolveAsPart as resolveAsPartNow } from './capture.js';
import { demoteArea as demoteAreaNow } from './levels.js';
import { addListEntry as addListEntryNow } from './lists.js';
import { addStep as addStepNow } from './steps.js';
import { asReplay, QUEUE_REPLAY } from './sync-replay.js';
import { demoteTopic as demoteTopicNow } from './tree.js';

/**
 * Test support: checklist steps, attachments, and notes on list entries as an
 * earlier version of Atlas made them. Nothing makes a new one any more (`refuseWithdrawn`), but
 * databases, logs, and queues hold them, so the tests still need some. Reached
 * from other packages through `@atlas/core/fixtures`, which only tests import.
 */

/** Runs `fn` as a version of Atlas that still made steps, attachments, and notes on list entries. */
export function asMadeBefore<T>(fn: () => T): T {
  return asReplay(QUEUE_REPLAY, fn);
}

export const addStep: typeof addStepNow = (...args) => asMadeBefore(() => addStepNow(...args));
export const addAttachment: typeof addAttachmentNow = (...args) => asMadeBefore(() => addAttachmentNow(...args));
export const addListEntry: typeof addListEntryNow = (...args) => asMadeBefore(() => addListEntryNow(...args));
export const resolveAsPart: typeof resolveAsPartNow = (...args) => asMadeBefore(() => resolveAsPartNow(...args));
export const demoteTopic: typeof demoteTopicNow = (...args) => asMadeBefore(() => demoteTopicNow(...args));
export const demoteArea: typeof demoteAreaNow = (...args) => asMadeBefore(() => demoteAreaNow(...args));
