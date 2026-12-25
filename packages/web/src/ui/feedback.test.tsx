// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { facadeError } from '../index.js';
import { Problem } from './feedback.js';

afterEach(cleanup);
it('distinguishes unanswered writes from refusals and does not offer a retry', () => {
  const { rerender } = render(<Problem failure={{ error: facadeError('do_next_full', 'Do next holds 5 at most.'), uncertain: false }} />);
  expect(screen.getByRole('status').textContent).toBe('Do next is full. Finish or remove one first.');
  rerender(<Problem failure={{ error: facadeError('timeout', 'Timeout'), uncertain: true }} />);
  expect(screen.getByRole('status').textContent).toContain('may have applied');
  expect(screen.queryByRole('button')).toBeNull();
});
