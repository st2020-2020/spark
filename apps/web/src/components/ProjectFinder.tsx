import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient, type InfiniteData, type UseInfiniteQueryResult } from '@tanstack/react-query';
import { Search, SlidersHorizontal, X } from 'lucide-react';
import type { Project, ProjectPage, ProjectState } from '../api/types';
import { useAuth } from '../context/AuthContext';
import { isAndroidWorkspace } from '../lib/androidWorkspace';
import { projectStateLabel } from '../lib/format';
import { EmptyState } from './StateBlocks';

type Finder = {
  text: string;
  state: ProjectState | 'all';
  contents: 'any' | 'empty' | 'filed';
};

const initial: Finder = { text: '', state: 'all', contents: 'any' };
const contents = { any: '不限收藏', filed: '有收藏', empty: '空项目' } as const;
const states = ['all', 'active', 'paused', 'completed'] as const;
const stateLabel = (s: Finder['state']) => s === 'all' ? '所有状态' : projectStateLabel(s);
const normalize = (s: string) => s.normalize('NFKC').toLowerCase();

function matchProjects(items: Project[], filters: Finder) {
  const words = normalize(filters.text).split(/\s+/u).filter(Boolean);
  const matches = new Map<string, Project>();
  const hints = new Map<string, string>();
  for (const project of items) {
    if (filters.state !== 'all' && filters.state !== project.state) continue;
    if (filters.contents === 'filed' && !(project.collection_count > 0)) continue;
    if (filters.contents === 'empty' && project.collection_count !== 0) continue;
    if (matches.has(project.id)) continue;
    if (words.length) {
      const fields = [project.name, project.description, ...project.focus_points];
      const keys = fields.map(normalize);
      if (!words.every(word => keys.some(field => field.includes(word)))) continue;
      // Surface matches the cover's two-line summary would otherwise conceal.
      const index = keys.findIndex((field, i) => i >= 2 && words.some(word => field.includes(word)));
      const titleTail = words.find(word => keys[0].indexOf(word) >= 6);
      const field = index >= 2 ? index : titleTail ? 0 : 1;
      const term = field === 0 ? titleTail : words.find(word => keys[field].includes(word));
      if (term) {
        const hit = keys[field].indexOf(term);
        const original = fields[field];
        const text = original.length === keys[field].length ? original : original.normalize('NFKC');
        const before = Array.from(text.slice(0, hit));
        const excerpt = before.length <= 5 ? text : '…' + before.slice(-5).join('') + text.slice(hit);
        const prefix = index >= 2 ? '关注点 · ' : field === 0 ? '名称 · ' : '';
        hints.set(project.id, prefix + excerpt);
      }
    }
    matches.set(project.id, project);
  }
  return { items: [...matches.values()], hints };
}

type Source = UseInfiniteQueryResult<InfiniteData<ProjectPage>>;
const AUTO_PAGES = 4;

export function useProjectFinder(
  active: Project[],
  archived: Project[],
  queries: Record<ProjectState, Source>,
  changingOrder: boolean,
) {
  const { user } = useAuth();
  const client = useQueryClient();
  // Like the pages it belongs to, keep this only in the current session's memory.
  const key = ['project-finder', user?.id];
  const [filters, setFilters] = useState(() => client.getQueryData<Finder>(key) ?? initial);
  const [open, setOpen] = useState(false);
  const constrained = filters.state !== 'all' || filters.contents !== 'any';
  const finding = !isAndroidWorkspace && (open || constrained || !!filters.text.trim());
  const results = useMemo(() => finding ? matchProjects([...active, ...archived], filters) : null,
    [finding, active, archived, filters]);
  const sources = (filters.state === 'all' ? Object.values(queries) : [queries[filters.state]])
    .filter(query => !(changingOrder && query === queries.active));
  const errors = sources.filter(query => query.isError);
  const more = sources.filter(query => query.hasNextPage && !query.isError);
  const automatic = more.filter(query => (query.data?.pages.length ?? 0) < AUTO_PAGES);
  const loading = (changingOrder && filters.state !== 'paused' && filters.state !== 'completed')
    || sources.some(query => query.isPending || query.isFetching) || automatic.length > 0;

  // Reuse the three state cursors. Never send search text or fetch a new set per keystroke.
  useEffect(() => {
    if (!finding) return;
    for (const query of automatic) {
      if (query.fetchStatus === 'idle') void query.fetchNextPage({ cancelRefetch: false });
    }
  }, [finding, automatic]);

  function change(next: Partial<Finder>) {
    const value = { ...filters, ...next };
    setFilters(value);
    client.setQueryData(key, value);
  }

  function retry() {
    for (const query of errors) {
      if (query.isFetchNextPageError) void query.fetchNextPage();
      else void query.refetch();
    }
  }

  return {
    filters, constrained, finding, results, change, open, setOpen,
    reset: () => { change(initial); setOpen(false); },
    loading, problem: errors.length > 0, retry,
    hasMore: more.length > 0,
    load: () => more.forEach(query => { void query.fetchNextPage({ cancelRefetch: false }); }),
  };
}

