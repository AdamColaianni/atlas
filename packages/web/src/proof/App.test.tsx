// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ROUTE_NAMES, formatHash, type Route } from '../routing/routes.js';
import { Router } from '../routing/router.js';
import { createWorld, type World } from '../test/world.js';
import { App } from './App.js';

/** The bare proof page: every route renders its view model, and actions round-trip to core. */

let world: World;
beforeEach(() => {
  world = createWorld();
  window.location.hash = '';
});
afterEach(() => {
  cleanup();
  world.close();
});

const show = (): void => void render(<App runtime={world.runtime} router={new Router(window)} />);
const go = async (route: Route, selected: string | null = null): Promise<void> => {
  window.location.hash = formatHash(route, selected);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
  await waitFor(() => expect(screen.getByRole('main').textContent).not.toContain('Loading'));
};

describe('the proof page', () => {
  it('renders a read and round-trips an operation, with undo', async () => {
    show();
    const list = await screen.findByTestId('do-next');
    expect(within(list).getByText('Build the raised bed')).toBeTruthy();
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);

    fireEvent.click(within(list).getAllByText('Finish')[0] as HTMLElement);
    await waitFor(() => expect(within(screen.getByTestId('do-next')).getAllByRole('listitem')).toHaveLength(1));
    expect(screen.getByTestId('outcome').textContent).toBe('Finish: done');
    expect((await world.facade.read('getNode', { nodeId: world.ids.items.raisedBed })).node.status).toBe('done');

    fireEvent.click(within(screen.getByTestId('undo')).getByText('Undo markDone'));
    await waitFor(() => expect(within(screen.getByTestId('do-next')).getAllByRole('listitem')).toHaveLength(2));
    expect(screen.queryByTestId('undo')).toBeNull();
  });

  it('shows a refusal with its code and throws nothing', async () => {
    show();
    await go({ name: 'settings' });
    const form = screen.getByText('Set Do next limit', { selector: 'button' }).closest('form') as HTMLFormElement;
    fireEvent.change(within(form).getByRole('textbox'), { target: { value: '999' } });
    fireEvent.submit(form);
    await waitFor(() => expect(screen.getByTestId('outcome').textContent).toMatch(/^Set Do next limit: refused \(invalid_input\)/));
    expect(screen.getByTestId('do-next-limit').textContent).toBe('5');
  });

  it('has one screen for every route in the table', async () => {
    const { ids } = world;
    show();
    await screen.findByTestId('do-next');
    const routes: Record<(typeof ROUTE_NAMES)[number], Route> = {
      next: { name: 'next' },
      timeline: { name: 'timeline' },
      inbox: { name: 'inbox' },
      lists: { name: 'lists', listId: ids.lists.errands },
      types: { name: 'types', type: 'project' },
      areas: { name: 'areas' },
      tree: { name: 'tree', areaId: ids.areas.bike, topicId: ids.topics.rides },
      area: { name: 'area', areaId: ids.areas.garden },
      search: { name: 'search', query: 'tire' },
      changes: { name: 'changes' },
      periods: { name: 'periods' },
      people: { name: 'people', personId: ids.items.maria },
      trash: { name: 'trash' },
      settings: { name: 'settings' },
    };
    const expected: Record<(typeof ROUTE_NAMES)[number], string> = {
      next: 'Build the raised bed',
      timeline: 'Spring 2027',
      inbox: 'new bell for the bike',
      lists: 'Weekend errands',
      types: 'Spring planting',
      areas: 'Community choir',
      tree: 'River loop with Ines',
      area: 'Start tomato seeds indoors',
      search: 'Replace the rear',
      changes: 'Not kept',
      periods: 'Summer 2027',
      people: 'Open work with Maria',
      trash: 'Old seed catalog order',
      settings: 'local bike shop',
    };
    for (const name of ROUTE_NAMES) {
      await go(routes[name]);
      const main = screen.getByRole('main');
      expect(main.querySelector('[role="alert"]'), name).toBeNull();
      expect(main.textContent, name).toContain(expected[name]);
    }
  });

  it('keeps the open item in the address, and closes it with Escape', async () => {
    const { ids } = world;
    window.location.hash = formatHash({ name: 'area', areaId: ids.areas.bike }, ids.items.rearTire);
    show();
    const panel = await screen.findByTestId('detail');
    await within(panel).findByRole('heading', { name: 'Replace the rear tire' });
    expect(within(panel).getByText(/Bike › Maintenance › Replace the rear tire/)).toBeTruthy();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('detail')).toBeNull());
    expect(window.location.hash).toBe(`#a/${ids.areas.bike}`);
  });

  it('captures from the keyboard: c opens, a match is offered, "same" counts it', async () => {
    const { ids } = world;
    show();
    await screen.findByTestId('do-next');
    fireEvent.keyDown(document.body, { key: 'c' });
    const dialog = await screen.findByTestId('capture');
    const text = within(dialog).getByTestId('capture-text');
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.change(text, { target: { value: 'rear tire' } });
    // Typing `c` in the field types; it opens nothing and answers nothing.
    fireEvent.keyDown(text, { key: 'c' });
    const matches = within(dialog).getByTestId('capture-matches');
    await within(matches).findByText(/Replace the rear tire/);
    fireEvent.click(within(matches).getAllByText('Same')[0] as HTMLElement);
    await waitFor(() => expect(screen.queryByTestId('capture')).toBeNull());
    expect((await world.facade.read('getNode', { nodeId: ids.items.rearTire })).node.repeatCount).toBe(1);
    expect(await world.facade.read('listInbox')).toHaveLength(3);
  });

  it('shows only a small mark for sync, and no counts', async () => {
    show();
    await screen.findByTestId('do-next');
    await waitFor(() => expect(screen.getByTestId('sync-mark').textContent).toBe('Offline'));
    expect(document.body.textContent).not.toMatch(/pending|queued|held/i);
  });
});
