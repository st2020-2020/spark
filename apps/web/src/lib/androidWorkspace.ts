/** Only the app-owned bundle is served under this reserved asset prefix. */
export const isAndroidWorkspace = import.meta.env.BASE_URL === '/_spark_apk/';

export function isGalleryRoute(pathname: string, search: string): boolean {
  if (!isAndroidWorkspace || pathname !== '/inbox') return false;
  const params = new URLSearchParams(search);
  const view = params.get('view');
  return (!view || view === 'marked') &&
    [...params.keys()].every((key) => ['view', 'kind', 'item', 'grid'].includes(key));
}
