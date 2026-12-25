import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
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
function note(api: TestAdapter, title: string, body: string) {
  const id = crypto.randomUUID();
  return api.createCollection({ id, document: createDocumentFromPlainText(body), manual_title: title,
    intent: '', upload_ids: [], project_ids: [], tag_ids: [] }, id);
}

describe('v0.18 search phrases', () => {
  it('explains a phrase-only hit after the original matches', async () => {
    const api = await admin();
    await note(api, '设备讨论', '两台设备同时编辑怎么办，大家各说了一个办法');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const phraseOnly = await note(api, '离线冲突处理', '断网修改后再合并');
    api.setMockSearchPhrases(phraseOnly.id, ['同时编辑', '编辑冲突']);

    mount(api, '/collections?q=' + encodeURIComponent('两台设备同时编辑怎么办'));
    const target = await screen.findByRole('article', { name: '离线冲突处理' });
    const titles = screen.getAllByRole('article').map((card) => card.getAttribute('aria-label'));
    expect(titles).toEqual(['设备讨论', '离线冲突处理']);
    expect(within(target).getByText('相关说法')).toBeVisible();
    expect(within(target).getByText('同时编辑')).toBeVisible();
    expect(within(screen.getByRole('article', { name: '设备讨论' })).queryByText('相关说法')).not.toBeInTheDocument();
  });

  it('lists the phrases read-only in the organization details', async () => {
    const api = await admin();
    const saved = await note(api, '离线冲突处理', '断网修改后再合并');
    api.setMockSearchPhrases(saved.id, ['同时编辑', '编辑冲突']);
    const plain = await note(api, '没有说法的收藏', '普通内容');

    const view = mount(api, `/collections/${saved.id}`);
    await userEvent.click(await screen.findByText('更多管理与整理详情'));
    expect(await screen.findByText('找回用的说法')).toBeVisible();
    expect(screen.getByText('同时编辑、编辑冲突')).toBeVisible();
    view.unmount();

    mount(api, `/collections/${plain.id}`);
    await userEvent.click(await screen.findByText('更多管理与整理详情'));
    await screen.findByText('普通内容');
    expect(screen.queryByText('找回用的说法')).not.toBeInTheDocument();
  });

  it('shows phrase-only hits in the command palette and opens the note', async () => {
    const api = await admin();
    const ui = userEvent.setup();
    const saved = await note(api, '离线冲突处理', '断网修改后再合并');
    api.setMockSearchPhrases(saved.id, ['同时编辑', '编辑冲突']);

    mount(api, '/collections');
    await ui.click(await screen.findByRole('button', { name: '搜索或跳转' }));
    const input = screen.getByRole('combobox', { name: '搜索收藏、项目或命令' });
    fireEvent.change(input, { target: { value: '同时编辑' } });

    const option = await screen.findByRole('option', { name: '收藏 · 离线冲突处理' });
    expect(option).toHaveTextContent('相关说法 · 同时编辑');
    await ui.click(option);
    expect(await screen.findByText('断网修改后再合并')).toBeVisible();
  });

  it('keeps the search_phrase snippet when a short excerpt contains the reverse-matched phrase', async () => {
    const api = await admin();
    const saved = await note(api, '同步记录', '草稿里提到同时改的方案');
    api.setMockSearchPhrases(saved.id, ['同时改']);

    mount(api, '/collections?q=' + encodeURIComponent('两台设备同时改了怎么办'));
    const card = await screen.findByRole('article', { name: '同步记录' });
    expect(within(card).getByText('相关说法')).toBeVisible();
    expect(within(card).getByText('同时改')).toBeVisible();
  });

  it('hides detail phrases and clears cached command-palette hits after excluding AI or editing content', async () => {
    const api = await admin();
    const ui = userEvent.setup();
    const saved = await note(api, '离线冲突处理', '断网修改后再合并');
    api.setMockSearchPhrases(saved.id, ['同时编辑', '编辑冲突']);

    mount(api, `/collections/${saved.id}`);
    await ui.click(await screen.findByText('更多管理与整理详情'));
    expect(await screen.findByText('找回用的说法')).toBeVisible();

    // Prime the command-palette cache with the phrase hit.
    await ui.click(screen.getByRole('button', { name: '搜索或跳转' }));
    fireEvent.change(screen.getByRole('combobox', { name: '搜索收藏、项目或命令' }), { target: { value: '同时编辑' } });
    await screen.findByRole('option', { name: '收藏 · 离线冲突处理' });
    await ui.keyboard('{Escape}');

    // Exclude from AI: detail hides phrases immediately and command palette must not serve stale hit.
    await ui.click(screen.getByRole('button', { name: '不参与 AI 整理' }));
    await waitFor(() => expect(screen.queryByText('找回用的说法')).not.toBeInTheDocument());

    await ui.click(screen.getByRole('button', { name: '搜索或跳转' }));
    fireEvent.change(screen.getByRole('combobox', { name: '搜索收藏、项目或命令' }), { target: { value: '同时编辑' } });
    await waitFor(() => expect(screen.getByRole('option', { name: '搜索全部收藏「同时编辑」' })).toBeVisible());
    expect(screen.queryByRole('option', { name: '收藏 · 离线冲突处理' })).not.toBeInTheDocument();
    await ui.keyboard('{Escape}');

    // Re-enable AI and verify editing content also hides stale phrases and clears palette cache.
    await ui.click(screen.getByRole('button', { name: '允许 AI 整理' }));
    expect(await screen.findByText('找回用的说法')).toBeVisible();
    await ui.click(screen.getByRole('button', { name: '搜索或跳转' }));
    fireEvent.change(screen.getByRole('combobox', { name: '搜索收藏、项目或命令' }), { target: { value: '同时编辑' } });
    await screen.findByRole('option', { name: '收藏 · 离线冲突处理' });
    await ui.keyboard('{Escape}');

    await ui.click(screen.getByRole('button', { name: '编辑' }));
    const titleInput = await screen.findByLabelText('可选标题（留空恢复默认）');
    await ui.clear(titleInput);
    await ui.type(titleInput, '离线冲突处理已修订');
    await ui.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(screen.queryByText('找回用的说法')).not.toBeInTheDocument());

    await ui.click(screen.getByRole('button', { name: '搜索或跳转' }));
    fireEvent.change(screen.getByRole('combobox', { name: '搜索收藏、项目或命令' }), { target: { value: '同时编辑' } });
    await waitFor(() => expect(screen.getByRole('option', { name: '搜索全部收藏「同时编辑」' })).toBeVisible());
    expect(screen.queryByRole('option', { name: '收藏 · 离线冲突处理已修订' })).not.toBeInTheDocument();
  }, 15000);

  it('drops cached detail and command-palette phrases immediately when image consent is revoked', async () => {
    const api = await admin();
    const ui = userEvent.setup();
    await api.setImageAnalysisPreferences({ enabled: true, consent_version: 'deepseek-images-v1' });
    const saved = await note(api, '白板草图', '架构图记录');
    api.setMockSearchPhrases(saved.id, ['白板架构']);

    // Hold post-revoke refetches pending so any stale cached phrases would be caught immediately.
    let imageConsentEnabled = true;
    const origGet = api.getCollection.bind(api);
    const origSearch = api.searchCollections.bind(api);
    const origSetImage = api.setImageAnalysisPreferences.bind(api);
    let releaseSearch!: () => void;
    let releaseDetail!: () => void;
    const pendingSearch = new Promise<void>((resolve) => { releaseSearch = resolve; });
    const pendingDetail = new Promise<void>((resolve) => { releaseDetail = resolve; });
    vi.spyOn(api, 'getCollection').mockImplementation(async (id, signal) => {
      const col = await origGet(id, signal);
      if (!imageConsentEnabled && id === saved.id) {
        await pendingDetail;
        return { ...col, organization: { ...col.organization, search_phrases: undefined } };
      }
      return col;
    });
    vi.spyOn(api, 'searchCollections').mockImplementation(async (params, signal) => {
      if (!imageConsentEnabled && params.q?.includes('白板架构')) {
        await pendingSearch;
        return { items: [], next_cursor: undefined };
      }
      return origSearch(params, signal);
    });
    vi.spyOn(api, 'setImageAnalysisPreferences').mockImplementation(async (body) => {
      const res = await origSetImage(body);
      imageConsentEnabled = Boolean(res.enabled);
      return res;
    });

    mount(api, `/collections/${saved.id}`);
    await ui.click(await screen.findByText('更多管理与整理详情'));
    expect(await screen.findByText('找回用的说法')).toBeVisible();
    expect(screen.getByText('白板架构')).toBeVisible();

    // Prime command palette cache.
    await ui.click(screen.getByRole('button', { name: '搜索或跳转' }));
    fireEvent.change(screen.getByRole('combobox', { name: '搜索收藏、项目或命令' }), { target: { value: '白板架构' } });
    await screen.findByRole('option', { name: '收藏 · 白板草图' });
    await ui.keyboard('{Escape}');

    // Go to settings and revoke image analysis consent.
    await ui.click(screen.getByRole('link', { name: '设置' }));
    await ui.click(await screen.findByRole('button', { name: '关闭图片理解' }));
    await screen.findByRole('button', { name: '开启图片理解' });

    // Even while the post-revoke search request is still in flight, stale cached hit must not appear.
    await ui.click(screen.getByRole('button', { name: '搜索或跳转' }));
    fireEvent.change(screen.getByRole('combobox', { name: '搜索收藏、项目或命令' }), { target: { value: '白板架构' } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(screen.queryByRole('option', { name: '收藏 · 白板草图' })).not.toBeInTheDocument();
    releaseSearch();
    await ui.keyboard('{Escape}');

    // Returning to detail must not render stale cached phrases while the fresh detail is loading.
    await ui.click(screen.getByRole('link', { name: '全部收藏' }));
    await ui.click(await screen.findByRole('link', { name: '白板草图' }));
    expect(screen.queryByText('找回用的说法')).not.toBeInTheDocument();
    releaseDetail();
    await screen.findByText('架构图记录');
    await ui.click(await screen.findByText('更多管理与整理详情'));
    expect(screen.queryByText('找回用的说法')).not.toBeInTheDocument();
  });
});
