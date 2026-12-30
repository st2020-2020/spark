import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '../App';
import { ApiError } from '../api/errors';
import type { Collection } from '../api/types';
import { advanceAuthSession } from '../lib/authSession';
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
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

it('trashes the selected notes one by one, keeps only the failed one selected, and lets partial successes be undone', async () => {
  const api = await admin();
  const ui = userEvent.setup();
  const kept = await note(api, '批量甲');
  const second = await note(api, '批量乙');
  const third = await note(api, '批量丙');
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
  expect((await api.getCollection(second.id)).deleted_at).toBeTruthy();
  expect((await api.getCollection(third.id)).deleted_at).toBeTruthy();

  // Partial trash success still offers undo for the 2 items that moved to trash
  await ui.click(screen.getByRole('button', { name: '撤销已移入项' }));
  expect(await screen.findByText('已恢复 2 条收藏')).toBeInTheDocument();
  expect((await api.getCollection(second.id)).deleted_at).toBeFalsy();
  expect((await api.getCollection(third.id)).deleted_at).toBeFalsy();
  expect((await api.getCollection(kept.id)).deleted_at).toBeFalsy();
});

it('files the selected notes via the searchable project picker (no native select) and counts notes already in it as done', async () => {
  const api = await admin();
  const ui = userEvent.setup();
  const other = await api.createProject({ name: '其他干扰项目', description: '', focus_points: [] }, 'bulk-other');
  const project = await api.createProject({ name: '批量目标项目', description: '', focus_points: [] }, 'bulk-project');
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
  expect(bar.querySelector('select')).toBeNull();

  await ui.click(within(bar).getByRole('button', { name: '加入项目' }));
  const picker = await screen.findByRole('dialog', { name: '选择要加入的项目' });
  await ui.type(within(picker).getByRole('searchbox', { name: '筛选已有项目' }), '目标');
  expect(within(picker).queryByRole('button', { name: other.name })).not.toBeInTheDocument();
  await ui.click(within(picker).getByRole('button', { name: project.name }));

  expect(await screen.findByText('已将 2 条加入「批量目标项目」')).toBeInTheDocument();
  expect(decide).toHaveBeenCalledTimes(1);
  expect(decide.mock.calls[0][0]).toBe(first.id);
  const filed = await api.getCollection(first.id);
  expect(filed.projects.some((p) => p.project_id === project.id)).toBe(true);
  expect((await api.getCollection(second.id)).projects).toHaveLength(1);
});

it('does not file a note after leaving while its version is being read', async () => {
  const api = await admin();
  const ui = userEvent.setup();
  const project = await api.createProject({ name: '离页目标', description: '', focus_points: [] }, 'leave-project');
  const item = await note(api, '离页前的笔记');
  mount(api, '/collections');
  await screen.findByText('离页前的笔记');
  await ui.click(screen.getByRole('button', { name: '选择' }));
  await ui.click(screen.getByRole('checkbox', { name: '选择「离页前的笔记」' }));
  const bar = screen.getByRole('region', { name: '批量操作' });
  await ui.click(within(bar).getByRole('button', { name: '加入项目' }));
  const picker = await screen.findByRole('dialog', { name: '选择要加入的项目' });
  let release!: (value: Collection) => void;
  const pending = new Promise<Collection>((resolve) => { release = resolve; });
  const read = vi.spyOn(api, 'getCollection').mockReturnValueOnce(pending);
  const write = vi.spyOn(api, 'updateProjectDecisions');
  await ui.click(within(picker).getByRole('button', { name: project.name }));
  expect(read).toHaveBeenCalledWith(item.id);
  await ui.click(screen.getAllByRole('link', { name: '收件箱' })[0]);
  await screen.findByRole('heading', { name: '收件箱' });
  await act(async () => { release(item); await pending; });
  expect(write).not.toHaveBeenCalled();
});

