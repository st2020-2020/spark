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
import type { Request, State } from '../src/bridge';

const state: State = {
  origin: 'https://spark.example.test',
  session: {
    connected: true,
    account_id: 'writer',
    account_label: '写作者',
    can_edit: true,
  },
  mode: 'system',
  palette: 'mint',
  hide_dock: false,
  capture_key: 'Option+Space',
  screenshot_key: 'Option+Shift+4',
  counts: {},
};
const notes = ['河岸的树', '一封晨信', '云的形状'].map((display_title, i) => ({
  id: 'entry' + i,
  display_title,
  created_at: '2026-03-0' + (5 - i) + 'T12:00:00Z',
  primary_type: i === 0 ? 'image' : 'text',
  plain_text: '第' + i + '段正文',
  content_version: 1,
}));
function respond(path: string): unknown {
  if (path.startsWith('collections/page?')) return { items: notes };
  if (path.startsWith('collections?')) return notes;
  if (path.startsWith('collections/entry')) {
    const collection = notes.find((n) => path === 'collections/' + n.id);
    return { collection, has_full_detail: true, plain_editable: true };
  }
  if (path === 'tags') return [{ id: 'tag', name: '散文', path: '散文' }];
  if (path === 'projects') return [{ id: 'project', name: '杂记' }];
  return [];
}
const click = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole('button', { name }));
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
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
afterEach(() => {
  cleanup();
  localStorage.clear();
});

it('仅菜单栏模式等待本机确认，失败后保持原状态并允许重试', async () => {
  let rejectChange: (e: Error) => void;
  const change = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectChange = reject;
        }),
    )
    .mockResolvedValue(undefined);
  const req: Request = (path, ...args) =>
    path === 'prefs/dock'
      ? change(...args)
      : Promise.resolve(respond(path) as never);
  const refresh = vi.fn();
  const view = render(<Book state={state} req={req} refresh={refresh} />);
  click(/设备与外观/);
  const toggle = await screen.findByRole<HTMLInputElement>('switch', {
    name: /隐藏程序坞图标/,
  });
  expect(toggle.checked).toBe(false);
  toggle.focus();
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  expect(change).toHaveBeenCalledTimes(1);
  expect(change).toHaveBeenCalledWith('PUT', { hidden: true });
  expect(toggle.getAttribute('aria-disabled')).toBe('true');
  await act(async () => rejectChange(new Error('本机设置保存失败')));
  expect(screen.getByText('本机设置保存失败')).toBeTruthy();
  expect(document.activeElement).toBe(toggle);
  expect(toggle.checked).toBe(false);
  expect(refresh).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(toggle.getAttribute('aria-disabled')).toBe('false'),
  );
  expect(screen.queryByText('本机设置保存失败')).toBeNull();
  expect(refresh).toHaveBeenCalledTimes(1);
  view.rerender(
    <Book state={{ ...state, hide_dock: true }} req={req} refresh={refresh} />,
  );
  expect(toggle.checked).toBe(true);
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(change).toHaveBeenLastCalledWith('PUT', { hidden: false }),
  );
});

it('折叠后保留分组和待处理数，展开定位到常用列表外的所选项目', async () => {
  const request = vi.fn(async (path: string) =>
    path === 'projects'
      ? ['书单', '旅行', '装修', '电影', '展览', '散步'].map((name, i) => ({
          id: String(i),
          name,
        }))
      : respond(path),
  );
  render(
    <Book
      state={{ ...state, counts: { local_saved: 128 } }}
      req={request as Request}
      refresh={vi.fn()}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: /全部项目/ }));
  click('散步');
  click('折叠侧栏');
  const group = screen.getByRole('button', {
    name: '常用项目',
    current: 'page',
  });
  expect(
    screen.getByRole('button', { name: '展开侧栏', expanded: false }),
  ).toBeTruthy();
  expect(
    screen.getByRole('button', { name: /本机发件箱.*128/ }).textContent,
  ).toContain('99+');
  fireEvent.click(group);
  expect(document.activeElement).toBe(
    screen.getByRole('button', { name: '散步', current: 'page' }),
  );
  expect(
    screen.getByRole('button', { name: '折叠侧栏', expanded: true }),
  ).toBeTruthy();
  expect(
    screen.getByRole('button', { name: /本机发件箱/ }).textContent,
  ).toContain('128');
});

it('切到画报后移出、撤销、从全部收藏放回，仅作用于本机当前服务和账号', async () => {
  const request = vi.fn(async (path: string, _method?: string) =>
    respond(path),
  );
  const props = { req: request as Request, refresh: vi.fn() };
  const view = render(<Book {...props} state={state} />);
  await screen.findByRole('button', { name: /河岸的树/ });
  click('画报');
  expect(
    screen.getByRole('button', { name: '画报', pressed: true }),
  ).toBeTruthy();
  function move(label: string) {
    fireEvent.click(screen.getAllByRole('button', { name: '更多操作' })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: label }));
  }
  move('移出本机收件箱');
  expect(screen.queryByRole('button', { name: /河岸的树/ })).toBeNull();
  click('撤销');
  expect(screen.getByRole('button', { name: /河岸的树/ })).toBeTruthy();
  move('移出本机收件箱');
  for (const alt of [
    { ...state, session: { ...state.session, account_id: 'second' } },
    { ...state, origin: 'https://isolated.example.test' },
  ]) {
    view.rerender(<Book {...props} state={alt} />);
    await screen.findByRole('button', { name: /河岸的树/ });
  }
  view.rerender(<Book {...props} state={state} />);
  await screen.findByRole('button', { name: /一封晨信/ });
  expect(screen.queryByRole('button', { name: /河岸的树/ })).toBeNull();
  click('全部收藏');
  move('放回本机收件箱');
  click('收件箱');
  expect(screen.getByRole('button', { name: /河岸的树/ })).toBeTruthy();
  expect(
    request.mock.calls.filter(
      ([p, m]) => m !== 'GET' && !p.startsWith('sync/'),
    ),
  ).toEqual([]);
});

