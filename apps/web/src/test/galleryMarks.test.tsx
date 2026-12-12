import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/errors';
import type { TagPage } from '../api/types';
import { ApiProvider } from '../context/ApiContext';
import { AuthProvider, useAuth } from '../context/AuthContext';
import { ToastProvider } from '../context/ToastContext';
import { createDocumentFromPlainText } from '../lib/document';
import { isMarked, useGalleryMarks } from '../lib/galleryMarks';
import { createTestAdapter } from '../test-adapter/mockServer';

async function setup() {
  const api = createTestAdapter();
  await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
  const other = await api.createTag({ name: '待标记' }, 'other');
  const id = crypto.randomUUID();
  await api.createCollection({
    id, document: createDocumentFromPlainText('画廊测试'), intent: '',
    upload_ids: [], project_ids: [], tag_ids: [other.id],
  }, id);
  const [item] = (await api.listCollections()).items;
  const client = new QueryClient();
  const hook = renderHook((markedOnly: boolean) => ({ ...useGalleryMarks(markedOnly), auth: useAuth() }), {
    initialProps: false,
    wrapper: ({ children }) => (
      <MemoryRouter initialEntries={['/inbox']}>
        <QueryClientProvider client={client}>
          <ApiProvider api={api}><ToastProvider><AuthProvider>{children}</AuthProvider></ToastProvider></ApiProvider>
        </QueryClientProvider>
      </MemoryRouter>
    ),
  });
  await waitFor(() => expect(hook.result.current.auth.user).not.toBeNull());
  return { ...hook, api, item, client };
}

describe('gallery marks', () => {
  it('matches the exact tag across pages and changes only its decision, once per click burst', async () => {
    const { api, item, result, rerender } = await setup();
    const mark = await api.createTag({ name: '标记' }, 'existing');
    const list = api.listTags;
    const lookup = vi.spyOn(api, 'listTags').mockImplementation(query => list({ ...query, limit: 1 }));
    const create = vi.spyOn(api, 'createTag');
    const update = vi.spyOn(api, 'updateTagDecisions');
    const read = vi.spyOn(api, 'setReadState');
    expect(isMarked(item)).toBe(false);
    rerender(true);
    await waitFor(() => expect(result.current.tagId).toBe(mark.id));
    expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ q: '标记', cursor: '1' }));
    rerender(false);
    expect(result.current.tagId).toBeUndefined();
    act(() => {
      result.current.toggle(item);
      result.current.toggle(item);
    });
    expect(await screen.findByRole('status')).toHaveTextContent('已标记');
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    const [marked] = (await api.listCollections({ tag_id: mark.id })).items;
    expect(isMarked(marked)).toBe(true);
    const detail = await api.getCollection(item.id);
    act(() => result.current.toggle(marked));
    await waitFor(() => expect(update).toHaveBeenLastCalledWith(item.id, {
      base_decision_version: detail.decision_version, operations: [{ id: mark.id, action: 'exclude' }],
    }));
    expect(await screen.findByText('已取消标记')).toBeVisible();
    const [unmarked] = (await api.listCollections()).items;
    expect(isMarked(unmarked)).toBe(false);
    expect(unmarked.tags.filter(tag => tag.decision !== 'rejected')).toEqual(item.tags);
    expect(read).not.toHaveBeenCalled();
  });

  it('distinguishes a failed lookup from an empty result and creates only on first mark', async () => {
    const { api, item, result, rerender } = await setup();
    vi.spyOn(api, 'listTags').mockRejectedValueOnce(new Error('读取失败'));
    const create = vi.spyOn(api, 'createTag');
    rerender(true);
    await waitFor(() => expect(result.current.error).toBe(true));
    act(() => result.current.retry());
    await waitFor(() => expect(result.current).toMatchObject({ error: false, loading: false, tagId: undefined }));
    expect(create).not.toHaveBeenCalled();
    act(() => result.current.toggle(item));
    await waitFor(() => expect(result.current.tagId).toBeTruthy());
    expect(create).toHaveBeenCalledWith({ name: '标记' }, expect.any(String));
    expect((await api.listCollections({ tag_id: result.current.tagId })).items[0].id).toBe(item.id);
  });

  it('reuses a concurrently created tag and never inverts an already satisfied intent', async () => {
    const { api, item, result } = await setup();
    const create = api.createTag;
    vi.spyOn(api, 'createTag').mockImplementationOnce(async (body, key) => {
      await create(body, 'concurrent');
      return create(body, key);
    });
    const update = vi.spyOn(api, 'updateTagDecisions');
    act(() => result.current.toggle(item));
    expect(await screen.findByRole('status')).toHaveTextContent('已标记');
    await waitFor(() => expect(result.current.pending).toBe(false));
    act(() => result.current.toggle(item));
    await waitFor(() => expect(screen.getAllByRole('status')).toHaveLength(2));
    expect(update).toHaveBeenCalledTimes(1);
    expect(isMarked((await api.listCollections()).items[0])).toBe(true);
  });

  it('refreshes stale detail and lists after a version conflict without replaying writes', async () => {
    const { api, item, result, client } = await setup();
    const detailKey = ['collection', item.id];
    const listKey = ['collections', 'gallery'];
    client.setQueryData(detailKey, await api.getCollection(item.id));
    client.setQueryData(listKey, await api.listCollections());
    const update = vi.spyOn(api, 'updateTagDecisions').mockRejectedValueOnce(
      new ApiError({ status: 409, code: 'decision_conflict', message: '关联已变化' }),
    );
    act(() => result.current.toggle(item));
    expect(await screen.findByRole('alert')).toHaveTextContent('关联已变化');
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(update).toHaveBeenCalledTimes(1);
    expect(client.getQueryState(detailKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(listKey)?.isInvalidated).toBe(true);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('stops a pending lookup from creating a tag or showing feedback in another account', async () => {
    const { api, item, result } = await setup();
    let finish!: (page: TagPage) => void;
    const lookup = vi.spyOn(api, 'listTags').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const create = vi.spyOn(api, 'createTag');
    const update = vi.spyOn(api, 'updateTagDecisions');
    act(() => result.current.toggle(item));
    await waitFor(() => expect(result.current.pending).toBe(true));
    expect(lookup).toHaveBeenCalledTimes(1);
    await act(() => result.current.auth.logout());
    const email = 'gallery@example.test';
    const challenge = await api.sendVerification({ email, purpose: 'register' });
    await act(async () => {
      await result.current.auth.register({
        email, password: 'Password1234!', invite_code: 'SPARK-TEST-0001',
        challenge_id: challenge.challenge_id, verification_code: api.getLastVerificationCode(email)!,
      });
    });
    expect(result.current.pending).toBe(false);
    await act(async () => finish({ items: [] }));
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
