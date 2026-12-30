import { MoreProjectChoices, useProjectChoices } from '../components/ProjectChoices';
import { contentTypeLabels } from '../lib/format';
import { startTransition, useEffect, useMemo, useRef, useState } from 'react';
import { useFlipList, useSegmentIndicator } from '../lib/motion';
import { layoutList } from '../lib/noteLayout';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { ListChecks, SlidersHorizontal, X } from 'lucide-react';
import { isAndroidWorkspace } from '../lib/androidWorkspace';
import { useReadingPane } from '../lib/readingPane';
import { SavedFilters } from '../components/SavedFilters';
import { WITHIN_OPTIONS } from '../lib/savedFilters';
import { collectionFilters } from '../lib/collectionFilters';
import { useAuth } from '../context/AuthContext';
import { useRecentSearches } from '../lib/recentSearches';
import { BulkActionBar } from '../components/BulkActionBar';
import { CollectionCard } from '../components/CollectionCard';
import { useBulkSelection } from '../lib/bulk';
import { PageHeader } from '../components/PageHeader';
import { EmptyState, ErrorBanner, LoadMore, LoadingState } from '../components/StateBlocks';
import { useApi } from '../context/ApiContext';

const DAY_MS = 24 * 60 * 60 * 1000;

function listKey(params: URLSearchParams, userId: string | undefined, createdFrom?: string, order?: string) {
  const q = params.get('q')?.trim() ?? '';
  const { tag_id, project_id, type, read } = collectionFilters(params);
  const sort = order ?? (params.get('sort') === 'recent' ? 'recent' : 'relevance');
  return ['collections', 'all', {
    q, tagId: tag_id ?? '', projectId: project_id ?? '', typeFilter: type ?? '', readFilter: read?.toString() ?? '',
    createdFrom, sort: q ? sort : undefined, userId,
  }];
}

