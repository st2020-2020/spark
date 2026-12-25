import { useEffect, useRef, type RefObject } from 'react';
import { isAndroidWorkspace } from './androidWorkspace';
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

/** A dialog owns the drop. Otherwise prefer the editor under the pointer, including its tools. */
function currentTarget(at: EventTarget | null): ImageTarget | 'blocked' | 'direct' | undefined {
  const dialogs = document.querySelectorAll(':is([role="dialog"], [aria-modal="true"]):not([aria-hidden="true"], [inert])');
  const dialog = dialogs[dialogs.length - 1];
  const editors = targets.filter((t) => !dialog || dialog.contains(t.element));
  const owner = at instanceof Element ? at.closest('.sp-editor, .sp-composer') : null;
  const target = editors.find((t) => owner?.contains(t.element)) ?? editors.at(-1);
  if (!target) return dialog ? 'blocked' : undefined;
  if (!target.accepts()) return 'blocked';
  // Leave an editor's own drop zone to its handlers, unless covered by a dialog.
  return at instanceof Node && target.element.contains(at) ? 'direct' : target;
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
    if (!element || isAndroidWorkspace) return;
    const target: ImageTarget = {
      element,
      accepts: () => latest.current.accepts(),
      add: (files) => latest.current.add(files),
    };
    targets.push(target);
    // The owner restores its draft in an effect of its own; pictures join after that.
    const timer = window.setTimeout(() => {
      if (!waiting.length || currentTarget(null) !== target) return;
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
    if (isAndroidWorkspace) return;
    let marked: HTMLElement | null = null;
    const mark = (element: HTMLElement | null) => {
      if (marked === element) return;
      marked?.removeAttribute('data-drop-target');
      element?.setAttribute('data-drop-target', '');
      marked = element;
    };
    const onDragOver = (event: DragEvent) => {
      if (event.defaultPrevented) return mark(null);
      if (!event.dataTransfer?.types.includes('Files')) return;
      const target = currentTarget(event.target);
      if (target === 'direct') return mark(null);
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = target === 'blocked' ? 'none' : 'copy';
      mark(target && target !== 'blocked' ? target.element : null);
    };
    const onDragLeave = (event: DragEvent) => {
      if (!event.relatedTarget) mark(null);
    };
    const onDrop = (event: DragEvent) => {
      mark(null);
      if (event.defaultPrevented || !event.dataTransfer?.types.includes('Files')) return;
      const target = currentTarget(event.target);
      if (target === 'direct') return;
      event.preventDefault();
      event.stopPropagation();
      const files = extractFilesFromDataTransfer(event.dataTransfer);
      if (!files.length || target === 'blocked') return;
      if (target) {
        deliver(target, files);
      } else {
        waiting = files;
        open.current();
      }
    };
    window.addEventListener('dragover', onDragOver, true);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop, true);
    return () => {
      mark(null);
      waiting = [];
      window.removeEventListener('dragover', onDragOver, true);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop, true);
    };
  }, []);
}
