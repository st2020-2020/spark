import { expect, it } from 'vitest';
import type { Collection } from '../api/types';
import { createDocumentFromPlainText } from '../lib/document';
import { exportNote, formatSelection } from '../lib/selectionExport';

const source = 'https://example.test/field?a=one&b=two#section';
const note = {
  id: 'shore', manual_title: '河口观察', intent: '下次出发前看一遍', original_url: source,
  created_at: '2026-12-29T01:00:00Z', attachments: [{ filename: 'private-portrait.png' }],
  display_title: '自动生成的题目', organization: { summary: '自动摘要' },
  image_notes: [{ text: '识别结果' }], projects: [{ name: '内部组' }],
  document: {
    schema_version: 1, content: { type: 'doc', content: [
      { type: 'paragraph', content: [
        { type: 'text', text: '带手电', marks: [{ type: 'bold' }] }, { type: 'hardBreak' },
        { type: 'text', text: '路线图', marks: [{ type: 'link', attrs: { href: 'https://example.test/a(b)' } }] },
      ] },
      { type: 'orderedList', attrs: { start: 3 }, content: [
        { type: 'listItem', content: [
          { type: 'paragraph', content: [{ type: 'text', text: '过桥' }] },
          { type: 'bulletList', content: [{ type: 'listItem', content: [
            { type: 'paragraph', content: [{ type: 'text', text: '靠右' }] },
          ] }] },
        ] },
      ] },
    ] },
  },
} as unknown as Collection;

it('exports saved text in list order with hard breaks, nested lists, links and no private attachment fields', () => {
  const saved = exportNote(note, note.id);
  const md = formatSelection([saved], 'markdown');
  const txt = formatSelection([saved], 'text');
  for (const file of [md, txt]) {
    expect(file).toContain('河口观察');
    expect(file).toContain('下次出发前看一遍');
    expect(file).toContain('3. 过桥');
    expect(file).toContain('   - 靠右');
    expect(file).toContain('图片 1 张');
    expect(file).not.toMatch(/private-portrait|自动生成|自动摘要|识别结果|内部组/);
  }
  expect(md).toContain('**带手电**  \n[路线图](<https://example.test/a(b)>)');
  expect(md).toContain('a=one&amp;b=two#section');
  expect(txt).toContain('带手电\n路线图（https://example.test/a(b)）');
  expect(txt).toContain(source);
  expect(txt).not.toContain('**');
});

it('prints a link-only source once, keeps an image-only entry and escapes authored Markdown and HTML', () => {
  const url = exportNote({ ...note, manual_title: '', document: createDocumentFromPlainText(source) }, note.id);
  const image = exportNote({ ...note, manual_title: '', original_url: undefined, document: createDocumentFromPlainText('') }, note.id);
  const authored = exportNote({
    ...note, manual_title: '## 标题', original_url: undefined,
    document: createDocumentFromPlainText('<img src=x>\n![追踪](https://example.test/pixel)\n括号 [ok](javascript:alert(0))'),
  }, note.id);
  for (const format of ['markdown', 'text'] as const) {
    const data = formatSelection([image, url], format);
    expect(data.match(/example\.test/g)).toHaveLength(1);
    expect(data.indexOf('图片 1 张')).toBeLessThan(data.indexOf('example.test'));
    expect(data).not.toContain('自动生成');
  }
  const md = formatSelection([authored], 'markdown');
  expect(md).toContain('&lt;img');
  expect(md).not.toMatch(/<img|!\[追踪\]|\]\(javascript:|\n## 标题/);
  expect(formatSelection([authored], 'text')).toContain('<img src=x>');
});

it('declines a wrong id, trash and unsupported content rather than exporting a stale preview', () => {
  expect(() => exportNote(note, 'another')).toThrow();
  expect(() => exportNote({ ...note, deleted_at: note.created_at }, note.id)).toThrow();
  const unknown = { ...note, document: { schema_version: 9 } } as unknown as Collection;
  expect(() => exportNote(unknown, note.id)).toThrow();
});
