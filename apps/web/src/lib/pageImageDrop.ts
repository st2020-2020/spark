import { useEffect, useRef, type RefObject } from 'react';
import { prefersReducedMotion } from './motion';
import { extractFilesFromDataTransfer } from './uploads';

// A picture dropped beside the editor would otherwise be opened by the browser in place of the
// page. The shell catches it anywhere and hands it to the editor that is open.

interface ImageTarget {
  element: HTMLElement;
  accepts: () => boolean;
  add: (files: File[]) => void;
}

const targets: ImageTarget[] = [];
/** Dropped where no editor was open; the next one to appear takes them. */
let waiting: File[] = [];

/** The editor opened last, unless a dialog without one covers the page. */
function currentTarget(): ImageTarget | 'blocked' | undefined {
  const dialogs = document.querySelectorAll('[aria-modal="true"]');
  const dialog = dialogs[dialogs.length - 1];
  const target = targets.filter((t) => !dialog || dialog.contains(t.element)).pop();
  if (target) return target.accepts() ? target : 'blocked';
  return dialog ? 'blocked' : undefined;
}

function deliver(target: ImageTarget, files: File[]) {
  target.element.scrollIntoView?.({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  target.add(files);
}

/** Lets an editor receive pictures dropped elsewhere on the page. */
export function useImageDropTarget(
  elementRef: RefObject<HTMLElement | null>,
  accepts: () => boolean,
  add: (files: File[]) => void,
) {
  const latest = useRef({ accepts, add });
  latest.current = { accepts, add };
  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    const target: ImageTarget = {
      element,
      accepts: () => latest.current.accepts(),
      add: (files) => latest.current.add(files),
    };
    targets.push(target);
    // The owner restores its draft in an effect of its own; pictures join after that.
    const timer = window.setTimeout(() => {
      if (!waiting.length || !target.accepts()) return;
      const files = waiting;
      waiting = [];
      target.add(files);
    });
    return () => {
      window.clearTimeout(timer);
      targets.splice(targets.indexOf(target), 1);
    };
  }, [elementRef]);
}

/** Catches files dropped anywhere on the page; `openEditor` runs when no editor is open. */
export function usePageImageDrop(openEditor: () => void) {
  const open = useRef(openEditor);
  open.current = openEditor;
  useEffect(() => {
    let marked: HTMLElement | null = null;
    const mark = (element: HTMLElement | null) => {
      if (marked === element) return;
      marked?.removeAttribute('data-drop-target');
      element?.setAttribute('data-drop-target', '');
      marked = element;
    };
    const onDragOver = (event: DragEvent) => {
      // The editor under the pointer already answers for itself.
      if (event.defaultPrevented) return mark(null);
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      const target = currentTarget();
      event.dataTransfer.dropEffect = target === 'blocked' ? 'none' : 'copy';
      mark(target && target !== 'blocked' ? target.element : null);
    };
    const onDragLeave = (event: DragEvent) => {
      if (!event.relatedTarget) mark(null);
    };
    const onDrop = (event: DragEvent) => {
      mark(null);
      if (event.defaultPrevented || !event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      const files = extractFilesFromDataTransfer(event.dataTransfer);
      const target = currentTarget();
      if (!files.length || target === 'blocked') return;
      if (target) {
        deliver(target, files);
      } else {
        waiting = files;
        open.current();
      }
    };
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      mark(null);
      waiting = [];
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, []);
}
