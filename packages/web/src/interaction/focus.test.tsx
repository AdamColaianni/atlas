// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { OverlayStack } from './focus.js';
import { CommandScope, InteractionProvider, useCommand, useModalOpen, useOverlay } from './interaction.js';

afterEach(cleanup);

function Dialog({ name, onClose, modal = true }: { readonly name: string; readonly onClose: () => void; readonly modal?: boolean }): ReactNode {
  const ref = useOverlay<HTMLDivElement>(true, { onClose, modal });
  return (
    <div ref={ref} role="dialog" aria-label={name} tabIndex={-1}>
      <button>{name} first</button>
      <input aria-label={`${name} field`} />
      <button>{name} last</button>
    </div>
  );
}

function Page(): ReactNode {
  const [open, setOpen] = useState<readonly string[]>([]);
  const [log, setLog] = useState<readonly string[]>([]);
  const modal = useModalOpen();
  useCommand('capture.open', () => setOpen((now) => [...now, 'outer']));
  useCommand('item.schedule', () => setLog((now) => [...now, 'done']));
  const close = (name: string): void => setOpen((now) => now.filter((one) => one !== name));
  return (
    <>
      <main data-inert={modal}>
        <button onClick={() => setOpen(['outer'])}>Open</button>
        <input aria-label="page field" />
        <output>{log.join(',')}</output>
      </main>
      {open.includes('outer') && (
        <CommandScope>
          <Dialog name="outer" onClose={() => close('outer')} />
          <button onClick={() => setOpen(['outer', 'inner'])}>More</button>
        </CommandScope>
      )}
      {open.includes('inner') && <Dialog name="inner" onClose={() => close('inner')} />}
    </>
  );
}

const key = (name: string, init: KeyboardEventInit = {}): boolean => fireEvent.keyDown(document.activeElement ?? document.body, { key: name, ...init });