export function ProjectFinder({ finder }: { finder: ReturnType<typeof useProjectFinder> }) {
  const { filters, constrained, results, loading, problem, hasMore, change } = finder;
  const { open, setOpen } = finder;
  const input = useRef<HTMLInputElement>(null);
  const count = results?.items.length ?? 0;
  const scope = [filters.state !== 'all' && stateLabel(filters.state), filters.contents !== 'any' && contents[filters.contents]]
    .filter(Boolean).join(' · ') || '所有状态';
  const complete = !loading && !problem && !hasMore;
  return (
    <section className="qy-finder" aria-label="项目查找">
      <div className="qy-finder-tools">
        <div className="sp-search-bar">
          <Search size={17} aria-hidden="true" />
          <input ref={input} type="search" placeholder="名称、说明或关注点" autoComplete="off"
            aria-label="查找项目" maxLength={100} value={filters.text}
            onChange={event => change({ text: event.target.value })} />
          {filters.text && (
            <button type="button" className="sp-search-clear" aria-label="清空项目关键词"
              onClick={() => { change({ text: '' }); input.current?.focus(); }}>
              <X size={16} aria-hidden="true" />
            </button>
          )}
        </div>
        <button className="sp-btn--quiet" type="button" aria-expanded={open}
          aria-label="筛选项目" data-filtered={constrained} onClick={() => setOpen(!open)}>
          <SlidersHorizontal size={16} aria-hidden="true" />筛选
        </button>
      </div>
      {open && (
        <div className="qy-finder-filters">
          <div role="group" aria-label="项目阶段">
            {states.map(state => (
              <button key={state} type="button" aria-pressed={state === filters.state}
                onClick={() => change({ state })}>{stateLabel(state)}</button>
            ))}
          </div>
          <div role="group" aria-label="资料数量">
            {(Object.keys(contents) as Finder['contents'][]).map(kind => (
              <button key={kind} type="button" aria-pressed={kind === filters.contents}
                onClick={() => change({ contents: kind })}>{contents[kind]}</button>
            ))}
          </div>
        </div>
      )}
      {results && <>
        <div className="qy-finder-summary">
          <span role="status">{scope} · {complete ? '找到' : '已找到'} {count} 个项目{loading && '，查找中…'}</span>
          <button className="sp-btn--quiet sp-btn--sm" type="button"
            onClick={() => { finder.reset(); input.current?.focus(); }}>重置查找</button>
        </div>
        {problem && (
          <div role="alert" className="sp-banner sp-banner--error">
            部分项目未能读取，结果可能不完整。
            <button type="button" className="sp-btn--quiet" onClick={finder.retry}>重试查找</button>
          </div>
        )}
        {hasMore && !loading && (
          <div className="qy-finder-summary">
            还有项目未查找
            <button type="button" className="sp-btn sp-btn--sm" onClick={finder.load}>继续查找</button>
          </div>
        )}
        {complete && !count && <EmptyState title="没有匹配的项目" art="search" description="试试别的关键词，或放宽筛选条件。" />}
      </>}
    </section>
  );
}
