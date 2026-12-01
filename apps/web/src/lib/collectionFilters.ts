import type { CollectionType } from '../api/types';

export function collectionFilters(params: URLSearchParams) {
  const type = params.get('type') as CollectionType | null;
  const read = params.get('read');
  return {
    project_id: params.get('project_id') || undefined,
    tag_id: params.get('tag_id') || undefined,
    type: type || undefined,
    read: read === 'true' ? true : read === 'false' ? false : undefined,
  };
}
