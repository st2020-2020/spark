import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { confirmLeavingImageDraft } from '../lib/drafts';
import { useApi } from '../context/ApiContext';
import {
  ReadingPaneContext,
  useWideReading,
  type ReadingPaneControls,
  type ReadingPaneOpenOptions,
} from '../lib/readingPane';
import { cardPlace, findCard, type HoldCardState } from '../lib/routeScroll';
import { CollectionDetailView } from '../pages/CollectionDetailPage';

// The note lives in the list's own `note` query parameter, so reloading or sharing the
// address reopens it, and the list keeps its scroll position and filters.

interface PaneRouteState {
  readingPane?: ReadingPaneOpenOptions;
}

function withoutNote(search: string): string {
  const params = new URLSearchParams(search);
  params.delete('note');
  const rest = params.toString();
  return rest ? `?${rest}` : '';
}

/** Declares that the wrapped list page can show notes in a reading pane on wide screens. */
export function ReadingPaneHost({ children }: { children: ReactNode }) {
  const wide = useWideReading();
  const navigate = useNavigate();
  const location = useLocation();
  const rawNote = new URLSearchParams(location.search).get('note');
  const noteId = rawNote && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(rawNote) ? rawNote : null;
  const listSearch = withoutNote(location.search);
  const listUrl = `${location.pathname}${listSearch}`;
  const paneOptions = (location.state as PaneRouteState | null)?.readingPane ?? {};
  const returnFocusTo = useRef<string | null>(null);

  const layoutRef = useRef<HTMLDivElement>(null);
  const readerToPage = useRef<string | null>(null);
  const [readerId, holdReader] = useState<string | null>(null);
  const [wideNote, setWideNote] = useState<string | null>(null);
  const canLeavePane = useCallback(() => {
    const pane = layoutRef.current?.querySelector('.sp-reading-pane');
    return !pane || confirmLeavingImageDraft(pane);
  }, []);

  useEffect(() => {
    if (rawNote !== null && !noteId) navigate(listUrl, { replace: true });
  }, [rawNote, noteId, listUrl, navigate]);

  // Narrow windows have no room beside the list: the note opens as its own page, and
  // 「返回」 comes back to the list without the pane.
  useEffect(() => {
    if (wide || !noteId) {
      readerToPage.current = null;
      setWideNote(wide ? noteId : null);
      return;
    }
    if (readerId === noteId) {
      readerToPage.current = noteId;
      return;
    }
    // Honor the current reader rather than replaying the pane's original edit or section shortcut.
    if (!canLeavePane()) return;
    const fromReader = readerToPage.current === noteId;
    const hash = fromReader ? '' : paneOptions.hash ?? '';
    navigate(`/collections/${noteId}${hash}`, {
      replace: true,
      state: fromReader ? { from: listUrl, fromReader } : { from: listUrl, edit: paneOptions.edit },
    });
  }, [noteId, wide, readerId, listUrl, navigate, paneOptions.hash, paneOptions.edit, canLeavePane]);

  const open = useCallback(
    (id: string, options: ReadingPaneOpenOptions = {}) => {
      if (id !== noteId && !canLeavePane()) return false;
      const params = new URLSearchParams(listSearch);
      params.set('note', id);
      // The first note adds one history entry; switching notes replaces it, so one Back
      // returns to the list without a pane.
      const state: PaneRouteState & HoldCardState = { readingPane: options, holdCard: noteId ? undefined : cardPlace(id) };
      navigate({ pathname: location.pathname, search: `?${params}` }, { replace: Boolean(noteId), state });
      return true;
    },
    [listSearch, location.pathname, navigate, noteId, canLeavePane],
  );

  const close = useCallback(() => {
    if (!canLeavePane()) return;
    returnFocusTo.current = noteId;
    const state: HoldCardState = { holdCard: noteId ? cardPlace(noteId) : undefined };
    navigate({ pathname: location.pathname, search: listSearch }, { replace: true, state });
  }, [listSearch, location.pathname, navigate, noteId, canLeavePane]);

  const paneOpen = Boolean(noteId && (wide || wideNote === noteId));

  // Give focus back to the card the pane was showing, if it is still in the list.
  useEffect(() => {
    if (paneOpen || !returnFocusTo.current) return;
    const id = returnFocusTo.current;
    returnFocusTo.current = null;
    findCard(id)?.focus({ preventScroll: true });
  }, [paneOpen]);

  useEffect(() => {
    if (!paneOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      // Dialogs, menus and editors handle their own Escape first.
      if (document.querySelector('[aria-modal="true"], [role="menu"], [role="dialog"], [role="listbox"]')) return;
      const target = event.target;
      if (target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"]')) return;
      event.preventDefault();
      close();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [paneOpen, close]);

  const controls = useMemo<ReadingPaneControls>(
    () => ({ openId: paneOpen ? noteId : null, open, close, holdReader }),
    [paneOpen, noteId, open, close],
  );

  return (
    <ReadingPaneContext.Provider value={wide || paneOpen ? controls : null}>
      {/* The wrappers stay in place when the pane closes so the list never remounts. */}
      <div ref={layoutRef} className={`sp-reading-layout${paneOpen ? ' is-open' : ''}`}>
        <div className="sp-reading-list">{children}</div>
        {paneOpen && noteId && (
          <ReadingPaneRegion
            id={noteId}
            options={paneOptions}
            entryKey={location.key}
            backTo={listUrl}
            onClose={close}
          />
        )}
      </div>
    </ReadingPaneContext.Provider>
  );
}

function ReadingPaneRegion({
  id,
  options,
  entryKey,
  backTo,
  onClose,
}: {
  id: string;
  options: ReadingPaneOpenOptions;
  entryKey: string;
  backTo: string;
  onClose: () => void;
}) {
  const api = useApi();
  const paneRef = useRef<HTMLElement>(null);
  // Same cache entry as the detail view below, which does the fetching; this only reads the title.
  const { data } = useQuery({
    queryKey: ['collection', id],
    queryFn: ({ signal }) => api.getCollection(id, signal),
    enabled: false,
  });
  const title = data?.display_title || data?.manual_title || '收藏';

  const focusSection = Boolean(options.edit || options.hash);
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    pane.scrollTop = 0;
    // The editor or the requested section takes focus itself.
    if (!focusSection) pane.focus({ preventScroll: true });
  }, [id, entryKey, focusSection]);

  return (
    <section ref={paneRef} className="sp-reading-pane" aria-label={`阅读区：${title}`} tabIndex={-1}>
      <CollectionDetailView
        key={id}
        id={id}
        mode="pane"
        backTo={backTo}
        onClose={onClose}
        autoEdit={Boolean(options.edit)}
        focusHash={options.hash ?? ''}
        focusKey={entryKey}
      />
    </section>
  );
}
