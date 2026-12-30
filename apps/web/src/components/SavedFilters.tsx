import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bookmark, BookmarkPlus, Pencil, Trash2 } from 'lucide-react';
import { captureAuthSession, isSameAuthSession } from '../lib/authSession';
import { contentTypeLabels } from '../lib/format';
import { collectionFilters } from '../lib/collectionFilters';
import { FILTER_LIMIT, FILTER_NAME_LIMIT, filterStore, FilterConflict, savedQuery, WITHIN_OPTIONS, type SavedFilter } from '../lib/savedFilters';
import { Modal } from './Modal';

type Panel =
  | { kind: 'add'; query: string }
  | { kind: 'manage' }
  | { kind: 'rename' | 'remove'; item: SavedFilter };

function describe(query: string, projects: { id: string; name: string }[]) {
  const params = new URLSearchParams(query);
  const { project_id, tag_id, type, read } = collectionFilters(params);
  const keyword = params.get('q');
  return [
    keyword && '「' + keyword + '」',
    project_id && (projects.find((p) => p.id === project_id)?.name ?? '已选项目'),
    tag_id && '已选标签',
    type && contentTypeLabels[type],
    read != null && (read ? '已读' : '未读'),
    WITHIN_OPTIONS.find((o) => o.value === params.get('within'))?.label,
    keyword && (params.get('sort') === 'recent' ? '最近收藏' : '按相关性'),
  ].filter(Boolean).join(' · ');
}

