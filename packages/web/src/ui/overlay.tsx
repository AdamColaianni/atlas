import { useId, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useFormDraft, type MakeOptions, CommandScope, useOverlay, type OverlayOptions } from '../index.js';
import { Button, IconButton } from './controls.js';
import { CopyStatus, useAction, type Outcome } from './feedback.js';

/** How many open overlays hold each element inert: a dialog over a dialog shares the page behind them. */
const held = new WeakMap<Element, number>();
function setHeld(element: Element, by: 1 | -1) {
  const count = (held.get(element) ?? 0) + by;
  held.set(element, count);
  element.toggleAttribute('inert', count > 0);
}
/** Makes everything outside the container inert. The shade stays live: a tap on it closes the sheet. */
function holdBackground(container: Element) {
  const outside: Element[] = [];
  for (let inside = container; inside.parentElement && inside !== document.body; inside = inside.parentElement)
    for (const other of inside.parentElement.children) if (other !== inside && !other.matches('.shade, script, style')) outside.push(other);
  for (const element of outside) setHeld(element, 1);
  return () => {
    for (const element of outside) setHeld(element, -1);
  };
}

/** `useOverlay`, with the page behind a modal one made inert for as long as the stack holds it open. */
export function useModal<E extends HTMLElement>(open: boolean, options: OverlayOptions): RefObject<E | null> {
  const ref = useOverlay<E>(open, options);
  const release = useRef<(() => void) | null>(null);
  const modal = open && options.modal === true;
  // The order matters both ways, since an inert element cannot take focus. This runs after useOverlay's own effect, so the
  // stack has noted the opener. A layout effect's cleanup runs before the stack gives focus back to that opener.
  useEffect(() => {
    if (modal && ref.current) release.current = holdBackground(ref.current);
  }, [modal, ref]);
  useLayoutEffect(
    () => () => {
      release.current?.();
      release.current = null;
    },
    [modal],
  );
  return ref;
}

type OverlayProps = { children: ReactNode; close: () => void };
export function Dialog({
  title,
  children,
  close,
  initial,
  withClose = false,
}: { title: string; initial?: () => HTMLElement | null; withClose?: boolean } & OverlayProps) {
  const id = useId();
  const ref = useModal<HTMLDivElement>(true, { modal: true, onClose: close, initialFocus: initial });
  return createPortal(
    <div
      className="modal on"
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div ref={ref} tabIndex={-1} role="dialog" aria-labelledby={id} aria-modal="true" className="dlg">
        {withClose && <IconButton name="close" label="Close" className="x" onClick={close} />}
        <h3 id={id}>{title}</h3>
        <CopyStatus />
        <CommandScope>{children}</CommandScope>
      </div>
    </div>,
    document.body,
  );
}

/** What the form would save. Fields without a name (a filter) are not part of it, and an empty one is the same as none. */
function contents(form: HTMLFormElement) {
  const unfinished = Array.from(form.querySelectorAll('input'), (field) => (field.validity.badInput ? field.name : '')).join('');
  return JSON.stringify([unfinished, ...Array.from(new FormData(form)).filter(([, value]) => value !== '')]);
}

/** The fields that no longer hold what they held when the form opened, by name. */
export type Changed = Readonly<Record<string, string>>;
/** For a save that finds nothing changed: there is nothing to run, and the dialog closes. */
export const UNCHANGED: Outcome = { ok: true, batchId: null };
const values = (form: HTMLFormElement) => Object.fromEntries(Array.from(new FormData(form), ([name, value]) => [name, String(value)]));

/**
 * A dialog that saves a form. What was typed goes only when it is saved or
 * discarded: with changes in the form, Cancel reads Discard, and Escape or
 * a click behind the dialog leaves it open and says the changes are unsaved.
 * Without changes, all three close it.
 */
