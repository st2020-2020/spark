import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { LayoutGrid, Rows3 } from 'lucide-react';
import { useSegmentIndicator } from '../lib/motion';
import type { ListView } from '../lib/listView';

const ROW = 8;
const GAP = 34;

/**
 * Columns filled in reading order: every note takes the next free spot, so the page, the
 * keyboard and screen readers all follow time, and a further page never moves earlier notes.
 */
export function NoteGallery({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const grid = ref.current;
    if (!grid || typeof ResizeObserver === 'undefined') return;
    const fit = (tile: Element) => {
      const note = tile.firstElementChild;
      if (note) (tile as HTMLElement).style.gridRowEnd = `span ${Math.ceil((note.getBoundingClientRect().height + GAP) / ROW)}`;
    };
    const observer = new ResizeObserver((entries) => {
      for (const { target } of entries) if (target.parentElement) fit(target.parentElement);
    });
    for (const tile of grid.children) {
      fit(tile);
      if (tile.firstElementChild) observer.observe(tile.firstElementChild);
    }
    return () => observer.disconnect();
  }, [children]);

  return <div ref={ref} className="qy-gallery">{children}</div>;
}

export function ViewSwitch({ view, onChange }: { view: ListView; onChange: (next: ListView) => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useSegmentIndicator(ref, view);
  return (
    <div ref={ref} className="sp-segmented qy-view-switch" role="group" aria-label="排列方式">
      <button type="button" className="sp-segmented-btn" aria-pressed={view === 'timeline'} onClick={() => onChange('timeline')}>
        <Rows3 size={15} strokeWidth={2} aria-hidden="true" />
        <span>时间线</span>
      </button>
      <button type="button" className="sp-segmented-btn" aria-pressed={view === 'gallery'} onClick={() => onChange('gallery')}>
        <LayoutGrid size={15} strokeWidth={2} aria-hidden="true" />
        <span>画报</span>
      </button>
    </div>
  );
}
