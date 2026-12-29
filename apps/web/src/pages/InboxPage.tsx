import { contentTypeLabels } from '../lib/format';
import { useMemo, useRef, useState } from 'react';
import { useFlipList, useSegmentIndicator } from '../lib/motion';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowRight, ListChecks, SlidersHorizontal, Sparkles, X } from 'lucide-react';
import type { CollectionType } from '../api/types';
import { BulkActionBar } from '../components/BulkActionBar';
import { CollectionCard } from '../components/CollectionCard';
import { useBulkSelection } from '../lib/bulk';
import { Resurface } from '../components/Resurface';
import { useAuth } from '../context/AuthContext';
import { useActivity, useLocalCalendar, validDate } from '../lib/revisit';
import { useCollectionCounts } from '../lib/counts';
import { CollectionComposer } from '../components/CollectionComposer';
import { PageHeader } from '../components/PageHeader';
import { PendingSuggestionsBanner } from '../components/PendingSuggestionsBanner';
import { EmptyState, ErrorBanner, LoadMore, LoadingState } from '../components/StateBlocks';
import { ActivityCalendar } from '../components/ActivityCalendar';
import { BirdMark, MeadowScene } from '../components/JournalArt';
import { NoteGallery, ViewSwitch } from '../components/NoteGallery';
import { useApi } from '../context/ApiContext';
import { useOrganizationEvents } from '../context/OrganizationEventsContext';
import { isAndroidWorkspace } from '../lib/androidWorkspace';
import { greeting, groupByDay, todayLine } from '../lib/journal';
import { useListView } from '../lib/listView';
import { dayScenery, layoutDay, layoutList } from '../lib/noteLayout';
import { useReadingPane, useWideReading } from '../lib/readingPane';

