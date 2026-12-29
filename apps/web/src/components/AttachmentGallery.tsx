import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import type { Attachment } from '../api/types';
import { formatBytes } from '../lib/format';
import { useMobileBackLayer } from '../lib/mobileBack';
import { canAnimateMotion, MODAL_EXIT_MS } from '../lib/motion';
import { AttachmentImage } from './AttachmentImage';

export function AttachmentGallery({
  attachments,
  compact = false,
  className = '',
}: {
  attachments: Attachment[];
  compact?: boolean;
  className?: string;
}) {
  const sorted = useMemo(
    () => [...attachments].sort((a, b) => a.position - b.position),
    [attachments],
  );
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [renderedIndex, setRenderedIndex] = useState<number | null>(null);
  const [closing, setClosing] = useState(false);
  const exitTimerRef = useRef<number | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const prevFocusedRef = useRef<HTMLElement | null>(null);
  const swipeRef = useRef<{ id: number; x: number; y: number } | null>(null);
  useMobileBackLayer(activeIndex !== null || renderedIndex !== null, () => setActiveIndex(null));

  useEffect(() => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    if (activeIndex !== null) {
      setRenderedIndex(activeIndex);
      setClosing(false);
      return;
    }
    if (renderedIndex === null) return;
    if (!canAnimateMotion()) {
      setClosing(false);
      setRenderedIndex(null);
      return;
    }
    setClosing(true);
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      setClosing(false);
      setRenderedIndex(null);
    }, MODAL_EXIT_MS);
    return () => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, [activeIndex, renderedIndex]);

  useEffect(() => {
    if (activeIndex === null) return;
    if (activeIndex >= sorted.length) {
      setActiveIndex(sorted.length > 0 ? sorted.length - 1 : null);
    }
  }, [activeIndex, sorted.length]);

  useEffect(() => {
    if (activeIndex === null) return;
    prevFocusedRef.current = document.activeElement as HTMLElement | null;
    if (dialogRef.current) {
      dialogRef.current.inert = false;
    }
    dialogRef.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (event: KeyboardEvent) => {
      if (closing) return;
      if (event.key === 'Tab' && dialogRef.current) {
        const controls = dialogRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), a[href]');
        const first = controls[0], last = controls[controls.length - 1];
        const edge = event.shiftKey ? first : last;
        if (document.activeElement === edge || document.activeElement === dialogRef.current) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setActiveIndex(null);
      } else if (event.key === 'ArrowLeft' && sorted.length > 1) {
        event.preventDefault();
        setActiveIndex((prev) => (prev === null ? null : (prev - 1 + sorted.length) % sorted.length));
      } else if (event.key === 'ArrowRight' && sorted.length > 1) {
        event.preventDefault();
        setActiveIndex((prev) => (prev === null ? null : (prev + 1) % sorted.length));
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.body.style.overflow = previousOverflow;
      prevFocusedRef.current?.focus?.();
    };
  }, [activeIndex, closing, sorted.length]);

  useLayoutEffect(() => {
    if (dialogRef.current) {
      dialogRef.current.inert = closing;
    }
  }, [closing]);

  if (sorted.length === 0) return null;

  const isSingle = sorted.length === 1;
  const variant = compact ? (isSingle ? 'compact' : 'grid') : isSingle ? 'single' : 'grid';
  const gridCountClass =
    isSingle
      ? 'sp-attachment-gallery--single'
      : sorted.length === 2 || sorted.length === 4
        ? 'sp-attachment-gallery--two'
        : 'sp-attachment-gallery--three';

  const displayIndex = activeIndex ?? renderedIndex;
  const activeAttachment = displayIndex !== null ? sorted[displayIndex] ?? null : null;

  return (
    <>
      <div
        className={`sp-attachment-gallery ${gridCountClass} ${
          compact ? 'sp-attachment-gallery--compact' : ''
        } ${className}`.trim()}
        aria-label={`图片附件，共 ${sorted.length} 张`}
      >
        {sorted.map((att, idx) => (
          <div key={att.id} className="sp-attachment-cell">
            <AttachmentImage
              attachment={att}
              variant={variant}
              onZoom={() => setActiveIndex(idx)}
            />
          </div>
        ))}
      </div>

      {/* A rotated print is a containing block for fixed descendants. Preview at viewport size. */}
      {activeAttachment && displayIndex !== null && createPortal(
        <div
          className={`sp-lightbox-backdrop ${closing ? 'is-closing' : ''}`}
          role="presentation"
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => {
            if (!closing && e.target === e.currentTarget) setActiveIndex(null);
          }}
        >
          <div
            ref={dialogRef}
            className={`sp-lightbox-dialog ${closing ? 'is-closing' : ''}`}
            role="dialog"
            aria-modal={!closing ? 'true' : undefined}
            aria-hidden={closing ? 'true' : undefined}
            aria-label={`图片预览 ${activeAttachment.filename}`}
            tabIndex={-1}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="sp-lightbox-head">
              <div className="sp-lightbox-meta">
                <span className="sp-strong sp-truncate">{activeAttachment.filename}</span>
                <span className="sp-help">
                  {displayIndex + 1} / {sorted.length} · {formatBytes(activeAttachment.size_bytes)}
                </span>
              </div>
              <button
                type="button"
                className="sp-icon-btn"
                aria-label="关闭图片预览"
                onClick={() => setActiveIndex(null)}
              >
                <X size={18} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>

            <div
              className="sp-lightbox-stage"
              onPointerDown={(e) => {
                if (e.button !== 0 || (e.target as HTMLElement | null)?.closest('button, a')) return;
                swipeRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
              }}
              onPointerUp={(e) => {
                const start = swipeRef.current;
                if (!start || start.id !== e.pointerId) return;
                swipeRef.current = null;
                const dx = e.clientX - start.x;
                const dy = e.clientY - start.y;
                if (sorted.length > 1 && Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.2) {
                  setActiveIndex((displayIndex + (dx < 0 ? 1 : sorted.length - 1)) % sorted.length);
                } else if (dy >= 72 && dy > Math.abs(dx) * 1.4) {
                  setActiveIndex(null);
                }
              }}
              onPointerCancel={() => {
                swipeRef.current = null;
              }}
            >
              {sorted.length > 1 && (
                <button
                  type="button"
                  className="sp-lightbox-nav sp-lightbox-nav--prev"
                  aria-label="上一张图片"
                  onClick={() =>
                    setActiveIndex((displayIndex - 1 + sorted.length) % sorted.length)
                  }
                >
                  <ChevronLeft size={20} strokeWidth={2} aria-hidden="true" />
                </button>
              )}

              <AttachmentImage
                attachment={activeAttachment}
                variant="lightbox"
                showOpenOriginal
              />

              {sorted.length > 1 && (
                <button
                  type="button"
                  className="sp-lightbox-nav sp-lightbox-nav--next"
                  aria-label="下一张图片"
                  onClick={() => setActiveIndex((displayIndex + 1) % sorted.length)}
                >
                  <ChevronRight size={20} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
