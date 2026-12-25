import { ArrowUpRight } from 'lucide-react';
import type { LinkPreview } from '../api/types';
import { isValidHttpUrl } from '../lib/document';
import { SiteSeal } from './JournalArt';
import { formatShortUrl } from './LinkPreviewCard';

/** A note's web page as one line with its seal; the bare address stands in until its title is known. */
export function LinkStrip({ url, preview, summary = false }: {
  url: string;
  preview?: Pick<LinkPreview, 'status' | 'source_title' | 'site_name' | 'summary'> | null;
  /** Show the page's summary: worth the line only when the note has no words of its own. */
  summary?: boolean;
}) {
  if (!isValidHttpUrl(url)) return null;
  const domain = new URL(url).hostname.replace(/^www\./, '');
  const site = preview?.site_name?.trim();
  const title = preview?.source_title?.trim();
  const pending = preview?.status === 'queued' || preview?.status === 'running';
  const about = summary ? preview?.summary?.trim() : '';
  const path = formatShortUrl(url).slice(domain.length);
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" title={url} className="qy-link">
      <SiteSeal url={url} site={site} />
      <span className="qy-link-text">
        <span className={`qy-link-title${title ? '' : ' qy-link-title--address'}`}>{title || domain}</span>
        <span className="qy-link-meta">
          <span className="qy-link-site">{pending ? '正在获取网页信息' : title ? site || domain : path}</span>
          {about && <span className="qy-link-summary">{about}</span>}
        </span>
      </span>
      <ArrowUpRight size={16} strokeWidth={2} className="qy-link-out" aria-hidden="true" />
    </a>
  );
}
