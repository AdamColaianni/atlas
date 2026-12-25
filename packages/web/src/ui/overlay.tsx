import { useId, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { CommandScope, useOverlay, type OverlayOptions } from '../index.js';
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
}: {
  title: string;
  submit: string;
  /** `changed` is what a form over something that exists sends: the rest may have been changed elsewhere since it opened. */
  save: (values: FormData, changed: Changed) => Promise<Outcome>;
  done?: () => void;
  footer?: ReactNode;
  disabled?: boolean;
  /** Something typed is held outside the form's fields now. */
  unsaved?: boolean;
  /** It only picks what to show. There is nothing to save, so nothing is lost by closing. */
  choosing?: boolean;
} & OverlayProps) {
  const action = useAction();
  const form = useRef<HTMLFormElement>(null);
  const opened = useRef<{ contents: string; values: Changed }>({ contents: '', values: {} });
  const [changed, setChanged] = useState(false);
  const [asked, setAsked] = useState(false);
  const compare = useCallback(() => {
    const now = !choosing && (unsaved || (!!form.current && contents(form.current) !== opened.current.contents));
    setChanged(now);
    if (!now) setAsked(false);
    return now;
  }, [choosing, unsaved]);
  useLayoutEffect(() => {
    if (form.current) opened.current = { contents: contents(form.current), values: values(form.current) };
  }, []);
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
        onChange={compare}
        onSubmit={(e) => {
          e.preventDefault();
          const { currentTarget } = e;
          const before = opened.current.values;
          const changes = Object.fromEntries(Object.entries(values(currentTarget)).filter(([name, value]) => before[name] !== value));
          const form = new FormData(currentTarget);
          void action.run(() => save(form, changes), done ?? close);
        }}
      >
        {children}
        {action.problem}
        {asked && changed && !action.uncertain && (
          <p className="note" role="status">
            These changes aren’t saved. Save or discard them.
          </p>
        )}
        <div className="btns">
          <Button onClick={close}>{changed ? 'Discard' : 'Cancel'}</Button>
          <Button className="pri" disabled={disabled || action.busy} type="submit">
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
  const ref = useModal<HTMLElement>(true, { modal: phone, onClose: close, keepFocus: keep && !phone });
  return (
    <section ref={ref} id="detail" tabIndex={-1} aria-label={label} role={phone ? 'dialog' : 'region'} aria-modal={phone || undefined}>
      <IconButton className="x" name="close" label="Close" onClick={close} />
      {phone && <CopyStatus />}
      {children}
    </section>
  );
}
