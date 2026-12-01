import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { createRealApiClient } from '../api/client';
import { AppProviders, AppRoutes } from '../App';
import { createDocumentFromPlainText } from '../lib/document';
import { createTestAdapter, type TestAdapter } from '../test-adapter/mockServer';

async function admin() {
  const api = createTestAdapter();
  await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
  return api;
}
function mount(api: TestAdapter, path: string) {
  return render(<MemoryRouter initialEntries={[path]}><AppProviders api={api}><AppRoutes /></AppProviders></MemoryRouter>);
}
function note(api: TestAdapter, title: string, body: string, url?: string, projects: string[] = []) {
  const id = crypto.randomUUID();
  return api.createCollection({ id, document: createDocumentFromPlainText(body), manual_title: title,
    original_url: url, intent: '', upload_ids: [], project_ids: projects, tag_ids: [] }, id);
}

describe('search and URL recall', () => {
  it('ranks both entry points alike, keeps scoped snippets, and restarts pagination on sort changes', async () => {
    const api = await admin(), ui = userEvent.setup();
    const p = await api.createProject({ name: '水文', description: '', focus_points: [] }, 'project');
    await note(api, '潮汐', '先前的档案', undefined, [p.id]);
    await new Promise(resolve => setTimeout(resolve, 5));
    for (let n = 0; n < 31; n++) await note(api, '周报 ' + n, '观测潮汐与潮位 ' + n, undefined, [p.id]);
    await note(api, '潮汐手册', '另一个项目');
    const search = vi.spyOn(api, 'searchCollections');
    mount(api, '/collections?q=潮汐&type=text&read=false&project_id=' + p.id);
    const first = () => screen.getAllByRole('article')[0].getAttribute('aria-label');
    await screen.findByRole('article', { name: '潮汐' });
    expect(first()).toBe('潮汐');
    await ui.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(32));
    expect(screen.getByRole('button', { name: '按相关性', pressed: true })).toBeVisible();
    await ui.click(screen.getByRole('button', { name: '最近收藏', pressed: false }));
    await waitFor(() => expect(first()).toMatch(/^周报/));
    expect(screen.getAllByRole('article')).toHaveLength(30);
    expect(search.mock.calls.at(-1)?.[0]).toMatchObject({ sort: 'recent', cursor: undefined, project_id: p.id, read: false });
    expect(screen.getByRole('button', { name: '最近收藏', pressed: true })).toBeVisible();
    await ui.click(screen.getByRole('button', { name: '按相关性', pressed: false }));
    await waitFor(() => expect(first()).toBe('潮汐'));
    expect(screen.getAllByRole('article')).toHaveLength(30);
    await ui.click(screen.getByRole('button', { name: '搜索或跳转' }));
    const input = screen.getByRole('combobox', { name: '搜索收藏、项目或命令' });
    fireEvent.change(input, { target: { value: '潮汐' } });
    await screen.findByRole('option', { name: '收藏 · 潮汐' });
    const results = screen.getAllByRole('option', { name: /^收藏 · / });
    expect(results).toHaveLength(5);
    expect(results[0]).toHaveAccessibleName('收藏 · 潮汐');
    expect(results[1]).toHaveTextContent('观测潮汐与潮位');
    expect(search.mock.calls.at(-1)?.[0]).toMatchObject({ sort: 'relevance', type: 'text', read: false, project_id: p.id, limit: 5 });
  });

  it('offers the exact saved URL in a separate tab while the current draft can still be saved', async () => {
    const api = await admin(), ui = userEvent.setup();
    const url = 'https://example.test/post?a=1#section';
    const original = await note(api, '旧档案', '原收藏', url);
    mount(api, '/inbox');
    const region = within(await screen.findByRole('region', { name: '快速收集' }));
    const editor = region.getByRole('textbox', { name: '收藏正文编辑器' });
    fireEvent.focus(editor);
    fireEvent.paste(editor, { clipboardData: { types: ['text/plain'], getData: () => '我的批注 ' + url } });
    const open = await region.findByRole('link', { name: /查看已有收藏/ });
    expect(open).toHaveAttribute('href', '/collections/' + original.id);
    expect(open).toHaveAttribute('target', '_blank');
    expect(editor).toHaveTextContent('我的批注');
    await ui.click(region.getByRole('button', { name: '保存收藏' }));
    await waitFor(async () => expect((await api.listCollections()).items).toHaveLength(2));
    expect(region.queryByRole('link', { name: /查看已有收藏/ })).toBeNull();
  });

  it('queries the trimmed original URL, including query and fragment, using only the authenticated POST body', async () => {
    const url = 'https://example.test/%2F?b=2&a=1#section';
    const api = await admin();
    const existing = await note(api, '活动收藏', '原文', url);
    const trashed = await note(api, '已移除', '旧文', url);
    await api.trashCollection(trashed.id, { base_resource_version: trashed.resource_version });
    expect((await api.lookupCollectionUrl('  ' + url + ' ')).collection?.id).toBe(existing.id);
    for (const other of [url.replace('#section', '#other'), url.replace('b=2&a=1', 'a=1&b=2'), url.replace('%2F', '/')]) {
      expect((await api.lookupCollectionUrl(other)).collection).toBeNull();
    }
    const client = createRealApiClient();
    client.setCsrfToken('synthetic-token');
    const response = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ collection: null }));
    try {
      await client.lookupCollectionUrl(url);
      expect(response).toHaveBeenCalledExactlyOnceWith('/api/v1/collections/lookup-url', expect.objectContaining({
        method: 'POST', credentials: 'include', body: JSON.stringify({ original_url: url }),
        headers: expect.objectContaining({ 'X-CSRF-Token': 'synthetic-token' }),
      }));
    } finally { response.mockRestore(); }
  });

  it('ignores a previous account response for the same URL after switching accounts', async () => {
    const api = await admin();
    const url = 'https://example.test/account';
    const previous = await note(api, '账号 A 的存档', '原文', url);
    let finish!: () => void;
    const lookup = vi.spyOn(api, 'lookupCollectionUrl').mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ collection: { id: previous.id, title: previous.display_title } });
    }));
    const enter = async () => {
      mount(api, '/inbox');
      const region = within(await screen.findByRole('region', { name: '快速收集' }));
      const editor = region.getByRole('textbox', { name: '收藏正文编辑器' });
      fireEvent.focus(editor);
      fireEvent.paste(editor, { clipboardData: { types: ['text/plain'], getData: () => url } });
    };
    await enter();
    await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
    cleanup();
    await api.logout();
    const email = 'recall-b@spark.local';
    const { challenge_id } = await api.sendVerification({ email, purpose: 'register' });
    await api.register({ email, password: 'SyntheticB123!', invite_code: 'SPARK-TEST-0002', challenge_id,
      verification_code: api.getLastVerificationCode(email)! });
    await enter();
    await waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
    await act(async () => finish());
    expect(screen.queryByRole('link', { name: /查看已有收藏/ })).toBeNull();
    expect(screen.queryByText(previous.display_title)).toBeNull();
  });

  it('drops obsolete URL responses on change or unmount and keeps save available after lookup failure', async () => {
    const api = await admin(), ui = userEvent.setup();
    let complete!: (value: { collection: { id: string; title: string } }) => void;
    const lookup = vi.spyOn(api, 'lookupCollectionUrl').mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }))
      .mockRejectedValueOnce(new Error('offline'));
    mount(api, '/inbox');
    const region = within(await screen.findByRole('region', { name: '快速收集' }));
    const editor = region.getByRole('textbox', { name: '收藏正文编辑器' });
    fireEvent.focus(editor);
    fireEvent.paste(editor, { clipboardData: { types: ['text/plain'], getData: () => 'https://example.test/page#old' } });
    await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
    await ui.click(within(region.getByRole('status', { name: '已从正文识别网址' })).getByRole('button', { name: '编辑' }));
    fireEvent.change(region.getByLabelText('附加网址'), { target: { value: 'https://example.test/page#new' } });
    await waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
    expect(lookup.mock.calls[0][1]?.aborted).toBe(true);
    await act(async () => complete({ collection: { id: 'old', title: '上一条' } }));
    expect(region.queryByRole('link', { name: /查看已有收藏/ })).toBeNull();
    expect(region.getByRole('button', { name: '保存收藏' })).toBeEnabled();
    await ui.click(region.getByRole('button', { name: '保存收藏' }));
    await waitFor(async () => expect((await api.listCollections()).items[0]?.original_url).toBe('https://example.test/page#new'));
    expect(lookup.mock.calls[1][1]?.aborted).toBe(true);
  });
});
