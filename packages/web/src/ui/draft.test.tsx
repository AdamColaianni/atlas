// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useDraft } from './draft.js';

afterEach(cleanup);

describe('a field that follows a saved value', () => {
  it('shows a saved value in the render it arrives in, never the old one beside it', () => {
    // Every render, as it would be drawn: the saved value it was given and what the field shows.
    const drawn: [string, string][] = [];
    const hook = renderHook(
      ({ saved }: { saved: string }) => {
        const field = useDraft(saved);
        drawn.push([saved, field.draft]);
        return field;
      },
      { initialProps: { saved: '' } },
    );
    // The value arrives from elsewhere (the host's answer), as the server address does on Settings.
    hook.rerender({ saved: 'https://atlas.example.com' });
    expect(hook.result.current.draft).toBe('https://atlas.example.com');
    expect(drawn.filter(([saved, shown]) => saved !== shown)).toEqual([]);
  });

  it('keeps what is being typed when a value arrives, and takes the value once the typing is sent or put back', () => {
    const hook = renderHook(({ saved }: { saved: string }) => useDraft(saved), { initialProps: { saved: 'first' } });
    act(() => hook.result.current.type('typing'));
    hook.rerender({ saved: 'second' });
    expect(hook.result.current.draft).toBe('typing');
    act(() => hook.result.current.restore());
    expect(hook.result.current.draft).toBe('second');
    // Sent and then saved as something else (the host tidied it): the field shows what was saved.
    act(() => hook.result.current.type('HTTPS://Atlas.Example.com/'));
    act(() => hook.result.current.send('HTTPS://Atlas.Example.com/', () => undefined));
    hook.rerender({ saved: 'https://atlas.example.com' });
    expect(hook.result.current.draft).toBe('https://atlas.example.com');
  });
});
