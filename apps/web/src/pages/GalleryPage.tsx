import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { AlignLeft, Bookmark, Folder, Image as ImageIcon, Inbox, Link2 } from 'lucide-react';
import type { CollectionSummary, CollectionType } from '../api/types';
import { AttachmentImage } from '../components/AttachmentImage';
import { CollectionLink } from '../components/CollectionLink';
import { useApi } from '../context/ApiContext';
import { useAuth } from '../context/AuthContext';
import { dayStamp, formatClock } from '../lib/journal';
import { isMarked, useGalleryMarks } from '../lib/galleryMarks';
import { useMobileBackLayer } from '../lib/mobileBack';
import { prefersReducedMotion } from '../lib/motion';

const filters = [ ['', '全部'], ['image', '图片'], ['text', '文字'], ['url', '链接'] ] as const;

function Cover({ item, small = false }: { item: CollectionSummary; small?: boolean }) {
  const container = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(!small || typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (visible || !container.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setVisible(true);
    }, { rootMargin: '120px' });
    observer.observe(container.current);
    return () => observer.disconnect();
  }, [visible]);
  const Icon = item.content_types.includes('url') ? Link2 : item.content_types.includes('image') ? ImageIcon : AlignLeft;
  return (
    <div className="gallery-cover" ref={container}>
      {item.cover_attachment_id && visible ? (
        <AttachmentImage attachment={{ id: item.cover_attachment_id, filename: item.display_title || '图片附件',
          mime_type: 'image/png', size_bytes: 0, position: 0 }} />
      ) : (
        <div className="gallery-paper">
          <Icon aria-hidden="true" size={small ? 24 : 32} strokeWidth={1.7} />
          {!small && <p>{item.excerpt || item.original_url || item.display_title}</p>}
        </div>
      )}
    </div>
  );
}

function createdAt(iso: string) {
  const stamp = dayStamp(iso);
  return `${stamp.relative || stamp.month + stamp.day + '日'} ${formatClock(iso)}`;
}

function Feature({ item, previous, next, select, onToggle, pending }: {
  item: CollectionSummary; previous?: CollectionSummary; next?: CollectionSummary;
  select: (id: string) => void; onToggle: () => void; pending: boolean;
}) {
  const location = useLocation();
  const drag = useRef<{ id: number; x: number; y: number; started: number } | null>(null);
  const suppressTap = useRef(false);
  const marked = isMarked(item);
  const project = item.projects.find((p) => ['manual', 'confirmed', 'auto'].includes(p.decision));
  const title = item.display_title || item.original_url || item.excerpt || '未命名收藏';
  const description = item.cover_attachment_id ? item.excerpt : item.original_url;
  const state = { from: location.pathname + location.search };

  function move(event: PointerEvent<HTMLElement>) {
    const start = drag.current;
    if (!start || event.pointerId !== start.id) return;
    const dx = event.clientX - start.x;
    if (Math.abs(dx) <= 6 || Math.abs(dx) < Math.abs(event.clientY - start.y)) return;
    suppressTap.current = true;
    const target = event.currentTarget;
    target.setPointerCapture?.(event.pointerId);
    target.classList.add('is-dragging');
    const resistance = (dx < 0 ? next : previous) ? 1 : 0.26;
    if (!prefersReducedMotion()) target.style.setProperty('--offset', `${Math.tanh(dx / 190) * 115 * resistance}px`);
  }

  function finish(event: PointerEvent<HTMLElement>) {
    const start = drag.current;
    if (!start || start.id !== event.pointerId) return;
    drag.current = null;
    event.currentTarget.classList.remove('is-dragging');
    event.currentTarget.style.removeProperty('--offset');
    if (event.type !== 'pointerup' || !suppressTap.current) return;
    const dx = event.clientX - start.x;
    const target = dx < 0 ? next : previous;
    if (target && Math.abs(dx) > (event.timeStamp - start.started < 260 ? 26 : 56)) select(target.id);
  }

  return (
    <article className="gallery-feature" aria-label={title}
      onDragStart={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        if (event.button !== 0 || event.isPrimary === false) return;
        suppressTap.current = false;
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, started: event.timeStamp };
      }}
      onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={(event) => { if (event.target === event.currentTarget) finish(event); }}
      onClickCapture={(event) => {
        if (suppressTap.current && event.detail !== 0) {
          event.preventDefault();
          event.stopPropagation();
        }
        suppressTap.current = false;
      }}>
      <Cover item={item} />
      <h1><CollectionLink id={item.id} state={state} aria-label={`查看详情：${title}`}>{title}</CollectionLink></h1>
      <button className="gallery-mark" type="button" aria-pressed={marked} disabled={pending}
        aria-label={marked ? '取消标记' : '添加标记'} onClick={onToggle}>
        <Bookmark aria-hidden="true" fill={marked ? 'currentColor' : 'none'} />
      </button>
      {description && title !== description && <p className="gallery-description">{description}</p>}
      <div className="gallery-meta">
        {project && <><Link to={`/projects/${project.project_id}`}><Folder size={15} aria-hidden="true" />
          <span>{project.name}</span></Link><span aria-hidden="true">·</span></>}
        <time dateTime={item.created_at}>{createdAt(item.created_at)}</time>
      </div>
    </article>
  );
}

