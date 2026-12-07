import { useCallback, useEffect, useState } from 'react';

// Recent searches stay in this browser only: they help retype less and are never sent anywhere.
const KEY_PREFIX = 'spark:recent-searches:';
const MAX_RECENT = 6;
const MAX_LENGTH = 100;

function read(userId: string): string[] {
  if (!userId) return [];
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(KEY_PREFIX + userId) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((q): q is string => typeof q === 'string').slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

function write(userId: string, list: string[]): void {
  try {
    if (list.length === 0) window.localStorage.removeItem(KEY_PREFIX + userId);
    else window.localStorage.setItem(KEY_PREFIX + userId, JSON.stringify(list));
  } catch {
    // Storage may be unavailable (private mode); the list then lasts for this visit only.
  }
}

export function useRecentSearches(userId: string) {
  const [items, setItems] = useState(() => read(userId));

  useEffect(() => {
    setItems(read(userId));
  }, [userId]);

  const remember = useCallback(
    (query: string) => {
      const q = query.trim().slice(0, MAX_LENGTH);
      if (!q || !userId) return;
      setItems((prev) => {
        const next = [q, ...prev.filter((item) => item !== q)].slice(0, MAX_RECENT);
        write(userId, next);
        return next;
      });
    },
    [userId],
  );

  const clear = useCallback(() => {
    write(userId, []);
    setItems([]);
  }, [userId]);

  return { items, remember, clear };
}
