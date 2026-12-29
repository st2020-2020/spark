import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bookmark, BookmarkPlus, Pencil, Trash2 } from 'lucide-react';
import { useToast } from '../context/ToastContext';
import { contentTypeLabels } from '../lib/format';
import { collectionFilters } from '../lib/collectionFilters';
import { FILTER_LIMIT, FILTER_NAME_LIMIT, readFilters, savedQuery, WITHIN_OPTIONS, type SavedFilter } from '../lib/savedFilters';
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
  const key = 'spark:saved-filters:' + userId;
  const [items, setItems] = useState(() => readFilters(key) ?? []);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const groupRef = useRef<HTMLDivElement>(null);
  const restore = useRef(false);
  const focusRef = useRef<HTMLInputElement>(null);
  const manageRef = useRef<HTMLButtonElement>(null);
  const { pushToast } = useToast();
  const current = savedQuery(params);
  const active = items.find((item) => item.query === current);
  const canAdd = Boolean(current && !active);
  const editing = panel && 'item' in panel ? panel.item : undefined;

  useEffect(() => {
    const refresh = () => {
      const next = readFilters(key);
      if (next) setItems(next);
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === key || !e.key) refresh();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', refresh);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', refresh);
    };
  }, [key]);

  useEffect(() => {
    if (!panel && restore.current) {
      restore.current = false;
      const group = groupRef.current;
      (group?.querySelector<HTMLElement>('button[aria-pressed="true"]') ??
        group?.querySelector<HTMLElement>('button') ??
        document.querySelector<HTMLElement>('.qy-collections input[type="search"]'))?.focus();
    }
    focusRef.current?.select();
    manageRef.current?.focus();
  }, [panel]);

  function open(next: Panel | null) {
    setError('');
    setName(next?.kind === 'rename' ? next.item.name : '');
    setPanel(next);
  }

  function apply(item: SavedFilter) {
    open(null);
    onApply(new URLSearchParams(item.query));
  }

  function commit() {
    if (!panel || panel.kind === 'manage') return;
    const previous = readFilters(key);
    if (!previous) {
      setError('无法读取已有筛选，请检查浏览器的本地存储设置。');
      return;
    }
    const target = editing && previous.find((item) => item.query === editing.query && item.name === editing.name);
    if (editing && !target) {
      setItems(previous);
      setError('另一页面已修改这组筛选。请返回查看最新内容。');
      return;
    }
    let next: SavedFilter[];
    if (panel.kind === 'remove') {
      next = previous.filter((item) => item !== target);
    } else {
      const trimmed = name.trim();
      if (!trimmed || trimmed.length > FILTER_NAME_LIMIT) {
        setError('请输入 1 至 24 个字符的名称。');
        return;
      }
      if (previous.some((item) => item !== target && item.name === trimmed)) {
        setError('已有同名筛选，请换个名称。');
        return;
      }
      if (panel.kind === 'add') {
        if (previous.length >= FILTER_LIMIT) {
          setError('最多保存 12 组。请先移除一组。');
          return;
        }
        if (previous.some((item) => item.query === panel.query)) {
          setError('这组条件已经保存。');
          return;
        }
        next = [{ name: trimmed, query: panel.query }, ...previous];
      } else {
        next = previous.map((item) => item === target ? { ...item, name: trimmed } : item);
      }
    }
    try {
      if (next.length) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
    } catch {
      setError('未能保存更改，请检查浏览器的本地存储设置或可用空间。');
      return;
    }
    restore.current = panel.kind === 'add' || !next.length;
    setItems(next);
    open(panel.kind === 'add' || !next.length ? null : { kind: 'manage' });
    pushToast({ message: panel.kind === 'remove' ? '已移除常用筛选' : '已保存常用筛选' });
  }

  if (!canAdd && !items.length && !panel) return null;
  const shortcuts = items.slice(0, 3);
  if (active && !shortcuts.includes(active)) shortcuts[2] = active;
  const panelTitle = panel?.kind === 'add' ? '保存筛选' : panel?.kind === 'rename' ? '修改筛选名称'
    : panel?.kind === 'remove' ? '移除常用筛选' : '常用筛选';
  return (
    <div className="qy-saved" ref={groupRef} role="group" aria-label="常用筛选">
      {items.length > 0 && <>
        <span className="qy-saved-label"><Bookmark size={15} aria-hidden="true" />常用</span>
        {shortcuts.map((item) => (
          <button key={item.query} type="button" className="qy-saved-link" aria-pressed={item === active}
            title={describe(item.query, projects)} onClick={() => apply(item)}>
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
              <p className="sp-help">点名称使用这组条件。在本机按账号区分，已保存 {items.length} / {FILTER_LIMIT} 组。</p>
              {!items.length && <p role="status">筛选已在其他页面移除。</p>}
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
          ) : panel && (
            <form className="sp-stack" onSubmit={(e) => { e.preventDefault(); commit(); }}>
              {panel.kind === 'remove' ? (
                <p className="sp-break-anywhere">移除「{panel.item.name}」？已收藏的笔记不受影响。</p>
              ) : <>
                <p className="sp-help sp-break-anywhere">{describe(panel.kind === 'add' ? panel.query : panel.item.query, projects)}</p>
                <label className="sp-field">筛选名称
                  <input className="sp-input" data-dialog-autofocus ref={focusRef} value={name}
                    autoComplete="off" maxLength={FILTER_NAME_LIMIT} placeholder="例如，周末要读的文章"
                    onChange={(e) => { setName(e.target.value); setError(''); }} />
                </label>
                <p className="sp-help">名称和条件只保存在此浏览器。共用设备上请留意隐私。</p>
              </>}
              {error && <p className="sp-error-text" role="alert">{error}</p>}
              <div className="sp-row sp-row--end">
                <button type="button" className="sp-btn" ref={panel.kind === 'remove' ? manageRef : undefined}
                  onClick={() => open(panel.kind === 'add' || !items.length ? null : { kind: 'manage' })}>取消</button>
                <button type="submit" className={panel.kind === 'remove' ? 'sp-btn sp-btn--danger' : 'sp-btn sp-btn--primary'}>
                  {panel.kind === 'remove' ? '确认移除' : '保存'}
                </button>
              </div>
            </form>
          )}
        </Modal>, document.body)}
    </div>
  );
}
