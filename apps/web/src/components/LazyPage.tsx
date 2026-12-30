import { lazy, Suspense, type ComponentType } from 'react';
import { LoadingState } from './StateBlocks';

function LoadError() {
  return (
    <div className="sp-stack" role="alert">
      <p>页面未能加载，请检查网络后重新载入。</p>
      <button type="button" className="sp-btn" onClick={() => window.location.reload()}>重新载入</button>
    </div>
  );
}

// A stale tab or a network interruption can leave just the requested chunk unavailable.
export function lazyPage(load: () => Promise<{ default: ComponentType }>) {
  const Page = lazy(() => load().catch(() => ({ default: LoadError })));
  return function DeferredPage() {
    return <Suspense fallback={<LoadingState message="正在加载页面…" />}><Page /></Suspense>;
  };
}
