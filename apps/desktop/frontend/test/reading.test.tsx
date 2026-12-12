// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { Request } from '../src/bridge';
import { ImageView, Preview } from '../src/shared';
import { ReadingPane } from '../src/ReadingPane';

const one = {
  id: 'one',
  display_title: '山脊笔记',
  plain_text: '早起去看云。',
  created_at: '2026-03-12T21:14:00Z',
};
const pane = {
  id: one.id,
  focused: false,
  onToggleFocus: vi.fn(),
  onBack: vi.fn(),
  position: 1,
  total: 2,
};

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('字体纸色跨笔记保留，专注切换不会重载已输入的正文', async () => {
  const requests = vi.fn(async (_path: string, _method?: string) => ({
    has_full_detail: true,
    plain_editable: true,
    collection: one,
  }));
  const req = requests as Request;
  const view = render(<ReadingPane {...pane} req={req} editable />);
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
  const body = screen.getByRole('textbox', { name: '编辑正文' });
  fireEvent.change(body, { target: { value: '多走了几步。' } });
  fireEvent.click(screen.getByRole('button', { name: '字体、字号与纸色' }));
  fireEvent.click(screen.getByRole('button', { name: '夜读' }));
  fireEvent.click(screen.getByRole('button', { name: '黑体' }));
  fireEvent.click(screen.getByRole('button', { name: '增大字号' }));
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: '阅读设置' })).toBeNull();

  view.rerender(<ReadingPane {...pane} req={req} editable focused />);
  expect(screen.getByDisplayValue('多走了几步。')).toBe(body);
  expect(
    requests.mock.calls.filter(([, method]) => method === 'GET'),
  ).toHaveLength(1);
  expect(requests.mock.calls.some(([, method]) => method === 'PATCH')).toBe(
    false,
  );

  view.unmount();
  render(<ReadingPane {...pane} req={req} id="two" />);
  await screen.findByText(one.display_title);
  fireEvent.click(screen.getByRole('button', { name: '字体、字号与纸色' }));
  expect(
    screen.getByRole('button', { name: '夜读', pressed: true }),
  ).toBeTruthy();
  expect(
    screen.getByRole('button', { name: '黑体', pressed: true }),
  ).toBeTruthy();
  expect(screen.getByText('18 pt')).toBeTruthy();
});

it('可见时才读取列表缩略图，失败状态不在笔记按钮内嵌套重试按钮', async () => {
  let intersect!: (entries: { isIntersecting: boolean }[]) => void;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(fn: typeof intersect) {
        intersect = fn;
      }
      observe() {}
      disconnect() {}
    },
  );
  const req = vi.fn(async () => {
    throw new Error('离线');
  });
  render(
    <button type="button">
      打开笔记
      <ImageView req={req} id="image-1" name="封面" thumbnail />
    </button>,
  );
  expect(req).not.toHaveBeenCalled();
  await act(async () => intersect([{ isIntersecting: true }]));
  expect(req).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText('暂时无法读取图片')).toBeTruthy();
  expect(screen.getAllByRole('button')).toHaveLength(1);
});

it('用户放大才请求原图，失败保留预览，重试中关闭会取消原图请求', async () => {
  let originalSignal: AbortSignal | undefined;
  const request = vi.fn(
    async (
      path: string,
      _method?: string,
      _body?: unknown,
      signal?: AbortSignal,
    ) => {
      if (path.endsWith('?original=1')) {
        if (!originalSignal) {
          originalSignal = signal;
          throw new Error('离线');
        }
        originalSignal = signal;
        return new Promise(() => {});
      }
      return { mime: 'image/png', data: 'YQ==' };
    },
  );
  render(<ImageView req={request as Request} id="cloud" name="山.jpg" />);
  const enlarge = await screen.findByRole('button', {
    name: '查看大图 · 山.jpg',
  });
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(enlarge);
  const viewer = within(screen.getByRole('dialog', { name: '查看大图' }));
  await viewer.findByText(/原图读取失败/);
  expect(viewer.getByRole('img').getAttribute('src')).toBe(
    'data:image/png;base64,YQ==',
  );
  fireEvent.click(viewer.getByRole('button', { name: '重试' }));
  expect(originalSignal?.aborted).toBe(false);
  fireEvent.click(viewer.getByRole('button', { name: '关闭大图' }));
  expect(originalSignal?.aborted).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('打开本机待同步附件只用本机字节，不去请求云端原图', async () => {
  const request = vi.fn(async () => ({ mime: 'image/png', data: 'YQ==' }));
  render(
    <ImageView
      req={request as Request}
      id="local"
      owner="out"
      name="本机附件"
    />,
  );
  fireEvent.click(
    await screen.findByRole('button', { name: '查看大图 · 本机附件' }),
  );
  expect(screen.getByRole('dialog', { name: '查看大图' })).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(
    'image/local?outbox=out',
    'GET',
    undefined,
    expect.any(AbortSignal),
  );
});

it('连续读取失败仍可重试，切换笔记后旧详情不能覆盖新内容', async () => {
  let resolve!: (x: unknown) => void;
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error('首次失败'))
    .mockRejectedValueOnce(new Error('再试失败'))
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    )
    .mockResolvedValueOnce({ collection: one });
  const view = render(<Preview req={request} id="slow" />);
  fireEvent.click(await screen.findByRole('button', { name: '重试' }));
  await screen.findByText('再试失败');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  view.rerender(<Preview req={request} id="one" />);
  await screen.findByText(one.display_title);
  await act(async () =>
    resolve({ collection: { ...one, display_title: '旧内容' } }),
  );
  expect(screen.queryByText('旧内容')).toBeNull();
  expect(screen.getByText(one.display_title)).toBeTruthy();
});

