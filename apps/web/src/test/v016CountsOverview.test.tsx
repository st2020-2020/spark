import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { SparkDocument } from '../api/types';
import { AppProviders, AppRoutes } from '../App';
import { createTestAdapter, type TestAdapter } from '../test-adapter/mockServer';

function textDoc(text: string): SparkDocument {
  return {
    schema_version: 1,
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
  };
}

let seq = 0;
async function saveNote(adapter: TestAdapter, text: string, projectIds: string[] = [], tagIds: string[] = []) {
  seq += 1;
  const id = `16000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  return adapter.createCollection(
    { id, document: textDoc(text), intent: '', upload_ids: [], project_ids: projectIds, tag_ids: tagIds },
    `seed-${id}`,
  );
}

async function signedInAdapter() {
  const adapter = createTestAdapter();
  await adapter.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
  return adapter;
}

function renderAt(path: string, adapter: TestAdapter) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AppProviders api={adapter}>
        <AppRoutes />
      </AppProviders>
    </MemoryRouter>,
  );
}

describe('v0.16 navigation counts', () => {
  it('shows exact unread, unclassified and trash numbers beyond one page', async () => {
    const adapter = await signedInAdapter();
    const notes = [];
    for (let i = 0; i < 25; i += 1) notes.push(await saveNote(adapter, `计数笔记 ${i}`));
    for (const note of notes.slice(0, 2)) {
      await adapter.trashCollection(note.id, { base_resource_version: note.resource_version });
    }
    await adapter.setReadState(notes[2].id, { read: true });

    renderAt('/collections', adapter);
    const sidebar = await screen.findByRole('complementary', { name: '主导航' });
    await waitFor(() =>
      expect(within(sidebar).getByRole('link', { name: '待归类' })).toHaveAccessibleDescription('23 条待归类'),
    );
    expect(within(sidebar).getByRole('link', { name: '收件箱' })).toHaveAccessibleDescription('22 条未读');
    expect(within(sidebar).getByRole('link', { name: '回收站' })).toHaveAccessibleDescription('2 条');
    expect(within(sidebar).queryByText('20+')).toBeNull();
  });
});

describe('v0.16 project overview', () => {
  it('orders projects in progress by their latest addition', async () => {
    const adapter = await signedInAdapter();
    const busy = await adapter.createProject({ name: '有资料的项目', description: '', focus_points: [] }, 'p-busy');
    const empty = await adapter.createProject({ name: '空项目', description: '', focus_points: [] }, 'p-empty');
    // The newer, empty project leads by creation time; filing into the older one must overtake it.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await saveNote(adapter, '刚加入的资料', [busy.id]);

    renderAt('/projects', adapter);
    const busyTitle = await screen.findByRole('heading', { level: 2, name: busy.name });
    const rows = within(busyTitle.closest('ul')!).getAllByRole('listitem');
    expect(rows.map((row) => within(row).getByRole('heading', { level: 2 }).textContent)).toEqual([
      busy.name,
      empty.name,
    ]);
    expect(within(rows[0]).getByText(/最近加入 · /)).toBeInTheDocument();
    expect(within(rows[1]).getByText('还没有收藏')).toBeInTheDocument();
  });

  it('filters the project list from the unread count and frequent tags', async () => {
    const adapter = await signedInAdapter();
    const project = await adapter.createProject({ name: '概览项目', description: '', focus_points: [] }, 'p-ov');
    const tag = await adapter.createTag({ name: '调研' }, 't-ov');
    const tagged = await saveNote(adapter, '带标签的资料', [project.id], [tag.id]);
    await saveNote(adapter, '没有标签的资料', [project.id]);
    await adapter.setReadState(tagged.id, { read: true });

    const ui = userEvent.setup();
    renderAt(`/projects/${project.id}`, adapter);
    const overview = await screen.findByRole('region', { name: '项目概览' });
    await screen.findByText('没有标签的资料');

    // Cards on the project page leave out the project they are listed under.
    const card = screen.getByText('带标签的资料').closest('article')!;
    expect(within(card).queryByRole('link', { name: project.name })).toBeNull();

    const tagChip = within(overview).getByRole('button', { name: '标签 调研，1 条' });
    await ui.click(tagChip);
    await waitFor(() => expect(screen.queryByText('没有标签的资料')).toBeNull());
    expect(screen.getByText('带标签的资料')).toBeInTheDocument();
    expect(tagChip).toHaveAttribute('aria-pressed', 'true');
    await ui.click(tagChip);
    await screen.findByText('没有标签的资料');

    const unread = within(overview).getByRole('button', { name: '1 条未读' });
    await ui.click(unread);
    await waitFor(() => expect(screen.queryByText('带标签的资料')).toBeNull());
    expect(screen.getByRole('button', { name: '未读', pressed: true })).toBeInTheDocument();
    expect(unread).toHaveAttribute('aria-pressed', 'true');
  });

  it('hides the overview on an empty project', async () => {
    const adapter = await signedInAdapter();
    const project = await adapter.createProject({ name: '还没开始', description: '', focus_points: [] }, 'p-none');
    renderAt(`/projects/${project.id}`, adapter);
    await screen.findByText('该项目下暂无匹配的收藏');
    expect(screen.queryByRole('region', { name: '项目概览' })).toBeNull();
  });
});
