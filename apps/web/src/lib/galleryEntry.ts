import type { CollectionSummary } from '../api/types';
import { isValidHttpUrl } from './document';
import { isAttributedProjectDecision } from './followUp';
import { projectToneClass } from './projectTone';

function pathLabel(part: string): string {
  try {
    // Decode individual segments only. Omit controls, bidi overrides and embedded URLs.
    const label = decodeURIComponent(part).replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '').trim();
    if (/[/?#\\]|https?:/i.test(label)) return '';
    if (/^\d{12,}$/.test(label)) return `…${label.slice(-6)}`;
    const chars = Array.from(label);
    return chars.length > 32 ? `${chars.slice(0, 20).join('')}…${chars.slice(-6).join('')}` : label;
  } catch {
    return '';
  }
}

function sourceOf(raw?: string) {
  if (!raw || !isValidHttpUrl(raw)) return;
  const url = new URL(raw);
  const domain = url.hostname.replace(/^www\./, '') || url.hostname;
  const parts = url.pathname.split('/').filter(Boolean);
  // Keep repository owners and names together. For deep articles keep the last slug, too.
  const labels = (parts.length > 3 ? [parts[0], parts[1], parts[parts.length - 1]] : parts)
    .map(pathLabel).filter(Boolean);
  return { domain, path: labels.join(' / '), hint: labels.length === 2 ? labels[1] : labels[0] };
}

/** A collection's first line, URL and excerpt can all contain the same link, even truncated. */
export function galleryEntry(item: CollectionSummary) {
  const source = sourceOf(item.original_url);
  const link = Boolean(item.original_url || item.content_types.includes('url'));
  const project = item.projects.find(p => isAttributedProjectDecision(p.decision));
  const kind = item.cover_attachment_id ? 'image' : link ? 'link' : 'note';
  const shortType = link ? '链接' : item.content_types.includes('image') ? '图片' : '短记';
  const domain = source?.domain;
  const path = source?.path ?? '';
  const clean = (text = '') => {
    if (!link) return text.trim();
    const withoutSource = item.original_url ? text.replaceAll(item.original_url, ' ') : text;
    return withoutSource.replace(/(?:https?:\/\/|www\.)[^\s<>「」“”]+/giu, ' ').replace(/[ \t]+/g, ' ').trim();
  };
  const display = clean(item.display_title);
  const hostTitle = domain && display.toLowerCase().replace(/^www\./, '') === domain;
  const preview = clean(item.link_preview?.source_title);
  const excerpt = clean(item.excerpt);
  const firstLine = excerpt.split('\n')[0];
  const heading = (!hostTitle && display) || preview || firstLine || path ||
    clean(item.link_preview?.site_name) || domain || (link ? '网页链接' : '未命名收藏');
  // Retain the name of a host-only collection for navigation and assistive technology.
  const label = display || heading;
  // A paragraph used as the title reads better with its first sentence set apart.
  const title = kind === 'note' && firstLine.startsWith(heading)
    ? heading.match(/^.{1,24}?[。！？!?]/u)?.[0] || heading
    : heading;
  const note = excerpt.startsWith(title) ? excerpt.slice(title.length).trim() : excerpt;
  const description = [note, clean(item.link_preview?.summary), preview]
    .find(text => text && !title.startsWith(text) && text !== domain && text !== path);
  const hint = title === path && source?.hint ? source.hint : title;
  const tone = projectToneClass(domain || project?.project_id || item.id);
  return {
    kind, domain, shortType, project, tone, title, label, description, hint: Array.from(hint).slice(0, 4).join(''),
    path: path !== title ? path : '',
  };
}

export type GalleryEntry = ReturnType<typeof galleryEntry>;