it('filters saved time with pill buttons instead of a native select on /collections', async () => {
  const api = await admin();
  const ui = userEvent.setup();
  await note(api, '时间胶囊验证');
  const listSpy = vi.spyOn(api, 'listCollections');

  mount(api, '/collections');
  await screen.findByText('时间胶囊验证');
  await ui.click(screen.getByRole('button', { name: '筛选' }));

  const timeGroup = screen.getByRole('group', { name: '按保存时间筛选' });
  expect(timeGroup.querySelector('select')).toBeNull();
  expect(within(timeGroup).getByRole('button', { name: '全部时间' })).toHaveAttribute('aria-pressed', 'true');

  listSpy.mockClear();
  await ui.click(within(timeGroup).getByRole('button', { name: '近 7 天' }));
  expect(within(timeGroup).getByRole('button', { name: '近 7 天' })).toHaveAttribute('aria-pressed', 'true');
  await waitFor(() => {
    expect(listSpy.mock.calls.some(([q]) => Boolean(q?.created_from))).toBe(true);
  });

  await ui.click(screen.getByRole('button', { name: '清除时间筛选' }));
  expect(within(timeGroup).getByRole('button', { name: '全部时间' })).toHaveAttribute('aria-pressed', 'true');
});

it('stops dispatching queued bulk writes when leaving the page mid-batch', async () => {
  const api = await admin();
  const ui = userEvent.setup();
  for (let i = 1; i <= 6; i += 1) {
    await note(api, `离页批量${i}`);
  }
  const resolvers: Array<() => void> = [];
  const rawSetRead = api.setReadState.bind(api);
  const readSpy = vi.spyOn(api, 'setReadState').mockImplementation(
    (id, body) =>
      new Promise<Collection>((resolve, reject) => {
        resolvers.push(() => {
          rawSetRead(id, body).then(resolve, reject);
        });
      }),
  );

  mount(api, '/collections');
  await screen.findByText('离页批量6');
  await ui.click(screen.getByRole('button', { name: '选择' }));
  const bar = screen.getByRole('region', { name: '批量操作' });
  await ui.click(within(bar).getByRole('checkbox', { name: '全选已加载' }));
  await ui.click(within(bar).getByRole('button', { name: '标为已读' }));

  await waitFor(() => expect(readSpy).toHaveBeenCalledTimes(4));

  // Leave /collections before items 5 and 6 are dispatched
  await ui.click(screen.getAllByRole('link', { name: '收件箱' })[0]);
  await screen.findByRole('heading', { name: '收件箱' });

  resolvers.forEach((fn) => fn());
  await new Promise((r) => setTimeout(r, 30));

  expect(readSpy).toHaveBeenCalledTimes(4);
});

it('stops queued bulk writes and ignores undo when the auth session changes', async () => {
  const api = await admin();
  const ui = userEvent.setup();
  for (let i = 1; i <= 6; i += 1) {
    await note(api, `切号批量${i}`);
  }
  const resolvers: Array<() => void> = [];
  const rawSetRead = api.setReadState.bind(api);
  const readSpy = vi.spyOn(api, 'setReadState').mockImplementation(
    (id, body) =>
      new Promise<Collection>((resolve, reject) => {
        resolvers.push(() => {
          rawSetRead(id, body).then(resolve, reject);
        });
      }),
  );

  const view = mount(api, '/collections');
  await screen.findByText('切号批量6');
  await ui.click(screen.getByRole('button', { name: '选择' }));
  const bar = screen.getByRole('region', { name: '批量操作' });
  await ui.click(within(bar).getByRole('checkbox', { name: '全选已加载' }));
  await ui.click(within(bar).getByRole('button', { name: '标为已读' }));

  await waitFor(() => expect(readSpy).toHaveBeenCalledTimes(4));
  // Simulate session switch while the first 4 writes are still in-flight
  advanceAuthSession('other-account-id');
  resolvers.forEach((fn) => fn());
  await new Promise((r) => setTimeout(r, 30));
  expect(readSpy).toHaveBeenCalledTimes(4);
  view.unmount();

  // Verify trash undo is strictly bound to its originating auth session
  const api2 = await admin();
  await note(api2, '撤销绑定会话');
  const restoreSpy = vi.spyOn(api2, 'restoreCollection');
  mount(api2, '/collections');
  await screen.findByText('撤销绑定会话');
  await ui.click(screen.getByRole('button', { name: '选择' }));
  const bar2 = screen.getByRole('region', { name: '批量操作' });
  await ui.click(within(bar2).getByRole('checkbox', { name: '全选已加载' }));
  await ui.click(within(bar2).getByRole('button', { name: '移入回收站' }));
  const undoBtn = await screen.findByRole('button', { name: '撤销' });

  advanceAuthSession('different-user');
  await ui.click(undoBtn);
  await new Promise((r) => setTimeout(r, 20));
  expect(restoreSpy).not.toHaveBeenCalled();
});