export function SavedFilters({ userId, params, projects, onApply }: {
  userId: string;
  params: URLSearchParams;
  projects: { id: string; name: string }[];
  onApply: (params: URLSearchParams) => void;
}) {
  // The parent keys this component by account. Never show a previous account's
  // shortcuts while React is updating the session.
  const [items, setItems] = useState<SavedFilter[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const channel = useRef<BroadcastChannel | null>(null);
  const readVersion = useRef(0);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const groupRef = useRef<HTMLDivElement>(null);
  const restore = useRef(false);
  const focusRef = useRef<HTMLInputElement>(null);
  const manageRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const [notice, setNotice] = useState('');
  const trigger = useRef<HTMLElement | null>(null);
  const current = savedQuery(params);
  const active = items.find((item) => item.query === current);
  const canAdd = Boolean(current && !active);
  const editing = panel && 'item' in panel ? panel.item : undefined;

  const refresh = useCallback(() => {
    const generation = ++readVersion.current;
    void filterStore(userId).then(next => {
      if (generation === readVersion.current) {
        setItems(next);
        setUnavailable(false);
      }
    }).catch(() => {
      if (generation === readVersion.current) setUnavailable(true);
    });
  }, [userId]);

  useEffect(() => {
    refresh();
    if (typeof BroadcastChannel !== 'undefined') {
      channel.current = new BroadcastChannel('spark:saved-filters:' + userId);
      channel.current.onmessage = refresh;
    }
    window.addEventListener('pageshow', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      readVersion.current++;
      channel.current?.close();
      channel.current = null;
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [userId, refresh]);

  useLayoutEffect(() => {
    setBusy(false);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [panel]);

  useEffect(() => {
    if (!panel && (restore.current || trigger.current?.isConnected === false)) {
      restore.current = false;
      const group = groupRef.current;
      (group?.querySelector<HTMLElement>('button[aria-pressed="true"]') ??
        group?.querySelector<HTMLElement>('button') ??
        document.querySelector<HTMLElement>('.qy-collections input[type="search"]'))?.focus();
    }
    if (!panel) trigger.current = null;
    focusRef.current?.select();
    manageRef.current?.focus();
  }, [panel]);

  // A storage event may unmount a focused row or replace an open add form.
  // Keep the next Tab inside the dialog even when no saved items remain.
  useEffect(() => {
    if (panel && document.activeElement === document.body) {
      (manageRef.current ?? focusRef.current)?.focus();
    }
  }, [items, panel]);

  function open(next: Panel | null) {
    if (next && !panel) {
      trigger.current = document.activeElement as HTMLElement;
      setNotice('');
    }
    setError('');
    setName(next?.kind === 'rename' ? next.item.name : '');
    setPanel(next);
  }

  function apply(item: SavedFilter) {
    open(null);
    onApply(new URLSearchParams(item.query));
  }

  async function submit() {
    if (pending.current || !panel || panel.kind === 'manage') return;
    const session = captureAuthSession();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      const next = await filterStore(userId, previous => {
        if (session.userId !== userId || !isSameAuthSession(session)) {
          throw new FilterConflict('账号已切换，请重新打开筛选。');
        }
        const target = editing && previous.find(item => item.query === editing.query && item.name === editing.name);
        if (editing && !target) throw new FilterConflict('另一页面已修改这组筛选。请返回查看最新内容。');
        if (panel.kind === 'remove') return previous.filter(item => item !== target);
        const trimmed = name.trim();
        if (!trimmed || trimmed.length > FILTER_NAME_LIMIT) throw new FilterConflict('请输入 1 至 24 个字符的名称。');
        if (previous.some(item => item !== target && item.name === trimmed)) throw new FilterConflict('已有同名筛选，请换个名称。');
        if (panel.kind === 'add') {
          if (previous.length >= FILTER_LIMIT) throw new FilterConflict('最多保存 12 组。请先移除一组。');
          if (previous.some(item => item.query === panel.query)) throw new FilterConflict('这组条件已经保存。');
          return [{ name: trimmed, query: panel.query }, ...previous];
        }
        return previous.map(item => item === target ? { ...item, name: trimmed } : item);
      }, controller.signal);
      if (controller.signal.aborted || !isSameAuthSession(session)) return;
      readVersion.current++;
      setItems(next);
      setUnavailable(false);
      restore.current = panel.kind === 'add' || !next.length;
      open(panel.kind === 'add' || !next.length ? null : { kind: 'manage' });
      setNotice(panel.kind === 'remove' ? '已移除常用筛选' : '已保存常用筛选');
      channel.current?.postMessage('refresh');
    } catch (cause) {
      if (controller.signal.aborted) return;
      setError(cause instanceof FilterConflict ? cause.message : '未能保存更改，请检查浏览器的本地存储设置或可用空间。');
      refresh();
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  if (!canAdd && !items.length && !panel) return null;
  const shortcuts = items.slice(0, 3);
  if (active && !shortcuts.includes(active)) shortcuts[2] = active;
  const panelTitle = panel?.kind === 'add' ? '保存筛选' : panel?.kind === 'rename' ? '修改筛选名称'
    : panel?.kind === 'remove' ? '移除常用筛选' : '常用筛选';
  return (
    <div className="qy-saved" ref={groupRef} role="group" aria-label="常用筛选">
      <span className="sp-sr-only" role="status">{notice}</span>
      {items.length > 0 && <>
        <span className="qy-saved-label"><Bookmark size={15} aria-hidden="true" />常用</span>
        {shortcuts.map((item) => (
          <button key={item.query} type="button" className="qy-saved-link" aria-pressed={item === active}
            title={item.name + ' · ' + describe(item.query, projects)} onClick={() => apply(item)}>
            {item.name}
          </button>
        ))}
        <button type="button" className="sp-btn--quiet sp-btn--sm" aria-label="管理常用筛选"
          onClick={() => open({ kind: 'manage' })}>{items.length > 3 ? '全部 ' + items.length : '管理'}</button>
      </>}
      {canAdd && <button type="button" className="sp-btn--quiet sp-btn--sm qy-save-filter"
        onClick={() => open({ kind: 'add', query: current })}>
        <BookmarkPlus size={16} aria-hidden="true" />保存筛选
      </button>}
      {createPortal(
        <Modal open={!!panel} title={panelTitle} onClose={() => open(null)}>
          {panel?.kind === 'manage' ? (
            <div className="sp-stack">
              <p className="sp-help">点名称使用筛选。已保存 {items.length} / {FILTER_LIMIT} 组。</p>
              {!items.length && <>
                <p role="status">筛选已在其他页面移除。</p>
                <button className="sp-btn" type="button" ref={manageRef} onClick={() => open(null)}>返回收藏</button>
              </>}
              {items.map((item, index) => (
                <div className="qy-saved-item" key={item.query}>
                  <button type="button" ref={index === 0 ? manageRef : undefined} onClick={() => apply(item)}>
                    <strong>{item.name}</strong>
                    <span>{describe(item.query, projects)}</span>
                  </button>
                  <button type="button" className="sp-icon-btn" aria-label={'改名：' + item.name} title="改名"
                    onClick={() => open({ kind: 'rename', item })}><Pencil size={16} aria-hidden="true" /></button>
                  <button type="button" className="sp-icon-btn" aria-label={'移除：' + item.name} title="移除"
                    onClick={() => open({ kind: 'remove', item })}><Trash2 size={16} aria-hidden="true" /></button>
                </div>
              ))}
            </div>
          ) : panel?.kind === 'add' && items.length >= FILTER_LIMIT ? (
            <div className="sp-stack">
              <p>最多保存 {FILTER_LIMIT} 组。可先移除不再使用的筛选，再保存当前条件。</p>
              <div className="sp-row sp-row--end">
                <button type="button" className="sp-btn" onClick={() => open(null)}>取消</button>
                <button type="button" className="sp-btn sp-btn--primary" ref={manageRef}
                  onClick={() => open({ kind: 'manage' })}>管理已存筛选</button>
              </div>
            </div>
          ) : panel && (
            <form className="sp-stack" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
              {panel.kind === 'remove' ? (
                <p className="sp-break-anywhere">移除「{panel.item.name}」？已收藏的笔记不受影响。</p>
              ) : <>
                <p className="sp-help sp-break-anywhere">{describe(panel.kind === 'add' ? panel.query : panel.item.query, projects)}</p>
                <label className="sp-field">筛选名称
                  <input className="sp-input" data-dialog-autofocus ref={focusRef} value={name}
                    autoComplete="off" readOnly={busy} maxLength={FILTER_NAME_LIMIT} placeholder="例如，周末要读的文章"
                    onChange={(e) => { setName(e.target.value); setError(''); }} />
                </label>
                <p className="sp-help">名称和条件只保存在此浏览器。共用设备上请留意隐私。</p>
              </>}
              {unavailable && !error && <p className="sp-error-text">暂时无法读取此浏览器中的筛选，请检查存储权限。</p>}
              {error && <p className="sp-error-text" role="alert">{error}</p>}
              <div className="sp-row sp-row--end">
                <button type="button" className="sp-btn" ref={panel.kind === 'remove' ? manageRef : undefined}
                  onClick={() => open(panel.kind === 'add' || !items.length ? null : { kind: 'manage' })}>取消</button>
                <button type="submit" disabled={busy} className={panel.kind === 'remove' ? 'sp-btn sp-btn--danger' : 'sp-btn sp-btn--primary'}>
                  {panel.kind === 'remove' ? '确认移除' : '保存'}
                </button>
              </div>
            </form>
          )}
        </Modal>, document.body)}
    </div>
  );
}
