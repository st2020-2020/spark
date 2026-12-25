import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppProviders, AppRoutes } from '../App';
import { EMPTY_DOCUMENT } from '../lib/document';
import { createTestAdapter, type TestAdapter } from '../test-adapter/mockServer';

beforeAll(() => {
  // jsdom omits Range/Document geometry APIs used by ProseMirror on click & text input.
  if (typeof Range !== 'undefined' && !Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as DOMRectList;
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  }
  if (typeof document !== 'undefined' && !document.elementFromPoint) {
    document.elementFromPoint = () => null;
  }
});

function renderWithAdapter(initialEntries: string[] = ['/inbox'], adapter: TestAdapter = createTestAdapter()) {
  return {
    adapter,
    ...render(
      <MemoryRouter initialEntries={initialEntries}>
        <AppProviders api={adapter}>
          <AppRoutes />
        </AppProviders>
      </MemoryRouter>,
    ),
  };
}

function makeImageFile(name: string, type = 'image/png', sizeBytes = 64): File {
  const bytes = new Uint8Array(Math.min(sizeBytes, 256));
  bytes[0] = 0x89;
  bytes[1] = 0x50;
  const file = new File([bytes], name, { type });
  if (sizeBytes !== bytes.byteLength) {
    Object.defineProperty(file, 'size', { value: sizeBytes });
  }
  return file;
}

async function loginAsAdmin(user: ReturnType<typeof userEvent.setup>, adapter = createTestAdapter()) {
  const rendered = renderWithAdapter(['/login'], adapter);
  await user.type(await screen.findByLabelText('邮箱'), 'admin@spark.local');
  await user.type(screen.getByLabelText('密码'), 'SparkAdmin1234!');
  await user.click(screen.getByRole('button', { name: '登录' }));
  await screen.findByRole('heading', { name: '收件箱' });
  return rendered;
}

async function waitForUploadReady(filename: string) {
  await screen.findByText(filename);
  await waitFor(() => {
    const card = screen.getByText(filename).closest('.sp-upload-card');
    expect(card).not.toBeNull();
    expect(within(card as HTMLElement).getByText(/已就绪/)).toBeInTheDocument();
  });
}

