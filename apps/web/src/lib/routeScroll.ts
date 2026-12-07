import { useEffect, useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

// The window keeps its scroll offset across client-side navigations, so opening a
// note from far down a list used to land partway (or all the way) down the detail.
// New pages start at the top; going back returns to where the list was left.

/** Route state for links that return to the page a note was opened from. */
export const RETURN_SCROLL_STATE = { restoreScroll: true } as const;

const MAX_REMEMBERED = 50;
// Cached lists render at once, but a refetch can still be growing the page; stop
// chasing the old offset after this long so a slow load never yanks the view later.
const RESTORE_WINDOW_MS = 800;

const byEntry = new Map<string, number>();
const byUrl = new Map<string, number>();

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

export function useRouteScroll() {
  const location = useLocation();
  const navigationType = useNavigationType();
  const url = `${location.pathname}${location.search}`;
  const current = useRef({ key: location.key, url, pathname: location.pathname });

  useEffect(() => {
    const previous = window.history.scrollRestoration;
    window.history.scrollRestoration = 'manual';
    const onScroll = () => {
      remember(byEntry, current.current.key, window.scrollY);
      remember(byUrl, current.current.url, window.scrollY);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.history.scrollRestoration = previous;
    };
  }, []);

  useLayoutEffect(() => {
    const samePage = current.current.pathname === location.pathname;
    current.current = { key: location.key, url, pathname: location.pathname };
    if (navigationType === 'POP') {
      return restoreTo(byEntry.get(location.key) ?? 0);
    }
    if (wantsRestore(location.state)) {
      return restoreTo(byUrl.get(url) ?? 0);
    }
    // Filters and sort live in the query string; changing them keeps the reader in place.
    if (!samePage) window.scrollTo(0, 0);
    return undefined;
    // Each history entry has its own key, so the key alone marks a navigation.
  }, [location.key]);
}
