import { confirmLeavingImageDraft } from '../lib/drafts';
import { isAndroidWorkspace } from '../lib/androidWorkspace';
import { isTextJustTheLink, isValidHttpUrl, trimUrlPunctuation } from '../lib/document';
import { followUpCountLabel, toFollowUpSourceFromSummary } from '../lib/followUp';
import { CollectionLink, useRecordOpened } from './CollectionLink';
import { useReadingPane } from '../lib/readingPane';
import {
  useEffect,
  useId,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  CornerDownRight,
  FileText,
  Image as ImageIcon,
  Link2,
  Mail,
  MailOpen,
  MoreHorizontal,
  MessageSquarePlus,
  Pencil,
  Trash2,
} from 'lucide-react';
import type { Attachment, Collection, CollectionSummary, SearchHit } from '../api/types';
import { getFriendlyErrorMessage, isApiErrorCode } from '../api/errors';
import { useApi } from '../context/ApiContext';
import { useFollowUp } from '../context/FollowUpContext';
import { useToast } from '../context/ToastContext';
import { applyReadReceipt } from '../lib/collectionReadState';
import { captureAuthSession, isSameAuthSession, type AuthSessionSnapshot } from '../lib/authSession';
import { canAnimateMotion } from '../lib/motion';
import {
  extractDomain,
  formatDateTime,
  formatRelativeTime,
  organizationStatusLabel,
  searchFieldLabel,
} from '../lib/format';
import { formatClock, isJustCreated } from '../lib/journal';
import { hasDistinctTitle, layoutText, ownText, type NoteLayout } from '../lib/noteLayout';
import type { ListView } from '../lib/listView';
import { projectToneClass } from '../lib/projectTone';
import { ActionMenu } from './ActionMenu';
import { PhraseText } from './PhraseText';
import { AttachmentGallery } from './AttachmentGallery';
import { Sprig } from './JournalArt';
import { formatShortUrl, LinkPreviewCard } from './LinkPreviewCard';
import { LinkStrip } from './LinkStrip';
import { HighlightText } from './StateBlocks';

const inFlightReadsBySession = new Map<number, number>();

function adjustInFlightReads(generation: number, delta: number): number {
  const next = Math.max(0, (inFlightReadsBySession.get(generation) ?? 0) + delta);
  if (next === 0) {
    inFlightReadsBySession.delete(generation);
  } else {
    inFlightReadsBySession.set(generation, next);
  }
  return next;
}

