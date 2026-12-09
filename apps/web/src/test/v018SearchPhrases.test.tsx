import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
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
});
