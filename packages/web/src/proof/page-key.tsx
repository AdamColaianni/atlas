import { useState, type ReactNode } from 'react';

/**
 * Development only, in a plain browser: asks for the page key the
 * development host printed in the terminal. The field is a password field so
 * the key is not shown on screen or offered by the browser's form history.
 */
export function PageKeyForm({ refused, onKey }: { readonly refused: boolean; readonly onKey: (text: string) => boolean }): ReactNode {
  const [text, setText] = useState('');
  const [bad, setBad] = useState(false);
  return (
    <form
      data-testid="page-key"
      onSubmit={(event) => {
        event.preventDefault();
        const taken = onKey(text);
        setBad(!taken);
        if (taken) setText('');
      }}
    >
      <h1>Atlas</h1>
      <p>
        This page reaches the local copy through the development host. Run <code>npm run dev -w @atlas/web</code> and paste the page key it prints.
      </p>
      {refused && <p role="alert">The development host refused that key. It prints a new one each time it starts.</p>}
      {bad && <p role="alert">That is not a page key. It looks like a long word, an @, and ws://127.0.0.1 with a port.</p>}
      <label>
        Page key <input type="password" autoComplete="off" spellCheck={false} value={text} onChange={(event) => setText(event.target.value)} />
      </label>{' '}
      <button type="submit">Connect</button>
    </form>
  );
}
