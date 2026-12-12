import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '../App';
import { createDocumentFromPlainText, EMPTY_DOCUMENT } from '../lib/document';
import { createTestAdapter, type TestAdapter } from '../test-adapter/mockServer';

vi.hoisted(() => {
  vi.stubEnv('BASE_URL', '/_spark_apk/');
});

afterAll(() => { vi.unstubAllEnvs(); });
beforeEach(() => {
  vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Android WebView SparkAndroid/2 SparkMobile/1');
});
afterEach(() => { vi.restoreAllMocks(); });

async function setup(titles: string[] = [], prepare?: (api: TestAdapter) => Promise<void>) {
  const api = createTestAdapter();
  await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
  for (const title of titles) {
    const id = crypto.randomUUID();
    await api.createCollection({
      id, document: createDocumentFromPlainText(title), intent: '', upload_ids: [], project_ids: [], tag_ids: [],
    }, id);
  }
  await prepare?.(api);
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/inbox']}><AppProviders api={api}><AppRoutes /></AppProviders></MemoryRouter>);
  await screen.findByRole('region', { name: '收藏画廊' });
  return { api, user };
}

function navigation() {
  return within(screen.getByRole('navigation', { name: '手机底部导航' }));
}

function systemBack() {
  const detail = { allowNavigation: null };
  fireEvent(window, new CustomEvent('spark:system-back', { detail }));
  return detail.allowNavigation;
}

