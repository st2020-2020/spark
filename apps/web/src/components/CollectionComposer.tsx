import { MoreProjectChoices, useProjectChoices } from './ProjectChoices';
import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUp, Check, Folder, ImagePlus, Link2, Loader2, Sparkles, WifiOff, X } from 'lucide-react';
import type { SparkDocument } from '../api/types';
import { getFriendlyErrorMessage, isApiErrorCode } from '../api/errors';
import { useApi } from '../context/ApiContext';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import {
  EMPTY_DOCUMENT,
  MAX_TEXT_AND_INTENT_CHARS,
  countUnicodeChars,
  derivePlainText,
  extractFirstHttpUrl,
  isValidHttpUrl,
} from '../lib/document';
import {
  loadDraft,
  removeDraft,
  saveDraft,
  useBeforeUnloadWarning,
  type CollectionDraft,
} from '../lib/drafts';
import { isAndroidWorkspace } from '../lib/androidWorkspace';
import { extractDomain } from '../lib/format';
import {
  followUpDraftScope,
  selectInitialFollowUpProjects,
  type FollowUpSource,
} from '../lib/followUp';
import { generateIdempotencyKey, generateUuid } from '../lib/idempotency';
import { useMobileBackLayer } from '../lib/mobileBack';
import { shortcutHintText } from '../lib/shortcuts';
import { MAX_ATTACHMENTS_PER_COLLECTION, useImageUploader } from '../lib/uploads';
import { AIConsentModal } from './AIConsentModal';
import { projectToneClass } from '../lib/projectTone';
import { MentionPicker } from './MentionPicker';
import { RichTextEditor } from './RichTextEditor';
import { SavedUrlHint } from './SavedUrlHint';
import { UploadQueueTray } from './UploadQueueTray';

// The invite is a suggestion, not a setting: once dismissed on this browser it stays out of
// the composer, and Settings keeps the way in.
/** The APK workspace keeps its icon button and that button's name. */
const SAVE_LABEL = isAndroidWorkspace ? '保存收藏' : '收下';
const AI_INVITE_DISMISSED_KEY = 'spark:ai-invite-dismissed:';

function isAiInviteDismissed(userId: string): boolean {
  if (!userId) return false;
  try {
    return window.localStorage.getItem(AI_INVITE_DISMISSED_KEY + userId) === '1';
  } catch {
    return false;
  }
}

function dismissAiInvite(userId: string): void {
  try {
    window.localStorage.setItem(AI_INVITE_DISMISSED_KEY + userId, '1');
  } catch {
    // Storage may be unavailable (private mode); the bar still hides for this visit.
  }
}

export interface ComposerDraftSnapshot {
  hasUnsavedContent: boolean;
  hasPendingImageFiles: boolean;
  readyImageCount: number;
  currentDraft: CollectionDraft | null;
}

