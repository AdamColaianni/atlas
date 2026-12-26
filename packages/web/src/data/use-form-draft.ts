import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { DraftField, FormSaved } from './form-drafts.js';
import { useAtlas } from './hooks.js';

type Values = Readonly<Record<string, string>>;
const NOTHING: Values = Object.freeze({});

export interface FormDraftControl {
  /** What was typed and not saved, by the form's own field names: only what differs from what the form began with. Begin the form with these over the saved values. */
  readonly values: Values;
  /** There is something typed and not saved. */
  readonly kept: boolean;
  /**
   * Each field of the draft beside `saved`, which is what the form would hold
   * now with nothing typed (the `before` of `keep`): the text typed, the text
   * saved now, and `changedSince`, true when another value was saved since
   * the draft was started. The form then shows both texts and lets the user
   * choose; it never saves the typed one without saying so.
   */
  fields(saved: Values): Readonly<Record<string, DraftField>>;
  /** The user saw the newer `saved` text of a field and keeps what was typed: `changedSince` is false again until the saved value changes once more. To take the saved text, put it in the field. */
  keepTyped(name: string, saved: string): void;
  /** At each change. `before`: what the form would hold with nothing typed. `now`: what it holds. Equal again, there is no draft. */
  keep(before: Values, now: Values): void;
  /** Cancel or Discard was pressed. Closing the form any other way keeps the draft. */
  drop(): void;
  /**
   * Runs the save, and drops the draft once it is saved. `now`: everything in
   * the form. Pass `opId` on to an action that makes something, so that it is
   * made once, also when the app was closed before the answer came.
   */
  submit<T extends FormSaved>(now: Values, save: (opId: string) => Promise<T>): Promise<T>;
}

/** The draft of one form (`formKey`). It survives closing the form and the app, never syncs, and goes when it is saved, cancelled, or what it is about is erased. */
export function useFormDraft(key: string): FormDraftControl {
  const { forms } = useAtlas();
  const draft = useSyncExternalStore(
    forms.subscribe,
    useCallback(() => forms.of(key), [forms, key]),
  );
  return useMemo(() => {
    const values = draft?.values ?? NOTHING;
    return {
      values,
      kept: Object.keys(values).length > 0,
      fields: (saved) => forms.fields(key, saved),
      keepTyped: (name, saved) => forms.keepTyped(key, name, saved),
      keep: (before, now) => forms.keep(key, before, now),
      drop: () => forms.drop(key),
      submit: (now, save) => forms.submit(key, now, save),
    };
  }, [forms, key, draft]);
}