describe('Android gallery', () => {
  it('filters the featured item and thumbnails by image, text and link', async () => {
    const { user } = await setup(['山行笔记'], async api => {
      const file = new File(['png-bytes'], '山.png', { type: 'image/png' });
      const upload = await api.createUpload({ filename: file.name, mime_type: 'image/png', size_bytes: file.size }, 'photo');
      await api.uploadFileBytes(upload, file);
      await api.completeUpload(upload.id);
      const base = { document: EMPTY_DOCUMENT, intent: '', tag_ids: [], project_ids: [] };
      await api.createCollection({ ...base, id: crypto.randomUUID(), manual_title: '山景', upload_ids: [upload.id] }, 'image');
      await api.createCollection({ ...base, id: crypto.randomUUID(), manual_title: '路线', upload_ids: [],
        original_url: 'https://example.com/trail' }, 'link');
    });
    const filters = within(screen.getByRole('group', { name: '收藏类型' }));
    expect(filters.getByRole('button', { name: '全部', pressed: true })).toBeVisible();
    const strip = await screen.findByRole('group', { name: '切换收藏' });
    expect(within(strip).getAllByRole('button')).toHaveLength(3);
    for (const [type, title] of [['图片', '山景'], ['文字', '山行笔记'], ['链接', '路线']]) {
      await user.click(filters.getByRole('button', { name: type }));
      const article = await screen.findByRole('article', { name: title });
      expect(filters.getByRole('button', { name: type, pressed: true })).toBeVisible();
      expect(within(screen.getByRole('group', { name: '切换收藏' })).getAllByRole('button')).toHaveLength(1);
      if (type === '图片') expect(await within(article).findByRole('img', { name: title })).toBeVisible();
    }
  });

  it('selects a thumbnail and swipes horizontally without advancing on a vertical drag', async () => {
    const { user, api } = await setup(['海边', '山谷', '森林']);
    const [, middle, last] = (await api.listCollections()).items;
    const selectMiddle = `选择：${middle.display_title}`;
    await user.click(await screen.findByRole('button', { name: selectMiddle }));
    const article = await screen.findByRole('article', { name: middle.display_title });
    async function swipe(target: HTMLElement, clientX: number, clientY: number) {
      await user.pointer([
        { keys: '[TouchA>]', target, coords: { clientX: 160, clientY: 100 } },
        { pointerName: 'TouchA', target, coords: { clientX, clientY } },
        { keys: '[/TouchA]', target },
      ]);
    }
    await swipe(article, 90, 240);
    expect(screen.getByRole('button', { name: selectMiddle, pressed: true })).toBeVisible();
    await swipe(article, 40, 100);
    const end = await screen.findByRole('article', { name: last.display_title });
    await swipe(end, 280, 100);
    expect(await screen.findByRole('button', { name: selectMiddle, pressed: true })).toBeVisible();
  });

  it('preserves selection and type on detail return and consumes system back only in the grid', async () => {
    const { user, api } = await setup(['日落', '日出']);
    const [first, second] = (await api.listCollections()).items;
    await user.click(screen.getByRole('button', { name: '文字' }));
    await user.click(await screen.findByRole('button', { name: `选择：${second.display_title}` }));
    await user.click(screen.getByRole('link', { name: `查看详情：${second.display_title}` }));
    await screen.findByRole('button', { name: '编辑' });
    await user.click(screen.getByRole('link', { name: '返回' }));
    await screen.findByRole('article', { name: second.display_title });
    expect(screen.getByRole('button', { name: '文字', pressed: true })).toBeVisible();

    await user.click(screen.getByRole('button', { name: '切换为网格' }));
    const grid = within(screen.getByRole('group', { name: '网格浏览' }));
    expect(grid.getByRole('button', { name: `选择：${second.display_title}`, pressed: true })).toBeVisible();
    expect(systemBack()).toBe(false);
    await screen.findByRole('article', { name: second.display_title });
    expect(systemBack()).toBe(true);
    await user.click(screen.getByRole('button', { name: '切换为网格' }));
    await user.click(screen.getByRole('button', { name: `选择：${first.display_title}` }));
    expect(await screen.findByRole('article', { name: first.display_title })).toBeVisible();
  });

  it('opens the original inbox from the menu and returns to the gallery', async () => {
    const { user } = await setup();
    await user.click(screen.getByRole('button', { name: '灵光，更多导航' }));
    const drawer = within(await screen.findByRole('dialog', { name: '导航菜单' }));
    await user.click(drawer.getByRole('link', { name: '收件箱' }));
    await screen.findByRole('heading', { name: '收件箱' });
    expect(screen.getByRole('region', { name: '快速收集' })).toBeVisible();
    await user.click(screen.getByRole('link', { name: '返回收藏画廊' }));
    expect(await screen.findByRole('region', { name: '收藏画廊' })).toBeVisible();
  });

  it('links from the empty marked tab to collections and finds only the marked item by tag', async () => {
    const { user, api } = await setup(['灵感', '未选中']);
    await user.click(navigation().getByRole('link', { name: '标记' }));
    await screen.findByRole('heading', { name: '还没有标记' });
    await user.click(screen.getByRole('link', { name: '去收藏里添加标记' }));
    await user.click(await screen.findByRole('button', { name: '选择：灵感' }));
    await user.click(screen.getByRole('button', { name: '添加标记', pressed: false }));
    await screen.findByRole('button', { name: '取消标记', pressed: true });
    const [mark] = (await api.listTags({ q: '标记' })).items;
    const list = vi.spyOn(api, 'listCollections');
    await user.click(navigation().getByRole('link', { name: '标记' }));
    const marked = within(await screen.findByRole('region', { name: '标记画廊' }));
    expect(await marked.findByRole('article', { name: '灵感' })).toBeVisible();
    expect(marked.queryByRole('button', { name: '选择：未选中' })).toBeNull();
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ tag_id: mark.id }), expect.any(AbortSignal));
  });

  it('saves a link from the plus button and finds it through global search', async () => {
    const { user } = await setup();
    await screen.findByRole('heading', { name: '还没有收藏' });
    await user.click(navigation().getByRole('button', { name: '记一条' }));
    const sheet = within(await screen.findByRole('dialog', { name: '记一条' }));
    await user.click(sheet.getByRole('button', { name: '更多' }));
    await user.click(screen.getByRole('menuitem', { name: '附加网址' }));
    await user.type(sheet.getByRole('textbox', { name: '附加网址' }), 'https://trail.example.com/path');
    await user.click(sheet.getByRole('button', { name: '保存收藏' }));
    await screen.findByRole('article', { name: 'trail.example.com' });
    expect(screen.queryByRole('dialog', { name: '记一条' })).toBeNull();
    await user.click(screen.getByRole('link', { name: '搜索全部收藏' }));
    const search = await screen.findByRole('searchbox', { name: '搜索收藏' });
    await waitFor(() => expect(search).toHaveFocus());
    await user.type(search, 'trail{Enter}');
    await screen.findByText(/搜索「trail」结果：共 1 条/);
    expect(screen.getByRole('link', { name: '查看详情：trail.example.com' })).toBeVisible();
  });
});