describe('v0.3-T04 multi-image upload & presentation', () => {
  it('recovers an image-only quick capture after closing and reloading, and saves without another PUT', async () => {
    const user = userEvent.setup();
    const api = createTestAdapter();
    const { user: account } = await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
    const put = vi.spyOn(api, 'uploadFileBytes');
    const get = vi.spyOn(api, 'getUpload');
    const create = vi.spyOn(api, 'createCollection');
    const mounted = renderWithAdapter(['/projects'], api);
    const open = async () => {
      await user.click((await screen.findAllByRole('button', { name: '记一条' }))[0]);
      return within(await screen.findByRole('dialog', { name: '记一条' }));
    };
    let sheet = await open();
    await user.upload(sheet.getByLabelText('选择图片文件'), makeImageFile('纸本.png'));
    await waitForUploadReady('纸本.png');
    await user.click(sheet.getByRole('button', { name: '关闭弹窗' }));
    const key = `spark:draft:v1:${account.id}:inbox`;
    const images = JSON.parse(localStorage.getItem(key)!).images;
    expect(images).toEqual([{ uploadId: expect.any(String), name: '纸本.png', size: 64 }]);
    mounted.unmount();
    renderWithAdapter(['/projects'], api);
    sheet = await open();
    await waitForUploadReady('纸本.png');
    expect(get).toHaveBeenCalledWith(images[0].uploadId);
    await user.click(sheet.getByRole('button', { name: '收下' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '记一条' })).toBeNull());
    expect(create.mock.calls[0][0].upload_ids).toEqual([images[0].uploadId]);
    expect(put).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('asks before closing an incomplete upload and keeps its filename for reselection', async () => {
    const ui = userEvent.setup();
    const api = createTestAdapter();
    await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
    vi.spyOn(api, 'uploadFileBytes').mockImplementation((_grant, _file, _progress, signal) =>
      new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    renderWithAdapter(['/projects'], api);
    const capture = (await screen.findAllByRole('button', { name: '记一条' }))[0];
    await ui.click(capture);
    await ui.upload(screen.getByLabelText('选择图片文件'), makeImageFile('未完成.png'));
    await ui.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: '记一条' })).toBeVisible();
    await ui.click(screen.getByRole('button', { name: '关闭弹窗' }));
    expect(screen.queryByRole('dialog', { name: '记一条' })).toBeNull();
    await ui.click(capture);
    await screen.findByText('上次上传未完成，请移除后重新选择图片。');
    expect(screen.getByRole('button', { name: '收下' })).toBeDisabled();
    confirm.mockRestore();
  });

  it('closes one mobile layer at a time and asks before abandoning an upload in a sheet or the inbox', async () => {
    const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android SparkAndroid/2 SparkMobile/1');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const pressBack = () => {
      const detail = { allowNavigation: null };
      fireEvent(window, new CustomEvent('spark:system-back', { detail }));
      return detail.allowNavigation;
    };
    try {
      const ui = userEvent.setup();
      const api = createTestAdapter();
      await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
      vi.spyOn(api, 'uploadFileBytes').mockImplementation((_grant, _file, _progress, signal) =>
        new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))));
      const mounted = renderWithAdapter(['/projects'], api);
      await ui.click((await screen.findAllByRole('button', { name: '记一条' }))[0]);
      const sheet = within(screen.getByRole('dialog', { name: '记一条' }));
      await ui.upload(sheet.getByLabelText('选择图片文件'), makeImageFile('草稿.png'));
      await ui.click(sheet.getByRole('button', { name: '添加项目' }));
      expect(sheet.getByRole('dialog', { name: '选择关联项目' })).toBeVisible();
      expect(pressBack()).toBe(false);
      expect(sheet.queryByRole('dialog', { name: '选择关联项目' })).toBeNull();
      expect(confirm).not.toHaveBeenCalled();
      expect(pressBack()).toBe(false);
      expect(sheet.getByText('草稿.png')).toBeVisible();
      confirm.mockReturnValue(true);
      expect(pressBack()).toBe(false);
      expect(screen.queryByRole('dialog', { name: '记一条' })).toBeNull();
      expect(pressBack()).toBe(true);
      mounted.unmount();

      renderWithAdapter(['/inbox'], api);
      await ui.upload(await screen.findByLabelText('选择图片文件'), makeImageFile('收件箱.png'));
      confirm.mockReturnValue(false);
      expect(pressBack()).toBe(false);
      confirm.mockReturnValue(true);
      expect(pressBack()).toBe(true);
      expect(confirm).toHaveBeenCalledTimes(4);
    } finally {
      confirm.mockRestore();
      agent.mockRestore();
    }
  });

  it.each(['expired', 'rejected'] as const)('retains a %s restored image until explicitly removed', async status => {
    const user = userEvent.setup();
    const api = createTestAdapter();
    const { user: account } = await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
    const uploadId = crypto.randomUUID();
    const key = `spark:draft:v1:${account.id}:inbox`;
    localStorage.setItem(key, JSON.stringify({ collectionId: crypto.randomUUID(), idempotencyKey: 'test-key',
      document: EMPTY_DOCUMENT, intent: '', originalUrl: '', manualTitle: '', projectIds: [], tagIds: [], aiExcluded: false,
      images: [{ uploadId, name: '原图.png', size: 64 }] }));
    vi.spyOn(api, 'getUpload').mockResolvedValue({ id: uploadId, status, expires_at: new Date().toISOString() });
    renderWithAdapter(['/inbox'], api);
    expect(await screen.findByText(/请移除后重新选择图片/)).toBeVisible();
    expect(screen.getByRole('button', { name: '收下' })).toBeDisabled();
    expect(JSON.parse(localStorage.getItem(key)!).images[0].uploadId).toBe(uploadId);
    await user.click(screen.getByRole('button', { name: '移除图片 原图.png' }));
    expect(screen.queryByText('原图.png')).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('validates MIME, 5 MiB limit, 9-image cap, and supports picker, paste and drop', async () => {
    const user = userEvent.setup({ applyAccept: false });
    await loginAsAdmin(user);

    const fileInput = screen.getByLabelText('选择图片文件') as HTMLInputElement;

    // Unsupported MIME type rejected
    const badFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    await user.upload(fileInput, badFile);
    expect(await screen.findByRole('alert')).toHaveTextContent(/仅支持 JPEG、PNG、GIF、WebP 图片/);

    // File > 5 MiB rejected
    const oversized = makeImageFile('huge.png', 'image/png', 5 * 1024 * 1024 + 1);
    await user.upload(fileInput, oversized);
    expect(await screen.findByRole('alert')).toHaveTextContent(/单张图片不能超过 5 MiB/);

    // Paste valid image into editor
    const editor = await screen.findByRole('textbox', { name: '收藏正文编辑器' });
    const pastedImg = makeImageFile('pasted.webp', 'image/webp', 120);
    fireEvent.paste(editor, {
      clipboardData: {
        files: [pastedImg],
        items: [{ kind: 'file', getAsFile: () => pastedImg }],
      },
    });
    await waitForUploadReady('pasted.webp');

    // The invalid first file does not take a slot. Keep eight of the nine valid additions.
    const dropped = Array.from({ length: 9 }, (_, i) =>
      makeImageFile(`drop-${i + 1}.jpg`, 'image/jpeg', 90),
    );
    fireEvent.drop(editor, {
      dataTransfer: {
        types: ['Files'],
        files: [badFile, ...dropped],
      },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(/最多 9 张图片，本次已保留前 8 张有效图片/);
    await waitForUploadReady('drop-8.jpg');
    expect(screen.queryByText('drop-9.jpg')).not.toBeInTheDocument();
    expect(screen.getByText('图片 9 / 9')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '添加图片' })).toBeDisabled();
  });

  it('shows progress, cancels in-flight upload via AbortSignal, retries failures, reorders and preserves positions', async () => {
    const user = userEvent.setup();
    const adapter = createTestAdapter();
    const origUploadBytes = adapter.uploadFileBytes.bind(adapter);

    let holdAbortSignal: AbortSignal | undefined;
    let releaseFirstUpload: (() => void) | null = null;
    const uploadSpy = vi
      .spyOn(adapter, 'uploadFileBytes')
      .mockImplementationOnce(async (_grant, _file, onProgress, signal) => {
        holdAbortSignal = signal;
        onProgress?.(35);
        await new Promise<void>((resolve, reject) => {
          releaseFirstUpload = resolve;
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true,
          });
        });
      })
      .mockImplementation((grant, file, onProgress, signal) =>
        origUploadBytes(grant, file, onProgress, signal),
      );

    await loginAsAdmin(user, adapter);
    const fileInput = screen.getByLabelText('选择图片文件');

    // Start upload that stays in flight at 35%
    await user.upload(fileInput, makeImageFile('slow.png'));
    expect(await screen.findByText('上传中 35%')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收下' })).toBeDisabled();

    // Cancel aborts AbortSignal cleanly without error state
    await user.click(screen.getByRole('button', { name: '取消上传 slow.png' }));
    expect(holdAbortSignal?.aborted).toBe(true);
    expect(screen.queryByText('slow.png')).not.toBeInTheDocument();
    expect(releaseFirstUpload).toBeTypeOf('function');

    uploadSpy.mockRestore();

    // Next upload fails on object storage PUT once, then succeeds on retry
    const grants = vi.spyOn(adapter, 'createUpload');
    adapter.setMockUploadBehavior({ failPutRemaining: 1 });
    await user.upload(fileInput, makeImageFile('first.png'));
    await screen.findByText(/图片上传到对象存储失败/);
    expect(screen.getByRole('button', { name: '收下' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: '重试上传 first.png' }));
    await waitForUploadReady('first.png');
    expect(grants).toHaveBeenCalledTimes(2);
    expect(grants.mock.calls[1][1]).toBe(grants.mock.calls[0][1]);
    const [firstGrant, retryGrant] = await Promise.all(grants.mock.results.map((r) => r.value));
    expect(retryGrant.id).toBe(firstGrant.id);

    // Add second image and move it before first.png
    await user.upload(fileInput, makeImageFile('second.png'));
    await waitForUploadReady('second.png');

    await user.click(screen.getByRole('button', { name: '前移待保存图片 second.png' }));
    await user.click(screen.getByRole('button', { name: '收下' }));

    // Inbox card renders cover thumbnail directly without redundant top kind icon
    expect(await screen.findByText('共 2 张')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: '含图片' })).not.toBeInTheDocument();

    // Open detail page and verify attachment positions were persisted in [second.png, first.png] order
    const openLinks = screen.getAllByRole('link', { name: /查看详情：/ });
    await user.click(openLinks[0]);

    const imgs = await screen.findAllByRole('img', { name: /\.png$/ });
    expect(imgs.map((img) => img.getAttribute('alt'))).toEqual(['second.png', 'first.png']);
  });

  it('handles unconfigured upload service without losing text draft', async () => {
    const user = userEvent.setup();
    const { adapter } = await loginAsAdmin(user);

    const editor = await screen.findByRole('textbox', { name: '收藏正文编辑器' });
    await user.click(editor);
    await user.type(editor, '这条文字需要在上传失败时继续保留');

    adapter.setMockUploadBehavior({ unconfigured: true });
    const fileInput = screen.getByLabelText('选择图片文件');
    await user.upload(fileInput, makeImageFile('blocked.png'));

    expect(await screen.findByText(/尚未配置或暂无法使用图片上传服务/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收下' })).toBeDisabled();

    // Remove failed upload -> text collection saves normally
    await user.click(screen.getByRole('button', { name: '移除图片 blocked.png' }));
    const saveBtn = screen.getByRole('button', { name: '收下' });
    expect(saveBtn).toBeEnabled();
    await user.click(saveBtn);

    expect(await screen.findByText('这条文字需要在上传失败时继续保留')).toBeInTheDocument();
  });

  it('supports detail edit (keep/reorder/remove/add), lightbox zoom, expired download refresh, and triage gallery', async () => {
    const user = userEvent.setup();
    const { adapter } = await loginAsAdmin(user);

    const fileInput = screen.getByLabelText('选择图片文件');
    await user.upload(fileInput, [makeImageFile('alpha.png'), makeImageFile('beta.png')]);
    await waitForUploadReady('alpha.png');
    await waitForUploadReady('beta.png');

    await user.click(screen.getByRole('button', { name: '收下' }));
    await screen.findByText('共 2 张');

    // Visit Unclassified -> TriagePage and check compact attachment gallery renders inside front card
    await user.click(
      within(screen.getByRole('complementary', { name: '主导航' })).getByRole('link', {
        name: /待归类/,
      }),
    );
    await user.click(await screen.findByRole('link', { name: /开始整理/ }));
    expect(await screen.findByLabelText('图片附件，共 2 张')).toBeInTheDocument();

    // Open detail page from triage card
    await user.click(screen.getByRole('link', { name: /查看详情/ }));
    await screen.findByRole('heading', { name: /图片附件 \(2\)/ });

    // Open Lightbox on alpha.png, navigate to beta.png, close with Escape
    await user.click(await screen.findByRole('button', { name: '放大查看图片 alpha.png' }));
    const dialog = await screen.findByRole('dialog', { name: '图片预览 alpha.png' });
    expect(within(dialog).getByText(/1 \/ 2/)).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: /在新标签打开原图/ })).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: '下一张图片' }));
    expect(await screen.findByRole('dialog', { name: '图片预览 beta.png' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    // Simulate expired short-lived download URL -> image error recovers via getDownload refetch
    adapter.setMockUploadBehavior({ expireDownloadOnce: true });
    const downloadSpy = vi.spyOn(adapter, 'getDownload');
    const detailImg = screen.getByRole('img', { name: 'alpha.png' });
    fireEvent.error(detailImg);
    await waitFor(() => {
      expect(downloadSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    });
    downloadSpy.mockRestore();

    // Enter edit mode: reorder beta before alpha, remove alpha, add gamma.png
    await user.click(screen.getByRole('button', { name: '编辑' }));
    await user.click(screen.getByRole('button', { name: '前移已有图片 beta.png' }));
    await user.click(screen.getByRole('button', { name: '移除已有图片 alpha.png' }));

    const editFileInput = screen.getByLabelText('选择新增图片');
    await user.upload(editFileInput, makeImageFile('gamma.png'));
    await waitForUploadReady('gamma.png');

    await user.click(screen.getByRole('button', { name: '保存修改' }));
    await screen.findByRole('heading', { name: /图片附件 \(2\)/ });

    const finalImgs = await screen.findAllByRole('img', { name: /\.png$/ });
    expect(finalImgs.map((img) => img.getAttribute('alt'))).toEqual(['beta.png', 'gamma.png']);
  }, 15000);

  it('resolves competing image orders from the displayed cloud list and rechecks a ready addition after reload', async () => {
    const ui = userEvent.setup();
    const { adapter, unmount } = await loginAsAdmin(ui);
    const create = vi.spyOn(adapter, 'createCollection');
    await ui.upload(screen.getByLabelText('选择图片文件'), ['甲.png', '乙.png', '丙.png'].map(name => makeImageFile(name)));
    await waitForUploadReady('丙.png');
    await ui.click(screen.getByRole('button', { name: '收下' }));
    await screen.findByText('共 3 张');
    const note = await create.mock.results[0].value;
    const [first, second] = note.attachments;
    await ui.click(screen.getByRole('link', { name: /查看详情/ }));
    await ui.click(await screen.findByRole('button', { name: '编辑' }));
    await ui.click(screen.getByRole('button', { name: '前移已有图片 乙.png' }));
    const put = vi.spyOn(adapter, 'uploadFileBytes');
    await ui.upload(screen.getByLabelText('选择新增图片'), makeImageFile('丁.png'));
    await waitForUploadReady('丁.png');
    await adapter.updateCollection(note.id, { base_content_version: 1, attachment_ids: [first.id, second.id] });
    await ui.click(screen.getByRole('button', { name: '保存修改' }));
    expect(await screen.findByRole('button', { name: /按以上选择保存（云端 v2/ })).toBeDisabled();
    expect(screen.getByRole('region', { name: '本地已有图片和顺序' })).toHaveTextContent('乙.png甲.png丙.png');
    unmount();

    const verify = vi.spyOn(adapter, 'getUpload');
    renderWithAdapter(['/collections/' + note.id], adapter);
    await ui.click(await screen.findByRole('button', { name: '编辑' }));
    await waitFor(() => expect(verify).toHaveBeenCalled());
    await ui.click(await screen.findByRole('button', { name: '按云端图片重新选择顺序和移除项' }));
    expect(screen.queryByRole('button', { name: '移除已有图片 丙.png' })).toBeNull();
    await ui.click(screen.getByRole('button', { name: '前移已有图片 乙.png' }));
    const write = vi.spyOn(adapter, 'updateCollection');
    await ui.click(screen.getByRole('button', { name: /按以上选择保存（云端 v2/ }));
    await screen.findByRole('button', { name: '编辑' });
    expect(write.mock.calls[0][1]).toEqual({ base_content_version: 2, attachment_ids: [second.id, first.id],
      upload_ids: [verify.mock.calls[0][0]] });
    expect((await adapter.getCollection(note.id)).attachments.map(a => a.filename)).toEqual(['乙.png', '甲.png', '丁.png']);
    expect(put).toHaveBeenCalledTimes(1);
  }, 15000);

  it('keeps the cloud image when an edit succeeded but its reply was lost', async () => {
    const ui = userEvent.setup();
    const api = createTestAdapter();
    await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
    const note = await api.createCollection({ id: crypto.randomUUID(), document: EMPTY_DOCUMENT,
      original_url: 'https://example.test/sketch', intent: '', upload_ids: [], project_ids: [], tag_ids: [] }, 'seed');
    const save = api.updateCollection.bind(api);
    const write = vi.spyOn(api, 'updateCollection').mockImplementationOnce(async (id, patch) => {
      await save(id, patch);
      throw new TypeError('NetworkError');
    });
    const put = vi.spyOn(api, 'uploadFileBytes');
    renderWithAdapter(['/collections/' + note.id], api);
    await ui.click(await screen.findByRole('button', { name: '编辑' }));
    await ui.upload(screen.getByLabelText('选择新增图片'), makeImageFile('草图.png'));
    await waitForUploadReady('草图.png');
    await ui.click(screen.getByRole('button', { name: '保存修改' }));
    await screen.findByText('图片已保存');
    await screen.findByRole('button', { name: '编辑' });
    expect(write).toHaveBeenCalledTimes(1);
    expect((await api.getCollection(note.id)).attachments.map(a => a.filename)).toEqual(['草图.png']);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('reads the latest detail before retrying an unacknowledged image write after the read also failed', async () => {
    const ui = userEvent.setup();
    const api = createTestAdapter();
    await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
    const note = await api.createCollection({ id: crypto.randomUUID(), document: EMPTY_DOCUMENT,
      original_url: 'https://example.test/lost', intent: '', upload_ids: [], project_ids: [], tag_ids: [] }, 'seed');
    const save = api.updateCollection.bind(api);
    const get = vi.spyOn(api, 'getCollection');
    const write = vi.spyOn(api, 'updateCollection').mockImplementationOnce(async (id, patch) => {
      await save(id, patch);
      get.mockRejectedValueOnce(new TypeError('Offline'));
      throw new TypeError('NetworkError');
    });
    const put = vi.spyOn(api, 'uploadFileBytes');
    renderWithAdapter(['/collections/' + note.id], api);
    await ui.click(await screen.findByRole('button', { name: '编辑' }));
    await ui.upload(screen.getByLabelText('选择新增图片'), makeImageFile('往返.png'));
    await waitForUploadReady('往返.png');
    await ui.click(screen.getByRole('button', { name: '保存修改' }));
    await screen.findByText(/暂时无法核对云端版本/);
    await ui.click(screen.getByRole('button', { name: '保存修改' }));
    await screen.findByText('图片已保存');
    expect(write).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
    expect((await api.getCollection(note.id)).content_version).toBe(2);
  });

  it('recovers a mixed same-name draft after reload while keeping independent text and attachment order', async () => {
    const ui = userEvent.setup();
    const api = createTestAdapter();
    const { user } = await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
    const note = await api.createCollection({ id: crypto.randomUUID(), document: EMPTY_DOCUMENT,
      original_url: 'https://example.test/mixed', intent: '原用途', upload_ids: [], project_ids: [], tag_ids: [] }, 'seed');
    const path = '/collections/' + note.id;
    const { unmount } = renderWithAdapter([path], api);
    await ui.click(await screen.findByRole('button', { name: '编辑' }));
    fireEvent.change(screen.getByLabelText('用途说明'), { target: { value: '本地用途' } });
    const put = vi.spyOn(api, 'uploadFileBytes');
    await ui.upload(screen.getByLabelText('选择新增图片'), [makeImageFile('同名.png'), makeImageFile('同名.png')]);
    await waitFor(() => expect(screen.getAllByText(/已就绪/)).toHaveLength(2));
    const key = 'spark:draft:v1:' + user.id + ':edit:' + note.id;
    const [first, second] = JSON.parse(localStorage.getItem(key)!).images.map((item: {uploadId: string}) => item.uploadId);
    unmount();
    const saved = await api.updateCollection(note.id, { base_content_version: 1, intent: '云端用途', upload_ids: [second] });
    const write = vi.spyOn(api, 'updateCollection');
    renderWithAdapter([path], api);
    await ui.click(await screen.findByRole('button', { name: '编辑' }));
    await screen.findByText('图片已保存：同名.png');
    expect(within(screen.getByRole('region', { name: '本地新增图片' })).getAllByRole('listitem')).toHaveLength(1);
    const confirm = screen.getByRole('button', { name: /按以上选择保存（云端 v2/ });
    expect(confirm).toBeDisabled();
    await ui.click(screen.getByRole('radio', { name: '保留云端用途' }));
    await ui.click(confirm);
    await screen.findByRole('button', { name: '编辑' });
    expect(write.mock.calls[0][1]).toEqual({ base_content_version: 2, upload_ids: [first] });
    const final = await api.getCollection(note.id);
    expect(final.intent).toBe('云端用途');
    expect(final.attachments.map(a => a.upload_id)).toEqual([second, first]);
    expect(final.attachments[0].id).toBe(saved.attachments[0].id);
    expect(put).toHaveBeenCalledTimes(2);
  });

  it.each(['missing identity', 'another note', 'removed'])('keeps an attached upload unconfirmed on conflict: %s', async mode => {
    const ui = userEvent.setup();
    const api = createTestAdapter();
    const { user } = await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
    const noteInput = { document: EMPTY_DOCUMENT, original_url: 'https://example.test/photo', intent: '',
      upload_ids: [], project_ids: [], tag_ids: [] };
    const note = await api.createCollection({ ...noteInput, id: crypto.randomUUID() }, 'note');
    const other = await api.createCollection({ ...noteInput, id: crypto.randomUUID() }, 'other');
    renderWithAdapter(['/collections/' + note.id], api);
    await ui.click(await screen.findByRole('button', { name: '编辑' }));
    await ui.upload(screen.getByLabelText('选择新增图片'), makeImageFile('同名.png'));
    await waitForUploadReady('同名.png');
    const [image] = JSON.parse(localStorage.getItem('spark:draft:v1:' + user.id + ':edit:' + note.id)!).images;
    await api.updateCollection(mode === 'another note' ? other.id : note.id, { base_content_version: 1, upload_ids: [image.uploadId] });
    if (mode === 'removed') await api.updateCollection(note.id, { base_content_version: 2, attachment_ids: [] });
    if (mode === 'another note') await api.updateCollection(note.id, { base_content_version: 1, intent: '云端用途' });
    if (mode === 'missing identity') {
      const get = api.getCollection.bind(api);
      vi.spyOn(api, 'getCollection').mockImplementation(async id => {
        const result = await get(id);
        return { ...result, attachments: result.attachments.map(({ upload_id: _, ...a }) => a) };
      });
    }
    await ui.click(screen.getByRole('button', { name: '保存修改' }));
    await screen.findByText(/这张图片已经绑定/);
    expect(screen.queryByText(/图片已保存/)).toBeNull();
    expect(screen.getByRole('button', { name: /按以上选择保存/ })).toBeDisabled();
    expect(screen.getByRole('radio', { name: '舍弃新增图片' })).toBeVisible();
    expect((await api.getCollection(note.id)).attachments).toHaveLength(mode === 'missing identity' ? 1 : 0);
  });

  it('isolates pending uploads and upload/attachment ownership across accounts', async () => {
    const user = userEvent.setup();
    const { adapter } = await loginAsAdmin(user);

    // Admin creates a ready upload and holds one raw upload ID
    const fileInput = screen.getByLabelText('选择图片文件');
    await user.upload(fileInput, makeImageFile('admin-only.png'));
    await waitForUploadReady('admin-only.png');

    const adminGrant = await adapter.createUpload(
      { filename: 'secret.png', size_bytes: 64, mime_type: 'image/png' },
      '00000000-0000-4000-8000-000000000901',
    );
    await adapter.uploadFileBytes(adminGrant, makeImageFile('secret.png'));
    await adapter.completeUpload(adminGrant.id);

    const adminSavedGrant = await adapter.createUpload(
      { filename: 'owned-att.png', size_bytes: 64, mime_type: 'image/png' },
      '00000000-0000-4000-8000-000000000904',
    );
    await adapter.uploadFileBytes(adminSavedGrant, makeImageFile('owned-att.png'));
    await adapter.completeUpload(adminSavedGrant.id);
    const adminCollection = await adapter.createCollection(
      {
        id: '00000000-0000-4000-8000-000000000905',
        document: EMPTY_DOCUMENT,
        intent: '',
        upload_ids: [adminSavedGrant.id],
        project_ids: [],
        tag_ids: [],
      },
      '00000000-0000-4000-8000-000000000906',
    );
    const adminAttachmentId = adminCollection.attachments[0].id;

    // Logout admin and register a second user
    await user.click(
      within(screen.getByRole('complementary', { name: '主导航' })).getByRole('button', {
        name: '账号菜单',
      }),
    );
    await user.click(screen.getByRole('menuitem', { name: '退出登录' }));
    await user.click(await screen.findByRole('link', { name: '使用邀请码注册' }));

    await user.type(screen.getByLabelText('邮箱'), 'bob@example.com');
    await user.click(screen.getByRole('button', { name: '发送验证码' }));
    await screen.findByText(/测试适配器模拟验证码/);
    const code = adapter.getLastVerificationCode('bob@example.com')!;
    await user.type(screen.getByLabelText('6 位邮箱验证码'), code);
    await user.type(screen.getByLabelText('邀请码'), 'SPARK-TEST-0002');
    await user.type(screen.getByLabelText('设置密码（12 至 128 位）'), 'BobPassword123!');
    await user.click(screen.getByRole('button', { name: '验证并注册' }));
    await screen.findByRole('heading', { name: '收件箱' });

    // Previous user's pending upload tray must be empty after switching accounts
    expect(screen.queryByText('admin-only.png')).not.toBeInTheDocument();

    // User B cannot attach User A's uploadId or download User A's attachment
    await expect(
      adapter.createCollection(
        {
          id: '00000000-0000-4000-8000-000000000902',
          document: EMPTY_DOCUMENT,
          intent: '',
          upload_ids: [adminGrant.id],
          project_ids: [],
          tag_ids: [],
        },
        '00000000-0000-4000-8000-000000000903',
      ),
    ).rejects.toThrow(/附件尚未上传确认完成/);
    await expect(adapter.getDownload(adminAttachmentId)).rejects.toThrow(/附件不存在/);
  });

  it('polls verifying uploads until ready/rejected and sanitizes filenames for POST /uploads', async () => {
    const user = userEvent.setup();
    const { adapter } = await loginAsAdmin(user);
    const createUploadSpy = vi.spyOn(adapter, 'createUpload');

    // Async verification path (complete -> 202 verifying -> poll getUpload -> ready)
    adapter.setMockUploadBehavior({ completeStatus: 'verifying_then_ready' });
    const fileInput = screen.getByLabelText('选择图片文件');
    await user.upload(fileInput, makeImageFile('folder/async-ok.png'));

    expect(await screen.findByText('校验中…')).toBeInTheDocument();
    await waitForUploadReady('folder/async-ok.png');
    expect(createUploadSpy).toHaveBeenCalledWith(
      expect.objectContaining({ filename: 'folder_async-ok.png' }),
      expect.any(String),
    );
    createUploadSpy.mockRestore();

    // Async verification rejection path (verifying -> rejected with T03 error_code)
    adapter.setMockUploadBehavior({ completeStatus: 'verifying_then_rejected' });
    await user.upload(fileInput, makeImageFile('corrupt.png'));
    expect(await screen.findByText(/图片文件内容损坏或与扩展名格式不匹配/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收下' })).toBeDisabled();
  });
});

describe('pictures dropped beside the editor', () => {
  const drop = (target: Element, name: string) => {
    const dataTransfer = { types: ['Files'], files: [makeImageFile(name)], items: [], dropEffect: 'none' };
    // Both return false once the page has claimed the event from the browser.
    return [fireEvent.dragOver(target, { dataTransfer }), fireEvent.drop(target, { dataTransfer })];
  };

  it('go into the open editor instead of replacing the page', async () => {
    const user = userEvent.setup();
    await loginAsAdmin(user);
    expect(drop(screen.getByRole('complementary', { name: '主导航' }), 'beside.png')).toEqual([false, false]);
    const composer = screen.getByRole('region', { name: '快速收集' });
    expect(await within(composer).findByText('beside.png')).toBeInTheDocument();
  });

  it('open the capture sheet where no editor is open, and stay out of other dialogs', async () => {
    const user = userEvent.setup();
    await loginAsAdmin(user);
    await user.click(screen.getByRole('link', { name: '全部收藏' }));
    await screen.findByRole('heading', { name: '全部收藏' });

    await user.click(screen.getByRole('button', { name: '搜索或跳转' }));
    const palette = await screen.findByRole('dialog', { name: '命令面板' });
    expect(drop(palette, 'ignored.png')).toEqual([false, false]);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    drop(screen.getByRole('main'), 'kept.png');
    const sheet = await screen.findByRole('dialog', { name: '记一条' });
    expect(await within(sheet).findByText('kept.png')).toBeInTheDocument();
    expect(screen.queryByText('ignored.png')).toBeNull();
  });

  it('blocks files while the sidebar customization dialog covers the inbox', async () => {
    const user = userEvent.setup();
    const adapter = createTestAdapter();
    await adapter.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
    await adapter.createProject({ name: '图册', description: '', focus_points: [] }, 'create-album');
    renderWithAdapter(['/inbox'], adapter);
    const create = vi.spyOn(adapter, 'createUpload');
    await user.click(await screen.findByRole('button', { name: '自定义常用项目' }));
    const dialog = await screen.findByRole('dialog', { name: '自定义常用项目' });
    expect(drop(dialog, 'private.png')).toEqual([false, false]);
    await user.keyboard('{Escape}');
    expect(create).not.toHaveBeenCalled();
    expect(screen.queryByText('private.png')).toBeNull();
  });

  it('leave dragged text to the browser', async () => {
    const user = userEvent.setup();
    await loginAsAdmin(user);
    const dataTransfer = { types: ['text/plain'], files: [], items: [] };
    expect(fireEvent.dragOver(screen.getByRole('main'), { dataTransfer })).toBe(true);
    expect(fireEvent.drop(screen.getByRole('main'), { dataTransfer })).toBe(true);
  });
});