it('shows a note whose whole body is its link only as the link card', async () => {
  const api = await admin();
  const url = 'https://example.com/only/the/link';
  await note(api, url, { original_url: url });
  await note(api, `读这篇 ${url}`, { original_url: url });

  mount(api, '/collections');
  // The link strip names the domain and path apart, so the full URL as text can only be a body line.
  const linkOnly = await screen.findByRole('article', { name: url });
  expect(within(linkOnly).queryByText(url)).not.toBeInTheDocument();
  expect(within(linkOnly).getAllByRole('link', { name: /example\.com/ }).length).toBeGreaterThan(0);
  // Words of one's own stay; the address after them is the strip's job.
  expect(screen.getByText('读这篇')).toBeInTheDocument();
  expect(screen.queryByText(`读这篇 ${url}`)).not.toBeInTheDocument();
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

it('remembers searches only after one is submitted and isolates them per account', async () => {
  const api = await admin();
  const ui = userEvent.setup();
  await note(api, '找回测试');
  const view = mount(api, '/collections');
  const box = await screen.findByPlaceholderText('搜索文字或网址…');
  expect(screen.queryByRole('group', { name: '最近搜索' })).not.toBeInTheDocument();

  await ui.type(box, '找回{Enter}');
  await ui.clear(box);
  const recent = await screen.findByRole('group', { name: '最近搜索' });
  await ui.click(within(recent).getByRole('button', { name: '找回' }));
  expect(box).toHaveValue('找回');
  expect(await screen.findByText(/搜索「找回」结果/)).toBeInTheDocument();

  // Switch to another user and verify User A's recent searches do not leak
  await api.logout();
  const ver = await api.sendVerification({ email: 'recent-b@example.test', purpose: 'register' });
  const code = api.getLastVerificationCode('recent-b@example.test')!;
  await api.register({
    email: 'recent-b@example.test',
    password: 'Password1234!',
    challenge_id: ver.challenge_id,
    verification_code: code,
    invite_code: 'SPARK-TEST-0001',
  });
  view.unmount();
  mount(api, '/collections');
  await screen.findByPlaceholderText('搜索文字或网址…');
  expect(screen.queryByRole('group', { name: '最近搜索' })).not.toBeInTheDocument();
});

// The export action must only read selected details. It must never mark them
// read, trigger AI work or use the whole-account ZIP endpoint.
async function selectForExport(count: number) {
  const api = await admin();
  const ui = userEvent.setup();
  const notes: Collection[] = [];
  for (let i = 0; i < count; i++) notes.push(await note(api, '潮汐笔记 ' + i));
  const getDetail = api.getCollection.bind(api);
  const read = vi.spyOn(api, 'getCollection');
  const all = vi.spyOn(api, 'exportMyData');
  const saved: string[] = [];
  const files: Blob[] = [];
  class TestURL extends URL {
    static createObjectURL = (blob: Blob | MediaSource) => {
      files.push(blob as Blob);
      return 'blob:notes';
    };
    static revokeObjectURL = vi.fn();
  }
  vi.stubGlobal('URL', TestURL);
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    saved.push(this.download);
  });
  mount(api, '/collections');
  await screen.findByText('潮汐笔记 0');
  await ui.click(screen.getByRole('button', { name: '选择' }));
  const bar = within(screen.getByRole('region', { name: '批量操作' }));
  await ui.click(bar.getByRole('checkbox', { name: '全选已加载' }));
  const trigger = bar.getByRole('button', { name: '导出' });
  await ui.click(trigger);
  const panel = within(await screen.findByRole('dialog', { name: '导出所选收藏' }));
  const start = panel.getByRole('button', { name: '导出 ' + count + ' 条' });
  expect(read).not.toHaveBeenCalled();
  expect(all).not.toHaveBeenCalled();
  return { ui, notes, api, panel, start, trigger, read, getDetail, saved, files, all, bar };
}

function fileText(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsText(blob);
  });
}

