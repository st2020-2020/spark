import { useQuery } from '@tanstack/react-query';
import { useApi } from '../context/ApiContext';
import { useAuth } from '../context/AuthContext';

/**
 * Unread, unclassified and trash totals for the navigation and the inbox.
 *
 * The key sits under `collections`, so every write that already invalidates the
 * collection lists refreshes these numbers without a separate invalidation.
 * An API without `/me/counts` fails the query and the numbers simply stay hidden.
 */
export function useCollectionCounts() {
  const api = useApi();
  const { user } = useAuth();
  return useQuery({
    queryKey: ['collections', 'counts', user?.id],
    queryFn: ({ signal }) => api.getCounts(signal),
    enabled: Boolean(user),
    staleTime: 30_000,
  });
}
