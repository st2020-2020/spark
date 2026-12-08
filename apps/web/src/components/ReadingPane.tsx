import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../context/ApiContext';
import {
  ReadingPaneContext,
  useWideReading,
  type ReadingPaneControls,
  type ReadingPaneOpenOptions,
} from '../lib/readingPane';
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

function focusCard(id: string) {
  const cards = document.querySelectorAll<HTMLElement>('main [data-keyboard-card]');
  for (const card of cards) {
    if (card.dataset.collectionId === id) {
      card.focus();
      return;
    }
  }
}

/** Declares that the wrapped list page can show notes in a reading pane on wide screens. */
export function ReadingPaneHost({ children }: { children: ReactNode }) {
  const wide = useWideReading();
  const navigate = useNavigate();
  const location = useLocation();
  const noteId = new URLSearchParams(location.search).get('note');
  const listSearch = withoutNote(location.search);
  const listUrl = `${location.pathname}${listSearch}`;
  const paneOptions = (location.state as PaneRouteState | null)?.readingPane ?? {};
  const returnFocusTo = useRef<string | null>(null);

  // Narrow windows have no room beside the list: the note opens as its own page, and
  // 「返回」 comes back to the list without the pane.
  useEffect(() => {
    if (!noteId || wide) return;
    navigate(`/collections/${noteId}${paneOptions.hash ?? ''}`, {
      replace: true,
      state: { from: listUrl, edit: paneOptions.edit },
    });
  }, [noteId, wide, listUrl, navigate, paneOptions.hash, paneOptions.edit]);

  const open = useCallback(
    (id: string, options: ReadingPaneOpenOptions = {}) => {
      const params = new URLSearchParams(listSearch);
      params.set('note', id);
      // The first note adds one history entry; switching notes replaces it, so one Back
      // returns to the list without a pane.
      const state: PaneRouteState = { readingPane: options };
      navigate({ pathname: location.pathname, search: `?${params}` }, { replace: Boolean(noteId), state });
    },
    [listSearch, location.pathname, navigate, noteId],
  );

  const close = useCallback(() => {
    returnFocusTo.current = noteId;
    navigate({ pathname: location.pathname, search: listSearch }, { replace: true });
  }, [listSearch, location.pathname, navigate, noteId]);

  const paneOpen = wide && Boolean(noteId);

  // Give focus back to the card the pane was showing, if it is still in the list.
  useEffect(() => {
    if (paneOpen || !returnFocusTo.current) return;
    const id = returnFocusTo.current;
    returnFocusTo.current = null;
    focusCard(id);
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
    () => ({ openId: paneOpen ? noteId : null, open, close }),
    [paneOpen, noteId, open, close],
  );

  return (
    <ReadingPaneContext.Provider value={wide ? controls : null}>
      {/* The wrappers stay in place when the pane closes so the list never remounts. */}
      <div className={`sp-reading-layout${paneOpen ? ' is-open' : ''}`}>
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
