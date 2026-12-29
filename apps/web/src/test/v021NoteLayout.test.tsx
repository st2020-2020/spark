import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '../App';
import type { CollectionSummary } from '../api/types';
import { createDocumentFromPlainText, derivePlainText, withoutEdgeLinks } from '../lib/document';
import { phrases } from '../components/PhraseText';
import { NoteGallery } from '../components/NoteGallery';
import { journalDate } from '../lib/journal';
import { layoutDay, layoutList, layoutText, ownText } from '../lib/noteLayout';
import { createTestAdapter } from '../test-adapter/mockServer';

beforeAll(() => {
  if (typeof Range !== 'undefined' && !Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () => new DOMRect();
  }
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

let serial = 0;
function note(excerpt: string, minute = 0, extra: Partial<CollectionSummary> = {}): CollectionSummary {
  serial += 1;
  return {
    id: `note-${serial}`, display_title: excerpt.split('\n')[0], excerpt, content_types: ['text'],
    projects: [], tags: [], organization_status: 'not_requested', resource_version: 1, has_suggestion: false,
    created_at: new Date(2026, 11, 24, 12, 0).toISOString().replace(/T.*/, `T12:${String(minute).padStart(2, '0')}:00Z`),
    updated_at: '2026-12-24T12:00:00Z', attachment_count: 0, follow_up_count: 0, thread_id: `note-${serial}`,
    ...extra,
  } as CollectionSummary;
}

const SENTENCE = '采访提纲开头别从履历问起，先问他最近一次改主意。';
const LONG = '这一条写得比较长，不会被当成一句话来排，也不会用上便笺的底色，因为它已经超过了四十八个字的上限，只按正文大小排出来。';

describe('how a note is set', () => {
  it('follows length and line breaks without changing the words', () => {
    expect(layoutText('')).toMatchObject({ kind: 'link' });
    expect(layoutText('买桐油')).toEqual({ kind: 'sentence', lead: '买桐油', rest: '' });
    expect(layoutText('字'.repeat(48))).toMatchObject({ kind: 'sentence' });
    expect(layoutText('字'.repeat(49))).toEqual({ kind: 'passage', lead: '', rest: '字'.repeat(49) });
    expect(layoutText('〜ざるを得ない\n不得不。\n台风停了船。')).toEqual({
      kind: 'headword', lead: '〜ざるを得ない', rest: '不得不。\n台风停了船。',
    });
    // A finished first sentence is prose, not a headword.
    expect(layoutText('船停了。\n改明天走。').kind).toBe('sentence');
    const opening = '站在草坡上往回看，海是灰的，草反而亮。';
    const rest = '以后拍照不用非等出太阳，薄云天颜色更耐看，人也不眯眼，拍完走回港口正好赶上下午那班船。';
    expect(layoutText(opening + rest)).toEqual({ kind: 'passage', lead: opening, rest });
  });

  it('gives a distinct title priority over a short first line only above 48 characters', () => {
    const title = { display_title: '沿途记录' };
    const short = note('晨光\n' + '字'.repeat(46), 2, title);
    const long = note('晨光\n' + '字'.repeat(47), 1, title);
    const untitled = note(long.excerpt!);
    const layouts = layoutDay([short, long, untitled]);
    expect(layouts.get(short.id)?.kind).toBe('headword');
    expect(layouts.get(long.id)).toMatchObject({ kind: 'passage', lead: '', rest: long.excerpt });
    expect(layouts.get(untitled.id)?.kind).toBe('headword');
  });

  it('ends lines of large type between words, never inside one', () => {
    const text = '整理不是为了整齐，「下次」从七点到九点，那棵枇杷树，要 48 小时。\n买桐油';
    const parts = phrases(text);
    expect(parts.join('')).toBe(text);
    for (const kept of ['整理', '整齐，', '「下次」', '九点，', '枇杷树，', '48 小时。']) {
      expect(parts.some((part) => part.includes(kept)), kept).toBe(true);
    }
    expect(parts.length).toBeGreaterThan(8);
    expect(phrases('')).toEqual(['']);
  });

  it('writes the date of a note out, with the year only when it is another one', () => {
    const at = new Date(2026, 11, 18, 9, 5).toISOString();
    expect(journalDate(at, new Date(2026, 11, 24))).toBe('12月18日，星期五 09:05');
    expect(journalDate(at, new Date(2027, 0, 2))).toBe('2026年12月18日，星期五 09:05');
  });

  it('drops the source address only where it opens or closes the text', () => {
    const original_url = 'https://a.example/x';
    expect(ownText({ excerpt: original_url, original_url })).toBe('');
    expect(ownText({ excerpt: `先看这篇\n${original_url}`, original_url })).toBe('先看这篇');
    expect(ownText({ excerpt: `看 ${original_url} 的第二节`, original_url })).toBe(`看 ${original_url} 的第二节`);
    expect(ownText({ excerpt: '另见 https://b.example', original_url })).toBe('另见 https://b.example');
    const doc = createDocumentFromPlainText(`先看这篇\n${original_url}`);
    expect(derivePlainText(withoutEdgeLinks(doc, original_url)).trim()).toBe('先看这篇');
    expect(withoutEdgeLinks(doc, 'https://b.example')).toBe(doc);
  });

  it('gathers a few words jotted within minutes into one list', () => {
    const jotted = [note('找小周借电钻', 12), note('买桐油', 10)];
    expect([...layoutDay(jotted).values()].map((l) => [l.kind, l.run])).toEqual([['line', 'first'], ['line', 'last']]);
    // Too far apart, or not the same project: they stay notes of their own.
    expect([...layoutDay([note('找小周借电钻', 30), note('买桐油', 10)]).values()].map((l) => l.kind))
      .toEqual(['sentence', 'sentence']);
    const inProject = note('找小周借电钻', 12, { projects: [{ project_id: 'p', name: 'P', decision: 'manual' }] as never });
    expect([...layoutDay([inProject, note('买桐油', 10)]).values()].map((l) => l.kind)).toEqual(['sentence', 'sentence']);
  });

  it('spaces out coloured slips and never recolours them for a newer note', () => {
    const day = [5, 4, 3, 2, 1, 0].map((n) => note(SENTENCE, n * 9));
    const papers = [...layoutDay(day).values()].map((l) => Boolean(l.paper));
    expect(papers).toEqual([false, false, true, false, false, true]);
    const before = layoutDay(day);
    const after = layoutDay([note(SENTENCE, 58), ...day]);
    for (const { id } of day) expect(after.get(id)).toEqual(before.get(id));
    // Links, pictures and long notes stay plain; a day still loading waits.
    expect([...layoutDay([note(LONG), note(SENTENCE, 0, { cover_attachment_id: 'a' }),
      note(SENTENCE, 0, { original_url: 'https://a.example' })]).values()].some((l) => l.paper)).toBe(false);
    expect([...layoutDay(day, true).values()].some((l) => l.paper)).toBe(false);
  });

  it('keeps the distance across days in lists without day headings', () => {
    const on = (day: number) => ({ created_at: `2026-12-${day}T12:00:00Z` });
    const layouts = [...layoutList([note(SENTENCE, 0, on(24)), note(SENTENCE, 0, on(23)), note(SENTENCE, 0, on(22)),
      note(SENTENCE, 0, on(21))]).values()];
    expect(layouts.map((l) => Boolean(l.paper))).toEqual([true, false, false, true]);
  });
});

async function openInbox(texts: string[], summaries?: CollectionSummary[]) {
  const api = createTestAdapter();
  await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
  for (const text of texts) {
    await api.createCollection({ id: crypto.randomUUID(), document: createDocumentFromPlainText(text), intent: '',
      upload_ids: [], tag_ids: [], project_ids: [] }, crypto.randomUUID());
    // Lists sort by creation time, which the adapter keeps to the millisecond.
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  if (summaries) vi.spyOn(api, 'listCollections').mockResolvedValue({ items: summaries });
  render(<MemoryRouter initialEntries={['/inbox']}><AppProviders api={api}><AppRoutes /></AppProviders></MemoryRouter>);
  await screen.findByRole('heading', { name: '收件箱' });
  await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(summaries?.length ?? texts.length));
  return { api, user: userEvent.setup() };
}

describe('the inbox pages', () => {
  it('keeps earlier gallery columns when the next page changes note heights', () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const columns = vi.spyOn(window, 'getComputedStyle').mockReturnValue({ gridTemplateColumns: '320px 320px' } as CSSStyleDeclaration);
    const gallery = (heights: number[]) => (
      <NoteGallery>
        {heights.map((height, i) => (
          <div key={i}><article ref={(el) => {
            if (el) el.getBoundingClientRect = () => new DOMRect(0, 0, 320, height);
          }}>{i}</article></div>
        ))}
      </NoteGallery>
    );
    try {
      const { container, rerender } = render(gallery([60, 80, 40]));
      const positions = () => Array.from(container.querySelectorAll('article'), (el) => el.parentElement!.style.gridColumnStart);
      expect(positions()).toEqual(['1', '2', '1']);
      rerender(gallery([160, 80, 40, 80]));
      expect(positions()).toEqual(['1', '2', '1', '2']);
    } finally {
      columns.mockRestore();
    }
  });

  it('opens each line of a list as its own note, and unties the list for selecting', async () => {
    const { user } = await openInbox(['买桐油', '找小周借电钻']);
    const lines = screen.getAllByRole('article');
    expect(lines.map((line) => line.dataset.run)).toEqual(['first', 'last']);
    expect(within(lines[1]).getByRole('link', { name: '查看详情：买桐油' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '选择多条' }));
    expect(screen.getAllByRole('article').map((line) => line.dataset.run)).toEqual([undefined, undefined]);
    await user.click(screen.getByRole('checkbox', { name: '选择「买桐油」' }));
    expect(screen.getByRole('checkbox', { name: '选择「找小周借电钻」' })).not.toBeChecked();
  });

  it('shows the day total from the server and hides it while a filter is on', async () => {
    const { user } = await openInbox([SENTENCE, LONG]);
    expect(await screen.findByText(/今天收下了 2 条/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '未读' }));
    expect(screen.queryByText(/今天收下了/)).toBeNull();
  });

  it('remembers 画报 per account and keeps notes in time order there', async () => {
    const { user } = await openInbox([LONG, SENTENCE, '最后写的一条']);
    await user.click(screen.getByRole('button', { name: '画报' }));
    const words = screen.getAllByRole('article').map((article) => article.textContent);
    expect(words[0]).toContain('最后写的一条');
    expect(words[2]).toContain(LONG);
    expect(screen.queryByRole('heading', { name: /^今天/ })).toBeNull();
    expect(Object.entries({ ...localStorage }).filter(([key]) => key.startsWith('spark:list-view:')))
      .toEqual([[expect.any(String), 'gallery']]);
  });

  it('scans one title per note without previews, and preserves the selected notes across views', async () => {
    const { user } = await openInbox(['沿河散步', 'https://example.com/routes']);
    await user.click(screen.getByRole('button', { name: '清单' }));
    expect(screen.getByRole('button', { name: '清单', pressed: true })).toBeInTheDocument();
    expect(Object.keys(localStorage).filter((key) => key.startsWith('spark:list-view:')).map((key) => localStorage.getItem(key)))
      .toEqual(['compact']);
    const [link, noteCard] = screen.getAllByRole('article');
    expect(within(link).getByRole('img', { name: '含网址' })).toBeInTheDocument();
    expect(within(link).getByRole('heading')).toHaveTextContent('example.com');
    expect(within(link).getAllByRole('link').every((a) => a.getAttribute('href')?.startsWith('/collections/'))).toBe(true);
    expect(within(noteCard).getByRole('heading')).toHaveTextContent('沿河散步');
    await user.click(within(link).getByRole('button', { name: '更多操作' }));
    expect(screen.getByRole('menuitem', { name: '续写' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: '选择多条' }));
    link.focus();
    await user.keyboard(' ');
    expect(within(link).getByRole('checkbox')).toHaveAccessibleDescription(/example.com\/routes/);
    expect(within(link).getByRole('checkbox')).toBeChecked();
    expect(within(link).queryByRole('link')).toBeNull();
    await user.click(screen.getByRole('button', { name: '画报' }));
    expect(within(screen.getAllByRole('article')[0]).getByRole('checkbox')).toBeChecked();
  });

  it('distinguishes links from the same site by remark, source title or path in compact mode', async () => {
    const url = 'https://journal.example/river?token=demo#h';
    const long = 'https://journal.example/forest?token=' + 'x'.repeat(210);
    const { user } = await openInbox([], [
      note(url + '\n适合散步的小路', 25, {
        original_url: url, content_types: ['text', 'url'],
        projects: [{ project_id: 'p', name: '周末路线', decision: 'auto' }],
      }),
      note('', 24, { original_url: url, display_title: 'journal.example', content_types: ['url'],
        link_preview: { status: 'succeeded', source_title: '沿江步道' } }),
      note(url + ' 河岸记事', 24, { original_url: url }),
      note('散步计划 ' + url, 24, { original_url: url }),
      note(url + ' 保留自己的题目', 24, { display_title: '日落路线', original_url: url }),
      note(url.replace('/river', '/lake') + '。', 24, { original_url: url.replace('/river', '/lake') }),
      note('看 ' + url + ' 第二段', 24, { original_url: url }),
      note(long.slice(0, 200), 23, { original_url: long, content_types: ['url'] }),
      note('', 22, { original_url: url, display_title: 'journal.example', content_types: ['url'] }),
    ]);
    await user.click(screen.getByRole('button', { name: '清单' }));
    const names = ['适合散步的小路', '沿江步道', '河岸记事', '散步计划', '日落路线', 'journal.example/lake', '看 journal.example/river 第二段', 'journal.example/forest', 'journal.example/river'];
    for (const name of names) {
      const card = screen.getByRole('article', { name });
      expect(within(card).getByRole('heading')).toHaveTextContent(name);
      expect(within(card).getByRole('link', { name: '查看详情：' + name })).toBeInTheDocument();
      expect(card).not.toHaveTextContent('token=');
    }
    expect(screen.getByTitle('自动归入 · 周末路线')).toHaveTextContent('自动归入');
    await user.click(screen.getByRole('button', { name: '选择多条' }));
    for (const name of names) {
      expect(screen.getByRole('checkbox', { name: '选择「' + name + '」' })).not.toHaveAccessibleDescription(/token=/);
    }
  });

  it('keeps short notes separate in the gallery and selects them without following links', async () => {
    const { user } = await openInbox(['买桐油', '找小周借电钻', 'https://example.com/checklist']);
    await user.click(screen.getByRole('button', { name: '画报' }));
    const [link, first, second] = screen.getAllByRole('article');
    const page = within(link).getByTitle('https://example.com/checklist');
    expect(page).toHaveAttribute('href', 'https://example.com/checklist');
    expect(page.closest('[inert]')).toBeNull();
    for (const card of [first, second]) {
      expect(card.dataset.run).toBeUndefined();
      expect(within(card).getByRole('button', { name: '更多操作' })).toBeInTheDocument();
    }
    await user.click(screen.getByRole('button', { name: '选择多条' }));
    expect(within(link).queryByRole('button', { name: '更多操作' })).toBeNull();
    link.focus();
    await user.keyboard(' ');
    const checkbox = within(link).getByRole('checkbox');
    expect(checkbox).toBeChecked();
    expect(checkbox).toHaveAccessibleDescription(/example.com\/checklist/);
    // jsdom does not implement native inert focus navigation.
    expect(page.closest('[inert]')).not.toBeNull();
    expect(within(link).queryByRole('link', { name: /^查看详情/ })).toBeNull();
    first.focus();
    await user.keyboard('{Enter}');
    expect(within(first).getByRole('checkbox')).toBeChecked();
    expect(within(second).getByRole('checkbox')).not.toBeChecked();

    await user.click(screen.getByRole('button', { name: '时间线' }));
    const [row] = screen.getAllByRole('article');
    expect(within(row).getByRole('checkbox')).toBeChecked();
    expect(within(row).getByRole('checkbox')).toHaveAccessibleDescription(/example.com\/checklist/);
    expect(within(row).queryByRole('link', { name: /^查看详情/ })).toBeNull();
    expect(within(row).getByTitle('https://example.com/checklist').closest('[inert]')).not.toBeNull();
  });

  it('moves the calendar beside the inbox on wide windows', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(min-width: 1280px)', media: query, addEventListener() {}, removeEventListener() {},
    }));
    await openInbox([SENTENCE]);
    const beside = within(screen.getByRole('complementary', { name: '手帐侧页' }));
    expect(beside.getByRole('region', { name: '灵光日历' })).toBeInTheDocument();
    expect(await beside.findByRole('link', { name: '逐条归入项目' })).toHaveAttribute('href', '/unclassified/triage');
    expect(within(screen.getByRole('complementary', { name: '主导航' })).queryByRole('region', { name: '灵光日历' })).toBeNull();
  });
});

describe('the project page', () => {
  it('loads notes past the first page', async () => {
    const api = createTestAdapter();
    await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
    const project = await api.createProject({ name: '阳台改造', description: '', focus_points: [] }, 'p');
    for (let i = 0; i < 32; i += 1) {
      await api.createCollection({ id: crypto.randomUUID(), document: createDocumentFromPlainText(`第 ${i} 条，凑够一页还多出两条的笔记`),
        intent: '', upload_ids: [], tag_ids: [], project_ids: [project.id] }, `n${i}`);
    }
    render(
      <MemoryRouter initialEntries={[`/projects/${project.id}`]}>
        <AppProviders api={api}><AppRoutes /></AppProviders>
      </MemoryRouter>,
    );
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(30));
    await user.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(32));
  });
});
