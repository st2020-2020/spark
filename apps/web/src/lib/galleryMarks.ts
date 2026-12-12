import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { SparkApi } from '../api/client';
import { getFriendlyErrorMessage, isApiErrorCode } from '../api/errors';
import type { CollectionSummary } from '../api/types';
import { useApi } from '../context/ApiContext';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { captureAuthSession, isSameAuthSession, type AuthSessionSnapshot } from './authSession';
import { generateIdempotencyKey } from './idempotency';

const MARK_NAME = '标记';

function activeMark(item: Pick<CollectionSummary, 'tags'>) {
  return item.tags.find(tag => tag.path === MARK_NAME && tag.decision !== 'rejected');
}

export function isMarked(item: CollectionSummary): boolean {
  return Boolean(activeMark(item));
}

function checkSession(session: AuthSessionSnapshot, signal?: AbortSignal) {
  if (signal?.aborted || !isSameAuthSession(session)) throw new DOMException('请求已取消', 'AbortError');
}

async function findMarkId(api: SparkApi, session: AuthSessionSnapshot, signal?: AbortSignal) {
  let cursor: string | undefined;
  do {
    checkSession(session, signal);
    const page = await api.listTags({ q: MARK_NAME, limit: 50, cursor });
    const match = page.items.find(tag => tag.name === MARK_NAME);
    if (match) return match.id;
    cursor = page.next_cursor;
  } while (cursor);
  return null;
}

async function ensureMarkId(api: SparkApi, session: AuthSessionSnapshot) {
  const existing = await findMarkId(api, session);
  if (existing) return existing;
  checkSession(session);
  try {
    const created = await api.createTag({ name: MARK_NAME }, generateIdempotencyKey());
    return created.id;
  } catch (error) {
    if (!isApiErrorCode(error, 'duplicate_resource')) throw error;
    const concurrent = await findMarkId(api, session);
    if (!concurrent) throw error;
    return concurrent;
  }
}

export function useGalleryMarks(markedOnly: boolean) {
  const api = useApi();
  const { user } = useAuth();
  const { pushToast } = useToast();
  const client = useQueryClient();
  const session = captureAuthSession();
  const enabled = markedOnly && Boolean(user);
  const queryKey = ['tags', 'gallery-mark', user?.id];
  const lookup = useQuery({
    queryKey, enabled, retry: false,
    queryFn: ({ signal }) => findMarkId(api, session, signal),
  });
  const mutationKey = ['gallery-mark', user?.id, session.generation];
  const pending = useIsMutating({ mutationKey }) > 0;
  const update = useMutation({
    mutationKey,
    mutationFn: async (item: CollectionSummary) => {
      checkSession(session);
      const include = !isMarked(item);
      const detail = await api.getCollection(item.id);
      checkSession(session);
      if (detail.deleted_at) throw new Error('收藏已移入回收站，请先恢复后再操作。');
      const current = activeMark(detail);
      if (include === Boolean(current)) return include;
      const id = current?.tag_id ?? await ensureMarkId(api, session);
      checkSession(session);
      await api.updateTagDecisions(item.id, {
        base_decision_version: detail.decision_version,
        operations: [{ id, action: include ? 'include' : 'exclude' }],
      });
      return include;
    },
    onSettled: async (include, error, item) => {
      if (!isSameAuthSession(session)) return;
      pushToast(error
        ? { tone: 'error', message: getFriendlyErrorMessage(error) }
        : { message: include ? '已标记' : '已取消标记' });
      await client.cancelQueries({ queryKey, exact: true });
      if (!isSameAuthSession(session)) return;
      await Promise.all([
        ['collection', item.id], ['collections'], ['project-collections'], ['collection-thread'],
        ['collections-command'], ['tags'],
      ].map(key => client.invalidateQueries({ queryKey: key })));
    },
  });

  const loading = enabled && (lookup.isPending || (!lookup.data && lookup.isFetching));
  return {
    tagId: enabled && !lookup.isError ? lookup.data ?? undefined : undefined,
    loading,
    error: enabled && !loading && lookup.isError,
    retry: () => {
      if (enabled && isSameAuthSession(session)) void lookup.refetch();
    },
    toggle: (item: CollectionSummary) => {
      if (user && isSameAuthSession(session) && !client.isMutating({ mutationKey })) update.mutate(item);
    },
    pending,
  };
}
