import { projectToneClass } from '../../../web/src/lib/projectTone';
import { useEffect, useState, useRef } from 'react';
import {
  Search as Lens,
  X,
  FileText,
  Link2,
  FileImage,
  ArrowLeft,
  SearchX,
} from 'lucide-react';
import {
  active,
  type Hit,
  type Summary,
  type Request,
  type Detail,
  message,
  phase,
  detailText,
} from './bridge';
import { Tool, Notice, Preview } from './shared';
export function useSearch(
  req: Request,
  q: string,
  enabled = true,
  localOnly = false,
) {
  const [local, setLocal] = useState<Hit[]>([]),
    [remote, setRemote] = useState<Hit[]>([]),
    [offline, off] = useState(false),
    [loading, setLoading] = useState(enabled),
    [error, bad] = useState(''),
    [rev, setRev] = useState(0);
  useEffect(() => {
    const onChange = () => setRev((r) => r + 1);
    window.addEventListener('spark-state', onChange);
    return () => window.removeEventListener('spark-state', onChange);
  }, []);
  useEffect(() => {
    // Keep the current selection visible during a background refresh.
    setLocal([]);
    setRemote([]);
    off(localOnly);
  }, [q, req, enabled, localOnly]);
  useEffect(() => {
    const c = new AbortController();
    bad('');
    setLoading(enabled);
    if (!enabled) return;
    const searchCloud = !localOnly && !!q.trim();
    let remaining = searchCloud ? 2 : 1;
    function finish() {
      if (!c.signal.aborted && --remaining === 0) setLoading(false);
    }
    req<Hit[]>(
      'search/local?q=' + encodeURIComponent(q),
      'GET',
      undefined,
      c.signal,
    )
      .then((items) => {
        if (!c.signal.aborted) setLocal(items || []);
      })
      .catch((e) => {
        if (!c.signal.aborted) bad(message(e));
      })
      .finally(finish);
    const timer = setTimeout(() => {
      if (searchCloud)
        req<{ items: { collection: Summary; snippets: { text: string }[] }[] }>(
          'search/remote?q=' + encodeURIComponent(q),
          'GET',
          undefined,
          c.signal,
        )
          .then((v) => {
            if (c.signal.aborted) return;
            off(false);
            setRemote(
              (v.items || []).map((x) => ({
                id: x.collection.id,
                projects: x.collection.projects,
                primary_type: x.collection.primary_type,
                created_at: x.collection.created_at,
                original_url: x.collection.original_url,
                display_title: x.collection.display_title,
                snippet: x.snippets?.[0]?.text || x.collection.excerpt || '',
                sync_state: 'synced',
              })),
            );
          })
          .catch(() => {
            if (!c.signal.aborted) {
              setRemote([]);
              off(true);
            }
          })
          .finally(finish);
    }, 180);
    return () => {
      clearTimeout(timer);
      c.abort();
    };
  }, [q, req, enabled, localOnly, rev]);
  return {
    hits: [
      ...local,
      ...remote.filter((r) => !local.some((l) => r.id === l.id)),
    ],
    offline,
    loading,
    error,
  };
}
function Highlight({ text, query }: { text: string; query: string }) {
  const words = query.trim().split(/\s+/u).filter(Boolean);
  if (!words.length) return <>{text}</>;
  const escaped = words.map((word) =>
    word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  );
  const parts = text.split(new RegExp('(' + escaped.join('|') + ')', 'iu'));
  return (
    <>{parts.map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part))}</>
  );
}

export function SearchResults({
  hits,
  query,
  currentID,
  onOpen,
  offline,
  loading = false,
}: {
  hits: Hit[];
  query: string;
  currentID?: string;
  onOpen: (id: string) => void;
  offline: boolean;
  loading?: boolean;
}) {
  const currentRow = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    currentRow.current?.scrollIntoView({ block: 'nearest' });
  }, [currentID]);
  return (
    <>
      {hits.map((h) => {
        const project = h.projects?.find((p) => p.name && active(p.decision));
        const Icon =
          h.primary_type === 'image'
            ? FileImage
            : h.primary_type === 'url'
              ? Link2
              : FileText;
        return (
          <button
            className={'hit ' + (h.id === currentID ? 'chosen' : '')}
            key={h.id}
            ref={h.id === currentID ? currentRow : undefined}
            aria-current={h.id === currentID}
            onClick={() => onOpen(h.id)}
          >
            <Icon />
            <span>
              <strong>
                <Highlight text={h.display_title} query={query} />
              </strong>
              {h.snippet && (
                <small>
                  <Highlight text={h.snippet} query={query} />
                </small>
              )}
            </span>
            {h.sync_state !== 'synced' ? (
              <small className="sync-status">{phase[h.sync_state]}</small>
            ) : (
              project && (
                <small
                  className={'washi ' + projectToneClass(project.project_id)}
                >
                  {project.name}
                </small>
              )
            )}
          </button>
        );
      })}
      {!hits.length && (
        <p className="search-empty" role="status">
          {loading ? <Lens /> : <SearchX />}
          {loading
            ? '正在搜索…'
            : query
              ? '没有找到相关收藏'
              : '还没有最近收藏'}
        </p>
      )}
      {offline && <small className="offline-note">离线 · 仅搜索本机缓存</small>}
    </>
  );
}

