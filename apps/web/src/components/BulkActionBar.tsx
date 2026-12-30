import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Folder, FolderInput, Mail, MailOpen, Trash2, X } from 'lucide-react';
import type { CollectionSummary, Project } from '../api/types';
import { getFriendlyErrorMessage } from '../api/errors';
import { useApi } from '../context/ApiContext';
import { useToast, type ToastItem } from '../context/ToastContext';
import {
  captureAuthSession,
  isSameAuthSession,
  type AuthSessionSnapshot,
} from '../lib/authSession';
import { BULK_SELECTION_LIMIT, runBulk, type BulkOutcome, type BulkSelection } from '../lib/bulk';
import { isAndroidWorkspace } from '../lib/androidWorkspace';
import { SelectionExport } from './SelectionExport';
import { SHEET_EXIT_MS, usePresence } from '../lib/motion';
import { decideCollectionProjectSafely } from '../lib/organization';
import { MoreProjectChoices, useProjectChoices } from './ProjectChoices';

const LIST_KEYS = [
  ['collections'],
  ['collection'],
  ['collection-thread'],
  ['project-collections'],
  ['projects'],
  ['project'],
  ['tags'],
] as const;

function isFiledIn(collection: CollectionSummary, projectId: string): boolean {
  return collection.projects.some(
    (p) =>
      p.project_id === projectId &&
      (p.decision === 'manual' || p.decision === 'confirmed' || p.decision === 'auto'),
  );
}

/**
 * The action bar of a list in selection mode. Every action runs one request per selected note;
 * notes that fail stay selected so the same action can simply be tried again.
 */