export function GalleryPage() {
  const api = useApi();
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const markedOnly = params.get('view') === 'marked';
  const grid = params.has('grid');
  const type: CollectionType | undefined = filters.find(([key]) => key === params.get('kind'))?.[0] || undefined;
  const marks = useGalleryMarks(markedOnly);
  const enabled = !markedOnly || Boolean(marks.tagId);
  const query = useInfiniteQuery({
    queryKey: ['collections', 'gallery', user?.id, { type, tagId: marks.tagId, markedOnly }],
    queryFn: ({ pageParam, signal }) => api.listCollections({
      scope: 'active', type, tag_id: marks.tagId, limit: 30, cursor: pageParam,
    }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next_cursor,
    enabled,
  });
  const items = enabled ? query.data?.pages.flatMap((page) => page.items) ?? [] : [];
  const index = Math.max(0, items.findIndex((item) => item.id === params.get('item')));
  const current = items[index];
  const first = Math.max(0, Math.min(index - 2, items.length - 5));
  const { fetchNextPage, hasNextPage, isFetching, isFetchNextPageError } = query;
  useEffect(() => {
    if (enabled && !grid && hasNextPage && !isFetching && !isFetchNextPageError && index >= items.length - 3) {
      void fetchNextPage();
    }
  }, [enabled, grid, hasNextPage, isFetching, isFetchNextPageError, index, items.length, fetchNextPage]);

  function update(changes: Record<string, string | undefined>) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value); else next.delete(key);
    }
    setParams(next, { replace: true });
  }
  const select = (id: string) => update({ item: id, grid: undefined });
  useMobileBackLayer(grid, () => update({ grid: undefined }));
  const loading = marks.loading || (enabled && query.isPending);
  const failed = marks.error || (enabled && query.isError && !current);
  const end = items.length + (hasNextPage ? '+' : '');
  return (
    <section className="gallery-page" aria-label={markedOnly ? '标记画廊' : '收藏画廊'}>
      <div className="gallery-filters" role="group" aria-label="收藏类型">
        {filters.map(([key, label]) => (
          <button type="button" key={key} aria-pressed={key === (type || '')}
            onClick={() => update({ kind: key, item: undefined })}>{label}</button>
        ))}
        {current && <span className="gallery-count" aria-live="polite">
          {!grid && <><strong>{index + 1}</strong> / </>}{end}{grid && ' 条'}
        </span>}
      </div>
      {failed ? (
        <div className="gallery-empty" role="alert">暂时无法加载收藏
          <button type="button" onClick={() => marks.error ? marks.retry() : void query.refetch()}>重新加载</button>
        </div>
      ) : loading ? <div className="gallery-empty" role="status">正在加载收藏…</div> : !current ? (
        <div className="gallery-empty" role="status">
          {markedOnly ? <Bookmark size={38} aria-hidden="true" /> : <Inbox size={38} aria-hidden="true" />}
          <h1>{type ? '暂无这类收藏' : markedOnly ? '还没有标记' : '还没有收藏'}</h1>
          {type ? <button type="button" onClick={() => update({ kind: undefined, item: undefined })}>查看全部</button>
            : markedOnly ? <Link to="/inbox">去收藏里添加标记</Link> : <p>点右下角的加号，收下第一条灵感。</p>}
        </div>
      ) : (
        <>
          {!grid && <Feature key={current.id} item={current} previous={items[index - 1]} next={items[index + 1]}
            select={select} onToggle={() => marks.toggle(current)} pending={marks.pending} />}
          <div className={grid ? 'gallery-grid' : 'gallery-strip'} role="group" aria-label={grid ? '网格浏览' : '切换收藏'}>
            {(grid ? items : items.slice(first, first + 5)).map((item) => {
              const title = item.display_title || item.original_url || item.excerpt || '未命名收藏';
              return <div key={item.id} className="gallery-thumb">
                <Cover item={item} small />
                <button type="button" aria-label={`选择：${title}`} aria-pressed={item.id === current.id}
                  onClick={() => select(item.id)}>{grid && <span>{title}</span>}</button>
              </div>;
            })}
          </div>
          {hasNextPage && (grid || index === items.length - 1) && (
            <button type="button" className="gallery-more" disabled={isFetching} onClick={() => void fetchNextPage()}>
              {isFetchNextPageError ? '加载失败，点击重试' : isFetching ? '正在加载…' : '加载更多'}
            </button>
          )}
        </>
      )}
    </section>
  );
}