export function Editor({
  title,
  submit,
  children,
  close,
  save,
  done,
  footer,
  disabled = false,
  unsaved = false,
  choosing = false,
  draftKey,
  saved,
  fields,
}: {
  title: string;
  submit: string;
  /** Only opted-in editors store a draft. Controlled choices supply their own saved and current values. */
  draftKey?: string;
  /** The latest values from the copy, if it can refresh while the form is open. */
  saved?: Changed;
  fields?: {
    before: Changed;
    now: Changed;
    /** Controlled fields apply the saved choice in their own state, and show names for ids. */
    restore?: (name: string, value: string) => void;
    display?: (name: string, value: string) => string;
  };
  /** `changed` is what a form over something that exists sends: the rest may have been changed elsewhere since it opened. */
  save: (values: FormData, changed: Changed, options: MakeOptions) => Promise<Outcome>;
  done?: () => void;
  footer?: ReactNode;
  disabled?: boolean;
  /** Something typed is held outside the form's fields now. */
  unsaved?: boolean;
  /** It only picks what to show. There is nothing to save, so nothing is lost by closing. */
  choosing?: boolean;
} & OverlayProps) {
  const action = useAction();
  const draft = useFormDraft(draftKey ?? '');
  const form = useRef<HTMLFormElement>(null);
  const snapshot = (element: HTMLFormElement) => ({ ...values(element), ...fields?.now });
  const last = useRef('');
  const keep = () => {
    if (!draftKey || !form.current || action.busy) return;
    const now = snapshot(form.current);
    const text = JSON.stringify(now);
    if (text === last.current) return;
    last.current = text;
    draft.keep(opened.current.values, now);
  };
  const opened = useRef<{ contents: string; values: Changed }>({ contents: '', values: {} });
  const [restored] = useState(!!draftKey && draft.kept);
  const [changed, setChanged] = useState(false);
  const labels = useRef(new Map<string, string>());
  const conflicts = draftKey && opened.current.contents
    ? Object.entries(draft.fields({ ...opened.current.values, ...saved })).filter(([, field]) => field.changedSince)
    : [];
  const display = (name: string, value: string) => (fields?.display?.(name, value) ?? value) || '—';
  function decide(name: string, saved: string, mine: boolean) {
    // A later change to the same field must be reviewed again.
    opened.current.values = { ...opened.current.values, [name]: saved };
    if (mine) {
      draft.keepTyped(name, saved);
      return;
    }
    if (fields && name in fields.now) {
      fields.restore?.(name, saved);
      return;
    }
    const input = form.current?.elements.namedItem(name);
    if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement || input instanceof HTMLSelectElement) {
      input.value = saved;
      keep();
      compare();
    }
  }
  const [asked, setAsked] = useState(false);
  const compare = useCallback(() => {
    const now = !choosing && (unsaved || (!!draftKey && draft.kept) || (!!form.current && contents(form.current) !== opened.current.contents));
    setChanged(now);
    if (!now) setAsked(false);
    return now;
  }, [choosing, unsaved, draftKey, draft.kept]);
  useLayoutEffect(() => {
    const element = form.current;
    if (!element || opened.current.contents) return;
    // Compare saves with the original values, including when the form opens with a draft.
    opened.current = { contents: contents(element), values: { ...values(element), ...fields?.before } };
    if (!draftKey) return;
    for (const field of element.elements) {
      if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) {
        const label = field.labels?.[0]?.firstChild?.textContent?.trim();
        if (label) labels.current.set(field.name, label);
      }
    }
    for (const [name, value] of Object.entries(draft.values)) {
      if (fields && name in fields.now) continue;
      const input = element.elements.namedItem(name);
      if (input instanceof HTMLTextAreaElement || input instanceof HTMLSelectElement ||
          (input instanceof HTMLInputElement && input.type !== 'radio' && input.type !== 'checkbox')) input.value = value;
    }
    last.current = JSON.stringify(snapshot(element));
    compare();
  }, []);
  useLayoutEffect(keep);
  // A field can come, go, or be filled in by a press on something that is not a field.
  useEffect(() => void compare());
  return (
    <Dialog
      title={title}
      close={() => {
        if (compare()) setAsked(true);
        else close();
      }}
    >
      <form
        ref={form}
        className="confirm period-form editor"
        onChange={() => { keep(); compare(); }}
        onSubmit={(e) => {
          e.preventDefault();
          if (conflicts.length) return;
          const { currentTarget } = e;
          const before = opened.current.values;
          const now = snapshot(currentTarget);
          const changes = Object.fromEntries(Object.entries(now).filter(([name, value]) => before[name] !== value));
          const form = new FormData(currentTarget);
          void action.run(() => draftKey
            ? draft.submit(now, (opId) => save(form, changes, { opId }))
            : save(form, changes, {}), done ?? close);
        }}
      >
        {conflicts.map(([name, field]) => (
          <section className="draft-conflict" key={name} aria-label={'Choose a version · ' + (labels.current.get(name) ?? 'Item')}>
            <b>{labels.current.get(name) ?? 'Item'}</b>
            <div>This was changed since you started typing.</div>
            <div className="meta">Your draft</div>
            <div className="draft-text" tabIndex={0}>{display(name, field.typed)}</div>
            <div className="meta">Saved text</div>
            <div className="draft-text" tabIndex={0}>{display(name, field.saved)}</div>
            <div className="btns">
              <Button onClick={() => decide(name, field.saved, true)}>Keep mine</Button>
              <Button onClick={() => decide(name, field.saved, false)}>Use saved</Button>
            </div>
          </section>
        ))}
        {children}
        {action.problem}
        {asked && changed && !action.uncertain && (
          <p className="note" role="status">
            These changes aren’t saved. Save or discard them.
          </p>
        )}
        <div className="btns">
          <Button onClick={() => { if (draftKey) draft.drop(); close(); }}>{changed || restored ? 'Discard' : 'Cancel'}</Button>
          <Button className="pri" disabled={disabled || !!conflicts.length || action.busy} type="submit">
            {submit}
          </Button>
        </div>
        {footer}
      </form>
    </Dialog>
  );
}

export function SidePanel({
  phone,
  children,
  close,
  label = 'Item details',
  keepFocus = false,
}: OverlayProps & { phone: boolean; label?: string; /** It opened by itself: typing goes on where it was. */ keepFocus?: boolean }) {
  const [keep] = useState(keepFocus);
  // The panel itself takes the focus, not its Close button, which Space would press.
  const ref: RefObject<HTMLElement | null> = useModal<HTMLElement>(true, { modal: phone, onClose: close, keepFocus: keep && !phone, initialFocus: () => ref.current });
  return (
    <section ref={ref} id="detail" tabIndex={-1} aria-label={label} role={phone ? 'dialog' : 'region'} aria-modal={phone || undefined}>
      <IconButton className="x" name="close" label="Close" onClick={close} />
      {phone && <CopyStatus />}
      {children}
    </section>
  );
}
