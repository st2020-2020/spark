import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { Bookmark, Globe2, Inbox } from 'lucide-react';
import type { CollectionSummary, CollectionType } from '../api/types';
import { AttachmentImage } from '../components/AttachmentImage';
import { CollectionLink } from '../components/CollectionLink';
import { useApi } from '../context/ApiContext';
import { useAuth } from '../context/AuthContext';
import { galleryEntry, type GalleryEntry } from '../lib/galleryEntry';
import { dayStamp, formatClock } from '../lib/journal';
import { isMarked, useGalleryMarks } from '../lib/galleryMarks';
import { useMobileBackLayer } from '../lib/mobileBack';
import { prefersReducedMotion } from '../lib/motion';
import { projectToneClass } from '../lib/projectTone';

const filters = [ ['', '全部'], ['image', '图片'], ['text', '文字'], ['url', '链接'] ] as const;

function Cover({ id, title, small = false, count }: { id: string; title: string; small?: boolean; count?: number }) {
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

  return (
    <div className="gallery-cover" ref={container}>
      {visible && <AttachmentImage attachment={{
        id, filename: title, mime_type: 'image/png', size_bytes: 0, position: 0,
      }} />}
      {count && count > 1 ? (
        <span className="gallery-cover-count" aria-label={`共 ${count} 张图片`}>
          {small ? `${count} 图` : `1 / ${count}`}
        </span>
      ) : null}
    </div>
  );
}

function CardHeader({ item, entry, small = false }: {
  item: CollectionSummary; entry: GalleryEntry; small?: boolean;
}) {
  if (item.cover_attachment_id) {
    return <Cover id={item.cover_attachment_id} title={entry.label} small={small} count={item.attachment_count} />;
  }
  if (entry.kind === 'note') {
    return <div className="gallery-kicker"><span className="gallery-light" />{entry.shortType}</div>;
  }
  return (
    <div className="gallery-sky">
      <svg className="gallery-hills" viewBox="0 0 360 64" preserveAspectRatio="none" aria-hidden="true">
        <path d="M0 34Q42 20 105 34T233 32Q310 3 360 10V64H0Z" />
        <path d="M0 58Q71 29 151 43T273 41Q316 26 360 33V64H0Z" />
      </svg>
      <span className="gallery-source">
        <Globe2 size={14} strokeWidth={1.8} aria-hidden="true" />
        <bdi>{entry.domain && entry.domain !== entry.title ? entry.domain : entry.shortType}</bdi>
      </span>
      {entry.path && (!small || !entry.description) && <bdi className="gallery-path">{entry.path}</bdi>}
    </div>
  );
}

function CardMeta({ item, entry, small = false }: { item: CollectionSummary; entry: GalleryEntry; small?: boolean }) {
  const { project } = entry;
  const iso = item.created_at;
  const unread = !item.read_at;
  const hasSuggestion = Boolean(item.has_suggestion);
  const followUpCount = item.follow_up_count ?? 0;
  const stamp = dayStamp(iso);
  const day = stamp.relative || stamp.month + stamp.day + '日';
  const clock = formatClock(iso);
  const name = project && <span className={`gallery-project ${projectToneClass(project.project_id)}`}>
    <span>{project.name}</span>
  </span>;
  return (
    <div className="gallery-meta">
      {!project ? <span className="gallery-unfiled">待归类</span>
        : small ? name : <Link to={`/projects/${project.project_id}`}>{name}</Link>}
      {!small && hasSuggestion && <span className="gallery-meta-badge">待确认</span>}
      {!small && followUpCount > 0 && <span className="gallery-meta-badge">+{followUpCount} 续写</span>}
      <time dateTime={iso} aria-label={`${stamp.label} ${clock}`}>
        {small ? stamp.relative || `${new Date(iso).getMonth() + 1}.${stamp.day.padStart(2, '0')}` : `${day}  ${clock}`}
      </time>
      {unread && <span className="gallery-unread-dot" role="img" aria-label="未读" title="未读" />}
    </div>
  );
}

