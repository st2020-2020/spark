import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  ChevronRight,
  Folder,
  Inbox,
  Layers,
  Library,
  LogOut,
  Menu,
  MoreHorizontal,
  PenLine,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  Smartphone,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { isAndroidWorkspace, isGalleryRoute } from '../lib/androidWorkspace';
import { GalleryHeader, GalleryNavigation } from './GalleryChrome';
import { useApi } from '../context/ApiContext';
import { useAuth } from '../context/AuthContext';
import { useOrganizationEvents } from '../context/OrganizationEventsContext';
import { confirmLeavingImageDraft } from '../lib/drafts';
import { handleMenuKeyDown } from '../lib/menuKeyboard';
import { useMobileBackLayer } from '../lib/mobileBack';
import {
  canAnimateMotion,
  prefersReducedMotion,
  SHEET_EXIT_MS,
  useSheetSwipeDismiss,
} from '../lib/motion';
import {
  canOpenMobileDrafts,
  hasLocalDraftsEntry,
  isMobileHost,
  notifyMobileAuthChanged,
  openMobileLocalDrafts,
} from '../lib/mobileBridge';
import { usePageImageDrop } from '../lib/pageImageDrop';
import { projectToneClass } from '../lib/projectTone';
import { useCollectionCounts } from '../lib/counts';
import { formatShortcut, isTouchDevice } from '../lib/shortcuts';
import {
  DEFAULT_SIDEBAR_ITEMS,
  loadSidebarPrefs,
  pruneSidebarPinnedIds,
  resolveSidebarProjects,
  saveSidebarPrefs,
  subscribeSidebarPrefs,
  togglePinnedWithMeta,
  type SidebarPrefs,
} from '../lib/sidebarPrefs';
import { useWideReading } from '../lib/readingPane';
import { BrandLink, SparkGlyph } from './Brand';
import { CommandPalette } from './CommandPalette';
import { SidebarCustomizePopover } from './SidebarCustomizePopover';
import { TagNavigation } from './Tags';
import { QuickCaptureSheet } from './QuickCaptureSheet';
import { ActivityCalendar } from './ActivityCalendar';

function formatBadgeCount(count: number): string {
  return count > 99 ? '99+' : String(count);
}

