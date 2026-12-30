import { expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppProviders, AppRoutes } from '../App';
import { createDocumentFromPlainText } from '../lib/document';
import { createTestAdapter } from '../test-adapter/mockServer';

const url = 'https://example.org/estuary?filter=private#bank';

async function detail(text: string, trashed = false) {
  const api = createTestAdapter();
  await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
  const note = await api.createCollection({
    id: crypto.randomUUID(), manual_title: '河口笔记', document: createDocumentFromPlainText(text),
    intent: '', upload_ids: [], project_ids: [], tag_ids: [],
  }, 'focus-collection');
  if (trashed) await api.trashCollection(note.id, { base_resource_version: note.resource_version });
  else await api.setReadState(note.id, { read: true });
  const writes = [vi.spyOn(api, 'updateCollection'), vi.spyOn(api, 'restartOrganization'), vi.spyOn(api, 'setReadState')];
  render(<MemoryRouter initialEntries={[`/collections/${note.id}`]}><AppProviders api={api}><AppRoutes /></AppProviders></MemoryRouter>);
  await screen.findByRole('heading', { name: '河口笔记' });
  return writes;
}

it('reads and adjusts the saved note without a second read receipt or write, then returns to the launcher', async () => {
  const ui = userEvent.setup();
  const writes = await detail('沿着木栈道去看鸟。\n\n日落前回到岸边。');
  const open = screen.getByRole('button', { name: '专注阅读' });
  await ui.click(open);
  const view = within(await screen.findByRole('dialog', { name: '专注阅读' }));
  expect(view.getByRole('heading', { name: '河口笔记' })).toBeVisible();
  expect(view.getByText('日落前回到岸边。')).toBeVisible();
  expect(view.queryByRole('button', { name: '编辑' })).toBeNull();
  const grow = view.getByRole('button', { name: '放大字号' });
  await ui.click(grow);
  await ui.click(grow);
  expect(grow).toBeDisabled();
  await ui.click(view.getByRole('button', { name: '缩小字号' }));
  expect(grow).toBeEnabled();
  const lines = view.getByRole('button', { name: '宽松行距' });
  await ui.click(lines);
  expect(lines).toHaveAttribute('aria-pressed', 'true');
  const page = view.getByRole('region', { name: '阅读正文' });
  Object.defineProperties(page, { clientHeight: { value: 500 }, scrollHeight: { value: 1500 } });
  fireEvent.scroll(page, { target: { scrollTop: 750 } });
  expect(view.getByRole('progressbar', { name: '阅读进度' })).toHaveValue(75);
  await ui.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(open).toHaveFocus();
  for (const write of writes) expect(write).not.toHaveBeenCalled();
});

it('displays a URL-only source once, with no private query or fragment in its label', async () => {
  await detail(url);
  const ui = userEvent.setup();
  await ui.click(screen.getByRole('button', { name: '专注阅读' }));
  const reader = await screen.findByRole('dialog', { name: '专注阅读' });
  const links = within(reader).getAllByRole('link');
  expect(links).toHaveLength(1);
  expect(links[0]).toHaveAttribute('href', url);
  expect(links[0]).toHaveAttribute('rel', 'noopener noreferrer');
  expect(links[0]).toHaveTextContent('example.org/estuary');
  expect(reader).not.toHaveTextContent('private');
  await ui.click(within(reader).getByRole('button', { name: '退出专注阅读' }));
  expect(reader).not.toBeInTheDocument();
});

it('does not offer a second reading surface for an active edit', async () => {
  await detail('观测记录');
  await userEvent.setup().click(screen.getByRole('button', { name: '编辑' }));
  await screen.findByRole('textbox', { name: '收藏正文编辑器' });
  expect(screen.queryByRole('button', { name: '专注阅读' })).toBeNull();
});

it('does not present focus controls on items in the trash', async () => {
  await detail('回收站中的原文', true);
  expect(screen.getByText('此收藏位于回收站')).toBeVisible();
  expect(screen.queryByRole('button', { name: '专注阅读' })).toBeNull();
});

it('keeps the visible part of the same paragraph when the viewport reflows', async () => {
  await detail('第一段\n正在看的第二段');
  const reflows: Array<() => void> = [];
  vi.stubGlobal('ResizeObserver', class {
    constructor(check: () => void) { reflows.push(check); }
    observe() {}
    disconnect() {}
  });
  const originalHit = document.elementFromPoint;
  try {
    await userEvent.setup().click(screen.getByRole('button', { name: '专注阅读' }));
    const view = within(screen.getByRole('dialog', { name: '专注阅读' }));
    const page = view.getByRole('region', { name: '阅读正文' });
    const line = view.getByText('正在看的第二段');
    const paragraph = line.closest('p')!;
    document.elementFromPoint = () => line;
    Object.defineProperties(page, { clientHeight: { value: 400 }, scrollHeight: { value: 1800 } });
    let y = 260;
    let height = 80;
    paragraph.getBoundingClientRect = () => new DOMRect(0, y - page.scrollTop, 420, height);
    fireEvent.scroll(page, { target: { scrollTop: 300 } });
    y = 470;
    height = 160;
    act(() => { for (const reflow of reflows) reflow(); });
    expect(page.scrollTop).toBe(550);
    expect(view.getByRole('progressbar')).toHaveValue(39);
  } finally {
    document.elementFromPoint = originalHit;
    vi.unstubAllGlobals();
  }
});

it('uses attachment positions even if the detail response comes back out of order', async () => {
  const api = createTestAdapter();
  await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
  const uploads = [];
  for (const filename of ['one.png', 'two.png']) {
    const file = new File(['png'], filename, { type: 'image/png' });
    const grant = await api.createUpload({ filename, mime_type: 'image/png', size_bytes: file.size }, filename);
    await api.uploadFileBytes(grant, file);
    await api.completeUpload(grant.id);
    uploads.push(grant.id);
  }
  const note = await api.createCollection({
    id: crypto.randomUUID(), document: createDocumentFromPlainText('清晨和黄昏'), intent: '',
    upload_ids: uploads, project_ids: [], tag_ids: [],
  }, 'order-by-position');
  const read = await api.setReadState(note.id, { read: true });
  vi.spyOn(api, 'getCollection').mockResolvedValue({ ...read, attachments: [...read.attachments].reverse() });
  render(<MemoryRouter initialEntries={[`/collections/${note.id}`]}><AppProviders api={api}><AppRoutes /></AppProviders></MemoryRouter>);
  await userEvent.setup().click(await screen.findByRole('button', { name: '专注阅读' }));
  const view = within(screen.getByRole('dialog'));
  await view.findByRole('img', { name: 'two.png' });
  await view.findByRole('img', { name: 'one.png' });
  expect(view.getAllByRole('img').map(image => image.getAttribute('alt'))).toEqual(['one.png', 'two.png']);
});
