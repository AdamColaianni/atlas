/**
 * Whether the page was asked for the unstyled proof page (`?proof=1`), which
 * exists for working on the view models. This is the only thing the entry
 * reads from the address, and it lives here so that `main.tsx`, which handles
 * the development host's page key, never touches the URL at all.
 */
export function proofRequested(): boolean {
  return new URLSearchParams(globalThis.location?.search ?? '').get('proof') === '1';
}
