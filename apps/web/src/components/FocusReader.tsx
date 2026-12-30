import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ALargeSmall, ArrowDownUp, ExternalLink, Minus, Plus, X } from 'lucide-react';
import type { Collection, SparkDocument } from '../api/types';
import { isValidHttpUrl } from '../lib/document';
import { journalDate } from '../lib/journal';
import { useReadingPane } from '../lib/readingPane';
import { useMobileBackLayer } from '../lib/mobileBack';
import { AttachmentImage } from './AttachmentImage';
import { formatShortUrl } from './LinkPreviewCard';
import { SafeDocumentView } from './SafeDocumentView';
import { Sprig } from './JournalArt';

type ScrollPort = RefObject<HTMLDivElement | null>;

// Track a block and the visible fraction of its height. Raw scroll offsets lose
// the reader's place when wrapping changes, especially on rotation.
function visibleBlock(page: HTMLElement) {
  if (page.scrollTop <= 0) return null;
  const rect = page.getBoundingClientRect();
  for (const inset of [2, 27, 62]) {
    const hit = document.elementFromPoint?.(rect.left + rect.width / 2, rect.top + inset);
    const block = hit?.closest('p, figcaption, figure, li, h1, header, .qy-reader-source');
    if (block && page.contains(block)) {
      const { top, height } = block.getBoundingClientRect();
      const offset = top - rect.top;
      return { block, gap: Math.max(offset, 0), fraction: Math.max(-offset, 0) / Math.max(height, 1) };
    }
  }
  return null;
}

// The body may contain thousands of nodes. Only the meter needs to update while scrolling.
function ReadingProgress({ port }: { port: ScrollPort }) {
  const [progress, setProgress] = useState(0);
  useEffect(() => {
    const page = port.current!;
    let anchor: ReturnType<typeof visibleBlock> = null;
    function measure() {
      anchor = visibleBlock(page);
      const distance = page.scrollHeight - page.clientHeight;
      setProgress(distance <= 0 || page.scrollTop >= distance - 1
        ? 100 : Math.max(0, Math.floor(page.scrollTop / distance * 100)));
    }
    function afterReflow() {
      if (anchor?.block.isConnected) {
        const { top, height } = anchor.block.getBoundingClientRect();
        page.scrollTop += top - page.getBoundingClientRect().top - anchor.gap + anchor.fraction * height;
      }
      measure();
    }
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(afterReflow) : null;
    observer?.observe(page);
    observer?.observe(page.firstElementChild!);
    page.addEventListener('scroll', measure, { passive: true });
    return () => {
      observer?.disconnect();
      page.removeEventListener('scroll', measure);
    };
  }, [port]);
  return <>
    <span className="qy-reader-percent" aria-hidden="true">{progress}%</span>
    <progress aria-label="阅读进度" max={100} value={progress} />
  </>;
}

interface FocusReaderProps {
  note: Collection;
  body: SparkDocument | null;
  onClose: () => void;
  trigger: RefObject<HTMLButtonElement | null>;
}

export function FocusReader({ note, body, onClose, trigger }: FocusReaderProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const port = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(1);
  const [spacious, setSpacious] = useState(false);
  const holdReader = useReadingPane()?.holdReader;
  useMobileBackLayer(true, onClose);
  useLayoutEffect(() => {
    holdReader?.(note.id);
    return () => holdReader?.(null);
  }, [holdReader, note.id]);

  useLayoutEffect(() => {
    const panel = dialog.current!;
    const back = trigger.current;
    if (typeof panel.showModal === 'function') panel.showModal();
    else panel.setAttribute('open', '');
    port.current!.focus({ preventScroll: true });
    return () => {
      panel.close?.();
      if (back?.isConnected) back.focus({ preventScroll: true });
    };
  }, [trigger]);

  return createPortal(
    <dialog className="qy-reader" ref={dialog} role="dialog" aria-label="专注阅读" aria-modal="true"
      onCancel={event => { event.preventDefault(); onClose(); }}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}>
      <div className="qy-reader-tools">
        <button type="button" className="sp-btn--quiet" aria-label="退出专注阅读" onClick={onClose}>
          <X size={19} aria-hidden="true" /><span className="sp-collapse-label">退出专注阅读</span>
        </button>
        <div role="group" aria-label="字号" className="qy-reader-font">
          <button className="sp-icon-btn" type="button" title="缩小字号" aria-label="缩小字号" disabled={size === 0}
            onClick={() => setSize(size - 1)}><Minus size={16} aria-hidden="true" /></button>
          <ALargeSmall size={20} aria-hidden="true" />
          <button className="sp-icon-btn" type="button" title="放大字号" aria-label="放大字号" disabled={size === 3}
            onClick={() => setSize(size + 1)}><Plus size={16} aria-hidden="true" /></button>
        </div>
        <button className="sp-btn--quiet" type="button" aria-pressed={spacious} aria-label="宽松行距"
          title="宽松行距" onClick={() => setSpacious(!spacious)}>
          <ArrowDownUp size={17} aria-hidden="true" /><span className="sp-collapse-label">行距</span>
        </button>
        <ReadingProgress port={port} />
      </div>
      <div className="qy-reader-scroll" role="region" aria-label="阅读正文" tabIndex={0} ref={port}>
        <article data-size={size} data-spacious={spacious} className="qy-reader-page">
          <header>
            <time dateTime={note.created_at}>{journalDate(note.created_at)}</time>
            <Sprig projectId={note.id} />
          </header>
          {note.manual_title && <h1>{note.manual_title}</h1>}
          {body && <SafeDocumentView document={body} />}
          {note.original_url && isValidHttpUrl(note.original_url) && (
            <a className="qy-reader-source" href={note.original_url} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={16} aria-hidden="true" />{formatShortUrl(note.original_url)}
            </a>
          )}
          {[...note.attachments].sort((a, b) => a.position - b.position).map(attachment => {
            const caption = note.image_notes?.find(item => item.attachment_id === attachment.id);
            return <figure key={attachment.id}>
              <AttachmentImage variant="lightbox" attachment={attachment} showOpenOriginal />
              {caption?.text && <figcaption><span>{caption.state === 'edited' ? '图片说明' : 'AI 图片说明'}</span>{caption.text}</figcaption>}
            </figure>;
          })}
        </article>
      </div>
    </dialog>,
    document.body,
  );
}
