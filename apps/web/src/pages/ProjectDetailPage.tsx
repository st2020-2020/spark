import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Pencil, Search, Trash2, X } from 'lucide-react';
import type { CollectionType, ProjectState } from '../api/types';
import { getFriendlyErrorMessage, isApiErrorCode } from '../api/errors';
import { CollectionCard } from '../components/CollectionCard';
import { CollectionComposer, type ComposerDraftSnapshot } from '../components/CollectionComposer';
import { DeleteProjectConfirmModal } from '../components/DeleteProjectConfirmModal';
import { Sprig } from '../components/JournalArt';
import { Modal } from '../components/Modal';
import { NoteGallery, ViewSwitch } from '../components/NoteGallery';
import { PageHeader } from '../components/PageHeader';
import { EmptyState, ErrorBanner, LoadMore, LoadingState } from '../components/StateBlocks';
import { useApi } from '../context/ApiContext';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { isAndroidWorkspace } from '../lib/androidWorkspace';
import { captureAuthSession, isSameAuthSession, type AuthSessionSnapshot } from '../lib/authSession';
import {
  isDraftMeaningful,
  loadDraft,
  moveProjectDraftToInboxSafely,
  removeProjectFromUserDrafts,
  type CollectionDraft,
} from '../lib/drafts';
import { contentTypeLabels, formatRelativeTime, projectStateLabel } from '../lib/format';
import { generateIdempotencyKey } from '../lib/idempotency';
import { useListView } from '../lib/listView';
import { layoutList } from '../lib/noteLayout';
import { projectToneClass } from '../lib/projectTone';
import { useReadingPane } from '../lib/readingPane';
import { removeSidebarPinnedId } from '../lib/sidebarPrefs';

