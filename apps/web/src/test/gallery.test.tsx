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
  it('leaves file drops outside the editor to the Android host', async () => {
    await setup();
    const gallery = screen.getByRole('region', { name: '收藏画廊' });
    const file = new File(['image'], 'android.png', { type: 'image/png' });
    const dataTransfer = { types: ['Files'], files: [file], items: [] };
    expect(fireEvent.drop(gallery, { dataTransfer })).toBe(true);
    expect(screen.queryByRole('dialog', { name: '记一条' })).toBeNull();
  });

  it('keeps a useful title, project and excerpt without repeating the saved URL', async () => {
    const url = 'https://github.com/winter/field-notes?ref=reading#chapter';
    const { user } = await setup([], async api => {
      const project = await api.createProject({ name: '阅读计划', description: '', focus_points: [] }, 'project');
      const collection = await api.createCollection({
        id: crypto.randomUUID(), document: createDocumentFromPlainText(`我的读书笔记\n${url}\n明天试试摘录功能`),
        original_url: url, intent: '', upload_ids: [], tag_ids: [], project_ids: [project.id],
      }, 'link');
      api.setMockCollectionExtractions(collection.id, [{
        id: 'preview', content_version: collection.content_version, source_kind: 'url', source_id: url,
        status: 'succeeded', source_title: '网页原题', summary: '网页摘录', updated_at: collection.created_at,
      }]);
    });
    const article = within(await screen.findByRole('article', { name: '我的读书笔记' }));
    expect(article.getByText('github.com')).toBeVisible();
    expect(article.getByText('winter / field-notes')).toBeVisible();
    expect(article.getByText('明天试试摘录功能')).toBeVisible();
    expect(article.getByRole('link', { name: '阅读计划' })).toBeVisible();
    expect(article.getByRole('link', { name: '查看详情：我的读书笔记' })).toBeVisible();
    expect(article.queryByText(/https:|ref=|#chapter|网页原题/)).toBeNull();
    await user.click(screen.getByRole('button', { name: '切换为网格' }));
    const grid = within(screen.getByRole('group', { name: '网格浏览' }));
    expect(grid.getByText('github.com')).toBeVisible();
    expect(grid.getByText('明天试试摘录功能')).toBeVisible();
    expect(grid.queryByText(/https:|ref=|#chapter/)).toBeNull();
  });

  it('uses the preview or decoded path when the title and body consist of the same URL', async () => {
    const urls = ['https://example.test/%E5%B1%B1%E8%B0%B7/%ZZ?src=mail#note', 'https://example.test/book'];
    const { user } = await setup([], async api => {
      for (const url of urls) {
        const saved = await api.createCollection({
          id: crypto.randomUUID(), document: createDocumentFromPlainText(url), original_url: url,
          intent: '', upload_ids: [], project_ids: [], tag_ids: [],
        }, url);
        if (url === urls[1]) api.setMockCollectionExtractions(saved.id, [{
          id: 'preview', content_version: saved.content_version, source_kind: 'url', source_id: url,
          status: 'succeeded', source_title: '沿途所见', summary: '冬天的第一场雪', updated_at: saved.created_at,
        }]);
      }
    });
    await user.click(await screen.findByRole('button', { name: '选择：沿途所见' }));
    const feature = await screen.findByRole('article', { name: '沿途所见' });
    expect(within(feature).getByText('冬天的第一场雪')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '选择：山谷' }));
    const gallery = screen.getByRole('region', { name: '收藏画廊' });
    expect(within(gallery).getByRole('link', { name: '查看详情：山谷' })).toBeVisible();
    expect(gallery).not.toHaveTextContent(/https:|src=|#note|%ZZ/);
  });

  it('moves between the two weeks and closes the detail before navigating to a day', async () => {
    const { user } = await setup(['雨停了']);
    await user.click(screen.getByRole('button', { name: '灵光，更多导航' }));
    const drawer = within(await screen.findByRole('dialog', { name: '导航菜单' }));
    const calendar = within(drawer.getByRole('region', { name: '灵光日历' }));
    const days = calendar.getAllByRole('link', { name: /周.+ · \d+ 条$/ });
    expect(days).toHaveLength(14);
    days[13].focus();
    await user.keyboard('{ArrowUp}');
    expect(days[6]).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(days[13]).toHaveFocus();
    const toggle = calendar.getByRole('button', { name: /^灵光小天空/ });
    await user.click(toggle);
    const detail = within(await calendar.findByRole('dialog', { name: '灵光日历详情' }));
    expect(detail.getByText('近 12 周')).toBeVisible();
    expect(systemBack()).toBe(false);
    await waitFor(() => expect(toggle).toHaveFocus());
    expect(calendar.queryByRole('dialog')).toBeNull();
    await user.click(days[13]);
    expect(await screen.findByRole('button', { name: /清除日期筛选/ })).toBeVisible();
  });

  it('keeps the selected item and the last five thumbnails after loading another page', async () => {
    let title = '';
    const { user } = await setup(['山路', '溪水', '树林', '日光', '海边', '石桥'], async api => {
      const list = api.listCollections;
      title = (await list()).items[5].display_title;
      api.listCollections = (query, signal) => list({ ...query, limit: 4 }, signal);
    });
    await user.click(screen.getByRole('button', { name: '切换为网格' }));
    const grid = within(await screen.findByRole('group', { name: '网格浏览' }));
    expect(grid.getAllByRole('button')).toHaveLength(4);
    await user.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(grid.getAllByRole('button')).toHaveLength(6));
    const name = `选择：${title}`;
    await user.click(grid.getByRole('button', { name }));
    const strip = within(await screen.findByRole('group', { name: '切换收藏' }));
    expect(strip.getAllByRole('button')).toHaveLength(5);
    expect(strip.getByRole('button', { name, pressed: true })).toBeVisible();
    expect(screen.getByRole('article', { name: title })).toBeVisible();
  });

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
  }, 15000);

  it('shows multi-image count badges and a non-interactive grid marked indicator', async () => {
    const { user, api } = await setup(['普通笔记'], async adapter => {
      const uploadIds: string[] = [];
      for (const name of ['图一.png', '图二.png']) {
        const file = new File(['png-bytes'], name, { type: 'image/png' });
        const upload = await adapter.createUpload({ filename: file.name, mime_type: 'image/png', size_bytes: file.size }, name);
        await adapter.uploadFileBytes(upload, file);
        await adapter.completeUpload(upload.id);
        uploadIds.push(upload.id);
      }
      const mark = await adapter.createTag({ name: '标记' }, 'mark-tag');
      await adapter.createCollection({
        id: crypto.randomUUID(), manual_title: '双图手记', document: EMPTY_DOCUMENT,
        intent: '', upload_ids: uploadIds, tag_ids: [mark.id], project_ids: [],
      }, 'two-images');
    });
    const article = await screen.findByRole('article', { name: '双图手记' });
    expect(within(article).getByText('1 / 2')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '切换为网格' }));
    const grid = within(await screen.findByRole('group', { name: '网格浏览' }));
    expect(grid.getAllByRole('button')).toHaveLength(2);
    expect(grid.getByText('2 图')).toBeVisible();
    expect(grid.getByLabelText('已标记')).toBeVisible();
    expect((await api.listCollections()).items).toHaveLength(2);
  });

  it('omits the redundant gallery return link on detail pages and hides keyboard shortcuts in settings', async () => {
    const { user } = await setup(['雨夜摘录']);
    await user.click(await screen.findByRole('link', { name: '查看详情：雨夜摘录' }));
    await screen.findByRole('button', { name: '编辑' });
    expect(screen.getByRole('link', { name: '返回' })).toBeVisible();
    expect(screen.queryByRole('link', { name: '返回收藏画廊' })).toBeNull();
    await user.click(screen.getByRole('link', { name: '返回' }));
    await screen.findByRole('region', { name: '收藏画廊' });
    await user.click(screen.getByRole('button', { name: '灵光，更多导航' }));
    const drawer = within(await screen.findByRole('dialog', { name: '导航菜单' }));
    expect(drawer.queryByRole('button', { name: '搜索或跳转' })).toBeNull();
    await user.click(drawer.getByRole('link', { name: /设置与会话/ }));
    await screen.findByRole('heading', { name: '设置' });
    expect(screen.queryByRole('region', { name: '键盘快捷键' })).toBeNull();
  });

  it('cycles keyboard focus through the original link inside a single-image preview', async () => {
    const { user } = await setup([], async adapter => {
      const file = new File(['png'], 'hill.png', { type: 'image/png' });
      const upload = await adapter.createUpload({ filename: file.name, mime_type: 'image/png', size_bytes: file.size }, file.name);
      await adapter.uploadFileBytes(upload, file);
      await adapter.completeUpload(upload.id);
      await adapter.createCollection({
        id: crypto.randomUUID(), manual_title: '山间', document: EMPTY_DOCUMENT,
        intent: '', upload_ids: [upload.id], tag_ids: [], project_ids: [],
      }, 'single-image');
    });
    await user.click(await screen.findByRole('link', { name: '查看详情：山间' }));
    const thumbnail = await screen.findByRole('button', { name: '放大查看图片 hill.png' });
    await user.click(thumbnail);
    const dialog = within(await screen.findByRole('dialog', { name: '图片预览 hill.png' }));
    const close = dialog.getByRole('button', { name: '关闭图片预览' });
    const original = await dialog.findByRole('link', { name: '在新标签打开原图' });
    await user.tab();
    expect(close).toHaveFocus();
    await user.tab();
    expect(original).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(original).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(thumbnail).toHaveFocus();
  });

  it('switches and dismisses the attachment lightbox with pointer swipes', async () => {
    const { user } = await setup([], async adapter => {
      const uploadIds: string[] = [];
      for (const name of ['a.png', 'b.png']) {
        const file = new File(['png-bytes'], name, { type: 'image/png' });
        const upload = await adapter.createUpload({ filename: file.name, mime_type: 'image/png', size_bytes: file.size }, name);
        await adapter.uploadFileBytes(upload, file);
        await adapter.completeUpload(upload.id);
        uploadIds.push(upload.id);
      }
      await adapter.createCollection({
        id: crypto.randomUUID(), manual_title: '光影', document: EMPTY_DOCUMENT,
        intent: '', upload_ids: uploadIds, tag_ids: [], project_ids: [],
      }, 'lightbox-col');
    });
    await user.click(await screen.findByRole('link', { name: '查看详情：光影' }));
    await user.click(await screen.findByRole('button', { name: '放大查看图片 a.png' }));
    let dialog = await screen.findByRole('dialog', { name: '图片预览 a.png' });
    const stageOf = (el: HTMLElement) => el.querySelector('.sp-lightbox-stage') as HTMLElement;
    const swipe = async (target: HTMLElement, x1: number, y1: number, x2: number, y2: number) => {
      await user.pointer([
        { keys: '[TouchA>]', target, coords: { clientX: x1, clientY: y1 } },
        { pointerName: 'TouchA', target, coords: { clientX: x2, clientY: y2 } },
        { keys: '[/TouchA]', target },
      ]);
    };
    await swipe(stageOf(dialog), 240, 200, 120, 200);
    dialog = await screen.findByRole('dialog', { name: '图片预览 b.png' });
    await swipe(stageOf(dialog), 120, 200, 240, 200);
    dialog = await screen.findByRole('dialog', { name: '图片预览 a.png' });
    await swipe(stageOf(dialog), 180, 180, 180, 300);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /图片预览/ })).toBeNull());
  });
});
