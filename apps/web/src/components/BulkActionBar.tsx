import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { FolderInput, Mail, MailOpen, Trash2, X } from 'lucide-react';
import type { CollectionSummary } from '../api/types';
import { getFriendlyErrorMessage } from '../api/errors';
import { useApi } from '../context/ApiContext';
import { useToast, type ToastItem } from '../context/ToastContext';
import { captureAuthSession, isSameAuthSession } from '../lib/authSession';
import { BULK_SELECTION_LIMIT, runBulk, type BulkOutcome, type BulkSelection } from '../lib/bulk';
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
  const [projectId, setProjectId] = useState('');
  const [busy, setBusy] = useState(false);

  const projects = projectsQuery.data?.pages.flatMap((page) => page.items) ?? [];
  const selected = items.filter((c) => selection.selectedIds.has(c.id));
  const count = selected.length;
  const loadedIds = items.map((c) => c.id);
  const allSelected =
    loadedIds.length > 0 &&
    loadedIds.slice(0, BULK_SELECTION_LIMIT).every((id) => selection.selectedIds.has(id));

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
      message: `${outcome.succeeded.length} 条已完成，${outcome.failed.length} 条没有成功（${reason}）。没成功的仍保持选中，可以再试一次。`,
    });
  };

  const run = async <T,>(
    targets: CollectionSummary[],
    task: (collection: CollectionSummary) => Promise<T>,
    onDone: (outcome: BulkOutcome<T>) => void,
  ) => {
    if (busy || targets.length === 0) return;
    const session = captureAuthSession();
    const byId = new Map(targets.map((c) => [c.id, c]));
    setBusy(true);
    try {
      const outcome = await runBulk(targets.map((c) => c.id), (id) => task(byId.get(id)!));
      if (isSameAuthSession(session)) onDone(outcome);
    } finally {
      setBusy(false);
    }
  };

  const markRead = (read: boolean) =>
    run(
      selected,
      (c) => api.setReadState(c.id, { read }),
      (outcome) => finish(outcome, `已将 ${outcome.succeeded.length} 条标为${read ? '已读' : '未读'}`),
    );

  const fileIntoProject = () => {
    const project = projects.find((p) => p.id === projectId);
    if (!project) return;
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
      (c) => decideCollectionProjectSafely(api, { collectionId: c.id, projectId: project.id, action: 'include' }),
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
      (outcome) =>
        finish(outcome, `已将 ${outcome.succeeded.length} 条移入回收站`, {
          actionLabel: '撤销',
          onAction: async () => {
            const session = captureAuthSession();
            const restored = await runBulk(
              outcome.succeeded.map((s) => s.id),
              (id) => {
                const trashed = outcome.succeeded.find((s) => s.id === id)!.result;
                return api.restoreCollection(id, { base_resource_version: trashed.resource_version });
              },
            );
            if (!isSameAuthSession(session)) return;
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
        }),
    );

  return (
    <div className="sp-bulk-bar" role="region" aria-label="批量操作">
      <div className="sp-bulk-bar-head">
        <label className="sp-bulk-select-all">
          <input
            type="checkbox"
            checked={allSelected}
            disabled={busy || loadedIds.length === 0}
            onChange={() => selection.toggleAll(loadedIds)}
          />
          <span>全选已加载</span>
        </label>
        <span className="sp-bulk-count" role="status">
          {busy ? '正在处理…' : count > 0 ? `已选 ${count} 条` : '点选要处理的收藏'}
          {count >= BULK_SELECTION_LIMIT && `（一次最多 ${BULK_SELECTION_LIMIT} 条）`}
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
        <div className="sp-bulk-project">
          <select
            aria-label="选择要加入的项目"
            className="sp-select sp-select--compact"
            value={projectId}
            disabled={busy}
            onChange={(e) => setProjectId(e.target.value)}
          >
            <option value="">加入项目…</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="sp-btn sp-btn--sm sp-btn--primary"
            disabled={busy || count === 0 || !projectId}
            onClick={fileIntoProject}
          >
            <FolderInput size={14} strokeWidth={2} aria-hidden="true" />
            <span>加入</span>
          </button>
          <MoreProjectChoices query={projectsQuery} />
        </div>
        <button
          type="button"
          className="sp-btn sp-btn--sm"
          disabled={busy || count === 0}
          onClick={() => void markRead(true)}
        >
          <MailOpen size={14} strokeWidth={2} aria-hidden="true" />
          <span>标为已读</span>
        </button>
        <button
          type="button"
          className="sp-btn sp-btn--sm"
          disabled={busy || count === 0}
          onClick={() => void markRead(false)}
        >
          <Mail size={14} strokeWidth={2} aria-hidden="true" />
          <span>标为未读</span>
        </button>
        <button
          type="button"
          className="sp-btn sp-btn--sm sp-btn--danger"
          disabled={busy || count === 0}
          onClick={() => void moveToTrash()}
        >
          <Trash2 size={14} strokeWidth={2} aria-hidden="true" />
          <span>移入回收站</span>
        </button>
      </div>
    </div>
  );
}