export function CollectionsPage() {
  const api = useApi();
  const [searchParams, setSearchParams] = useSearchParams();

  const urlQ = searchParams.get('q') ?? '';
  const location = useLocation();
  const filters = collectionFilters(searchParams);
  const tagId = filters.tag_id ?? '', projectId = filters.project_id ?? '';
  const typeFilter = filters.type ?? '', readFilter = filters.read?.toString() ?? '';
  const sort = searchParams.get('sort') === 'recent' ? 'recent' : 'relevance';
  const { user } = useAuth();
  const client = useQueryClient();
  const reading = Boolean(useReadingPane()?.openId);
  const [windowRevision, setWindowRevision] = useState(0);
  const withinFilter = WITHIN_OPTIONS.some((o) => o.value === searchParams.get('within'))
    ? (searchParams.get('within') as string)
    : '';
  // Fixed when the filter is chosen, so paging through results keeps the same window.
  const createdFrom = useMemo(
    () => (withinFilter ? new Date(Date.now() - Number(withinFilter) * DAY_MS).toISOString() : undefined),
    [withinFilter, windowRevision],
  );
  const recent = useRecentSearches(user?.id ?? '');
  const shouldAutoFocusSearch = searchParams.get('focus') === 'search';

  const [inputQ, setInputQ] = useState(urlQ);
  // Read all request fields from the same navigation. Updating the query text
  // separately could first send the new keyword with the old project's filters.
  const debouncedQ = urlQ.trim();
  const [filtersOpen, setFiltersOpen] = useState(
    Boolean(projectId || typeFilter || readFilter || withinFilter),
  );
  const selection = useBulkSelection();

  useEffect(() => {
    setInputQ(urlQ);
  }, [urlQ]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const nextTrimmed = inputQ.trim();
      const currentUrlQ = (searchParams.get('q') ?? '').trim();
      if (nextTrimmed !== currentUrlQ) {
        const nextParams = new URLSearchParams(searchParams);
        if (nextTrimmed) nextParams.set('q', nextTrimmed);
        else nextParams.delete('q');
        setSearchParams(nextParams, { replace: true, state: location.state });
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [inputQ, searchParams, setSearchParams, location.state]);

  const projectsQuery = useProjectChoices();
  const sortButtons = useRef<HTMLDivElement>(null);
  useSegmentIndicator(sortButtons, debouncedQ ? sort : undefined);

  const queryKey = (order: string) => listKey(searchParams, user?.id, createdFrom, order);
  const listOrSearchQuery = useInfiniteQuery({
    queryKey: queryKey(sort),
    queryFn: async ({ pageParam, signal }) => {
      if (debouncedQ) {
        const res = await api.searchCollections(
          {
            q: debouncedQ,
            sort,
            ...filters,
            created_from: createdFrom,
            scope: 'active',
            cursor: pageParam,
            limit: 30,
          },
          signal,
        );
        return {
          items: res.items,
          next_cursor: res.next_cursor,
        };
      }
      const res = await api.listCollections(
        {
          ...filters,
          created_from: createdFrom,
          scope: 'active',
          cursor: pageParam,
          limit: 30,
        },
        signal,
      );
      return {
        items: res.items.map((collection) => ({ collection, snippets: [] })),
        next_cursor: res.next_cursor,
      };
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor,
  });

  const setFilterParam = (key: string, value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set(key, value);
    else next.delete(key);
    setSearchParams(next, { replace: true, state: next.has('tag_id') ? location.state : null });
  };

  function applySaved(next: URLSearchParams) {
    // A new relative window has its own query. A saved absolute scope may
    // have an old cursor in the cache, just like a manual sort change.
    if (!next.has('within')) {
      client.removeQueries({ queryKey: listKey(next, user?.id), exact: true, type: 'inactive' });
    }
    startTransition(() => {
      setInputQ(next.get('q') ?? '');
      setWindowRevision((v) => v + 1);
      setSearchParams(next, { replace: true, state: null });
      setFiltersOpen(false);
    });
  }

  // Capture visible input even if the address bar is still waiting for debounce.
  const visibleParams = new URLSearchParams(searchParams);
  visibleParams.set('q', inputQ.trim());

  const clearAllFilters = () => {
    setInputQ('');
    setSearchParams(new URLSearchParams(), { replace: true });
  };

  const projects = projectsQuery.data?.pages.flatMap(page => page.items) ?? [];
  const activeProjectName = projects.find((p) => p.id === projectId)?.name;
  const hasFilters = Boolean(debouncedQ || tagId || projectId || typeFilter || readFilter || withinFilter);
  const hits = listOrSearchQuery.data?.pages.flatMap((p) => p.items) ?? [];
  const layouts = debouncedQ
    ? undefined
    : layoutList(hits.map((hit) => hit.collection), listOrSearchQuery.hasNextPage);
  const listRef = useRef<HTMLDivElement | null>(null);
  useFlipList(listRef, hits.map((hit) => hit.collection.id).join('|'));

  return (
    <div className={isAndroidWorkspace ? undefined : "qy-collections"}>
      <PageHeader
        title="全部收藏"
        showSearch
        searchAlwaysVisible
        searchValue={inputQ}
        onSearchChange={setInputQ}
        onSearchSubmit={(trimmed) => {
          setFilterParam('q', trimmed);
          recent.remember(trimmed);
        }}
        onSearchClear={() => {
          setInputQ('');
          setFilterParam('q', '');
        }}
        searchPlaceholder="搜索文字或网址…"
        autoFocusSearch={shouldAutoFocusSearch}
        actions={
          <div className="sp-row">
            <button
              type="button"
              className="sp-btn--quiet"
              aria-pressed={selection.active}
              disabled={hits.length === 0}
              onClick={selection.active ? selection.stop : selection.start}
            >
              <ListChecks size={16} strokeWidth={2} aria-hidden="true" />
              <span>选择</span>
            </button>
            <button
              type="button"
              className="sp-btn--quiet"
              aria-expanded={filtersOpen}
              aria-pressed={Boolean(projectId || typeFilter || readFilter || withinFilter)}
              onClick={() => setFiltersOpen((v) => !v)}
            >
              <SlidersHorizontal size={16} strokeWidth={2} aria-hidden="true" />
              <span>筛选</span>
            </button>
          </div>
        }
      />

      {!isAndroidWorkspace && user && !selection.active && !reading && (
        <SavedFilters key={user.id} userId={user.id} params={visibleParams} projects={projects} onApply={applySaved} />
      )}

      {filtersOpen && (
        <div className="sp-filter-panel">
          <select
            aria-label="按项目筛选"
            className="sp-select sp-select--compact"
            value={projectId}
            onChange={(e) => setFilterParam('project_id', e.target.value)}
          >
            <option value="">全部项目</option>
            {projectId && !activeProjectName && <option value={projectId}>已选项目</option>}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <MoreProjectChoices query={projectsQuery} />

          <select
            aria-label="按类型筛选"
            className="sp-select sp-select--compact"
            value={typeFilter}
            onChange={(e) => setFilterParam('type', e.target.value)}
          >
            <option value="">全部类型</option>
            {Object.entries(contentTypeLabels).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>

          <select
            aria-label="按阅读状态筛选"
            className="sp-select sp-select--compact"
            value={readFilter}
            onChange={(e) => setFilterParam('read', e.target.value)}
          >
            <option value="">全部阅读状态</option>
            <option value="false">未读</option>
            <option value="true">已读</option>
          </select>

          <div className="sp-filter-tabs" role="group" aria-label="按保存时间筛选">
            <button
              type="button"
              className={`sp-filter-tab ${withinFilter === '' ? 'active' : ''}`}
              aria-pressed={withinFilter === ''}
              onClick={() => setFilterParam('within', '')}
            >
              全部时间
            </button>
            {WITHIN_OPTIONS.map((o) => (
              <button
                key={o.value}
                type="button"
                className={`sp-filter-tab ${withinFilter === o.value ? 'active' : ''}`}
                aria-pressed={withinFilter === o.value}
                onClick={() => setFilterParam('within', withinFilter === o.value ? '' : o.value)}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {!inputQ && recent.items.length > 0 && (
        <div className="sp-recent-searches" role="group" aria-label="最近搜索">
          <span className="sp-recent-searches-label">最近搜索</span>
          {recent.items.map((q) => (
            <button
              key={q}
              type="button"
              className="sp-tag sp-tag--quiet"
              onClick={() => {
                setInputQ(q);
                setFilterParam('q', q);
              }}
            >
              {q}
            </button>
          ))}
          <button type="button" className="sp-btn--quiet sp-btn--sm" onClick={recent.clear}>
            清除
          </button>
        </div>
      )}

      {(tagId || projectId || typeFilter || readFilter || withinFilter) && (
        <div className="sp-active-filters">
          {tagId && <button className="sp-tag" aria-label="清除标签筛选" onClick={() => setFilterParam('tag_id', '')}>
            #{location.state?.tagName ?? hits.flatMap(h => h.collection.tags).find(t => t.tag_id === tagId)?.path ?? '已选标签'} ×
          </button>}
          {projectId && (
            <span className="sp-pill sp-pill--green">
              <span>项目：{activeProjectName ?? '已选项目'}</span>
              <button
                type="button"
                className="sp-chip-remove"
                aria-label="清除项目筛选"
                onClick={() => setFilterParam('project_id', '')}
              >
                <X size={12} strokeWidth={2.4} aria-hidden="true" />
              </button>
            </span>
          )}
          {typeFilter && (
            <span className="sp-pill sp-pill--green">
              <span>类型：{contentTypeLabels[typeFilter] ?? typeFilter}</span>
              <button
                type="button"
                className="sp-chip-remove"
                aria-label="清除类型筛选"
                onClick={() => setFilterParam('type', '')}
              >
                <X size={12} strokeWidth={2.4} aria-hidden="true" />
              </button>
            </span>
          )}
          {readFilter && (
            <span className="sp-pill sp-pill--green">
              <span>{readFilter === 'false' ? '未读' : '已读'}</span>
              <button
                type="button"
                className="sp-chip-remove"
                aria-label="清除阅读状态筛选"
                onClick={() => setFilterParam('read', '')}
              >
                <X size={12} strokeWidth={2.4} aria-hidden="true" />
              </button>
            </span>
          )}
          {withinFilter && (
            <span className="sp-pill sp-pill--green">
              <span>{WITHIN_OPTIONS.find((o) => o.value === withinFilter)?.label}</span>
              <button
                type="button"
                className="sp-chip-remove"
                aria-label="清除时间筛选"
                onClick={() => setFilterParam('within', '')}
              >
                <X size={12} strokeWidth={2.4} aria-hidden="true" />
              </button>
            </span>
          )}
          <button type="button" className="sp-btn--quiet sp-btn--sm" onClick={clearAllFilters}>
            全部清除
          </button>
        </div>
      )}

      {debouncedQ && <div className="sp-search-summary-row">
        {/* No count on an empty result: the empty state below already says nothing matched. */}
        <div className="sp-result-summary" role="status">
          {!listOrSearchQuery.isLoading && !listOrSearchQuery.isError && hits.length > 0 && (listOrSearchQuery.hasNextPage
            ? `搜索「${debouncedQ}」结果：${hits.length} 条以上`
            : `搜索「${debouncedQ}」结果：共 ${hits.length} 条`)}
        </div>
        <div className="sp-filter-tabs" role="group" aria-label="搜索结果排序" ref={sortButtons}>
          {(['relevance', 'recent'] as const).map(order => (
            <button key={order} type="button" className={`sp-filter-tab ${order === sort ? 'active' : ''}`}
              aria-pressed={order === sort} onClick={() => {
                if (order === sort) return;
                client.removeQueries({ queryKey: queryKey(order), exact: true, type: 'inactive' });
                setFilterParam('sort', order === 'recent' ? order : '');
              }}>
              {order === 'recent' ? '最近收藏' : '按相关性'}
            </button>
          ))}
        </div>
      </div>}

      {listOrSearchQuery.isLoading && <LoadingState message="正在检索收藏…" />}
      {listOrSearchQuery.isError && (
        <ErrorBanner
          error={listOrSearchQuery.error}
          onRetry={() => void listOrSearchQuery.refetch()}
        />
      )}

      {!listOrSearchQuery.isLoading && !listOrSearchQuery.isError && hits.length === 0 && (
        <EmptyState
          art={hasFilters ? 'search' : 'jar'}
          title={hasFilters ? '没有找到相关收藏' : '还没有任何收藏'}
          description={
            hasFilters
              ? '换一个关键词试试，或清除筛选条件后查看。'
              : '去收件箱记下你的第一条资料。'
          }
          action={
            hasFilters ? (
              <button type="button" className="sp-btn sp-btn--primary" onClick={clearAllFilters}>
                清除筛选
              </button>
            ) : (
              <Link to="/inbox" className="sp-btn sp-btn--primary">
                去收件箱
              </Link>
            )
          }
        />
      )}

      {/* Opening a result is the clearest sign a search was worth keeping. */}
      <div
        className="sp-note-list"
        ref={listRef}
        onClickCapture={() => {
          if (debouncedQ && !selection.active) recent.remember(debouncedQ);
        }}
      >
        {hits.map((hit) => (
          <CollectionCard
            key={hit.collection.id}
            collection={hit.collection}
            snippets={hit.snippets}
            searchQuery={debouncedQ}
            layout={layouts?.get(hit.collection.id)}
            selection={
              selection.active
                ? {
                    selected: selection.selectedIds.has(hit.collection.id),
                    onToggle: () => selection.toggle(hit.collection.id),
                  }
                : undefined
            }
          />
        ))}
      </div>

      {selection.active && (
        <BulkActionBar selection={selection} items={hits.map((hit) => hit.collection)} />
      )}

      <LoadMore
        hasNextPage={listOrSearchQuery.hasNextPage}
        isFetching={listOrSearchQuery.isFetchingNextPage}
        isError={listOrSearchQuery.isFetchNextPageError}
        onLoad={() => void listOrSearchQuery.fetchNextPage()}
      />
    </div>
  );
}