it('从列表直接编辑时，单行回车和中文组合输入不提交，明确按 ⌘↵ 只保存一次', async () => {
  let title = '初版';
  const writes: string[] = [];
  const req: Request = async (_path, method, payload) => {
    if (method === 'PUT') return { saved: true } as never;
    if (method === 'PATCH') {
      title = (payload as { manual_title: string }).manual_title;
      writes.push(title);
    }
    return {
      has_full_detail: true,
      plain_editable: true,
      collection: { ...one, display_title: title, manual_title: title },
    } as never;
  };
  render(<ReadingPane {...pane} req={req} editable initialEdit />);
  const field = await screen.findByRole('textbox', { name: '编辑标题' });
  fireEvent.change(field, { target: { value: '到山顶了' } });
  fireEvent.compositionStart(field);
  fireEvent.keyDown(field, { key: 'Enter', metaKey: true });
  fireEvent.compositionEnd(field);
  expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(false);
  const intent = screen.getByRole('textbox', { name: '编辑用途' });
  expect(document.activeElement).toBe(intent);
  expect(writes).toHaveLength(0);
  fireEvent.keyDown(intent, { key: 'Enter', metaKey: true });
  await screen.findByRole('heading', { name: '到山顶了' });
  expect(writes).toEqual(['到山顶了']);
  expect(screen.queryByRole('form', { name: '编辑笔记' })).toBeNull();
});

it('慢网先读本机完整副本，开始编辑后到达的新版不覆盖输入和打开时基线', async () => {
  let reply!: (value: unknown) => void;
  const remote = new Promise((resolve) => {
    reply = resolve;
  });
  const get = vi.fn(async (path: string, method?: string, _body?: unknown) => {
    if (method === 'PUT') return { saved: true };
    if (path === 'collections/one?local=1')
      return {
        collection: { ...one, content_version: 2 },
        has_full_detail: true,
        plain_editable: true,
        offline: true,
      };
    return remote;
  });
  render(<ReadingPane {...pane} editable req={get as Request} />);
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
  const input = screen.getByRole('textbox', { name: '编辑正文' });
  fireEvent.change(input, { target: { value: '等了一刻钟，云散了。' } });
  await act(async () => {
    reply({
      has_full_detail: true,
      plain_editable: true,
      collection: {
        ...one,
        content_version: 3,
        plain_text: '更新的另一份正文',
      },
    });
  });
  expect(screen.getByDisplayValue('等了一刻钟，云散了。')).toBe(input);
  fireEvent.blur(input);
  await screen.findByText(/已暂存在本机/);
  expect(get).toHaveBeenCalledWith(
    'collections/one/draft',
    'PUT',
    expect.objectContaining({
      base_content_version: 2,
      plain_text: '等了一刻钟，云散了。',
    }),
    expect.any(AbortSignal),
  );
});

it('本机回包比新详情更晚到达时仍显示新版', async () => {
  let cached!: (value: unknown) => void, live!: (value: unknown) => void;
  const local = new Promise((resolve) => {
    cached = resolve;
  });
  const online = new Promise((resolve) => {
    live = resolve;
  });
  const req = vi.fn((path: string) =>
    path.includes('?local=1') ? local : online,
  );
  render(<ReadingPane {...pane} editable req={req as Request} />);
  await vi.waitFor(() =>
    expect(req.mock.calls.some(([path]) => path.endsWith('?local=1'))).toBe(
      true,
    ),
  );
  await act(async () => {
    live({
      collection: { ...one, display_title: '新鲜的雪' },
      has_full_detail: true,
    });
  });
  await act(async () => {
    cached({ collection: one, has_full_detail: true, offline: true });
  });
  expect(screen.getByRole('heading', { name: '新鲜的雪' })).toBeTruthy();
  expect(screen.queryByText(one.display_title)).toBeNull();
});

it('失焦和切换共用同一次写入，卸载不重复暂存已确认的改稿', async () => {
  let ack!: () => void;
  const writing = new Promise<void>((resolve) => {
    ack = resolve;
  });
  const requests = vi.fn(async (_path: string, method?: string) => {
    if (method === 'PUT') {
      await writing;
      return { saved: true };
    }
    return { collection: one, has_full_detail: true, plain_editable: true };
  });
  const reader = render(
    <ReadingPane {...pane} editable req={requests as Request} />,
  );
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
  const body = screen.getByRole('textbox', { name: '编辑正文' });
  fireEvent.change(body, { target: { value: '下一站，去海边。' } });
  fireEvent.blur(body);
  fireEvent.click(screen.getByRole('button', { name: '收起（保留草稿）' }));
  await act(async () => {
    ack();
  });
  reader.unmount();
  expect(
    requests.mock.calls.filter(([, method]) => method === 'PUT'),
  ).toHaveLength(1);
});
