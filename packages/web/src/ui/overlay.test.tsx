// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { facadeError } from '../index.js';
import { providers } from '../test/render.js';
import { createWorld, type World } from '../test/world.js';
import { Dialog, Editor, SidePanel, type Changed } from './overlay.js';
import type { Outcome } from './feedback.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  world.close();
});
const show = (ui: React.ReactNode) => render(ui, { wrapper: providers(world.runtime) });
const escape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
const behind = () => fireEvent.click(document.querySelector('.modal')!);
const field = () => screen.getByLabelText<HTMLInputElement>('Name');
const type = (value: string) => fireEvent.change(field(), { target: { value } });
const press = (label: string) => fireEvent.click(screen.getByText(label, { selector: 'button' }));

describe('a dialog that saves a form', () => {
  const saves: { name: FormDataEntryValue | null; changed: Changed }[] = [];
  const close = vi.fn();
  let outcome: Outcome = null;
  beforeEach(() => {
    saves.length = 0;
    outcome = null;
    close.mockClear();
  });
  function Form() {
    const [filter, setFilter] = useState('');
    return (
      <Editor
        title="Edit"
        submit="Save"
        close={close}
        save={async (values, changed) => {
          saves.push({ name: values.get('name'), changed });
          return outcome;
        }}
      >
        <label>
          Name
          <input name="name" defaultValue="Old name" />
        </label>
        <input name="note" aria-label="Note" defaultValue="Old note" />
        <input aria-label="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </Editor>
    );
  }

  it.each([
    ['Escape', escape],
    ['a click behind it', behind],
  ])('stays open on %s once something was typed, says so, and keeps the text', (_, leave) => {
    show(<Form />);
    type('New name');
    leave();
    leave();
    expect(close).not.toHaveBeenCalled();
    expect(field().value).toBe('New name');
    expect(screen.getByText(/aren’t saved/).getAttribute('role')).toBe('status');
    press('Discard');
    expect(close).toHaveBeenCalledTimes(1);
    expect(saves).toEqual([]);
  });

  it.each([
    ['Escape', escape],
    ['a click behind it', behind],
    ['Cancel', () => press('Cancel')],
  ])('closes on %s when nothing was changed', (_, leave) => {
    show(<Form />);
    leave();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes again once the text is put back, and does not count a filter as a change', () => {
    show(<Form />);
    type('New name');
    escape();
    type('Old name');
    expect(screen.queryByText(/aren’t saved/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Filter'), { target: { value: 'gar' } });
    expect(screen.getByText('Cancel')).toBeTruthy();
    escape();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('hands over only the fields that were changed', async () => {
    outcome = { ok: true, batchId: null };
    show(<Form />);
    type('');
    await act(async () => press('Save'));
    expect(saves).toEqual([{ name: '', changed: { name: '' } }]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps the text and says the change may have applied when no answer comes', async () => {
    outcome = { ok: false, error: facadeError('timeout', 'No answer.'), uncertain: true };
    show(<Form />);
    type('New name');
    await act(async () => press('Save'));
    escape();
    expect(close).not.toHaveBeenCalled();
    expect(field().value).toBe('New name');
    expect(screen.getByText(/may have applied/)).toBeTruthy();
    // It may be saved, so the dialog does not claim that it is not.
    expect(screen.queryByText(/aren’t saved/)).toBeNull();
    press('Discard');
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('the page behind an overlay', () => {
  const inert = (id: string) => document.getElementById(id)!.closest('[inert]') !== null;
  function Page() {
    const [open, setOpen] = useState(0);
    return (
      <>
        <button id="opener" onClick={() => setOpen(1)}>
          Open
        </button>
        {open > 0 && (
          <Dialog title="First" close={() => setOpen(0)}>
            <button id="inner" onClick={() => setOpen(2)}>
              Open another
            </button>
          </Dialog>
        )}
        {open > 1 && (
          <Dialog title="Second" close={() => setOpen(1)}>
            <button id="last">Last</button>
          </Dialog>
        )}
      </>
    );
  }

  it('is inert under each dialog, and live again before focus goes back to it', () => {
    // A browser ignores focus() on an inert element, and jsdom does not: so note what was inert when it was asked for.
    const refused: string[] = [];
    const real = HTMLElement.prototype.focus;
    vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options) {
      if (this.closest('[inert]')) refused.push(this.id);
      else real.call(this, options);
    });
    show(<Page />);
    const go = (id: string) => {
      act(() => document.getElementById(id)!.focus());
      fireEvent.click(document.getElementById(id)!);
    };
    go('opener');
    expect([inert('opener'), inert('inner')]).toEqual([true, false]);
    go('inner');
    expect([inert('opener'), inert('inner'), inert('last')]).toEqual([true, true, false]);
    escape();
    expect([inert('opener'), inert('inner')]).toEqual([true, false]);
    expect(document.activeElement?.id).toBe('inner');
    escape();
    expect(document.querySelector('[inert]')).toBeNull();
    expect(document.activeElement?.id).toBe('opener');
    expect(refused).toEqual([]);
  });

  it('is inert behind the phone’s sheet, with the shade still there to tap, and live beside the desktop’s panel', () => {
    const page = (phone: boolean) => (
      <div className="app">
        <div className="shade" id="shade" />
        <main>
          <div id="view" />
          <SidePanel phone={phone} close={() => {}}>
            <button id="control">Save</button>
          </SidePanel>
        </main>
      </div>
    );
    const { rerender } = show(page(true));
    expect([inert('view'), inert('control'), inert('shade')]).toEqual([true, false, false]);
    rerender(page(false));
    expect(document.querySelector('[inert]')).toBeNull();
  });
});