it('按类型过滤未同步项，分页结束后后台刷新不丢失后页和阅读位置', async () => {
  const request = vi.fn(async (path: string) => {
    const query = new URL(path, 'https://host.test/').searchParams;
    if (path === 'outbox')
      return [
        { id: 'unsent', raw_text: '一则文字待发送', state: 'local_saved' },
      ];
    if (path.startsWith('collections/page?')) {
      if (query.get('type') === 'image') return { items: notes.slice(0, 1) };
      if (query.get('cursor') === 'last:/+?') return { items: notes.slice(-1) };
      return { items: notes.slice(0, 2), next_cursor: 'last:/+?' };
    }
    if (path.startsWith('collections?') && query.get('type') === 'image')
      return notes.slice(0, 1);
    return respond(path);
  });
  render(<Book state={state} req={request as Request} refresh={vi.fn()} />);
  await screen.findByRole('button', { name: '加载更多' });
  click('按类型筛选');
  fireEvent.click(screen.getByRole('menuitemradio', { name: '图片' }));
  await waitFor(() =>
    expect(
      request.mock.calls.some(
        ([p]) => p.startsWith('collections/page') && p.includes('type=image'),
      ),
    ).toBe(true),
  );
  expect(screen.queryByText('一则文字待发送')).toBeNull();
  expect(screen.queryByText('一封晨信')).toBeNull();
  click('按类型筛选');
  fireEvent.click(screen.getByRole('menuitemradio', { name: '全部' }));
  fireEvent.click(await screen.findByRole('button', { name: '加载更多' }));
  const last = await screen.findByRole('button', { name: /云的形状/ });
  fireEvent.click(last);
  await screen.findByRole('heading', { name: '云的形状' });
  await act(async () => window.dispatchEvent(new Event('spark-state')));
  const stack = within(screen.getByRole('region', { name: '阅读列表' }));
  expect(
    stack.getByRole('button', { name: /云的形状/, current: true }),
  ).toBeTruthy();
  expect(stack.queryByRole('button', { name: '加载更多' })).toBeNull();
});

it('阅读时分组入口准确定位，专注和上下篇保留位置，本机写失败不切走', async () => {
  let fail = true;
  const request = vi.fn(async (path: string, method?: string) => {
    if (method === 'PUT') {
      if (fail) throw Error('写入失败');
      return { saved: true };
    }
    return respond(path);
  });
  render(<Book state={state} req={request as Request} refresh={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: /河岸的树/ }));
  await screen.findByRole('heading', { name: '河岸的树' });
  fireEvent.keyDown(window, { key: 'f' });
  expect(screen.queryByRole('region', { name: '阅读列表' })).toBeNull();
  fireEvent.keyDown(window, { key: 'ArrowDown' });
  await screen.findByRole('heading', { name: '一封晨信' });
  fireEvent.keyDown(window, { key: 'Escape' });
  click('置顶标签');
  expect(document.activeElement?.textContent).toBe('#散文');
  click('折叠侧栏');
  click('编辑');
  const body = screen.getByRole('textbox', { name: '编辑正文' });
  fireEvent.change(body, { target: { value: '先留下这行字' } });
  fireEvent.keyDown(body, { key: 'n', metaKey: true, isComposing: true });
  expect(request.mock.calls.filter(([, m]) => m === 'PUT')).toHaveLength(0);
  click(/云的形状/);
  await screen.findByText(/刚才的修改还未暂存/);
  expect(screen.getByDisplayValue('先留下这行字')).toBe(body);
  fail = false;
  click(/云的形状/);
  await screen.findByRole('heading', { name: '云的形状' });
  expect(request.mock.calls.some(([, m]) => m === 'PATCH')).toBe(false);
});

it('在阅读列表搜索时，方向键选中项和回车打开项一致', async () => {
  const request = vi.fn(async (path: string) => {
    if (path.startsWith('search/local'))
      return notes.map((n) => ({
        ...n,
        sync_state: 'synced',
        snippet: '河边来信',
      }));
    if (path.startsWith('search/remote')) return { items: [] };
    return respond(path);
  });
  render(<Book state={state} req={request as Request} refresh={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: /河岸的树/ }));
  await screen.findByRole('heading', { name: '河岸的树' });
  fireEvent.keyDown(window, { key: 'k', metaKey: true });
  const input = screen.getByRole('textbox', { name: '搜索手帐' });
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: '河边' } });
  await screen.findByRole('button', { name: /一封晨信/ });
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(
    screen.getByRole('button', { name: /一封晨信/, current: true }),
  ).toBeTruthy();
  fireEvent.keyDown(input, { key: 'Enter' });
  await screen.findByRole('heading', { name: '一封晨信' });
});

it('在卡片上右键可打开对应网页版整理，桌面不会代写归属', async () => {
  const request = vi.fn(async (path: string, _method?: string) =>
    respond(path),
  );
  render(<Book state={state} req={request as Request} refresh={vi.fn()} />);
  const note = await screen.findByRole('button', { name: /一封晨信/ });
  fireEvent.contextMenu(note, { clientX: 403, clientY: 302 });
  fireEvent.click(screen.getByRole('menuitem', { name: '在网页版整理归属' }));
  expect(request).toHaveBeenCalledWith('window/web?id=entry1', 'POST');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(request.mock.calls.some(([, m]) => m === 'PATCH' || m === 'PUT')).toBe(
    false,
  );
});