function sameText(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Search snippets earn their space only when they show text the card does not already show:
 * a short note's body, its title and its link card make a matching snippet a plain repeat.
 * Long bodies keep their snippets, since the match may sit past the clamped lines.
 */
function distinctSnippets(
  collection: CollectionSummary,
  snippets: SearchHit['snippets'],
  linkShown: boolean,
): SearchHit['snippets'] {
  const title = sameText(collection.display_title);
  const excerpt = sameText(collection.excerpt);
  return snippets.filter((snip) => {
    const text = sameText(snip.text);
    if (!text) return false;
    if (snip.field === 'search_phrase') return true;
    if (text === title || text === excerpt) return false;
    if (linkShown && isTextJustTheLink(text, collection.original_url)) return false;
    return !(excerpt.length <= 160 && excerpt.includes(text));
  });
}

// The API can use the host or the first 200 characters of a pasted URL
// as a fallback title. A reading list needs a recognisable, query-free label.
function briefLabel(note: CollectionSummary) {
  const heading = note.display_title.trim();
  const url = note.original_url;
  if (!url || !isValidHttpUrl(url)) return { title: heading || ownText(note) || '无标题' };
  const shortUrl = formatShortUrl(url);
  const withoutSource = (value: string) => value.replace(/https?:\/\/[^\s<>]+/giu, (raw: string, index: number) => {
    const address = trimUrlPunctuation(raw);
    const atEnd = index + raw.length === value.length;
    if (!isTextJustTheLink(address, url) && raw !== url && !(atEnd && url.startsWith(raw))) return raw;
    if (index === 0 || (atEnd && /\s/u.test(value[index - 1]))) return '';
    return shortUrl + raw.slice(address.length);
  }).trim();
  const remark = withoutSource(note.excerpt ?? '');
  const sourceTitle = withoutSource(note.link_preview?.source_title ?? '');
  const distinct = heading === extractDomain(url) ? '' : withoutSource(heading);
  const title = distinct || remark.split('\n', 1)[0] || sourceTitle || shortUrl;
  return { title, remark, shortUrl, sourceTitle };
}

export function CollectionCard({
  collection,
  attachments,
  snippets,
  searchQuery = '',
  timeStyle = 'relative',
  flipKey,
  selection,
  currentProjectId,
  view = 'timeline',
  layout: givenLayout,
}: {
  collection: CollectionSummary;
  attachments?: Attachment[];
  snippets?: SearchHit['snippets'];
  searchQuery?: string;
  /** "clock" inside day-grouped lists, where the day is already shown by the group stamp. */
  timeStyle?: 'relative' | 'clock';
  /** List motion key; pass null when a wrapper around the card owns the motion instead. */
  flipKey?: string | null;
  /** Selection mode: the card toggles its checkbox instead of opening, and hides its actions. */
  selection?: { selected: boolean; onToggle: () => void; disabled?: boolean };
  /** The project whose page lists this card; its chip is left out of the footer. */
  currentProjectId?: string;
  view?: ListView;
  /** How the list set this note; a card on its own works it out from its text. */
  layout?: NoteLayout;
}) {
  const api = useApi();
  const { pushToast } = useToast();
  const navigate = useNavigate();
  const recordOpened = useRecordOpened();
  const readingPane = useReadingPane();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { openFollowUp } = useFollowUp();

  const isUnread = !collection.read_at;
  const [prevUnread, setPrevUnread] = useState(isUnread);
  const [justRead, setJustRead] = useState(false);

  if (prevUnread !== isUnread) {
    setPrevUnread(isUnread);
    if (prevUnread && !isUnread && canAnimateMotion()) {
      setJustRead(true);
    } else if (isUnread) {
      setJustRead(false);
    }
  }

  useEffect(() => {
    if (!justRead) return;
    const timer = window.setTimeout(() => setJustRead(false), 160);
    return () => window.clearTimeout(timer);
  }, [justRead]);

  type ListRow = CollectionSummary | SearchHit;
  type InfiniteListCache = {
    pages: Array<{ items: ListRow[]; next_cursor?: string }>;
    pageParams: unknown[];
  };

  const patchTargetReadAt = (
    targetReadAt: string | undefined,
    options?: {
      expectedCurrentReadAt?: string | undefined;
      enforceMatch?: boolean;
      maxResourceVersion?: number;
      serverCollection?: Collection;
    },
  ) => {
    const mergeSummary = (item: CollectionSummary): CollectionSummary => {
      const updated = options?.serverCollection;
      if (!updated) {
        return { ...item, read_at: targetReadAt };
      }
      return {
        ...item,
        display_title: updated.display_title,
        content_types: updated.content_types,
        projects: updated.projects,
        tags: updated.tags,
        organization_status: updated.organization?.status ?? item.organization_status,
        read_at: updated.read_at,
        created_at: updated.created_at,
        updated_at: updated.updated_at,
        resource_version: updated.resource_version,
        has_suggestion: updated.has_suggestion,
        original_url: updated.original_url,
        thread_id: updated.thread_id ?? item.thread_id,
        source_collection_id: updated.source_collection_id ?? item.source_collection_id,
        follow_up_count: updated.follow_up_count ?? item.follow_up_count,
      };
    };

    const patchList = (old: InfiniteListCache | undefined) => {
      if (!old || !Array.isArray(old.pages)) return old;
      let touched = false;
      const pages = old.pages.map((page) => {
        if (!Array.isArray(page.items)) return page;
        let pageTouched = false;
        const items = page.items.map((row) => {
          const item = 'collection' in row ? row.collection : row;
          if (item.id !== collection.id) return row;
          if (
            options?.maxResourceVersion !== undefined &&
            item.resource_version > options.maxResourceVersion
          ) {
            return row;
          }
          if (options?.enforceMatch && item.read_at !== options.expectedCurrentReadAt) {
            return row;
          }
          pageTouched = true;
          const updatedItem = mergeSummary(item);
          return 'collection' in row ? { ...row, collection: updatedItem } : updatedItem;
        });
        if (!pageTouched) return page;
        touched = true;
        return { ...page, items };
      });
      return touched ? { ...old, pages } : old;
    };

    queryClient.setQueriesData<InfiniteListCache>({ queryKey: ['collections'] }, patchList);
    queryClient.setQueriesData<InfiniteListCache>({ queryKey: ['project-collections'] }, patchList);
    queryClient.setQueriesData<InfiniteListCache>({ queryKey: ['collections-command'] }, patchList);
    if (options?.serverCollection) {
      applyReadReceipt(queryClient, options.serverCollection);
      return;
    }
    queryClient.setQueryData<Collection>(['collection', collection.id], (old) => {
      if (!old) return old;
      if (
        options?.maxResourceVersion !== undefined &&
        old.resource_version > options.maxResourceVersion
      ) {
        return old;
      }
      if (options?.enforceMatch && old.read_at !== options.expectedCurrentReadAt) return old;
      return { ...old, read_at: targetReadAt };
    });
  };

  const toggleReadMutation = useMutation<
    Collection,
    unknown,
    boolean,
    {
      capturedSession: AuthSessionSnapshot;
      prevReadAt: string | undefined;
      optimisticReadAt: string | undefined;
      targetRead: boolean;
    }
  >({
    mutationFn: (targetRead) => api.setReadState(collection.id, { read: targetRead }),
    onMutate: async (targetRead) => {
      const capturedSession = captureAuthSession();
      adjustInFlightReads(capturedSession.generation, 1);

      await queryClient.cancelQueries({ queryKey: ['collections'] });
      await queryClient.cancelQueries({ queryKey: ['project-collections'] });
      await queryClient.cancelQueries({ queryKey: ['collections-command'] });
      await queryClient.cancelQueries({ queryKey: ['collection', collection.id] });

      const prevReadAt = collection.read_at;
      const optimisticReadAt = targetRead ? (prevReadAt ?? new Date().toISOString()) : undefined;
      if (isSameAuthSession(capturedSession)) {
        patchTargetReadAt(optimisticReadAt);
      }

      return { capturedSession, prevReadAt, optimisticReadAt, targetRead };
    },
    onSuccess: (updated, _targetRead, context) => {
      if (!isSameAuthSession(context?.capturedSession)) return;
      patchTargetReadAt(updated.read_at, {
        maxResourceVersion: updated.resource_version,
        serverCollection: updated,
      });
    },
    onError: (err, _targetRead, context) => {
      if (!context || !isSameAuthSession(context.capturedSession)) return;
      patchTargetReadAt(context.prevReadAt, {
        expectedCurrentReadAt: context.optimisticReadAt,
        enforceMatch: true,
      });
      pushToast({ message: getFriendlyErrorMessage(err), tone: 'error' });
    },
    onSettled: (_data, err, _targetRead, context) => {
      if (!context) return;
      const remaining = adjustInFlightReads(context.capturedSession.generation, -1);
      if (!isSameAuthSession(context.capturedSession)) return;
      if (err) {
        void queryClient.invalidateQueries({ queryKey: ['collection', collection.id] });
      }
      if (remaining === 0) {
        void queryClient.invalidateQueries({ queryKey: ['collections'] });
        void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
      }
    },
  });

  const trashMutation = useMutation({
    mutationFn: async () => {
      const session = captureAuthSession();
      const trashed = await api.trashCollection(collection.id, {
        base_resource_version: collection.resource_version,
      });
      return { trashed, session };
    },
    onSuccess: ({ trashed, session }) => {
      if (!isSameAuthSession(session)) return;
      // The note is leaving the list, so the pane showing it goes too.
      if (readingPane?.openId === collection.id) readingPane.close();
      void queryClient.invalidateQueries({ queryKey: ['tags'] });
      void queryClient.invalidateQueries({ queryKey: ['collections'] });
      void queryClient.invalidateQueries({ queryKey: ['collection', collection.id] });
      void queryClient.invalidateQueries({ queryKey: ['collection-thread'] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      void queryClient.invalidateQueries({ queryKey: ['project'] });
      void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
      pushToast({
        message: '已移入回收站',
        actionLabel: '撤销',
        onAction: async () => {
          const actionSession = captureAuthSession();
          try {
            await api.restoreCollection(collection.id, {
              base_resource_version: trashed.resource_version,
            });
            if (!isSameAuthSession(actionSession)) return;
            void queryClient.invalidateQueries({ queryKey: ['collections'] });
            void queryClient.invalidateQueries({ queryKey: ['collection', collection.id] });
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
            void queryClient.invalidateQueries({ queryKey: ['collection', collection.id] });
          }
        },
      });
    },
    onError: (err) => {
      pushToast({ message: getFriendlyErrorMessage(err), tone: 'error' });
      if (isApiErrorCode(err, 'resource_conflict') || isApiErrorCode(err, 'not_found')) {
        void queryClient.invalidateQueries({ queryKey: ['collections'] });
        void queryClient.invalidateQueries({ queryKey: ['collection', collection.id] });
        void queryClient.invalidateQueries({ queryKey: ['project-collections'] });
      }
    },
  });

  const effectiveProjects = collection.projects.filter(
    (p) => p.decision === 'manual' || p.decision === 'confirmed' || p.decision === 'auto',
  );
  // On a project page every card belongs to that project, so its chip would only repeat the title.
  const otherProjects = currentProjectId
    ? effectiveProjects.filter((p) => p.project_id !== currentProjectId)
    : effectiveProjects;
  const visibleProjects = otherProjects.slice(0, 2);
  const hiddenProjects = otherProjects.slice(visibleProjects.length);
  const extraProjectsCount = hiddenProjects.length;
  const extraProjectsLabel =
    extraProjectsCount > 0
      ? `还有 ${extraProjectsCount} 个关联项目：${hiddenProjects.map((p) => p.name).join('、')}`
      : '';

  const effectiveTags = collection.tags.filter((t) => t.decision !== 'rejected');
  const visibleTags = effectiveTags.slice(0, 3);
  const hiddenTags = effectiveTags.slice(visibleTags.length);
  const extraTagsCount = hiddenTags.length;
  const extraTagsLabel =
    extraTagsCount > 0
      ? `还有 ${extraTagsCount} 个标签：${hiddenTags.map((t) => `#${t.path}`).join('、')}`
      : '';

  const showTitle = hasDistinctTitle(collection);
  // Queued and running are one thing to the reader: the system is still filing this note.
  const isOrganizing =
    collection.organization_status === 'queued' || collection.organization_status === 'running';
  const showOrgStatus =
    isOrganizing ||
    collection.organization_status === 'failed' ||
    collection.organization_status === 'blocked';

  const detailState = { from: `${location.pathname}${location.search}` };
  const isReading = readingPane?.openId === collection.id;
  // Beside a list with a reading pane the note opens there; elsewhere as its own page.
  const openDetail = (edit?: boolean) => {
    if (readingPane) {
      if (!readingPane.open(collection.id, { edit })) return;
    } else {
      if (!confirmLeavingImageDraft()) return;
      navigate(`/collections/${collection.id}`, { state: edit === undefined ? detailState : { ...detailState, edit } });
    }
    recordOpened(collection.id);
  };
  const hasUrl = collection.content_types.includes('url');
  const hasImage = collection.content_types.includes('image');
  const hasRenderedUrlBar = Boolean(collection.original_url && isValidHttpUrl(collection.original_url));
  const effectiveAttachments: Attachment[] =
    attachments && attachments.length > 0
      ? attachments
      : collection.cover_attachment_id
        ? [
            {
              id: collection.cover_attachment_id,
              filename: collection.display_title
                ? `${collection.display_title} 封面`
                : '图片附件',
              mime_type: 'image/png',
              size_bytes: 0,
              position: 0,
            },
          ]
        : [];
  const hasRenderedThumbnails = effectiveAttachments.length > 0;
  // A note whose whole body is its link reads better as the link card alone.
  const showExcerpt =
    Boolean(collection.excerpt) &&
    !(hasRenderedUrlBar && isTextJustTheLink(collection.excerpt, collection.original_url));
  const visibleSnippets = snippets ? distinctSnippets(collection, snippets, hasRenderedUrlBar) : [];
  const followUpCountText = followUpCountLabel(collection.follow_up_count);

  const handleCardClick = (e: ReactMouseEvent<HTMLElement>) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (window.getSelection()?.toString().trim()) return;
    const target = e.target;
    const targetElement =
      target instanceof Element
        ? target
        : target instanceof Node
          ? target.parentElement
          : null;
    if (
      targetElement?.closest(
        'a, button, input, textarea, select, [role="button"], [role="menuitem"], [role="menu"], [role="dialog"], .sp-popover, .sp-sheet-scrim, .sp-lightbox-backdrop',
      )
    ) {
      return;
    }
    if (selection) {
      if (!selection.disabled) selection.onToggle();
      return;
    }
    openDetail();
  };

  const handleCardKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget || e.nativeEvent.isComposing || e.keyCode === 229 ||
        e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.repeat) return;
    const key = e.key.toLowerCase();
    if (selection) {
      if (key === 'enter' || key === ' ') {
        e.preventDefault();
        if (!selection.disabled) selection.onToggle();
      }
      return;
    }
    if (key === 'enter' || key === 'e') {
      e.preventDefault();
      openDetail(key === 'e');
    } else if (key === 'f') {
      e.preventDefault();
      openFollowUp(toFollowUpSourceFromSummary(collection));
    } else if (key === 'r' && !toggleReadMutation.isPending) {
      e.preventDefault(); toggleReadMutation.mutate(Boolean(isUnread));
    }
  };

  // Keep selection and actions consistent across the different layouts.
  const brief = !isAndroidWorkspace && view === 'compact' ? briefLabel(collection) : undefined;
  const label = brief?.title ?? collection.display_title;
  const selectionDescriptionId = useId();
  const selectingNote = Boolean(selection) && !isAndroidWorkspace;
  // Inert card links should not hide the differences between two notes with the same title.
  const selectionDescription = selectingNote && [
    brief?.shortUrl ? brief.remark : collection.excerpt,
    brief?.shortUrl || (collection.original_url !== collection.excerpt && collection.original_url),
    brief?.shortUrl ? brief.sourceTitle : collection.link_preview?.source_title,
    ...visibleProjects.map((project) => project.name),
    ...visibleTags.map((tag) => tag.path),
  ].filter(Boolean).join('，');
  const timestamp = (
    <time dateTime={collection.created_at} title={formatDateTime(collection.created_at)}>
      {timeStyle === 'clock'
        ? formatClock(collection.created_at)
        : formatRelativeTime(collection.created_at, isAndroidWorkspace ? 'full' : 'compact')}
    </time>
  );
  const timeRow = (
    <>
      {selection && (
        <input
          type="checkbox"
          className="sp-note-select"
          aria-label={`选择「${label}」`}
          aria-describedby={selectionDescription ? selectionDescriptionId : undefined}
          checked={selection.selected}
          disabled={selection.disabled}
          onChange={selection.onToggle}
        />
      )}
      {selectionDescription && <span id={selectionDescriptionId} hidden>{selectionDescription}</span>}
      {selectingNote ? timestamp : (
        <CollectionLink
          id={collection.id}
          state={detailState}
          className="sp-note-time-link"
          aria-label={`查看详情：${label}`}
        >
          {timestamp}
        </CollectionLink>
      )}
    </>
  );
  const unreadMark = (isUnread || justRead) && (
    <span
      className={`sp-unread-dot ${isUnread ? '' : 'is-read'}`}
      role={isUnread ? 'img' : undefined}
      aria-label={isUnread ? '未读' : undefined}
      title={isUnread ? '未读' : undefined}
      aria-hidden={isUnread ? undefined : 'true'}
    />
  );
  const organizationMark = (
    <>
      {collection.organization_status === 'partial' && (
        <span className="sp-pill">{organizationStatusLabel('partial')}</span>
      )}
      {showOrgStatus &&
        (collection.organization_status === 'failed' ||
        collection.organization_status === 'blocked' ? (
          <CollectionLink
            id={collection.id}
            state={detailState}
            className={`sp-pill ${
              collection.organization_status === 'failed'
                ? 'sp-pill--danger'
                : 'sp-pill--warning'
            }`}
          >
            {collection.organization_status === 'failed' && effectiveProjects.length > 0
              ? '上次整理没能完成'
              : organizationStatusLabel(collection.organization_status)}
          </CollectionLink>
        ) : (
          <span className="sp-note-organizing" role="status">
            <span className="sp-note-organizing-dot" aria-hidden="true" />
            {organizationStatusLabel(collection.organization_status)}
          </span>
        ))}
    </>
  );
  const statusMarks = (
    <>
      {hasUrl && !hasRenderedUrlBar && (
        <span className="sp-note-kind" role="img" aria-label="含网址" title="含网址">
          <Link2 size={13} strokeWidth={2.2} aria-hidden="true" />
        </span>
      )}
      {hasImage && !hasRenderedThumbnails && (
        <span className="sp-note-kind" role="img" aria-label="含图片" title="含图片">
          <ImageIcon size={13} strokeWidth={2.2} aria-hidden="true" />
        </span>
      )}
      {isAndroidWorkspace && unreadMark}
      {organizationMark}
    </>
  );
  const followUpButton = !selection && (
    <button
      type="button"
      className="sp-note-follow-up-btn"
      aria-label={`续写 ${collection.display_title}`}
      onClick={() => openFollowUp(toFollowUpSourceFromSummary(collection))}
    >
      <MessageSquarePlus size={13} strokeWidth={2} aria-hidden="true" />
      <span>续写</span>
    </button>
  );
  const moreMenu = !selection && (
    <ActionMenu
      label="更多操作"
      menuLabel="收藏操作菜单"
      wrapClassName="sp-note-more-wrap"
      triggerClassName="sp-note-more-btn"
      trigger={<MoreHorizontal size={16} strokeWidth={2} aria-hidden="true" />}
    >
      {(close) => (
        <>
          <button
            type="button"
            role="menuitem"
            className="sp-menu-item"
            disabled={toggleReadMutation.isPending}
            onClick={() => {
              close();
              toggleReadMutation.mutate(Boolean(isUnread));
            }}
          >
            {collection.read_at ? (
              <Mail size={16} strokeWidth={2} aria-hidden="true" />
            ) : (
              <MailOpen size={16} strokeWidth={2} aria-hidden="true" />
            )}
            <span>{collection.read_at ? '标为未读' : '标为已读'}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="sp-menu-item"
            onClick={() => {
              close();
              openFollowUp(toFollowUpSourceFromSummary(collection));
            }}
          >
            <MessageSquarePlus size={16} strokeWidth={2} aria-hidden="true" />
            <span>续写</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="sp-menu-item"
            onClick={() => {
              close();
              openDetail(true);
            }}
          >
            <Pencil size={16} strokeWidth={2} aria-hidden="true" />
            <span>编辑</span>
          </button>
          <div className="sp-menu-divider" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="sp-menu-item sp-menu-item--danger"
            disabled={trashMutation.isPending}
            onClick={() => {
              if (trashMutation.isPending) return;
              // Respond on press: the menu closes and the card starts leaving before the server answers.
              close();
              trashMutation.mutate();
            }}
          >
            <Trash2 size={16} strokeWidth={2} aria-hidden="true" />
            <span>移入回收站</span>
          </button>
        </>
      )}
    </ActionMenu>
  );
  const projectChips = (
    <>
      {visibleProjects.map((p) => (
        <Link
          key={p.project_id}
          to={`/projects/${p.project_id}`}
          className={`sp-project-chip ${projectToneClass(p.project_id)}`}
          aria-label={p.decision === 'auto' ? `自动归入 · ${p.name}` : p.name}
          title={p.decision === 'auto' ? `自动归入 · ${p.name}` : p.name}
        >
          <span className="sp-project-chip-dot" aria-hidden="true" />
          <span className="sp-truncate">{p.name}</span>
          {p.decision === 'auto' && (
            <span className="sp-project-chip-ai" aria-hidden="true">
              ✦
            </span>
          )}
        </Link>
      ))}
      {extraProjectsCount > 0 && (
        <CollectionLink
          id={collection.id}
          state={detailState}
          className="sp-footer-more"
          aria-label={extraProjectsLabel}
          title={extraProjectsLabel}
        >
          +{extraProjectsCount}
        </CollectionLink>
      )}
    </>
  );
  const tagLinks = (
    <>
      {visibleTags.map((t) => (
        <Link
          key={t.tag_id}
          title={t.path}
          className="sp-tag sp-tag--quiet"
          to={`/collections?tag_id=${t.tag_id}`}
          state={{ tagName: t.path }}
        >
          #{t.path}
        </Link>
      ))}
      {extraTagsCount > 0 && (
        <CollectionLink
          id={collection.id}
          state={detailState}
          className="sp-footer-more"
          aria-label={extraTagsLabel}
          title={extraTagsLabel}
        >
          +{extraTagsCount}
        </CollectionLink>
      )}
    </>
  );
  const hasProjectsOrTags = visibleProjects.length > 0 || visibleTags.length > 0;
  const followUpCount = followUpCountText && (
    <CollectionLink
      id={collection.id}
      state={detailState}
      hash="#follow-up-thread"
      className="sp-pill sp-follow-up-pill"
      aria-label={followUpCountText}
      title={followUpCountText}
    >
      <CornerDownRight size={12} strokeWidth={2} aria-hidden="true" />
      <span>{collection.follow_up_count} 条续写</span>
    </CollectionLink>
  );
  const snippetList = visibleSnippets.length > 0 && (
    <div className="sp-note-snippets">
      {visibleSnippets.slice(0, 4).map((snip, idx) => (
        <div key={idx} className="sp-break-anywhere">
          <span className="sp-note-snippet-field">{searchFieldLabel(snip.field)}</span>
          <HighlightText text={snip.text} query={searchQuery} />
        </div>
      ))}
    </div>
  );
  const coverPictures = hasRenderedThumbnails && (
    <div className="sp-note-cover" inert={selectingNote}>
      <AttachmentGallery
        attachments={effectiveAttachments}
        compact
        className="sp-note-gallery"
      />
      {!attachments && (collection.attachment_count ?? 0) > 1 && (
        <span className="sp-note-cover-count">共 {collection.attachment_count} 张</span>
      )}
    </div>
  );
  const cardProps = {
    'data-keyboard-card': true,
    'data-collection-id': collection.id,
    'data-flip-key': flipKey === null ? undefined : (flipKey ?? collection.id),
    'aria-current': isReading ? ('true' as const) : undefined,
    'aria-busy': trashMutation.isPending || undefined,
    'aria-label': label,
    'aria-describedby': selectionDescription ? selectionDescriptionId : undefined,
    tabIndex: 0,
    onClick: handleCardClick,
    onKeyDown: handleCardKeyDown,
  };
  const stateClass = `${isJustCreated(collection.created_at) ? 'sp-note--fresh' : ''} ${
    trashMutation.isPending ? 'is-leaving' : ''
  } ${selection ? 'is-selecting' : ''} ${selection?.selected ? 'is-selected' : ''} ${isReading ? 'is-reading' : ''}`;

  if (brief) {
    const project = visibleProjects[0];
    const automatic = project?.decision === 'auto';
    const tag = visibleTags[0];
    const { title, shortUrl } = brief;
    const Icon = hasImage ? ImageIcon : hasUrl ? Link2 : FileText;
    const kind = hasImage ? (hasUrl ? '含图片和网址' : '含图片') : hasUrl ? '含网址' : '文字';
    const meta = project?.name || (tag && '#' + tag.path);
    return (
      <article {...cardProps} className={`sp-note qy-brief ${stateClass}`}>
        <div className="qy-brief-kind">
          {unreadMark}
          <Icon size={17} strokeWidth={1.8} role="img" aria-label={kind} />
        </div>
        <h3 className="qy-brief-title" title={shortUrl && shortUrl !== title ? title + ' · ' + shortUrl : title}>
          {selectingNote ? title : (
            <CollectionLink id={collection.id} state={detailState}>{title}</CollectionLink>
          )}
        </h3>
        {meta && (
          <span className={`qy-brief-meta ${project ? projectToneClass(project.project_id) : ''}`}
            title={automatic ? `自动归入 · ${meta}` : meta}>
            {project && <span className="sp-project-chip-dot" aria-hidden="true" />}
            {automatic && <span className="sp-sr-only">自动归入 · </span>}
            <span className="sp-truncate">{meta}</span>
            {automatic && <span aria-hidden="true">✦</span>}
          </span>
        )}
        {(showOrgStatus || collection.organization_status === 'partial') && (
          <div className="qy-brief-status" inert={selectingNote}>{organizationMark}</div>
        )}
        <div className="qy-brief-time">{timeRow}</div>
        {moreMenu}
      </article>
    );
  }

  if (!isAndroidWorkspace) {
    const gallery = view === 'gallery';
    const text = ownText(collection);
    const layout = givenLayout ?? layoutText(text, showTitle);
    // Search shows the text as it was written, with its matches marked.
    const kind = searchQuery ? 'passage' : layout.kind;
    // The API's fallback title stays the hostname even after a preview arrives.
    const linkOnly = hasRenderedUrlBar && !text && !searchQuery;
    const heading = collection.display_title.trim().replace(/^www\./, '');
    const showHeading = showTitle && !(linkOnly && (
      heading === extractDomain(collection.original_url)?.replace(/^www\./, '') ||
      heading === collection.link_preview?.source_title?.trim().replace(/^www\./, '')
    ));
    const toneProject = effectiveProjects[0]?.project_id;
    // Gallery tiles and the narrow list beside a reader have no project margin.
    const inlineProjects = gallery || Boolean(readingPane?.openId);
    const hasInfo = (inlineProjects && visibleProjects.length > 0) || visibleTags.length > 0 || Boolean(followUpCountText) || showOrgStatus ||
      collection.organization_status === 'partial' || (hasImage && !hasRenderedThumbnails) || (hasUrl && !hasRenderedUrlBar);
    const plain = Boolean(searchQuery) || (gallery && showHeading) ||
      (kind === 'passage' && (showHeading || !layout.lead));
    const body = (showHeading || text || snippetList || hasRenderedUrlBar) && (
      <div className="qy-note-content" inert={selectingNote}>
        {(showHeading || text) && (
          <div className="qy-note-words">
            <div className="qy-note-text">
              {showHeading && (
                <h3 className={`sp-note-title ${!gallery && text && kind !== 'passage' ? 'qy-note-label' : ''}`}>
                  <CollectionLink id={collection.id} state={detailState}>
                    {gallery
                      ? <PhraseText text={collection.display_title} />
                      : <HighlightText text={collection.display_title} query={searchQuery} />}
                  </CollectionLink>
                </h3>
              )}
              {text && plain && (
                <p className="sp-note-body sp-note-body--clamped">
                  <HighlightText text={text} query={searchQuery} />
                </p>
              )}
              {text && !plain && <p className="qy-lead"><PhraseText text={layout.lead} /></p>}
              {text && !plain && layout.rest && (
                <p className="sp-note-body sp-note-body--clamped">{layout.rest}</p>
              )}
            </div>
            {layout.paper && !searchQuery && toneProject && <Sprig projectId={toneProject} />}
          </div>
        )}
        {snippetList}
        {collection.original_url && (
          <LinkStrip url={collection.original_url} preview={collection.link_preview} summary={!text} />
        )}
      </div>
    );
    const time = <div className="qy-note-time">{timeRow}{unreadMark}</div>;
    const actions = !selection && (
      <div className="qy-note-actions">
        {followUpButton}
        {moreMenu}
      </div>
    );
    const info = hasInfo && (
      <div className="qy-note-info" inert={selectingNote}>
        {inlineProjects && projectChips}
        {tagLinks}
        {followUpCount}
        {statusMarks}
      </div>
    );
    return (
      <article
        {...cardProps}
        className={`sp-note qy-note ${stateClass}`}
        data-layout={kind}
        data-paper={searchQuery ? undefined : layout.paper}
        data-run={inlineProjects || selection || searchQuery ? undefined : layout.run}
        data-time={timeStyle}
      >
        {gallery ? (
          <>
            <div className="qy-tile-body">
              {coverPictures}
              {body}
              {info}
            </div>
            <footer className="qy-tile-footer">{time}{actions}</footer>
          </>
        ) : (
          <>
            {time}
            {!inlineProjects && visibleProjects.length > 0 && <div className="qy-note-projects" inert={selectingNote}>{projectChips}</div>}
            <span
              className={`qy-note-dot ${isUnread ? 'is-unread' : ''} ${toneProject ? projectToneClass(toneProject) : ''}`}
              title={isUnread ? '未读' : undefined}
              aria-hidden="true"
            />
            {body}
            {coverPictures}
            {info}
            {actions}
          </>
        )}
      </article>
    );
  }

  const text = ownText(collection);
  const layout = givenLayout ?? layoutText(text, showTitle);

  return (
    <article
      {...cardProps}
      className={`sp-note ${stateClass}`}
      data-layout={!searchQuery ? layout.kind : undefined}
      data-paper={!searchQuery ? layout.paper : undefined}
    >
      <div className="sp-note-meta">
        {timeRow}
        {statusMarks}
        {/* Lives in the meta row so a note without projects or tags needs no footer line. */}
        {followUpButton}
        {moreMenu}
      </div>

      {showTitle && (
        <h3 className="sp-note-title">
          <CollectionLink id={collection.id} state={detailState}>
            {searchQuery ? (
              <HighlightText text={collection.display_title} query={searchQuery} />
            ) : (
              collection.display_title
            )}
          </CollectionLink>
        </h3>
      )}

      {showExcerpt && (searchQuery ? (
        collection.excerpt && (
          <p className="sp-note-body sp-note-body--clamped">
            <HighlightText text={collection.excerpt} query={searchQuery} />
          </p>
        )
      ) : layout.kind === 'link' ? null : layout.kind === 'sentence' || layout.kind === 'line' ? (
        <p className="sp-note-lead"><PhraseText text={layout.lead} /></p>
      ) : layout.kind === 'headword' ? (
        <>
          <p className="sp-note-lead sp-note-lead--headword"><PhraseText text={layout.lead} /></p>
          <p className="sp-note-body sp-note-body--clamped">{layout.rest}</p>
        </>
      ) : layout.lead && !showTitle ? (
        <>
          <p className="sp-note-lead sp-note-lead--opening"><PhraseText text={layout.lead} /></p>
          <p className="sp-note-body sp-note-body--clamped">{layout.rest}</p>
        </>
      ) : text ? (
        <p className="sp-note-body sp-note-body--clamped">{text}</p>
      ) : null)}

      {snippetList}

      {collection.original_url && (
        <LinkPreviewCard
          originalUrl={collection.original_url}
          preview={collection.link_preview}
          variant="card"
        />
      )}

      {coverPictures}

      {(hasProjectsOrTags || followUpCount) && (
        <div className="sp-note-footer">
          {hasProjectsOrTags && <div className="sp-note-footer-meta">{projectChips}{tagLinks}</div>}
          {followUpCount && <div className="sp-note-footer-actions">{followUpCount}</div>}
        </div>
      )}
    </article>
  );
}
