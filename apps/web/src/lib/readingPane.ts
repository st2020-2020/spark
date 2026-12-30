import { createContext, useContext, useSyncExternalStore } from 'react';

// Lists that support it show an opened note beside themselves on wide screens. The
// host lives in components/ReadingPane.tsx; links and cards only need this context.

export const WIDE_READING_QUERY = '(min-width: 1280px)';

function subscribeWide(onChange: () => void) {
  if (typeof window.matchMedia !== 'function') return () => {};
  const media = window.matchMedia(WIDE_READING_QUERY);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

function readWide() {
  return typeof window.matchMedia === 'function' && window.matchMedia(WIDE_READING_QUERY).matches;
}

/** Whether the window is wide enough for a list and a reading pane side by side. */
export function useWideReading(): boolean {
  return useSyncExternalStore(subscribeWide, readWide, () => false);
}

export interface ReadingPaneOpenOptions {
  /** Open the editor right away. */
  edit?: boolean;
  /** `#projects` or `#follow-up-thread`: focus that section inside the pane. */
  hash?: string;
}

export interface ReadingPaneControls {
  /** The note shown in the pane, if any. */
  openId: string | null;
  open: (id: string, options?: ReadingPaneOpenOptions) => boolean;
  close: () => void;
  /** Defer the narrow-screen navigation while a reader is covering the pane. */
  holdReader: (id: string | null) => void;
}

export const ReadingPaneContext = createContext<ReadingPaneControls | null>(null);

/** The reading pane of the current list, or null where notes open as a full page. */
export function useReadingPane(): ReadingPaneControls | null {
  return useContext(ReadingPaneContext);
}
