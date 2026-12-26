import { ulid } from '@atlas/core/browser';
import { readDevicePreference, removeDevicePreference, writeDevicePreference } from './device.js';

/**
 * What is typed in every form but capture, by form and by what it is about,
 * until it is saved or Cancel is pressed. Opened again, a form begins with
 * it. The rules are the Android app's (`FormDrafts.kt`).
 *
 * The draft typed in last is kept on the device too, at each key, so it is
 * there after the app was closed. It is not data: it never syncs. A scrub or
 * an emptying of the trash is sent only once it is off the device, and takes
 * the drafts about what it erased with it, and those that hold the text.
 *
 * With each field goes what it held when the draft was started, so a form
 * opened again can say that the saved value has changed since (`fields`).
 * The fields in Settings keep none: each saves itself, and a refused value
 * kept there would read as the one in use.
 */

type Values = Readonly<Record<string, string>>;

/** Which form, and of what: the one name a draft has. The same names as on Android. The device token has none: it is never kept. */
export const formKey = {
  edit: (nodeId: string): string => `edit ${nodeId}`,
  rename: (nodeId: string): string => `rename ${nodeId}`,
  /** The wording of a thought. */
  words: (thoughtId: string): string => `words ${thoughtId}`,
  waiting: (nodeId: string): string => `waiting ${nodeId}`,
  link: (nodeId: string): string => `link ${nodeId}`,
  /** A period made for a thing: "Create and select". */
  periodFor: (nodeId: string): string => `period-for ${nodeId}`,
  topic: (areaId: string): string => `topic-in ${areaId}`,
  /** "Before an item's date…". */
  relative: (nodeId: string): string => `window-before ${nodeId}`,
  area: 'area',
  list: 'list',
  /** "Make a list" from a selection: that selection and no other, in whatever order it was made. */
  listOf: (nodeIds: readonly string[]): string => `list-of-selection ${[...new Set(nodeIds)].sort().join(',')}`,
  listSettings: (listId: string): string => `edit-list ${listId}`,
  period: 'period',
  editPeriod: (periodId: string): string => `edit-period ${periodId}`,
} as const;

const ABOUT_NODES = new Set(['edit', 'rename', 'waiting', 'link', 'period-for', 'topic-in', 'window-before']);

/** What a form is about, when that can be erased. */
export function formSubject(key: string): { readonly kind: 'thought' | 'node'; readonly id: string } | null {
  const [form = '', id = ''] = key.split(' ');
  if (id === '') return null;
  return form === 'words' ? { kind: 'thought', id } : ABOUT_NODES.has(form) ? { kind: 'node', id } : null;
}

/** A try to make something, whose outcome is not known. The same words again go out under the same id, so it is made once. */
interface FormTry {
  readonly opId: string;
  readonly of: Values;
}

export interface FormDraft {
  /** By the form's own names, only what differs from what the form began with. */
  readonly values: Values;
  /** For each of `values`, what the field held when the draft was started. */
  readonly began: Values;
  readonly attempt: FormTry | null;
}

/** One field of a draft beside what is saved now. */
export interface DraftField {
  /** What was typed. */
  readonly typed: string;
  /** What is saved now. */
  readonly saved: string;
  /** What was saved when the draft was started. */
  readonly began: string;
  /** Somebody saved another value since the draft was started, and it is not the one typed. Saving what was typed would take its place. */
  readonly changedSince: boolean;
}

/** Every text a draft holds, for looking whether an erased one is among them. */
export const textsIn = (draft: FormDraft): string[] => [draft.values, draft.began, draft.attempt?.of ?? {}].flatMap((one) => Object.values(one));

/** How a save ended, as `RunOutcome` and `ActionResult` both say it. Null: it was not sent. */
export type FormSaved = { readonly ok: true } | { readonly ok: false; readonly uncertain: boolean; readonly error: { readonly code: string; readonly details: Readonly<Record<string, unknown>> } } | null;

