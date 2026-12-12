// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { Capture } from '../src/Panel';
import { Search } from '../src/Search';
import type { Request, State } from '../src/bridge';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(cleanup);

const state: State = {
  session: { account_id: 'local', connected: true },
  counts: {},
  origin: '',
  palette: 'mint',
  hide_dock: false,
  mode: 'system',
  capture_key: 'Option+Space',
  screenshot_key: 'Option+Shift+4',
};

function composer() {
  const onSaved = vi.fn();
  const host = vi.fn(async () => ({ item: { id: 'saved' } }));
  const editor = createRef<HTMLTextAreaElement>();
  render(
    <Capture
      state={state}
      req={host as Request}
      inline={{
        editor,
        projects: [
          { id: 'old', name: '旧记录', collection_count: 0, state: 'archived' },
          { id: 'p', name: '自然课', collection_count: 0 },
        ],
        tags: [{ id: 't', name: '树木', collection_count: 0 }],
        openRecord: vi.fn(),
        search: vi.fn(),
        onSaved,
      }}
    />,
  );
  return { editor: editor.current!, host, onSaved };
}

it('手动关联网址可以单独收下，输入无效时留在原位，不误发正文', async () => {
  const { host, onSaved } = composer();
  fireEvent.click(screen.getByRole('button', { name: '添加网址' }));
  const link = screen.getByRole('textbox', { name: '网址' });
  fireEvent.change(link, { target: { value: 'file:///sample' } });
  fireEvent.keyDown(link, { key: 'Enter', metaKey: true });
  expect(link.getAttribute('aria-invalid')).toBe('true');
  expect(host).not.toHaveBeenCalled();
  fireEvent.change(link, { target: { value: 'https://example.test/tree' } });
  fireEvent.keyDown(link, { key: 'Enter', metaKey: true });
  await screen.findByRole('button', { name: /本机已收下/ });
  expect(host).toHaveBeenCalledWith(
    'capture',
    'POST',
    expect.objectContaining({
      raw_text: '',
      original_url: 'https://example.test/tree',
      suppress_url: false,
    }),
  );
  expect(onSaved).toHaveBeenCalledTimes(1);
});

it('从工具栏挑选项目与标签不改正文，选词时回车不选项目，移除网址后明确禁止联想', async () => {
  const { editor, host } = composer();
  const text = 'https://example.test/tree\n常绿乔木';
  fireEvent.change(editor, { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: '移除网址关联' }));
  fireEvent.click(screen.getByRole('button', { name: '选择项目' }));
  expect(screen.queryByRole('option', { name: '@ 旧记录' })).toBeNull();
  const filter = screen.getByRole('combobox', { name: '查找项目' });
  fireEvent.compositionStart(filter);
  fireEvent.keyDown(filter, { key: 'Enter' });
  fireEvent.compositionEnd(filter);
  expect(screen.getByRole('option', { name: '@ 自然课' })).toBeTruthy();
  fireEvent.keyDown(filter, { key: 'Enter' });
  expect(document.activeElement).toBe(editor);
  fireEvent.click(screen.getByRole('button', { name: '选择标签' }));
  fireEvent.click(screen.getByRole('option', { name: '# 树木' }));
  expect(editor.value).toBe(text);
  fireEvent.click(screen.getByRole('button', { name: /收下/ }));
  await screen.findByRole('button', { name: /本机已收下/ });
  expect(host).toHaveBeenCalledWith(
    'capture',
    'POST',
    expect.objectContaining({
      raw_text: text,
      project_ids: ['p'],
      tag_ids: ['t'],
      original_url: '',
      suppress_url: true,
    }),
  );
});

it('慢到的旧查询不会替换新结果，失效会话快捷复制只读当前本机命中', async () => {
  let resolveOld!: (value: unknown) => void;
  const old = new Promise((resolve) => {
    resolveOld = resolve;
  });
  const host = vi.fn(async (path: string) => {
    if (path.endsWith('=first')) return old;
    if (path.endsWith('=second'))
      return [
        { id: 'b', display_title: '第二条', snippet: '', sync_state: 'synced' },
      ];
    if (path === 'collections/b?local=1')
      return { collection: { plain_text: '新稿' } };
    return [];
  });
  render(<Search req={host as Request} back={vi.fn()} localOnly />);
  const input = screen.getByRole('textbox', { name: '搜索收藏' });
  fireEvent.change(input, { target: { value: 'first' } });
  fireEvent.change(input, { target: { value: 'second' } });
  await screen.findByText('第二条');
  await act(async () => {
    resolveOld([
      { id: 'a', display_title: '第一条', snippet: '', sync_state: 'synced' },
    ]);
  });
  expect(screen.queryByText('第一条')).toBeNull();
  fireEvent.keyDown(input, { key: 'c', metaKey: true });
  await screen.findByText('已复制');
  expect(host).toHaveBeenCalledWith('clipboard/copy', 'POST', { text: '新稿' });
});

it('原稿保存期间收到的同账号系统截屏留给下一条，不跟原稿一起清空或隐藏', async () => {
  let complete!: (item: unknown) => void;
  const saved = new Promise((resolve) => {
    complete = resolve;
  });
  const host = vi.fn(async (path: string) => (path === 'capture' ? saved : []));
  render(<Capture state={state} req={host as Request} />);
  const editor = screen.getByRole('textbox', { name: '记录灵感' });
  fireEvent.change(editor, { target: { value: '第一条' } });
  fireEvent.keyDown(editor, { key: 'Enter', metaKey: true });
  for (const account of ['other', 'local']) {
    fireEvent(
      window,
      new CustomEvent('spark-image', {
        detail: { account, data: 'AA==', filename: account + '.png' },
      }),
    );
  }
  await act(async () => {
    complete({ item: { id: 'saved' } });
  });
  expect(screen.queryByRole('button', { name: '移除 other.png' })).toBeNull();
  expect(screen.getByRole('button', { name: '移除 local.png' })).toBeTruthy();
  expect(host).not.toHaveBeenCalledWith('window/hide', 'POST');
});
