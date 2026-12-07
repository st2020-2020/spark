import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '../App';
import { createTestAdapter } from '../test-adapter/mockServer';

let scrollY = 0;

beforeEach(() => {
  scrollY = 0;
  Object.defineProperty(window, 'scrollY', { configurable: true, get: () => scrollY });
  vi.spyOn(window, 'scrollTo').mockImplementation(((_x: number, y: number) => {
    scrollY = y;
  }) as typeof window.scrollTo);
});

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([false, true])('restores the list offset after opening a note (change sort first: %s)', async (changeSort) => {
  const api = createTestAdapter();
  await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
  await api.createCollection(
    {
      id: crypto.randomUUID(),
      document: {
        schema_version: 1,
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '滚动回归' }] }] },
      },
      intent: '',
      upload_ids: [],
      project_ids: [],
      tag_ids: [],
    },
    'scroll-note',
  );
  const ui = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/collections?q=滚动回归']}>
      <AppProviders api={api}>
        <AppRoutes />
      </AppProviders>
    </MemoryRouter>,
  );
  await screen.findByText('滚动回归');

  scrollY = 640;
  fireEvent.scroll(window);
  if (changeSort) {
    await ui.click(screen.getByRole('button', { name: '最近收藏' }));
    await screen.findByText('滚动回归');
  }
  await ui.click(screen.getByRole('link', { name: '查看详情：滚动回归' }));

  const back = await screen.findByRole('link', { name: '返回' });
  expect(window.scrollTo).toHaveBeenLastCalledWith(0, 0);
  expect(scrollY).toBe(0);

  await ui.click(back);
  await screen.findByText('滚动回归');
  expect(window.scrollTo).toHaveBeenLastCalledWith(0, 640);
});