it('reports individual errors and retries just those items, preserving selection and list order in a single text file', async () => {
  const { ui, notes, panel, start, read, getDetail, saved, files, all, bar } = await selectForExport(3);
  const failed = notes[1].id;
  let once = true;
  read.mockImplementation(async id => {
    if (id === failed && once) {
      once = false;
      throw new TypeError('transport');
    }
    return getDetail(id);
  });
  await ui.click(panel.getByRole('radio', { name: /纯文本/ }));
  await ui.click(start);
  const retry = await panel.findByRole('button', { name: '重试并导出' });
  expect(panel.getByRole('button', { name: '仅导出 2 条' })).toBeEnabled();
  expect(panel.getByText(/潮汐笔记 1/)).toBeInTheDocument();
  expect(saved).toEqual([]);
  await ui.click(retry);
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]).toMatch(/\.txt$/);
  expect(read.mock.calls.map(([id]) => id)).toEqual([...read.mock.calls.slice(0, 3).map(([id]) => id), failed]);
  const file = await fileText(files[0]);
  const order = read.mock.calls.slice(0, 3).map(([id]) => notes.findIndex(c => c.id === id));
  expect(file.match(/潮汐笔记 \d/g)).toEqual(order.map(n => '潮汐笔记 ' + n));
  expect(bar.getByRole('status')).toHaveTextContent('已选 3 条');
  expect(all).not.toHaveBeenCalled();
});

it('only saves a partial Markdown export on explicit request and never copies a trashed note', async () => {
  const { ui, notes, panel, start, read, getDetail, files, saved } = await selectForExport(2);
  read.mockImplementation(async id => {
    const item = await getDetail(id);
    return id === notes[0].id ? { ...item, deleted_at: item.created_at } : item;
  });
  await ui.click(start);
  const partial = await panel.findByRole('button', { name: '仅导出 1 条' });
  expect(files).toHaveLength(0);
  await ui.click(partial);
  await waitFor(() => expect(saved[0]).toMatch(/\.md$/));
  const file = await fileText(files[0]);
  expect(file).toContain('潮汐笔记 1');
  expect(file).not.toContain('潮汐笔记 0');
  expect(read).toHaveBeenCalledTimes(2);
});

it('cancels four outstanding reads, ignores late completions and returns focus to the export action', async () => {
  const { ui, start, trigger, read, getDetail, files } = await selectForExport(6);
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  read.mockImplementation(async id => { await gate; return getDetail(id); });
  await ui.click(start);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(4));
  await ui.keyboard('{Escape}');
  expect(trigger).toHaveFocus();
  expect(read.mock.calls.every(([, signal]) => signal?.aborted)).toBe(true);
  await act(async () => resume());
  expect(read).toHaveBeenCalledTimes(4);
  expect(files).toHaveLength(0);
});

it('rejects a changed session during the final download check', async () => {
  const { api, ui, start, files, read } = await selectForExport(1);
  const same = await api.currentSession();
  const session = vi.spyOn(api, 'currentSession')
    .mockResolvedValueOnce(same)
    .mockResolvedValueOnce({ ...same, user: { ...same.user, id: 'new-account' } });
  await ui.click(start);
  await waitFor(() => expect(session).toHaveBeenCalledTimes(2));
  expect(read).toHaveBeenCalledTimes(1);
  expect(files).toHaveLength(0);
});

it('does not fetch any selected note when the account check is unavailable', async () => {
  const { api, ui, start, files, read, panel } = await selectForExport(2);
  vi.spyOn(api, 'currentSession').mockRejectedValueOnce(new TypeError('offline'));
  await ui.click(start);
  expect(await panel.findByRole('alert')).toHaveTextContent('未能确认当前账号');
  expect(read).not.toHaveBeenCalled();
  expect(files).toHaveLength(0);
  await ui.click(start);
  await waitFor(() => expect(files).toHaveLength(1));
});

it('forgets any export snapshot on hiding the tab, including while waiting for final verification', async () => {
  const { api, ui, panel, start, read, getDetail, files } = await selectForExport(1);
  const same = await api.currentSession();
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const session = vi.spyOn(api, 'currentSession')
    .mockResolvedValueOnce(same)
    .mockImplementationOnce(async () => { await gate; return same; });
  await ui.click(start);
  await waitFor(() => expect(session).toHaveBeenCalledTimes(2));
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  visibility.mockReturnValue('visible');
  read.mockImplementation(async id => ({ ...await getDetail(id), deleted_at: '2026-12-01T12:00:00Z' }));
  await act(async () => resume());
  expect(files).toHaveLength(0);
  await ui.click(panel.getByRole('button', { name: '导出 1 条' }));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(await panel.findByText('收藏已不可用')).toBeInTheDocument();
  expect(files).toHaveLength(0);
});