/** In a refusal's details: the thing the form makes was made, and what came after it was refused. Trying again must not make a second. */
export const WAS_MADE = 'made';

/** After these the copy never looked at the change, so an earlier try with the same id may still have been made. */
const NOT_LOOKED_AT = new Set(['unreachable', 'refused']);
const keepsId = (saved: FormSaved): boolean => saved === null || (!saved.ok && (saved.uncertain || NOT_LOOKED_AT.has(saved.error.code) || saved.error.details[WAS_MADE] === true));

const same = (a: Values, b: Values): boolean => {
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every((name) => a[name] === b[name]);
};

/** Where the last draft is kept on the device. */
export const FORM_DRAFT = 'form.draft';

const isValues = (value: unknown): value is Values => typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every((one) => typeof one === 'string');

function stored(): { readonly key: string; readonly draft: FormDraft } | null {
  try {
    const { key, values, began, attempt } = JSON.parse(readDevicePreference(FORM_DRAFT) ?? 'null') as { key?: unknown; values?: unknown; began?: unknown; attempt?: { opId?: unknown; of?: unknown } | null };
    if (typeof key !== 'string' || !isValues(values)) return null;
    const tried = attempt != null && typeof attempt.opId === 'string' && isValues(attempt.of) ? { opId: attempt.opId, of: attempt.of } : null;
    return { key, draft: { values, began: isValues(began) ? began : {}, attempt: tried } };
  } catch {
    // Another version's, or none.
    return null;
  }
}

export class FormDrafts {
  readonly #kept = new Map<string, FormDraft>();
  readonly #listeners = new Set<() => void>();
  /** The one whose draft is on the device. */
  #last: string | null = null;
  #erasing = 0;

  constructor() {
    const found = stored();
    if (found === null) return;
    this.#kept.set(found.key, found.draft);
    this.#last = found.key;
  }

  readonly of = (key: string): FormDraft | null => this.#kept.get(key) ?? null;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** What the form holds now, against what it began with. With nothing changed there is no draft. */
  keep(key: string, before: Values, now: Values): void {
    const was = this.of(key);
    const values = Object.fromEntries(Object.entries(now).filter(([name, text]) => (before[name] ?? '') !== text));
    // A field goes on from where its draft was started, also in a form opened again over a newer value.
    const began = Object.fromEntries(Object.keys(values).map((name) => [name, (was?.values[name] === undefined ? before[name] : was.began[name]) ?? '']));
    this.#put(key, { values, began, attempt: was?.attempt ?? null });
  }

  /** Each field of the draft beside what is `saved` now, by the form's own names. */
  fields(key: string, saved: Values): Readonly<Record<string, DraftField>> {
    const draft = this.of(key);
    return Object.fromEntries(
      Object.entries(draft?.values ?? {}).map(([name, typed]) => {
        const one = { typed, saved: saved[name] ?? '', began: draft?.began[name] ?? '' };
        return [name, { ...one, changedSince: one.saved !== one.began && one.saved !== typed }];
      }),
    );
  }

  /** The newer saved value of a field was shown, and the user keeps what was typed: the draft goes on from that value. */
  keepTyped(key: string, name: string, saved: string): void {
    const draft = this.of(key);
    if (draft?.values[name] !== undefined) this.#put(key, { ...draft, began: { ...draft.began, [name]: saved } });
  }

