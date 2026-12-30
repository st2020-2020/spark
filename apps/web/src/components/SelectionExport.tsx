import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Download, FileText, FileType2 } from 'lucide-react';
import { ApiError } from '../api/errors';
import type { CollectionSummary } from '../api/types';
import { useApi } from '../context/ApiContext';
import { useAuth } from '../context/AuthContext';
import { captureAuthSession, isSameAuthSession } from '../lib/authSession';
import { runBulk } from '../lib/bulk';
import { extractDomain } from '../lib/format';
import { ExportContentError, exportNote, formatSelection, type ExportNote, type SelectionFormat } from '../lib/selectionExport';
import { Modal } from './Modal';

const formats = [
  { id: 'markdown', title: 'Markdown', extension: 'md', icon: FileType2 },
  { id: 'text', title: '纯文本', extension: 'txt', icon: FileText },
] as const;

type Item = { id: string; label: string };

function labelOf(note: CollectionSummary) {
  const text = note.display_title || note.excerpt || note.original_url || '';
  return text.replace(/https?:\/\/[^\s<>]+/giu, raw => extractDomain(raw) ?? '网址').trim() || '无标题';
}

function reason(error: unknown) {
  if (error instanceof ApiError) {
    if ([403, 404, 410].includes(error.status)) return '已无法访问';
    if (error.status === 429) return '请求过快，稍后重试';
  }
  return error instanceof ExportContentError ? error.message : '读取失败，请重试';
}

