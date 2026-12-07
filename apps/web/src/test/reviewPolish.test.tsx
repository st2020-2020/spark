import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '../App';
import { ApiError } from '../api/errors';
import { createTestAdapter, type TestAdapter } from '../test-adapter/mockServer';

async function admin() {
  const api = createTestAdapter();
  await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
  return api;
}

function mount(api: TestAdapter, path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AppProviders api={api}>
        <AppRoutes />
      </AppProviders>
    </MemoryRouter>,
  );
}

function note(api: TestAdapter, text: string, extra: { original_url?: string } = {}) {
  return api.createCollection(
    {
      id: crypto.randomUUID(),
      document: {
        schema_version: 1,
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
      },
      intent: '',
      upload_ids: [],
      project_ids: [],
      tag_ids: [],
      ...extra,
    },
    `note-${text}`,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

it('trashes the selected notes one by one and keeps only the failed one selected for a retry', async () => {
  const api = await admin();
  const ui = userEvent.setup();
  const kept = await note(api, '批量甲');
  await note(api, '批量乙');
  await note(api, '批量丙');
  const trash = api.trashCollection.bind(api);
  vi.spyOn(api, 'trashCollection').mockImplementation(async (id, body) => {
    if (id === kept.id) {
      throw new ApiError({ status: 409, code: 'resource_conflict', message: '收藏已在别处修改' });
    }
    return trash(id, body);
  });

  mount(api, '/collections');
  await screen.findByText('批量甲');
  await ui.click(screen.getByRole('button', { name: '选择' }));
  const bar = screen.getByRole('region', { name: '批量操作' });
  await ui.click(within(bar).getByRole('checkbox', { name: '全选已加载' }));
  expect(within(bar).getByRole('status')).toHaveTextContent('已选 3 条');

  await ui.click(within(bar).getByRole('button', { name: '移入回收站' }));

  expect(await screen.findByText(/2 条已完成，1 条没有成功/)).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByText('批量乙')).not.toBeInTheDocument());
  expect(screen.queryByText('批量丙')).not.toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: '选择「批量甲」' })).toBeChecked();
  expect((await api.getCollection(kept.id)).deleted_at).toBeFalsy();
});

it('files the selected notes into a project and counts notes already in it as done', async () => {
  const api = await admin();
  const ui = userEvent.setup();
  const project = await api.createProject({ name: '批量项目', description: '', focus_points: [] }, 'bulk-project');
  const first = await note(api, '待归入一');
  const second = await api.createCollection(
    {
      id: crypto.randomUUID(),
      document: {
        schema_version: 1,
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '已在项目' }] }] },
      },
      intent: '',
      upload_ids: [],
      project_ids: [project.id],
      tag_ids: [],
    },
    'already-filed',
  );
  const decide = vi.spyOn(api, 'updateProjectDecisions');

  mount(api, '/collections');
  await screen.findByText('待归入一');
  await ui.click(screen.getByRole('button', { name: '选择' }));
  await ui.click(screen.getByRole('checkbox', { name: '选择「待归入一」' }));
  await ui.click(screen.getByRole('checkbox', { name: '选择「已在项目」' }));
  const bar = screen.getByRole('region', { name: '批量操作' });
  await ui.selectOptions(within(bar).getByRole('combobox', { name: '选择要加入的项目' }), project.id);
  await ui.click(within(bar).getByRole('button', { name: '加入' }));

  expect(await screen.findByText('已将 2 条加入「批量项目」')).toBeInTheDocument();
  expect(decide).toHaveBeenCalledTimes(1);
  expect(decide.mock.calls[0][0]).toBe(first.id);
  const filed = await api.getCollection(first.id);
  expect(filed.projects.some((p) => p.project_id === project.id)).toBe(true);
  expect((await api.getCollection(second.id)).projects).toHaveLength(1);
});

it('shows a note whose whole body is its link only as the link card', async () => {
  const api = await admin();
  const url = 'https://example.com/only/the/link';
  await note(api, url, { original_url: url });
  await note(api, `读这篇 ${url}`, { original_url: url });

  mount(api, '/collections');
  // The card's link shows a shortened address, so the full URL as text can only be a body line.
  const linkOnly = await screen.findByRole('article', { name: url });
  expect(within(linkOnly).queryByText(url)).not.toBeInTheDocument();
  expect(within(linkOnly).getAllByRole('link', { name: /example\.com/ }).length).toBeGreaterThan(0);
  expect(screen.getByText(`读这篇 ${url}`)).toBeInTheDocument();
});

it('lets the AI invite be dismissed and keeps it dismissed for this account', async () => {
  const api = await admin();
  const ui = userEvent.setup();
  const view = mount(api, '/inbox');
  const invite = await screen.findByRole('region', { name: 'AI 自动整理入口' });
  await ui.click(within(invite).getByRole('button', { name: '关闭 AI 整理提示' }));
  expect(screen.queryByRole('region', { name: 'AI 自动整理入口' })).not.toBeInTheDocument();

  view.unmount();
  mount(api, '/inbox');
  await screen.findByRole('region', { name: '快速收集' });
  expect(screen.queryByRole('region', { name: 'AI 自动整理入口' })).not.toBeInTheDocument();
});

it('remembers searches only after one is submitted and offers them while the box is empty', async () => {
  const api = await admin();
  const ui = userEvent.setup();
  await note(api, '找回测试');
  mount(api, '/collections');
  const box = await screen.findByPlaceholderText('搜索文字或网址…');
  expect(screen.queryByRole('group', { name: '最近搜索' })).not.toBeInTheDocument();

  await ui.type(box, '找回{Enter}');
  await ui.clear(box);
  const recent = await screen.findByRole('group', { name: '最近搜索' });
  await ui.click(within(recent).getByRole('button', { name: '找回' }));
  expect(box).toHaveValue('找回');
  expect(await screen.findByText(/搜索「找回」结果/)).toBeInTheDocument();
});