export function Search({
  req,
  back,
  localOnly = false,
}: {
  req: Request;
  back: () => void;
  localOnly?: boolean;
}) {
  const [q, query] = useState(''),
    [committed, commit] = useState(''),
    [selected, pick] = useState(''),
    [preview, show] = useState(false),
    [feedback, say] = useState('');
  const { hits, offline, error, loading } = useSearch(
      req,
      committed,
      true,
      localOnly,
    ),
    focus = useRef<HTMLInputElement>(null),
    copying = useRef<AbortController | null>(null),
    ime = useRef(false);
  const index = Math.max(
    0,
    hits.findIndex((h) => h.id === selected),
  );
  const hit = hits[index];
  const set = (v: string) => {
    query(v);
    pick('');
    if (!ime.current) commit(v);
    show(false);
    say('');
  };
  useEffect(() => {
    focus.current?.focus();
  }, []);
  useEffect(() => {
    say('');
    return () => copying.current?.abort();
  }, [req, hit?.id, localOnly]);
  useEffect(() => {
    if (feedback !== '已复制') return;
    const timer = setTimeout(() => say(''), 1800);
    return () => clearTimeout(timer);
  }, [feedback]);
  const previewing = preview && hit && hit.id === selected;
  function togglePreview(id = hit?.id) {
    if (!id) return;
    pick(id);
    show(!previewing);
    focus.current?.focus();
  }
  function escape() {
    if (previewing) togglePreview();
    else if (q) set('');
    else back();
  }
  const openBook = () =>
    req('window/main?id=' + (hit?.id || ''), 'POST').catch((e) =>
      say(message(e)),
    );
  async function copy() {
    if (!hit) return;
    copying.current?.abort();
    const request = new AbortController();
    copying.current = request;
    try {
      const d = await req<Detail>(
        'collections/' + hit.id + (localOnly ? '?local=1' : ''),
        'GET',
        undefined,
        request.signal,
      );
      if (request.signal.aborted) return;
      const { url, body } = detailText(d);
      const text = url || body;
      if (!text) {
        if (localOnly && !d.item?.attachments?.length) {
          say('此记录没有可复制的本机文字或图片。');
          return;
        }
        await req('clipboard/copy-image?id=' + hit.id, 'POST');
      } else await req('clipboard/copy', 'POST', { text });
      if (!request.signal.aborted) say('已复制');
    } catch (e) {
      if (!request.signal.aborted) say(message(e));
    }
  }
  return (
    <section
      className="search-view"
      onKeyDown={(e) => {
        if (ime.current || e.nativeEvent.isComposing || e.keyCode === 229) {
          e.stopPropagation();
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          escape();
        } else if (
          (e.key === 'ArrowDown' || e.key === 'ArrowUp') &&
          (e.target === focus.current || (e.target as Element).closest('.hit'))
        ) {
          e.preventDefault();
          pick(
            hits[
              Math.max(
                0,
                Math.min(
                  hits.length - 1,
                  index + (e.key === 'ArrowDown' ? 1 : -1),
                ),
              )
            ]?.id || '',
          );
          show(false);
          focus.current?.focus();
        } else if (e.key === 'Enter' && hit && e.target === focus.current) {
          e.preventDefault();
          togglePreview();
        } else if (
          e.metaKey &&
          e.key.toLowerCase() === 'c' &&
          !window.getSelection()?.toString() &&
          focus.current?.selectionStart === focus.current?.selectionEnd
        ) {
          e.preventDefault();
          void copy();
        } else if (e.metaKey && e.key.toLowerCase() === 'o') {
          e.preventDefault();
          e.stopPropagation();
          void openBook();
        } else if (e.key === ' ' && (e.target as Element).closest('.hit')) {
          e.preventDefault();
          togglePreview();
        }
      }}
    >
      <header>
        <Lens />
        <input
          ref={focus}
          aria-label="搜索收藏"
          placeholder="搜索标题、正文、截图文字或项目…"
          maxLength={200}
          autoComplete="off"
          spellCheck={false}
          value={q}
          onCompositionStart={() => (ime.current = true)}
          onCompositionEnd={(e) => {
            ime.current = false;
            commit(e.currentTarget.value);
          }}
          onChange={(e) => set(e.target.value)}
        />
        {q && (
          <Tool
            label="清空搜索"
            onClick={() => {
              set('');
              focus.current?.focus();
            }}
          >
            <X />
          </Tool>
        )}
        <button onClick={back}>
          <ArrowLeft />
          记一条
        </button>
      </header>
      {previewing ? (
        <div className="results quick-preview">
          <Preview key={hit.id} req={req} id={hit.id} localOnly={localOnly} />
        </div>
      ) : (
        <>
          <div className="results-label">
            <span>{committed.trim() ? '匹配的收藏' : '最近收下'}</span>
            {hits.length > 1 && <span>↑ ↓ 选择</span>}
          </div>
          <div className="results">
            <SearchResults
              hits={hits}
              query={committed}
              currentID={hit?.id}
              offline={offline}
              loading={loading}
              onOpen={togglePreview}
            />
          </div>
        </>
      )}
      {feedback === '已复制' ? (
        <p className="quick-copied" role="status">
          {feedback}
        </p>
      ) : (
        <Notice text={error || feedback} />
      )}
      <footer>
        <button disabled={!hit} onClick={() => togglePreview()}>
          <kbd>↵</kbd>
          {previewing ? '列表' : '预览'}
        </button>
        <button disabled={!hit} onClick={copy}>
          <kbd>⌘C</kbd>复制即走
        </button>
        <button onClick={openBook}>
          <kbd>⌘O</kbd>打开手帐
        </button>
        <button onClick={escape}>
          <kbd>Esc</kbd>返回
        </button>
      </footer>
    </section>
  );
}
