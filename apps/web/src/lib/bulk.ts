import { useCallback, useState } from 'react';

/** One batch acts on at most this many notes, so a slip of the thumb stays small. */
export const BULK_SELECTION_LIMIT = 50;

/** Requests in flight at once; enough to feel quick without flooding a small server. */
const BULK_CONCURRENCY = 4;

export interface BulkOutcome<T> {
  succeeded: Array<{ id: string; result: T }>;
  failed: Array<{ id: string; error: unknown }>;
  aborted: boolean;
}

export interface RunBulkOptions {
  /** Checked before dispatching each remaining item; returning false stops new dispatches. */
  shouldContinue?: () => boolean;
}

/**
 * Runs one request per note with a small concurrency limit. Each note stands alone: a failure
 * is recorded and the rest carry on, and nothing that already succeeded is rolled back.
 * When `shouldContinue` returns false, no additional pending writes are dispatched.
 */
export async function runBulk<T>(
  ids: string[],
  task: (id: string) => Promise<T>,
  options?: RunBulkOptions,
): Promise<BulkOutcome<T>> {
  const outcome: BulkOutcome<T> = { succeeded: [], failed: [], aborted: false };
  const canContinue = options?.shouldContinue ?? (() => true);
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      if (!canContinue()) {
        outcome.aborted = true;
        return;
      }
      const id = ids[next++];
      try {
        outcome.succeeded.push({ id, result: await task(id) });
      } catch (error) {
        outcome.failed.push({ id, error });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(BULK_CONCURRENCY, ids.length) }, worker));
  return outcome;
}

export interface BulkSelection {
  active: boolean;
  selectedIds: ReadonlySet<string>;
  start: () => void;
  stop: () => void;
  toggle: (id: string) => void;
  /** Selects these (up to the limit), or clears them when all are already selected. */
  toggleAll: (ids: string[]) => void;
  /** Keeps only these selected, e.g. the notes whose action failed and may be retried. */
  keepOnly: (ids: string[]) => void;
}

export function useBulkSelection(): BulkSelection {
  const [active, setActive] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());

  const toggle = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (next.size < BULK_SELECTION_LIMIT) next.add(id);
      return next;
    });
  }, []);

  const toggleAll = useCallback((ids: string[]) => {
    setSelectedIds((prev) => {
      const capped = ids.slice(0, BULK_SELECTION_LIMIT);
      if (capped.length > 0 && capped.every((id) => prev.has(id))) return new Set();
      return new Set(capped);
    });
  }, []);

  return {
    active,
    selectedIds,
    start: useCallback(() => setActive(true), []),
    stop: useCallback(() => {
      setActive(false);
      setSelectedIds(new Set());
    }, []),
    toggle,
    toggleAll,
    keepOnly: useCallback((ids: string[]) => setSelectedIds(new Set(ids)), []),
  };
}
