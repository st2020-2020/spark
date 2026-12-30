import { contentTypeLabels } from './format';

export const WITHIN_OPTIONS = [
  { value: '7', label: '近 7 天' },
  { value: '30', label: '近 30 天' },
  { value: '365', label: '近一年' },
] as const;

export type SavedFilter = { name: string; query: string };
export const FILTER_LIMIT = 12;
export const FILTER_NAME_LIMIT = 24;

// Only the result set and sorting belong to a saved filter. Ignore navigation,
// transient reader state and pagination. Use a stable order for duplicate checks.
export function savedQuery(params: URLSearchParams) {
  const out = new URLSearchParams();
  const q = params.get('q')?.trim();
  if (q) {
    if (Array.from(q).length > 200 || q.split(/\s+/u).length > 10) return '';
    out.set('q', q);
    if (params.get('sort') === 'recent') out.set('sort', 'recent');
  }
  for (const key of ['project_id', 'tag_id']) {
    const id = params.get(key);
    if (!id) continue;
    if (!/^[a-z0-9_-]{1,80}$/i.test(id)) return '';
    out.set(key, id);
  }
  const type = params.get('type');
  const read = params.get('read');
  const within = params.get('within');
  if (type) {
    if (!Object.hasOwn(contentTypeLabels, type)) return '';
    out.set('type', type);
  }
  if (read === 'true' || read === 'false') out.set('read', read);
  if (within && WITHIN_OPTIONS.some((o) => o.value === within)) out.set('within', within);
  return out.toString();
}

export function validFilters(data: unknown) {
  if (!Array.isArray(data)) return [];
  const items: SavedFilter[] = [];
  for (const entry of data.slice(0, FILTER_LIMIT)) {
    if (typeof entry?.name !== 'string' || typeof entry.query !== 'string') continue;
    const name = entry.name.trim();
    const query = savedQuery(new URLSearchParams(entry.query));
    if (!name || name.length > FILTER_NAME_LIMIT || !query || entry.query !== query) continue;
    if (!items.some((item) => item.query === query || item.name === name)) items.push({ name, query });
  }
  return items;
}

export class FilterConflict extends Error {}

// A tab's localStorage snapshot may still be stale when another tab has just
// released a Web Lock in WebKit. Read and write in the same IDB transaction.
export function filterStore(
  userId: string,
  update?: (items: SavedFilter[]) => SavedFilter[],
  signal?: AbortSignal,
) {
  return new Promise<SavedFilter[]>((resolve, reject) => {
    const open = indexedDB.open('spark-saved-filters', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('filters');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        if (signal?.aborted) return reject(signal.reason);
        const tx = db.transaction('filters', update ? 'readwrite' : 'readonly');
        const abort = () => {
          try { tx.abort(); } catch { /* Already committed. */ }
        };
        signal?.addEventListener('abort', abort, { once: true });
        let next: SavedFilter[];
        tx.onabort = () => {
          signal?.removeEventListener('abort', abort);
          reject(tx.error);
        };
        tx.oncomplete = () => {
          signal?.removeEventListener('abort', abort);
          resolve(next);
        };
        const store = tx.objectStore('filters');
        const read = store.get(userId);
        read.onsuccess = () => {
          try {
            const current = validFilters(read.result);
            next = update ? update(current) : current;
            if (!update) return;
            if (next.length) store.put(next, userId);
            else store.delete(userId);
          } catch (error) {
            abort();
            reject(error);
          }
        };
      } catch (error) {
        reject(error);
      } finally {
        // close waits for already opened transactions to finish.
        db.close();
      }
    };
  });
}
