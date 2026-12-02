import { useLayoutEffect, useRef } from 'react';
import { confirmLeavingImageDraft } from './drafts';
import { isMobileHost } from './mobileBridge';

const openLayers: Array<() => void> = [];

/** The last opened layer gets one back press, even when its close action asks the user to stay. */
export function useMobileBackLayer(open: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useLayoutEffect(() => {
    if (!open || !isMobileHost()) return;
    const close = () => onCloseRef.current();
    openLayers.push(close);
    return () => { openLayers.splice(openLayers.indexOf(close), 1); };
  }, [open]);
}

export function useMobileSystemBack(): void {
  useLayoutEffect(() => {
    if (!isMobileHost()) return;
    const onBack = (event: Event) => {
      if (!(event instanceof CustomEvent) || event.detail?.allowNavigation !== null) return;
      event.detail.allowNavigation = false;
      const close = openLayers[openLayers.length - 1];
      if (close) close();
      else event.detail.allowNavigation = confirmLeavingImageDraft();
    };
    window.addEventListener('spark:system-back', onBack);
    return () => window.removeEventListener('spark:system-back', onBack);
  }, []);
}
