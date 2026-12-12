// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { Book } from '../src/Book';
import { Login, Preview } from '../src/shared';
import { Capture } from '../src/Panel';
import { Search } from '../src/Search';
import type { Request, State } from '../src/bridge';

const state: State = {
  session: {
    connected: true,
    account_id: 'a',
    account_label: 'writer@example.test',
  },
  counts: {},
  origin: '',
  palette: 'mint',
  hide_dock: false,
  mode: 'system',
  capture_key: 'Control+Option+Space',
  screenshot_key: 'Option+Shift+4',
};
function host() {
  return vi.fn(
    async (
      path: string,
      _method?: string,
      _body?: unknown,
    ): Promise<unknown> => {
      if (path === 'capture') return { item: { id: 'local-note' } };
      if (path === 'projects' || path === 'tags')
        return [{ id: path, name: path === 'projects' ? '速写' : '纸张' }];
      if (path === 'clipboard') return { available: false };
      if (path.startsWith('collections/page')) return { items: [] };
      return [];
    },
  );
}
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  // jsdom does not implement native dialog focus or the Escape cancel event.
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
    this.querySelector('button')?.focus();
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(cleanup);

it('从手帐入口就地续写，切页保留草稿，组合输入不会提前保存', async () => {
  const req = host();
  render(<Book state={state} req={req as Request} refresh={() => {}} />);
  fireEvent.click(
    await screen.findByRole('button', { name: '记下第一条灵感' }),
  );
  const editor = screen.getByRole('textbox', { name: '记录灵感' });
  expect(document.activeElement).toBe(editor);
  fireEvent.change(editor, {
    target: { value: '线稿 https://example.test/ @速' },
  });
  fireEvent.click(await screen.findByRole('option', { name: '@ 速写' }));
  fireEvent.change(editor, {
    target: { value: '线稿 https://example.test/ #纸' },
  });
  fireEvent.click(await screen.findByRole('option', { name: '# 纸张' }));
  fireEvent.click(screen.getByRole('button', { name: '用途' }));
  fireEvent.change(screen.getByRole('textbox', { name: '用途' }), {
    target: { value: '画册参考' },
  });
  fireEvent.paste(editor, {
    clipboardData: {
      files: [new File(['sample'], '纸张.png', { type: 'image/png' })],
    },
  });
  await screen.findByRole('button', { name: '移除 纸张.png' });
  fireEvent.click(screen.getByRole('button', { name: '全部收藏' }));
  fireEvent.click(screen.getByRole('button', { name: /随手记 ⌃⌥␣/ }));
  expect(document.activeElement).toBe(editor);
  fireEvent.click(screen.getByRole('button', { name: '全部收藏' }));
  fireEvent.click(screen.getByRole('button', { name: '自定义置顶标签' }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent(window, new Event('spark-compose'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(editor);
  fireEvent.keyDown(editor, { key: 'Enter', metaKey: true, isComposing: true });
  expect(req.mock.calls.some(([p]) => p === 'capture')).toBe(false);
  fireEvent.keyDown(editor, { key: 'Enter', metaKey: true });
  await screen.findByRole('button', { name: /本机已收下 · 查看/ });
  expect(req).toHaveBeenCalledWith('capture', 'POST', {
    raw_text: '线稿 https://example.test/ ',
    original_url: 'https://example.test/',
    suppress_url: false,
    intent: '画册参考',
    project_ids: ['projects'],
    tag_ids: ['tags'],
    attachments: [{ filename: '纸张.png', data_b64: 'c2FtcGxl' }],
  });
  expect(
    req.mock.calls.some(([p]) => p.startsWith('window/') || p === 'clipboard'),
  ).toBe(false);
});

it('浮窗保存失败保留原稿，成功后才隐藏窗口', async () => {
  const req = host();
  render(<Capture state={state} req={req as Request} />);
  const editor = screen.getByRole('textbox', {
    name: '记录灵感',
  }) as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: '纸上灵感' } });
  req.mockRejectedValueOnce(new Error('本机保存失败'));
  fireEvent.click(screen.getByRole('button', { name: /收下/ }));
  await screen.findByText('本机保存失败');
  expect(editor.value).toBe('纸上灵感');
  expect(req).not.toHaveBeenCalledWith('window/hide', 'POST');
  fireEvent.keyDown(editor, { key: 'Enter', metaKey: true });
  await waitFor(() => expect(req).toHaveBeenCalledWith('window/hide', 'POST'));
});

it('快搜按字面高亮，显示已有项目，Esc 分层返回原稿', async () => {
  const req = host();
  const searchHost: Request = (path, ...args) =>
    path.startsWith('search/local')
      ? Promise.resolve([
          {
            id: 'note',
            display_title: '参考 [图]',
            snippet: '[图]',
            sync_state: 'synced',
            projects: [{ project_id: 'p', name: '画册', decision: 'manual' }],
          },
        ] as never)
      : (req as Request)(path, ...args);
  render(<Capture state={state} req={searchHost} />);
  const editor = screen.getByRole('textbox', { name: '记录灵感' });
  fireEvent.change(editor, { target: { value: '还没写完' } });
  fireEvent.click(screen.getByRole('button', { name: '快搜 ⌘K' }));
  const input = screen.getByRole('textbox', { name: '搜索收藏' });
  fireEvent.change(input, { target: { value: '[图]' } });
  expect(
    (await screen.findAllByText('[图]', { selector: 'mark' })).length,
  ).toBe(2);
  await screen.findByText('画册');
  fireEvent.keyDown(input, { key: 'Escape' });
  expect((input as HTMLInputElement).value).toBe('');
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(
    (screen.getByRole('textbox', { name: '记录灵感' }) as HTMLTextAreaElement)
      .value,
  ).toBe('还没写完');
});

it('登录字段无效时在原位提示，焦点落回需修改的字段', () => {
  render(
    <Login
      state={{ ...state, session: { connected: false } }}
      onSuccess={() => {}}
    />,
  );
  const email = screen.getByRole('textbox', { name: '邮箱' });
  fireEvent.click(screen.getByRole('button', { name: '登录' }));
  expect(document.activeElement).toBe(email);
  expect(screen.getByRole('status').textContent).toBe('请输入有效的邮箱地址。');
  fireEvent.change(email, { target: { value: 'demo@example.test' } });
  fireEvent.click(screen.getByRole('button', { name: '登录' }));
  expect(document.activeElement).toBe(screen.getByLabelText('密码'));
  expect(screen.getByRole('status').textContent).toBe('请输入密码。');
});

it('空内联编辑器从用途输入按 Esc 收起，有原稿时保留编辑现场', async () => {
  render(<Book state={state} req={host() as Request} refresh={() => {}} />);
  fireEvent.click(
    await screen.findByRole('button', { name: '记下第一条灵感' }),
  );
  fireEvent.click(screen.getByRole('button', { name: '用途' }));
  const purpose = screen.getByRole('textbox', { name: '用途' });
  fireEvent.keyDown(purpose, { key: 'Escape' });
  expect(screen.queryByRole('button', { name: /收下/ })).toBeNull();
  expect(document.activeElement).not.toBe(purpose);
  fireEvent.click(screen.getByRole('button', { name: /随手记 ⌃⌥␣/ }));
  const editor = screen.getByRole('textbox', { name: '记录灵感' });
  fireEvent.change(editor, { target: { value: '明日继续' } });
  fireEvent.keyDown(editor, { key: 'Escape' });
  expect(document.activeElement).toBe(editor);
  expect(screen.getByRole('button', { name: /收下/ })).toBeTruthy();
});

it('空发件箱可以从浮窗打开手帐', async () => {
  const req = host();
  render(<Capture state={state} req={req as Request} />);
  fireEvent.click(await screen.findByRole('button', { name: '打开手帐 ⌘O' }));
  expect(req).toHaveBeenCalledWith('window/main', 'POST');
  expect(screen.queryByText(/待同步/)).toBeNull();
});

it.each([
  [0, undefined],
  [2, 'unknown'],
  [0, '0001-01-01T00:00:00Z'],
] as const)(
  '断开设备时按 %i 条待处理记录说明后果，省略未知日期',
  async (count, expires_at) => {
    render(
      <Book
        state={{
          ...state,
          counts: { local_saved: count },
          session: { ...state.session, expires_at },
        }}
        req={host() as Request}
        refresh={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /设备与外观/ }));
    expect(screen.queryByText(/有效至/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '断开此设备' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toContain(
      count ? '2 条待处理记录' : '需要重新登录',
    );
    expect(dialog.textContent).not.toContain('0 条待处理记录');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
  },
);

it('手帐搜索按字面高亮，同时呈现已归类项目与本机待同步条目', async () => {
  const req = host();
  const searchHost: Request = (path, ...args) =>
    path.startsWith('search/local')
      ? Promise.resolve([
          {
            id: 'note',
            display_title: '[草图] 步道',
            snippet: '河岸',
            sync_state: 'synced',
            primary_type: 'image',
            projects: [
              { project_id: 'river', name: '河岸手册', decision: 'manual' },
            ],
          },
          {
            id: 'draft',
            display_title: '[草图] 入口',
            snippet: '现场记录',
            sync_state: 'local_saved',
            primary_type: 'text',
          },
        ] as never)
      : (req as Request)(path, ...args);
  render(<Book req={searchHost} state={state} refresh={() => {}} />);
  const input = screen.getByRole('textbox', { name: '搜索手帐' });
  fireEvent.change(input, { target: { value: '[草图]' } });
  expect(
    (await screen.findAllByText('[草图]', { selector: 'mark' })).length,
  ).toBe(2);
  expect(screen.getByRole('button', { name: /步道.*河岸手册/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: /入口.*待同步/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
  expect(document.activeElement).toBe(input);
  expect(screen.getByRole('heading', { name: '收件箱' })).toBeTruthy();
});

it('截屏权限提示随浮窗扩高，提示内可以打开系统设置，重试后移除旧提示', async () => {
  const req = host();
  render(<Capture state={state} req={req as Request} />);
  const camera = screen.getByRole('button', { name: '选区截屏' });
  fireEvent.click(camera);
  expect(req).toHaveBeenCalledWith('window/screenshot', 'POST');
  const panel = camera.closest('.panel-content')!;
  // jsdom has no layout. Model the taller content reported by WebKit after the event.
  Object.defineProperty(panel, 'offsetHeight', {
    configurable: true,
    value: 252,
  });
  Object.defineProperty(panel, 'scrollHeight', {
    configurable: true,
    value: 256,
  });
  fireEvent(
    window,
    new CustomEvent('spark-error', {
      detail: '需要开启系统“屏幕录制”权限才能使用选区截屏。',
    }),
  );
  const notice = await screen.findByRole('status');
  expect(notice.textContent).toContain('屏幕录制');
  expect(req).toHaveBeenCalledWith('window/resize?height=252', 'POST');
  fireEvent.click(within(notice).getByRole('button', { name: '前往系统设置' }));
  expect(req).toHaveBeenCalledWith('window/settings', 'POST');
  fireEvent.click(camera);
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent(
    window,
    new CustomEvent('spark-error', { detail: '系统截屏未完成' }),
  );
  expect((await screen.findByRole('status')).textContent).toBe(
    '系统截屏未完成',
  );
  expect(screen.queryByRole('button', { name: '前往系统设置' })).toBeNull();
});

it('手帐搜索分层退出，重选当前侧栏也能从搜索或详情返回', async () => {
  const req = host();
  const searchHost: Request = (path, ...args) => {
    if (path.startsWith('search/local'))
      return Promise.resolve([
        {
          id: 'one',
          display_title: '步道',
          snippet: '参考',
          sync_state: 'synced',
        },
      ] as never);
    if (path === 'collections/one')
      return Promise.resolve({
        collection: { display_title: '步道', plain_text: '河岸参考' },
      } as never);
    return (req as Request)(path, ...args);
  };
  render(<Book req={searchHost} state={state} refresh={() => {}} />);
  const input = screen.getByRole('textbox', {
    name: '搜索手帐',
  }) as HTMLInputElement;
  const inbox = screen.getByRole('button', { name: '收件箱' });
  input.focus();
  fireEvent.change(input, { target: { value: '河岸' } });
  fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
  expect(input.value).toBe('河岸');
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(input.value).toBe('');
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(document.activeElement).not.toBe(input);
  fireEvent.change(input, { target: { value: '参考' } });
  await screen.findByRole('heading', { name: '搜索结果' });
  fireEvent.click(inbox);
  expect(screen.getByRole('heading', { name: '收件箱' })).toBeTruthy();
  fireEvent.change(input, { target: { value: '参考' } });
  fireEvent.click(await screen.findByRole('button', { name: /步道/ }));
  await screen.findByRole('heading', { name: '步道' });
  fireEvent.click(inbox);
  expect(
    (screen.getByRole('textbox', { name: '搜索手帐' }) as HTMLInputElement).value,
  ).toBe('');
  expect(screen.getByRole('heading', { name: '收件箱' })).toBeTruthy();
});

it('详情分别复制链接与正文，仅在写入成功时短暂确认', async () => {
  const req = host();
  const detailHost: Request = (path, ...args) =>
    path === 'collections/one'
      ? Promise.resolve({
          collection: {
            display_title: '参考',
            original_url: 'https://example.test/',
            plain_text: '河岸参考',
          },
        } as never)
      : (req as Request)(path, ...args);
  render(<Preview req={detailHost} id="one" />);
  const body = await screen.findByRole('button', { name: '复制正文' });
  const link = screen.getByRole('button', { name: '复制链接' });
  req.mockRejectedValueOnce(new Error('无法复制'));
  fireEvent.click(link);
  await screen.findByText('无法复制');
  expect(screen.queryByText('已复制')).toBeNull();
  fireEvent.click(link);
  await screen.findByRole('button', { name: '已复制' });
  expect(req).toHaveBeenCalledWith(
    'clipboard/copy',
    'POST',
    { text: 'https://example.test/' },
    expect.any(AbortSignal),
  );
  fireEvent.click(body);
  await waitFor(() =>
    expect(screen.getAllByRole('button', { name: '已复制' })).toHaveLength(2),
  );
  expect(req).toHaveBeenCalledWith(
    'clipboard/copy',
    'POST',
    { text: '河岸参考' },
    expect.any(AbortSignal),
  );
  await screen.findByRole('button', { name: '复制正文' }, { timeout: 2400 });
});

it('两种确认操作均从取消开始，Esc 恢复入口焦点和原稿', async () => {
  const req = host();
  const item = {
    id: 'draft',
    raw_text: '画册参考',
    state: 'needs_review',
    project_ids: [],
    tag_ids: [],
  };
  const draftHost: Request = (path, ...args) => {
    if (path === 'outbox') return Promise.resolve([item] as never);
    if (path === 'collections/draft') return Promise.resolve({ item } as never);
    return (req as Request)(path, ...args);
  };
  render(<Book req={draftHost} state={state} refresh={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: /画册参考/ }));
  for (const label of ['删除本地稿', '断开此设备']) {
    if (label === '断开此设备')
      fireEvent.click(screen.getByRole('button', { name: /设备与外观/ }));
    const trigger = await screen.findByRole('button', { name: label });
    fireEvent.click(trigger);
    const cancel = screen.getByRole('button', { name: '取消' });
    expect(document.activeElement).toBe(cancel);
    fireEvent(
      screen.getByRole('alertdialog'),
      new Event('cancel', { cancelable: true }),
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  }
  expect(
    req.mock.calls.some(
      ([p, m]) => p === 'session/disconnect' || m === 'DELETE',
    ),
  ).toBe(false);
});

it('手动同步等待刷新完成，期间不能重复触发', async () => {
  let finish: (() => void) | undefined;
  const req = host();
  const syncHost: Request = (path, ...args) =>
    path === 'sync/now'
      ? new Promise((resolve) => {
          finish = () => resolve(undefined as never);
        })
      : (req as Request)(path, ...args);
  // An expired session skips the automatic refresh on mount.
  render(
    <Book
      state={{ ...state, session: { ...state.session, expired: true } }}
      req={syncHost}
      refresh={() => {}}
    />,
  );
  const sync = screen.getByRole('button', {
    name: '立即同步',
  }) as HTMLButtonElement;
  fireEvent.click(sync);
  expect(sync.disabled).toBe(true);
  expect(sync.getAttribute('aria-busy')).toBe('true');
  finish!();
  await waitFor(() => expect(sync.disabled).toBe(false));
});

it('会话失效后刷新手帐仍可打开缓存详情，连续状态通知只读取本机数据', async () => {
  const requests: string[] = [];
  const expired = {
    ...state,
    session: { ...state.session, connected: false, expired: true },
  };
  const req: Request = async (path) => {
    requests.push(path);
    if (path.startsWith('collections?'))
      return [{ id: 'one', display_title: '本机记录' }] as never;
    if (path === 'collections/one?local=1')
      return {
        collection: {
          id: 'one',
          display_title: '本机记录',
          plain_text: '本机正文',
        },
      } as never;
    return [] as never;
  };
  render(<Book state={expired} req={req} refresh={() => {}} />);
  await screen.findByRole('button', { name: '本机记录' });
  fireEvent(window, new Event('spark-state'));
  fireEvent(window, new Event('spark-state'));
  fireEvent.click(await screen.findByRole('button', { name: '本机记录' }));
  await screen.findByText('本机正文');
  expect(requests).toContain('collections/one?local=1');
  expect(
    requests.some(
      (p) =>
        p.startsWith('collections/page') ||
        p === 'sync/now' ||
        p === 'collections/one',
    ),
  ).toBe(false);
});

it('写正文消隐当前剪贴板建议，Tab 回到普通导航', async () => {
  const base = host();
  const req: Request = (path, ...args) =>
    path === 'clipboard'
      ? Promise.resolve({
          available: true,
          change_count: 17,
          text: '复制片段',
        } as never)
      : (base as Request)(path, ...args);
  render(<Capture state={state} req={req} />);
  await screen.findByText('复制片段');
  const input = screen.getByRole('textbox', {
    name: '记录灵感',
  }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '新想法' } });
  expect(screen.queryByText('复制片段')).toBeNull();
  expect(fireEvent.keyDown(input, { key: 'Tab' })).toBe(true);
  expect(input.value).toBe('新想法');
  expect(base).toHaveBeenCalledWith('clipboard/dismiss', 'POST', {
    change_count: 17,
  });
  fireEvent(window, new Event('spark-show'));
  await waitFor(() =>
    expect(base.mock.calls.filter(([path]) => path === 'projects').length).toBe(
      2,
    ),
  );
  expect(screen.queryByText('复制片段')).toBeNull();
});

it('浮窗保持打开时收到目录刷新结果即可选择项目', async () => {
  let projects: { id: string; name: string }[] = [];
  const base = host();
  const req: Request = (path, ...args) =>
    path === 'projects'
      ? Promise.resolve(projects as never)
      : (base as Request)(path, ...args);
  render(<Capture state={state} req={req} />);
  const input = screen.getByRole('textbox', { name: '记录灵感' });
  fireEvent.change(input, { target: { value: '灵感 @画' } });
  expect(screen.queryByRole('option')).toBeNull();
  projects = [{ id: 'p', name: '画册' }];
  fireEvent(window, new Event('spark-state'));
  fireEvent.click(await screen.findByRole('option', { name: '@ 画册' }));
  expect((input as HTMLTextAreaElement).value).toBe('灵感 ');
});

it('快搜失效时在防抖结束后仍只读本机结果和缓存预览', async () => {
  const paths: string[] = [];
  const req: Request = async (path) => {
    paths.push(path);
    if (path.startsWith('search/local'))
      return [
        {
          id: 'one',
          display_title: '步道',
          snippet: '河岸',
          sync_state: 'synced',
        },
      ] as never;
    if (path === 'collections/one?local=1')
      return {
        collection: { display_title: '步道', plain_text: '缓存预览' },
      } as never;
    return [] as never;
  };
  vi.useFakeTimers();
  try {
    render(<Search req={req} back={() => {}} localOnly />);
    const input = screen.getByRole('textbox', { name: '搜索收藏' });
    fireEvent.change(input, { target: { value: '河岸' } });
    await act(() => vi.advanceTimersByTimeAsync(250));
    fireEvent.click(screen.getByRole('button', { name: /步道/ }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText('缓存预览')).toBeTruthy();
    expect(paths.some((path) => path.startsWith('search/remote'))).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('常用项目可即时筛选置顶，重开、换账号及切换服务各自保留选择', async () => {
  localStorage.clear();
  let projects = Array.from({ length: 7 }, (_, i) => ({
    id: 'p' + i,
    name: '计划' + i,
    collection_count: 100 - i,
    updated_at: new Date(Date.UTC(2026, 9, 1 + i)).toISOString(),
    state: 'active',
  }));
  projects.push({
    ...projects[6],
    id: 'archived',
    name: '已归档计划',
    state: 'archived',
  });
  const req: Request = async (path) =>
    path === 'projects'
      ? (projects as never)
      : path.startsWith('collections/page')
        ? ({ items: [] } as never)
        : ([] as never);
  const book = (origin: string, account: string) => (
    <Book
      state={{
        ...state,
        origin,
        session: { ...state.session, account_id: account },
      }}
      req={req}
      refresh={() => {}}
    />
  );
  const view = render(book('https://NOTES.example.test:443/', 'a'));
  const group = () => within(screen.getByRole('region', { name: '常用项目' }));
  await group().findByRole('button', { name: /计划6/ });
  expect(group().queryByText('计划0')).toBeNull();
  fireEvent.click(group().getByRole('button', { name: '自定义常用项目' }));
  const popup = within(screen.getByRole('dialog', { name: '自定义常用项目' }));
  expect(popup.queryByText('已归档计划')).toBeNull();
  const search = popup.getByRole('combobox', { name: '筛选项目' });
  expect(document.activeElement).toBe(search);
  fireEvent.change(search, { target: { value: '未找到' } });
  expect(popup.getByRole('status').textContent).toBe('没有匹配的项目');
  fireEvent.change(search, { target: { value: '计划0' } });
  expect(popup.queryByText('计划6')).toBeNull();
  const pin = popup.getByRole('option', { name: '计划0' });
  fireEvent.click(pin);
  expect(pin.getAttribute('aria-selected')).toBe('true');
  fireEvent.click(popup.getByRole('button', { name: '关闭自定义' }));
  expect(document.activeElement).toBe(
    group().getByRole('button', { name: '自定义常用项目' }),
  );
  expect(group().getAllByRole('button', { name: /计划\d/ })).toHaveLength(6);
  view.rerender(book('https://notes.example.test', 'b'));
  await group().findByText('计划6');
  expect(group().queryByText('计划0')).toBeNull();
  view.rerender(book('https://another.example.test', 'a'));
  await group().findByText('计划6');
  expect(group().queryByText('计划0')).toBeNull();
  view.rerender(book('https://notes.example.test', 'a'));
  await group().findByText('计划0');
  projects = projects.slice(1);
  fireEvent(window, new Event('spark-state'));
  await waitFor(() => expect(group().queryByText('计划0')).toBeNull());
  localStorage.clear();
});

it('置顶标签默认按频率取五个，可展开导航、取消全部、持久化空选择并恢复推荐', async () => {
  localStorage.clear();
  const tags = Array.from({ length: 6 }, (_, i) => ({
    id: 't' + i,
    name: '标签' + i,
    collection_count: i,
  }));
  const req: Request = async (path) =>
    path === 'tags'
      ? (tags as never)
      : path.startsWith('collections/page')
        ? ({ items: [] } as never)
        : ([] as never);
  const ui = (
    <Book
      state={{ ...state, origin: 'https://notes.example.test' }}
      req={req}
      refresh={() => {}}
    />
  );
  const group = () => within(screen.getByRole('region', { name: '置顶标签' }));
  const dialog = () =>
    within(screen.getByRole('dialog', { name: '自定义置顶标签' }));
  const view = render(ui);
  await group().findByText('#标签5');
  expect(group().queryByText('#标签0')).toBeNull();
  fireEvent.click(group().getByRole('button', { name: /全部标签/ }));
  fireEvent.click(group().getByRole('button', { name: '#标签0' }));
  await screen.findByRole('heading', { name: '标签0' });
  fireEvent.click(group().getByRole('button', { name: '收起' }));
  fireEvent.click(group().getByRole('button', { name: '自定义置顶标签' }));
  for (const btn of dialog().getAllByRole('option', { selected: true }))
    fireEvent.click(btn);
  fireEvent.click(dialog().getByRole('button', { name: '关闭自定义' }));
  expect(group().getByText('尚未置顶标签')).toBeTruthy();
  view.unmount();
  render(ui);
  await group().findByText('尚未置顶标签');
  fireEvent.click(group().getByRole('button', { name: '自定义置顶标签' }));
  fireEvent.click(dialog().getByRole('button', { name: '恢复自动推荐' }));
  expect(dialog().getAllByRole('option', { selected: true })).toHaveLength(5);
  fireEvent(
    screen.getByRole('dialog'),
    new Event('cancel', { cancelable: true }),
  );
  expect(group().getByText('#标签5')).toBeTruthy();
  expect(group().queryByText('#标签0')).toBeNull();
  localStorage.clear();
});

it('收藏卡片按项目、标签、域名顺序显示上限与额外数量', async () => {
  const item = {
    id: 'n',
    created_at: new Date().toISOString(),
    display_title: '整理清单',
    original_url: 'https://studio.example.test/path',
    projects: Array.from({ length: 4 }, (_, i) => ({
      project_id: 'p' + i,
      name: '项目' + i,
      decision: 'manual',
    })),
    tags: Array.from({ length: 6 }, (_, i) => ({
      tag_id: 't' + i,
      path: '标签' + i,
      decision: 'confirmed',
    })),
  };
  const req: Request = async (path) =>
    path.startsWith('collections/page')
      ? ({ items: [item] } as never)
      : path === 'collections/n'
        ? ({ collection: item } as never)
        : ([] as never);
  const journal = (counts: State['counts']) => (
    <Book state={{ ...state, counts }} req={req} refresh={() => {}} />
  );
  const view = render(journal({ synced: 12 }));
  const card = await screen.findByRole('button', { name: /整理清单/ });
  expect(card.textContent).toBe(
    '整理清单项目0项目1+2#标签0#标签1#标签2+3studio.example.test',
  );
  expect(
    within(card).getByRole('img', { name: '另有 2 个项目：项目2、项目3' }),
  ).toBeTruthy();
  expect(
    within(card).getByRole('img', {
      name: '另有 3 个标签：#标签3、#标签4、#标签5',
    }),
  ).toBeTruthy();
  fireEvent.click(card);
  const preview = within(await screen.findByRole('article'));
  for (const project of item.projects)
    expect(preview.getByRole('button', { name: project.name })).toBeTruthy();
  for (const tag of item.tags)
    expect(preview.getByRole('button', { name: '# ' + tag.path })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '快搜 ⌘K' }));
  expect(document.activeElement).toBe(
    screen.getByRole('textbox', { name: '搜索手帐' }),
  );
  expect(screen.getByRole('button', { name: '本机发件箱' }).textContent).toBe(
    '本机发件箱',
  );
  view.rerender(journal({ synced: 12, local_saved: 1, auth_paused: 2 }));
  expect(screen.getByRole('button', { name: /本机发件箱/ }).textContent).toBe(
    '本机发件箱3',
  );
});

it('筛选框和选项支持方向键与回车，输入法确认不改变置顶', async () => {
  const req: Request = async (path) =>
    (path === 'projects'
      ? [
          { id: 'a', name: '速写本' },
          { id: 'b', name: '速写纸' },
        ]
      : path.startsWith('collections/page')
        ? { items: [] }
        : []) as never;
  render(<Book req={req} state={state} refresh={() => {}} />);
  await screen.findByRole('button', { name: '速写本' });
  fireEvent.click(screen.getByRole('button', { name: '自定义常用项目' }));
  const input = screen.getByRole('combobox');
  fireEvent.change(input, { target: { value: '速写' } });
  const [first, second] = screen.getAllByRole('option');
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(input.getAttribute('aria-activedescendant')).toBe(first.id);
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(input.getAttribute('aria-activedescendant')).toBe(second.id);
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(second.getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(second.getAttribute('aria-selected')).toBe('false');
  fireEvent.keyDown(second, { key: 'ArrowUp' });
  expect(input.getAttribute('aria-activedescendant')).toBe(first.id);
  fireEvent.change(input, { target: { value: '无' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(input.hasAttribute('aria-activedescendant')).toBe(false);
});

it.each([
  ['Option+Space', '⌥␣'],
  ['Control+Option+Space', '⌃⌥␣'],
  ['Command+Shift+Space', '⌘⇧␣'],
])('窄侧栏收起 %s 提示并保留完整标题', async (keys, label) => {
  render(
    <Book
      req={host() as Request}
      state={{ ...state, capture_key: keys }}
      refresh={() => {}}
    />,
  );
  await screen.findByRole('button', { name: '记下第一条灵感' });
  const grip = screen.getByRole('separator', { name: '调整侧栏宽度' });
  for (let i = 0; i < 4; i++) fireEvent.keyDown(grip, { key: 'ArrowLeft' });
  const compose = screen.getByRole('button', { name: '随手记' });
  expect(compose.title).toContain(label);
  expect(grip.getAttribute('aria-valuenow')).toBe('200');
  for (let i = 0; i < 4; i++) fireEvent.keyDown(grip, { key: 'ArrowRight' });
  expect(screen.getByRole('button', { name: '随手记 ' + label })).toBe(compose);
});

it('手帐切回前台与网络恢复触发增量拉取，且按标签筛选透传 tag_id', async () => {
  const req = host();
  render(<Book state={state} req={req as Request} refresh={() => {}} />);
  await screen.findByRole('button', { name: '#纸张' });
  fireEvent.click(screen.getByRole('button', { name: '#纸张' }));
  await waitFor(() =>
    expect(
      req.mock.calls.some(([p]) => p === 'collections?project_id=&tag_id=tags'),
    ).toBe(true),
  );
  fireEvent(window, new Event('focus'));
  fireEvent(window, new Event('online'));
  await waitFor(() => {
    const pulls = req.mock.calls.filter(
      ([p, m]) => p === 'sync/pull' && m === 'POST',
    );
    expect(pulls.length).toBeGreaterThanOrEqual(2);
  });
});

it('后台增量同步触发 spark-state 时，打开的快搜自动刷新结果并移除已删条目', async () => {
  let version = 1;
  const searchHost: Request = async (path) => {
    if (path.startsWith('search/local')) {
      return (
        version === 1
          ? [
              {
                id: 'old-note',
                display_title: '橘树同步票',
                snippet: '旧正文',
                sync_state: 'synced',
              },
            ]
          : [
              {
                id: 'old-note',
                display_title: '橘树同步票·已更新',
                snippet: '新正文',
                sync_state: 'synced',
              },
            ]
      ) as never;
    }
    if (path.startsWith('search/remote')) return { items: [] } as never;
    return [] as never;
  };
  render(<Search req={searchHost} back={() => {}} localOnly={true} />);
  await screen.findByText('橘树同步票');
  version = 2;
  act(() => {
    window.dispatchEvent(new Event('spark-state'));
  });
  await screen.findByText('橘树同步票·已更新');
  expect(screen.queryByText('橘树同步票')).toBeNull();
});


it('登录页在提交密码前明确披露编辑授权范围', () => {
  render(
    <Login
      state={{ ...state, session: { connected: false } }}
      onSuccess={() => {}}
    />,
  );
  const scopeNotice = screen.getByText(/登录此设备将同时授权本机保存、读取及编辑你的 Spark 笔记/);
  const submitButton = screen.getByRole('button', { name: '登录' });
  expect(
    scopeNotice.compareDocumentPosition(submitButton) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it('编辑纯文本笔记冻结打开时的 v1 基线，后台刷新不重置输入也不以未看过的 v2 自动提交', async () => {
  let cacheVersion = 1;
  const patchCalls: unknown[] = [];
  const editHost: Request = async (path, method, body) => {
    if (path === 'collections/note-1' && method === 'PATCH') {
      patchCalls.push(body);
      return { saved: true } as never;
    }
    if (path.startsWith('collections/note-1')) {
      return {
        has_full_detail: true,
        plain_editable: true,
        collection: {
          id: 'note-1',
          display_title: cacheVersion === 1 ? '初始 v1 标题' : '云端 v2 标题',
          manual_title: cacheVersion === 1 ? '初始 v1 标题' : '云端 v2 标题',
          intent: '旧用途',
          content_version: cacheVersion,
          resource_version: cacheVersion * 10,
          created_at: '2026-12-01T00:00:00Z',
          document: {
            content: {
              type: 'doc',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: '第一段' }],
                },
              ],
            },
          },
        },
      } as never;
    }
    return [] as never;
  };
  render(<Preview req={editHost} id="note-1" editable state={state} />);
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
  const titleInput = screen.getByRole('textbox', {
    name: '编辑标题',
  }) as HTMLInputElement;
  fireEvent.change(titleInput, { target: { value: '本机基于 v1 的标题' } });

  // Simulate background cache update to v2 + spark-state re-render while user is editing!
  cacheVersion = 2;
  act(() => {
    window.dispatchEvent(new Event('spark-state'));
  });
  expect(titleInput.value).toBe('本机基于 v1 的标题');

  fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
  await waitFor(() => expect(patchCalls.length).toBe(1));
  expect(patchCalls[0]).toMatchObject({
    base_content_version: 1,
    base_manual_title: '初始 v1 标题',
    manual_title: '本机基于 v1 的标题',
  });
});

it('富文本笔记正文只读并引导网页版，仅摘要离线缓存禁止替代全文编辑', async () => {
  const patchCalls: unknown[] = [];
  const richHost: Request = async (path, method, body) => {
    if (path === 'collections/rich-1' && method === 'PATCH') {
      patchCalls.push(body);
      return { saved: true } as never;
    }
    if (path.startsWith('collections/rich-1')) {
      return {
        has_full_detail: true,
        plain_editable: false,
        collection: {
          id: 'rich-1',
          display_title: '富文本标题',
          manual_title: '富文本标题',
          intent: '旧用途',
          content_version: 2,
          created_at: '2026-12-01T00:00:00Z',
          plain_text: '含加粗与链接的正文',
        },
      } as never;
    }
    if (path.startsWith('collections/summary-1')) {
      return {
        offline: true,
        has_full_detail: false,
        plain_editable: false,
        collection: {
          id: 'summary-1',
          display_title: '仅摘要笔记',
          plain_text: '截断摘要',
          created_at: '2026-12-01T00:00:00Z',
        },
      } as never;
    }
    return [] as never;
  };

  const { rerender } = render(
    <Preview req={richHost} id="rich-1" editable state={state} />,
  );
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
  expect(screen.queryByRole('textbox', { name: '编辑正文' })).toBeNull();
  expect(screen.getByText(/正文为富文本或包含链接/)).toBeTruthy();
  expect(screen.getByRole('button', { name: '在网页版打开 ↗' })).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: '编辑标题' }), {
    target: { value: '只改富文本标题' },
  });
  fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
  await waitFor(() => expect(patchCalls.length).toBe(1));
  expect(patchCalls[0]).not.toHaveProperty('plain_text');

  rerender(<Preview req={richHost} id="summary-1" editable state={state} />);
  await screen.findByText(/离线缓存仅含摘要/);
  expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();
});

it('D-0021 同字段冲突必须显式选择且二次 409 重置选择，两端一致不阻塞', async () => {
  let cloudVer = 2;
  let updatedAt = '2026-12-01T01:00:00Z';
  const resolveCalls: unknown[] = [];
  const conflictHost: Request = async (path, method, body) => {
    if (path === 'edits/col-c/resolve' && method === 'POST') {
      resolveCalls.push(body);
      // Simulate second 409 advancing cloud to v3!
      cloudVer = 3;
      updatedAt = '2026-12-01T02:00:00Z';
      return { resolved: true } as never;
    }
    if (path.startsWith('collections/col-c')) {
      return {
        has_full_detail: true,
        plain_editable: true,
        collection: {
          id: 'col-c',
          display_title: `云端标题 v${cloudVer}`,
          manual_title: `云端标题 v${cloudVer}`,
          intent: '一致用途',
          content_version: cloudVer,
          created_at: '2026-12-01T00:00:00Z',
          plain_text: '原正文',
        },
        pending_edit: {
          account_id: 'a',
          collection_id: 'col-c',
          base_content_version: 1,
          base_manual_title: '初始标题',
          base_intent: '旧用途',
          base_plain_text: '原正文',
          has_manual_title: true,
          manual_title: '本机标题',
          has_intent: true,
          intent: '一致用途',
          has_document: true,
          plain_text: '仅本机修改的正文',
          state: 'conflict',
          ever_sent: false,
          attempt_count: 1,
          cloud_plain_editable: true,
          cloud_snapshot: {
            id: 'col-c',
            display_title: `云端标题 v${cloudVer}`,
            manual_title: `云端标题 v${cloudVer}`,
            intent: '一致用途',
            content_version: cloudVer,
            created_at: '2026-12-01T00:00:00Z',
            plain_text: '原正文',
          },
          created_at: '2026-12-01T00:00:00Z',
          updated_at: updatedAt,
        },
      } as never;
    }
    return [] as never;
  };

  render(<Preview req={conflictHost} id="col-c" editable state={state} />);
  await screen.findByText('双方均已修改 · 请选择');
  expect(screen.getByText('两端一致')).toBeTruthy();
  expect(screen.getByText('仅本机修改')).toBeTruthy();

  const submitBtn = screen.getByRole('button', {
    name: '按云端最新版提交所选修改',
  }) as HTMLButtonElement;
  const keepCloudBtn = screen.getByRole('button', {
    name: '保留云端版本',
  }) as HTMLButtonElement;
  // Both-modified title MUST NOT be pre-selected -> submit disabled, keep cloud enabled!
  expect(submitBtn.disabled).toBe(true);
  expect(keepCloudBtn.disabled).toBe(false);

  // Explicitly pick local title -> submit enables!
  fireEvent.click(screen.getByRole('radio', { name: '标题采用本机改稿' }));
  expect(submitBtn.disabled).toBe(false);
  fireEvent.click(submitBtn);
  await waitFor(() => expect(resolveCalls.length).toBe(1));
  expect(resolveCalls[0]).toEqual({
    action: 'reapply',
    base_content_version: 2,
    keep_manual_title: true,
    keep_intent: false,
    keep_document: true,
  });

  // After second 409 advances cloud_snapshot to v3, both-modified choice resets back to unselected!
  await screen.findAllByText('云端标题 v3');
  expect(
    (
      screen.getByRole('button', {
        name: '按云端最新版提交所选修改',
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
});

it('云端已删笔记的本机改稿可从正常手帐待处理入口取回与复制，不复活云端', async () => {
  const copied: unknown[] = [];
  const deletedHost: Request = async (path, method, body) => {
    if (path === 'edits') {
      return [
        {
          account_id: 'a',
          collection_id: 'del-1',
          base_content_version: 1,
          base_manual_title: '已删笔记',
          base_intent: '',
          base_plain_text: '旧正文',
          has_manual_title: true,
          manual_title: '抢救回来的标题',
          has_intent: false,
          intent: '',
          has_document: true,
          plain_text: '完整未丢的离线正文',
          state: 'deleted_conflict',
          ever_sent: true,
          attempt_count: 1,
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-01T00:00:00Z',
        },
      ] as never;
    }
    if (path.startsWith('collections/del-1')) {
      return {
        deleted: true,
        pending_edit: {
          account_id: 'a',
          collection_id: 'del-1',
          base_content_version: 1,
          base_manual_title: '已删笔记',
          base_intent: '',
          base_plain_text: '旧正文',
          has_manual_title: true,
          manual_title: '抢救回来的标题',
          has_intent: false,
          intent: '',
          has_document: true,
          plain_text: '完整未丢的离线正文',
          state: 'deleted_conflict',
          ever_sent: true,
          attempt_count: 1,
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-01T00:00:00Z',
        },
      } as never;
    }
    if (path === 'clipboard/copy' && method === 'POST') {
      copied.push(body);
      return {} as never;
    }
    if (path.startsWith('collections/page')) return { items: [] } as never;
    if (path === 'clipboard') return { available: false } as never;
    return [] as never;
  };

  render(
    <Book
      state={{ ...state, edit_counts: { deleted_conflict: 1 } }}
      req={deletedHost}
      refresh={() => {}}
    />,
  );
  const pendingRegion = await screen.findByRole('region', {
    name: '待处理改稿',
  });
  fireEvent.click(within(pendingRegion).getByRole('button', { name: /抢救回来的标题/ }));
  await screen.findByText('完整未丢的离线正文');
  expect(
    screen.queryByRole('button', { name: '按云端最新版提交所选修改' }),
  ).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '复制本机改稿' }));
  await waitFor(() => expect(copied.length).toBe(1));
  expect(String((copied[0] as { text: string }).text)).toContain(
    '完整未丢的离线正文',
  );
});

it('旧会话 scope_required 可在原位展开登录并支持取消保留草稿', async () => {
  const scopeHost: Request = async (path) => {
    if (path.startsWith('collections/scope-1')) {
      return {
        has_full_detail: true,
        plain_editable: true,
        collection: {
          id: 'scope-1',
          display_title: '旧会话笔记',
          manual_title: '旧会话笔记',
          content_version: 1,
          created_at: '2026-12-01T00:00:00Z',
          plain_text: '原文',
        },
        pending_edit: {
          account_id: 'a',
          collection_id: 'scope-1',
          base_content_version: 1,
          base_manual_title: '旧会话笔记',
          base_intent: '',
          base_plain_text: '原文',
          has_manual_title: true,
          manual_title: '待授权提交的标题',
          has_intent: false,
          intent: '',
          has_document: false,
          plain_text: '原文',
          state: 'scope_required',
          ever_sent: false,
          attempt_count: 0,
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-01T00:00:00Z',
        },
      } as never;
    }
    return [] as never;
  };

  render(
    <Preview
      req={scopeHost}
      id="scope-1"
      editable
      state={{ ...state, session: { ...state.session, can_edit: false } }}
    />,
  );
  fireEvent.click(
    await screen.findByRole('button', { name: '重新登录以启用编辑' }),
  );
  expect(
    screen.getByText(/登录此设备将同时授权本机保存、读取及编辑你的 Spark 笔记/),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '稍后再说' }));
  expect(
    screen.getByRole('button', { name: '重新登录以启用编辑' }),
  ).toBeTruthy();
});

it('编辑自动暂存仅写本机不发 PATCH；收起失败保留输入，成功才收起；窗口退出信号在 250ms 内立即落盘', async () => {
  const putCalls: Record<string, unknown>[] = [];
  const patchCalls: unknown[] = [];
  let failPut = true;
  let pendingWrite: Promise<void> | undefined;
  let storedDraft: Record<string, unknown> | undefined;
  const flushDoneCalls: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    flushDoneCalls.push(String(input));
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  try {
    const draftHost: Request = async (path, method, body) => {
      if (path === 'collections/draft-1/draft' && method === 'PUT') {
        const b = body as Record<string, unknown>;
        putCalls.push(b);
        if (failPut) throw new Error('磁盘暂存失败');
        if (pendingWrite) await pendingWrite;
        storedDraft = {
          account_id: 'a',
          collection_id: 'draft-1',
          base_content_version: b.base_content_version,
          base_resource_version: b.base_resource_version,
          base_manual_title: b.base_manual_title,
          base_intent: b.base_intent,
          base_plain_text: b.base_plain_text,
          base_original_url: b.base_original_url,
          base_has_attachments: b.base_has_attachments,
          base_plain_editable: b.base_plain_editable,
          manual_title: b.manual_title,
          intent: b.intent,
          plain_text: b.plain_text ?? '',
          draft_session_id: b.draft_session_id,
          draft_seq: b.draft_seq,
          created_at: '2026-12-02T00:00:00Z',
          updated_at: '2026-12-02T00:00:00Z',
        };
        return { saved: true, draft: storedDraft } as never;
      }
      if (path === 'collections/draft-1' && method === 'PATCH') {
        patchCalls.push(body);
        return { saved: true } as never;
      }
      if (path.startsWith('collections/draft-1')) {
        return {
          has_full_detail: true,
          plain_editable: true,
          collection: {
            id: 'draft-1',
            display_title: '原标题',
            manual_title: '原标题',
            intent: '原用途',
            content_version: 1,
            resource_version: 10,
            created_at: '2026-12-02T00:00:00Z',
            document: {
              content: {
                type: 'doc',
                content: [
                  {
                    type: 'paragraph',
                    content: [{ type: 'text', text: '原正文' }],
                  },
                ],
              },
            },
          },
          edit_draft: storedDraft,
        } as never;
      }
      return [] as never;
    };

    render(<Preview req={draftHost} id="draft-1" editable state={state} />);
    fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
    const bodyBox = screen.getByRole('textbox', {
      name: '编辑正文',
    }) as HTMLTextAreaElement;
    fireEvent.change(bodyBox, { target: { value: '末个输入未满 250ms' } });

    // Close keeping draft when PUT fails MUST NOT close and MUST keep typed input!
    fireEvent.click(screen.getByRole('button', { name: '收起（保留草稿）' }));
    await screen.findByText(/本机暂存失败，已保留当前输入/);
    expect(
      (screen.getByRole('textbox', { name: '编辑正文' }) as HTMLTextAreaElement)
        .value,
    ).toBe('末个输入未满 250ms');
    expect(patchCalls.length).toBe(0);

    act(() => {
      window.dispatchEvent(
        new CustomEvent('spark-flush-drafts', { detail: { token: 'close-1' } }),
      );
    });
    await waitFor(() =>
      expect(flushDoneCalls).toContain('/local/window/flush-failed?token=close-1'),
    );
    expect(flushDoneCalls).not.toContain('/local/window/flush-done?token=close-1');
    expect(bodyBox.value).toBe('末个输入未满 250ms');

    failPut = false;
    let finishWrite!: () => void;
    pendingWrite = new Promise<void>((resolve) => { finishWrite = resolve; });
    act(() => {
      window.dispatchEvent(
        new CustomEvent('spark-flush-drafts', { detail: { token: 'close-2' } }),
      );
    });
    fireEvent.change(bodyBox, { target: { value: '落盘期间又输入了一个字' } });
    finishWrite();
    pendingWrite = undefined;
    await waitFor(() =>
      expect(flushDoneCalls).toContain('/local/window/flush-failed?token=close-2'),
    );

    fireEvent.change(bodyBox, { target: { value: '关窗前最后一次按键' } });
    act(() => {
      window.dispatchEvent(
        new CustomEvent('spark-flush-drafts', { detail: { token: 'quit-1' } }),
      );
    });
    await waitFor(() =>
      expect(flushDoneCalls).toContain('/local/window/flush-done?token=quit-1'),
    );
    expect(putCalls[putCalls.length - 1]).toMatchObject({
      plain_text: '关窗前最后一次按键',
    });
    expect(patchCalls.length).toBe(0);

    // Now closing keeping draft succeeds and reveals collapsed draft banner!
    fireEvent.click(screen.getByRole('button', { name: '收起（保留草稿）' }));
    await screen.findByRole('region', { name: '未提交草稿状态' });
    expect(screen.getByRole('button', { name: '继续编辑' })).toBeTruthy();
    expect(patchCalls.length).toBe(0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

it('手帐正常入口可打开未提交草稿并自动恢复，舍弃草稿携带 session 删除', async () => {
  const deletePaths: string[] = [];
  let hasDraft = true;
  const bookHost: Request = async (path, method) => {
    if (path === 'drafts') {
      return (
        hasDraft
          ? [
              {
                account_id: 'a',
                collection_id: 'd-2',
                base_content_version: 1,
                base_manual_title: '旧标题',
                base_intent: '',
                base_plain_text: '旧正文',
                base_plain_editable: true,
                manual_title: '未提交草稿标题',
                intent: '',
                plain_text: '恢复后的草稿正文',
                draft_session_id: 'prev-sess',
                draft_seq: 3,
                created_at: '2026-12-02T00:00:00Z',
                updated_at: '2026-12-02T00:00:00Z',
              },
            ]
          : []
      ) as never;
    }
    if (path.startsWith('collections/d-2/draft') && method === 'DELETE') {
      deletePaths.push(path);
      hasDraft = false;
      return { discarded: true } as never;
    }
    if (path.startsWith('collections/d-2')) {
      return {
        has_full_detail: true,
        plain_editable: true,
        collection: {
          id: 'd-2',
          display_title: '云端新标题 v2',
          manual_title: '云端新标题 v2',
          content_version: 2,
          created_at: '2026-12-02T00:00:00Z',
          plain_text: '旧正文',
        },
        edit_draft: hasDraft
          ? {
              account_id: 'a',
              collection_id: 'd-2',
              base_content_version: 1,
              base_manual_title: '旧标题',
              base_intent: '',
              base_plain_text: '旧正文',
              base_plain_editable: true,
              manual_title: '未提交草稿标题',
              intent: '',
              plain_text: '恢复后的草稿正文',
              draft_session_id: 'prev-sess',
              draft_seq: 3,
              created_at: '2026-12-02T00:00:00Z',
              updated_at: '2026-12-02T00:00:00Z',
            }
          : undefined,
      } as never;
    }
    if (path.startsWith('collections/page')) return { items: [] } as never;
    if (path === 'clipboard') return { available: false } as never;
    return [] as never;
  };

  render(
    <Book
      state={{ ...state, draft_count: 1 }}
      req={bookHost}
      refresh={() => {}}
    />,
  );
  const draftRegion = await screen.findByRole('region', { name: '未提交草稿' });
  fireEvent.click(
    within(draftRegion).getByRole('button', { name: /未提交草稿标题/ }),
  );
  await screen.findByText(/已恢复本机暂存草稿（未提交）/);
  expect(
    (screen.getByRole('textbox', { name: '编辑正文' }) as HTMLTextAreaElement)
      .value,
  ).toBe('恢复后的草稿正文');
  expect(screen.getByText(/云端已更新到 v2（当前编辑基线 v1）/)).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '舍弃草稿' }));
  await waitFor(() => expect(deletePaths.length).toBe(1));
  expect(deletePaths[0]).toMatch(/^collections\/d-2\/draft\?session=/);
});

it('云端已删改稿另存为新笔记默认仅预填本人改动、空正文禁提交且失败保留预览输入', async () => {
  const saveCalls: Record<string, unknown>[] = [];
  let failOnce = true;
  const delHost: Request = async (path, method, body) => {
    if (path === 'edits/del-title-only/save-as-new' && method === 'POST') {
      saveCalls.push(body as Record<string, unknown>);
      if (failOnce) {
        failOnce = false;
        throw new Error('模拟保存失败');
      }
      return {
        item: { id: 'new-copy-1', state: 'local_saved', ai_excluded: true },
        replayed: false,
      } as never;
    }
    if (path.startsWith('collections/del-title-only')) {
      return {
        deleted: true,
        pending_edit: {
          account_id: 'a',
          collection_id: 'del-title-only',
          base_content_version: 1,
          base_manual_title: '云端原标题',
          base_intent: '云端原用途',
          base_plain_text: '这是未改动的云端基线全文，绝不能自动预填进另存预览',
          has_manual_title: true,
          manual_title: '仅修改的新标题',
          has_intent: false,
          intent: '云端原用途',
          has_document: false,
          plain_text: '这是未改动的云端基线全文，绝不能自动预填进另存预览',
          state: 'deleted_conflict',
          ever_sent: true,
          attempt_count: 1,
          created_at: '2026-12-02T00:00:00Z',
          updated_at: '2026-12-02T00:05:00Z',
        },
      } as never;
    }
    return [] as never;
  };

  render(<Preview req={delHost} id="del-title-only" editable state={state} />);
  fireEvent.click(await screen.findByRole('button', { name: '另存为新笔记' }));
  const titleBox = screen.getByRole('textbox', {
    name: '新笔记标题',
  }) as HTMLInputElement;
  const intentBox = screen.getByRole('textbox', {
    name: '新笔记用途',
  }) as HTMLInputElement;
  const bodyBox = screen.getByRole('textbox', {
    name: '新笔记正文',
  }) as HTMLTextAreaElement;

  // ONLY locally changed manual_title is prefilled; unchanged intent & cloud baseline body MUST stay empty!
  expect(titleBox.value).toBe('仅修改的新标题');
  expect(intentBox.value).toBe('');
  expect(bodyBox.value).toBe('');

  const confirmBtn = screen.getByRole('button', {
    name: '确认另存为新笔记',
  }) as HTMLButtonElement;
  expect(confirmBtn.disabled).toBe(true);

  fireEvent.change(bodyBox, { target: { value: '用户补写确认的新正文' } });
  expect(confirmBtn.disabled).toBe(false);

  // First attempt fails -> edited preview input MUST remain intact!
  fireEvent.click(confirmBtn);
  await screen.findByText('模拟保存失败');
  expect(bodyBox.value).toBe('用户补写确认的新正文');

  // Second attempt succeeds with same action_key and source generation guard!
  fireEvent.click(confirmBtn);
  await waitFor(() => expect(saveCalls.length).toBe(2));
  expect(saveCalls[0].action_key).toBe(saveCalls[1].action_key);
  expect(saveCalls[1]).toMatchObject({
    source_kind: 'pending_edit',
    expected_pending_updated_at: '2026-12-02T00:05:00Z',
    manual_title: '仅修改的新标题',
    intent: '',
    raw_text: '用户补写确认的新正文',
  });
});

it('未提交草稿遇到云端已删仍可另存为新笔记并携带草稿代次', async () => {
  const saveCalls: Record<string, unknown>[] = [];
  const delDraftHost: Request = async (path, method, body) => {
    if (path === 'edits/del-draft-1/save-as-new' && method === 'POST') {
      saveCalls.push(body as Record<string, unknown>);
      return {
        item: { id: 'new-draft-copy', state: 'local_saved', ai_excluded: true },
        replayed: false,
      } as never;
    }
    if (path.startsWith('collections/del-draft-1')) {
      return {
        deleted: true,
        edit_draft: {
          account_id: 'a',
          collection_id: 'del-draft-1',
          base_content_version: 1,
          base_manual_title: '原标题',
          base_intent: '',
          base_plain_text: '原正文',
          base_original_url: 'https://source-original.example.test/should-not-copy',
          base_has_attachments: true,
          base_plain_editable: true,
          manual_title: '原标题',
          intent: '',
          plain_text: '  本人新写的草稿正文  ',
          draft_session_id: 'sid-del-9',
          draft_seq: 4,
          created_at: '2026-12-02T00:00:00Z',
          updated_at: '2026-12-02T00:06:00Z',
        },
      } as never;
    }
    return [] as never;
  };

  render(<Preview req={delDraftHost} id="del-draft-1" editable state={state} />);
  await screen.findByText(/原笔记已在云端移入回收站或永久删除/);
  fireEvent.click(screen.getByRole('button', { name: '另存为新笔记' }));
  // Unchanged title is NOT prefilled; changed body IS prefilled verbatim without source URL!
  expect(
    (screen.getByRole('textbox', { name: '新笔记标题' }) as HTMLInputElement)
      .value,
  ).toBe('');
  expect(
    (screen.getByRole('textbox', { name: '新笔记正文' }) as HTMLTextAreaElement)
      .value,
  ).toBe('  本人新写的草稿正文  ');
  fireEvent.click(screen.getByRole('button', { name: '确认另存为新笔记' }));
  await waitFor(() => expect(saveCalls.length).toBe(1));
  expect(saveCalls[0]).toMatchObject({
    source_kind: 'edit_draft',
    expected_draft_session_id: 'sid-del-9',
    expected_draft_seq: 4,
    manual_title: '',
    raw_text: '  本人新写的草稿正文  ',
  });
});
