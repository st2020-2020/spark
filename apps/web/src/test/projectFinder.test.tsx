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
    expect(within(match.closest('li')!).getByText('ＡＩ', { selector: 'mark' })).toBeVisible();
    expect(within(match.closest('li')!).getByText('海鸟', { selector: 'mark' })).toBeVisible();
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
    more.focus();
    await userEvent.setup().keyboard('{Enter}');
    expect(await screen.findByRole('heading', { name: '末页' })).toBeVisible();
    expect(screen.getByRole('status', { name: '查找进度' })).toHaveFocus();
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
    retry.focus();
    await userEvent.setup().keyboard('{Enter}');
    expect(await screen.findByRole('heading', { name: '林间草木' })).toBeVisible();
    expect(input).toHaveValue('林间');
    expect(screen.getByRole('status', { name: '查找进度' })).toHaveFocus();
  });

  it('shows the hidden term instead of a duplicate focus-point hit and highlights the original spelling', async () => {
    const api = await session();
    const long = '春'.repeat(80) + '海鸟';
    await api.createProject({ name: '潮汐 AI', description: long, focus_points: ['潮汐'] }, 'finder-long');
    await api.createProject({ name: '潮汐' + long, description: '', focus_points: ['潮汐'] }, 'finder-longer');
    const input = await directory(api);
    fireEvent.change(input, { target: { value: '潮汐 海鸟' } });
    const rows = await within(screen.getByRole('main')).findAllByRole('listitem');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(within(row).getByText('海鸟', { selector: 'p mark' })).toBeVisible();
    }
    fireEvent.change(input, { target: { value: 'ＡＩ' } });
    expect(screen.getByText('AI', { selector: 'h2 mark' })).toBeVisible();
  });

  it('maps every folded hit to the original spelling even when different width changes cancel out', async () => {
    const api = await session();
    const name = '第Ⅲ期ＡＩ入門｜ｶﾞｲﾄﾞ';
    const repeated = 'AI 课程与ＡＩ实践';
    await api.createProject({ name, description: '', focus_points: [] }, 'finder-mixed');
    await api.createProject({ name: repeated, description: '', focus_points: [] }, 'finder-repeat');
    const input = await directory(api);
    fireEvent.change(input, { target: { value: 'ＡＩ' } });
    const mixed = await screen.findByRole('heading', { name });
    const both = screen.getByRole('heading', { name: repeated });
    expect(within(mixed).getByText('ＡＩ', { selector: 'mark' })).toBeVisible();
    expect([...both.querySelectorAll('mark')].map(m => m.textContent)).toEqual(['AI', 'ＡＩ']);
    fireEvent.change(input, { target: { value: 'ai ガイド' } });
    const cover = mixed.closest('li')!;
    expect([...cover.querySelectorAll('p mark')].map(m => m.textContent)).toEqual(['ＡＩ', 'ｶﾞｲﾄﾞ']);
    expect(mixed.textContent).toBe(name);
  });

  it('restarts a stale cursor from page one and uses the replacement without falling back to a different order', async () => {
    const base = await session();
    const project = await base.createProject({ name: '白鹭', description: '', focus_points: [] }, 'finder-bird');
    const calls: string[] = [];
    const input = await directory({
      ...base,
      listProjects: async q => {
        if (q?.state !== 'active' || !q.sort) return base.listProjects(q);
        calls.push(q.cursor || 'start');
        if (!q.cursor) return { items: [project], next_cursor: calls.length === 1 ? 'expired' : 'renewed' };
        if (q.cursor === 'expired') throw new ApiError({ status: 400, code: 'invalid_cursor', message: '游标已失效' });
        return { items: [{ ...project, id: 'new', name: '白鹭栖地' }] };
      },
    });
    fireEvent.change(input, { target: { value: '白鹭' } });
    fireEvent.click(await screen.findByRole('button', { name: '重试查找' }, { timeout: 2000 }));
    expect(await screen.findByRole('heading', { name: '白鹭栖地' })).toBeVisible();
    expect(calls).toEqual(['start', 'expired', 'start', 'renewed']);
  });
});
