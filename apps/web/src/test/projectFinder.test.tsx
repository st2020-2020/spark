import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppProviders, AppRoutes } from '../App';
import type { SparkApi } from '../api/client';
import { ApiError } from '../api/errors';
import { createTestAdapter } from '../test-adapter/mockServer';

async function session() {
  const api = createTestAdapter();
  await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
  return api;
}

function directory(api: SparkApi) {
  render(
    <MemoryRouter initialEntries={['/projects']}>
      <AppProviders api={api}><AppRoutes /></AppProviders>
    </MemoryRouter>,
  );
  return screen.findByRole('searchbox', { name: '查找项目' });
}

describe('项目查找', () => {
  it('matches full-width text across fields and remembers the search when returning from a project', async () => {
    const api = await session();
    const ui = userEvent.setup();
    const paused = await api.createProject({ name: '潮汐日志', description: '记录海鸟', focus_points: ['ＡＩ标注'] }, 'finder-a');
    await api.updateProject(paused.id, { base_version: paused.version, state: 'paused' });
    await api.createProject({ name: '潮汐预报', description: '记录气温', focus_points: ['北岸'] }, 'finder-b');
    const input = await directory(api);
    await ui.type(input, '潮汐 ai 海鸟');
    const match = await screen.findByRole('heading', { name: '潮汐日志' });
    expect(screen.queryByRole('heading', { name: '潮汐预报' })).toBeNull();
    expect(within(match.closest('li')!).getByText(/ＡＩ标注/)).toBeVisible();
    await ui.click(match);
    await ui.click(await within(screen.getByRole('main')).findByRole('link', { name: '项目' }));
    expect(await screen.findByRole('searchbox', { name: '查找项目' })).toHaveValue('潮汐 ai 海鸟');
    expect(await screen.findByRole('heading', { name: '潮汐日志' })).toBeVisible();
    await ui.click(screen.getByRole('button', { name: '重置查找' }));
    expect(await screen.findByRole('heading', { name: '潮汐预报' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: '潮汐日志' })).toBeNull();
  });

  it('combines material and project states, and lets an empty search recover', async () => {
    const api = await session();
    const ui = userEvent.setup();
    const done = await api.createProject({ name: '沿途田野', description: '旅途记事', focus_points: [] }, 'finder-done');
    await api.createProject({ name: '未启程', description: '', focus_points: [] }, 'finder-empty');
    await api.createCollection({
      id: '62000000-0000-4000-8000-000000000001',
      document: { schema_version: 1, content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '山谷' }] }] } },
      intent: '', upload_ids: [], project_ids: [done.id], tag_ids: [],
    }, 'finder-note-000001');
    await api.updateProject(done.id, { base_version: done.version, state: 'completed' });
    await directory(api);
    await ui.click(screen.getByRole('button', { name: '筛选项目' }));
    await ui.click(screen.getByRole('button', { name: '已结束' }));
    await ui.click(screen.getByRole('button', { name: '有收藏' }));
    expect(await screen.findByRole('heading', { name: '沿途田野' })).toBeVisible();
    await ui.click(screen.getByRole('button', { name: '空项目' }));
    expect(await screen.findByText('没有匹配的项目')).toBeVisible();
    await ui.click(screen.getByRole('button', { name: '所有状态' }));
    expect(await screen.findByRole('heading', { name: '未启程' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: '沿途田野' })).toBeNull();
  });

  it('searches later pages without sending typed terms or claiming completeness too early', async () => {
    const api = await session();
    const seed = await api.createProject({ name: '第一页', description: '', focus_points: [] }, 'finder-first');
    const calls: string[] = [];
    const input = await directory({
      ...api, listProjects: async q => {
        if (q?.state !== 'active' || !q.sort) return api.listProjects(q);
        calls.push(q.q ?? q.cursor ?? 'first');
        const n = Number(q.cursor || 1);
        const item = { ...seed, id: 'page-' + n, name: n === 5 ? '末页' : '第' + n + '页', description: n === 5 ? '远航指南' : '' };
        return { items: [item], next_cursor: n < 5 ? String(n + 1) : undefined };
      },
    });
    fireEvent.change(input, { target: { value: '远航' } });
    const more = await screen.findByRole('button', { name: '继续查找' });
    expect(screen.queryByText('没有匹配的项目')).toBeNull();
    fireEvent.click(more);
    expect(await screen.findByRole('heading', { name: '末页' })).toBeVisible();
    fireEvent.change(input, { target: { value: '远航指南' } });
    expect(calls).toEqual(['first', '2', '3', '4', '5']);
  });

  it('keeps prior matches and retries a failed page without dropping the query', async () => {
    const api = await session();
    const first = await api.createProject({ name: '林间观察', description: '', focus_points: [] }, 'finder-first');
    let fail = true;
    const input = await directory({
      ...api, listProjects: async q => {
        if (q?.state !== 'active' || !q.sort) return api.listProjects(q);
        if (!q.cursor) return { items: [first], next_cursor: 'later' };
        if (fail) throw new ApiError({ status: 403, code: 'forbidden', message: '拒绝' });
        return { items: [{ ...first, id: 'later', name: '林间草木' }] };
      },
    });
    fireEvent.change(input, { target: { value: '林间' } });
    const retry = await screen.findByRole('button', { name: '重试查找' });
    expect(screen.getByRole('heading', { name: '林间观察' })).toBeVisible();
    expect(screen.queryByText('没有匹配的项目')).toBeNull();
    fail = false;
    fireEvent.click(retry);
    expect(await screen.findByRole('heading', { name: '林间草木' })).toBeVisible();
    expect(input).toHaveValue('林间');
  });
});