function download(notes: ExportNote[], format: SelectionFormat) {
  const markdown = format === 'markdown';
  const blob = new Blob([formatSelection(notes, format)], {
    type: (markdown ? 'text/markdown' : 'text/plain') + ';charset=utf-8',
  });
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  try {
    link.href = url;
    link.download = 'Spark-' + new Date().toISOString().slice(0, 10) + '-' + notes.length + (markdown ? '.md' : '.txt');
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    // Let the browser consume the URL even if the dialog closes immediately.
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

export function SelectionExport({ selected, disabled }: { selected: CollectionSummary[]; disabled: boolean }) {
  const [items, setItems] = useState<Item[]>();
  return (
    <>
      <button type="button" className="sp-btn sp-btn--sm" disabled={disabled} onClick={() => {
        const labels = new Map(selected.map(note => [note.id, labelOf(note)]));
        setItems(Array.from(labels, ([id, label]) => ({ id, label })));
      }}>
        <Download size={14} aria-hidden="true" />
        <span>导出</span>
      </button>
      {items && createPortal(<ExportDialog items={items} onClose={() => setItems(undefined)} />, document.body)}
    </>
  );
}

function ExportDialog({ items, onClose }: { items: Item[]; onClose: () => void }) {
  const api = useApi();
  const { refreshSession } = useAuth();
  const [owner] = useState(captureAuthSession);
  const [format, setFormat] = useState<SelectionFormat>('markdown');
  const [pending, setPending] = useState<number | 'checking' | null>(null);
  const [failed, setFailed] = useState(new Map<string, string>());
  const [error, setError] = useState('');
  const [sent, setSent] = useState(0);
  const fieldsRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const partialRef = useRef<HTMLButtonElement>(null);
  const failedListRef = useRef<HTMLOListElement>(null);
  const request = useRef<AbortController | null>(null);
  const cache = useRef(new Map<string, ExportNote>());
  const busy = pending !== null;
  const count = items.length;
  const ready = count - failed.size;

  useLayoutEffect(() => {
    const suspend = (event: Event) => {
      if (event.type === 'visibilitychange' && document.visibilityState !== 'hidden') return;
      // Successful reads may already be cached while the final check is pending
      // or while the user decides whether to retry a partial export.
      if (request.current) {
        request.current.abort();
        request.current = null;
        setPending(null);
        setError('已暂停导出。请重新确认，将再次读取所选收藏。');
      }
      const focused = document.activeElement;
      if (focused && (focused === partialRef.current || focused === failedListRef.current)) {
        cancelRef.current?.focus({ preventScroll: true });
      }
      cache.current.clear();
      setFailed(new Map());
      // The next confirmation covers the original selection, even if the
      // previous download was explicitly limited to a subset.
      setSent(0);
    };
    window.addEventListener('pagehide', suspend);
    document.addEventListener('visibilitychange', suspend);
    return () => {
      window.removeEventListener('pagehide', suspend);
      document.removeEventListener('visibilitychange', suspend);
      request.current?.abort();
      cache.current.clear();
    };
  }, []);

  // In a short viewport the actions stay put while the summary scrolls.
  useLayoutEffect(() => {
    const fields = fieldsRef.current;
    if (!fields || (!busy && !error && !sent && !failed.size)) return;
    const showResult = () => {
      if (!fields.querySelector('input:focus')) fields.scrollTop = fields.scrollHeight;
    };
    showResult();
    window.addEventListener('resize', showResult);
    return () => window.removeEventListener('resize', showResult);
  }, [busy, error, failed, sent]);

  async function save(onlyReady = false) {
    if (request.current || document.visibilityState === 'hidden' || !isSameAuthSession(owner)) return;
    const controller = new AbortController();
    request.current = controller;
    const active = () => !controller.signal.aborted && isSameAuthSession(owner);
    const verify = async () => {
      const session = await refreshSession();
      if (!active()) return false;
      if (!session || session.user.id !== owner.userId || !(Date.parse(session.expires_at) > Date.now())) {
        cache.current.clear();
        setFailed(new Map());
        setError('未能确认当前账号，请检查网络后再试。');
        return false;
      }
      return true;
    };
    const notes = cache.current;
    // The partial action disappears and the primary button becomes disabled.
    cancelRef.current?.focus({ preventScroll: true });
    setPending('checking');
    setError('');
    setSent(0);
    try {
      const remaining = items.filter(item => !notes.has(item.id));
      if (!onlyReady && remaining.length) {
        if (!(await verify()) || !active()) return;
        setPending(notes.size);
        const result = await runBulk(remaining.map(item => item.id), async id => {
          try {
            return exportNote(await api.getCollection(id, controller.signal), id);
          } finally {
            if (active()) setPending(done => typeof done === 'number' ? done + 1 : done);
          }
        }, { shouldContinue: active });
        if (result.aborted || !active()) return;
        for (const row of result.succeeded) notes.set(row.id, row.result);
        setFailed(new Map(result.failed.map(row => [row.id, reason(row.error)])));
        if (result.failed.length) return;
        setPending('checking');
      }
      if (!(await verify()) || !active()) return;
      const ordered = items.flatMap(item => notes.get(item.id) ?? []);
      if (!ordered.length || (!onlyReady && ordered.length !== count)) return;
      download(ordered, format);
      setSent(ordered.length);
    } catch {
      if (active()) setError('没能创建文件，请重试或换一个浏览器下载。');
    } finally {
      if (request.current === controller) request.current = null;
      if (active()) setPending(null);
    }
  }

  return (
    <Modal open title="导出所选收藏" onClose={onClose}>
      <div className="qy-export">
        <div className="qy-export-fields" ref={fieldsRef}>
          <p>按列表顺序将 <strong>{count} 条收藏</strong> 合成一个文件。</p>
          <fieldset disabled={busy}>
            <legend className="sp-sr-only">文件格式</legend>
            {formats.map(({ id, title, extension, icon: Icon }) => (
              <label key={id}>
                <input type="radio" name="file-format" value={id} checked={format === id}
                  onChange={() => { setFormat(id); setSent(0); }} />
                <Icon size={22} aria-hidden="true" />
                <span>{title}<small>.{extension}</small></span>
                {format === id && <Check size={16} aria-hidden="true" />}
              </label>
            ))}
          </fieldset>
          <div className="qy-export-scope">
            <p>包含手写标题、收藏时间、正文、用途和来源网址。图片只记张数，不含图注和 AI 结果。</p>
            <p>网址包含完整参数，分享前请检查隐私信息。</p>
          </div>

          {busy ? (
            <div role="status">
              {pending === 'checking' ? '正在核对账号…' : (
                <>
                  正在读取 {pending} / {count} 条
                  <progress aria-label="读取进度" max={count} value={pending} />
                </>
              )}
            </div>
          ) : failed.size > 0 && (
            <div className="qy-export-errors">
              <p role="status">{ready} 条已就绪，{failed.size} 条未能读取</p>
              <ol ref={failedListRef} tabIndex={0} aria-label="未能导出的收藏">
                {items.map(({ id, label }, i) => failed.has(id) && (
                  <li key={id}><span>{i + 1}. {label}</span><span>{failed.get(id)}</span></li>
                ))}
              </ol>
            </div>
          )}
          {error && <p role="alert">{error}</p>}
          {sent > 0 && <p role="status">已请求下载 {sent} 条收藏，请在浏览器中查看。</p>}
        </div>
        <div className="qy-export-actions">
          <button ref={cancelRef} className="sp-btn" type="button" onClick={onClose}>{sent ? '完成' : '取消'}</button>
          {!busy && failed.size > 0 && ready > 0 && (
            <button ref={partialRef} type="button" className="sp-btn" onClick={() => void save(true)}>仅导出 {ready} 条</button>
          )}
          <button className="sp-btn sp-btn--primary" type="button" disabled={busy} onClick={() => void save()}>
            {busy ? '准备中…' : failed.size ? '重试并导出' : sent ? '再次下载' : '导出 ' + count + ' 条'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
