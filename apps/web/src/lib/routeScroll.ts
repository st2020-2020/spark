import { useEffect, useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

// The window keeps its scroll offset across client-side navigations, so opening a
// note from far down a list used to land partway (or all the way) down the detail.
// New pages start at the top; going back returns to where the list was left.

/** Route state for links that return to the page a note was opened from. */
export const RETURN_SCROLL_STATE = { restoreScroll: true } as const;

/**
 * Opening a note beside a list folds the list up, and closing it unfolds it again. The route
 * state carries where the note's card stood in the window, so it can be put back there.
 */
export interface HoldCardState {
  holdCard?: { id: string; top: number };
}

export function findCard(id: string): HTMLElement | undefined {
  const cards = document.querySelectorAll<HTMLElement>('main [data-keyboard-card]');
  return Array.from(cards).find((card) => card.dataset.collectionId === id);
}

export function cardPlace(id: string): HoldCardState['holdCard'] {
  const card = findCard(id);
  return card && { id, top: card.getBoundingClientRect().top };
}

const MAX_REMEMBERED = 50;
// Cached lists render at once, but a refetch can still be growing the page; stop
// chasing the old offset after this long so a slow load never yanks the view later.
const RESTORE_WINDOW_MS = 800;

function remember(map: Map<string, number>, key: string, y: number) {
  map.delete(key);
  map.set(key, y);
  if (map.size > MAX_REMEMBERED) {
    map.delete(map.keys().next().value as string);
  }
}

function wantsRestore(state: unknown): boolean {
  return Boolean(state && typeof state === 'object' && (state as { restoreScroll?: unknown }).restoreScroll === true);
}

function restoreTo(y: number): () => void {
  window.scrollTo(0, y);
  if (y <= 0) return () => {};
  const deadline = performance.now() + RESTORE_WINDOW_MS;
  let frame = 0;
  const stop = () => {
    window.cancelAnimationFrame(frame);
    for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const) {
      window.removeEventListener(type, stop);
    }
  };
  const step = () => {
    if (Math.abs(window.scrollY - y) <= 1 || performance.now() > deadline) {
      stop();
      return;
    }
    window.scrollTo(0, y);
    frame = window.requestAnimationFrame(step);
  };
  for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const) {
    window.addEventListener(type, stop, { passive: true });
  }
  frame = window.requestAnimationFrame(step);
  return stop;
}

export function useRouteScroll(accountId: string | undefined) {
  const location = useLocation();
  const navigationType = useNavigationType();
  const url = `${location.pathname}${location.search}`;
  const current = useRef({ key: location.key, url, pathname: location.pathname, accountId });
  const positions = useRef({ byEntry: new Map<string, number>(), byUrl: new Map<string, number>() });

  useEffect(() => {
    const previous = window.history.scrollRestoration;
    window.history.scrollRestoration = 'manual';
    const onScroll = () => {
      remember(positions.current.byEntry, current.current.key, window.scrollY);
      remember(positions.current.byUrl, current.current.url, window.scrollY);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.history.scrollRestoration = previous;
    };
  }, []);

  useLayoutEffect(() => {
    const previous = current.current;
    const { byEntry, byUrl } = positions.current;
    current.current = { key: location.key, url, pathname: location.pathname, accountId };
    if (previous.accountId !== accountId) {
      byEntry.clear();
      byUrl.clear();
    }

    let target = 0;
    if (navigationType === 'POP') {
      target = byEntry.get(location.key) ?? 0;
    } else if (wantsRestore(location.state)) {
      target = byUrl.get(url) ?? 0;
    } else if (previous.accountId === accountId && previous.pathname === location.pathname) {
      // A query change creates a history entry even when no scroll event fires.
      target = byEntry.get(previous.key) ?? window.scrollY;
      const held = (location.state as HoldCardState | null)?.holdCard;
      const card = held && findCard(held.id);
      if (card) target = Math.max(0, window.scrollY + card.getBoundingClientRect().top - held.top);
    }
    remember(byEntry, location.key, target);
    remember(byUrl, url, target);
    return restoreTo(target);
  }, [location.key, location.pathname, location.state, url, navigationType, accountId]);
}
