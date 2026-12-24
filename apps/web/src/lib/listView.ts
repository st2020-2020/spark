import { useState } from 'react';
import { useAuth } from '../context/AuthContext';

/** 时间线 reads down the days; 画报 lays the same notes out in columns. */
export type ListView = 'timeline' | 'gallery';

const key = (userId: string) => `spark:list-view:${userId}`;

function read(userId: string | undefined): ListView {
  try {
    return userId && localStorage.getItem(key(userId)) === 'gallery' ? 'gallery' : 'timeline';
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