export function InboxPage() {
  const api = useApi();
  const [searchParams, setSearchParams] = useSearchParams();
  const [showSecondaryFilter, setShowSecondaryFilter] = useState(
    Boolean(searchParams.get('type')),
  );

  const unreadOnly = searchParams.get('read') === 'false';
  const typeFilter = (searchParams.get('type') as CollectionType | null) ?? undefined;
  const shouldFocusComposer = searchParams.get('focus') === 'composer';
  const selection = useBulkSelection();

  const { user } = useAuth();
  const { pendingSuggestionsCount } = useOrganizationEvents();
  const { today, tz } = useLocalCalendar();
  const requestedDate = searchParams.get('date');
  const date = validDate(requestedDate) ? requestedDate : null;
  const dateLabel = date ? new Intl.DateTimeFormat('zh-CN', {
    year: date.slice(0, 4) === today.slice(0, 4) ? undefined : 'numeric',
    month: 'long', day: 'numeric', timeZone: 'UTC',
  }).format(new Date(date + 'T00:00:00Z')) : '';
  const activity = useActivity((date ?? today).slice(0, 7), tz, !!date);
  const thisMonth = useActivity(today.slice(0, 7), tz, !isAndroidWorkspace);
  const [view, setView] = useListView();
  const wide = useWideReading();
  const reading = Boolean(useReadingPane()?.openId);
  const day = activity.data?.days.find(d => d.date === date);
  const hasInterval = !!day && Date.parse(day.created_from) < Date.parse(day.created_to);

  const collectionsQuery = useInfiniteQuery({
    queryKey: ['collections', 'inbox', user?.id, { unreadOnly, typeFilter, date, from: day?.created_from, to: day?.created_to }],
    enabled: !date || hasInterval,
    queryFn: ({ pageParam, signal }) =>
      api.listCollections(
        {
          scope: 'active',
          created_from: day?.created_from,
          created_to: day?.created_to,
          read: unreadOnly ? false : undefined,
          type: typeFilter,
          cursor: pageParam,
          limit: 30,
        },
        signal,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.next_cursor,
  });

  const items = collectionsQuery.data?.pages.flatMap((p) => p.items) ?? [];
  // A dedicated triage pass only pays off once a few notes are waiting; for one or two,
  // the card itself is the quicker place to file them. The number is the same one the
  // navigation shows, so it does not depend on how much of the inbox has loaded.
  const unclassifiedCount = useCollectionCounts().data?.unclassified ?? 0;
  const dayGroups = useMemo(() => groupByDay(items, (c) => c.created_at), [items]);
  const filtersActive = Boolean(unreadOnly || typeFilter || date);
  // Filters only help once there is something to filter; an empty inbox shows just the jar.
  const showFilterBar = filtersActive || items.length > 0;
  // Beside an open note the list is a plain column to pick from.
  const gallery = !isAndroidWorkspace && view === 'gallery' && !reading;
  const compact = !isAndroidWorkspace && view === 'compact';
  const hasMore = collectionsQuery.hasNextPage;
  const layouts = useMemo(() => {
    if (compact) return;
    if (gallery) return layoutList(items, hasMore);
    return new Map(dayGroups.flatMap((group, i) =>
      [...layoutDay(group.items, hasMore && i === dayGroups.length - 1)]));
  }, [items, dayGroups, gallery, compact, hasMore]);
  // Totals come from the server: what has loaded so far would undercount the last day.
  const countOf = (day: string) =>
    filtersActive ? undefined : thisMonth.data?.days.find((d) => d.date === day)?.count;
  // Shares the filter row rather than taking a line of its own above the notes.
  const showTriageHint =
    !collectionsQuery.isLoading &&
    !collectionsQuery.isError &&
    unclassifiedCount >= 3 &&
    pendingSuggestionsCount === 0;
  const journalRef = useRef<HTMLDivElement | null>(null);
  const filterTabsRef = useRef<HTMLDivElement | null>(null);
  useFlipList(journalRef, items.map((c) => c.id).join('|'));
  useSegmentIndicator(filterTabsRef, `${unreadOnly}:${showFilterBar}`);
  const headerLine = `${greeting()}，${todayLine()}`;

  const updateFilter = (next: { unreadOnly?: boolean; type?: CollectionType | ''; clearDate?: boolean }) => {
    const params = new URLSearchParams(searchParams);
    params.delete('focus');
    if (next.clearDate) params.delete('date');
    if (next.unreadOnly !== undefined) {
      if (next.unreadOnly) params.set('read', 'false');
      else params.delete('read');
    }
    if (next.type !== undefined) {
      if (next.type) params.set('type', next.type);
      else params.delete('type');
    }
    setSearchParams(params, { replace: true });
  };

  const asideOpen = !isAndroidWorkspace && wide && !reading;
  const renderCard = (col: (typeof items)[number], timeStyle: 'clock' | 'relative') => (
    <CollectionCard
      view={compact ? 'compact' : gallery ? 'gallery' : 'timeline'}
      key={col.id}
      collection={col}
      timeStyle={timeStyle}
      layout={layouts?.get(col.id)}
      selection={
        selection.active
          ? { selected: selection.selectedIds.has(col.id), onToggle: () => selection.toggle(col.id) }
          : undefined
      }
    />
  );
  const filters = (
    <>
        {showFilterBar && (
        <div className="sp-filter-bar">
          <div className="sp-filter-tabs" aria-label="收件箱筛选" ref={filterTabsRef}>
            <button
              type="button"
              className={`sp-filter-tab ${!unreadOnly ? 'active' : ''}`}
              aria-pressed={!unreadOnly}
              onClick={() => updateFilter({ unreadOnly: false })}
            >
              全部
            </button>
            <button
              type="button"
              className={`sp-filter-tab ${unreadOnly ? 'active' : ''}`}
              aria-pressed={unreadOnly}
              onClick={() => updateFilter({ unreadOnly: true })}
            >
              未读
            </button>
          </div>
          {showTriageHint && !asideOpen && (
            <Link
              to="/unclassified/triage"
              className="sp-triage-hint"
              aria-label={`${unclassifiedCount} 条还没归入项目，去整理`}
              title="逐条归入项目"
            >
              <Sparkles size={14} strokeWidth={2} aria-hidden="true" />
              <span>{unclassifiedCount} 条待归类</span>
              <ArrowRight size={14} strokeWidth={2} aria-hidden="true" />
            </Link>
          )}
          <button
            type="button"
            className="sp-btn--quiet sp-btn--icon sp-note-footer-action"
            aria-label="选择多条"
            aria-pressed={selection.active}
            data-tooltip="选择多条"
            disabled={items.length === 0}
            onClick={selection.active ? selection.stop : selection.start}
          >
            <ListChecks size={16} strokeWidth={2} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="sp-btn--quiet sp-btn--icon"
            aria-label="展开类型筛选"
            aria-expanded={showSecondaryFilter}
            onClick={() => setShowSecondaryFilter((v) => !v)}
          >
            <SlidersHorizontal size={16} strokeWidth={2} aria-hidden="true" />
          </button>
          {!isAndroidWorkspace && items.length > 0 && !reading && <ViewSwitch view={view} onChange={setView} />}
        </div>
        )}

        {showFilterBar && showSecondaryFilter && (
          <div className="sp-filter-panel">
            <label htmlFor="inbox-type-filter" className="sp-filter-panel-label">
              内容类型
            </label>
            <select
              id="inbox-type-filter"
              className="sp-select sp-select--compact"
              value={typeFilter ?? ''}
              onChange={(e) => updateFilter({ type: e.target.value as CollectionType | '' })}
            >
              <option value="">全部</option>
              {Object.entries(contentTypeLabels).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
            {typeFilter && (
              <button
                type="button"
                className="sp-btn--quiet sp-btn--sm"
                onClick={() => updateFilter({ type: '' })}
              >
                清除
              </button>
            )}
          </div>
        )}
    </>
  );
  const listState = (
    <>
        {date && activity.isError && <ErrorBanner error={activity.error} onRetry={() => void activity.refetch()} />}
        {(collectionsQuery.isLoading || (!!date && activity.isPending)) && <LoadingState message="正在加载收件箱…" />}
        {collectionsQuery.isError && (
          <ErrorBanner
            error={collectionsQuery.error}
            onRetry={() => void collectionsQuery.refetch()}
          />
        )}
        {!collectionsQuery.isLoading &&
          !collectionsQuery.isError &&
          (!date || activity.isSuccess) && items.length === 0 &&
          (date || unreadOnly || typeFilter ? (
            <EmptyState
              title={date ? '这一天没有符合条件的收藏' : '当前筛选下没有收藏'}
              description="可以切换回全部，或先在上方记下新的内容。"
              action={
                <button
                  type="button"
                  className="sp-btn"
                  onClick={() => updateFilter({ unreadOnly: false, type: '', clearDate: true })}
                >
                  清除筛选
                </button>
              }
            />
          ) : (
            <div className="sp-inbox-empty">
              <MeadowScene className="sp-inbox-empty-art" />
              <p className="sp-inbox-empty-title">保存的内容会出现在这里。</p>
              <p className="sp-inbox-empty-hint">先记下来，项目可以稍后再选。</p>
            </div>
          ))}
    </>
  );
  const listEnd = (
    <>
        {selection.active && <BulkActionBar selection={selection} items={items} />}

        <LoadMore
          hasNextPage={collectionsQuery.hasNextPage}
          isFetching={collectionsQuery.isFetchingNextPage}
          isError={collectionsQuery.isFetchNextPageError}
          onLoad={() => void collectionsQuery.fetchNextPage()}
        />
    </>
  );

  if (!isAndroidWorkspace) {
    const [, month, dayOfMonth] = (date ?? today).split('-').map(Number);
    const weekdayName = `星期${'日一二三四五六'[new Date(`${date ?? today}T00:00:00Z`).getUTCDay()]}`;
    const shownCount = countOf(date ?? today);
    return (
      <div className="qy-inbox">
        <header className="qy-cover">
          <div>
            <h1 className="sp-sr-only">收件箱</h1>
            <p className="qy-cover-date">
              {date ? dateLabel : `${month}月${dayOfMonth}日`}
              {date && (
                <button type="button" className="sp-btn sp-btn--sm sp-date-chip" aria-label={`清除日期筛选，${dateLabel}`}
                  onClick={() => updateFilter({ clearDate: true })}>
                  <span>看全部</span>
                  <X size={13} strokeWidth={2.2} aria-hidden="true" />
                </button>
              )}
            </p>
            <p className="qy-cover-line">
              {weekdayName}，{date ? '翻到这一天' : shownCount ? `今天收下了 ${shownCount} 条` : greeting()}
            </p>
          </div>
          <BirdMark />
        </header>

        <div className="qy-spread">
          <div className="qy-page">
            <CollectionComposer autoFocus={shouldFocusComposer} />
            {!date && !asideOpen && <Resurface key={user?.id} />}
            <PendingSuggestionsBanner />
            {filters}
            {listState}
            {gallery ? (
              <NoteGallery>
                {items.map((col) => <div key={col.id} className="qy-tile">{renderCard(col, 'relative')}</div>)}
              </NoteGallery>
            ) : (
              <div className="sp-journal" ref={journalRef} data-compact={compact || undefined}>
                {dayGroups.map((group, index) => {
                  const { stamp } = group;
                  const first = new Date(group.items[0].created_at);
                  const isoDay = `${first.getFullYear()}-${String(first.getMonth() + 1).padStart(2, '0')}-${String(first.getDate()).padStart(2, '0')}`;
                  const count = countOf(isoDay);
                  return (
                    <section key={stamp.key} className="qy-day">
                      <h2
                        data-flip-key={`day:${stamp.key}`}
                        data-flip-measure="parent"
                        className="qy-day-head"
                        data-scenery={!compact && index > 0 ? dayScenery(first) : undefined}
                        aria-label={stamp.label}
                      >
                        <span aria-hidden="true">{stamp.relative || `${stamp.month}${stamp.day}日`}</span>
                        {Boolean(count) && <span className="qy-day-count" aria-hidden="true">{count} 条</span>}
                      </h2>
                      <div className="sp-note-list">
                        {group.items.map((col) => renderCard(col, 'clock'))}
                      </div>
                    </section>
                  );
                })}
              </div>
            )}
            {listEnd}
          </div>

          {asideOpen && (
            <aside className="qy-aside" aria-label="手帐侧页">
              <ActivityCalendar key={user?.id} />
              {!date && <Resurface key={`resurface-${user?.id}`} />}
              {unclassifiedCount > 0 && (
                <section className="qy-aside-triage" aria-label="还没归类">
                  <p>还有 {unclassifiedCount} 条没归类</p>
                  <Link to="/unclassified/triage">逐条归入项目</Link>
                </section>
              )}
            </aside>
          )}
        </div>
      </div>
    );
  }

  return (
    <div>
      {/* 灵光日历 lives in the sidebar (and the phone drawer); while a day filters the inbox,
          its chip next to the title says which day and clears it. */}
      <PageHeader title="收件箱" subtitle={headerLine}
        badge={date && (
          <button type="button" className="sp-btn sp-btn--sm sp-date-chip" aria-label={`清除日期筛选，${dateLabel}`}
            onClick={() => updateFilter({ clearDate: true })}>
            <span>{dateLabel}</span>
            <X size={13} strokeWidth={2.2} aria-hidden="true" />
          </button>
        )} />

      <CollectionComposer autoFocus={shouldFocusComposer} />

      {!date && <Resurface key={user?.id} />}
      <PendingSuggestionsBanner />

      {filters}

      {listState}

      <div className="sp-journal" ref={journalRef}>
        {dayGroups.map((group) => (
          <section key={group.stamp.key} className="sp-day">
            <h2
              data-flip-key={`day:${group.stamp.key}`}
              data-flip-measure="parent"
              className={`sp-day-stamp ${date || group.stamp.relative === '今天' ? 'sp-day-stamp--today' : ''}`}
              aria-label={group.stamp.label}
            >
              <span className="sp-day-top" aria-hidden="true">
                {group.stamp.relative || group.stamp.month}
              </span>
              <span className="sp-day-num" aria-hidden="true">
                {group.stamp.day}
              </span>
              <span className="sp-day-week" aria-hidden="true">
                {group.stamp.weekday}
              </span>
            </h2>
            <div className="sp-note-list">
              {group.items.map((col) => renderCard(col, 'clock'))}
            </div>
          </section>
        ))}
      </div>

      {listEnd}
    </div>
  );
}
