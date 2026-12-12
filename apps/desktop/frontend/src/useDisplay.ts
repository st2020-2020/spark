import { useEffect, useRef, useState } from 'react';
import {
  detailText,
  message,
  type Detail,
  type Request,
  type State,
  type Summary,
} from './bridge';
import type { Layout } from './useJournal';

export function inboxStatus(
  state: State,
  draftCount: number,
  offline: boolean,
) {
  const edits = state.edit_counts ?? {};
  const waiting =
    (state.counts.local_saved ?? 0) +
    (state.counts.syncing ?? 0) +
    (edits.pending ?? 0) +
    (edits.syncing ?? 0);
  const conflicts = (edits.conflict ?? 0) + (edits.deleted_conflict ?? 0);
  const review = (state.counts.needs_review ?? 0) + (edits.needs_review ?? 0);
  const paused = (state.counts.auth_paused ?? 0) + (edits.auth_paused ?? 0);
  const count =
    waiting +
    conflicts +
    review +
    paused +
    (edits.scope_required ?? 0) +
    (edits.unsupported ?? 0) +
    (state.draft_count ?? draftCount);
  let label = '已同步';
  if (state.session.expired) label = '会话已到期';
  else if (conflicts) label = conflicts + ' 条待处理冲突';
  else if (edits.scope_required) label = edits.scope_required + ' 条需重新登录';
  else if (paused) label = paused + ' 条已暂停';
  else if (review) label = review + ' 条需核对';
  else if (edits.unsupported) label = '服务暂未开放编辑';
  else if (offline) label = '离线模式';
  else if (waiting) label = waiting + ' 条待同步';
  else if (count) label = count + ' 条本机草稿';
  return { count, label };
}

function read(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function hiddenItems(key: string | null): Set<string> {
  if (key) {
    try {
      const ids: unknown = JSON.parse(read(key) ?? '[]');
      if (Array.isArray(ids))
        return new Set(ids.filter((id) => typeof id === 'string'));
    } catch {
      /* A damaged display preference must not hide notes. */
    }
  }
  return new Set();
}

export function useDisplay(
  scope: string | null,
  req: Request,
  expired: boolean,
  setError: (s: string) => void,
) {
  const [layout, setLayout] = useState<Layout>(() =>
    read('spark.desktop.layout') === 'gallery' ? 'gallery' : 'timeline',
  );
  const [plain, setPlain] = useState(() => read('spark.desktop.plain') === '1');
  const archiveKey = scope && 'spark.desktop.archived.' + scope;
  const [archived, setArchived] = useState(() => hiddenItems(archiveKey));
  const [toast, notify] = useState('');
  const [undoID, setUndoID] = useState('');
  const [justSaved, celebrate] = useState(false);
  const copyJob = useRef<AbortController | null>(null);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  function feedback(text: string, undo = '') {
    clearTimeout(toastTimer.current);
    notify(text);
    setUndoID(undo);
    toastTimer.current = setTimeout(() => notify(''), undo ? 4800 : 2100);
  }
  function saved() {
    clearTimeout(savedTimer.current);
    celebrate(true);
    savedTimer.current = setTimeout(() => celebrate(false), 1400);
  }
  function remember(key: string, value: string) {
    try {
      localStorage.setItem(key, value);
    } catch {
      feedback('偏好仅在本次打开期间有效。');
    }
  }
  function archive(id: string, undo = false) {
    if (!archiveKey) {
      setError('请先连接账号再管理本机收件箱。');
      return;
    }
    const list = new Set(archived);
    const adding = !list.has(id);
    if (adding) list.add(id);
    else list.delete(id);
    try {
      localStorage.setItem(archiveKey, JSON.stringify([...list]));
    } catch {
      setError('无法保存本机收件箱设置，笔记仍在原处。');
      return;
    }
    setArchived(list);
    feedback(
      undo
        ? '已撤销'
        : adding
          ? '已移出本机收件箱，仍在全部收藏中'
          : '已放回本机收件箱',
      undo ? '' : id,
    );
  }
  async function copy(item: Summary, url: boolean) {
    copyJob.current?.abort();
    const c = new AbortController();
    copyJob.current = c;
    setError('');
    try {
      let text = item.original_url;
      if (!url) {
        const note = await req<Detail>(
          'collections/' + item.id + (expired ? '?local=1' : ''),
          'GET',
          undefined,
          c.signal,
        );
        if (note.has_full_detail === false)
          throw new Error('本机只有摘要，联网读取完整笔记后再复制。');
        const { body, url: source } = detailText(note);
        const heading = note.collection?.display_title || item.display_title;
        text = [heading !== body ? heading : '', body || source]
          .filter(Boolean)
          .join('\n\n');
      }
      if (!text) throw new Error('这条笔记没有可复制的文字。');
      if (c.signal.aborted) return;
      await req('clipboard/copy', 'POST', { text }, c.signal);
      if (!c.signal.aborted) feedback(url ? '已复制链接' : '已复制文字');
    } catch (e) {
      if (!c.signal.aborted) setError(message(e));
    }
  }
  useEffect(
    () => () => {
      copyJob.current?.abort();
      clearTimeout(toastTimer.current);
      clearTimeout(savedTimer.current);
    },
    [],
  );
  function choose(mode: Layout) {
    setLayout(mode);
    remember('spark.desktop.layout', mode);
  }
  function decorate(value: boolean) {
    setPlain(value);
    remember('spark.desktop.plain', value ? '1' : '0');
  }
  return {
    layout,
    plain,
    archived,
    toast,
    undoID,
    justSaved,
    saved,
    archive,
    copy,
    choose,
    decorate,
  };
}