function Thumbnail({ item, grid, current, select }: {
  item: CollectionSummary; grid: boolean; current: boolean; select: (id: string) => void;
}) {
  const entry = galleryEntry(item);
  const marked = grid && isMarked(item);
  return (
    <div className={`gallery-thumb ${entry.tone}`} data-kind={entry.kind}>
      {grid ? (
        <>
          <CardHeader item={item} entry={entry} small />
          {marked && (
            <span className="gallery-thumb-marked" aria-label="已标记">
              <Bookmark size={12} strokeWidth={2} fill="currentColor" aria-hidden="true" />
            </span>
          )}
          <div className="gallery-copy">
            <span className="gallery-title">{entry.title}</span>
            {entry.kind !== 'image' && entry.description && <p className="gallery-description">{entry.description}</p>}
          </div>
          <CardMeta item={item} entry={entry} small />
        </>
      ) : item.cover_attachment_id ? (
        <Cover id={item.cover_attachment_id} title={entry.label} small />
      ) : (
        <div className="gallery-mini" aria-hidden="true">
          <span>{entry.domain?.split('.')[0].slice(0, 6) || entry.shortType}</span>
          <bdi>{entry.hint}</bdi>
        </div>
      )}
      <button type="button" className="gallery-pick" aria-label={`选择：${entry.label}`}
        aria-description={entry.label !== entry.title ? entry.title : undefined} aria-pressed={current}
        onClick={() => select(item.id)} />
    </div>
  );
}

function Feature({ item, previous, next, enterDir, select, onToggle, pending }: {
  item: CollectionSummary; previous?: CollectionSummary; next?: CollectionSummary;
  enterDir: 'none' | 'next' | 'prev';
  select: (id: string) => void; onToggle: () => void; pending: boolean;
}) {
  const location = useLocation();
  const drag = useRef<{ id: number; x: number; y: number; started: number } | null>(null);
  const suppressTap = useRef(false);
  const marked = isMarked(item);
  const entry = galleryEntry(item);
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
    <article className={`gallery-feature ${entry.tone}`} data-kind={entry.kind} data-dir={enterDir} aria-label={entry.label}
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
      <CardHeader item={item} entry={entry} />
      <div className="gallery-copy">
        <h1>
          <CollectionLink id={item.id} state={state} aria-label={`查看详情：${entry.label}`}>
            <span className="gallery-title">
              {entry.kind === 'note' && !entry.description && entry.title.length <= 32 ? <mark>{entry.title}</mark> : entry.title}
            </span>
          </CollectionLink>
        </h1>
        {entry.description && <p className="gallery-description">{entry.description}</p>}
      </div>
      <button className="gallery-mark" type="button" aria-pressed={marked} disabled={pending}
        aria-label={marked ? '取消标记' : '添加标记'} onClick={onToggle}>
        <Bookmark aria-hidden="true" size={22} strokeWidth={1.8} fill={marked ? 'currentColor' : 'none'} />
      </button>
      <CardMeta item={item} entry={entry} />
    </article>
  );
}

export function GalleryPage() {
  const api = useApi();
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const [enterDir, setEnterDir] = useState<'none' | 'next' | 'prev'>('none');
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
  const select = (id: string) => {
    const nextIndex = items.findIndex((item) => item.id === id);
    if (!grid && nextIndex !== -1 && nextIndex !== index) {
      setEnterDir(nextIndex > index ? 'next' : 'prev');
    } else {
      setEnterDir('none');
    }
    update({ item: id, grid: undefined });
  };
  useMobileBackLayer(grid, () => update({ grid: undefined }));
  const loading = marks.loading || (enabled && query.isPending);
  const failed = marks.error || (enabled && query.isError && !current);
  const end = String(items.length).padStart(grid ? 1 : 2, '0') + (hasNextPage ? '+' : '');
  return (
    <section className="gallery-page" aria-label={markedOnly ? '标记画廊' : '收藏画廊'}>
      <div className="gallery-filters" role="group" aria-label="收藏类型">
        {filters.map(([key, label]) => (
          <button type="button" key={key} aria-pressed={key === (type || '')}
            onClick={() => { setEnterDir('none'); update({ kind: key, item: undefined }); }}>{label}</button>
        ))}
        {current && <span className="gallery-count" aria-live="polite">
          {!grid && <><strong>{String(index + 1).padStart(2, '0')}</strong> / </>}{end}{grid && ' 条'}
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
          {type ? <button type="button" onClick={() => { setEnterDir('none'); update({ kind: undefined, item: undefined }); }}>查看全部</button>
            : markedOnly ? <Link to="/inbox">去收藏里添加标记</Link> : <p>点右下角的加号，收下第一条灵感。</p>}
        </div>
      ) : (
        <>
          {!grid && <Feature key={current.id} item={current} previous={items[index - 1]} next={items[index + 1]}
            enterDir={enterDir} select={select} onToggle={() => marks.toggle(current)} pending={marks.pending} />}
          <div className={grid ? 'gallery-grid' : 'gallery-strip'} role="group" aria-label={grid ? '网格浏览' : '切换收藏'}>
            {(grid ? items : items.slice(first, first + 5)).map((item) => (
              <Thumbnail key={item.id} item={item} grid={grid} current={item.id === current.id} select={select} />
            ))}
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
