import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import type { LookupUrlResult } from '../api/types';
import { useApi } from '../context/ApiContext';
import { useAuth } from '../context/AuthContext';
import { isValidHttpUrl } from '../lib/document';
import { CollectionLink } from './CollectionLink';

export function SavedUrlHint({ url, currentId }: { url?: string; currentId?: string }) {
  const { user } = useAuth();
  const value = url?.trim();
  if (!user || !value || !isValidHttpUrl(value)) return null;
  return <UrlMatch key={user.id + ':' + value} url={value} currentId={currentId} />;
}

function UrlMatch({ url, currentId }: { url: string; currentId?: string }) {
  const api = useApi();
  const location = useLocation();
  const [match, setMatch] = useState<LookupUrlResult['collection']>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const { collection } = await api.lookupCollectionUrl(url, controller.signal);
        if (!controller.signal.aborted) setMatch(collection);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, url]);

  if (failed) return <p className="sp-help" role="status">暂时无法检查重复网址，仍可保存。</p>;
  if (!match || match.id === currentId) return null;
  return <div className="sp-saved-url-hint" role="status">
    <span className="sp-truncate" title={match.title}>已收藏过 · {match.title}</span>
    <CollectionLink id={match.id} target="_blank" rel="noopener noreferrer" className="sp-strong"
      aria-label="查看已有收藏（新标签页）" state={{ from: location.pathname + location.search }}>查看已有收藏</CollectionLink>
  </div>;
}
