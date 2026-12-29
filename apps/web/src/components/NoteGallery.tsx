import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { LayoutGrid, List, Rows3 } from 'lucide-react';
import { useSegmentIndicator } from '../lib/motion';
import type { ListView } from '../lib/listView';

/**
 * Columns filled in reading order: every note takes the next free spot, so the page, the
 * keyboard and screen readers all follow time, and a further page never moves earlier notes.
 */
export function NoteGallery({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const previous = useRef<{ width: number; tiles: HTMLElement[] }>({ width: -1, tiles: [] });

  useLayoutEffect(() => {
    const grid = ref.current;
    if (!grid || typeof ResizeObserver === 'undefined') return;
    const tiles = Array.from(grid.children) as HTMLElement[];
    const fit = () => {
      // Completing a day can add paper to earlier notes. Keep their columns
      // and recompute only the row positions until the width or order changes.
      const width = grid.getBoundingClientRect().width;
      const last = previous.current;
      const append = last.width === width && last.tiles.every((tile, i) => tile === tiles[i]);
      if (!append) {
        // Clear both coordinates. Even a fixed row shared by two notes would
        // force a second column when switching to a single-column screen.
        for (const tile of tiles) {
          tile.style.gridColumnStart = '';
          tile.style.gridRowStart = '';
          tile.style.removeProperty('--qy-offset');
        }
      }
      const style = getComputedStyle(grid);
      const columns = style.gridTemplateColumns.split(' ').length;
      // A single shared row with measured offsets. Thousands of tiny grid
      // tracks eventually hit Firefox's line limit and pile up older pages.
      // One column (and browsers without ResizeObserver) use normal flow.
      if (columns > 1) {
        const gap = parseFloat(style.columnGap) || 0;
        const next = Array<number>(columns).fill(0);
        const heights = tiles.map((tile) => tile.firstElementChild?.getBoundingClientRect().height ?? 0);
        tiles.forEach((tile, i) => {
          const pinned = Number(tile.style.gridColumnStart);
          const column = pinned > 0 && pinned <= columns ? pinned - 1 : next.indexOf(Math.min(...next));
          tile.style.gridColumnStart = String(column + 1);
          tile.style.gridRowStart = '1';
          tile.style.setProperty('--qy-offset', `${next[column]}px`);
          next[column] += heights[i] + gap;
        });
      }
      previous.current = { width, tiles };
    };
    fit();
    // A refit can change the gallery's own height. Don't write to an
    // observed box while the browser is delivering resize notifications.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(grid);
    for (const tile of tiles) observer.observe(tile);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [children]);

  return <div ref={ref} className="qy-gallery">{children}</div>;
}

export function ViewSwitch({ view, onChange }: { view: ListView; onChange: (next: ListView) => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useSegmentIndicator(ref, view);
  return (
    <div ref={ref} className="sp-segmented qy-view-switch" role="group" aria-label="排列方式">
      <button type="button" className="sp-segmented-btn" title="时间线" aria-pressed={view === 'timeline'} onClick={() => onChange('timeline')}>
        <Rows3 size={15} strokeWidth={2} aria-hidden="true" />
        <span>时间线</span>
      </button>
      <button type="button" className="sp-segmented-btn" title="画报" aria-pressed={view === 'gallery'} onClick={() => onChange('gallery')}>
        <LayoutGrid size={15} strokeWidth={2} aria-hidden="true" />
        <span>画报</span>
      </button>
      <button type="button" className="sp-segmented-btn" title="清单" aria-pressed={view === 'compact'} onClick={() => onChange('compact')}>
        <List size={15} strokeWidth={2} aria-hidden="true" />
        <span>清单</span>
      </button>
    </div>
  );
}