it('rejects expired session results and reloads details before a new download attempt', async () => {
  const { api, ui, start, panel, read, files } = await selectForExport(1);
  const same = await api.currentSession();
  vi.spyOn(api, 'currentSession').mockResolvedValueOnce(same)
    .mockResolvedValueOnce({ ...same, expires_at: new Date(Date.now() - 1).toISOString() });
  await ui.click(start);
  expect(await panel.findByRole('alert')).toHaveTextContent('未能确认当前账号');
  expect(files).toHaveLength(0);
  await ui.click(start);
  await waitFor(() => expect(files).toHaveLength(1));
  expect(read).toHaveBeenCalledTimes(2);
});

it('keeps keyboard focus inside partial downloads while performing the final account check', async () => {
  const { api, ui, panel, start, read, files } = await selectForExport(2);
  read.mockRejectedValueOnce(new TypeError('offline'));
  await ui.click(start);
  const partial = await panel.findByRole('button', { name: '仅导出 1 条' });
  const same = await api.currentSession();
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  vi.spyOn(api, 'currentSession').mockImplementationOnce(async () => { await gate; return same; });
  partial.focus();
  await ui.keyboard('{Enter}');
  expect(panel.getByRole('button', { name: '取消' })).toHaveFocus();
  expect(panel.getByRole('status')).toHaveTextContent('正在核对账号');
  await act(async () => resume());
  expect(files).toHaveLength(1);
  expect(panel.getByRole('button', { name: '完成' })).toHaveFocus();
});

it('names the original selection again instead of silently changing the scope of a partial redownload', async () => {
  const { ui, panel, start, read, files } = await selectForExport(2);
  read.mockRejectedValueOnce(new TypeError('offline'));
  await ui.click(start);
  await ui.click(await panel.findByRole('button', { name: '仅导出 1 条' }));
  await waitFor(() => expect(files).toHaveLength(1));
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  visibility.mockReturnValue('visible');
  expect(panel.queryByRole('button', { name: '再次下载' })).toBeNull();
  expect(panel.queryByRole('button', { name: '仅导出 1 条' })).toBeNull();
  expect(files).toHaveLength(1);
  await ui.click(panel.getByRole('button', { name: '导出 2 条' }));
  await waitFor(() => expect(files).toHaveLength(2));
  expect(read).toHaveBeenCalledTimes(4);
});

it.each(['partial', 'list'])('keeps focus inside when a suspended export discards the %s control', async target => {
  const { ui, panel, start, read, files } = await selectForExport(2);
  read.mockRejectedValueOnce(new TypeError('offline'));
  await ui.click(start);
  const partial = await panel.findByRole('button', { name: '仅导出 1 条' });
  const focused = target === 'partial' ? partial : panel.getByRole('list', { name: '未能导出的收藏' });
  focused.focus();
  expect(focused).toHaveFocus();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  visibility.mockReturnValue('visible');
  expect(panel.getByRole('button', { name: '取消' })).toHaveFocus();
  await ui.tab();
  expect(panel.getByRole('button', { name: '导出 2 条' })).toHaveFocus();
  expect(files).toHaveLength(0);
});

it('states the 50-note limit and reads precisely the selected rows after loading more than one page', async () => {
  const api = await admin();
  const ui = userEvent.setup();
  for (let i = 1; i <= 51; i++) await note(api, '车次 ' + i);
  const read = vi.spyOn(api, 'getCollection').mockRejectedValue(new TypeError('offline'));
  mount(api, '/collections');
  await ui.click(await screen.findByRole('button', { name: '加载更多' }));
  await waitFor(() => expect(screen.getAllByText(/^车次 /)).toHaveLength(51));
  await ui.click(screen.getByRole('button', { name: '选择' }));
  const bar = within(screen.getByRole('region', { name: '批量操作' }));
  await ui.click(bar.getByRole('checkbox', { name: '选择前 50 条' }));
  expect(bar.getByRole('status')).toHaveTextContent('已选 50 条');
  await ui.click(bar.getByRole('button', { name: '导出' }));
  const dialog = within(screen.getByRole('dialog', { name: '导出所选收藏' }));
  expect(read).not.toHaveBeenCalled();
  await ui.click(dialog.getByRole('button', { name: '导出 50 条' }));
  await waitFor(() => expect(dialog.getByRole('status')).toHaveTextContent('0 条已就绪，50 条未能读取'));
  expect(read).toHaveBeenCalledTimes(50);
  expect(new Set(read.mock.calls.map(([id]) => id)).size).toBe(50);
  expect(dialog.queryByRole('button', { name: /仅导出/ })).toBeNull();
});
