import { useCallback } from 'react';
import { Link, type LinkProps } from 'react-router-dom';
import { ApiError } from '../api/errors';
import { useApi } from '../context/ApiContext';
import { useToast } from '../context/ToastContext';
import { useReadingPane } from '../lib/readingPane';

export function useRecordOpened() {
  const api = useApi();
  const { pushToast } = useToast();
  return useCallback((id: string) => {
    void api.recordCollectionOpened(id).catch(error => {
      if (error instanceof ApiError && error.status === 409) return;
      pushToast({ message: '未能更新这条收藏的最近打开时间。', tone: 'error' });
    });
  }, [api, pushToast]);
}

// Record an explicit link activation, never a detail fetch, render or background update.
// Beside a list with a reading pane, a plain click opens the note there; the address stays
// the full page so middle and modifier clicks still open it in a new tab.
export function CollectionLink({
  id,
  classify,
  hash,
  ...props
}: Omit<LinkProps, 'to' | 'id'> & { id: string; classify?: boolean; hash?: string }) {
  const record = useRecordOpened();
  const readingPane = useReadingPane();
  const targetHash = hash ?? (classify ? '#projects' : '');
  return (
    <Link
      {...props}
      to={`/collections/${id}${targetHash}`}
      onClick={(e) => {
        if (!readingPane || props.target || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
          record(id);
          return;
        }
        e.preventDefault();
        if (readingPane.open(id, { hash: targetHash })) record(id);
      }}
      onAuxClick={(e) => {
        if (e.button === 1) record(id);
      }}
    />
  );
}