  /** Saved, or Cancel was pressed. Another form's draft is not written because of it. */
  drop(key: string): void {
    if (!this.#kept.delete(key)) return;
    if (this.#last !== key) return this.#tell();
    this.#last = null;
    this.#write();
  }

  /** The device has another identity now (a replaced token, a new copy): what was typed under the old one goes. */
  clear(): void {
    this.#kept.clear();
    this.#last = null;
    this.#write();
  }

  /**
   * Runs a form's save. `now` is everything in the form. The id is on the
   * device with the draft before it is sent, and the same words tried again
   * go out under it for as long as it is not known whether they were saved,
   * also after the app was closed. Once it is saved the draft is gone.
   */
  async submit<T extends FormSaved>(key: string, now: Values, save: (opId: string) => Promise<T>): Promise<T> {
    const before = this.of(key);
    const earlier = before?.attempt ?? null;
    const attempt = earlier !== null && same(earlier.of, now) ? earlier : { opId: ulid(), of: now };
    this.#attempt(key, attempt);
    const saved = await save(attempt.opId);
    if (saved?.ok === true) this.drop(key);
    // Not sent, so what is known is what was known before; after a refusal the id is spent.
    else if (saved === null) this.#attempt(key, earlier);
    else if (!keepsId(saved)) this.#attempt(key, null);
    return saved;
  }

  /**
   * The app was closed while it made something, and it was made: then its
   * draft is done with. A period made for a thing goes on in its form, since
   * the thing may not be scheduled to it yet.
   */
  async settle(wasWritten: (opId: string) => Promise<boolean>): Promise<void> {
    for (const [key, draft] of [...this.#kept]) {
      const { attempt } = draft;
      if (attempt === null || key.startsWith('period-for ') || Object.entries(draft.values).some(([name, text]) => attempt.of[name] !== text)) continue;
      const made = await wasWritten(attempt.opId).catch(() => false);
      if (made && this.of(key) === draft) this.drop(key);
    }
  }

  /**
   * A scrub, or an emptying of the trash. The draft on the device is gone
   * before it is sent, and is not written until it is over: again when
   * nothing was erased, or once more is typed. So are, here too, the drafts
   * `reaches` names: those it erases the subject or the text of. `stays`:
   * what to answer when the device would not remove it.
   */
  async erasing<T extends { readonly ok: boolean; readonly uncertain?: boolean }>(change: () => Promise<T>, stays: () => T, reaches: (key: string, draft: FormDraft) => boolean = () => false): Promise<T> {
    if (!removeDevicePreference(FORM_DRAFT)) return stays();
    const last = this.#last;
    const taken = [...this.#kept].filter(([key, draft]) => reaches(key, draft));
    this.#erasing++;
    for (const [key] of taken) this.drop(key);
    let nothingErased = false;
    try {
      const outcome = await change();
      nothingErased = !outcome.ok && outcome.uncertain !== true;
      return outcome;
    } finally {
      this.#erasing--;
      if (nothingErased) {
        for (const [key, draft] of taken) if (!this.#kept.has(key)) this.#kept.set(key, draft);
        this.#last ??= last;
        this.#write();
      }
    }
  }

  /** Something was erased, here or on another device: a draft about it goes too, and so does one that holds it. */
  async dropErased(isGone: (key: string, draft: FormDraft) => Promise<boolean>): Promise<void> {
    for (const [key, draft] of [...this.#kept]) if (await isGone(key, draft).catch(() => false)) this.drop(key);
  }

  /** A draft with its try, or without one. With neither a try nor a value there is no draft. */
  #attempt(key: string, attempt: FormTry | null): void {
    const { values, began } = this.of(key) ?? { values: {}, began: {} };
    this.#put(key, { values, began, attempt });
  }

  #put(key: string, draft: FormDraft): void {
    const was = this.of(key);
    if (was !== null && same(was.values, draft.values) && same(was.began, draft.began) && was.attempt === draft.attempt) return;
    if (Object.keys(draft.values).length === 0 && draft.attempt === null) return this.drop(key);
    this.#kept.set(key, draft);
    this.#last = key;
    this.#write();
  }

  #write(): void {
    if (this.#erasing === 0) {
      const draft = this.#last === null ? null : this.of(this.#last);
      writeDevicePreference(FORM_DRAFT, draft === null ? null : JSON.stringify({ key: this.#last, ...draft }));
    }
    this.#tell();
  }

  #tell(): void {
    for (const listener of [...this.#listeners]) listener();
  }
}
