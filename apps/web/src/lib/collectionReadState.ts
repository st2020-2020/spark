import type { QueryClient } from '@tanstack/react-query';
import type { Collection } from '../api/types';

export function applyReadReceipt(client: QueryClient, receipt: Collection) {
  const key = ['collection', receipt.id];
  const detail = client.getQueryData<Collection>(key);
  if (detail && detail.resource_version > receipt.resource_version) return;

  // A read-state receipt omits GET-only fields such as recovery eligibility and upload identity.
  // Never seed a detail with it or combine an old snapshot with an unrelated revision.
  if (
    !detail ||
    receipt.resource_version > detail.resource_version + 1 ||
    detail.content_version !== receipt.content_version ||
    detail.decision_version !== receipt.decision_version ||
    detail.organization.run_id !== receipt.organization.run_id ||
    detail.organization.updated_at !== receipt.organization.updated_at ||
    detail.organization.status !== receipt.organization.status ||
    detail.deleted_at !== receipt.deleted_at ||
    detail.ai_excluded !== receipt.ai_excluded
  ) {
    void client.resetQueries({ queryKey: key, exact: true });
    return;
  }

  client.setQueryData<Collection>(key, {
    ...detail,
    read_at: receipt.read_at,
    resource_version: receipt.resource_version,
    updated_at: receipt.updated_at,
  });
}
