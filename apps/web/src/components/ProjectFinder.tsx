import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient, type InfiniteData, type UseInfiniteQueryResult } from '@tanstack/react-query';
import { Search, SlidersHorizontal, X } from 'lucide-react';
import { isApiErrorCode } from '../api/errors';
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

const characters = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh', { granularity: 'grapheme' }) : undefined;

// NFKC can expand one character and contract another in the same title.
// Track offsets by grapheme even if the complete strings are the same length.
function* foldedParts(text: string) {
  const parts = characters?.segment(text) ?? text.match(/.[\p{M}ﾞﾟ]*/gsu) ?? [];
  let start = 0;
  for (const part of parts) {
    const raw = typeof part === 'string' ? part : part.segment;
    const end = start + normalize(raw).length;
    yield { raw, start, end };
    start = end;
  }
}

function originalHit(text: string, key: string, word: string) {
  const at = key.indexOf(word);
  if (text === key) return word;
  let hit = '';
  for (const { raw, end } of foldedParts(text)) {
    if (end > at) hit += raw;
    if (end >= at + word.length) break;
  }
  return hit;
}

export function ProjectText({ text, words }: { text: string; words: string[] }) {
  if (!words.length) return text;
  const key = normalize(text);
  const matches = new Uint8Array(key.length);
  for (const word of words) {
    for (let i = key.indexOf(word); i >= 0; i = key.indexOf(word, i + 1)) {
      matches.fill(1, i, i + word.length);
    }
  }
  if (!matches.includes(1)) return text;
  const pieces: Array<{ text: string; match: boolean }> = [];
  for (const { raw, start, end } of foldedParts(text)) {
    const match = matches.subarray(start, end).includes(1);
    const last = pieces.at(-1);
    if (last?.match === match) last.text += raw;
    else pieces.push({ text: raw, match });
  }
  return pieces.map((piece, i) => piece.match
    ? <mark key={i} className="sp-mark-highlight">{piece.text}</mark> : piece.text);
}

// Give scarce cover space to terms that cannot already be seen at the start of
// the title. If they occur far apart, show the hits together, in original form.
function hint(fields: string[], keys: string[], words: string[]) {
  const leading = Array.from(keys[0]).slice(0, 6).join('');
  const hidden = words.filter(word => !leading.includes(word));
  if (!hidden.length) return;
  const hits = hidden.map(word => {
    const i = keys.findIndex(key => key.includes(word));
    return { field: i, text: originalHit(fields[i], keys[i], word) };
  });
  const { field, text } = hits[0];
  const prefix = field >= 2 ? '关注点 · ' : field === 0 ? '名称 · ' : '';
  if (hits.length > 1) {
    const same = hits.every(hit => hit.field === field);
    return (same ? prefix : '') + hits.map(hit => hit.text).join(' · ');
  }
  const raw = fields[field];
  const at = raw.indexOf(text);
  const left = Array.from(raw.slice(0, at));
  const right = Array.from(raw.slice(at + text.length));
  return prefix + (left.length > 5 ? '…' : '') + left.slice(-5).join('') + text
    + right.slice(0, 36).join('') + (right.length > 36 ? '…' : '');
}

function matchProjects(items: Project[], filters: Finder) {
  const words = [...new Set(normalize(filters.text).split(/\s+/u).filter(Boolean))];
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
      const snippet = hint(fields, keys, words);
      if (snippet) hints.set(project.id, snippet);
    }
    matches.set(project.id, project);
  }
  return { items: [...matches.values()], hints, words };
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
      // A rejected cursor cannot recover by resending it. Infinite query refetch
      // starts at page one and derives each later cursor from the fresh response.
      if (query.isFetchNextPageError && !isApiErrorCode(query.error, 'invalid_cursor')) void query.fetchNextPage();
      else void query.refetch();
    }
  }

  return {
    filters, constrained, finding, results, change, open, setOpen,
    reset: () => { change(initial); setOpen(false); },
    loading, problem: errors.length > 0, retry,
    hasMore: more.length > 0 && automatic.length === 0,
    load: () => more.forEach(query => { void query.fetchNextPage({ cancelRefetch: false }); }),
  };
}

export function ProjectFinder({ finder }: { finder: ReturnType<typeof useProjectFinder> }) {
  const { filters, constrained, results, loading, problem, hasMore, change } = finder;
  const { open, setOpen } = finder;
  const input = useRef<HTMLInputElement>(null);
  const summary = useRef<HTMLSpanElement>(null);
  const pendingButton = useRef<HTMLButtonElement | null>(null);
  const count = results?.items.length ?? 0;
  useLayoutEffect(() => {
    const button = pendingButton.current;
    if (!button) return;
    if (!button.isConnected && document.activeElement === document.body) {
      summary.current?.focus({ preventScroll: true });
    }
    if (!button.isConnected || !loading) pendingButton.current = null;
  }, [hasMore, problem, loading, count]);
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
          <span role="status" aria-label="查找进度" ref={summary} tabIndex={-1}>{scope} · {complete ? '找到' : '已找到'} {count} 个项目{loading && '，查找中…'}</span>
          <button className="sp-btn--quiet sp-btn--sm" type="button"
            onClick={() => { finder.reset(); input.current?.focus(); }}>重置查找</button>
        </div>
        {problem && (
          <div role="alert" className="sp-banner sp-banner--error">
            部分项目未能读取，结果可能不完整。
            <button type="button" className="sp-btn--quiet" onClick={e => {
              if (document.activeElement === e.currentTarget) pendingButton.current = e.currentTarget;
              finder.retry();
            }}>重试查找</button>
          </div>
        )}
        {hasMore && (
          <div className="qy-finder-summary">
            还有项目未查找
            <button type="button" className="sp-btn sp-btn--sm" aria-disabled={loading} onClick={e => {
              if (loading) return;
              if (document.activeElement === e.currentTarget) pendingButton.current = e.currentTarget;
              finder.load();
            }}>继续查找</button>
          </div>
        )}
        {complete && !count && <EmptyState title="没有匹配的项目" art="search" description="试试别的关键词，或放宽筛选条件。" />}
      </>}
    </section>
  );
}
