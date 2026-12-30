import { compareEdit, contentOf, draftFromCollection, editPatch, reconcileEditImages, type EditChoices, type EditDraft } from '../lib/collectionEdit';
import { EditConflictFields } from '../components/EditConflictFields';
import { MoreProjectChoices, useProjectChoices } from '../components/ProjectChoices';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Ban,
  BookOpen,
  Check,
  History,
  ImageDown,
  ImagePlus,
  Loader2,
  Mail,
  MailOpen,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  Accepted,
  Attachment,
  Collection,
  Extraction,
  ExtractionList,
  ExpectedProjectSuggestion,
} from '../api/types';
import { ApiError, getFriendlyErrorMessage, isApiErrorCode } from '../api/errors';
import { AIConsentModal, allowsImageFiling, allowsWebArchive } from '../components/AIConsentModal';
import { ActionMenu } from '../components/ActionMenu';
import { AttachmentGallery } from '../components/AttachmentGallery';
import {
  ImageAnalysisPanel,
} from '../components/ImageAnalysisPanel';
import { LinkPreviewCard } from '../components/LinkPreviewCard';
import { Modal } from '../components/Modal';
import { PurgeConfirmModal } from '../components/PurgeConfirmModal';
import { ProjectSuggestionEvidence } from '../components/ProjectSuggestionEvidence';
import { RichTextEditor } from '../components/RichTextEditor';
import { SafeDocumentView } from '../components/SafeDocumentView';
import { EmptyState, ErrorBanner, LoadingState } from '../components/StateBlocks';
import { UploadQueueTray } from '../components/UploadQueueTray';
import { MentionPicker } from '../components/MentionPicker';
import { CollectionTags } from '../components/Tags';
import { CollectionThreadTimeline } from '../components/CollectionThreadTimeline';
import { FocusReader } from '../components/FocusReader';
import { ImageNotes } from '../components/ImageNotes';
import { SavedUrlHint } from '../components/SavedUrlHint';
import { ShareCard } from '../components/ShareCard';
import { useApi } from '../context/ApiContext';
import { useAuth } from '../context/AuthContext';
import { useFollowUp } from '../context/FollowUpContext';
import { useToast } from '../context/ToastContext';
import {
  MAX_TEXT_AND_INTENT_CHARS,
  extractFirstHttpUrl,
  countUnicodeChars,
  derivePlainText,
  inspectSparkDocumentSupport,
  isTextJustTheLink,
  isValidHttpUrl,
  withoutEdgeLinks,
} from '../lib/document';
import { isAndroidWorkspace } from '../lib/androidWorkspace';
import { SENTENCE_MAX } from '../lib/noteLayout';
import { applyReadReceipt } from '../lib/collectionReadState';
import { captureAuthSession, isSameAuthSession, type AuthSessionSnapshot } from '../lib/authSession';
import { confirmLeavingImageDraft, loadDraft, removeDraft, saveDraft, useBeforeUnloadWarning } from '../lib/drafts';
import { toFollowUpSourceFromCollection } from '../lib/followUp';
import { formatDateTime, formatRemainingTrashDays } from '../lib/format';
import { journalDate } from '../lib/journal';
import { generateIdempotencyKey } from '../lib/idempotency';
import { projectToneClass } from '../lib/projectTone';
import { RETURN_SCROLL_STATE } from '../lib/routeScroll';
import { MAX_ATTACHMENTS_PER_COLLECTION, useImageUploader } from '../lib/uploads';
import {
  classifyCollectionFiling,
  classifyOrganizationDisplay,
  getExpectedProjectSuggestion,
  isOrganizationActiveStatus,
  hasDiscardedOrganizationFields,
  retainedOrganizationDescription,
  generationStageReason,
  stageNameLabel,
  stageStatusLabel,
} from '../lib/organization';
import {
  purgeStatusDescription,
  purgeStatusLabel,
  resolvePurgeActionError,
  upsertAcceptedPurge,
} from '../lib/purge';

interface BackfillAttemptRecord {
  idempotencyKey: string;
  baseDecisionVersion: number;
  status: 'inflight' | 'succeeded' | 'stopped_conflict' | 'failed';
  errorMessage?: string;
  needsSyncOnMount?: boolean;
  promise?: Promise<void>;
}

function shouldKeepCachedCollection(prev: Collection, incoming: Collection): boolean {
  if (
    prev.decision_version > incoming.decision_version ||
    prev.content_version > incoming.content_version ||
    prev.resource_version > incoming.resource_version
  ) {
    return true;
  }
  if (
    prev.decision_version === incoming.decision_version &&
    (prev.content_version >= incoming.content_version ||
      prev.resource_version >= incoming.resource_version)
  ) {
    return true;
  }
  return false;
}

const backfillAttemptsByApi = new WeakMap<object, Map<string, BackfillAttemptRecord>>();
const lastBackfillUserByApi = new WeakMap<object, string>();
const MAX_BACKFILL_ATTEMPT_RECORDS = 50;

function getBackfillAttemptMap(api: object, userId: string): Map<string, BackfillAttemptRecord> {
  const prevUser = lastBackfillUserByApi.get(api);
  let map = backfillAttemptsByApi.get(api);
  if (!map) {
    map = new Map();
    backfillAttemptsByApi.set(api, map);
  }
  if (!userId || (prevUser && prevUser !== userId)) {
    map.clear();
  }
  if (userId) {
    lastBackfillUserByApi.set(api, userId);
  } else {
    lastBackfillUserByApi.delete(api);
  }
  if (map.size >= MAX_BACKFILL_ATTEMPT_RECORDS) {
    for (const [k, v] of map) {
      if (v.status !== 'inflight') {
        map.delete(k);
        if (map.size < MAX_BACKFILL_ATTEMPT_RECORDS) break;
      }
    }
  }
  return map;
}

function draftFields(draft: EditDraft, col: Collection) {
  const fields = [draft.manualTitle && '标题：' + draft.manualTitle, draft.intent && '用途：' + draft.intent,
    draft.originalUrl && '来源：' + draft.originalUrl];
  if (draft.keptAttachmentIds.length) fields.push('附件：' + draft.keptAttachmentIds.map(id =>
    col.attachments.find(a => a.id === id)?.filename ?? draft.attachmentNames?.[id] ?? '已移除附件 ' + id).join('、'));
  if (draft.images?.length) fields.push('新增图片：' + draft.images.map(image => image.name).join('、'));
  if (draft.additions?.length) fields.push('待保存关联：' + draft.additions.map(a => a.kind + a.name).join('、'));
  return fields.filter(Boolean);
}

/** The full-page route: reads the collection, return address and entry hints from the router. */
export function CollectionDetailPage() {
  const { id = '' } = useParams<{ id: string }>();
  const location = useLocation();
  const routeState = (location.state as { from?: string; edit?: boolean; fromReader?: boolean } | null) ?? null;
  return (
    <CollectionDetailView
      id={id}
      mode="page"
      backTo={routeState?.from || '/inbox'}
      autoEdit={Boolean(routeState?.edit)}
      fromReader={routeState?.fromReader}
      focusHash={location.hash}
      focusKey={location.key}
    />
  );
}

export interface CollectionDetailViewProps {
  id: string;
  /** `page` is the full-page route; `pane` is the wide-screen reading pane beside a list. */
  mode: 'page' | 'pane';
  /** Where 「返回」 goes in page mode, and the list a pane belongs to. */
  backTo: string;
  /** Closes the reading pane; required in pane mode. */
  onClose?: () => void;
  /** Open the editor once the collection has loaded. */
  autoEdit?: boolean;
  fromReader?: boolean;
  /** `#projects` or `#follow-up-thread` focuses that section; `focusKey` repeats it on each visit. */
  focusHash?: string;
  focusKey?: string;
}

