import { useState } from 'react';
import { useAuth } from '../context/AuthContext';

export type ListView = 'timeline' | 'gallery' | 'compact';

const key = (userId: string) => `spark:list-view:${userId}`;

function read(userId: string | undefined): ListView {
  try {
    const saved = userId && localStorage.getItem(key(userId));
    return saved === 'gallery' || saved === 'compact' ? saved : 'timeline';
  } catch {
    return 'timeline';
  }
}

/** The view last chosen by this account in this browser. */
export function useListView(): [ListView, (next: ListView) => void] {
  const { user } = useAuth();
  const [chosen, setChosen] = useState<{ userId?: string; view: ListView } | null>(null);
  const view = chosen && chosen.userId === user?.id ? chosen.view : read(user?.id);
  return [view, (next) => {
    setChosen({ userId: user?.id, view: next });
    try {
      if (user) localStorage.setItem(key(user.id), next);
    } catch {
      // Private windows may refuse storage; the choice then lasts until the page closes.
    }
  }];
}