export function AppShell({
  wide = false,
  children,
}: {
  wide?: boolean;
  children: ReactNode;
}) {
  const api = useApi();
  const { user, logout } = useAuth();
  const { pendingSuggestionsCount } = useOrganizationEvents();
  const navigate = useNavigate();
  const location = useLocation();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerRendered, setDrawerRendered] = useState(false);
  const [drawerClosing, setDrawerClosing] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [inputFocusedMobile, setInputFocusedMobile] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [commandInitialQuery, setCommandInitialQuery] = useState('');
  const [captureOpen, setCaptureOpen] = useState(false);
  const [sidebarPrefs, setSidebarPrefs] = useState<SidebarPrefs>(() => loadSidebarPrefs(user?.id));
  const [projectCustomizeOpen, setProjectCustomizeOpen] = useState(false);
  const [projectPopoverSearch, setProjectPopoverSearch] = useState('');

  const drawerPanelRef = useRef<HTMLDivElement | null>(null);
  const accountWrapRef = useRef<HTMLDivElement | null>(null);
  const drawerExitTimerRef = useRef<number | null>(null);
  const desktopProjectCustomizeBtnRef = useRef<HTMLButtonElement | null>(null);
  const drawerProjectCustomizeBtnRef = useRef<HTMLButtonElement | null>(null);
  useMobileBackLayer(drawerOpen || drawerRendered, () => setDrawerOpen(false));
  useMobileBackLayer(accountMenuOpen, () => setAccountMenuOpen(false));

  useEffect(() => {
    setSidebarPrefs(loadSidebarPrefs(user?.id));
    setProjectCustomizeOpen(false);
    if (!user?.id) return;
    return subscribeSidebarPrefs((changedUserId, prefs) => {
      if (changedUserId === user.id) {
        setSidebarPrefs(prefs);
      }
    });
  }, [user?.id]);

  const updateSidebarPrefs = (patch: Partial<SidebarPrefs>) => {
    setSidebarPrefs(saveSidebarPrefs(user?.id, patch));
  };

  const openCommandPalette = (initial = '') => {
    setDrawerOpen(false);
    setProjectCustomizeOpen(false);
    setCommandInitialQuery(initial);
    setCommandOpen(true);
  };

  const {
    isDragging: drawerDragging,
    settledAfterDrag: drawerSettledAfterDrag,
    swipeStyle: drawerSwipeStyle,
    swipeHandlers: drawerSwipeHandlers,
  } = useSheetSwipeDismiss({
    enabled: drawerOpen && !drawerClosing,
    onDismiss: () => setDrawerOpen(false),
  });

  useLayoutEffect(() => {
    if (drawerPanelRef.current) {
      drawerPanelRef.current.inert = drawerClosing;
    }
  }, [drawerClosing]);

  useEffect(() => {
    if (drawerExitTimerRef.current !== null) {
      window.clearTimeout(drawerExitTimerRef.current);
      drawerExitTimerRef.current = null;
    }
    if (drawerOpen) {
      setDrawerRendered(true);
      setDrawerClosing(false);
      return;
    }
    if (!drawerRendered) return;
    if (!canAnimateMotion()) {
      setDrawerClosing(false);
      setDrawerRendered(false);
      return;
    }
    setDrawerClosing(true);
    drawerExitTimerRef.current = window.setTimeout(() => {
      drawerExitTimerRef.current = null;
      setDrawerClosing(false);
      setDrawerRendered(false);
    }, SHEET_EXIT_MS);
    return () => {
      if (drawerExitTimerRef.current !== null) {
        window.clearTimeout(drawerExitTimerRef.current);
        drawerExitTimerRef.current = null;
      }
    };
  }, [drawerOpen, drawerRendered]);

  const activeProjectsQuery = useInfiniteQuery({
    queryKey: ['projects', 'sidebar-active', user?.id],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.listProjects({ state: 'active', cursor: pageParam, limit: 50 }),
    getNextPageParam: (page) => page.next_cursor,
    enabled: Boolean(user),
    staleTime: 30_000,
  });

  const remoteProjectTerm = projectPopoverSearch.trim();
  const activeProjectsSearchQuery = useQuery({
    queryKey: ['projects', 'sidebar-active-search', user?.id, remoteProjectTerm],
    queryFn: () => api.listProjects({ state: 'active', q: remoteProjectTerm, limit: 50 }),
    enabled: Boolean(user) && projectCustomizeOpen && Boolean(remoteProjectTerm) && Boolean(activeProjectsQuery.hasNextPage),
    staleTime: 15_000,
  });

  const activeItems = useMemo(() => {
    const pages = activeProjectsQuery.data?.pages.flatMap((p) => p.items) ?? [];
    const searched = activeProjectsSearchQuery.data?.items ?? [];
    if (searched.length === 0) return pages;
    const seen = new Set(pages.map((p) => p.id));
    return [...pages, ...searched.filter((p) => !seen.has(p.id))];
  }, [activeProjectsQuery.data, activeProjectsSearchQuery.data]);

  const anyProjectsQuery = useQuery({
    queryKey: ['projects', 'sidebar-any', user?.id],
    queryFn: () => api.listProjects({ limit: 1 }),
    enabled: Boolean(user) && activeProjectsQuery.isSuccess && activeItems.length === 0,
    staleTime: 30_000,
  });

  const counts = useCollectionCounts().data;
  const unreadCount = counts?.unread ?? 0;
  const unclassifiedCount = counts?.unclassified ?? 0;
  const trashCount = counts?.trash ?? 0;

  const hasTrulyZeroProjects =
    activeProjectsQuery.isSuccess &&
    activeItems.length === 0 &&
    anyProjectsQuery.isSuccess &&
    anyProjectsQuery.data.items.length === 0;

  useEffect(() => {
    notifyMobileAuthChanged(Boolean(user?.id));
  }, [user?.id]);

  useEffect(() => {
    setDrawerOpen(false);
    setAccountMenuOpen(false);
    setCaptureOpen(false);
    setProjectCustomizeOpen(false);
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (!drawerOpen) return;
    const prevActive = document.activeElement as HTMLElement | null;
    if (drawerPanelRef.current) {
      drawerPanelRef.current.inert = false;
    }
    drawerPanelRef.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector('.sp-sidebar-customize-popover')) return;
      event.stopPropagation();
      setDrawerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      prevActive?.focus?.();
    };
  }, [drawerOpen]);

  useEffect(() => {
    if (!accountMenuOpen) return;
    const onClickOutside = (event: MouseEvent) => {
      if (accountWrapRef.current && !accountWrapRef.current.contains(event.target as Node)) {
        setAccountMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setAccountMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onClickOutside);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onClickOutside);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [accountMenuOpen]);

  // The mobile tab bar steps aside while typing so the soft keyboard never covers the save action.
  useEffect(() => {
    const isEditable = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
      if (el.tagName === 'INPUT') {
        const type = (el as HTMLInputElement).type;
        return type !== 'checkbox' && type !== 'radio' && type !== 'button' && type !== 'submit';
      }
      return el.isContentEditable;
    };
    let focusOutTimer: number | null = null;
    const clearFocusOutTimer = () => {
      if (focusOutTimer !== null) {
        window.clearTimeout(focusOutTimer);
        focusOutTimer = null;
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      clearFocusOutTimer();
      setInputFocusedMobile(isEditable(e.target));
    };
    const onFocusOut = () => {
      clearFocusOutTimer();
      focusOutTimer = window.setTimeout(() => {
        focusOutTimer = null;
        if (!isEditable(document.activeElement)) {
          setInputFocusedMobile(false);
        }
      }, 60);
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      clearFocusOutTimer();
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, []);

  const primaryNav = [
    { to: '/inbox', label: '收件箱', icon: Inbox },
    { to: '/unclassified', label: '待归类', icon: Layers },
    { to: '/collections', label: '全部收藏', icon: Library },
  ];
  const navCounts: Record<string, { text: string; description: string } | null> = {
    '/inbox': unreadCount > 0 ? { text: `${unreadCount} 未读`, description: `${unreadCount} 条未读` } : null,
    '/unclassified':
      unclassifiedCount > 0
        ? { text: String(unclassifiedCount), description: `${unclassifiedCount} 条待归类` }
        : null,
  };

  const allActiveLoaded = activeProjectsQuery.isSuccess && !activeProjectsQuery.hasNextPage;

  useEffect(() => {
    if (!user?.id || !allActiveLoaded || !activeProjectsQuery.data) return;
    const loadedProjects = activeProjectsQuery.data.pages.flatMap((p) => p.items);
    const loadedIds = new Set(loadedProjects.map((p) => p.id));
    const loadedNames = new Map(loadedProjects.map((p) => [p.id, p.name]));
    const updated = pruneSidebarPinnedIds(user.id, 'project', loadedIds, loadedNames);
    if (updated) {
      setSidebarPrefs(updated);
    }
  }, [user?.id, allActiveLoaded, activeProjectsQuery.data]);

  const {
    visible: sidebarProjects,
    isCustomized: projectsCustomized,
    validPinnedIds: validPinnedProjectIds,
  } = useMemo(
    () =>
      resolveSidebarProjects(activeItems, sidebarPrefs.pinnedProjectIds, DEFAULT_SIDEBAR_ITEMS, {
        meta: sidebarPrefs.pinnedProjectMeta,
        allActiveLoaded,
      }),
    [activeItems, sidebarPrefs.pinnedProjectIds, sidebarPrefs.pinnedProjectMeta, allActiveLoaded],
  );
  const validPinnedProjectSet = useMemo(
    () => new Set(validPinnedProjectIds),
    [validPinnedProjectIds],
  );
  const projectMap = useMemo(() => new Map(activeItems.map((p) => [p.id, p])), [activeItems]);
  const popoverProjectItems = useMemo(() => {
    const base = activeItems.map((p) => ({
      id: p.id,
      label: p.name,
      count: p.collection_count,
      pinned: validPinnedProjectSet.has(p.id),
      accentClass: projectToneClass(p.id),
    }));
    const seen = new Set(activeItems.map((p) => p.id));
    for (const id of validPinnedProjectIds) {
      if (!seen.has(id) && sidebarPrefs.pinnedProjectMeta?.[id]) {
        base.push({
          id,
          label: sidebarPrefs.pinnedProjectMeta[id],
          count: 0,
          pinned: true,
          accentClass: projectToneClass(id),
        });
      }
    }
    return base;
  }, [activeItems, validPinnedProjectIds, validPinnedProjectSet, sidebarPrefs.pinnedProjectMeta]);
  const showAllProjectsLink =
    !hasTrulyZeroProjects &&
    (activeItems.length > sidebarProjects.length ||
      Boolean(activeProjectsQuery.hasNextPage) ||
      (activeProjectsQuery.isSuccess && activeItems.length === 0));

  const userInitial = (user?.email?.slice(0, 1) || 'S').toUpperCase();
  // The part before "@" is enough to recognise the account; the full address is in the tooltip.
  const accountName = user?.email?.split('@')[0] || '账号';
  const isInbox = location.pathname === '/inbox';
  const isCollectionDetail = /^\/collections\/[^/]+/.test(location.pathname);
  const roomy = useWideReading();
  const gallery = isGalleryRoute(location.pathname, location.search);
  const mobileWorkspace = isMobileHost();
  const localDraftsEntry = hasLocalDraftsEntry();
  const nativeDrafts = canOpenMobileDrafts();
  const hideSubpageTopbar = !isInbox && (nativeDrafts || (!mobileWorkspace && localDraftsEntry));
  // A note opened from a list belongs to that list: keep the list's tab lit instead of jumping
  // to "全部收藏" just because the detail route lives under /collections.
  const routeSection = (path: string) => path.split('?')[0].split('/')[1] ?? '';
  const detailFrom = (location.state as { from?: string } | null)?.from;
  const activeSection =
    /^\/collections\/[^/]+/.test(location.pathname) && detailFrom
      ? routeSection(detailFrom)
      : routeSection(location.pathname);
  const inMoreSection = !['inbox', 'projects', 'collections'].includes(activeSection);
  const navClass = (base: string, section: string) =>
    `${base} ${activeSection === section ? 'active' : ''}`;
  const navCurrent = (section: string) => (activeSection === section ? 'page' : undefined);

  // Page motion follows the route's depth: going into a note pushes in from the right,
  // coming back slides in from the left, switching between sections cross-fades in place.
  const pageMotionRef = useRef<{ path: string; motion: 'push' | 'pop' | 'swap' }>({
    path: location.pathname,
    motion: 'swap',
  });
  if (pageMotionRef.current.path !== location.pathname) {
    const depth = (path: string) => path.split('/').filter(Boolean).length;
    const from = depth(pageMotionRef.current.path);
    const to = depth(location.pathname);
    pageMotionRef.current = {
      path: location.pathname,
      motion: to > from ? 'push' : to < from ? 'pop' : 'swap',
    };
  }
  const pageMotion = pageMotionRef.current.motion;
  const badgeText = formatBadgeCount(pendingSuggestionsCount);

  // On the inbox the composer is already on screen: focus it in place so the draft and scroll
  // position stay intact. Everywhere else, capture in a sheet without leaving the page.
  const handleQuickCapture = () => {
    if (isInbox && !gallery) {
      const editable = document.querySelector<HTMLElement>('.sp-composer [contenteditable="true"]');
      if (editable) {
        editable.focus();
        editable.scrollIntoView({
          block: 'center',
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        });
        return;
      }
      navigate('/inbox?focus=composer');
      return;
    }
    setDrawerOpen(false);
    setCaptureOpen(true);
  };
  const quickCaptureRef = useRef(handleQuickCapture);
  quickCaptureRef.current = handleQuickCapture;
  usePageImageDrop(handleQuickCapture);

  // "N" opens quick capture from anywhere outside inputs; Cmd/Ctrl+K opens CommandPalette even while typing.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey) return;
      if (
        document.querySelector(
          '[aria-modal="true"], [role="menu"], [role="dialog"], [role="listbox"]',
        )
      ) {
        return;
      }
      const key = event.key.toLowerCase();
      if (event.metaKey || event.ctrlKey) {
        if (key === 'k') {
          event.preventDefault();
          setCommandInitialQuery('');
          setCommandOpen(true);
        }
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"]')
      ) {
        return;
      }
      if (key === 'n') { event.preventDefault(); quickCaptureRef.current(); }
      if (key === 'j' || key === 'k') {
        const cards = Array.from(document.querySelectorAll<HTMLElement>('main [data-keyboard-card]'));
        if (!cards.length) return;
        // From inside the reading pane, step on from the card it is showing.
        let current = cards.findIndex(c => c.contains(document.activeElement));
        if (current < 0) current = cards.findIndex(c => c.getAttribute('aria-current') === 'true');
        const next = current < 0 ? (key === 'j' ? 0 : cards.length - 1)
          : Math.max(0, Math.min(cards.length - 1, current + (key === 'j' ? 1 : -1)));
        event.preventDefault(); cards[next].focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const renderPrimaryNav = (place: 'sidebar' | 'drawer') => (
    <nav aria-label="工作区页面">
      <ul className="sp-nav-list">
        {primaryNav.map((item) => {
          const Icon = item.icon;
          const showSuggestionBadge =
            item.to === '/unclassified' && pendingSuggestionsCount > 0;
          // One indicator per row: pending AI suggestions take the slot over the plain count.
          const count = showSuggestionBadge ? null : navCounts[item.to];
          const countId = `sp-nav-count-${place}-${routeSection(item.to)}`;
          return (
            <li key={item.to} className="sp-nav-item">
              <Link
                to={isAndroidWorkspace && item.to === '/inbox' ? '/inbox?view=journal' : item.to}
                className={navClass('sp-nav-link', routeSection(item.to))}
                aria-current={navCurrent(routeSection(item.to))}
                aria-describedby={count ? countId : undefined}
              >
                <Icon size={17} strokeWidth={2} aria-hidden="true" />
                <span>{item.label}</span>
              </Link>
              {count && (
                <span className="sp-nav-count" aria-hidden="true">
                  <span key={count.text} className="sp-tick">{count.text}</span>
                  <span id={countId} className="sp-sr-only">{count.description}</span>
                </span>
              )}
              {showSuggestionBadge && (
                <Link
                  to="/unclassified?tab=suggested"
                  className="sp-nav-badge"
                  aria-label={`${pendingSuggestionsCount} 条待确认 AI 建议`}
                  title={`${pendingSuggestionsCount} 条待确认 AI 建议`}
                >
                  <span key={badgeText} className="sp-tick">{badgeText}</span>
                </Link>
              )}
            </li>
          );
        })}
        {localDraftsEntry && (
          <li className="sp-nav-item">
            {/* A document navigation deliberately reaches the Android WebViewClient. */}
            <a href="/android/local-drafts" className="sp-nav-link" onClick={(event) => {
              if (nativeDrafts && openMobileLocalDrafts()) event.preventDefault();
              setDrawerOpen(false);
            }}>
              <Smartphone size={17} strokeWidth={2} aria-hidden="true" />
              <span>本机草稿</span>
            </a>
          </li>
        )}
      </ul>
    </nav>
  );

  const renderSpaceSection = (compactMobile = false) => {
    const customizeAnchorRef = compactMobile
      ? drawerProjectCustomizeBtnRef
      : desktopProjectCustomizeBtnRef;
    const showPopoverHere = projectCustomizeOpen && compactMobile === drawerOpen;
    return (
      <div className="sp-sidebar-space">
        <div className="sp-sidebar-section">
          <div className="sp-sidebar-group-head">
            <Link to="/projects" className="sp-sidebar-group-label sp-sidebar-group-link">
              项目
            </Link>
            <div className="sp-sidebar-group-actions">
              {activeItems.length > 0 && (
                <button
                  ref={customizeAnchorRef}
                  type="button"
                  className="sp-icon-btn sp-icon-btn--sm sp-sidebar-reveal"
                  aria-label="自定义常用项目"
                  aria-expanded={showPopoverHere}
                  title="自定义常用项目"
                  onClick={() => setProjectCustomizeOpen((v) => !v)}
                >
                  <SlidersHorizontal size={13} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
              <Link
                to="/projects?create=1"
                aria-label="新建项目"
                title="新建项目"
                className="sp-icon-btn sp-icon-btn--sm"
              >
                <Plus size={15} strokeWidth={2} aria-hidden="true" />
              </Link>
            </div>
          </div>

          <SidebarCustomizePopover
            open={showPopoverHere}
            title="自定义常用项目"
            searchLabel="搜索常用项目"
            searchPlaceholder="搜索进行中项目…"
            emptyText="没有匹配的项目"
            items={popoverProjectItems}
            isCustomized={projectsCustomized}
            hasMore={Boolean(activeProjectsQuery.hasNextPage)}
            isLoadingMore={activeProjectsQuery.isFetchingNextPage}
            onLoadMore={() => void activeProjectsQuery.fetchNextPage()}
            onQueryChange={setProjectPopoverSearch}
            onTogglePin={(id) => {
              const name =
                projectMap.get(id)?.name ?? sidebarPrefs.pinnedProjectMeta?.[id] ?? '';
              const next = togglePinnedWithMeta(
                sidebarPrefs.pinnedProjectIds,
                sidebarPrefs.pinnedProjectMeta,
                id,
                name,
              );
              updateSidebarPrefs({
                pinnedProjectIds: next.ids,
                pinnedProjectMeta: next.meta,
              });
            }}
            onReset={() =>
              updateSidebarPrefs({ pinnedProjectIds: null, pinnedProjectMeta: {} })
            }
            onClose={() => setProjectCustomizeOpen(false)}
            anchorRef={customizeAnchorRef}
          />

          <ul className="sp-nav-list">
            {sidebarProjects.map((proj) => {
              const count = projectMap.get(proj.id)?.collection_count;
              return (
                <li key={proj.id}>
                  <NavLink
                    to={`/projects/${proj.id}`}
                    className={({ isActive }) => `sp-nav-link sp-nav-link--project ${isActive ? 'active' : ''}`}
                    title={count !== undefined ? `${proj.name} · ${count} 条` : proj.name}
                  >
                    <span className={`sp-project-dot ${projectToneClass(proj.id)}`} aria-hidden="true" />
                    <span className="sp-truncate">{proj.name}</span>
                    {count ? (
                      <span className="sp-nav-count sp-nav-count--inline" aria-hidden="true">{count}</span>
                    ) : null}
                  </NavLink>
                </li>
              );
            })}
            {hasTrulyZeroProjects ? (
              <li>
                <Link to="/projects?create=1" className="sp-nav-link sp-nav-link--muted">
                  <span>创建项目</span>
                </Link>
              </li>
            ) : (
              showAllProjectsLink && (
                <li>
                  <NavLink
                    to="/projects"
                    end
                    className={({ isActive }) =>
                      `sp-nav-link sp-nav-link--muted sp-sidebar-all-link ${isActive ? 'active' : ''}`
                    }
                  >
                    <span>全部项目</span>
                  </NavLink>
                </li>
              )
            )}
          </ul>
        </div>

        <TagNavigation
          key={user?.id}
          pinnedTagIds={sidebarPrefs.pinnedTagIds}
          pinnedTagMeta={sidebarPrefs.pinnedTagMeta}
          onUpdatePinnedTags={(nextIds, nextMeta) =>
            updateSidebarPrefs({ pinnedTagIds: nextIds, pinnedTagMeta: nextMeta })
          }
          onOpenAllTags={() => openCommandPalette('#')}
          onNavigate={compactMobile ? () => setDrawerOpen(false) : undefined}
        />
      </div>
    );
  };

  return (
    <div className={`sp-app-root${gallery ? ' gallery-root' : ''}${isAndroidWorkspace && isCollectionDetail ? ' sp-app-root--detail' : ''}${hideSubpageTopbar ? ' sp-app-root--android-subpage' : ''}`}>
      {api.isTestAdapter && (
        <div className="sp-adapter-banner" role="status">
          <span>测试适配器模式（仅本地内存模拟，非真实后端；邮件 / 模型未连接真实服务）</span>
        </div>
      )}

      {/* Top bar for tablet (menu + drawer) and phone (brand + status), hidden on desktop. */}
      {isAndroidWorkspace ? (
        !isCollectionDetail && (
          <GalleryHeader gallery={gallery} openMenu={() => setDrawerOpen(true)} expanded={drawerOpen}
            suggestions={pendingSuggestionsCount} />
        )
      ) : <header className="sp-topbar">
        <div className="sp-topbar-inner">
          <div className="sp-topbar-start">
            <button
              type="button"
              className="sp-icon-btn sp-topbar-menu"
              aria-label="打开导航菜单"
              onClick={() => setDrawerOpen(true)}
            >
              <Menu size={20} strokeWidth={2} />
            </button>
            <BrandLink />
          </div>
          <div className="sp-topbar-end">
            {pendingSuggestionsCount > 0 && (
              <Link
                to="/unclassified?tab=suggested"
                className="sp-topbar-chip"
                aria-label={`待确认建议 ${pendingSuggestionsCount} 条`}
              >
                <SparkGlyph size={12} />
                <span><span key={badgeText} className="sp-tick">{badgeText}</span> 条待确认</span>
              </Link>
            )}
            {!isInbox && (
              <button
                type="button"
                className="sp-btn sp-btn--sm sp-topbar-capture"
                onClick={handleQuickCapture}
              >
                <PenLine size={15} strokeWidth={2} aria-hidden="true" />
                <span>记一条</span>
              </button>
            )}
          </div>
        </div>
      </header>}

      <div className={`sp-workspace ${wide ? 'sp-workspace--wide' : ''}`}>
        <aside className="sp-sidebar" aria-label="主导航">
          <div className="sp-sidebar-top">
            <BrandLink className="sp-brand--sidebar" />
            {/* Wide windows have it beside the inbox instead. */}
            {(isAndroidWorkspace || !roomy) && <ActivityCalendar key={user?.id} />}

            <div className="sp-sidebar-actions">
              <button type="button" className="sp-capture-btn" onClick={handleQuickCapture}>
                <PenLine size={16} strokeWidth={2} aria-hidden="true" />
                <span>记一条</span>
                <kbd className="sp-kbd-hint" aria-hidden="true">
                  N
                </kbd>
              </button>

              {/* Looks like a field so it reads as "search here"; opens the command palette. */}
              <button
                type="button"
                className="sp-sidebar-search"
                title={`搜索收藏、项目、#标签，或跳转页面（${formatShortcut('K')}）`}
                onClick={() => openCommandPalette('')}
              >
                <Search size={15} strokeWidth={2} aria-hidden="true" />
                <span>搜索或跳转</span>
                {!isTouchDevice() && (
                  <kbd className="sp-kbd-hint" aria-hidden="true">
                    {formatShortcut('K')}
                  </kbd>
                )}
              </button>
            </div>

            {renderPrimaryNav('sidebar')}
          </div>

          {renderSpaceSection(false)}

          <div
            className="sp-sidebar-footer"
            ref={accountWrapRef}
            onKeyDown={(e) => {
              if (accountMenuOpen) handleMenuKeyDown(e);
            }}
          >
            <button
              type="button"
              className="sp-account-trigger"
              aria-haspopup="menu"
              aria-expanded={accountMenuOpen}
              aria-label="账号菜单"
              title={user?.email}
              onClick={() => setAccountMenuOpen((v) => !v)}
            >
              <span className="sp-avatar" aria-hidden="true">
                {userInitial}
              </span>
              <span className="sp-account-name">{accountName}</span>
            </button>

            <NavLink
              to="/trash"
              className={({ isActive }) => `sp-icon-btn sp-footer-icon ${isActive ? 'active' : ''}`}
              aria-label="回收站"
              aria-describedby={trashCount > 0 ? 'sp-trash-count-sidebar' : undefined}
              title={trashCount > 0 ? `回收站 · ${trashCount} 条` : '回收站'}
            >
              <Trash2 size={17} strokeWidth={2} aria-hidden="true" />
              {trashCount > 0 && (
                <span className="sp-footer-count" aria-hidden="true">
                  {formatBadgeCount(trashCount)}
                </span>
              )}
            </NavLink>
            {trashCount > 0 && (
              <span id="sp-trash-count-sidebar" className="sp-sr-only">{trashCount} 条</span>
            )}
            <NavLink
              to="/settings"
              className={({ isActive }) => `sp-icon-btn sp-footer-icon ${isActive ? 'active' : ''}`}
              aria-label="设置"
              title="设置"
            >
              <Settings size={17} strokeWidth={2} aria-hidden="true" />
            </NavLink>

            {accountMenuOpen && (
              <div className="sp-account-menu" role="menu" aria-label="账号与系统菜单">
                <Link to="/settings" role="menuitem" className="sp-menu-item">
                  <Settings size={16} strokeWidth={2} aria-hidden="true" />
                  <span>设置与会话</span>
                </Link>
                {user?.role === 'admin' && (
                  <Link to="/admin" role="menuitem" className="sp-menu-item">
                    <ShieldCheck size={16} strokeWidth={2} aria-hidden="true" />
                    <span>管理后台</span>
                  </Link>
                )}
                <div className="sp-menu-divider" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="sp-menu-item sp-menu-item--danger"
                  onClick={() => {
                    if (confirmLeavingImageDraft()) void logout();
                  }}
                >
                  <LogOut size={16} strokeWidth={2} aria-hidden="true" />
                  <span>退出登录</span>
                </button>
              </div>
            )}
          </div>
        </aside>

        <main key={location.pathname} className="sp-main-column sp-page-stage" data-nav={pageMotion}>
          {!isAndroidWorkspace && mobileWorkspace && !isInbox && (
            <nav className="sp-row" aria-label="页内导航">
              <Link className="sp-btn--quiet" to="/inbox">返回收件箱</Link>
            </nav>
          )}
          {children}
        </main>
      </div>

      {isAndroidWorkspace ? (
        <GalleryNavigation hidden={inputFocusedMobile} section={activeSection} onCapture={handleQuickCapture} />
      ) : <nav
        className={`sp-tabbar ${inputFocusedMobile ? 'sp-tabbar--hidden' : ''}`}
        aria-label="手机底部导航"
      >
        <Link to="/inbox" className={navClass('sp-tab', 'inbox')} aria-current={navCurrent('inbox')}>
          <Inbox size={22} strokeWidth={1.9} aria-hidden="true" />
          <span>收件箱</span>
        </Link>
        <Link to="/projects" className={navClass('sp-tab', 'projects')} aria-current={navCurrent('projects')}>
          <Folder size={22} strokeWidth={1.9} aria-hidden="true" />
          <span>项目</span>
        </Link>
        <button type="button" className="sp-tab sp-tab--capture" aria-label="记一条" onClick={handleQuickCapture}>
          <span className="sp-tab-capture-disc" aria-hidden="true">
            <Plus size={24} strokeWidth={2.4} />
          </span>
        </button>
        {/* Same name and icon as the sidebar's 全部收藏; search lives at the top of that page. */}
        <Link to="/collections" className={navClass('sp-tab', 'collections')} aria-current={navCurrent('collections')}>
          <Library size={22} strokeWidth={1.9} aria-hidden="true" />
          <span>收藏</span>
        </Link>
        <button
          type="button"
          className={`sp-tab ${drawerOpen || inMoreSection ? 'active' : ''}`}
          aria-label="更多导航"
          aria-current={inMoreSection ? 'location' : undefined}
          aria-expanded={drawerOpen}
          onClick={() => setDrawerOpen(true)}
        >
          <span className="sp-tab-icon-wrap">
            <MoreHorizontal size={22} strokeWidth={1.9} aria-hidden="true" />
            {pendingSuggestionsCount > 0 && (
              <span className="sp-tab-badge" aria-hidden="true">
                <span key={badgeText} className="sp-tick">{badgeText}</span>
              </span>
            )}
          </span>
          <span>更多</span>
        </button>
      </nav>}

      <CommandPalette
        open={commandOpen}
        initialQuery={commandInitialQuery}
        onClose={() => setCommandOpen(false)}
      />
      <QuickCaptureSheet open={captureOpen} onClose={() => setCaptureOpen(false)} />

      {/* Tablet side drawer / phone bottom sheet — one panel, two presentations. */}
      {(drawerOpen || drawerRendered) && (
        <div
          className={`sp-drawer-backdrop ${drawerClosing ? 'is-closing' : ''}`}
          role="presentation"
          onClick={(e) => {
            if (!drawerClosing && e.target === e.currentTarget) setDrawerOpen(false);
          }}
        >
          <div
            ref={drawerPanelRef}
            className={`sp-drawer-panel ${drawerClosing ? 'is-closing' : ''} ${
              drawerDragging ? 'is-dragging' : ''
            } ${drawerSettledAfterDrag ? 'is-swipe-settled' : ''}`}
            style={drawerSwipeStyle}
            role="dialog"
            aria-modal={!drawerClosing ? 'true' : undefined}
            aria-hidden={drawerClosing ? 'true' : undefined}
            aria-label="导航菜单"
            tabIndex={-1}
          >
            <div className="sp-sheet-swipe-zone" {...drawerSwipeHandlers}>
              <span className="sp-sheet-grabber" aria-hidden="true" />
              <div className="sp-drawer-head">
                <BrandLink />
                <button
                  type="button"
                  className="sp-icon-btn"
                  aria-label="关闭导航菜单"
                  onClick={() => setDrawerOpen(false)}
                >
                  <X size={20} strokeWidth={2} />
                </button>
              </div>
            </div>

            <Link to="/settings" className="sp-drawer-account">
              <span className="sp-avatar sp-avatar--lg" aria-hidden="true">
                {userInitial}
              </span>
              <span className="sp-account-text">
                <span className="sp-account-email">{user?.email}</span>
                <span className="sp-account-role">
                  {user?.role === 'admin' ? '管理员 · 设置与会话' : '设置与会话'}
                </span>
              </span>
              <ChevronRight size={16} strokeWidth={2} aria-hidden="true" />
            </Link>

            <ActivityCalendar key={user?.id} sky={isAndroidWorkspace} onNavigate={() => setDrawerOpen(false)} />

            {!isAndroidWorkspace && (
              <button
                type="button"
                className="sp-nav-link sp-nav-link--command"
                onClick={() => openCommandPalette('')}
              >
                <Search size={16} strokeWidth={2} aria-hidden="true" />
                <span>搜索或跳转</span>
              </button>
            )}

            {renderPrimaryNav('drawer')}
            {renderSpaceSection(true)}

            <div className="sp-drawer-footer">
              <NavLink
                to="/trash"
                className={({ isActive }) => `sp-nav-link ${isActive ? 'active' : ''}`}
                aria-describedby={trashCount > 0 ? 'sp-trash-count-drawer' : undefined}
              >
                <Trash2 size={16} strokeWidth={2} aria-hidden="true" />
                <span>回收站</span>
                {trashCount > 0 && (
                  <span className="sp-nav-count sp-nav-count--inline" aria-hidden="true">{trashCount}</span>
                )}
              </NavLink>
              {trashCount > 0 && (
                <span id="sp-trash-count-drawer" className="sp-sr-only">{trashCount} 条</span>
              )}
              {user?.role === 'admin' && (
                <NavLink
                  to="/admin"
                  className={({ isActive }) => `sp-nav-link ${isActive ? 'active' : ''}`}
                >
                  <ShieldCheck size={16} strokeWidth={2} aria-hidden="true" />
                  <span>管理后台</span>
                </NavLink>
              )}
              <button
                type="button"
                className="sp-nav-link sp-nav-link--danger"
                onClick={() => {
                  if (confirmLeavingImageDraft()) void logout();
                }}
              >
                <LogOut size={16} strokeWidth={2} aria-hidden="true" />
                <span>退出登录</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