export function BulkActionBar({
  selection,
  items,
}: {
  selection: BulkSelection;
  /** The notes currently loaded in the list, in display order. */
  items: CollectionSummary[];
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const projectsQuery = useProjectChoices();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [projectSearch, setProjectSearch] = useState('');
  const [busy, setBusy] = useState(false);

  const pickerPresence = usePresence(pickerOpen, SHEET_EXIT_MS);
  const pickerWrapRef = useRef<HTMLDivElement | null>(null);
  const pickerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const projectSearchInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const activeRunIdRef = useRef(0);
  const runningRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeRunIdRef.current += 1;
      runningRef.current = false;
    };
  }, []);

  const projects = projectsQuery.data?.pages.flatMap((page) => page.items) ?? [];
  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter((p) => p.name.toLowerCase().includes(q));
  }, [projects, projectSearch]);

  const selected = items.filter((c) => selection.selectedIds.has(c.id));
  const count = selected.length;
  const loadedIds = items.map((c) => c.id);
  const allSelected =
    loadedIds.length > 0 &&
    loadedIds.slice(0, BULK_SELECTION_LIMIT).every((id) => selection.selectedIds.has(id));

  useEffect(() => {
    if ((busy || count === 0) && pickerOpen) {
      setPickerOpen(false);
    }
  }, [busy, count, pickerOpen]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (pickerWrapRef.current && !pickerWrapRef.current.contains(event.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      const focusWasInside = pickerWrapRef.current?.contains(document.activeElement);
      setPickerOpen(false);
      if (focusWasInside) pickerTriggerRef.current?.focus();
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [pickerOpen]);

  useEffect(() => {
    if (!pickerOpen) return;
    const frame = window.requestAnimationFrame(() => {
      projectSearchInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [pickerOpen]);

  const closePicker = () => setPickerOpen(false);

  const refreshLists = () => {
    for (const queryKey of LIST_KEYS) void queryClient.invalidateQueries({ queryKey: [...queryKey] });
  };

  /** Shared ending for every action: refresh, report, keep only the failures selected. */
  const finish = <T,>(
    outcome: BulkOutcome<T>,
    doneMessage: string,
    undo?: Pick<ToastItem, 'actionLabel' | 'onAction'>,
  ) => {
    refreshLists();
    selection.keepOnly(outcome.failed.map((f) => f.id));
    if (outcome.failed.length === 0) {
      pushToast({ ...undo, message: doneMessage });
      return;
    }
    const reason = getFriendlyErrorMessage(outcome.failed[0].error);
    pushToast({
      tone: 'error',
      ...(outcome.succeeded.length > 0 ? undo : undefined),
      message: `${outcome.succeeded.length} 条已完成，${outcome.failed.length} 条没有成功（${reason}）。没成功的仍保持选中，可以再试一次。`,
    });
  };

  const run = async <T,>(
    targets: CollectionSummary[],
    task: (collection: CollectionSummary, isCurrent: () => boolean) => Promise<T>,
    onDone: (outcome: BulkOutcome<T>, originSession: AuthSessionSnapshot) => void,
  ) => {
    if (busy || runningRef.current || targets.length === 0) return;
    const originSession = captureAuthSession();
    const runId = ++activeRunIdRef.current;
    const byId = new Map(targets.map((c) => [c.id, c]));
    runningRef.current = true;
    setBusy(true);
    const isCurrent = () =>
      mountedRef.current && runId === activeRunIdRef.current && isSameAuthSession(originSession);
    try {
      const outcome = await runBulk(
        targets.map((c) => c.id),
        (id) => task(byId.get(id)!, isCurrent),
        { shouldContinue: isCurrent },
      );
      if (!isSameAuthSession(originSession)) return;
      if (!mountedRef.current || runId !== activeRunIdRef.current) {
        if (outcome.succeeded.length > 0) refreshLists();
        return;
      }
      onDone(outcome, originSession);
    } finally {
      if (runId === activeRunIdRef.current) {
        runningRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    }
  };

  const markRead = (read: boolean) =>
    run(
      selected,
      (c) => api.setReadState(c.id, { read }),
      (outcome) => finish(outcome, `已将 ${outcome.succeeded.length} 条标为${read ? '已读' : '未读'}`),
    );

  const fileIntoProject = (project: Project) => {
    // Notes already in the project need no request; they count as done.
    const pending = selected.filter((c) => !isFiledIn(c, project.id));
    const alreadyIn = selected.length - pending.length;
    if (pending.length === 0) {
      selection.keepOnly([]);
      pushToast({ message: `所选收藏都已在「${project.name}」中` });
      return;
    }
    void run(
      pending,
      (c, isCurrent) => decideCollectionProjectSafely(api, {
        collectionId: c.id, projectId: project.id, action: 'include', canSubmit: isCurrent,
      }),
      (outcome) =>
        finish(
          outcome,
          `已将 ${outcome.succeeded.length + alreadyIn} 条加入「${project.name}」`,
        ),
    );
  };

  const moveToTrash = () =>
    run(
      selected,
      (c) => api.trashCollection(c.id, { base_resource_version: c.resource_version }),
      (outcome, originSession) => {
        let undoStarted = false;
        const undo: Pick<ToastItem, 'actionLabel' | 'onAction'> | undefined =
          outcome.succeeded.length > 0
            ? {
                actionLabel: outcome.failed.length > 0 ? '撤销已移入项' : '撤销',
                onAction: async () => {
                  if (undoStarted || !isSameAuthSession(originSession)) return;
                  undoStarted = true;
                  const restored = await runBulk(
                    outcome.succeeded.map((s) => s.id),
                    (id) => {
                      const trashed = outcome.succeeded.find((s) => s.id === id)!.result;
                      return api.restoreCollection(id, {
                        base_resource_version: trashed.resource_version,
                      });
                    },
                    { shouldContinue: () => isSameAuthSession(originSession) },
                  );
                  if (!isSameAuthSession(originSession)) return;
                  refreshLists();
                  if (restored.failed.length === 0) {
                    pushToast({ message: `已恢复 ${restored.succeeded.length} 条收藏` });
                  } else {
                    pushToast({
                      tone: 'error',
                      message: `${restored.failed.length} 条没有恢复（${getFriendlyErrorMessage(restored.failed[0].error)}），可在回收站中恢复。`,
                    });
                  }
                },
              }
            : undefined;
        finish(outcome, `已将 ${outcome.succeeded.length} 条移入回收站`, undo);
      },
    );

  return (
    <div
      className={`sp-bulk-bar ${pickerPresence.mounted ? 'sp-bulk-bar--picker-open' : ''}`}
      role="region"
      aria-label="批量操作"
    >
      <div className="sp-bulk-bar-head">
        <label className="sp-bulk-select-all">
          <input
            type="checkbox"
            checked={allSelected}
            disabled={busy || loadedIds.length === 0}
            onChange={() => selection.toggleAll(loadedIds)}
          />
          <span>{loadedIds.length > BULK_SELECTION_LIMIT ? `选择前 ${BULK_SELECTION_LIMIT} 条` : '全选已加载'}</span>
        </label>
        <span className="sp-bulk-count" role="status">
          {busy ? '正在处理…' : count > 0 ? `已选 ${count} 条` : '点选要处理的收藏'}
          {count >= BULK_SELECTION_LIMIT && '（上限）'}
        </span>
        <button
          type="button"
          className="sp-btn--quiet sp-btn--sm sp-bulk-close"
          onClick={selection.stop}
          disabled={busy}
        >
          <X size={14} strokeWidth={2} aria-hidden="true" />
          <span>完成</span>
        </button>
      </div>

      <div className="sp-bulk-bar-actions">
        <div className="sp-bulk-project" ref={pickerWrapRef}>
          <button
            aria-label="加入项目"
            ref={pickerTriggerRef}
            type="button"
            className="sp-btn sp-btn--sm sp-btn--primary"
            aria-haspopup="dialog"
            aria-expanded={pickerOpen}
            disabled={busy || count === 0}
            onClick={() => {
              setProjectSearch('');
              setPickerOpen((value) => !value);
            }}
          >
            <FolderInput size={14} strokeWidth={2} aria-hidden="true" />
            <span><span className="sp-bulk-verb">加入</span>项目</span>
          </button>

          {pickerPresence.mounted && (
            <>
              <div
                className={`sp-sheet-scrim ${pickerPresence.closing ? 'is-closing' : ''}`}
                aria-hidden="true"
                onClick={closePicker}
              />
              <div
                className={`sp-popover sp-popover--above sp-popover--sheet sp-bulk-project-popover ${
                  pickerPresence.closing ? 'is-closing' : ''
                }`}
                role={pickerPresence.closing ? undefined : 'dialog'}
                aria-hidden={pickerPresence.closing || undefined}
                inert={pickerPresence.closing || undefined}
                aria-label="选择要加入的项目"
              >
                <div className="sp-stack sp-stack--tight">
                  <input
                    ref={projectSearchInputRef}
                    type="search"
                    aria-label="筛选已有项目"
                    className="sp-input sp-picker-search"
                    placeholder="搜索项目…"
                    value={projectSearch}
                    onChange={(e) => setProjectSearch(e.target.value)}
                  />
                  {filteredProjects.length === 0 ? (
                    <span className="sp-picker-empty">
                      {projectsQuery.isLoading
                        ? '正在加载项目…'
                        : projectsQuery.hasNextPage
                          ? '已加载的项目中没有匹配项'
                          : projects.length
                            ? '没有匹配的项目'
                            : '暂无项目'}
                    </span>
                  ) : (
                    <div className="sp-picker-list">
                      {filteredProjects.map((proj) => (
                        <button
                          key={proj.id}
                          type="button"
                          className="sp-menu-item"
                          onClick={() => {
                            closePicker();
                            fileIntoProject(proj);
                          }}
                        >
                          <Folder size={16} strokeWidth={2} aria-hidden="true" />
                          <span className="sp-truncate">{proj.name}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  <MoreProjectChoices query={projectsQuery} />
                </div>
              </div>
            </>
          )}
        </div>
        <button
          type="button"
          className="sp-btn sp-btn--sm"
          disabled={busy || count === 0}
          aria-label="标为已读"
          onClick={() => void markRead(true)}
        >
          <MailOpen size={14} strokeWidth={2} aria-hidden="true" />
          <span><span className="sp-bulk-verb">标为</span>已读</span>
        </button>
        <button
          type="button"
          className="sp-btn sp-btn--sm"
          disabled={busy || count === 0}
          aria-label="标为未读"
          onClick={() => void markRead(false)}
        >
          <Mail size={14} strokeWidth={2} aria-hidden="true" />
          <span><span className="sp-bulk-verb">标为</span>未读</span>
        </button>
        {!isAndroidWorkspace && <SelectionExport selected={selected} disabled={busy || count === 0} />}
        <button
          type="button"
          className="sp-btn sp-btn--sm sp-btn--danger"
          disabled={busy || count === 0}
          aria-label="移入回收站"
          onClick={() => void moveToTrash()}
        >
          <Trash2 size={14} strokeWidth={2} aria-hidden="true" />
          <span><span className="sp-bulk-verb">移入</span>回收站</span>
        </button>
      </div>
    </div>
  );
}
