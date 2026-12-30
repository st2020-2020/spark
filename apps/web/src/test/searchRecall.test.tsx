import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { filterStore, validFilters } from '../lib/savedFilters';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRealApiClient } from '../api/client';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { AppProviders, AppRoutes } from '../App';
import { saveDraft } from '../lib/drafts';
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
  beforeEach(() => { vi.stubGlobal('indexedDB', new IDBFactory()); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('keeps keyboard focus inside saved filters when a different tab removes the final shortcut', async () => {
    const api = await admin(), ui = userEvent.setup();
    const key = (await api.currentSession()).user.id;
    await filterStore(key, () => [{ query: 'read=false', name: '稍后阅读' }]);
    mount(api, '/collections');
    await ui.click(await screen.findByRole('button', { name: '管理常用筛选' }));
    expect(screen.getByRole('button', { name: /^稍后阅读 / })).toHaveFocus();
    await filterStore(key, () => []);
    fireEvent(window, new Event('pageshow'));
    expect(await screen.findByRole('button', { name: '返回收藏' })).toHaveFocus();
    await ui.keyboard('{Escape}');
    expect(screen.getByRole('searchbox', { name: '搜索收藏' })).toHaveFocus();
  });

  it('serializes concurrent changes, isolates the owner and aborts cancelled writes', async () => {
    const first = { name: '稍后阅读', query: 'read=false' };
    const second = { name: '文字笔记', query: 'type=text' };
    await filterStore('A', () => [first]);
    await Promise.all([
      filterStore('A', () => []),
      filterStore('A', items => [second, ...items]),
    ]);
    expect(await filterStore('A')).toEqual([second]);
    expect(await filterStore('B')).toEqual([]);
    const controller = new AbortController();
    const pending = filterStore('A', () => [], controller.signal);
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    expect(await filterStore('A')).toEqual([second]);
  });

  it('accepts only supported local conditions and keeps the list usable at the limit', async () => {
    const api = await admin(), ui = userEvent.setup();
    const key = (await api.currentSession()).user.id;
    await filterStore(key, () => validFilters([
      { name: '混入详情', query: 'q=one&note=other' },
      { name: '损坏', query: 'type=other' },
      null, { name: '我的清单', query: 'read=false' },
    ]));
    const view = mount(api, '/collections?within=30');
    await screen.findByRole('button', { name: '我的清单' });
    expect(screen.queryByRole('button', { name: '损坏' })).toBeNull();
    expect(screen.queryByRole('button', { name: '混入详情' })).toBeNull();
    view.unmount();
    const list = Array.from({ length: 12 }, (_, i) => ({ name: '我的收藏' + i, query: 'q=term' + i }));
    await filterStore(key, () => list);
    mount(api, '/collections?within=30');
    await screen.findByRole('button', { name: '管理常用筛选' });
    await ui.click(await screen.findByRole('button', { name: '保存筛选' }));
    expect(await screen.findByText(/最多保存 12 组/)).toBeVisible();
    expect(await filterStore(key)).toEqual(list);
    await ui.click(screen.getByRole('button', { name: '管理已存筛选' }));
    await ui.click(screen.getByRole('button', { name: /^我的收藏11 / }));
    await screen.findByRole('button', { name: '我的收藏11', pressed: true });
    expect(screen.getByRole('searchbox', { name: '搜索收藏' })).toHaveValue('term11');
  });

  it('restores a named search after reopening and omits navigation state', async () => {
    const api = await admin(), ui = userEvent.setup();
    const project = await api.createProject({ name: '河流', description: '', focus_points: [] }, 'project');
    await note(api, '西岸', '潮汐观测', undefined, [project.id]);
    const search = vi.spyOn(api, 'searchCollections');
    const first = mount(api, '/collections?q=潮汐&read=false&type=text&within=7&sort=recent&focus=search&project_id=' + project.id);
    await screen.findByRole('article', { name: '西岸' });
    await ui.click(screen.getByRole('button', { name: '保存筛选' }));
    const modal = within(screen.getByRole('dialog', { name: '保存筛选' }));
    expect(modal.getByText(/只保存在此浏览器/)).toBeVisible();
    await ui.type(modal.getByRole('textbox', { name: '筛选名称' }), '  这周的河流  ');
    await ui.click(modal.getByRole('button', { name: '保存' }));
    await screen.findByRole('button', { name: '这周的河流', pressed: true });
    const stored = await filterStore((await api.currentSession()).user.id);
    expect(stored).toHaveLength(1);
    expect(stored[0].query).not.toContain('focus');
    first.unmount();
    search.mockClear();
    mount(api, '/collections');
    await ui.click(await screen.findByRole('button', { name: '这周的河流', pressed: false }));
    await screen.findByRole('article', { name: '西岸' });
    expect(screen.getByRole('button', { name: '清除时间筛选' })).toBeVisible();
    await ui.click(screen.getByRole('button', { name: '筛选' }));
    expect(screen.getByRole('button', { name: '近 7 天', pressed: true })).toBeVisible();
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls.at(-1)?.[0]).toMatchObject({
      q: '潮汐', read: false, type: 'text', project_id: project.id, sort: 'recent', cursor: undefined,
      created_from: expect.any(String),
    });
    expect(screen.queryByRole('button', { name: '保存筛选' })).toBeNull();
  });

  it('only renames or removes saved filters on confirmation and keeps notes intact', async () => {
    const api = await admin(), ui = userEvent.setup();
    await note(api, '河岸', '带上相机');
    mount(api, '/collections?type=text');
    await ui.click(await screen.findByRole('button', { name: '保存筛选' }));
    await ui.type(screen.getByLabelText('筛选名称'), '阅读{Enter}');
    await ui.click(await screen.findByRole('button', { name: '管理常用筛选' }));
    await ui.click(screen.getByRole('button', { name: '改名：阅读' }));
    const name = screen.getByRole('textbox', { name: '筛选名称' });
    await ui.clear(name);
    await ui.type(name, '文字笔记{Enter}');
    await ui.click(await screen.findByRole('button', { name: '移除：文字笔记' }));
    await ui.click(screen.getByRole('button', { name: '取消' }));
    await ui.click(screen.getByRole('button', { name: '移除：文字笔记' }));
    await ui.click(screen.getByRole('button', { name: '确认移除' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '文字笔记' })).toBeNull());
    expect(screen.getByRole('article', { name: '河岸' })).toBeInTheDocument();
  });

  it('keeps the entry open when local storage refuses the write', async () => {
    const api = await admin(), ui = userEvent.setup();
    mount(api, '/collections?within=30');
    await ui.click(await screen.findByRole('button', { name: '保存筛选' }));
    const name = screen.getByLabelText('筛选名称');
    await ui.type(name, '本月灵感');
    const storage = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('storage full', 'QuotaExceededError');
    });
    try {
      await ui.click(screen.getByRole('button', { name: '保存' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(/未能保存/);
      expect(name).toHaveValue('本月灵感');
      expect(screen.queryByRole('button', { name: '本月灵感' })).toBeNull();
    } finally {
      storage.mockRestore();
    }
  });


  it('keeps a newer name from another tab and rejects duplicate names without changing filters', async () => {
    const api = await admin(), ui = userEvent.setup();
    mount(api, '/collections?read=false');
    await ui.click(await screen.findByRole('button', { name: '保存筛选' }));
    await ui.type(screen.getByLabelText('筛选名称'), '未读资料{Enter}');
    await screen.findByRole('button', { name: '管理常用筛选' });
    await ui.selectOptions(screen.getByLabelText('按阅读状态筛选'), 'true');
    await ui.click(await screen.findByRole('button', { name: '保存筛选' }));
    await ui.type(screen.getByLabelText('筛选名称'), '未读资料{Enter}');
    expect(await screen.findByText(/已有同名筛选/)).toBeVisible();
    await ui.click(screen.getByRole('button', { name: '取消' }));
    await ui.click(await screen.findByRole('button', { name: '管理常用筛选' }));
    await ui.click(screen.getByRole('button', { name: '移除：未读资料' }));
    const key = (await api.currentSession()).user.id;
    const newer = [{ query: 'read=false', name: '待回看' }];
    await filterStore(key, () => newer);
    await ui.click(screen.getByRole('button', { name: '确认移除' }));
    expect(await screen.findByText(/另一页面已修改/)).toBeVisible();
    expect(await filterStore(key)).toEqual(newer);
  });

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
    await ui.click(screen.getByRole('button', { name: '保存筛选' }));
    await ui.type(screen.getByLabelText('筛选名称'), '潮汐研究{Enter}');
    await screen.findByRole('button', { name: '潮汐研究' });
    await ui.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(32));
    expect(screen.getByRole('button', { name: '按相关性', pressed: true })).toBeVisible();
    await ui.click(screen.getByRole('button', { name: '最近收藏', pressed: false }));
    await waitFor(() => expect(first()).toMatch(/^周报/));
    expect(screen.getAllByRole('article')).toHaveLength(30);
    expect(search.mock.calls.at(-1)?.[0]).toMatchObject({ sort: 'recent', cursor: undefined, project_id: p.id, read: false });
    expect(screen.getByRole('button', { name: '最近收藏', pressed: true })).toBeVisible();
    await ui.click(screen.getByRole('button', { name: '潮汐研究', pressed: false }));
    await waitFor(() => expect(first()).toBe('潮汐'));
    expect(screen.getAllByRole('article')).toHaveLength(30);
    await ui.click(screen.getByRole('button', { name: '最近收藏', pressed: false }));
    await waitFor(() => expect(first()).toMatch(/^周报/));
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
  }, 15000);

  it('verifies the cookie before resuming search or handling a reconnected stream, and drops the old private route', async () => {
    const api = await admin();
    await note(api, '仅 A 的目标', '私人检索词 A 片段');
    const subscribe = vi.spyOn(api, 'subscribeOrganizationEvents');
    const search = vi.spyOn(api, 'searchCollections');
    function Address() {
      const location = useLocation();
      return <output aria-label="当前地址">{location.pathname + location.search + location.hash}</output>;
    }
    render(<MemoryRouter initialEntries={['/collections?q=私人检索词&type=text#A']}>
      <AppProviders api={api}><AppRoutes /><Address /></AppProviders>
    </MemoryRouter>);
    await screen.findByRole('article', { name: '仅 A 的目标' });
    const stream = subscribe.mock.calls[0][0];
    search.mockClear();
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(search).toHaveBeenCalledWith(
      expect.objectContaining({ q: '私人检索词', type: 'text' }), expect.any(AbortSignal),
    ));
    expect(screen.getByRole('article', { name: '仅 A 的目标' })).toBeVisible();
    const email = 'two-tabs@example.test';
    const { challenge_id } = await api.sendVerification({ email, purpose: 'register' });
    const b = await api.register({ email, password: 'SyntheticB123!', invite_code: 'SPARK-TEST-0002', challenge_id,
      verification_code: api.getLastVerificationCode(email)! });
    const other = await note(api, '仅 B 的目标', '私人检索词 B 片段');
    let release!: () => void;
    const session = vi.spyOn(api, 'currentSession').mockImplementation(() => new Promise(resolve => {
      release = () => resolve(b);
    }));
    const detail = vi.spyOn(api, 'getCollection');
    search.mockClear();
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      stream.onReady?.();
      window.dispatchEvent(new Event('online'));
      stream.onOrganization?.({ collection_id: other.id, status: 'succeeded', has_suggestion: true });
    });
    expect(session).toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(detail).not.toHaveBeenCalled();
    expect(screen.queryByText('有一条收藏的项目建议待确认')).toBeNull();
    expect(screen.queryByRole('article', { name: '仅 B 的目标' })).toBeNull();
    await act(async () => release());
    await screen.findByRole('heading', { name: '收件箱' });
    expect(screen.getByLabelText('当前地址')).toHaveTextContent(/^\/inbox$/);
    expect(search).not.toHaveBeenCalled();
    expect(screen.queryByRole('article', { name: '仅 A 的目标' })).toBeNull();
  });

  it('holds a newly typed search at the transport until the cookie is verified', async () => {
    const client = createRealApiClient();
    client.setCsrfToken('token-A');
    let reply!: (response: Response) => void;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    try {
      const visibility = vi.spyOn(document, 'visibilityState', 'get');
      visibility.mockReturnValue('hidden');
      const search = client.searchCollections({ q: '仍在输入的 A 私有词' });
      expect(fetch).not.toHaveBeenCalled();
      const verification = client.currentSession();
      visibility.mockRestore();
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      expect(fetch).toHaveBeenCalledTimes(1);
      reply(Response.json({ csrf_token: 'token-B', user: { id: 'B' } }));
      await verification;
      await expect(search).rejects.toMatchObject({ name: 'AbortError' });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { fetch.mockRestore(); }
  });

  it('rechecks a temporary session failure once for concurrent retries before sending private requests', async () => {
    const client = createRealApiClient();
    client.setCsrfToken('token-A');
    let release!: (response: Response) => void;
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockImplementation(async () => Response.json({ items: [] }));
    try {
      await expect(client.currentSession()).rejects.toMatchObject({ status: 503 });
      const results = Promise.all([client.searchCollections({ q: '原词' }), client.listCollections()]);
      void results.catch(() => {});
      expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/v1/auth/session', '/api/v1/auth/session']);
      release(Response.json({ csrf_token: 'token-A', user: { id: 'A' } }));
      await expect(results).resolves.toEqual([{ items: [] }, { items: [] }]);
      expect(fetch).toHaveBeenCalledTimes(4);
    } finally { fetch.mockRestore(); }
  });

  it('discards a private PATCH response parsed after another session is installed', async () => {
    const client = createRealApiClient();
    client.setCsrfToken('token-A');
    let release!: (value: unknown) => void;
    const response = new Response();
    const json = vi.spyOn(response, 'json').mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    try {
      const edit = client.updateCollection('saved', { base_content_version: 1, intent: 'A' });
      await waitFor(() => expect(json).toHaveBeenCalledOnce());
      client.setCsrfToken('token-B');
      release({ id: 'saved', plain_text: '只属于 A 的正文' });
      await expect(edit).rejects.toMatchObject({ name: 'AbortError' });
    } finally { fetch.mockRestore(); }
  });

  it.each(['saved body', 'failed association'])('keeps a late %s receipt out of the new account cache and history', async kind => {
    const api = await admin(), ui = userEvent.setup();
    const original = await note(api, '仅 A 的收藏', '只属于 A 的正文');
    if (kind === 'failed association') {
      const tag = await api.createTag({ name: '校对' }, 'late-tag');
      saveDraft((await api.currentSession()).user.id, 'edit:' + original.id, {
        document: original.document, originalUrl: '', manualTitle: '仅 A 的新标题', intent: '',
        keptAttachmentIds: [], baseContentVersion: original.content_version,
        baseDecisionVersion: original.decision_version, additions: [{ kind: '#', name: tag.name, id: tag.id }],
      });
    }
    let client!: QueryClient;
    function HistoryLink() {
      client = useQueryClient();
      return <Link to={'/collections/' + original.id}>打开旧详情地址</Link>;
    }
    render(<MemoryRouter initialEntries={[{ pathname: '/collections/' + original.id, state: { edit: true } }]}>
      <AppProviders api={api}><AppRoutes /><HistoryLink /></AppProviders>
    </MemoryRouter>);
    const saveButton = await screen.findByRole('button', { name: '保存修改' });
    let release!: () => void;
    if (kind === 'saved body') {
      const update = api.updateCollection.bind(api);
      vi.spyOn(api, 'updateCollection').mockImplementationOnce(async (...args) => {
        const saved = await update(...args);
        await new Promise<void>(resolve => { release = resolve; });
        return saved;
      });
    } else {
      vi.spyOn(api, 'updateTagDecisions').mockImplementationOnce(() => new Promise((_, reject) => {
        release = () => reject(new Error('关联暂未保存'));
      }));
    }
    await ui.click(saveButton);
    await waitFor(() => expect(release).toBeDefined());
    const email = 'late-edit@example.test';
    const { challenge_id } = await api.sendVerification({ email, purpose: 'register' });
    await api.register({ email, password: 'SyntheticB123!', invite_code: 'SPARK-TEST-0002', challenge_id,
      verification_code: api.getLastVerificationCode(email)! });
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await screen.findByRole('heading', { name: '收件箱' });
    await act(async () => release());
    expect(client.getQueryData(['collection', original.id])).toBeUndefined();
    await ui.click(screen.getByRole('link', { name: '打开旧详情地址' }));
    await screen.findByRole('alert');
    expect(screen.queryByText('只属于 A 的正文')).toBeNull();
    expect(client.getQueryData(['collection', original.id])).toBeUndefined();
  });

  it('preserves the open draft on same-account resume and restores only the new account’s draft on switch', async () => {
    const api = await admin();
    const a = await api.currentSession();
    await api.updatePreferences({ palette: 'matcha', theme: 'dark' });
    mount(api, '/inbox');
    const editor = () => within(screen.getByRole('region', { name: '快速收集' })).getByRole('textbox', { name: '收藏正文编辑器' });
    const regionA = within(await screen.findByRole('region', { name: '快速收集' }));
    const editorA = await regionA.findByRole('textbox', { name: '收藏正文编辑器' });
    fireEvent.focus(editorA);
    fireEvent.paste(editorA, { clipboardData: { types: ['text/plain'], getData: () => '仅 A 的草稿' } });
    const read = api.currentSession.bind(api);
    const session = vi.spyOn(api, 'currentSession');
    let release!: () => void;
    session.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(read()); }));
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => release());
    expect(editor()).toHaveTextContent('仅 A 的草稿');
    expect(document.documentElement.dataset.palette).toBe('matcha');

    const email = 'draft-owner@example.test';
    const { challenge_id } = await api.sendVerification({ email, purpose: 'register' });
    const b = await api.register({ email, password: 'SyntheticB123!', invite_code: 'SPARK-TEST-0002', challenge_id,
      verification_code: api.getLastVerificationCode(email)! });
    session.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(b); }));
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => release());
    await waitFor(() => expect(editor()).not.toHaveTextContent('仅 A 的草稿'));
    fireEvent.focus(editor());
    fireEvent.paste(editor(), { clipboardData: { types: ['text/plain'], getData: () => '仅 B 的草稿' } });
    await api.login({ email: a.user.email, password: 'SparkAdmin1234!' });
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(editor()).toHaveTextContent('仅 A 的草稿'));
    expect(editor()).not.toHaveTextContent('仅 B 的草稿');
  });

  it('offers the exact saved URL in a separate tab while the current draft can still be saved', async () => {
    const api = await admin(), ui = userEvent.setup();
    const url = 'https://example.test/post?a=1#section';
    const original = await note(api, '旧档案', '原收藏', url);
    mount(api, '/inbox');
    const region = within(await screen.findByRole('region', { name: '快速收集' }));
    const editor = await region.findByRole('textbox', { name: '收藏正文编辑器' });
    fireEvent.focus(editor);
    fireEvent.paste(editor, { clipboardData: { types: ['text/plain'], getData: () => '我的批注 ' + url } });
    const open = await region.findByRole('link', { name: /查看已有收藏/ });
    expect(open).toHaveAttribute('href', '/collections/' + original.id);
    expect(open).toHaveAttribute('target', '_blank');
    expect(editor).toHaveTextContent('我的批注');
    await ui.click(region.getByRole('button', { name: '收下' }));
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
      const editor = await region.findByRole('textbox', { name: '收藏正文编辑器' });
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
    const editor = await region.findByRole('textbox', { name: '收藏正文编辑器' });
    fireEvent.focus(editor);
    fireEvent.paste(editor, { clipboardData: { types: ['text/plain'], getData: () => 'https://example.test/page#old' } });
    await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
    await ui.click(within(region.getByRole('status', { name: '已从正文识别网址' })).getByRole('button', { name: '编辑' }));
    fireEvent.change(region.getByLabelText('附加网址'), { target: { value: 'https://example.test/page#new' } });
    await waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
    expect(lookup.mock.calls[0][1]?.aborted).toBe(true);
    await act(async () => complete({ collection: { id: 'old', title: '上一条' } }));
    expect(region.queryByRole('link', { name: /查看已有收藏/ })).toBeNull();
    expect(region.getByRole('button', { name: '收下' })).toBeEnabled();
    await ui.click(region.getByRole('button', { name: '收下' }));
    await waitFor(async () => expect((await api.listCollections()).items[0]?.original_url).toBe('https://example.test/page#new'));
    expect(lookup.mock.calls[1][1]?.aborted).toBe(true);
  });
});