describe('overlays and focus', () => {
  it('moves focus in on open, traps Tab, closes on Escape, and puts focus back', () => {
    render(
      <InteractionProvider>
        <Page />
      </InteractionProvider>,
    );
    const opener = screen.getByText('Open');
    opener.focus();
    fireEvent.click(opener);
    expect(document.activeElement).toBe(screen.getByText('outer first'));
    expect(screen.getByRole('main').getAttribute('data-inert')).toBe('true');

    // Tab from the last stop wraps to the first, and Shift+Tab back.
    screen.getByText('outer last').focus();
    key('Tab');
    expect(document.activeElement).toBe(screen.getByText('outer first'));
    key('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(screen.getByText('outer last'));

    // Focus that lands behind a modal is brought back.
    act(() => screen.getByLabelText('page field').focus());
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);

    key('Escape');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(screen.getByRole('main').getAttribute('data-inert')).toBe('false');
  });

  it('Escape closes only the top overlay, even while typing in it', () => {
    render(
      <InteractionProvider>
        <Page />
      </InteractionProvider>,
    );
    fireEvent.click(screen.getByText('Open'));
    fireEvent.click(screen.getByText('More'));
    expect(screen.getAllByRole('dialog')).toHaveLength(2);
    screen.getByLabelText('inner field').focus();
    key('Escape');
    expect(screen.getAllByRole('dialog').map((dialog) => dialog.getAttribute('aria-label'))).toEqual(['outer']);
    key('Escape');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Escape with nothing to close takes the focus from whatever has it', async () => {
    render(
      <InteractionProvider>
        <Page />
      </InteractionProvider>,
    );
    for (const element of [screen.getByLabelText('page field'), screen.getByText('Open')]) {
      element.focus();
      key('Escape', { isComposing: true });
      await Promise.resolve();
      expect(document.activeElement).toBe(element);
      key('Escape');
      await Promise.resolve();
      expect(document.activeElement).toBe(document.body);
    }
  });

  it('fires no shortcut while typing in a field, and runs it from the page', () => {
    render(
      <InteractionProvider>
        <Page />
      </InteractionProvider>,
    );
    const field = screen.getByLabelText('page field');
    field.focus();
    expect(key('s')).toBe(true);
    expect(key('c')).toBe(true);
    expect(screen.getByRole('status').textContent).toBe('');
    expect(screen.queryByRole('dialog')).toBeNull();

    field.blur();
    // Handled: the browser's default is prevented.
    expect(key('s')).toBe(false);
    expect(screen.getByRole('status').textContent).toBe('done');
    key('c');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('runs no command of the page behind an open dialog', () => {
    render(
      <InteractionProvider>
        <Page />
      </InteractionProvider>,
    );
    fireEvent.click(screen.getByText('Open'));
    key('s');
    expect(screen.getByRole('status').textContent).toBe('');
    key('Escape');
    key('s');
    expect(screen.getByRole('status').textContent).toBe('done');
  });
});

function Modal({ onClose }: { readonly onClose: () => void }): ReactNode {
  // A modal dialog with no `CommandScope` of its own.
  const ref = useOverlay<HTMLDivElement>(true, { onClose, modal: true });
  return (
    <div ref={ref} role="dialog" aria-label="bare" tabIndex={-1}>
      <button>inside</button>
    </div>
  );
}

function BarePage(): ReactNode {
  const [open, setOpen] = useState(false);
  const [log, setLog] = useState<readonly string[]>([]);
  useCommand('item.schedule', () => setLog((now) => [...now, 'done']));
  useCommand('item.trash', () => setLog((now) => [...now, 'trash']));
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      <output>{log.join(',')}</output>
      {open && <Modal onClose={() => setOpen(false)} />}
    </>
  );
}

describe('a modal overlay and the page\'s shortcuts', () => {
  it('blocks them by being modal, with no command scope of its own', () => {
    render(
      <InteractionProvider>
        <BarePage />
      </InteractionProvider>,
    );
    fireEvent.click(screen.getByText('Open'));
    key('s');
    // `d d` deletes to the trash.
    key('d');
    key('d');
    expect(screen.getByRole('status').textContent).toBe('');
    key('Escape');
    expect(screen.queryByRole('dialog')).toBeNull();
    key('s');
    expect(screen.getByRole('status').textContent).toBe('done');
  });

  it('a held key and a failed sequence run nothing on the page either', () => {
    render(
      <InteractionProvider>
        <BarePage />
      </InteractionProvider>,
    );
    key('s');
    key('s', { repeat: true });
    key('s', { repeat: true });
    expect(screen.getByRole('status').textContent).toBe('done');
    key('g');
    key('s');
    expect(screen.getByRole('status').textContent).toBe('done');
  });
});

describe('the overlay stack on its own', () => {
  it('puts focus back where it came from when overlays close in the order they opened', () => {
    document.body.innerHTML =
      '<button id="start">start</button><div id="a" tabindex="-1"><button id="in-a">a</button></div><div id="b" tabindex="-1"><button id="in-b">b</button></div>';
    const stack = new OverlayStack(document);
    const start = document.getElementById('start') as HTMLElement;
    start.focus();
    const closeA = stack.open(document.getElementById('a') as HTMLElement, { onClose: () => undefined, modal: true });
    expect(document.activeElement?.id).toBe('in-a');
    // B is opened from inside A.
    const closeB = stack.open(document.getElementById('b') as HTMLElement, { onClose: () => undefined, modal: true });
    expect(document.activeElement?.id).toBe('in-b');
    // A closes first (its data went away, say), and leaves the page.
    closeA();
    document.getElementById('a')?.remove();
    expect(document.activeElement?.id).toBe('in-b');
    closeB();
    // Not lost on <body>: back where A was opened from.
    expect(document.activeElement).toBe(start);
  });

  it('falls back to what is on top when the place to return to is gone', () => {
    document.body.innerHTML =
      '<div id="a" tabindex="-1"><button id="opener">open b</button><button id="other">other</button></div><div id="b" tabindex="-1"><button id="in-b">b</button></div>';
    const stack = new OverlayStack(document);
    stack.open(document.getElementById('a') as HTMLElement, { onClose: () => undefined, modal: true });
    const opener = document.getElementById('opener') as HTMLElement;
    opener.focus();
    const closeB = stack.open(document.getElementById('b') as HTMLElement, { onClose: () => undefined, modal: true });
    opener.remove();
    closeB();
    expect((document.getElementById('a') as HTMLElement).contains(document.activeElement)).toBe(true);
  });

  it('Escape in a field that is not part of a panel beside the page leaves the panel open', () => {
    document.body.innerHTML = '<input id="search" /><div id="panel" tabindex="-1"><input id="title" /></div><div id="dialog" tabindex="-1"><button>x</button></div>';
    const stack = new OverlayStack(document);
    let closed = 0;
    const closePanel = stack.open(document.getElementById('panel') as HTMLElement, { onClose: () => closed++, keepFocus: true });
    const search = document.getElementById('search') as HTMLElement;
    expect(stack.handleKey({ key: 'Escape', target: search })).toBe(false);
    expect(closed).toBe(0);
    // In the panel's own field, and from no field at all, it closes.
    expect(stack.handleKey({ key: 'Escape', target: document.getElementById('title') })).toBe(true);
    expect(stack.handleKey({ key: 'Escape', target: document.body })).toBe(true);
    expect(closed).toBe(2);
    // Cancelling a composition is not closing.
    expect(stack.handleKey({ key: 'Escape', target: document.getElementById('title'), isComposing: true })).toBe(false);
    expect(closed).toBe(2);
    closePanel();
    // A modal dialog owns Escape wherever focus is.
    let dialogClosed = 0;
    stack.open(document.getElementById('dialog') as HTMLElement, { onClose: () => dialogClosed++, modal: true });
    expect(stack.handleKey({ key: 'Escape', target: search })).toBe(true);
    expect(dialogClosed).toBe(1);
  });


  it('returns focus only when it is still inside what closed', () => {
    document.body.innerHTML = '<button id="a">a</button><button id="b">b</button><div id="box" tabindex="-1"><button id="in">in</button></div>';
    const stack = new OverlayStack(document);
    const a = document.getElementById('a') as HTMLElement;
    const b = document.getElementById('b') as HTMLElement;
    const box = document.getElementById('box') as HTMLElement;
    a.focus();
    const close = stack.open(box, { onClose: () => undefined });
    expect(document.activeElement?.id).toBe('in');
    expect(stack.depth).toBe(1);
    expect(stack.isTop(box)).toBe(true);
    // The user clicked elsewhere before it closed: focus stays where they put it.
    b.focus();
    close();
    expect(document.activeElement).toBe(b);
    expect(stack.depth).toBe(0);
    close();
    expect(stack.closeTop()).toBe(false);
  });

  it('leaves focus alone for a panel that opens beside the work', () => {
    document.body.innerHTML = '<button id="a">a</button><div id="box" tabindex="-1"><button id="in">in</button></div>';
    const stack = new OverlayStack(document);
    const a = document.getElementById('a') as HTMLElement;
    a.focus();
    let asked = 0;
    stack.open(document.getElementById('box') as HTMLElement, { onClose: () => asked++, keepFocus: true });
    expect(document.activeElement).toBe(a);
    expect(stack.modalOpen).toBe(false);
    // Not modal: Tab is the browser's.
    expect(stack.handleKey({ key: 'Tab' })).toBe(false);
    expect(stack.handleKey({ key: 'Escape' })).toBe(true);
    expect(asked).toBe(1);
  });
});