export function CollectionComposer({
  defaultProjectId,
  followUpSource,
  autoFocus = false,
  showAiEntry = !defaultProjectId && !followUpSource,
  variant = 'card',
  draftSnapshotRef,
  onCreated,
  onCancel,
}: {
  defaultProjectId?: string;
  followUpSource?: FollowUpSource;
  autoFocus?: boolean;
  showAiEntry?: boolean;
  /** "sheet" drops the outer card chrome when the composer lives inside the quick-capture sheet. */
  variant?: 'card' | 'sheet';
  draftSnapshotRef?: React.MutableRefObject<ComposerDraftSnapshot | null>;
  onCreated?: () => void;
  onCancel?: () => void;
}) {
  const api = useApi();
  const { user, aiTrialEligible, aiPlatformEnabled } = useAuth();
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const [aiConsentOpen, setAiConsentOpen] = useState(false);

  const userId = user?.id ?? '';
  const [aiInviteDismissed, setAiInviteDismissed] = useState(() => isAiInviteDismissed(userId));
  useEffect(() => {
    setAiInviteDismissed(isAiInviteDismissed(userId));
  }, [userId]);
  const draftScope = followUpSource
    ? followUpDraftScope(followUpSource.id)
    : defaultProjectId
      ? `project:${defaultProjectId}`
      : 'inbox';

  const initialState = useMemo((): {
    draft: CollectionDraft;
    restored: boolean;
    defaultProjectIds: string[];
    error?: string;
  } => {
    const loaded = loadDraft<CollectionDraft>(userId, draftScope);
    const matchesSource =
      !followUpSource ||
      !loaded.data?.followUpSourceId ||
      loaded.data.followUpSourceId === followUpSource.id;
    const initialProjects = followUpSource
      ? selectInitialFollowUpProjects(followUpSource.projects)
      : {
          projectIds: defaultProjectId ? [defaultProjectId] : [],
          names: {} as Record<string, string>,
        };
    if (loaded.data && matchesSource) {
      return {
        draft: loaded.data,
        restored: true,
        defaultProjectIds: initialProjects.projectIds,
        error: loaded.error,
      };
    }
    return {
      restored: false,
      defaultProjectIds: initialProjects.projectIds,
      error: loaded.error,
      draft: {
        followUpSourceId: followUpSource?.id,
        collectionId: generateUuid(),
        idempotencyKey: generateIdempotencyKey(),
        document: EMPTY_DOCUMENT,
        intent: '',
        originalUrl: '',
        manualTitle: '',
        projectIds: initialProjects.projectIds,
        tagIds: [],
        associationNames: initialProjects.names,
        aiExcluded: false,
        updatedAt: new Date().toISOString(),
      },
    };
  }, [userId, draftScope, defaultProjectId, followUpSource]);
  const initialDraft = initialState.draft;

  const [collectionId, setCollectionId] = useState(initialDraft.collectionId);
  const [idempotencyKey, setIdempotencyKey] = useState(initialDraft.idempotencyKey);
  const [documentValue, setDocumentValue] = useState<SparkDocument>(initialDraft.document);
  const [intent, setIntent] = useState(initialDraft.intent);
  const [originalUrl, setOriginalUrl] = useState(initialDraft.originalUrl);
  const [manualTitle, setManualTitle] = useState(initialDraft.manualTitle);
  const [projectIds, setProjectIds] = useState<string[]>(initialDraft.projectIds);
  const [tagIds, setTagIds] = useState<string[]>(initialDraft.tagIds ?? []);
  const [names, setNames] = useState(initialDraft.associationNames ?? {});
  const [creatingTag, setCreatingTag] = useState(false);
  const [aiExcluded, setAiExcluded] = useState(Boolean(initialDraft.aiExcluded));
  const baselineProjectIdsRef = useRef(initialState.defaultProjectIds);
  const hadSavedDraftRef = useRef<boolean>(initialState.restored);
  const projectsTouchedRef = useRef<boolean>(false);

  const imageAnalysisQuery = useQuery({
    queryKey: ['me', 'image-analysis'],
    queryFn: () => api.getImageAnalysisPreferences(),
    enabled: Boolean(user),
  });

  const [showIntentField, setShowIntentField] = useState(Boolean(initialDraft.intent));
  const [showUrlField, setShowUrlField] = useState(Boolean(initialDraft.originalUrl));
  const [showTitleField, setShowTitleField] = useState(Boolean(initialDraft.manualTitle));
  const [dismissedInferredUrl, setDismissedInferredUrl] = useState<string | null>(null);

  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [projectSearch, setProjectSearch] = useState('');
  const [isActivated, setIsActivated] = useState(() => {
    const draftText = derivePlainText(initialDraft.document).trim();
    return Boolean(
      draftText ||
        initialDraft.intent.trim() ||
        initialDraft.originalUrl.trim() ||
        initialDraft.manualTitle.trim() ||
        (initialDraft.images?.some((img) => Boolean(img.uploadId)) ?? false) ||
        autoFocus,
    );
  });

  const [storageWarning, setStorageWarning] = useState<string | null>(() => initialState.error ?? null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const navigate = useNavigate();
  // "Save" pressed while images are still uploading: keep the intent and finish it ourselves.
  const [saveWhenUploaded, setSaveWhenUploaded] = useState(false);
  // Brief tick on the send button after a save, so the press visibly completed.
  const [justSaved, setJustSaved] = useState(false);
  const justSavedTimerRef = useRef<number | null>(null);
  const flashSaved = useCallback(() => {
    setJustSaved(true);
    if (justSavedTimerRef.current !== null) window.clearTimeout(justSavedTimerRef.current);
    justSavedTimerRef.current = window.setTimeout(() => {
      justSavedTimerRef.current = null;
      setJustSaved(false);
    }, 1200);
  }, []);
  useEffect(
    () => () => {
      if (justSavedTimerRef.current !== null) window.clearTimeout(justSavedTimerRef.current);
    },
    [],
  );
  // Only animate the send glyph once it has actually changed, not on first paint.
  const sendIconSwappedRef = useRef(false);
  const [resetToken, setResetToken] = useState(0);
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );

  const composerRef = useRef<HTMLDivElement | null>(null);
  const projectPickerRef = useRef<HTMLDivElement | null>(null);
  const projectTriggerRef = useRef<HTMLButtonElement | null>(null);
  const dismissProjectPicker = () => {
    const active = document.activeElement;
    setProjectPickerOpen(false);
    if (projectPickerRef.current?.contains(active)) projectTriggerRef.current?.focus();
  };
  useMobileBackLayer(projectPickerOpen, dismissProjectPicker);
  const projectSearchInputRef = useRef<HTMLInputElement | null>(null);
  const saveBtnRef = useRef<HTMLButtonElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingCollapseAfterSaveRef = useRef(false);
  const uploader = useImageUploader(api, { accountKey: userId, draftImages: initialDraft.images,
    draftCollectionId: initialDraft.collectionId });
  const hasLocalFiles = uploader.items.some(item => item.file && item.status !== 'ready');
  const images = useMemo(() => uploader.items.map(item => ({
    name: item.name, size: item.size,
    uploadId: item.restored || item.status === 'ready' ? item.uploadId : undefined,
  })), [uploader.items]);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    if (!projectPickerOpen) return;
    const onClickOutside = (event: MouseEvent) => {
      if (projectPickerRef.current && !projectPickerRef.current.contains(event.target as Node)) {
        setProjectPickerOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismissProjectPicker();
      }
    };
    document.addEventListener('mousedown', onClickOutside);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onClickOutside);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [projectPickerOpen]);

  useEffect(() => {
    if (projectPickerOpen) {
      window.requestAnimationFrame(() => {
        projectSearchInputRef.current?.focus();
      });
    }
  }, [projectPickerOpen]);

  const projectsQuery = useProjectChoices();

  const allProjects = projectsQuery.data?.pages.flatMap(page => page.items) ?? [];

  // Drop attributed projects that are no longer selectable once the full project list is loaded.
  useEffect(() => {
    if (
      !followUpSource ||
      !projectsQuery.isSuccess ||
      projectsQuery.hasNextPage ||
      hadSavedDraftRef.current ||
      projectsTouchedRef.current
    ) {
      return;
    }
    const selectable = selectInitialFollowUpProjects(followUpSource.projects, allProjects);
    const same =
      selectable.projectIds.length === baselineProjectIdsRef.current.length &&
      selectable.projectIds.every((pid, idx) => pid === baselineProjectIdsRef.current[idx]);
    if (!same) {
      baselineProjectIdsRef.current = selectable.projectIds;
      setProjectIds(selectable.projectIds);
    }
  }, [followUpSource, projectsQuery.isSuccess, projectsQuery.hasNextPage, allProjects]);

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    if (!q) return allProjects;
    return allProjects.filter((p) => p.name.toLowerCase().includes(q));
  }, [allProjects, projectSearch]);

  const selectedProjects = useMemo(
    () => projectIds.map(id => ({ id, name: allProjects.find(p => p.id === id)?.name ?? names[id] ?? '已选项目' })),
    [allProjects, projectIds, names],
  );

  const plainText = useMemo(() => derivePlainText(documentValue), [documentValue]);
  const totalChars = useMemo(
    () => countUnicodeChars(plainText) + countUnicodeChars(intent),
    [plainText, intent],
  );
  const inferredUrl = useMemo(() => extractFirstHttpUrl(documentValue), [documentValue]);
  const inferredDomain = useMemo(() => extractDomain(inferredUrl ?? undefined), [inferredUrl]);

  const hasContent =
    plainText.trim().length > 0 ||
    originalUrl.trim().length > 0 ||
    Boolean(inferredUrl) ||
    uploader.readyUploadIds.length > 0;

  const projectsModified =
    projectIds.length !== baselineProjectIdsRef.current.length ||
    projectIds.some((id, idx) => id !== baselineProjectIdsRef.current[idx]);

  const isDirty =
    hasContent || tagIds.length > 0 || projectsModified ||
    uploader.items.length > 0 ||
    intent.trim().length > 0 ||
    manualTitle.trim().length > 0 ||
    aiExcluded;

  if (draftSnapshotRef) {
    const readyImages = images.filter((img) => Boolean(img.uploadId));
    const hasPendingImageFiles = uploader.items.some(
      (item) => !item.restored && item.status !== 'ready',
    );
    const hasUnsavedContent =
      hasContent ||
      hasPendingImageFiles ||
      tagIds.length > 0 ||
      intent.trim().length > 0 ||
      manualTitle.trim().length > 0;
    draftSnapshotRef.current = {
      hasUnsavedContent,
      hasPendingImageFiles,
      readyImageCount: readyImages.length,
      currentDraft: hasUnsavedContent
        ? {
            followUpSourceId: followUpSource?.id,
            collectionId,
            idempotencyKey,
            document: documentValue,
            intent,
            originalUrl,
            manualTitle,
            projectIds,
            tagIds,
            associationNames: names,
            images: readyImages,
            aiExcluded,
            updatedAt: new Date().toISOString(),
          }
        : null,
    };
  }

  useBeforeUnloadWarning(isDirty);

  useEffect(() => {
    if (!userId) return;
    if (!isDirty) {
      removeDraft(userId, draftScope);
      return;
    }
    pendingCollapseAfterSaveRef.current = false;
    const res = saveDraft<CollectionDraft>(userId, draftScope, {
      followUpSourceId: followUpSource?.id,
      collectionId,
      idempotencyKey,
      document: documentValue,
      intent,
      originalUrl,
      manualTitle,
      projectIds, tagIds, associationNames: names, images,
      aiExcluded,
      updatedAt: new Date().toISOString(),
    });
    setStorageWarning(res.ok ? null : (res.error ?? null));
  }, [
    userId,
    draftScope,
    followUpSource?.id,
    isDirty,
    collectionId,
    idempotencyKey,
    documentValue,
    intent,
    originalUrl,
    manualTitle,
    projectIds, tagIds, names, images,
    aiExcluded,
  ]);

  const resetForm = useCallback(() => {
    const initialProjects = followUpSource
      ? selectInitialFollowUpProjects(
          followUpSource.projects,
          projectsQuery.isSuccess && !projectsQuery.hasNextPage ? allProjects : undefined,
        )
      : {
          projectIds: defaultProjectId ? [defaultProjectId] : [],
          names: {} as Record<string, string>,
        };
    baselineProjectIdsRef.current = initialProjects.projectIds;
    hadSavedDraftRef.current = false;
    projectsTouchedRef.current = false;
    setCollectionId(generateUuid());
    setIdempotencyKey(generateIdempotencyKey());
    setDocumentValue(EMPTY_DOCUMENT);
    setIntent('');
    setOriginalUrl('');
    setManualTitle('');
    setProjectIds(initialProjects.projectIds);
    setTagIds([]);
    setNames(initialProjects.names);
    setAiExcluded(false);
    setShowIntentField(false);
    setShowUrlField(false);
    setShowTitleField(false);
    setProjectPickerOpen(false);
    setProjectSearch('');
    setSubmitError(null);
    setDismissedInferredUrl(null);
    uploader.clearAll();
    removeDraft(userId, draftScope);
    setResetToken((n) => n + 1);
  }, [
    allProjects,
    defaultProjectId,
    draftScope,
    followUpSource,
    projectsQuery.hasNextPage,
    projectsQuery.isSuccess,
    uploader,
    userId,
  ]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!isOnline) {
        throw new Error('当前处于离线状态，已保留为本地草稿，待联网后可继续保存。');
      }
      if (totalChars > MAX_TEXT_AND_INTENT_CHARS) {
        throw new Error(`正文与用途说明合计不能超过 ${MAX_TEXT_AND_INTENT_CHARS} 字。`);
      }
      const trimmedUrl = originalUrl.trim();
      if (trimmedUrl && !isValidHttpUrl(trimmedUrl)) {
        throw new Error('来源网址仅支持无凭据的 http:// 或 https:// 地址。');
      }
      if (uploader.hasInFlight) {
        throw new Error('请等待图片上传完成或取消后再保存。');
      }
      if (uploader.hasFailed) {
        throw new Error('存在上传失败的图片，请重试或移除后再保存。');
      }
      if (!hasContent) {
        throw new Error('请填写文字、有效网址或上传图片后再保存。');
      }

      return api.createCollection(
        {
          id: collectionId,
          document: documentValue,
          intent: intent.trim(),
          original_url: trimmedUrl || undefined,
          manual_title: manualTitle.trim() || undefined,
          upload_ids: uploader.readyUploadIds,
          project_ids: projectIds,
          tag_ids: tagIds,
          ai_excluded: aiExcluded,
          ...(followUpSource ? { source_collection_id: followUpSource.id } : {}),
        },
        idempotencyKey,
      );
    },
    onSuccess: (created) => {
      const activeEl = document.activeElement;
      const focusInsideEditor =
        activeEl instanceof HTMLElement &&
        activeEl !== saveBtnRef.current &&
        Boolean(composerRef.current?.contains(activeEl));

      resetForm();
      if (focusInsideEditor) {
        // Stay activated while cursor stays inside editor; collapse smoothly once focus leaves
        pendingCollapseAfterSaveRef.current = true;
      } else {
        pendingCollapseAfterSaveRef.current = false;
        setIsActivated(false);
      }

      // Inline on a list, the new card landing right below is the confirmation, and the send
      // button flashes a tick. From a sheet the list is not on screen, so say where it went.
      flashSaved();
      if (variant === 'sheet' || followUpSource) {
        pushToast({
          message: followUpSource ? '已保存续写' : '已保存到收件箱',
          actionLabel: '查看',
          onAction: () => navigate(`/collections/${created.id}`),
        });
      }
      void queryClient.invalidateQueries({ queryKey: ['tags'] });
      void queryClient.invalidateQueries({ queryKey: ['collections'] });
      void queryClient.invalidateQueries({ queryKey: ['collection'] });
      void queryClient.invalidateQueries({ queryKey: ['collection-thread'] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      void queryClient.invalidateQueries({ queryKey: ['project'] });
      void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
      onCreated?.();
    },
    onError: (err) => {
      pendingCollapseAfterSaveRef.current = false;
      setIsActivated(true);
      if (followUpSource && isApiErrorCode(err, 'not_found')) {
        setSubmitError(
          '来源收藏已不可用（可能已移入回收站或被删除），已保留当前输入，可复制或取消后新建普通收藏。',
        );
        return;
      }
      setSubmitError(getFriendlyErrorMessage(err));
    },
  });

  const handleSubmit = useCallback(() => {
    if (saveMutation.isPending || creatingTag) return;
    if (uploader.hasInFlight) {
      // Nothing to decide here: remember the intent and save as soon as the images land.
      setSubmitError(null);
      setSaveWhenUploaded(true);
      return;
    }
    if (uploader.hasFailed) {
      setSubmitError('存在上传失败的图片，请重试或移除后再保存。');
      return;
    }
    setSubmitError(null);
    saveMutation.mutate();
  }, [saveMutation, creatingTag, uploader.hasFailed, uploader.hasInFlight]);

  useEffect(() => {
    if (!saveWhenUploaded || uploader.hasInFlight) return;
    setSaveWhenUploaded(false);
    if (uploader.hasFailed) {
      setSubmitError('有图片没有传上去，重试或移除后再保存。');
      return;
    }
    handleSubmit();
  }, [saveWhenUploaded, uploader.hasInFlight, uploader.hasFailed, handleSubmit]);

  const toggleProject = (pid: string) => {
    projectsTouchedRef.current = true;
    setProjectIds((prev) => (prev.includes(pid) ? prev.filter((id) => id !== pid) : [...prev, pid]));
  };

  const clearProjects = () => {
    projectsTouchedRef.current = true;
    setProjectIds([]);
  };

  const activateComposer = useCallback(() => {
    pendingCollapseAfterSaveRef.current = false;
    setIsActivated(true);
  }, []);

  const handleBlurCapture = (event: FocusEvent<HTMLElement>) => {
    const nextTarget = event.relatedTarget as Node | null;
    if (nextTarget && composerRef.current?.contains(nextTarget)) {
      return;
    }
    if (
      pendingCollapseAfterSaveRef.current &&
      !isDirty &&
      !showIntentField &&
      !showUrlField &&
      !showTitleField &&
      !submitError &&
      !projectPickerOpen
    ) {
      pendingCollapseAfterSaveRef.current = false;
      setIsActivated(false);
    }
  };

  const handleKeyDownCapture = (event: React.KeyboardEvent<HTMLElement>) => {
    if (
      variant !== "card" ||
      event.key !== "Escape" ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.defaultPrevented ||
      projectPickerOpen ||
      isDirty ||
      showIntentField ||
      showUrlField ||
      showTitleField ||
      Boolean(submitError)
    ) {
      return;
    }
    if (document.querySelector("[role=\"menu\"], [role=\"listbox\"], [aria-modal=\"true\"]")) {
      return;
    }
    pendingCollapseAfterSaveRef.current = false;
    setIsActivated(false);
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement && composerRef.current?.contains(activeEl)) {
      activeEl.blur();
    }
  };

  const effectiveActivated =
    isActivated ||
    hasContent ||
    uploader.items.length > 0 ||
    Boolean(uploader.validationError) ||
    showIntentField ||
    showUrlField ||
    showTitleField ||
    Boolean(submitError) ||
    projectPickerOpen;

  // At rest the box folds to one line; anything picked beyond the page's own project keeps it open.
  const isIdle = !effectiveActivated && variant !== 'sheet' && !tagIds.length && !aiExcluded && !storageWarning &&
    projectIds.every((id) => id === defaultProjectId);

  if (saveMutation.isPending || saveWhenUploaded || justSaved) sendIconSwappedRef.current = true;
  const saveDisabled =
    saveMutation.isPending || creatingTag || saveWhenUploaded ||
    !hasContent ||
    uploader.hasFailed ||
    totalChars > MAX_TEXT_AND_INTENT_CHARS;
  const showCharCounter = totalChars >= 300;
  const isNearLimit = totalChars > MAX_TEXT_AND_INTENT_CHARS - 5000;

  return (
    <section
      data-pending-images={hasLocalFiles || (storageWarning && isDirty) || undefined}
      className={`sp-composer ${effectiveActivated ? 'sp-composer--active' : ''} ${isIdle ? 'sp-composer--idle' : ''} ${
        variant === 'sheet' ? 'sp-composer--sheet' : ''
      }`}
      aria-label="快速收集"
    >
      {!isOnline && (
        <div className="sp-banner sp-banner--warning sp-composer-notice" role="status">
          <span className="sp-banner-icon">
            <WifiOff size={15} strokeWidth={2} aria-hidden="true" />
            <span>当前离线：已保留本地草稿，待联网后继续保存。</span>
          </span>
        </div>
      )}

      {storageWarning && (
        <div className="sp-banner sp-banner--warning sp-composer-notice" role="alert">
          <span>{storageWarning}</span>
        </div>
      )}

      <div ref={composerRef} onBlurCapture={handleBlurCapture} onKeyDownCapture={handleKeyDownCapture}>
      <RichTextEditor
        suggestions={editor => <MentionPicker editor={editor} onBusy={setCreatingTag} onChoose={choice => {
          setNames(old => ({ ...old, [choice.id]: choice.name }));
          if (choice.kind === '@') {
            projectsTouchedRef.current = true;
          }
          const setIds = choice.kind === '#' ? setTagIds : setProjectIds;
          setIds(old => old.includes(choice.id) ? old : [...old, choice.id]);
        }} />}
        value={documentValue}
        onChange={setDocumentValue}
        onShortcutSubmit={handleSubmit}
        onFocusChange={(focused) => {
          if (focused) activateComposer();
        }}
        onToolbarInteract={activateComposer}
        onFilesAdded={(files) => {
          activateComposer();
          uploader.addFiles(files);
        }}
        autoFocus={autoFocus}
        disabled={saveMutation.isPending}
        resetToken={resetToken}
        externalMenuOpen={projectPickerOpen}
        onCloseExternalMenus={() => setProjectPickerOpen(false)}
        leadingTools={
          <>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/jpeg,image/png,image/gif,image/webp"
              className="sp-sr-file-input"
              aria-label="选择图片文件"
              tabIndex={-1}
              onChange={(e) => {
                const picked = e.target.files ? Array.from(e.target.files) : [];
                e.target.value = '';
                if (picked.length > 0) {
                  activateComposer();
                  uploader.addFiles(picked);
                }
              }}
            />
            <button
              type="button"
              className="sp-tool-btn"
              aria-label="添加图片"
              data-tooltip="添加图片"
              aria-pressed={uploader.items.length > 0}
              disabled={
                saveMutation.isPending || uploader.items.length >= MAX_ATTACHMENTS_PER_COLLECTION
              }
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                activateComposer();
                fileInputRef.current?.click();
              }}
            >
              <ImagePlus size={18} strokeWidth={2} aria-hidden="true" />
            </button>

            <div className="sp-popover-anchor sp-popover-anchor--mobile-span" ref={projectPickerRef}>
              <button
                ref={projectTriggerRef}
                type="button"
                className="sp-tool-btn"
                aria-label="添加项目"
                data-tooltip="添加项目"
                aria-haspopup="dialog"
                aria-expanded={projectPickerOpen}
                aria-pressed={projectIds.length > 0}
                disabled={saveMutation.isPending}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  activateComposer();
                  setProjectPickerOpen((v) => !v);
                }}
              >
                <Folder size={18} strokeWidth={2} aria-hidden="true" />
              </button>

              {projectPickerOpen && (
                <div className="sp-popover sp-popover--above" role="dialog" aria-label="选择关联项目">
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
                        {projectsQuery.isLoading ? '正在加载项目…' : projectsQuery.hasNextPage ? '已加载的项目中没有匹配项' : allProjects.length ? '没有匹配的项目' : '暂无项目'}
                      </span>
                    ) : (
                      <div className="sp-picker-list">
                        {filteredProjects.map((proj) => {
                          const checked = projectIds.includes(proj.id);
                          return (
                            <button
                              key={proj.id}
                              type="button"
                              className="sp-menu-item"
                              aria-pressed={checked}
                              onClick={() => {
                                setNames(old => ({ ...old, [proj.id]: proj.name }));
                                toggleProject(proj.id);
                              }}
                            >
                              <Folder size={16} strokeWidth={2} aria-hidden="true" />
                              <span className="sp-truncate">{proj.name}</span>
                              {checked && (
                                <Check
                                  size={16}
                                  strokeWidth={2.4}
                                  className="sp-picker-check"
                                  aria-hidden="true"
                                />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <MoreProjectChoices query={projectsQuery} />
                  </div>
                </div>
              )}
            </div>
          </>
        }
        betweenEditorAndToolbar={
          <>
            {hasLocalFiles && <p className="sp-help">上传完成前离开，未就绪的图片需要重新选择。</p>}
            {inferredUrl && !originalUrl.trim() && dismissedInferredUrl !== inferredUrl && (
              <div className="sp-composer-url-pill" role="status" aria-label="已从正文识别网址">
                <Link2 size={13} strokeWidth={2} aria-hidden="true" />
                <span className="sp-truncate">识别到网址：{inferredDomain ?? inferredUrl}</span>
                <button
                  type="button"
                  className="sp-btn--quiet sp-btn--sm"
                  onClick={() => {
                    activateComposer();
                    setOriginalUrl(inferredUrl);
                    setShowUrlField(true);
                  }}
                >
                  编辑
                </button>
                <button
                  type="button"
                  className="sp-chip-remove"
                  aria-label="收起网址识别提示"
                  onClick={() => setDismissedInferredUrl(inferredUrl)}
                >
                  <X size={12} strokeWidth={2.4} aria-hidden="true" />
                </button>
              </div>
            )}
            <SavedUrlHint url={originalUrl.trim() || inferredUrl} />
            <UploadQueueTray
              pendingItems={uploader.items}
              validationError={uploader.validationError}
              onDismissValidationError={uploader.clearValidationError}
              onCancelPending={uploader.cancelItem}
              onRetryPending={uploader.retryItem}
              onRemovePending={uploader.removeItem}
              onMovePending={uploader.moveItem}
              disabled={saveMutation.isPending}
            />

            {(selectedProjects.length > 0 || tagIds.length > 0 || aiExcluded) && (
              <div className="sp-composer-chips">
                {tagIds.map(id => <button type="button" className="sp-tag" key={id} disabled={saveMutation.isPending}
                  aria-label={`移除标签 ${names[id] ?? '已选标签'}`}
                  onClick={() => setTagIds(old => old.filter(t => t !== id))}>#{names[id] ?? '已选标签'} ×</button>)}
                {selectedProjects.map((proj) => (
                  <span key={proj.id} className={`sp-tape ${projectToneClass(proj.id)}`}>
                    <Folder size={13} strokeWidth={2} aria-hidden="true" />
                    <span className="sp-truncate">{proj.name}</span>
                    <button
                      type="button"
                      className="sp-chip-remove"
                      disabled={saveMutation.isPending}
                      aria-label={`移除项目 ${proj.name}`}
                      onClick={() => toggleProject(proj.id)}
                    >
                      <X size={12} strokeWidth={2.4} aria-hidden="true" />
                    </button>
                  </span>
                ))}
                {followUpSource && selectedProjects.length > 0 && (
                  <button
                    type="button"
                    className="sp-btn--quiet sp-btn--sm"
                    disabled={saveMutation.isPending}
                    onClick={clearProjects}
                  >
                    清空项目
                  </button>
                )}
                {aiExcluded && (
                  <span className="sp-pill">
                    <span>不参与 AI 整理</span>
                    <button
                      type="button"
                      className="sp-chip-remove"
                      aria-label="取消排除 AI 整理"
                      onClick={() => setAiExcluded(false)}
                    >
                      <X size={12} strokeWidth={2.4} aria-hidden="true" />
                    </button>
                  </span>
                )}
              </div>
            )}

            {(showIntentField || showUrlField || showTitleField) && (
              <div className="sp-composer-extra">
                {showIntentField && (
                  <div className="sp-field">
                    <div className="sp-row-between">
                      <label htmlFor="composer-intent" className="sp-label">
                        用途说明
                      </label>
                      <button
                        type="button"
                        className="sp-btn--quiet sp-btn--sm"
                        onClick={() => setShowIntentField(false)}
                      >
                        收起
                      </button>
                    </div>
                    <input
                      id="composer-intent"
                      type="text"
                      className="sp-input"
                      placeholder="以后可能用在哪儿？"
                      value={intent}
                      onChange={(e) => setIntent(e.target.value)}
                    />
                  </div>
                )}

                {showUrlField && (
                  <div className="sp-field">
                    <div className="sp-row-between">
                      <label htmlFor="composer-original-url" className="sp-label">
                        附加网址
                      </label>
                      <button
                        type="button"
                        className="sp-btn--quiet sp-btn--sm"
                        onClick={() => setShowUrlField(false)}
                      >
                        收起
                      </button>
                    </div>
                    <input
                      id="composer-original-url"
                      type="url"
                      className="sp-input"
                      placeholder="https://example.com/article"
                      value={originalUrl}
                      onChange={(e) => setOriginalUrl(e.target.value)}
                    />
                  </div>
                )}

                {showTitleField && (
                  <div className="sp-field">
                    <div className="sp-row-between">
                      <label htmlFor="composer-manual-title" className="sp-label">
                        可选标题
                      </label>
                      <button
                        type="button"
                        className="sp-btn--quiet sp-btn--sm"
                        onClick={() => setShowTitleField(false)}
                      >
                        收起
                      </button>
                    </div>
                    <input
                      id="composer-manual-title"
                      type="text"
                      maxLength={200}
                      className="sp-input"
                      placeholder="留空则直接以正文展示"
                      value={manualTitle}
                      onChange={(e) => setManualTitle(e.target.value)}
                    />
                  </div>
                )}
              </div>
            )}

            {submitError && (
              <div className="sp-banner sp-banner--error sp-composer-error" role="alert">
                <span>{submitError}</span>
                <button type="button" className="sp-btn sp-btn--sm" onClick={handleSubmit}>
                  重试保存
                </button>
              </div>
            )}
          </>
        }
        extraMoreItems={(closeMenu) => (
          <>
            <button
              type="button"
              role="menuitem"
              className="sp-menu-item"
              onClick={() => {
                activateComposer();
                setShowIntentField(true);
                closeMenu();
              }}
            >
              补一句用途
            </button>
            <button
              type="button"
              role="menuitem"
              className="sp-menu-item"
              onClick={() => {
                activateComposer();
                setShowUrlField(true);
                closeMenu();
              }}
            >
              附加网址
            </button>
            <button
              type="button"
              role="menuitem"
              className="sp-menu-item"
              onClick={() => {
                activateComposer();
                setShowTitleField(true);
                closeMenu();
              }}
            >
              可选标题
            </button>
            {(user?.ai_enabled || imageAnalysisQuery.data?.enabled || aiExcluded) && (
              <>
                <div className="sp-menu-divider" role="separator" />
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={aiExcluded}
                  className="sp-menu-item"
                  onClick={() => {
                    activateComposer();
                    setAiExcluded((v) => !v);
                    closeMenu();
                  }}
                >
                  {aiExcluded ? '允许本条参与 AI 整理' : '本条不参与 AI 整理'}
                </button>
              </>
            )}
          </>
        )}
        trailingSlot={
          <div className="sp-composer-save-right">
            {showCharCounter && (
              <span
                className={`sp-char-count ${
                  totalChars > MAX_TEXT_AND_INTENT_CHARS
                    ? 'sp-char-count--over'
                    : isNearLimit
                      ? 'sp-char-count--near'
                      : ''
                }`}
              >
                {isNearLimit
                  ? `${totalChars.toLocaleString()} / ${MAX_TEXT_AND_INTENT_CHARS.toLocaleString()}`
                  : `${totalChars.toLocaleString()} 字`}
              </span>
            )}
            <button
              ref={saveBtnRef}
              type="button"
              className={`sp-send-btn ${
                saveMutation.isPending || saveWhenUploaded ? 'sp-send-btn--pending' : ''
              } ${justSaved ? 'sp-send-btn--saved' : ''}`}
              aria-label={
                saveWhenUploaded
                  ? '图片传完后自动保存'
                  : saveMutation.isPending
                    ? '正在保存收藏'
                    : SAVE_LABEL
              }
              aria-busy={saveMutation.isPending || saveWhenUploaded}
              data-tooltip={
                saveWhenUploaded ? '图片传完后自动保存' : shortcutHintText(SAVE_LABEL, 'Enter')
              }
              data-tooltip-placement="right"
              disabled={saveDisabled}
              onClick={handleSubmit}
            >
              {saveMutation.isPending || saveWhenUploaded ? (
                <span key="saving" className="sp-icon-swap">
                  <Loader2 size={18} strokeWidth={2} className="sp-spin" aria-hidden="true" />
                </span>
              ) : justSaved ? (
                <span key="saved" className="sp-icon-swap">
                  <Check size={19} strokeWidth={2.6} aria-hidden="true" />
                </span>
              ) : (
                <span key="idle" className={sendIconSwappedRef.current ? 'sp-icon-swap' : undefined}>
                  {isAndroidWorkspace ? <ArrowUp size={19} strokeWidth={2.4} aria-hidden="true" /> : SAVE_LABEL}
                </span>
              )}
            </button>
          </div>
        }
      />
      </div>

      {showAiEntry && user && aiPlatformEnabled && aiTrialEligible &&
        (user.ai_enabled || !aiInviteDismissed) && (
        user.ai_enabled ? (
          aiExcluded ? (
            <div
              className="sp-composer-ai-bar sp-composer-ai-bar--active"
              role="status"
              aria-label="AI 自动整理状态"
            >
              <div className="sp-composer-ai-status">
                <span className="sp-ai-status-dot" aria-hidden="true" />
                <Sparkles size={13} strokeWidth={2} aria-hidden="true" />
                <span>AI 已开启（本条暂不参与）</span>
              </div>
              <Link to="/settings" className="sp-composer-ai-link">
                设置
              </Link>
            </div>
          ) : null
        ) : (
          <div
            className="sp-composer-ai-bar sp-composer-ai-bar--invite"
            role="region"
            aria-label="AI 自动整理入口"
          >
            <div className="sp-composer-ai-copy">
              <span className="sp-composer-ai-badge" aria-hidden="true">
                <Sparkles size={14} strokeWidth={2} />
              </span>
              <div className="sp-composer-ai-text">
                <strong>AI 自动整理</strong>
                <span>保存后自动提炼标题、摘要并推荐归属项目</span>
              </div>
            </div>
            <button
              type="button"
              className="sp-btn sp-btn--sm sp-btn--primary sp-ai-enable-btn"
              onClick={() => setAiConsentOpen(true)}
            >
              <Sparkles size={14} strokeWidth={2} aria-hidden="true" />
              <span>开启 AI 整理</span>
            </button>
            <button
              type="button"
              className="sp-btn--quiet sp-btn--icon sp-composer-ai-dismiss"
              aria-label="关闭 AI 整理提示"
              data-tooltip="不再提示，可在设置中开启"
              onClick={() => {
                dismissAiInvite(user.id);
                setAiInviteDismissed(true);
              }}
            >
              <X size={15} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        )
      )}

      <AIConsentModal open={aiConsentOpen} onClose={() => setAiConsentOpen(false)} />

      {onCancel && (
        <div className="sp-follow-up-sheet-actions">
          <button
            type="button"
            className="sp-btn sp-btn--sm"
            disabled={saveMutation.isPending}
            onClick={() => {
              if (hasLocalFiles && !window.confirm('取消后，未保存的图片需要重新选择。仍要取消吗？')) {
                return;
              }
              resetForm();
              onCancel();
            }}
          >
            取消
          </button>
        </div>
      )}
    </section>
  );
}
