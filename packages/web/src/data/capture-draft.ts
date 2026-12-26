import { readDevicePreference, removeDevicePreference, writeDevicePreference } from './device.js';

/**
 * The thought typed into capture and not stored yet, as it is kept on the
 * device. Capture writes it at each key; the runtime takes it off the device
 * when what it holds is erased (`AtlasRuntime.onCaptureDraft`).
 */

/** Where it is kept on the device. */
export const CAPTURE_DRAFT = 'capture.draft';

export interface CaptureDraft {
  readonly text: string;
  /** The id it went out under, while it may be stored already. */
  readonly opId: string | null;
}

export const NO_DRAFT: CaptureDraft = Object.freeze({ text: '', opId: null });

export function readCaptureDraft(): CaptureDraft {
  try {
    const { text, opId } = JSON.parse(readDevicePreference(CAPTURE_DRAFT) ?? '{}') as { text?: unknown; opId?: unknown };
    return typeof text === 'string' ? { text, opId: typeof opId === 'string' ? opId : null } : NO_DRAFT;
  } catch {
    return NO_DRAFT;
  }
}

export function writeCaptureDraft({ text, opId }: CaptureDraft): void {
  const next = text === '' ? null : JSON.stringify({ text, ...(opId !== null ? { opId } : {}) });
  if (next !== readDevicePreference(CAPTURE_DRAFT)) writeDevicePreference(CAPTURE_DRAFT, next);
}

/** False when the device would not remove it. */
export const removeCaptureDraft = (): boolean => removeDevicePreference(CAPTURE_DRAFT);