export function CollectionDetailView({
  id,
  mode,
  backTo,
  onClose,
  autoEdit = false,
  fromReader = false,
  focusHash = '',
  focusKey,
}: CollectionDetailViewProps) {
  const api = useApi();
  const { user, aiTrialEligible, aiPlatformEnabled, purgeEnabled, urlExtractionEnabled, refreshSession } = useAuth();
  const { openFollowUp } = useFollowUp();
  const { pushToast } = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const userId = user?.id ?? '';
  const editDraftScope = `edit:${id}`;

  const [creatingTag, setCreatingTag] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [reading, setReading] = useState(false);
  const readerTrigger = useRef<HTMLButtonElement>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null);
  const verifyImageWrite = useRef(false);
  const openingImageDraft = useRef(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [conflictServerDoc, setConflictServerDoc] = useState<Collection | null>(null);
  const conflictHeadingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (conflictServerDoc) conflictHeadingRef.current?.focus();
  }, [conflictServerDoc]);
  const [editChoices, setEditChoices] = useState<EditChoices>({});
  const [editorResetToken, setEditorResetToken] = useState(0);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [selectedProjectToAdd, setSelectedProjectToAdd] = useState('');
  const [revisionsOpen, setRevisionsOpen] = useState(false);
  const [secondaryExpanded, setSecondaryExpanded] = useState(false);
  const [orgDetailsExpanded, setOrgDetailsExpanded] = useState(false);
  const [consentOpen, setConsentOpen] = useState(false);
  const [webArchiveConfirmOpen, setWebArchiveConfirmOpen] = useState(false);
  const [webArchiveRecoveryConfirmOpen, setWebArchiveRecoveryConfirmOpen] = useState(false);
  const [orgActionError, setOrgActionError] = useState<string | null>(null);
  const [backfillState, setBackfillState] = useState<'idle' | 'applying' | 'failed' | 'stopped_conflict'>('idle');
  const [backfillError, setBackfillError] = useState<string | null>(null);
  const [urlRefreshError, setUrlRefreshError] = useState<string | null>(null);
  const [purgeConfirmOpen, setPurgeConfirmOpen] = useState(false);
  const [purgeError, setPurgeError] = useState<string | null>(null);
  const [acceptedPurge, setAcceptedPurge] = useState<Accepted | null>(null);
  const [checkingPurgeStatus, setCheckingPurgeStatus] = useState(false);

  const autoReadMarkedRef = useRef<string | null>(null);
  const autoEditOpenedRef = useRef<string | null>(null);
  const editFileInputRef = useRef<HTMLInputElement | null>(null);
  const manualProjectSelectRef = useRef<HTMLSelectElement | null>(null);
  const activeUserIdRef = useRef(userId);
  activeUserIdRef.current = userId;
  const activeCollectionIdRef = useRef(id);
  activeCollectionIdRef.current = id;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (!userId) {
      getBackfillAttemptMap(api, '');
    }
  }, [api, userId]);
  const orgRetryKeyRef = useRef<string>(generateIdempotencyKey());
  const orgRetryContextRef = useRef<string>('');
  const webArchiveKeyRef = useRef<string>(generateIdempotencyKey());
  const recoverySubmittingRef = useRef(false);
  const recoveryAttemptRef = useRef<{
    userId: string;
    collectionId: string;
    runId: string;
    decisionVersion: number;
    key: string;
  } | null>(null);
  const urlRetryKeyRef = useRef<string>(generateIdempotencyKey());
  const urlRetryContextRef = useRef<string>('');
  const purgeKeyRef = useRef<{ version: number; key: string } | null>(null);
  const editUploader = useImageUploader(api, {
    existingCount: editDraft?.keptAttachmentIds.length ?? 0,
    accountKey: userId,
  });

  const editImages = useMemo(() => editUploader.items.map(image => ({
    name: image.name, size: image.size, uploadId: image.restored || image.status === 'ready' ? image.uploadId : undefined,
  })), [editUploader.items]);
  const differences = conflictServerDoc && editDraft ? compareEdit(editDraft, contentOf(conflictServerDoc), editChoices, editImages) : [];
  const unresolved = differences.some(row => row.selectable && !row.choice);
  const useNewImages = !conflictServerDoc || differences.some(row => row.field === 'uploads' && row.choice === 'local');

  const collectionQuery = useQuery({
    queryKey: ['collection', id],
    queryFn: ({ signal }) => api.getCollection(id, signal),
    enabled: Boolean(id),
  });

  const hasCollection = !!collectionQuery.data;
  useEffect(() => {
    if (!hasCollection) return;
    if (fromReader) {
      readerTrigger.current?.focus({ preventScroll: true });
    } else if (focusHash === '#projects') {
      document.getElementById('collection-projects')?.focus();
    } else if (focusHash === '#follow-up-thread') {
      const el = document.getElementById('follow-up-thread');
      el?.scrollIntoView?.({ block: 'start' });
      el?.focus();
    }
  }, [hasCollection, id, focusKey, focusHash, fromReader]);

  const purgeStatusQuery = useQuery({
    queryKey: ['collection-purge', id],
    queryFn: () => api.getCollectionPurgeStatus(id),
    enabled:
      Boolean(id) &&
      collectionQuery.isError &&
      isApiErrorCode(collectionQuery.error, 'not_found') &&
      !acceptedPurge,
    retry: false,
  });

  useEffect(() => {
    setAcceptedPurge(null);
    setPurgeError(null);
    setPurgeConfirmOpen(false);
    setCheckingPurgeStatus(false);
    setOrgDetailsExpanded(false);
    setBackfillState('idle');
    setBackfillError(null);
    purgeKeyRef.current = null;
  }, [id, userId]);

  const extractionsQuery = useQuery({
    queryKey: ['collection-extractions', id],
    queryFn: () => api.getExtractions(id),
    enabled:
      Boolean(id) &&
      Boolean(collectionQuery.data) &&
      (secondaryExpanded ||
        (!collectionQuery.data?.deleted_at &&
          (Boolean(collectionQuery.data?.original_url) ||
            (collectionQuery.data?.attachments.length ?? 0) > 0))),
  });

  const imageAnalysisQuery = useQuery({
    queryKey: ['me', 'image-analysis'],
    queryFn: () => api.getImageAnalysisPreferences(),
    enabled:
      Boolean(userId) &&
      Boolean(collectionQuery.data) &&
      !collectionQuery.data?.deleted_at &&
      (collectionQuery.data?.attachments.length ?? 0) > 0,
  });

  const projectsQuery = useProjectChoices();

  const needsDraftRevision = !!(isEditing && conflictServerDoc && editDraft && !editDraft.base);
  const revisionsQuery = useQuery({
    queryKey: ['collection-revisions', id],
    queryFn: () => api.listRevisions(id, { limit: 30 }),
    enabled: (revisionsOpen || needsDraftRevision) && Boolean(id),
  });

  useEffect(() => {
    if (!needsDraftRevision) return;
    const revision = revisionsQuery.data?.items.find(item => item.content_version === editDraft?.baseContentVersion);
    if (!revision) return;
    setEditDraft(draft => draft && !draft.base && draft.baseContentVersion === revision.content_version
      ? { ...draft, base: { document: revision.document, manualTitle: revision.manual_title ?? '', intent: revision.intent,
          originalUrl: revision.original_url ?? '', keptAttachmentIds: revision.attachment_ids } }
      : draft);
    setEditChoices({});
  }, [needsDraftRevision, revisionsQuery.data, editDraft?.baseContentVersion]);

  const collection = collectionQuery.data;
  const documentText = useMemo(() => {
    const support = inspectSparkDocumentSupport(collection?.document);
    return support.supported ? derivePlainText(support.document).trim() : null;
  }, [collection?.document]);

  const matchedUrlExtraction = useMemo(() => {
    if (!collection || collection.deleted_at || !collection.original_url) return null;
    const items = extractionsQuery.data?.items ?? [];
    return (
      items.find(
        (ext) =>
          ext.source_kind === 'url' &&
          ext.source_id === collection.original_url &&
          ext.content_version === collection.content_version,
      ) ?? null
    );
  }, [collection, extractionsQuery.data?.items]);

  useEffect(() => {
    const nextContext = `${id}:${collection?.content_version ?? ''}:${collection?.original_url ?? ''}:${matchedUrlExtraction?.id ?? ''}`;
    if (urlRetryContextRef.current && urlRetryContextRef.current !== nextContext) {
      urlRetryKeyRef.current = generateIdempotencyKey();
      setUrlRefreshError(null);
    }
    urlRetryContextRef.current = nextContext;
  }, [id, collection?.content_version, collection?.original_url, matchedUrlExtraction?.id]);

  useEffect(() => {
    webArchiveKeyRef.current = generateIdempotencyKey();
    setWebArchiveConfirmOpen(false);
    setWebArchiveRecoveryConfirmOpen(false);
    recoverySubmittingRef.current = false;
    recoveryAttemptRef.current = null;
  }, [
    id,
    userId,
    collection?.content_version,
    collection?.decision_version,
    collection?.organization.run_id,
    collection?.organization.status,
  ]);

  const hasWebArchiveConsent = Boolean(user?.ai_enabled && allowsWebArchive(user.ai_consent_version));
  const backfillRunToken = collection
    ? `${collection.organization.run_id ?? `cv${collection.content_version}`}`
    : '';
  const backfillAttemptKey = collection && userId ? `${userId}:${collection.id}:${backfillRunToken}` : '';

  const runBackfillApply = (
    record: BackfillAttemptRecord,
    targetCollectionId: string,
    targetUserId: string,
  ) => {
    const promise = api
      .applyWebArchiveProject(
        targetCollectionId,
        { base_decision_version: record.baseDecisionVersion },
        record.idempotencyKey,
      )
      .then((updated) => {
        record.status = 'succeeded';
        record.errorMessage = undefined;
        if (
          !mountedRef.current ||
          !activeUserIdRef.current ||
          activeUserIdRef.current !== targetUserId
        ) {
          record.needsSyncOnMount = true;
          return;
        }
        let keptNewerCache = false;
        queryClient.setQueryData<Collection>(['collection', targetCollectionId], (prev) => {
          if (prev && shouldKeepCachedCollection(prev, updated)) {
            keptNewerCache = true;
            return prev;
          }
          return updated;
        });
        if (keptNewerCache) {
          void queryClient.invalidateQueries({
            queryKey: ['collection', targetCollectionId],
            exact: true,
          });
        }
        void queryClient.invalidateQueries({ queryKey: ['collections'] });
        void queryClient.invalidateQueries({ queryKey: ['projects'] });
        void queryClient.invalidateQueries({ queryKey: ['project'] });
        void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
        void queryClient.invalidateQueries({ queryKey: ['tags'] });
        if (activeCollectionIdRef.current === targetCollectionId) {
          setBackfillState('idle');
          setBackfillError(null);
          setOrgActionError(null);
        }
      })
      .catch((err) => {
        const isTerminalConflictOrAuth =
          isApiErrorCode(err, 'decision_conflict') ||
          isApiErrorCode(err, 'project_backfill_unavailable') ||
          isApiErrorCode(err, 'collection_in_trash') ||
          isApiErrorCode(err, 'web_archive_consent_required') ||
          isApiErrorCode(err, 'ai_excluded') ||
          isApiErrorCode(err, 'not_found');

        if (isTerminalConflictOrAuth) {
          record.status = 'stopped_conflict';
          record.errorMessage = undefined;
          if (
            !mountedRef.current ||
            !activeUserIdRef.current ||
            activeUserIdRef.current !== targetUserId
          ) {
            record.needsSyncOnMount = true;
            return;
          }
          void queryClient.invalidateQueries({
            queryKey: ['collection', targetCollectionId],
            exact: true,
          });
          if (isApiErrorCode(err, 'web_archive_consent_required')) {
            void refreshSession();
          }
          if (activeCollectionIdRef.current === targetCollectionId) {
            setBackfillState('stopped_conflict');
            setBackfillError(null);
          }
          return;
        }

        record.status = 'failed';
        record.errorMessage = getFriendlyErrorMessage(err);
        if (
          mountedRef.current &&
          activeUserIdRef.current === targetUserId &&
          activeCollectionIdRef.current === targetCollectionId
        ) {
          setBackfillState('failed');
          setBackfillError(record.errorMessage);
        }
      })
      .finally(() => {
        record.promise = undefined;
      });

    record.promise = promise;
  };

  useEffect(() => {
    if (!userId || !collection || collection.id !== id || !backfillAttemptKey) return;
    if (
      collection.deleted_at ||
      collection.ai_excluded ||
      isOrganizationActiveStatus(collection.organization.status)
    ) {
      return;
    }
    if (!user?.ai_enabled || !hasWebArchiveConsent || !aiPlatformEnabled || !aiTrialEligible) {
      return;
    }
    const isSettledNoMatch =
      (collection.organization.status === 'succeeded' ||
        collection.organization.status === 'partial') &&
      collection.organization.web_archive_status === 'no_match';
    if (!isSettledNoMatch || hasDiscardedOrganizationFields(collection.organization) || collection.organization.project_backfill_available !== true) {
      return;
    }

    const attempts = getBackfillAttemptMap(api, userId);
    const existing = attempts.get(backfillAttemptKey);
    if (existing) {
      if (existing.needsSyncOnMount && existing.status !== 'inflight') {
        existing.needsSyncOnMount = false;
        void queryClient.invalidateQueries({ queryKey: ['collection', collection.id], exact: true });
        if (existing.status === 'succeeded') {
          void queryClient.invalidateQueries({ queryKey: ['collections'] });
          void queryClient.invalidateQueries({ queryKey: ['projects'] });
          void queryClient.invalidateQueries({ queryKey: ['project'] });
          void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
        }
      }
      if (existing.status === 'inflight') {
        setBackfillState('applying');
        existing.promise?.then(() => {
          if (
            mountedRef.current &&
            activeUserIdRef.current === userId &&
            activeCollectionIdRef.current === collection.id
          ) {
            if (existing.status === 'failed') {
              setBackfillState('failed');
              setBackfillError(existing.errorMessage ?? null);
            } else if (existing.status === 'stopped_conflict') {
              setBackfillState('stopped_conflict');
              setBackfillError(null);
            } else {
              setBackfillState('idle');
              setBackfillError(null);
            }
          }
        });
      } else if (existing.status === 'failed') {
        setBackfillState('failed');
        setBackfillError(existing.errorMessage ?? null);
      } else if (existing.status === 'stopped_conflict') {
        setBackfillState('stopped_conflict');
        setBackfillError(null);
      }
      return;
    }

    const record: BackfillAttemptRecord = {
      idempotencyKey: generateIdempotencyKey(),
      baseDecisionVersion: collection.decision_version,
      status: 'inflight',
    };
    attempts.set(backfillAttemptKey, record);
    setBackfillState('applying');
    setBackfillError(null);
    runBackfillApply(record, collection.id, userId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    api,
    userId,
    id,
    backfillAttemptKey,
    collection?.deleted_at,
    collection?.ai_excluded,
    collection?.organization.status,
    collection?.organization.web_archive_status,
    collection?.organization.project_backfill_available,
    collection?.organization.error_code,
    user?.ai_enabled,
    hasWebArchiveConsent,
    aiPlatformEnabled,
    aiTrialEligible,
  ]);

  const readAdvance = useRef<{ from: number; to: number } | null>(null);
  const resourceWriteScope = { id: `collection-state:${userId}:${id}` };
  const readMutation = useMutation({
    scope: resourceWriteScope,
    onMutate: () => captureAuthSession(),
    mutationFn: async ({ read }: { read: boolean; automatic?: boolean }) => {
      const before = queryClient.getQueryData<Collection>(['collection', id]);
      const updated = await api.setReadState(id, { read });
      if (before && updated.resource_version === before.resource_version + 1 &&
          Boolean(before.read_at) !== read) {
        readAdvance.current = { from: before.resource_version, to: updated.resource_version };
      }
      return updated;
    },
    onSuccess: (updated, _intent, session) => {
      if (!isSameAuthSession(session)) return;
      applyReadReceipt(queryClient, updated);
      void queryClient.invalidateQueries({ queryKey: ['collections'] });
      void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
    },
    onError: (error, intent) => {
      if (!intent.automatic) pushToast({ message: getFriendlyErrorMessage(error), tone: 'error' });
    },
  });
  const { mutate: setRead } = readMutation;
  const displayedRead = readMutation.isPending ? readMutation.variables.read : Boolean(collection?.read_at);

  useEffect(() => {
    if (!collection || autoReadMarkedRef.current === collection.id) return;
    autoReadMarkedRef.current = collection.id;
    if (!collection.read_at && !collection.deleted_at) setRead({ read: true, automatic: true });
  }, [collection, setRead]);

  const orgRetryContext = collection
    ? `${collection.id}:${collection.content_version}:${collection.ai_excluded ? '1' : '0'}`
    : '';
  useEffect(() => {
    if (orgRetryContext && orgRetryContextRef.current !== orgRetryContext) {
      orgRetryContextRef.current = orgRetryContext;
      orgRetryKeyRef.current = generateIdempotencyKey();
    }
  }, [orgRetryContext]);

  useBeforeUnloadWarning(isEditing && Boolean(editDraft));

  useEffect(() => {
    if (!userId || !isEditing || !editDraft) return;
    const result = saveDraft(userId, editDraftScope, { ...editDraft, images: editImages });
    if (!result.ok) setEditError(result.error ?? '本地草稿未保存，请复制内容后再离开。');
  }, [userId, editDraftScope, isEditing, editDraft, editImages]);

  const ownsEdit = (session: AuthSessionSnapshot) =>
    mountedRef.current && activeCollectionIdRef.current === id && isSameAuthSession(session);

  const finishEdit = (updated: Collection, message: string) => {
    verifyImageWrite.current = false;
    editUploader.clearAll();
    queryClient.setQueryData(['collection', id], updated);
    setIsEditing(false);
    setEditDraft(null);
    setConflictServerDoc(null);
    setEditError(null);
    removeDraft(userId, editDraftScope);
    pushToast({ message });
    void queryClient.invalidateQueries({ queryKey: ['tags'] });
    void queryClient.invalidateQueries({ queryKey: ['collections'] });
    queryClient.removeQueries({ queryKey: ['collections-command'] });
    void queryClient.invalidateQueries({ queryKey: ['collection-extractions', id] });
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
    void queryClient.invalidateQueries({ queryKey: ['project'] });
    void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
  };

  const startEditing = async (col: Collection) => {
    if (openingImageDraft.current || documentText === null) return;
    const restored = loadDraft<EditDraft>(userId, editDraftScope);
    if (restored.error) { pushToast({ message: restored.error, tone: 'error' }); return; }
    verifyImageWrite.current = false;
    const stored = restored.data;
    const session = captureAuthSession();
    let checkedImages = false;
    if (stored?.images?.length || stored?.savedUploadIds?.length) {
      openingImageDraft.current = true;
      try {
        col = await api.getCollection(id);
        if (!ownsEdit(session) || col.id !== id) return;
        queryClient.setQueryData(['collection', id], col);
        if (col.deleted_at) return;
        checkedImages = true;
      } catch (err) {
        if (!ownsEdit(session)) return;
        if (err instanceof ApiError && [401, 403, 404, 410].includes(err.status)) {
          setEditError(getFriendlyErrorMessage(err));
          pushToast({ message: getFriendlyErrorMessage(err), tone: 'error' });
          return;
        }
        verifyImageWrite.current = true;
      } finally {
        openingImageDraft.current = false;
      }
    }
    if (checkedImages && !inspectSparkDocumentSupport(col.document).supported) return;
    const fresh = draftFromCollection(col);
    let draft = restored.data ? { ...restored.data,
      base: restored.data.base ?? (restored.data.baseContentVersion === col.content_version ? fresh.base : undefined),
    } : fresh;
    if (checkedImages) {
      const result = reconcileEditImages(draft, draft.images ?? [], col);
      if (result.complete) { finishEdit(col, '图片已保存'); return; }
      draft = result.draft;
    }
    editUploader.restoreDraftImages(draft.images);
    setEditDraft(draft);
    setEditChoices({});
    setConflictServerDoc(restored.data && restored.data.baseContentVersion !== col.content_version ? col : null);
    setEditError(null);
    setEditorResetToken((n) => n + 1);
    setIsEditing(true);
  };

  useEffect(() => {
    if (
      autoEdit &&
      collection &&
      !collection.deleted_at &&
      autoEditOpenedRef.current !== collection.id
    ) {
      autoEditOpenedRef.current = collection.id;
      startEditing(collection);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoEdit, collection?.id]);

  const cancelEditing = (keepDraft = false) => {
    if (keepDraft && editDraft) {
      if (editUploader.items.length && !confirmLeavingImageDraft()) return;
      const result = saveDraft(userId, editDraftScope, { ...editDraft, images: editImages });
      if (!result.ok) { setEditError(result.error ?? '草稿尚未保存。'); return; }
    }
    editUploader.clearAll();
    setIsEditing(false);
    setEditDraft(null);
    setConflictServerDoc(null);
    setEditError(null);
    if (!keepDraft) removeDraft(userId, editDraftScope);
  };

  const editCharCount = useMemo(() => {
    if (!editDraft) return 0;
    return (
      countUnicodeChars(derivePlainText(editDraft.document)) +
      countUnicodeChars(editDraft.intent)
    );
  }, [editDraft]);

  const showEditComparison = (latest: Collection, draft: EditDraft) => {
    queryClient.setQueryData(['collection', id], latest);
    const result = reconcileEditImages(draft, editImages, latest);
    verifyImageWrite.current = false;
    if (result.complete) {
      finishEdit(latest, '图片已保存');
      return;
    }
    editUploader.recheckReadyUploads(result.savedUploadIds);
    setEditDraft(result.draft);
    setEditChoices({});
    setConflictServerDoc(latest);
    setEditError(null);
  };

  const saveEditMutation = useMutation({
    mutationFn: async ({ session, overrideBaseVersion }: { session: AuthSessionSnapshot; overrideBaseVersion?: number }) => {
      const checkOwner = () => {
        if (!ownsEdit(session)) throw new DOMException('会话已更改', 'AbortError');
      };
      checkOwner();
      if (!editDraft || !collection) throw new Error('编辑状态不可用');
      const conflict = overrideBaseVersion !== undefined ? conflictServerDoc : null;
      if (overrideBaseVersion !== undefined && conflict?.content_version !== overrideBaseVersion) throw new Error('请重新核对云端版本。');
      if (verifyImageWrite.current) {
        const latest = await api.getCollection(id);
        checkOwner();
        if (latest.id !== id || latest.deleted_at) throw new Error('无法核对当前收藏，本地草稿已保留。');
        if (latest.content_version !== (overrideBaseVersion ?? editDraft.baseContentVersion)) {
          showEditComparison(latest, editDraft);
          return null;
        }
        verifyImageWrite.current = false;
      }
      const reference = conflict ? contentOf(conflict) : editDraft.base ?? contentOf(collection);
      const rows = compareEdit(editDraft, reference, conflict ? editChoices : {}, editImages);
      if (rows.some(row => row.selectable && !row.choice)) throw new Error('请先选择要保留的字段。');
      const fields = new Set(rows.filter(row => row.choice === 'local').map(row => row.field));
      const patch = editPatch(editDraft, fields, overrideBaseVersion ?? editDraft.baseContentVersion, editUploader.readyUploadIds);
      const plain = derivePlainText(patch.document ?? reference.document);
      if (countUnicodeChars(plain) + countUnicodeChars(patch.intent ?? reference.intent) > MAX_TEXT_AND_INTENT_CHARS) {
        throw new Error(`正文与用途说明合计不能超过 ${MAX_TEXT_AND_INTENT_CHARS} 字`);
      }
      const url = patch.original_url ?? reference.originalUrl;
      if (url && !isValidHttpUrl(url)) throw new Error('来源网址仅支持无凭据的 http:// 或 https:// 地址');
      if (fields.has('uploads') && (editUploader.hasInFlight || editUploader.hasFailed)) {
        throw new Error('请等待图片就绪，或移除后重新选择。');
      }
      const imageCount = (patch.attachment_ids ?? reference.keptAttachmentIds).length + (patch.upload_ids?.length ?? 0);
      if (!plain.trim() && !url && !imageCount) throw new Error('正文、有效网址或图片附件至少保留一项');
      if (imageCount > MAX_ATTACHMENTS_PER_COLLECTION) throw new Error(`合并后最多保留 ${MAX_ATTACHMENTS_PER_COLLECTION} 张图片，请重新选择。`);

      const additions = editDraft.additions ?? [];
      verifyImageWrite.current = !!patch.upload_ids?.length;
      let saved = !conflict && Object.keys(patch).length === 1 && additions.length ? collection :
        await api.updateCollection(collection.id, patch);
      checkOwner();
      verifyImageWrite.current = false;
      if (!additions.length) return saved;
      let remaining = additions;
      let version = editDraft.baseDecisionVersion ?? collection.decision_version;
      try {
        for (const kind of ['@', '#'] as const) {
          const operations = remaining.filter(a => a.kind === kind).map(a => ({ id: a.id, action: 'include' as const }));
          if (!operations.length) continue;
          const request = { base_decision_version: version, operations };
          saved = kind === '@' ? await api.updateProjectDecisions(id, request) : await api.updateTagDecisions(id, request);
          checkOwner();
          version = saved.decision_version;
          remaining = remaining.filter(a => a.kind !== kind);
        }
      } catch (err) {
        checkOwner();
        queryClient.setQueryData(['collection', id], saved);
        const actual = await collectionQuery.refetch();
        checkOwner();
        editUploader.clearAll();
        setConflictServerDoc(null);
        setEditChoices({});
        setEditDraft({ ...draftFromCollection(saved), additions: remaining,
          baseDecisionVersion: actual.data?.decision_version ?? version });
        setEditorResetToken(n => n + 1);
        throw new Error('正文已保存，部分关联尚未保存。请核对关联后重试。' + getFriendlyErrorMessage(err));
      }
      return saved;
    },
    onSuccess: (updated, { session }) => {
      if (updated && ownsEdit(session)) finishEdit(updated, '已保存修改');
    },
    onError: async (err, { session, overrideBaseVersion }) => {
      if (!ownsEdit(session) || !editDraft) return;
      setEditError(getFriendlyErrorMessage(err));
      const stale = isApiErrorCode(err, 'content_conflict');
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) verifyImageWrite.current = false;
      if (!stale && !verifyImageWrite.current) return;
      try {
        const latest = await api.getCollection(id);
        if (!ownsEdit(session) || latest.id !== id || latest.deleted_at) return;
        if (latest.content_version !== (overrideBaseVersion ?? editDraft.baseContentVersion)) {
          showEditComparison(latest, editDraft);
        } else {
          verifyImageWrite.current = false;
        }
      } catch {
        if (ownsEdit(session)) {
          verifyImageWrite.current = true;
          setEditError('暂时无法核对云端版本，草稿已保留。恢复连接后可再次保存。');
        }
      }
    },
  });

  const projectDecisionMutation = useMutation({
    mutationFn: (params: {
      baseVersion: number;
      projectId: string;
      action: 'include' | 'exclude' | 'reset';
      expectedSuggestion?: ExpectedProjectSuggestion;
    }) =>
      api.updateProjectDecisions(id, {
        base_decision_version: params.baseVersion,
        operations: [{ id: params.projectId, action: params.action, expected_suggestion: params.expectedSuggestion }],
      }),
    onSuccess: (updated) => {
      setDecisionError(null);
      queryClient.setQueryData(['collection', id], updated);
      void queryClient.invalidateQueries({ queryKey: ['collections'] });
      void queryClient.invalidateQueries({ queryKey: ['collection-extractions', id] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      void queryClient.invalidateQueries({ queryKey: ['project'] });
      void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
    },
    onError: async (err) => {
      setDecisionError(getFriendlyErrorMessage(err));
      if (isApiErrorCode(err, 'decision_conflict') || isApiErrorCode(err, 'suggestion_conflict')) {
        const latest = await api.getCollection(id);
        queryClient.setQueryData(['collection', id], latest);
      }
    },
  });

  const trashMutation = useMutation({
    scope: resourceWriteScope,
    mutationFn: async (visibleVersion: number) => {
      const session = captureAuthSession();
      const advance = readAdvance.current;
      const version = advance?.from === visibleVersion ? advance.to : visibleVersion;
      const trashed = await api.trashCollection(id, { base_resource_version: version });
      return { trashed, session };
    },
    onSuccess: ({ trashed, session }) => {
      if (!isSameAuthSession(session)) return;
      void queryClient.invalidateQueries({ queryKey: ['tags'] });
      void queryClient.invalidateQueries({ queryKey: ['collections'] });
      void queryClient.invalidateQueries({ queryKey: ['collection-extractions', id] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      void queryClient.invalidateQueries({ queryKey: ['project'] });
      void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
      void queryClient.invalidateQueries({ queryKey: ['collection-thread'] });
      pushToast({
        message: '已移入回收站',
        actionLabel: '撤销',
        onAction: async () => {
          const actionSession = captureAuthSession();
          try {
            await api.restoreCollection(id, { base_resource_version: trashed.resource_version });
            if (!isSameAuthSession(actionSession)) return;
            void queryClient.invalidateQueries({ queryKey: ['collections'] });
            void queryClient.invalidateQueries({ queryKey: ['collection', id] });
            void queryClient.invalidateQueries({ queryKey: ['collection-thread'] });
            void queryClient.invalidateQueries({ queryKey: ['projects'] });
            void queryClient.invalidateQueries({ queryKey: ['project'] });
            void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
            void queryClient.invalidateQueries({ queryKey: ['tags'] });
            pushToast({ message: '已恢复收藏' });
          } catch (restoreErr) {
            if (!isSameAuthSession(actionSession)) return;
            pushToast({ message: getFriendlyErrorMessage(restoreErr), tone: 'error' });
            void queryClient.invalidateQueries({ queryKey: ['collections'] });
            void queryClient.invalidateQueries({ queryKey: ['collection', id] });
          }
        },
      });
      if (mountedRef.current) {
        // A pane closes in place: its list is still on screen and drops the card itself.
        if (mode === 'pane') onClose?.();
        else navigate(backTo, { state: RETURN_SCROLL_STATE });
      }
    },
    onError: (err) => {
      if (!mountedRef.current || activeUserIdRef.current !== userId) return;
      pushToast({ message: getFriendlyErrorMessage(err), tone: 'error' });
      if (isApiErrorCode(err, 'resource_conflict') || isApiErrorCode(err, 'not_found')) {
        void queryClient.invalidateQueries({ queryKey: ['collection', id] });
        void queryClient.invalidateQueries({ queryKey: ['collections'] });
      }
    },
  });

  const restoreMutation = useMutation({
    mutationFn: async () => {
      if (!collection) throw new Error('收藏不存在');
      const session = captureAuthSession();
      const restored = await api.restoreCollection(id, {
        base_resource_version: collection.resource_version,
      });
      return { restored, session };
    },
    onSuccess: ({ restored, session }) => {
      if (!isSameAuthSession(session)) return;
      void queryClient.invalidateQueries({ queryKey: ['tags'] });
      setPurgeError(null);
      queryClient.setQueryData(['collection', id], restored);
      void queryClient.invalidateQueries({ queryKey: ['collection-extractions', id] });
      void queryClient.invalidateQueries({ queryKey: ['collection-thread'] });
      void queryClient.invalidateQueries({ queryKey: ['collections'] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      void queryClient.invalidateQueries({ queryKey: ['project'] });
      void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
      pushToast({ message: '已从回收站恢复' });
    },
    onError: (err) => {
      if (!mountedRef.current || activeUserIdRef.current !== userId) return;
      const msg = getFriendlyErrorMessage(err);
      setPurgeError(msg);
      pushToast({ message: msg, tone: 'error' });
      if (isApiErrorCode(err, 'resource_conflict') || isApiErrorCode(err, 'not_found')) {
        void queryClient.invalidateQueries({ queryKey: ['collection', id] });
      }
    },
  });

  const purgeMutation = useMutation({
    mutationFn: async () => {
      if (!collection) throw new Error('收藏不存在');
      const session = captureAuthSession();
      if (!purgeKeyRef.current || purgeKeyRef.current.version !== collection.resource_version) {
        purgeKeyRef.current = {
          version: collection.resource_version,
          key: generateIdempotencyKey(),
        };
      }
      const accepted = await api.purgeCollection(
        id,
        { base_resource_version: collection.resource_version },
        purgeKeyRef.current.key,
      );
      return { accepted, session };
    },
    onSuccess: ({ accepted, session }) => {
      if (session.userId) {
        upsertAcceptedPurge(session.userId, {
          collectionId: id,
          operationId: accepted.operation_id,
          status: accepted.status,
        });
      }
      if (!mountedRef.current || !isSameAuthSession(session)) return;
      purgeKeyRef.current = null;
      setPurgeError(null);
      setPurgeConfirmOpen(false);
      setAcceptedPurge(accepted);
      queryClient.setQueryData(['collection-purge', id], accepted);
      void queryClient.invalidateQueries({ queryKey: ['collections'] });
      void queryClient.invalidateQueries({ queryKey: ['collection-thread'] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      void queryClient.invalidateQueries({ queryKey: ['project'] });
      void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
      pushToast({
        message: accepted.status === 'completed' ? '已永久删除收藏' : '已受理永久删除，正在清理',
      });
    },
    onError: (err) => {
      if (!mountedRef.current || activeUserIdRef.current !== userId) return;
      const resolved = resolvePurgeActionError(err);
      setPurgeError(resolved.message);
      setPurgeConfirmOpen(false);
      if (resolved.shouldRefresh) {
        void queryClient.invalidateQueries({ queryKey: ['collection', id] });
        void queryClient.invalidateQueries({ queryKey: ['collections'] });
      }
    },
  });

  async function handleRefreshDetailPurgeStatus() {
    const session = captureAuthSession();
    setCheckingPurgeStatus(true);
    setPurgeError(null);
    try {
      const latest = await api.getCollectionPurgeStatus(id);
      if (session.userId) {
        upsertAcceptedPurge(session.userId, {
          collectionId: id,
          operationId: latest.operation_id,
          status: latest.status,
        });
      }
      if (!mountedRef.current || !isSameAuthSession(session)) return;
      setAcceptedPurge(latest);
      queryClient.setQueryData(['collection-purge', id], latest);
    } catch (err) {
      if (!mountedRef.current || !isSameAuthSession(session)) return;
      setPurgeError(getFriendlyErrorMessage(err));
    } finally {
      if (mountedRef.current && isSameAuthSession(session)) {
        setCheckingPurgeStatus(false);
      }
    }
  }

  const aiExclusionMutation = useMutation({
    mutationFn: (excluded: boolean) => api.setAIExclusion(id, { excluded }),
    onSuccess: (updated) => {
      setOrgActionError(null);
      queryClient.setQueryData(['collection', id], updated);
      void queryClient.invalidateQueries({ queryKey: ['collections'] });
      queryClient.removeQueries({ queryKey: ['collections-command'] });
      void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
      pushToast({
        message: updated.ai_excluded
          ? '已将该条排除在 AI 整理之外'
          : '已允许这条参与 AI 整理',
      });
    },
    onError: (err) => setOrgActionError(getFriendlyErrorMessage(err)),
  });

  const restartOrgMutation = useMutation({
    mutationFn: () => api.restartOrganization(id, orgRetryKeyRef.current),
    onSuccess: async (org) => {
      setOrgActionError(null);
      orgRetryKeyRef.current = generateIdempotencyKey();
      if (isOrganizationActiveStatus(org.status)) pushToast({ message: '整理请求已受理' });
      // An SSE notification can arrive before this request returns. Read the current run and its suggestions.
      await collectionQuery.refetch();
      void queryClient.invalidateQueries({ queryKey: ['collections'] });
      void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
    },
    onError: (err) => {
      setOrgActionError(isApiErrorCode(err, 'image_material_consent_required')
        ? '尚未授权使用图片识别结果。请确认整理授权后重试。' : getFriendlyErrorMessage(err));
      if (isApiErrorCode(err, 'image_material_consent_required')) {
        void collectionQuery.refetch();
        void imageAnalysisQuery.refetch();
        if (aiTrialEligible && aiPlatformEnabled) setConsentOpen(true);
      }
    },
  });

  const archiveWebMutation = useMutation({
    mutationFn: () => api.archiveWebCollection(id, webArchiveKeyRef.current),
    onSuccess: async (org) => {
      setOrgActionError(null);
      setWebArchiveConfirmOpen(false);
      webArchiveKeyRef.current = generateIdempotencyKey();
      if (isOrganizationActiveStatus(org.status)) {
        pushToast({ message: '网页归类请求已受理' });
      }
      await collectionQuery.refetch();
      void queryClient.invalidateQueries({ queryKey: ['collections'] });
      void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
    onError: (err) => {
      if (isApiErrorCode(err, 'web_archive_consent_required')) {
        setOrgActionError(getFriendlyErrorMessage(err));
        void collectionQuery.refetch();
        if (aiTrialEligible && aiPlatformEnabled) setConsentOpen(true);
        return;
      }
      setOrgActionError(getFriendlyErrorMessage(err));
    },
  });

  const recoverWebMutation = useMutation({
    retry: false,
    networkMode: 'always',
    mutationFn: (vars: {
      userId: string;
      collectionId: string;
      runId: string;
      baseDecisionVersion: number;
      key: string;
    }) =>
      api.recoverWebArchive(
        vars.collectionId,
        { run_id: vars.runId, base_decision_version: vars.baseDecisionVersion },
        vars.key,
      ),
    onSuccess: async (org, vars) => {
      if (
        recoveryAttemptRef.current?.userId === vars.userId &&
        recoveryAttemptRef.current?.collectionId === vars.collectionId &&
        recoveryAttemptRef.current?.runId === vars.runId &&
        recoveryAttemptRef.current?.key === vars.key
      ) {
        recoveryAttemptRef.current = null;
      }
      const isSameUser =
        mountedRef.current &&
        Boolean(activeUserIdRef.current) &&
        activeUserIdRef.current === vars.userId;
      if (!isSameUser) return;

      const isCurrentTarget = activeCollectionIdRef.current === vars.collectionId;
      void queryClient.invalidateQueries({ queryKey: ['collections'] });
      void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      void queryClient.invalidateQueries({ queryKey: ['me', 'usage'] });

      if (!isCurrentTarget) {
        void queryClient.invalidateQueries({
          queryKey: ['collection', vars.collectionId],
          exact: true,
        });
        return;
      }

      setOrgActionError(null);
      setWebArchiveRecoveryConfirmOpen(false);
      if (isOrganizationActiveStatus(org.status)) {
        pushToast({ message: '已提交网页恢复归类请求' });
      }
      await collectionQuery.refetch();
    },
    onError: (err, vars) => {
      const isSameUser =
        mountedRef.current &&
        Boolean(activeUserIdRef.current) &&
        activeUserIdRef.current === vars.userId;
      const isCurrentTarget = isSameUser && activeCollectionIdRef.current === vars.collectionId;
      const matchesAttempt =
        recoveryAttemptRef.current?.userId === vars.userId &&
        recoveryAttemptRef.current?.collectionId === vars.collectionId &&
        recoveryAttemptRef.current?.runId === vars.runId &&
        recoveryAttemptRef.current?.key === vars.key;

      if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
        if (isApiErrorCode(err, 'operation_in_progress')) {
          if (isCurrentTarget) {
            setOrgActionError('恢复请求正在处理中，请稍候；再次确认将沿用原请求标识。');
          }
          return;
        }
        if (matchesAttempt) {
          recoveryAttemptRef.current = null;
        }
        if (!isSameUser) return;

        if (isApiErrorCode(err, 'web_archive_consent_required')) {
          if (isCurrentTarget) {
            setOrgActionError(getFriendlyErrorMessage(err));
            setWebArchiveRecoveryConfirmOpen(false);
            void collectionQuery.refetch();
            if (aiTrialEligible && aiPlatformEnabled) setConsentOpen(true);
          } else {
            void queryClient.invalidateQueries({
              queryKey: ['collection', vars.collectionId],
              exact: true,
            });
          }
          return;
        }
        if (
          isApiErrorCode(err, 'decision_conflict') ||
          isApiErrorCode(err, 'web_archive_recovery_unavailable') ||
          isApiErrorCode(err, 'collection_in_trash') ||
          isApiErrorCode(err, 'organization_in_progress') ||
          isApiErrorCode(err, 'ai_excluded') ||
          isApiErrorCode(err, 'not_found') ||
          isApiErrorCode(err, 'quota_exceeded')
        ) {
          if (isApiErrorCode(err, 'quota_exceeded')) {
            void queryClient.invalidateQueries({ queryKey: ['me', 'usage'] });
          }
          if (isCurrentTarget) {
            setWebArchiveRecoveryConfirmOpen(false);
            void collectionQuery.refetch();
          } else {
            void queryClient.invalidateQueries({
              queryKey: ['collection', vars.collectionId],
              exact: true,
            });
          }
        }
        if (isCurrentTarget) {
          setOrgActionError(getFriendlyErrorMessage(err));
        }
        return;
      }

      if (isCurrentTarget) {
        setOrgActionError(
          '尚未确认恢复提交结果，请保持当前状态重试；再次提交将沿用原请求标识，不会重复排队或扣费。',
        );
      }
    },
    onSettled: (_data, _err, vars) => {
      if (
        mountedRef.current &&
        activeUserIdRef.current === vars.userId &&
        activeCollectionIdRef.current === vars.collectionId
      ) {
        recoverySubmittingRef.current = false;
      }
    },
  });

  const refreshUrlMutation = useMutation({
    mutationFn: () => api.refreshUrlExtraction(id, urlRetryKeyRef.current),
    onSuccess: (ext: Extraction) => {
      setUrlRefreshError(null);
      urlRetryKeyRef.current = generateIdempotencyKey();
      queryClient.setQueryData<ExtractionList>(['collection-extractions', id], (prev) => {
        const rest = (prev?.items ?? []).filter((item) => item.id !== ext.id);
        return { items: [ext, ...rest] };
      });
      if (ext.status === 'queued' || ext.status === 'running') {
        pushToast({ message: '已加入网页信息获取队列' });
      } else {
        pushToast({ message: '已更新网页信息' });
      }
      void queryClient.invalidateQueries({
        queryKey: ['collection-extractions', id],
        refetchType: 'active',
      });
      void queryClient.invalidateQueries({ queryKey: ['collections'] });
      void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
    },
    onError: (err) => {
      if (
        isApiErrorCode(err, 'integration_not_configured') &&
        (!err.message || err.message.trim() === '')
      ) {
        setUrlRefreshError('当前平台尚未开启网页抓取功能，已保留原链接。');
        return;
      }
      setUrlRefreshError(getFriendlyErrorMessage(err));
    },
  });

  const effectiveAcceptedPurge = acceptedPurge ?? purgeStatusQuery.data ?? null;
  const TitleTag = mode === 'pane' ? 'h2' : 'h1';

  // The page returns to its list; a pane closes and offers the full page instead.
  const backControl =
    mode === 'pane' ? (
      <div className="sp-pane-nav">
        <button type="button" className="sp-btn--quiet sp-btn--icon" aria-label="关闭阅读区" onClick={onClose}>
          <X size={18} strokeWidth={2} aria-hidden="true" />
        </button>
        <Link
          to={`/collections/${id}`}
          state={{ from: backTo }}
          className="sp-btn--quiet"
          onClick={event => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
            if (!confirmLeavingImageDraft()) event.preventDefault();
          }}
        >
          <span>在整页打开</span>
        </Link>
      </div>
    ) : (
      <Link to={backTo} state={RETURN_SCROLL_STATE} className="sp-btn--quiet sp-back-link">
        <ArrowLeft size={18} strokeWidth={2} aria-hidden="true" />
        <span>返回</span>
      </Link>
    );

  if (collectionQuery.isLoading) return <LoadingState message="正在加载收藏…" />;
  if (
    collectionQuery.isError &&
    isApiErrorCode(collectionQuery.error, 'not_found') &&
    purgeStatusQuery.isLoading &&
    !effectiveAcceptedPurge
  ) {
    return <LoadingState message="正在检查收藏状态…" />;
  }
  if (effectiveAcceptedPurge) {
    return (
      <div>
        <div className="sp-detail-bar">
          {backControl}
        </div>

        <section className="sp-card sp-detail-card sp-stack" aria-label="永久删除受理状态">
          <div className="sp-row-between">
            <div className="sp-row">
              <strong>{purgeStatusLabel(effectiveAcceptedPurge.status)}</strong>
              <span className="sp-pill sp-tabular">
                操作 {effectiveAcceptedPurge.operation_id.slice(0, 8)}
              </span>
            </div>
            <div className="sp-row">
              {effectiveAcceptedPurge.status !== 'completed' && (
                <button
                  type="button"
                  className="sp-btn sp-btn--sm"
                  disabled={checkingPurgeStatus}
                  onClick={() => void handleRefreshDetailPurgeStatus()}
                >
                  <RefreshCw
                    size={14}
                    strokeWidth={2}
                    className={checkingPurgeStatus ? 'sp-spin' : undefined}
                    aria-hidden="true"
                  />
                  <span>{checkingPurgeStatus ? '刷新中…' : '刷新状态'}</span>
                </button>
              )}
              <Link to="/trash" className="sp-btn sp-btn--sm sp-btn--primary">
                返回回收站
              </Link>
            </div>
          </div>

          <p className="sp-help">
            {purgeStatusDescription(effectiveAcceptedPurge.status)}
          </p>

          {purgeError && (
            <div className="sp-banner sp-banner--error" role="alert">
              <span>{purgeError}</span>
            </div>
          )}
        </section>
      </div>
    );
  }
  if (collectionQuery.isError) {
    return (
      <div>
        <div className="sp-detail-bar">
          {backControl}
        </div>
        <ErrorBanner
          error={collectionQuery.error}
          onRetry={() => void collectionQuery.refetch()}
        />
      </div>
    );
  }
  if (!collection) return null;

  const isInTrash = Boolean(collection.deleted_at);
  const allProjects = projectsQuery.data?.pages.flatMap(page => page.items) ?? [];
  const associatedProjectIds = new Set(collection.projects.map((p) => p.project_id));
  const availableProjects = allProjects.filter((p) => !associatedProjectIds.has(p.id));
  const orgDisplay = classifyOrganizationDisplay({
    organization: collection.organization,
    aiEnabled: Boolean(user?.ai_enabled),
    aiExcluded: Boolean(collection.ai_excluded),
    projects: collection.projects,
  });
  const isOrgFailedOrBlocked =
    collection.organization.status === 'failed' || collection.organization.status === 'blocked';
  const hasAnyProjectResult = collection.projects.some(
    (p) =>
      p.decision === 'auto' ||
      p.decision === 'confirmed' ||
      p.decision === 'manual' ||
      p.decision === 'suggested',
  );
  const hasRetainedResults = hasDiscardedOrganizationFields(collection.organization);
  const webArchiveDone =
    hasRetainedResults ||
    collection.organization.web_archive_status === 'no_match' ||
    collection.organization.web_archive_status === 'linked' ||
    collection.organization.web_archive_status === 'created';
  const showWebArchiveAction =
    !isInTrash &&
    !collection.ai_excluded &&
    !isOrganizationActiveStatus(collection.organization.status) &&
    !hasAnyProjectResult &&
    collection.organization.error_code !== 'usage_uncertain' &&
    collection.organization.web_archive_recovery_available !== true &&
    !webArchiveDone &&
    Boolean(collection.web_archive_available) &&
    aiPlatformEnabled &&
    aiTrialEligible &&
    (!isOrgFailedOrBlocked || collection.organization.web_archive_retry_available === true);
  const hasExtractedImageText = extractionsQuery.data?.items.some(ext =>
    ext.source_kind === 'image' && collection.attachments.some(a => a.id === ext.source_id) &&
    (ext.status === 'succeeded' || ext.status === 'partial') && !!(ext.text?.trim() || ext.image_description?.trim()));
  const imagePrefs = imageAnalysisQuery.data;
  const canUseImages = Boolean(imagePrefs?.available && imagePrefs.enabled);
  const hasTextConsent = Boolean(user?.ai_enabled && allowsImageFiling(user.ai_consent_version));
  const filing = classifyCollectionFiling({
    collection,
    aiEnabled: Boolean(user?.ai_enabled),
    aiPlatformEnabled,
    aiTrialEligible,
    hasWebArchiveConsent,
    hasImageFilingConsent: hasTextConsent,
    canUseImages,
    hasExtractedImageText: Boolean(hasExtractedImageText),
    hasProjects: availableProjects.length > 0,
    completeProjectChoices: projectsQuery.isSuccess && !projectsQuery.isFetching && !projectsQuery.hasNextPage
      ? allProjects : undefined,
    isInTrash,
    backfillState,
  });
  const { titleMatch } = filing;
  const filingPillClass =
    filing.pillTone === 'green'
      ? 'sp-pill sp-pill--success'
      : filing.pillTone === 'warning'
        ? 'sp-pill sp-pill--warning'
        : filing.pillTone === 'danger'
          ? 'sp-pill sp-pill--danger'
          : filing.pillTone === 'spark'
            ? 'sp-pill sp-pill--spark'
            : 'sp-pill';

  const handleBackfillApplyAction = () => {
    if (!collection || !userId || !backfillAttemptKey) return;
    const attempts = getBackfillAttemptMap(api, userId);
    let record = attempts.get(backfillAttemptKey);
    if (!record) {
      record = {
        idempotencyKey: generateIdempotencyKey(),
        baseDecisionVersion: collection.decision_version,
        status: 'inflight',
      };
      attempts.set(backfillAttemptKey, record);
    } else if (record.status === 'inflight') {
      return;
    } else {
      if (record.status !== 'failed') {
        record.idempotencyKey = generateIdempotencyKey();
        record.baseDecisionVersion = collection.decision_version;
      }
      record.status = 'inflight';
      record.errorMessage = undefined;
    }
    setBackfillState('applying');
    setBackfillError(null);
    runBackfillApply(record, collection.id, userId);
  };

  const handleRecoverWebSubmit = () => {
    const isPendingForCurrent =
      recoverWebMutation.isPending &&
      recoverWebMutation.variables?.userId === userId &&
      recoverWebMutation.variables?.collectionId === collection?.id;
    if (
      recoverySubmittingRef.current ||
      isPendingForCurrent ||
      !userId ||
      !collection ||
      !collection.organization.run_id
    ) {
      return;
    }
    recoverySubmittingRef.current = true;
    const runId = collection.organization.run_id;
    const decisionVersion = collection.decision_version;
    const existing = recoveryAttemptRef.current;
    const key =
      existing &&
      existing.userId === userId &&
      existing.collectionId === collection.id &&
      existing.runId === runId &&
      existing.decisionVersion === decisionVersion
        ? existing.key
        : generateIdempotencyKey();
    recoveryAttemptRef.current = {
      userId,
      collectionId: collection.id,
      runId,
      decisionVersion,
      key,
    };
    setOrgActionError(null);
    recoverWebMutation.mutate({
      userId,
      collectionId: collection.id,
      runId,
      baseDecisionVersion: decisionVersion,
      key,
    });
  };

  const isRecoverPendingForCurrent =
    recoverWebMutation.isPending &&
    recoverWebMutation.variables?.userId === userId &&
    recoverWebMutation.variables?.collectionId === collection.id;

  const nextStepPending =
    (filing.nextStep.kind === 'enable_item_ai' && aiExclusionMutation.isPending) ||
    (filing.nextStep.kind === 'restart_org' && restartOrgMutation.isPending) ||
    (filing.nextStep.kind === 'open_web_archive' && archiveWebMutation.isPending) ||
    (filing.nextStep.kind === 'recover_web_archive' && isRecoverPendingForCurrent) ||
    ((filing.nextStep.kind === 'retry_backfill' || filing.nextStep.kind === 'apply_backfill') &&
      backfillState === 'applying');

  const canShowGenericRestartInDrawer =
    orgDisplay.canTrigger &&
    filing.nextStep.kind !== 'restart_org' &&
    filing.nextStep.kind !== 'recover_web_archive' &&
    filing.nextStep.kind !== 'open_web_archive' &&
    !showWebArchiveAction &&
    collection.organization.web_archive_recovery_available !== true &&
    collection.organization.web_archive_retry_available !== false &&
    collection.organization.error_code !== 'usage_uncertain' &&
    aiPlatformEnabled &&
    aiTrialEligible;

  const textRetryHint = orgDisplay.kind === 'failed'
    ? '主动重试可能再次使用 AI 额度。'
    : '';

  const handleNextStepClick = () => {
    switch (filing.nextStep.kind) {
      case 'retry_backfill':
      case 'apply_backfill':
        handleBackfillApplyAction();
        break;
      case 'enable_item_ai':
        aiExclusionMutation.mutate(false);
        break;
      case 'open_consent':
        setConsentOpen(true);
        break;
      case 'open_web_archive':
        setWebArchiveConfirmOpen((prev) => !prev);
        break;
      case 'recover_web_archive':
        setOrgActionError(null);
        setWebArchiveRecoveryConfirmOpen((prev) => !prev);
        break;
      case 'restart_org':
        restartOrgMutation.mutate();
        break;
      case 'edit_collection':
        startEditing(collection);
        break;
      case 'manual_select':
        setOrgDetailsExpanded(true);
        requestAnimationFrame(() => manualProjectSelectRef.current?.focus());
        break;
      default:
        break;
    }
  };

  // The server returns phrases only while they still apply to this content.
  const searchPhrases = !collection.ai_excluded &&
    collection.organization.content_version === collection.content_version &&
    (collection.organization.search_phrases?.length ?? 0) > 0 && (
    <div className="sp-org-summary-card">
      <div>
        <div className="sp-org-field-label">找回用的说法</div>
        <p className="sp-org-field-value sp-break-anywhere">
          {collection.organization.search_phrases?.join('、')}
        </p>
        <p className="sp-help">搜索时，这些说法也能找到这条收藏。</p>
      </div>
    </div>
  );
  // Preserve unknown nodes for SafeDocumentView. Only supported documents can be reformatted.
  const shownDocument = documentText === null || !collection.original_url
    ? collection.document
    : withoutEdgeLinks(collection.document, collection.original_url);
  const plainText = shownDocument === collection.document ? documentText ?? '' : derivePlainText(shownDocument).trim();
  // Up to a short paragraph gets the whole page: large type, and the meadow closing it off below.
  const plainLength = Array.from(plainText).length;
  const linkOnly = collection.original_url && documentText !== null && isTextJustTheLink(documentText, collection.original_url);
  const canRead = !isAndroidWorkspace && !isEditing && !isInTrash && documentText !== null;
  const shortKind = isEditing || !plainLength || collection.attachments.length > 0 ? undefined
    : plainLength <= SENTENCE_MAX ? 'sentence' : plainLength <= 180 ? 'passage' : undefined;

  return (
    <div>
      <div className="sp-detail-bar">
        {backControl}

        {!isInTrash && (
          <div className="sp-detail-actions">
            {canRead && (
              <button type="button" ref={readerTrigger} className="sp-btn--quiet" title="专注阅读"
                aria-haspopup="dialog" onClick={() => setReading(true)}>
                <BookOpen size={16} aria-hidden="true" />
                <span className="sp-collapse-label">专注阅读</span>
              </button>
            )}
            {!isEditing && (
              <button
                type="button"
                className="sp-btn--quiet"
                onClick={() => openFollowUp(toFollowUpSourceFromCollection(collection))}
              >
                <MessageSquarePlus size={16} strokeWidth={2} aria-hidden="true" />
                <span className="sp-collapse-label">续写</span>
              </button>
            )}
            {!isEditing && documentText !== null && (
              <button type="button" className="sp-btn--quiet" onClick={() => startEditing(collection)}>
                <Pencil size={16} strokeWidth={2} aria-hidden="true" />
                <span className="sp-collapse-label">编辑</span>
              </button>
            )}
            {/* Everything less frequent waits in one menu, the removal last and set apart. */}
            <ActionMenu
              label="更多操作"
              menuLabel="收藏操作菜单"
              triggerClassName="sp-btn--quiet sp-btn--icon"
              trigger={<MoreHorizontal size={18} strokeWidth={2} aria-hidden="true" />}
            >
              {(close) => (
                <>
                  {!isEditing && documentText !== null && (
                    <button
                      type="button"
                      role="menuitem"
                      className="sp-menu-item"
                      onClick={() => {
                        close();
                        setSharing(true);
                      }}
                    >
                      <ImageDown size={16} strokeWidth={2} aria-hidden="true" />
                      <span>生成卡片</span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    className="sp-menu-item"
                    disabled={readMutation.isPending && !readMutation.variables.automatic}
                    onClick={() => {
                      close();
                      setRead({ read: !displayedRead });
                    }}
                  >
                    {displayedRead ? (
                      <Mail size={16} strokeWidth={2} aria-hidden="true" />
                    ) : (
                      <MailOpen size={16} strokeWidth={2} aria-hidden="true" />
                    )}
                    <span>{displayedRead ? '标为未读' : '标为已读'}</span>
                  </button>
                  {!isEditing && (
                    <>
                      <div className="sp-menu-divider" role="separator" />
                      <button
                        type="button"
                        role="menuitem"
                        className="sp-menu-item sp-menu-item--danger"
                        disabled={trashMutation.isPending}
                        onClick={() => {
                          if (trashMutation.isPending) return;
                          close();
                          trashMutation.mutate(collection.resource_version);
                        }}
                      >
                        <Trash2 size={16} strokeWidth={2} aria-hidden="true" />
                        <span>移入回收站</span>
                      </button>
                    </>
                  )}
                </>
              )}
            </ActionMenu>
          </div>
        )}
      </div>

      {canRead && reading && (
        <FocusReader key={collection.id} note={collection} body={linkOnly || !plainLength ? null : shownDocument}
          trigger={readerTrigger} onClose={() => setReading(false)} />
      )}
      {sharing && !isInTrash && documentText !== null && <ShareCard key={collection.id} collection={collection} onClose={() => setSharing(false)} />}
      {isInTrash && (
        <div className="sp-stack sp-trash-notice">
          <div className="sp-banner sp-banner--warning" role="status">
            <div>
              <strong>此收藏位于回收站</strong>
              <div className="sp-banner-detail">
                删除于 {formatDateTime(collection.deleted_at!)}
                {purgeEnabled && collection.purge_after && ` · 到期时间 ${formatDateTime(collection.purge_after)}（${formatRemainingTrashDays(collection.purge_after)}）`}
              </div>
            </div>
            <div className="sp-row">
              <button
                type="button"
                className="sp-btn sp-btn--sm sp-btn--primary"
                disabled={
                  restoreMutation.isPending || purgeMutation.isPending || (purgeEnabled && purgeConfirmOpen)
                }
                onClick={() => restoreMutation.mutate()}
              >
                <RotateCcw size={14} strokeWidth={2} aria-hidden="true" />
                <span>{restoreMutation.isPending ? '恢复中…' : '恢复'}</span>
              </button>
              {purgeEnabled && <button
                type="button"
                className="sp-btn sp-btn--sm sp-btn--danger"
                disabled={
                  restoreMutation.isPending || purgeMutation.isPending || (purgeEnabled && purgeConfirmOpen)
                }
                onClick={() => {
                  setPurgeError(null);
                  setPurgeConfirmOpen(true);
                }}
              >
                <Trash2 size={14} strokeWidth={2} aria-hidden="true" />
                <span>{purgeMutation.isPending ? '删除中…' : '永久删除'}</span>
              </button>}
            </div>
          </div>
          {purgeError && (
            <div className="sp-banner sp-banner--error" role="alert">
              <span>{purgeError}</span>
            </div>
          )}
        </div>
      )}

      {/* Reading / editing card: body and source first */}
      <article
        className={`sp-card sp-detail-card ${isEditing ? 'is-editing' : ''}`}
        data-short={shortKind}
      >
        <div className="qy-detail-main">
        <div className="sp-detail-meta">
          <time dateTime={collection.created_at} title={formatDateTime(collection.created_at)}>
            {(isAndroidWorkspace ? formatDateTime : journalDate)(collection.created_at)}
          </time>
          {collection.updated_at !== collection.created_at && (
            <span>· 编辑于 {formatDateTime(collection.updated_at)}</span>
          )}
          {collection.capture_source === 'extension' && <span>· 来自浏览器扩展</span>}
        </div>

        {!isEditing ? (
          <div>
            {collection.manual_title && (
              // Beside a list the page already has its own top heading.
              <TitleTag className="sp-detail-title sp-break-anywhere">{collection.manual_title}</TitleTag>
            )}

            {/* A body that is only the saved link is already shown by the link card below. */}
            {!linkOnly && <SafeDocumentView document={shownDocument} />}
            <ImageNotes collection={collection} />


            {collection.original_url && (
              <LinkPreviewCard
                originalUrl={collection.original_url}
                preview={matchedUrlExtraction}
                variant="detail"
                isRefreshing={refreshUrlMutation.isPending}
                isCheckingStatus={extractionsQuery.isFetching}
                refreshError={urlRefreshError}
                onRefresh={!isInTrash && urlExtractionEnabled ? () => refreshUrlMutation.mutate() : undefined}
                onCheckStatus={!isInTrash ? () => void extractionsQuery.refetch() : undefined}
              />
            )}
          </div>
        ) : (
          editDraft && (
            <div className="sp-stack sp-stack--loose">
              {editError && (
                <div className="sp-banner sp-banner--error" role="alert">
                  <span>{editError}</span>
                </div>
              )}

              {conflictServerDoc && (
                <div className="sp-conflict">
                  <h2 ref={conflictHeadingRef} tabIndex={-1} className="sp-conflict-title">
                    检测到内容版本冲突（服务器已更新至 v{conflictServerDoc.content_version}）
                  </h2>
                  {conflictServerDoc.attachments.filter(a => a.upload_id && editDraft.savedUploadIds?.includes(a.upload_id)).map(a =>
                    <p key={a.id} className="sp-help">图片已保存：{a.filename}</p>)}
                  <EditConflictFields draft={editDraft} latest={conflictServerDoc} images={editImages}
                    choices={editChoices} disabled={saveEditMutation.isPending}
                    onChoose={(field, source) => setEditChoices(previous => ({ ...previous, [field]: source }))}
                    onReselectImages={() => {
                      const ids = contentOf(conflictServerDoc).keptAttachmentIds;
                      setEditDraft({ ...editDraft, keptAttachmentIds: ids, imageSelectionBase: ids,
                        attachmentNames: { ...editDraft.attachmentNames, ...draftFromCollection(conflictServerDoc).attachmentNames } });
                      setEditChoices(previous => ({ ...previous, keptAttachmentIds: undefined }));
                    }} />
                  <div className="sp-row sp-conflict-actions">
                    <button
                      type="button"
                      className="sp-btn sp-btn--sm"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText([derivePlainText(editDraft.document), ...draftFields({ ...editDraft, images: editImages }, conflictServerDoc)].join('\n'));
                          pushToast({ message: '已复制本地草稿' });
                        } catch { setEditError('复制失败。可选中本地草稿文字复制，或保留草稿稍后处理。'); }
                      }}
                    >
                      复制本地草稿
                    </button>
                    <button
                      type="button"
                      className="sp-btn sp-btn--sm sp-btn--primary"
                      disabled={unresolved || (needsDraftRevision && revisionsQuery.isFetching) || saveEditMutation.isPending || creatingTag || (useNewImages && (editUploader.hasInFlight || editUploader.hasFailed))}
                      onClick={() => saveEditMutation.mutate({ session: captureAuthSession(), overrideBaseVersion: conflictServerDoc.content_version })}
                    >
                      按以上选择保存（云端 v{conflictServerDoc.content_version}）
                    </button>
                    <button
                      type="button"
                      className="sp-btn sp-btn--sm"
                      disabled={saveEditMutation.isPending || creatingTag}
                      onClick={() => {
                        editUploader.clearAll();
                        setEditDraft(draftFromCollection(conflictServerDoc));
                        setConflictServerDoc(null);
                        setEditError(null);
                        setEditorResetToken(n => n + 1);
                      }}
                    >
                      放弃本地修改
                    </button>
                  </div>
                </div>
              )}

              <div className="sp-field">
                <span className="sp-label">正文与图片</span>
                <div className="sp-detail-editor" data-pending-images={editUploader.items.filter(image => image.status !== 'ready').length || undefined}>
                  <RichTextEditor
                    suggestions={editor => <MentionPicker editor={editor} onBusy={setCreatingTag} onChoose={choice =>
                      setEditDraft(d => {
                        if (!d || d.additions?.some(a => a.id === choice.id && a.kind === choice.kind)) return d;
                        return { ...d, baseDecisionVersion: d.baseDecisionVersion ?? collection.decision_version,
                          additions: [...(d.additions ?? []), choice] };
                      })} />}
                    value={editDraft.document}
                    onChange={(doc) => setEditDraft((d) => (d ? { ...d, document: doc } : d))}
                    onFilesAdded={(files) => editUploader.addFiles(files)}
                    disabled={saveEditMutation.isPending}
                    resetToken={editorResetToken}
                    leadingTools={
                      <>
                        <input
                          ref={editFileInputRef}
                          type="file"
                          multiple
                          accept="image/jpeg,image/png,image/gif,image/webp"
                          className="sp-sr-file-input"
                          aria-label="选择新增图片"
                          tabIndex={-1}
                          onChange={(e) => {
                            const picked = e.target.files ? Array.from(e.target.files) : [];
                            e.target.value = '';
                            if (picked.length > 0) editUploader.addFiles(picked);
                          }}
                        />
                        <button
                          type="button"
                          className="sp-tool-btn"
                          aria-label="添加图片"
                          data-tooltip="添加图片"
                          disabled={
                            saveEditMutation.isPending ||
                            editDraft.keptAttachmentIds.length + editUploader.items.length >=
                              MAX_ATTACHMENTS_PER_COLLECTION
                          }
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => editFileInputRef.current?.click()}
                        >
                          <ImagePlus size={18} strokeWidth={2} aria-hidden="true" />
                        </button>
                      </>
                    }
                    betweenEditorAndToolbar={<>
                      {editDraft.additions?.length ? <div className="sp-composer-chips">{editDraft.additions.map(a =>
                        <button type="button" className={a.kind === '@' ? `sp-tape ${projectToneClass(a.id)}` : 'sp-tag'} disabled={saveEditMutation.isPending} key={a.id} aria-label={`移除待保存关联 ${a.name}`}
                          onClick={() => setEditDraft(d => d && ({ ...d, additions: d.additions?.filter(x => x !== a) }))}>
                          {a.kind}{a.name} ×
                        </button>)}</div> : null}
                      <UploadQueueTray
                        keptAttachments={editDraft.keptAttachmentIds
                          .map((aid) => (conflictServerDoc ?? collection).attachments.find((a) => a.id === aid))
                          .filter((a): a is Attachment => Boolean(a))}
                        pendingItems={editUploader.items}
                        validationError={editUploader.validationError}
                        onDismissValidationError={editUploader.clearValidationError}
                        onCancelPending={editUploader.cancelItem}
                        onRetryPending={editUploader.retryItem}
                        onRemovePending={editUploader.removeItem}
                        onMovePending={editUploader.moveItem}
                        onRemoveKept={(attachmentId) =>
                          setEditDraft((d) =>
                            d
                              ? {
                                  ...d,
                                  keptAttachmentIds: d.keptAttachmentIds.filter(
                                    (aid) => aid !== attachmentId,
                                  ),
                                }
                              : d,
                          )
                        }
                        onMoveKept={(attachmentId, direction) =>
                          setEditDraft((d) => {
                            if (!d) return d;
                            const idx = d.keptAttachmentIds.indexOf(attachmentId);
                            const nextIdx = idx + direction;
                            if (idx < 0 || nextIdx < 0 || nextIdx >= d.keptAttachmentIds.length) {
                              return d;
                            }
                            const nextIds = [...d.keptAttachmentIds];
                            const [moved] = nextIds.splice(idx, 1);
                            nextIds.splice(nextIdx, 0, moved);
                            return { ...d, keptAttachmentIds: nextIds };
                          })
                        }
                        disabled={saveEditMutation.isPending}
                      />
                    </>}
                  />
                </div>
              </div>

              <div className="sp-field">
                <label htmlFor="edit-intent" className="sp-label">
                  用途说明
                </label>
                <textarea
                  id="edit-intent"
                  disabled={saveEditMutation.isPending}
                  rows={2}
                  className="sp-textarea"
                  value={editDraft.intent}
                  onChange={(e) => setEditDraft((d) => (d ? { ...d, intent: e.target.value } : d))}
                />
              </div>

              <div className="sp-field">
                <label htmlFor="edit-original-url" className="sp-label">
                  来源网址（留空则清除）
                </label>
                <input
                  id="edit-original-url"
                  disabled={saveEditMutation.isPending}
                  type="url"
                  inputMode="url"
                  className="sp-input"
                  value={editDraft.originalUrl}
                  onChange={(e) =>
                    setEditDraft((d) => (d ? { ...d, originalUrl: e.target.value } : d))
                  }
                />
                <SavedUrlHint currentId={collection.id} url={editDraft.originalUrl.trim() || extractFirstHttpUrl(editDraft.document)} />
              </div>

              <div className="sp-field">
                <label htmlFor="edit-manual-title" className="sp-label">
                  可选标题（留空恢复默认）
                </label>
                <input
                  id="edit-manual-title"
                  disabled={saveEditMutation.isPending}
                  type="text"
                  maxLength={200}
                  className="sp-input"
                  value={editDraft.manualTitle}
                  onChange={(e) =>
                    setEditDraft((d) => (d ? { ...d, manualTitle: e.target.value } : d))
                  }
                />
              </div>

              <div className="sp-edit-footer">
                <span className="sp-char-count">
                  {editCharCount.toLocaleString()} / {MAX_TEXT_AND_INTENT_CHARS.toLocaleString()} 字
                </span>
                <div className="sp-form-actions">
                  <button type="button" className="sp-btn" disabled={saveEditMutation.isPending || creatingTag} onClick={() => cancelEditing(!!conflictServerDoc)}>
                    {conflictServerDoc ? '保留草稿并退出编辑' : '取消'}
                  </button>
                  <button
                    type="button"
                    className="sp-btn sp-btn--primary"
                    disabled={
                      !!conflictServerDoc || saveEditMutation.isPending || creatingTag ||
                      editUploader.hasInFlight ||
                      editUploader.hasFailed
                    }
                    onClick={() => saveEditMutation.mutate({ session: captureAuthSession() })}
                  >
                    {saveEditMutation.isPending ? '保存中…' : '保存修改'}
                  </button>
                </div>
              </div>
            </div>
          )
        )}

        {isEditing && <ImageNotes collection={collection} />}

        {/* Attachments in read mode (single large image or 9-grid + lightbox zoom) */}
        {!isEditing && collection.attachments.length > 0 && (
          <section className="sp-section">
            <div className="sp-section-head">
              <h2 className="sp-section-title">图片附件 ({collection.attachments.length})</h2>
            </div>
            <AttachmentGallery attachments={collection.attachments} />
            <ImageAnalysisPanel
              collectionId={id}
              descriptionsInBody={collection.image_notes !== undefined}
              attachments={collection.attachments}
              extractions={extractionsQuery.data?.items ?? []}
              isInTrash={isInTrash}
              aiExcluded={collection.ai_excluded}
              imagePreferences={imageAnalysisQuery.isError ? undefined : imageAnalysisQuery.data}
              isLoading={extractionsQuery.isLoading}
              isFetching={extractionsQuery.isFetching}
              isError={extractionsQuery.isError}
              onRefreshStatus={() => { void extractionsQuery.refetch(); void collectionQuery.refetch(); void imageAnalysisQuery.refetch(); }}
            />
          </section>
        )}

        {!isAndroidWorkspace && <CollectionThreadTimeline collection={collection} />}
        </div>

        <div className="qy-detail-side">
        {/* Intent */}
        {!isEditing && collection.intent && (
          <section className="sp-section">
            <div className="sp-section-head">
              <h2 className="sp-section-title">用途</h2>
            </div>
            <p className="sp-intent-text sp-break-anywhere">{collection.intent}</p>
          </section>
        )}
        {/* No empty "尚未填写" block: offer the one useful action instead. */}
        {!isEditing && !isInTrash && !collection.intent && documentText !== null && (
          <button
            type="button"
            className="sp-btn--quiet sp-btn--sm sp-intent-add"
            onClick={() => {
              startEditing(collection);
              requestAnimationFrame(() => document.getElementById('edit-intent')?.focus());
            }}
          >
            <Plus size={14} strokeWidth={2} aria-hidden="true" />
            <span>补一句用途</span>
          </button>
        )}

        <CollectionTags collection={collection} />
        {/* Converged project filing outcome + collapsed management/process details */}
        <section aria-label="归类结果" className="sp-section">
          <div className="sp-filing-card">
            <div className="sp-filing-head">
              <div className="sp-row">
                <h2 id="collection-projects" tabIndex={-1} className="sp-org-title">
                  <Sparkles size={15} strokeWidth={2} aria-hidden="true" />
                  归类结果
                </h2>
                <span className={filingPillClass}>
                  {filing.outcome === 'organizing' && (
                    <Loader2 size={12} strokeWidth={2} className="sp-spin" aria-hidden="true" />
                  )}
                  <span>{filing.badgeLabel}</span>
                </span>
                {(filing.outcome === 'organizing' || filing.outcome === 'pending_action') &&
                  filing.headline !== filing.badgeLabel && (
                    titleMatch ? <strong>{filing.headline}</strong> : <span className="sp-help">{filing.headline}</span>
                  )}
              </div>
            </div>

            {hasRetainedResults && <p className="sp-help">{retainedOrganizationDescription(collection.organization)}</p>}
            {filing.effectiveProjects.length > 0 && (
              <div className="sp-filing-projects">
                <div className="sp-row">
                  {filing.effectiveProjects.map((pa) => (
                    <Link
                      key={pa.project_id}
                      to={`/projects/${pa.project_id}`}
                      className={`sp-tape ${projectToneClass(pa.project_id)}`}
                    >
                      <span>{pa.name}</span>
                    </Link>
                  ))}
                </div>
                {filing.reason && <p className="sp-help sp-org-desc">{filing.reason}</p>}
                {filing.effectiveProjects.map((pa) => (
                  <ProjectSuggestionEvidence
                    key={pa.project_id}
                    association={pa}
                    attachments={collection.attachments}
                  />
                ))}
              </div>
            )}

            {filing.effectiveProjects.length === 0 && filing.suggestedProjects.length === 0 && (
              <div className="sp-stack sp-stack--tight">
                {filing.reason && (
                  <p className="sp-help sp-org-desc">
                    {filing.reason}{filing.nextStep.kind === 'restart_org' && textRetryHint}
                  </p>
                )}
                {titleMatch && (
                  <div className="sp-stack sp-stack--tight">
                    <Link to={`/projects/${titleMatch.project.id}`}>{titleMatch.project.name}</Link>
                    <p className="sp-help">标题命中{titleMatch.source}「{titleMatch.term}」。</p>
                    <div className="sp-filing-actions">
                      <button type="button" className="sp-btn sp-btn--sm sp-btn--primary"
                        aria-label={`加入项目：${titleMatch.project.name}`}
                        disabled={projectDecisionMutation.isPending}
                        onClick={() => projectDecisionMutation.mutate({
                          baseVersion: collection.decision_version, projectId: titleMatch.project.id, action: 'include',
                        })}>
                        加入项目
                      </button>
                    </div>
                  </div>
                )}
                {filing.ledgerBlockedNote && <p className="sp-help">{filing.ledgerBlockedNote}</p>}
                {!webArchiveConfirmOpen &&
                  !webArchiveRecoveryConfirmOpen &&
                  (filing.nextStep.kind !== 'edit_collection' || documentText !== null) &&
                  filing.nextStep.kind !== 'none' && (
                  <div className="sp-filing-actions">
                    {filing.nextStep.kind === 'create_project_link' ? (
                      <Link to="/projects" className="sp-btn sp-btn--sm sp-btn--primary">
                        {filing.nextStep.label}
                      </Link>
                    ) : (
                      <button
                        type="button"
                        className={`sp-btn sp-btn--sm ${titleMatch ? '' : 'sp-btn--primary'} ${
                          filing.nextStep.kind === 'open_consent' ? 'qy-text-btn' : ''
                        }`}
                        disabled={nextStepPending}
                        onClick={handleNextStepClick}
                      >
                        {nextStepPending ? '处理中…' : filing.nextStep.label}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {filing.suggestedProjects.length > 0 && (
              <div className="sp-assoc-list">
                {filing.suggestedProjects.map((pa) => (
                  <div
                    key={pa.project_id}
                    id="ai-suggestion-section"
                    className="sp-suggestion-card sp-suggestion-card--highlighted"
                  >
                    <div className="sp-suggestion-head">
                      <div className="sp-row">
                        <Link
                          to={`/projects/${pa.project_id}`}
                          className={`sp-tape ${projectToneClass(pa.project_id)}`}
                        >
                          <span>{pa.name}</span>
                        </Link>
                        <span className="sp-pill sp-pill--spark">AI 建议</span>
                      </div>

                      {!isInTrash && (
                        <div className="sp-row">
                          <button
                            type="button"
                            className="sp-btn sp-btn--sm sp-btn--primary"
                            disabled={projectDecisionMutation.isPending}
                            onClick={() =>
                              projectDecisionMutation.mutate({
                                baseVersion: collection.decision_version,
                                projectId: pa.project_id,
                                expectedSuggestion: getExpectedProjectSuggestion(
                                  collection,
                                  pa.project_id,
                                ),
                                action: 'include',
                              })
                            }
                          >
                            <Check size={14} strokeWidth={2} aria-hidden="true" />
                            <span>加入项目</span>
                          </button>
                          <button
                            type="button"
                            className="sp-btn sp-btn--sm"
                            disabled={projectDecisionMutation.isPending}
                            onClick={() =>
                              projectDecisionMutation.mutate({
                                baseVersion: collection.decision_version,
                                projectId: pa.project_id,
                                expectedSuggestion: getExpectedProjectSuggestion(
                                  collection,
                                  pa.project_id,
                                ),
                                action: 'exclude',
                              })
                            }
                          >
                            <X size={14} strokeWidth={2} aria-hidden="true" />
                            <span>忽略</span>
                          </button>
                        </div>
                      )}
                    </div>
                    <ProjectSuggestionEvidence
                      association={pa}
                      attachments={collection.attachments}
                    />
                  </div>
                ))}
              </div>
            )}

            {filing.imageMaterialHint && <p className="sp-help">{filing.imageMaterialHint}</p>}

            {webArchiveConfirmOpen && showWebArchiveAction && (
              <div className="sp-org-summary-card" role="region" aria-label="确认网页内容归类材料">
                <div className="sp-org-field-label">即将发送至第三方文字模型的材料</div>
                <p className="sp-help sp-break-anywhere">
                  标题：{collection.manual_title?.trim() || '（无）'}
                </p>
                <p className="sp-help sp-break-anywhere">
                  选文/正文：{documentText === null ? '当前版本无法预览' : documentText || '（无）'}
                </p>
                <p className="sp-help sp-break-anywhere">
                  用途：{collection.intent.trim() || '（无）'}
                </p>
                <p className="sp-help">
                  网址与网页抓取正文不发送；如有手选项目，手选项目优先。
                </p>
                <div className="sp-row">
                  {hasWebArchiveConsent ? (
                    <button
                      type="button"
                      className="sp-btn sp-btn--sm sp-btn--primary"
                      disabled={archiveWebMutation.isPending}
                      onClick={() => archiveWebMutation.mutate()}
                    >
                      {archiveWebMutation.isPending ? '提交中…' : '确认发送并归类'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="sp-btn sp-btn--sm sp-btn--primary"
                      onClick={() => setConsentOpen(true)}
                    >
                      确认整理授权并继续
                    </button>
                  )}
                  <button
                    type="button"
                    className="sp-btn sp-btn--sm"
                    disabled={archiveWebMutation.isPending}
                    onClick={() => setWebArchiveConfirmOpen(false)}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}

            {webArchiveRecoveryConfirmOpen && filing.nextStep.kind === 'recover_web_archive' && (
              <div
                className="sp-org-summary-card"
                role="region"
                aria-label="确认重试网页归类"
              >
                <div className="sp-org-field-label">
                  {collection.organization.status === 'blocked' &&
                  collection.organization.error_code === 'quota_exceeded'
                    ? '确认重新排队网页归类'
                    : '确认重试网页归类'}
                </div>
                <p className="sp-help">
                  {collection.organization.status === 'blocked' &&
                  collection.organization.error_code === 'quota_exceeded'
                    ? '上次重试因为当前 AI 额度不足而暂停，还没有用掉额度。确认后会重新排队，发送时会使用 AI 额度。'
                    : '上次网页归类已经用过一次 AI 额度。确认后会用下面这些已保存的网页内容再归类一次，会再用一次 AI 额度。'}
                </p>
                <p className="sp-help sp-break-anywhere">
                  标题：{collection.manual_title?.trim() || '（无）'}
                </p>
                <p className="sp-help sp-break-anywhere">
                  选文/正文：{documentText === null ? '当前版本无法预览' : documentText || '（无）'}
                </p>
                <p className="sp-help sp-break-anywhere">
                  用途：{collection.intent.trim() || '（无）'}
                </p>
                <p className="sp-help">
                  网址与网页抓取正文不发送；如有手选项目，手选项目优先。
                </p>
                <div className="sp-row">
                  <button
                    type="button"
                    className="sp-btn sp-btn--sm sp-btn--primary"
                    disabled={isRecoverPendingForCurrent}
                    onClick={handleRecoverWebSubmit}
                  >
                    {isRecoverPendingForCurrent
                      ? '提交中…'
                      : collection.organization.status === 'blocked' &&
                          collection.organization.error_code === 'quota_exceeded'
                        ? '确认重新排队'
                        : '确认重新归类'}
                  </button>
                  <button
                    type="button"
                    className="sp-btn sp-btn--sm"
                    disabled={isRecoverPendingForCurrent}
                    onClick={() => setWebArchiveRecoveryConfirmOpen(false)}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}

            {(backfillError || decisionError || orgActionError) && (
              <div className="sp-banner sp-banner--error" role="alert">
                <span>{backfillError || decisionError || orgActionError}</span>
              </div>
            )}

            <details
              className="sp-details sp-filing-details"
              open={orgDetailsExpanded}
              onToggle={(e) => setOrgDetailsExpanded((e.target as HTMLDetailsElement).open)}
            >
              <summary>更多管理与整理详情</summary>
              {orgDetailsExpanded && (
                <div className="sp-stack sp-details-body">
                  {(filing.effectiveProjects.length > 0 || filing.rejectedProjects.length > 0) && (
                    <div className="sp-assoc-list">
                      {[...filing.effectiveProjects, ...filing.rejectedProjects].map((pa) => {
                        const isAuto = pa.decision === 'auto';
                        const isRejected = pa.decision === 'rejected';
                        return (
                          <div key={pa.project_id} className="sp-suggestion-card">
                            <div className="sp-suggestion-head">
                              <div className="sp-row">
                                <Link
                                  to={`/projects/${pa.project_id}`}
                                  className={`sp-tape ${projectToneClass(pa.project_id)}`}
                                >
                                  <span>{pa.name}</span>
                                </Link>
                                <span className={`sp-pill ${!isRejected ? 'sp-pill--green' : ''}`}>
                                  {pa.decision === 'manual' && '手动关联'}
                                  {pa.decision === 'confirmed' && '已确认'}
                                  {pa.decision === 'auto' && '自动归入'}
                                  {pa.decision === 'rejected' && '已忽略'}
                                </span>
                              </div>
                              {!isInTrash && (
                                <div className="sp-row">
                                  {isAuto && (
                                    <button
                                      type="button"
                                      className="sp-btn sp-btn--sm sp-btn--primary"
                                      disabled={projectDecisionMutation.isPending}
                                      onClick={() =>
                                        projectDecisionMutation.mutate({
                                          baseVersion: collection.decision_version,
                                          projectId: pa.project_id,
                                          action: 'include',
                                        })
                                      }
                                    >
                                      <Check size={14} strokeWidth={2} aria-hidden="true" />
                                      <span>确认</span>
                                    </button>
                                  )}
                                  {!isRejected && (
                                    <button
                                      type="button"
                                      className="sp-btn sp-btn--sm"
                                      disabled={projectDecisionMutation.isPending}
                                      onClick={() =>
                                        projectDecisionMutation.mutate({
                                          baseVersion: collection.decision_version,
                                          projectId: pa.project_id,
                                          action: 'exclude',
                                        })
                                      }
                                    >
                                      <X size={14} strokeWidth={2} aria-hidden="true" />
                                      <span>移除</span>
                                    </button>
                                  )}
                                  {isRejected && (
                                    <button
                                      type="button"
                                      className="sp-btn sp-btn--sm"
                                      disabled={projectDecisionMutation.isPending}
                                      onClick={() =>
                                        projectDecisionMutation.mutate({
                                          baseVersion: collection.decision_version,
                                          projectId: pa.project_id,
                                          action: 'reset',
                                        })
                                      }
                                    >
                                      恢复自动判断
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {!isInTrash && availableProjects.length > 0 && (
                    <div className="sp-classify-row">
                      <select
                        ref={manualProjectSelectRef}
                        aria-label="手动添加到项目"
                        className="sp-select sp-select--compact"
                        value={selectedProjectToAdd}
                        onChange={(e) => setSelectedProjectToAdd(e.target.value)}
                      >
                        <option value="">添加到项目…</option>
                        {availableProjects.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="sp-btn sp-btn--sm sp-btn--primary"
                        disabled={!selectedProjectToAdd || projectDecisionMutation.isPending}
                        onClick={() => {
                          if (!selectedProjectToAdd) return;
                          projectDecisionMutation.mutate(
                            {
                              baseVersion: collection.decision_version,
                              projectId: selectedProjectToAdd,
                              action: 'include',
                            },
                            { onSuccess: () => setSelectedProjectToAdd('') },
                          );
                        }}
                      >
                        加入项目
                      </button>
                    </div>
                  )}
                  {!isInTrash && <MoreProjectChoices query={projectsQuery} />}

                  {!isInTrash && (
                    <div className="sp-row">
                      {filing.nextStep.kind !== 'enable_item_ai' && (
                        <button
                          type="button"
                          className="sp-btn sp-btn--sm"
                          disabled={aiExclusionMutation.isPending}
                          onClick={() => aiExclusionMutation.mutate(!collection.ai_excluded)}
                        >
                          {collection.ai_excluded ? (
                            <>
                              <Sparkles size={14} strokeWidth={2} aria-hidden="true" />
                              <span>允许 AI 整理</span>
                            </>
                          ) : (
                            <>
                              <Ban size={14} strokeWidth={2} aria-hidden="true" />
                              <span>不参与 AI 整理</span>
                            </>
                          )}
                        </button>
                      )}

                      {canShowGenericRestartInDrawer && (
                        <button
                          type="button"
                          className="sp-btn sp-btn--sm"
                          disabled={restartOrgMutation.isPending}
                          onClick={() => restartOrgMutation.mutate()}
                        >
                          <RefreshCw
                            size={14}
                            strokeWidth={2}
                            className={restartOrgMutation.isPending ? 'sp-spin' : undefined}
                            aria-hidden="true"
                          />
                          <span>
                            {restartOrgMutation.isPending ? '提交中…' : orgDisplay.triggerLabel}
                          </span>
                        </button>
                      )}

                      {canShowGenericRestartInDrawer && textRetryHint && (
                        <span className="sp-help">{textRetryHint}</span>
                      )}

                      {showWebArchiveAction &&
                        !webArchiveConfirmOpen &&
                        !webArchiveRecoveryConfirmOpen &&
                        filing.nextStep.kind !== 'open_web_archive' && (
                          <button
                            type="button"
                            className="sp-btn sp-btn--sm"
                            disabled={archiveWebMutation.isPending}
                            onClick={() => setWebArchiveConfirmOpen(true)}
                          >
                            <Sparkles size={14} strokeWidth={2} aria-hidden="true" />
                            <span>{isOrgFailedOrBlocked ? '重试网页归类' : '按网页内容归类'}</span>
                          </button>
                        )}
                    </div>
                  )}

                  {/* The status line says only that it did not finish; the plain-language cause lives here. */}
                  {orgDisplay.reasonDetail && (
                    <p className="sp-help">上次整理没能完成。{orgDisplay.reasonDetail}</p>
                  )}
                  {filing.effectiveProjects.length > 0 && orgDisplay.kind === 'quota_exceeded' && (
                    <p className="sp-help">{orgDisplay.description}</p>
                  )}
                  {collection.organization.stages.length > 0 && (
                    <div className="sp-org-stages" aria-label="整理阶段进度">
                      {collection.organization.stages.map((stage) => (
                        <span
                          key={stage.name}
                          className={`sp-org-stage sp-org-stage--${stage.status}`}
                        >
                          <span>{stageNameLabel(stage.name)}</span>
                          <span>· {stageStatusLabel(stage.status)}</span>
                          {stage.attempts > 1 && <span>({stage.attempts}次)</span>}
                          {generationStageReason(stage) && <span>· {generationStageReason(stage)}</span>}
                        </span>
                      ))}
                    </div>
                  )}

                  {(collection.organization.summary ||
                    (collection.organization.generated_title &&
                      collection.organization.generated_title.trim() !==
                        (collection.manual_title?.trim() || collection.display_title?.trim()))) && (
                    <div className="sp-org-summary-card">
                      {collection.organization.generated_title &&
                        collection.organization.generated_title.trim() !==
                          (collection.manual_title?.trim() || collection.display_title?.trim()) && (
                          <div>
                            <div className="sp-org-field-label">
                              AI 建议标题
                              {collection.manual_title ? '（当前展示你的自定义标题）' : ''}
                            </div>
                            <div className="sp-org-field-value sp-org-field-value--title sp-break-anywhere">
                              {collection.organization.generated_title}
                            </div>
                          </div>
                        )}
                      {collection.organization.summary && (
                        <div>
                          <div className="sp-org-field-label">AI 摘要</div>
                          <p className="sp-org-field-value sp-break-anywhere">
                            {collection.organization.summary}
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                  {isAndroidWorkspace && searchPhrases}
                </div>
              )}
            </details>
          </div>

          <AIConsentModal
            open={consentOpen}
            onClose={() => setConsentOpen(false)}
            onEnabled={() => setOrgActionError(null)}
          />
        </section>

        {isAndroidWorkspace && <CollectionThreadTimeline collection={collection} />}

        {!isAndroidWorkspace && searchPhrases}

        {/* Secondary / collapsed extractions and revisions */}
        <section className="sp-section sp-section--quiet">
          <details
            className="sp-details"
            open={secondaryExpanded}
            onToggle={(e) => setSecondaryExpanded((e.target as HTMLDetailsElement).open)}
          >
            <summary>提取内容与修订历史</summary>
            <div className="sp-stack sp-details-body">
              {extractionsQuery.isSuccess && extractionsQuery.data.items.some(ext => ext.source_kind === 'url') && (
                <div className="sp-stack sp-stack--tight">
                  {extractionsQuery.data.items.filter(ext => ext.source_kind === 'url').map((ext) => (
                    <div key={ext.id} className="sp-help sp-break-anywhere">
                      网页正文：
                      {ext.text || ext.status}
                    </div>
                  ))}
                </div>
              )}

              <div>
                <button
                  type="button"
                  className="sp-btn sp-btn--sm"
                  onClick={() => setRevisionsOpen(true)}
                >
                  <History size={14} strokeWidth={2} aria-hidden="true" />
                  <span>查看修订历史 (v{collection.content_version})</span>
                </button>
              </div>
            </div>
          </details>
        </section>
        </div>
      </article>

      <Modal open={revisionsOpen} title="内容修订历史" onClose={() => setRevisionsOpen(false)}>
        {revisionsQuery.isLoading && <LoadingState message="加载历史版本…" />}
        {revisionsQuery.isError && (
          <div className="sp-help">
            {revisionsQuery.error instanceof ApiError && revisionsQuery.error.status === 404
              ? '历史版本接口暂未开放。'
              : getFriendlyErrorMessage(revisionsQuery.error)}
          </div>
        )}
        {!revisionsQuery.isLoading &&
          !revisionsQuery.isError &&
          (revisionsQuery.data?.items ?? []).length === 0 && (
            <EmptyState title="暂无历史版本记录" />
          )}
        <div className="sp-stack">
          {(revisionsQuery.data?.items ?? []).map((rev) => (
            <div key={rev.content_version} className="sp-conflict-pane">
              <div className="sp-row-between sp-revision-head">
                <strong>内容 v{rev.content_version}</strong>
                <span className="sp-help sp-tabular">{formatDateTime(rev.created_at)}</span>
              </div>
              <SafeDocumentView document={rev.document} />
              {rev.intent && <p className="sp-help">用途：{rev.intent}</p>}
            </div>
          ))}
        </div>
      </Modal>

      <PurgeConfirmModal
        open={purgeEnabled && purgeConfirmOpen}
        targetSummary={collection.display_title}
        isSubmitting={purgeMutation.isPending}
        onCancel={() => setPurgeConfirmOpen(false)}
        onConfirm={() => {
          if (purgeEnabled && !restoreMutation.isPending && !purgeMutation.isPending) {
            purgeMutation.mutate();
          }
        }}
      />
    </div>
  );
}
