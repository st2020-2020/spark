import { useEffect, useRef, useState } from 'react';
import {
  message,
  type Choice,
  type EditDraft,
  type Outbox,
  type PendingEdit,
  type Request,
  type Summary,
} from './bridge';

type Page = { items: Summary[]; next_cursor?: string };
export type Kind = '' | 'image' | 'text' | 'url';
export type Layout = 'timeline' | 'gallery';

export function useJournal(
  req: Request,
  expired: boolean,
  project: string,
  tag: string,
  kind: Kind,
) {
  const [now, setNow] = useState(() => new Date());
  const [entries, setEntries] = useState<Summary[]>([]);
  const [outbox, setOutbox] = useState<Outbox[]>([]);
  const [pendingEdits, setEdits] = useState<PendingEdit[]>([]);
  const [editDrafts, setDrafts] = useState<EditDraft[]>([]);
  const [projects, setProjects] = useState<Choice[]>([]);
  const [tags, setTags] = useState<Choice[]>([]);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [cursor, setCursor] = useState('');
  const [busy, setBusy] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [rev, setRev] = useState(0);
  const [draftRev, setDraftRev] = useState(0);
  const refreshDrafts = () => setDraftRev((v) => v + 1);
  const reload = () => setRev((v) => v + 1);
  const moreRequest = useRef<AbortController | null>(null);
  const priorFilter = useRef('');
  const paged = useRef(false);
  const query = new URLSearchParams({
    project_id: project,
    tag_id: tag,
    ...(kind && { type: kind }),
  }).toString();

  useEffect(() => {
    const tick = () => setNow(new Date());
    const pull = () => {
      if (!expired) {
        // The engine coalesces foreground and reconnect notifications.
        void req('sync/pull', 'POST').catch(() => setOffline(true));
      }
    };
    const onFocus = () => {
      tick();
      pull();
      refreshDrafts();
    };
    const timer = setInterval(tick, 60000);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', pull);
    window.addEventListener('spark-state', reload);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', pull);
      window.removeEventListener('spark-state', reload);
    };
  }, [req, expired]);

  useEffect(() => {
    const c = new AbortController();
    const read = <T>(path: string, apply: (items: T[]) => void) => {
      req<T[]>(path, 'GET', undefined, c.signal)
        .then((rows) => {
          if (!c.signal.aborted) apply(Array.isArray(rows) ? rows : []);
        })
        .catch((e) => {
          if (!c.signal.aborted) setError(message(e));
        });
    };
    read<Outbox>('outbox', setOutbox);
    read<PendingEdit>('edits', setEdits);
    read<Choice>('projects', setProjects);
    read<Choice>('tags', setTags);
    return () => c.abort();
  }, [req, rev]);

  useEffect(() => {
    const c = new AbortController();
    req<EditDraft[]>('drafts', 'GET', undefined, c.signal)
      .then((drafts) => {
        if (!c.signal.aborted) setDrafts(Array.isArray(drafts) ? drafts : []);
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(message(e));
      });
    return () => c.abort();
  }, [req, rev, draftRev]);

  useEffect(() => {
    const c = new AbortController();
    const changed = priorFilter.current !== query;
    priorFilter.current = query;
    if (changed || expired) paged.current = false;
    if (changed) {
      setEntries([]);
      setCursor('');
    }
    setBusy(true);
    async function load() {
      const cached =
        (await req<Summary[]>(
          'collections?' + query,
          'GET',
          undefined,
          c.signal,
        )) ?? [];
      if (c.signal.aborted) return;
      if (changed || expired) setEntries(cached);
      if (expired) {
        setCursor('');
        return;
      }
      try {
        const page = await req<Page>(
          'collections/page?' + query,
          'GET',
          undefined,
          c.signal,
        );
        if (c.signal.aborted) return;
        const first = page.items || [];
        // Keep a reader's place past page one. The next cursor belongs to
        // the last page they loaded, not a background refresh of page one.
        // A blank cursor can also mean the user reached the final page.
        if (paged.current && page.next_cursor) {
          const ids = new Set(first.map((item) => item.id));
          const local = new Map(cached.map((item) => [item.id, item]));
          setEntries((previous) => {
            const older = previous.filter(
              (item) =>
                !ids.has(item.id) &&
                (local.has(item.id) || cached.length >= 200),
            );
            return [
              ...first,
              ...older.map((item) => local.get(item.id) ?? item),
            ];
          });
        } else {
          paged.current = false;
          setEntries(first);
          setCursor(page.next_cursor || '');
        }
        setOffline(false);
      } catch {
        if (c.signal.aborted) return;
        paged.current = false;
        setEntries(cached);
        setOffline(true);
        setCursor('');
      }
    }
    load()
      .catch((e) => {
        if (!c.signal.aborted) setError(message(e));
      })
      .finally(() => {
        if (!c.signal.aborted) setBusy(false);
      });
    return () => {
      c.abort();
      moreRequest.current?.abort();
      moreRequest.current = null;
    };
  }, [req, query, rev, expired]);

  async function more() {
    if (!cursor || busy || moreRequest.current || expired) return;
    const c = new AbortController();
    moreRequest.current = c;
    setBusy(true);
    try {
      const page = await req<Page>(
        'collections/page?' + query + '&cursor=' + encodeURIComponent(cursor),
        'GET',
        undefined,
        c.signal,
      );
      if (c.signal.aborted) return;
      paged.current = true;
      setEntries((previous) => {
        const ids = new Set(previous.map((item) => item.id));
        return [
          ...previous,
          ...(page.items || []).filter((item) => !ids.has(item.id)),
        ];
      });
      setCursor(page.next_cursor || '');
    } catch (e) {
      if (!c.signal.aborted) setError(message(e));
    } finally {
      if (moreRequest.current === c) {
        moreRequest.current = null;
        setBusy(false);
      }
    }
  }

  async function sync() {
    if (syncing) return;
    setSyncing(true);
    setError('');
    try {
      await req('sync/now', 'POST');
      setOffline(false);
      reload();
    } catch (e) {
      setError(message(e));
      setOffline(true);
    } finally {
      setSyncing(false);
    }
  }
  useEffect(() => {
    if (!expired) void sync();
  }, [req, expired]);

  return {
    now,
    entries,
    outbox,
    pendingEdits,
    editDrafts,
    projects,
    tags,
    error,
    setError,
    offline,
    cursor,
    busy,
    syncing,
    more,
    sync,
    reload,
    refreshDrafts,
  };
}
