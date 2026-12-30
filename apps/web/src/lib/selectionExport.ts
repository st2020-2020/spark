import type { Collection, DocumentRoot, SparkDocument, TextNode } from '../api/types';
import { inspectSparkDocumentSupport, isTextJustTheLink, isValidHttpUrl } from './document';
import { formatDateTime } from './format';

export type SelectionFormat = 'markdown' | 'text';

export class ExportContentError extends Error {}

// Keep only the authored fields. Never serialize a whole detail response, a
// generated title, an attachment location or the summary used for selection.
export function exportNote(note: Collection, expectedId: string) {
  if (note.id !== expectedId || note.deleted_at) throw new ExportContentError('收藏已不可用');
  const doc = inspectSparkDocumentSupport(note.document);
  if (!doc.supported || (note.original_url && !isValidHttpUrl(note.original_url))) {
    throw new ExportContentError('暂不支持这种内容');
  }
  return {
    title: note.manual_title,
    created: formatDateTime(note.created_at),
    document: doc.document,
    intent: note.intent,
    source: note.original_url,
    images: note.attachments.length,
  };
}

export type ExportNote = ReturnType<typeof exportNote>;

function escapeMarkdown(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\*_[\]`#|~=!+.()-]/g, '\\$&');
}

// Only addresses already accepted as HTTP(S) can become Markdown links.
// Angle delimiters protect parentheses. Literal delimiters cannot close a URL.
function destination(url: string) {
  return url.replace(/[<>\\\s]/gu, encodeURIComponent).replace(/&/g, '&amp;');
}

function inline(node: TextNode, markdown: boolean) {
  let text = markdown ? escapeMarkdown(node.text) : node.text;
  for (const mark of node.marks ?? []) {
    if (mark.type === 'link') {
      const { href } = mark.attrs;
      if (markdown) text = '[' + text + '](<' + destination(href) + '>)';
      else if (!isTextJustTheLink(node.text, href)) text += '（' + href + '）';
    } else if (markdown) {
      const edge = mark.type === 'bold' ? '**' : '==';
      text = edge + text + edge;
    }
  }
  return text;
}

function blocks(nodes: DocumentRoot['content'], markdown: boolean, nested = false): string {
  return nodes.map(node => {
    if (node.type === 'paragraph') {
      return (node.content ?? []).map(child =>
        child.type === 'text' ? inline(child, markdown) : markdown ? '  \n' : '\n',
      ).join('');
    }
    return node.content.map((item, i) => {
      const prefix = node.type === 'orderedList' ? String((node.attrs?.start ?? 1) + i) + '. ' : '- ';
      return prefix + blocks(item.content, markdown, true).replaceAll('\n', '\n' + ' '.repeat(prefix.length));
    }).join('\n');
  }).join(markdown && !nested ? '\n\n' : '\n');
}

function onlySource(doc: SparkDocument, source: string | undefined): boolean {
  const [first, ...rest] = doc.content.content;
  if (!source || rest.length || first?.type !== 'paragraph') return false;
  const content = first.content ?? [];
  return content.length === 1 && content[0].type === 'text'
    && isTextJustTheLink(content[0].text, source)
    && content[0].marks?.every(mark => mark.type === 'link' && mark.attrs.href === source) !== false;
}

export function formatSelection(notes: ExportNote[], format: SelectionFormat) {
  const md = format === 'markdown';
  const literal = (s: string) => md ? escapeMarkdown(s) : s;
  return notes.map((note, i) => {
    const title = note.title?.trim() || '收藏 ' + (i + 1);
    const sections = [
      (md ? '## ' : '') + literal(title),
      '收藏时间：' + note.created,
    ];
    if (!onlySource(note.document, note.source)) {
      const body = blocks(note.document.content.content, md);
      if (body.trim()) sections.push(body);
    }
    if (note.intent) sections.push('用途：' + literal(note.intent));
    if (note.source) sections.push('来源：' + (md ? '<' + destination(note.source) + '>' : note.source));
    if (note.images) sections.push('图片 ' + note.images + ' 张');
    return sections.join('\n\n');
  }).join('\n\n---\n\n') + '\n';
}