export function ProjectDetailPage() {
  const { id = '' } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const api = useApi();
  const { user } = useAuth();
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const [view, setView] = useListView();
  const reading = Boolean(useReadingPane()?.openId);

  const [params, setParams] = useSearchParams();
  const typeFilter = (params.get('type') ?? '') as CollectionType | '';
  const unreadOnly = params.get('read') === 'false';
  const tagFilter = params.get('tag') ?? '';
  const searchKeyword = params.get('q') ?? '';
  const [searchText, setSearchText] = useState(searchKeyword);
  const [debouncedKeyword, setDebouncedKeyword] = useState(searchKeyword.trim());
  const searchComposingRef = useRef(false);

  useEffect(() => {
    if (!searchComposingRef.current) {
      setSearchText(searchKeyword);
    }
  }, [searchKeyword]);

  function updateFilter(name: string, value: string) {
    setParams(previous => {
      const next = new URLSearchParams(previous);
      if (value) next.set(name, value);
      else next.delete(name);
      return next;
    }, { replace: true });
  }
  const [editOpen, setEditOpen] = useState(false);

  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editState, setEditState] = useState<ProjectState>('active');
  const [editFocusInput, setEditFocusInput] = useState('');
  const [editFocusPoints, setEditFocusPoints] = useState<string[]>([]);
  const [editError, setEditError] = useState<string | null>(null);
  const [conflictLatestVersion, setConflictLatestVersion] = useState<number | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteConflictVersion, setDeleteConflictVersion] = useState<number | null>(null);
  const [deleteDraftState, setDeleteDraftState] = useState<{
    hasUnsavedDraft: boolean;
    hasPendingImageFiles: boolean;
    readyImageCount: number;
    inboxHasDraft: boolean;
    transferred: boolean;
  }>({
    hasUnsavedDraft: false,
    hasPendingImageFiles: false,
    readyImageCount: 0,
    inboxHasDraft: false,
    transferred: false,
  });
  const [composerResetKey, setComposerResetKey] = useState(0);
  const composerSnapshotRef = useRef<ComposerDraftSnapshot | null>(null);
  const deleteKeyRef = useRef<{ version: number; key: string } | null>(null);
  const deleteAttemptRef = useRef<{ projectId: string; session: AuthSessionSnapshot } | null>(null);
  const activeProjectIdRef = useRef(id);
  activeProjectIdRef.current = id;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (searchComposingRef.current) return;
    const timer = window.setTimeout(() => setDebouncedKeyword(searchKeyword.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [searchKeyword]);

  const projectQuery = useQuery({
    queryKey: ['project', id],
    queryFn: () => api.getProject(id),
    enabled: Boolean(id),
  });

  const openEditModal = () => {
    if (!projectQuery.data) return;
    setEditName(projectQuery.data.name);
    setEditDesc(projectQuery.data.description);
    setEditState(projectQuery.data.state);
    setEditFocusPoints(projectQuery.data.focus_points);
    setEditError(null);
    setConflictLatestVersion(null);
    setEditOpen(true);
  };

  const openDeleteModal = () => {
    if (!projectQuery.data) return;
    const live = composerSnapshotRef.current;
    const diskProjectDraft = loadDraft<CollectionDraft>(user?.id ?? '', `project:${id}`).data;
    const diskInboxDraft = loadDraft<CollectionDraft>(user?.id ?? '', 'inbox').data;
    const readyFromDisk = (diskProjectDraft?.images ?? []).filter((img) => Boolean(img.uploadId)).length;
    setDeleteDraftState({
      hasUnsavedDraft: Boolean(live?.hasUnsavedContent) || isDraftMeaningful(diskProjectDraft),
      hasPendingImageFiles: Boolean(live?.hasPendingImageFiles),
      readyImageCount: Math.max(live?.readyImageCount ?? 0, readyFromDisk),
      inboxHasDraft: isDraftMeaningful(diskInboxDraft),
      transferred: false,
    });
    setDeleteError(null);
    setDeleteConflictVersion(null);
    setDeleteOpen(true);
  };

  const handleTransferDraftBeforeDelete = () => {
    const res = moveProjectDraftToInboxSafely(user?.id, id, composerSnapshotRef.current?.currentDraft);
    if (!res.ok) {
      setDeleteError(res.error);
      if (res.reason === 'inbox_occupied') {
        setDeleteDraftState((prev) => ({ ...prev, inboxHasDraft: true }));
      } else if (res.reason === 'empty') {
        setDeleteDraftState((prev) => ({
          ...prev,
          hasUnsavedDraft: false,
          readyImageCount: 0,
        }));
      }
      return;
    }
    setDeleteError(null);
    composerSnapshotRef.current = null;
    setComposerResetKey((n) => n + 1);
    setDeleteDraftState({
      hasUnsavedDraft: false,
      hasPendingImageFiles: false,
      readyImageCount: 0,
      inboxHasDraft: true,
      transferred: true,
    });
  };

  // Under 'project-collections', so the writes that refresh this project's list refresh the overview too.
  const overviewQuery = useQuery({
    queryKey: ['project-collections', id, 'overview'],
    queryFn: ({ signal }) => api.getProjectOverview(id, signal),
    enabled: Boolean(id),
    retry: false,
  });

  const collectionsQuery = useInfiniteQuery({
    queryKey: ['project-collections', id, { typeFilter, unreadOnly, tagFilter, debouncedKeyword }],
    queryFn: async ({ pageParam, signal }) => {
      if (debouncedKeyword) {
        const res = await api.searchCollections(
          {
            q: debouncedKeyword,
            project_id: id,
            tag_id: tagFilter || undefined,
            type: typeFilter || undefined,
            read: unreadOnly ? false : undefined,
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
          project_id: id,
          tag_id: tagFilter || undefined,
          type: typeFilter || undefined,
          read: unreadOnly ? false : undefined,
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
    enabled: Boolean(id),
  });

  const updateMutation = useMutation({
    mutationFn: (baseVersion: number) =>
      api.updateProject(id, {
        base_version: baseVersion,
        name: editName.trim(),
        description: editDesc.trim(),
        focus_points: editFocusPoints,
        state: editState,
      }),
    onSuccess: (updated) => {
      setEditOpen(false);
      setConflictLatestVersion(null);
      pushToast({
        message:
          updated.description !== projectQuery.data?.description
            ? '项目已更新；后续自动整理将使用最新描述'
            : '项目已更新',
      });
      void queryClient.invalidateQueries({ queryKey: ['project', id] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
    onError: async (err) => {
      setEditError(getFriendlyErrorMessage(err));
      if (isApiErrorCode(err, 'resource_conflict')) {
        const latest = await api.getProject(id);
        queryClient.setQueryData(['project', id], latest);
        setConflictLatestVersion(latest.version);
      }
    },
  });

  const handleEditSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!projectQuery.data) return;
    setEditError(null);
    updateMutation.mutate(conflictLatestVersion ?? projectQuery.data.version);
  };

  const isCurrentProjectSession = (
    targetProjectId: string,
    session: AuthSessionSnapshot | null | undefined,
  ): boolean =>
    mountedRef.current &&
    activeProjectIdRef.current === targetProjectId &&
    isSameAuthSession(session);

  const finishProjectDeletionNavigation = (
    deletedProjectId: string,
    customToast?: {
      message: string;
      tone?: 'default' | 'error';
    },
  ) => {
    const projectName = projectQuery.data?.name;
    deleteKeyRef.current = null;
    setDeleteOpen(false);
    setEditOpen(false);
    void queryClient.cancelQueries({ queryKey: ['project', deletedProjectId] });
    queryClient.removeQueries({ queryKey: ['project', deletedProjectId] });
    queryClient.removeQueries({ queryKey: ['project-collections', deletedProjectId] });
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
    void queryClient.invalidateQueries({ queryKey: ['project'] });
    void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
    void queryClient.invalidateQueries({ queryKey: ['collections'] });
    void queryClient.invalidateQueries({ queryKey: ['collection'] });
    void queryClient.invalidateQueries({ queryKey: ['collection-thread'] });
    void queryClient.invalidateQueries({ queryKey: ['collections-command'] });
    void queryClient.invalidateQueries({ queryKey: ['tags'] });
    pushToast(
      customToast ?? {
        message: `项目${projectName ? `「${projectName}」` : ''}已删除，原关联收藏与图片已保留`,
      },
    );
    navigate('/projects', { replace: true });
  };

  const deleteMutation = useMutation({
    mutationFn: async (baseVersion: number): Promise<{ session: AuthSessionSnapshot; deletedId: string }> => {
      const targetId = id;
      const session = captureAuthSession();
      deleteAttemptRef.current = { projectId: targetId, session };
      if (!deleteKeyRef.current || deleteKeyRef.current.version !== baseVersion) {
        deleteKeyRef.current = { version: baseVersion, key: generateIdempotencyKey() };
      }
      await api.deleteProject(targetId, baseVersion, deleteKeyRef.current.key);
      return { session, deletedId: targetId };
    },
    onSuccess: ({ session, deletedId }) => {
      // Never touch the later page's composer or storage; clean only the deleted target project + captured user.
      if (session.userId) {
        removeProjectFromUserDrafts(session.userId, deletedId);
        removeSidebarPinnedId(session.userId, 'project', deletedId);
      }
      if (!isCurrentProjectSession(deletedId, session)) return;
      finishProjectDeletionNavigation(deletedId);
    },
    onError: async (err, baseVersion) => {
      const attempt = deleteAttemptRef.current;
      const targetId = attempt?.projectId ?? id;
      const session = attempt?.session ?? captureAuthSession();
      if (!isCurrentProjectSession(targetId, session)) return;

      if (isApiErrorCode(err, 'not_found')) {
        if (session.userId) {
          removeProjectFromUserDrafts(session.userId, targetId, { removeProjectScope: false });
          removeSidebarPinnedId(session.userId, 'project', targetId);
        }
        finishProjectDeletionNavigation(targetId, {
          message: '该项目已不存在或已被删除，原关联收藏仍保留。',
          tone: 'error',
        });
        return;
      }
      if (isApiErrorCode(err, 'resource_conflict')) {
        setDeleteError(null);
        try {
          const latest = await api.getProject(targetId);
          if (!isCurrentProjectSession(targetId, session)) return;
          queryClient.setQueryData(['project', targetId], latest);
          setDeleteConflictVersion(latest.version);
        } catch (refreshErr) {
          if (!isCurrentProjectSession(targetId, session)) return;
          if (isApiErrorCode(refreshErr, 'not_found')) {
            if (session.userId) {
              removeProjectFromUserDrafts(session.userId, targetId, { removeProjectScope: false });
              removeSidebarPinnedId(session.userId, 'project', targetId);
            }
            finishProjectDeletionNavigation(targetId, {
              message: '该项目已不存在或已被删除，原关联收藏仍保留。',
              tone: 'error',
            });
            return;
          }
          setDeleteError(getFriendlyErrorMessage(refreshErr));
        }
        return;
      }
      if (isApiErrorCode(err, 'idempotency_mismatch') || deleteKeyRef.current?.version !== baseVersion) {
        deleteKeyRef.current = null;
      }
      setDeleteError(getFriendlyErrorMessage(err));
    },
  });

  if (projectQuery.isLoading) {
    return (
      <div>
        <div className="sp-detail-bar">
          <Link to="/projects" className="sp-btn--quiet sp-back-link">
            <ArrowLeft size={18} strokeWidth={2} aria-hidden="true" />
            <span>项目</span>
          </Link>
        </div>
        <LoadingState message="正在加载项目…" />
      </div>
    );
  }
  if (projectQuery.isError) {
    return (
      <div>
        <div className="sp-detail-bar">
          <Link to="/projects" className="sp-btn--quiet sp-back-link">
            <ArrowLeft size={18} strokeWidth={2} aria-hidden="true" />
            <span>项目</span>
          </Link>
        </div>
        <ErrorBanner error={projectQuery.error} onRetry={() => void projectQuery.refetch()} />
      </div>
    );
  }

  const project = projectQuery.data;
  if (!project) return null;

  const hits = collectionsQuery.data?.pages.flatMap((p) => p.items) ?? [];
  const searching = Boolean(debouncedKeyword);
  // Matches are read one by one, and beside an open note the list is a plain column.
  const galleryFrame = !isAndroidWorkspace && view === 'gallery' && !reading;
  const gallery = galleryFrame && !searching;
  const compact = !isAndroidWorkspace && view === 'compact' && !searching;
  const layouts = searching || compact
    ? undefined
    : layoutList(hits.map((hit) => hit.collection), collectionsQuery.hasNextPage);
  const renderHit = (hit: (typeof hits)[number]) => (
    <CollectionCard
      view={compact ? 'compact' : gallery ? 'gallery' : 'timeline'}
      key={hit.collection.id}
      collection={hit.collection}
      snippets={hit.snippets}
      searchQuery={debouncedKeyword}
      currentProjectId={project.id}
      layout={layouts?.get(hit.collection.id)}
    />
  );
  // A project without material keeps its empty state; a failed overview only drops this row.
  const lastActivityAt = overviewQuery.data?.last_activity_at;
  const overview = lastActivityAt ? overviewQuery.data : undefined;
  const tagFilterListed = overview?.top_tags.some((tag) => tag.id === tagFilter) ?? false;

  // The same pieces in two frames: a tinted heading with the project's plant, or the plain page of the APK.
  const toolbarTop = (
    <>
      <div className="sp-detail-bar">
        <Link to="/projects" className="sp-btn--quiet sp-back-link">
          <ArrowLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>项目</span>
        </Link>
        <div className="sp-detail-actions">
          <button type="button" className="sp-btn--quiet" title="编辑项目" onClick={openEditModal}>
            <Pencil size={16} strokeWidth={2} aria-hidden="true" />
            <span className="sp-collapse-label">编辑项目</span>
          </button>
          <button
            type="button"
            className="sp-btn--quiet sp-btn--danger-text"
            title="删除项目"
            onClick={openDeleteModal}
          >
            <Trash2 size={16} strokeWidth={2} aria-hidden="true" />
            <span className="sp-collapse-label">删除项目</span>
          </button>
        </div>
      </div>
    </>
  );
  const title = (
    <>
      <PageHeader
        title={project.name}
        badge={
          <span
            className={`sp-project-state ${
              project.state === 'active' ? 'sp-project-state--active' : ''
            }`}
          >
            {projectStateLabel(project.state)}
          </span>
        }
      />
    </>
  );
  const overviewChips = (
    <>
      {overview && lastActivityAt && (
        <section className="sp-project-overview" aria-label="项目概览">
          {overview.unread_count > 0 && (
            <button
              type="button"
              className="sp-overview-chip"
              aria-pressed={unreadOnly}
              onClick={() => updateFilter('read', unreadOnly ? '' : 'false')}
            >
              {overview.unread_count} 条未读
            </button>
          )}
          <span className="sp-overview-meta">
            最近加入 {formatRelativeTime(lastActivityAt)}
          </span>
          {overview.top_tags.map((tag) => (
            <button
              key={tag.id}
              type="button"
              className="sp-overview-chip"
              aria-pressed={tagFilter === tag.id}
              aria-label={`标签 ${tag.name}，${tag.collection_count} 条`}
              title={`#${tag.name} · ${tag.collection_count} 条`}
              onClick={() => updateFilter('tag', tagFilter === tag.id ? '' : tag.id)}
            >
              <span className="sp-truncate">#{tag.name}</span>
              <span className="sp-overview-chip-count" aria-hidden="true">{tag.collection_count}</span>
            </button>
          ))}
        </section>
      )}
      {tagFilter && !tagFilterListed && (
        <div className="sp-project-overview">
          <button
            type="button"
            className="sp-overview-chip"
            aria-pressed="true"
            onClick={() => updateFilter('tag', '')}
          >
            <span>已按标签筛选</span>
            <X size={12} strokeWidth={2.4} aria-hidden="true" />
          </button>
        </div>
      )}
    </>
  );
  const heading = isAndroidWorkspace ? (
    <>
      {toolbarTop}
      <span className={`sp-tape sp-tape--header ${projectToneClass(project.id)}`} aria-hidden="true" />
      {title}

      {(project.description || project.focus_points.length > 0) && (
        <details className="sp-details sp-project-about">
          <summary>项目说明与关注点</summary>
          <div className="sp-project-about-body">
            {project.description && <p className="sp-break-anywhere">{project.description}</p>}
            {project.focus_points.length > 0 && (
              <div className="sp-row">
                {project.focus_points.map((fp) => (
                  <span key={fp} className="sp-pill sp-pill--outline">
                    {fp}
                  </span>
                ))}
              </div>
            )}
          </div>
        </details>
      )}

      {overviewChips}
    </>
  ) : (
    <header className="qy-project-head">
      {toolbarTop}
      <div className="qy-project-intro">
        <div>
          {title}
          {project.description && <p className="qy-project-about sp-break-anywhere">{project.description}</p>}
          {project.focus_points.length > 0 && (
            <ul className="qy-project-focus" aria-label="关注点">
              {project.focus_points.map((fp) => <li key={fp}>{fp}</li>)}
            </ul>
          )}
          {overviewChips}
        </div>
        <Sprig projectId={project.id} className="qy-sprig--large" />
      </div>
    </header>
  );

  return (
    <div className={isAndroidWorkspace ? undefined : 'qy-project'} data-gallery={galleryFrame || undefined}>
      {heading}

      {project.state !== 'active' && (
        <div className="sp-banner sp-banner--info sp-spaced">
          <span>
            该项目当前为「{projectStateLabel(project.state)}」：既有资料可继续浏览，仍可手动收集至此项目。
          </span>
        </div>
      )}

      <div className="sp-project-composer">
        <CollectionComposer
          key={`${project.id}:${composerResetKey}`}
          defaultProjectId={project.id}
          draftSnapshotRef={composerSnapshotRef}
        />
      </div>

      <div className="sp-list-toolbar">
        <div className="sp-search-bar">
          <Search size={16} strokeWidth={2} aria-hidden="true" />
          <input
            type="search"
            aria-label="在当前项目内搜索"
            placeholder="在项目内搜索…"
            value={searchText}
            onCompositionStart={() => {
              searchComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              searchComposingRef.current = false;
              const next = e.currentTarget.value;
              setSearchText(next);
              updateFilter('q', next);
            }}
            onKeyDown={(e) => {
              if (searchComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                e.currentTarget.blur();
              }
            }}
            onChange={(e) => {
              const next = e.target.value;
              setSearchText(next);
              if (searchComposingRef.current || (e.nativeEvent as InputEvent).isComposing) {
                return;
              }
              updateFilter('q', next);
            }}
          />
          {searchText && (
            <button
              type="button"
              className="sp-search-clear"
              aria-label="清空项目内搜索"
              onClick={() => {
                searchComposingRef.current = false;
                setSearchText('');
                updateFilter('q', '');
              }}
            >
              <X size={14} strokeWidth={2.2} aria-hidden="true" />
            </button>
          )}
        </div>
        <button
          type="button"
          className="sp-btn--quiet sp-btn--toggle"
          aria-pressed={unreadOnly}
          onClick={() => updateFilter('read', unreadOnly ? '' : 'false')}
        >
          未读
        </button>
        <select
          aria-label="筛选类型"
          className="sp-select sp-select--compact"
          value={typeFilter}
          onChange={(e) => updateFilter('type', e.target.value)}
        >
          <option value="">全部类型</option>
          {Object.entries(contentTypeLabels).map(([value, label]) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </select>
        {!isAndroidWorkspace && !searching && !reading && hits.length > 0 && (
          <ViewSwitch view={view} onChange={setView} />
        )}
      </div>

      {collectionsQuery.isLoading && <LoadingState message="正在加载关联收藏…" />}
      {collectionsQuery.isError && (
        <ErrorBanner error={collectionsQuery.error} onRetry={() => void collectionsQuery.refetch()} />
      )}
      {!collectionsQuery.isLoading && !collectionsQuery.isError && hits.length === 0 && (
        <EmptyState
          title="该项目下暂无匹配的收藏"
          description="可以在上方直接向此项目记一条资料，或在收件箱与待归类中把既有收藏关联过来。"
        />
      )}

      {gallery ? (
        <NoteGallery>
          {hits.map((hit) => <div key={hit.collection.id} className="qy-tile">{renderHit(hit)}</div>)}
        </NoteGallery>
      ) : (
        <div className="sp-note-list">{hits.map(renderHit)}</div>
      )}
      <LoadMore
        hasNextPage={collectionsQuery.hasNextPage}
        isFetching={collectionsQuery.isFetchingNextPage}
        isError={collectionsQuery.isFetchNextPageError}
        onLoad={() => void collectionsQuery.fetchNextPage()}
      />

      <Modal open={editOpen} title="编辑项目" onClose={() => setEditOpen(false)}>
        <form onSubmit={handleEditSubmit} className="sp-stack sp-stack--loose">
          {editError && (
            <div className="sp-banner sp-banner--error" role="alert">
              <span>{editError}</span>
            </div>
          )}

          {conflictLatestVersion && (
            <div className="sp-banner sp-banner--warning">
              <span>
                服务器版本已更新至 v{conflictLatestVersion}。再次点击保存将基于最新版本提交你的修改。
              </span>
            </div>
          )}

          <div className="sp-field">
            <label htmlFor="edit-proj-name" className="sp-label">
              项目名称
            </label>
            <input
              id="edit-proj-name"
              type="text"
              required
              maxLength={100}
              className="sp-input"
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
            />
          </div>

          <div className="sp-field">
            <label htmlFor="edit-proj-state" className="sp-label">
              状态
            </label>
            <select
              id="edit-proj-state"
              className="sp-select"
              value={editState}
              onChange={(e) => setEditState(e.target.value as ProjectState)}
            >
              <option value="active">进行中</option>
              <option value="paused">已暂停</option>
              <option value="completed">已结束</option>
            </select>
            <p className="sp-help">
              进行中：参与自动归类并显示在快捷列表；暂停或结束后停止自动归类，历史收藏完整保留
            </p>
          </div>

          <div className="sp-field">
            <label htmlFor="edit-proj-desc" className="sp-label">
              项目描述
            </label>
            <textarea
              id="edit-proj-desc"
              rows={3}
              maxLength={2000}
              className="sp-textarea"
              value={editDesc}
              onChange={(e) => setEditDesc(e.target.value)}
            />
          </div>

          <div className="sp-field">
            <label htmlFor="edit-proj-focus" className="sp-label">
              关注点
            </label>
            <div className="sp-input-group">
              <input
                id="edit-proj-focus"
                type="text"
                maxLength={100}
                className="sp-input"
                value={editFocusInput}
                onChange={(e) => setEditFocusInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Enter' && editFocusInput.trim()) {
                    e.preventDefault();
                    if (!editFocusPoints.includes(editFocusInput.trim())) {
                      setEditFocusPoints((prev) => [...prev, editFocusInput.trim()]);
                    }
                    setEditFocusInput('');
                  }
                }}
              />
              <button
                type="button"
                className="sp-btn"
                onClick={() => {
                  if (editFocusInput.trim() && !editFocusPoints.includes(editFocusInput.trim())) {
                    setEditFocusPoints((prev) => [...prev, editFocusInput.trim()]);
                    setEditFocusInput('');
                  }
                }}
              >
                添加
              </button>
            </div>
            {editFocusPoints.length > 0 && (
              <div className="sp-composer-chips">
                {editFocusPoints.map((fp) => (
                  <span key={fp} className="sp-pill sp-pill--green">
                    <span>{fp}</span>
                    <button
                      type="button"
                      className="sp-chip-remove"
                      aria-label={`移除 ${fp}`}
                      onClick={() => setEditFocusPoints((prev) => prev.filter((x) => x !== fp))}
                    >
                      <X size={12} strokeWidth={2.4} aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="sp-form-actions">
            <button type="button" className="sp-btn" onClick={() => setEditOpen(false)}>
              取消
            </button>
            <button type="submit" className="sp-btn sp-btn--primary" disabled={updateMutation.isPending}>
              {updateMutation.isPending ? '保存中…' : '保存修改'}
            </button>
          </div>
        </form>
      </Modal>

      <DeleteProjectConfirmModal
        open={deleteOpen}
        projectName={project.name}
        collectionCount={project.collection_count}
        hasUnsavedDraft={deleteDraftState.hasUnsavedDraft}
        hasPendingImageFiles={deleteDraftState.hasPendingImageFiles}
        readyImageCount={deleteDraftState.readyImageCount}
        inboxHasDraft={deleteDraftState.inboxHasDraft}
        draftTransferred={deleteDraftState.transferred}
        isSubmitting={deleteMutation.isPending}
        errorMessage={deleteError}
        conflictVersion={deleteConflictVersion}
        onTransferDraftToInbox={handleTransferDraftBeforeDelete}
        onCancel={() => {
          if (!deleteMutation.isPending) setDeleteOpen(false);
        }}
        onConfirm={() => {
          if (deleteMutation.isPending) return;
          setDeleteError(null);
          deleteMutation.mutate(deleteConflictVersion ?? project.version);
        }}
      />
    </div>
  );
}
