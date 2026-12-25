// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Broken, Loaded, code } from './boundary.js';

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const show = (of: ReturnType<typeof code<{ name: string }>>) =>
  render(
    <>
      <p>Navigation</p>
      <Loaded of={of} props={{ name: 'Trash' }} loading={<p>Loading…</p>} failed={(retry) => <Broken what="this screen" retry={retry} />} />
    </>,
  );

it('asks for code that did not arrive again on Retry, as often as it takes', async () => {
  let tries = 0;
  show(
    code<{ name: string }>(async () => {
      if (++tries < 3) throw new Error('Failed to fetch dynamically imported module');
      return { default: ({ name }) => <h1>{name}</h1> };
    }),
  );
  await screen.findByText(/Couldn’t show this screen/);
  expect(screen.getByText('Navigation')).toBeTruthy();
  fireEvent.click(screen.getByText('Retry'));
  await screen.findByText('Loading…');
  await screen.findByText(/Couldn’t show this screen/);
  fireEvent.click(screen.getByText('Retry'));
  await screen.findByRole('heading', { name: 'Trash' });
  expect(tries).toBe(3);
});

it('renders again on Retry after an error in the part itself', async () => {
  let broken = true;
  show(
    code<{ name: string }>(async () => ({
      default: ({ name }) => {
        if (broken) throw new Error('Cannot read properties of undefined');
        return <h1>{name}</h1>;
      },
    })),
  );
  await screen.findByText(/Couldn’t show this screen/);
  expect(document.body.textContent).not.toContain('Cannot read');
  broken = false;
  fireEvent.click(screen.getByText('Retry'));
  await screen.findByRole('heading', { name: 'Trash' });
});
