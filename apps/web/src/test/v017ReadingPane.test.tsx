import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { SparkDocument } from '../api/types';
import { AppProviders, AppRoutes } from '../App';
import { WIDE_READING_QUERY } from '../lib/readingPane';
import { createTestAdapter, type TestAdapter } from '../test-adapter/mockServer';

function textDoc(text: string): SparkDocument {
  return {
    schema_version: 1,
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
  };
}

let seq = 0;
async function saveNote(adapter: TestAdapter, text: string, projectIds: string[] = []) {
  seq += 1;
  const id = `17000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  const note = await adapter.createCollection(
    { id, document: textDoc(text), intent: '', upload_ids: [], project_ids: projectIds, tag_ids: [] },
    `seed-${id}`,
  );
  // Keep creation times apart so the newest-first order is stable.
  await new Promise((resolve) => setTimeout(resolve, 3));
  return note;
}

async function signedInAdapter() {
  const adapter = createTestAdapter();
  await adapter.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
  return adapter;
}

// jsdom has no matchMedia; each test says how wide the window is and may resize it.
let wide = true;
const mediaListeners = new Set<() => void>();
const originalMatchMedia = window.matchMedia;
function setWide(next: boolean) {
  wide = next;
  act(() => mediaListeners.forEach((listener) => listener()));
}
beforeEach(() => {
  wide = true;
  window.matchMedia = ((query: string) => ({
    get matches() {
      return query === WIDE_READING_QUERY && wide;
    },
    media: query,
    onchange: null,
    addEventListener: (_: string, listener: () => void) => mediaListeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => mediaListeners.delete(listener),
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  window.matchMedia = originalMatchMedia;
  mediaListeners.clear();
});

function CurrentAddress() {
  const location = useLocation();
  return <output data-testid="address">{`${location.pathname}${location.search}`}</output>;
}

function renderAt(path: string, adapter: TestAdapter) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AppProviders api={adapter}>
        <AppRoutes />
        <CurrentAddress />
      </AppProviders>
    </MemoryRouter>,
  );
}

const address = () => screen.getByTestId('address').textContent;
const card = (title: string) => screen.getByRole('article', { name: title });

describe('v0.17 wide reading pane', () => {
  it('keeps the reader open on resize and returns to the same collection with its list filters', async () => {
    const adapter = await signedInAdapter();
    const note = await saveNote(adapter, '沿江步道');
    const ui = userEvent.setup();
    const start = `/collections?within=30&note=${note.id}`;
    renderAt(start, adapter);
    const pane = await screen.findByRole('region', { name: '阅读区：沿江步道' });
    const launch = await within(pane).findByRole('button', { name: '专注阅读' });
    await ui.click(launch);
    await screen.findByRole('dialog', { name: '专注阅读' });
    await ui.keyboard('j{Escape}');
    expect(launch).toHaveFocus();
    expect(address()).toBe(start);
    await ui.click(launch);
    setWide(false);
    expect(screen.getByRole('dialog', { name: '专注阅读' })).toBeVisible();
    await ui.click(screen.getByRole('button', { name: '退出专注阅读' }));
    await waitFor(() => expect(address()).toBe(`/collections/${note.id}`));
    expect(await screen.findByRole('button', { name: '专注阅读' })).toHaveFocus();
    await ui.click(await screen.findByRole('link', { name: '返回' }));
    await waitFor(() => expect(address()).toBe('/collections?within=30'));
  });

  it('does not repeat the edit shortcut after leaving the reader on a narrower screen', async () => {
    const api = await signedInAdapter();
    const note = await saveNote(api, '先编辑后阅读');
    const ui = userEvent.setup();
    renderAt('/collections', api);
    await screen.findByRole('article', { name: '先编辑后阅读' });
    card('先编辑后阅读').focus();
    await ui.keyboard('e');
    const pane = await screen.findByRole('region', { name: '阅读区：先编辑后阅读' });
    await within(pane).findByRole('textbox', { name: '收藏正文编辑器' });
    await ui.click(within(pane).getByRole('button', { name: '取消' }));
    await ui.click(await within(pane).findByRole('button', { name: '专注阅读' }));
    setWide(false);
    await ui.keyboard('{Escape}');
    await waitFor(() => expect(address()).toBe(`/collections/${note.id}`));
    await waitFor(() => expect(screen.getByRole('button', { name: '专注阅读' })).toHaveFocus());
    expect(screen.queryByRole('textbox', { name: '收藏正文编辑器' })).toBeNull();
  });

  it('keeps an image dropped on the composer toolbar out of the pane editor', async () => {
    const adapter = await signedInAdapter();
    const note = await saveNote(adapter, '编辑中的收藏');
    const ui = userEvent.setup();
    renderAt(`/inbox?note=${note.id}`, adapter);
    const pane = await screen.findByRole('region', { name: '阅读区：编辑中的收藏' });
    await ui.click(await within(pane).findByRole('button', { name: '编辑' }));
    await within(pane).findByLabelText('选择新增图片');
    const composer = screen.getByRole('region', { name: '快速收集' });
    const button = within(composer).getByLabelText('添加图片');
    const file = new File(['image'], '只在左边.png', { type: 'image/png' });
    fireEvent.drop(button, { dataTransfer: { types: ['Files'], files: [file], items: [] } });
    await screen.findByText(file.name);
    expect(within(composer).queryByText(file.name)).not.toBeNull();
    expect(within(pane).queryByText(file.name)).toBeNull();
  });

  it('keeps unknown document blocks readable instead of laying them out as paragraphs', async () => {
    const adapter = await signedInAdapter();
    const note = await saveNote(adapter, '兼容笔记');
    const document = { schema_version: 1, content: { type: 'doc', content: [
      { type: 'codeBlock', content: [{ type: 'text', text: 'const note = 1' }] },
    ] } } as unknown as SparkDocument;
    vi.spyOn(adapter, 'getCollection').mockResolvedValue({ ...note, document });
    renderAt(`/collections/${note.id}`, adapter);
    expect(await screen.findByText(/暂不支持的块级节点/)).toBeVisible();
    expect(screen.getByText(/const note = 1/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();
  });

  it('opens a note beside the list and steps through notes with the keyboard', async () => {
    const adapter = await signedInAdapter();
    const older = await saveNote(adapter, '较早的笔记');
    const newer = await saveNote(adapter, '较新的笔记');
    const ui = userEvent.setup();
    renderAt('/collections?within=30', adapter);

    const link = await screen.findByRole('link', { name: '查看详情：较新的笔记' });
    // The address stays the full page, so middle and modifier clicks open it in a new tab.
    expect(link).toHaveAttribute('href', `/collections/${newer.id}`);
    await ui.click(link);

    const pane = await screen.findByRole('region', { name: '阅读区：较新的笔记' });
    expect(address()).toBe(`/collections?within=30&note=${newer.id}`);
    expect(card('较早的笔记')).toBeInTheDocument();
    expect(card('较新的笔记')).toHaveAttribute('aria-current', 'true');
    await waitFor(() => expect(pane).toHaveFocus());
    expect(within(pane).getByRole('button', { name: '关闭阅读区' })).toBeInTheDocument();
    expect(within(pane).getByRole('link', { name: '在整页打开' })).toHaveAttribute('href', `/collections/${newer.id}`);

    // j moves on from the card the pane shows; Enter opens the focused card in the pane.
    await ui.keyboard('j');
    expect(card('较早的笔记')).toHaveFocus();
    await ui.keyboard('{Enter}');
    await screen.findByRole('region', { name: '阅读区：较早的笔记' });
    expect(address()).toBe(`/collections?within=30&note=${older.id}`);
    expect(card('较早的笔记')).toHaveAttribute('aria-current', 'true');
    expect(card('较新的笔记')).not.toHaveAttribute('aria-current');

    // Escape closes the pane and returns focus to the card it was showing.
    await waitFor(() => expect(screen.getByRole('region', { name: '阅读区：较早的笔记' })).toHaveFocus());
    await ui.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('region', { name: /^阅读区/ })).toBeNull());
    expect(address()).toBe('/collections?within=30');
    expect(card('较早的笔记')).toHaveFocus();
  });

  it('keeps an unsaved image when the user cancels switching or closing the pane', async () => {
    const adapter = await signedInAdapter();
    const note = await saveNote(adapter, '编辑中的收藏');
    await saveNote(adapter, '下一条收藏');
    const ui = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    vi.spyOn(adapter, 'uploadFileBytes').mockImplementation(() => new Promise(() => {}));
    try {
      renderAt(`/collections?note=${note.id}`, adapter);
      const pane = await screen.findByRole('region', { name: '阅读区：编辑中的收藏' });
      await ui.click(await within(pane).findByRole('button', { name: '编辑' }));
      await ui.upload(await within(pane).findByLabelText('选择新增图片'), new File(['image'], '新图.png', { type: 'image/png' }));
      await within(pane).findByText('新图.png');
      await ui.click(screen.getByRole('link', { name: '查看详情：下一条收藏' }));
      expect(address()).toBe(`/collections?note=${note.id}`);
      await ui.click(within(pane).getByRole('button', { name: '关闭阅读区' }));
      expect(within(pane).getByText('新图.png')).toBeVisible();
      await ui.click(within(pane).getByRole('link', { name: '在整页打开' }));
      expect(address()).toBe(`/collections?note=${note.id}`);
      setWide(false);
      await waitFor(() => expect(confirm).toHaveBeenCalledTimes(4));
      expect(within(pane).getByText('新图.png')).toBeVisible();
      confirm.mockReturnValue(true);
      await ui.click(within(pane).getByRole('button', { name: '关闭阅读区' }));
      await waitFor(() => expect(address()).toBe('/collections'));
    } finally {
      confirm.mockRestore();
    }
  });

  it('keeps an invalid shared note address on its list without requesting a detail', async () => {
    wide = false;
    const adapter = await signedInAdapter();
    const detail = vi.spyOn(adapter, 'getCollection');
    renderAt('/collections?within=30&note=broken-link', adapter);
    await waitFor(() => expect(address()).toBe('/collections?within=30'));
    expect(detail).not.toHaveBeenCalled();
  });

  it('opens a shared address as the full page on narrow screens and when the window narrows', async () => {
    const adapter = await signedInAdapter();
    const note = await saveNote(adapter, '窄屏笔记');
    wide = false;
    const first = renderAt(`/inbox?note=${note.id}`, adapter);
    await waitFor(() => expect(address()).toBe(`/collections/${note.id}`));
    expect(await screen.findByRole('link', { name: '返回' })).toHaveAttribute('href', '/inbox');
    first.unmount();

    wide = true;
    renderAt(`/inbox?note=${note.id}`, adapter);
    await screen.findByRole('region', { name: '阅读区：窄屏笔记' });
    setWide(false);
    await waitFor(() => expect(address()).toBe(`/collections/${note.id}`));
    expect(screen.queryByRole('region', { name: /^阅读区/ })).toBeNull();
  });

  it('closes the pane after moving its note to the trash, with undo', async () => {
    const adapter = await signedInAdapter();
    const project = await adapter.createProject({ name: '阅读项目', description: '', focus_points: [] }, 'p-read');
    await saveNote(adapter, '留在项目里', [project.id]);
    await saveNote(adapter, '要删除的笔记', [project.id]);
    const ui = userEvent.setup();
    renderAt(`/projects/${project.id}`, adapter);

    await ui.click(await screen.findByRole('link', { name: '查看详情：要删除的笔记' }));
    const pane = await screen.findByRole('region', { name: '阅读区：要删除的笔记' });
    await ui.click(await within(pane).findByRole('button', { name: '更多操作' }));
    await ui.click(screen.getByRole('menuitem', { name: '移入回收站' }));

    await waitFor(() => expect(screen.queryByRole('region', { name: /^阅读区/ })).toBeNull());
    expect(address()).toBe(`/projects/${project.id}`);
    await waitFor(() => expect(screen.queryByRole('article', { name: '要删除的笔记' })).toBeNull());
    expect(card('留在项目里')).toBeInTheDocument();

    await ui.click(await screen.findByRole('button', { name: '撤销' }));
    expect(await screen.findByRole('article', { name: '要删除的笔记' })).toBeInTheDocument();
  });

  it('keeps notes as full pages below the wide breakpoint', async () => {
    const adapter = await signedInAdapter();
    const note = await saveNote(adapter, '平板上的笔记');
    wide = false;
    const ui = userEvent.setup();
    renderAt('/collections', adapter);
    await ui.click(await screen.findByRole('link', { name: '查看详情：平板上的笔记' }));
    await waitFor(() => expect(address()).toBe(`/collections/${note.id}`));
    expect(screen.queryByRole('region', { name: /^阅读区/ })).toBeNull();
  });
});
