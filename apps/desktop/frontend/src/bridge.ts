export type Session = {
  connected: boolean;
  account_id?: string;
  account_label?: string;
  expires_at?: string;
  expired?: boolean;
  can_edit?: boolean;
};
export type Phase =
  | 'local_saved'
  | 'syncing'
  | 'synced'
  | 'needs_review'
  | 'auth_paused';
export const phase: Record<Phase, string> = {
  local_saved: '本机已收下 · 待同步',
  syncing: '同步中',
  synced: '已同步',
  needs_review: '需人工核对',
  auth_paused: '会话失效 · 已暂停',
};
export type EditPhase =
  | 'pending'
  | 'syncing'
  | 'conflict'
  | 'deleted_conflict'
  | 'auth_paused'
  | 'scope_required'
  | 'unsupported'
  | 'needs_review';
export const editPhase: Record<EditPhase, string> = {
  pending: '本机改稿 · 待同步',
  syncing: '正在同步改稿',
  conflict: '云端有新版本 · 待处理冲突',
  deleted_conflict: '云端已删除 · 本机改稿已保留',
  auth_paused: '会话失效 · 改稿已暂停',
  scope_required: '需重新登录以启用编辑',
  unsupported: '当前服务端未开放桌面编辑',
  needs_review: '改稿需人工核对',
};
export type State = {
  session: Session;
  counts: Partial<Record<Phase, number>>;
  edit_counts?: Partial<Record<EditPhase, number>>;
  draft_count?: number;
  origin: string;
  palette: string;
  mode: string;
  hide_dock: boolean;
  capture_key: string;
  screenshot_key: string;
};
export type Choice = {
  id: string;
  name: string;
  path?: string;
  state?: string;
  updated_at?: string;
  collection_count: number;
};
export type FileImage = { filename: string; data_b64: string; mime: string };
export type Outbox = {
  id: string;
  raw_text: string;
  intent?: string;
  original_url?: string;
  manual_title?: string;
  ai_excluded?: boolean;
  last_error_message?: string;
  state: Phase;
  created_at: string;
  attachments?: { id: string; filename: string }[];
  project_ids: string[];
  tag_ids: string[];
};
export type Hit = {
  id: string;
  display_title: string;
  snippet: string;
  original_url?: string;
  created_at: string;
  sync_state: Phase;
  primary_type?: string;
  projects?: Summary['projects'];
};
export type Summary = {
  primary_type?: string;
  content_types?: string[];
  attachment_count?: number;
  id: string;
  display_title: string;
  excerpt?: string;
  created_at: string;
  original_url?: string;
  cover_attachment_id?: string;
  projects?: { project_id: string; name: string; decision: string }[];
  tags?: { tag_id: string; path: string; decision: string }[];
};
export type CollectionDetail = Summary & {
  manual_title?: string;
  plain_text?: string;
  document?: { content: DocNode };
  intent?: string;
  content_version?: number;
  resource_version?: number;
  deleted_at?: string;
  attachments?: { id: string; filename: string }[];
  organization?: { summary?: string; status: string };
  image_notes?: { text: string }[];
};
export type PendingEdit = {
  origin?: string;
  account_id: string;
  collection_id: string;
  base_content_version: number;
  base_resource_version?: number;
  base_manual_title: string;
  base_intent: string;
  base_plain_text: string;
  has_manual_title: boolean;
  manual_title: string;
  has_intent: boolean;
  intent: string;
  has_document: boolean;
  plain_text: string;
  state: EditPhase;
  ever_sent: boolean;
  attempt_count: number;
  last_error_code?: string;
  last_error_message?: string;
  cloud_snapshot?: CollectionDetail;
  cloud_plain_editable?: boolean;
  created_at: string;
  updated_at: string;
};
export type EditDraft = {
  origin?: string;
  account_id: string;
  collection_id: string;
  base_content_version: number;
  base_resource_version?: number;
  base_manual_title: string;
  base_intent: string;
  base_plain_text: string;
  base_original_url?: string;
  base_has_attachments?: boolean;
  base_plain_editable: boolean;
  manual_title: string;
  intent: string;
  plain_text: string;
  draft_session_id: string;
  draft_seq: number;
  created_at: string;
  updated_at: string;
};
export type Detail = {
  item?: Outbox;
  offline?: boolean;
  collection?: CollectionDetail;
  pending_edit?: PendingEdit;
  edit_draft?: EditDraft;
  has_full_detail?: boolean;
  plain_editable?: boolean;
  deleted?: boolean;
};
export type DocNode = {
  type: string;
  text?: string;
  attrs?: { level?: number; start?: number };
  marks?: { type: string; attrs?: { href?: string } }[];
  content?: DocNode[];
};
export function plain(n?: DocNode): string {
  if (!n) return '';
  if (n.type === 'hardBreak') return '\n';
  return (
    n.text ??
    n.content
      ?.map(plain)
      .join(
        ['doc', 'bulletList', 'orderedList', 'listItem'].includes(n.type)
          ? '\n'
          : '',
      ) ??
    ''
  );
}
export function collectionPlainText(c?: CollectionDetail): string {
  if (!c) return '';
  if (c.document?.content) return plain(c.document.content);
  return c.plain_text || '';
}
export function detailText(d: Detail) {
  return {
    body: d.item?.raw_text || collectionPlainText(d.collection),
    url: d.item?.original_url || d.collection?.original_url || '',
  };
}
export function pendingEditTitle(edit: PendingEdit): string {
  if (edit.has_manual_title && edit.manual_title.trim()) {
    return edit.manual_title.trim();
  }
  if (edit.base_manual_title.trim()) {
    return edit.base_manual_title.trim();
  }
  const text = (
    edit.has_document ? edit.plain_text : edit.base_plain_text
  ).trim();
  if (text) return text.split('\n')[0];
  return '待同步改稿';
}
export function pendingEditDraftText(edit: PendingEdit): string {
  const parts: string[] = [];
  if (edit.has_manual_title) {
    parts.push(`标题：${edit.manual_title || '（已清空）'}`);
  }
  if (edit.has_intent) {
    parts.push(`用途：${edit.intent || '（已清空）'}`);
  }
  if (edit.has_document) {
    parts.push(edit.plain_text);
  }
  if (parts.length === 0) {
    if (edit.base_manual_title) parts.push(`标题：${edit.base_manual_title}`);
    if (edit.base_intent) parts.push(`用途：${edit.base_intent}`);
    if (edit.base_plain_text) parts.push(edit.base_plain_text);
  }
  return parts.join('\n\n');
}
export function editDraftTitle(draft: EditDraft): string {
  if (draft.manual_title.trim()) return draft.manual_title.trim();
  if (draft.base_manual_title.trim()) return draft.base_manual_title.trim();
  const text = (
    draft.base_plain_editable ? draft.plain_text : draft.base_plain_text
  ).trim();
  if (text) return text.split('\n')[0];
  return '未提交草稿';
}
export function editDraftChangedFields(draft: EditDraft) {
  const hasTitle = draft.manual_title !== draft.base_manual_title;
  const hasIntent = draft.intent !== draft.base_intent;
  const hasBody =
    draft.base_plain_editable && draft.plain_text !== draft.base_plain_text;
  return { hasTitle, hasIntent, hasBody };
}
export function editDraftCopyText(draft: EditDraft): string {
  const { hasTitle, hasIntent, hasBody } = editDraftChangedFields(draft);
  const parts: string[] = [];
  if (hasTitle) {
    parts.push(`标题：${draft.manual_title || '（已清空）'}`);
  }
  if (hasIntent) {
    parts.push(`用途：${draft.intent || '（已清空）'}`);
  }
  if (hasBody) {
    parts.push(draft.plain_text);
  }
  if (parts.length === 0) {
    if (draft.manual_title) parts.push(`标题：${draft.manual_title}`);
    if (draft.intent) parts.push(`用途：${draft.intent}`);
    if (draft.base_plain_editable && draft.plain_text) {
      parts.push(draft.plain_text);
    }
  }
  return parts.join('\n\n');
}
export type DraftFlushHandler = () => Promise<boolean>;
const draftFlushHandlers = new Set<DraftFlushHandler>();
let draftFlushListenerBound = false;

export function registerDraftFlushHandler(fn: DraftFlushHandler): () => void {
  ensureDraftFlushListener();
  draftFlushHandlers.add(fn);
  return () => {
    draftFlushHandlers.delete(fn);
  };
}

// Navigation and native close share the same persistence barrier. An ordinary
// navigation without an editor must preserve the initiating event's focus.
export function flushLocalDrafts(): true | Promise<boolean> {
  if (!draftFlushHandlers.size) return true;
  return Promise.allSettled(
    [...draftFlushHandlers].map(async (flush) => flush()),
  ).then((results) =>
    results.every((r) => r.status === 'fulfilled' && r.value === true),
  );
}

export function ensureDraftFlushListener() {
  if (draftFlushListenerBound || typeof window === 'undefined') return;
  draftFlushListenerBound = true;
  window.addEventListener('spark-flush-drafts', async (event: Event) => {
    const token =
      (event as CustomEvent<{ token?: string }>).detail?.token ?? '';
    if (!token) return;
    const saved = await flushLocalDrafts();
    const action = saved ? 'flush-done' : 'flush-failed';
    try {
      await fetch(
        '/local/window/' + action + '?token=' + encodeURIComponent(token),
        {
          method: 'POST',
          keepalive: true,
          headers: { 'X-Spark-Desktop': '1' },
        },
      );
    } catch {
      // Without a receipt the native window stays open for recovery.
    }
  });
}

ensureDraftFlushListener();

export type Request = <T>(
  path: string,
  method?: string,
  body?: unknown,
  signal?: AbortSignal,
) => Promise<T>;
export function bridge(account = ''): Request {
  return async <T>(
    path: string,
    method = 'GET',
    body?: unknown,
    signal?: AbortSignal,
  ) => {
    const response = await fetch('/local/' + path, {
      method,
      signal,
      cache: 'no-store',
      headers: {
        'X-Spark-Desktop': '1',
        'X-Spark-Account': account,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.message || '连接暂不可用，请稍后重试。');
    }
    return (response.status === 204 ? undefined : await response.json()) as T;
  };
}
export const message = (e: unknown) =>
  e instanceof Error ? e.message : '操作未完成，请重试。';
export function detectURL(text: string) {
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'，。；！？]+/gi)) {
    try {
      const raw = m[0].replace(/[).,;!?]+$/, '');
      const u = new URL(raw);
      if (!u.username && !u.password) return raw;
    } catch {
      /* continue scanning */
    }
  }
  return '';
}
const macKeys: Record<string, string> = {
  Control: '⌃',
  Option: '⌥',
  Command: '⌘',
  Shift: '⇧',
  Space: '␣',
};
export function formatShortcut(keys: string) {
  return keys
    .split('+')
    .map((key) => macKeys[key] ?? key)
    .join('');
}

export function active(d: string) {
  return ['manual', 'confirmed', 'auto'].includes(d);
}
export function fileImage(file: File): Promise<FileImage> {
  if (
    file.size > 5 * 1024 * 1024 ||
    !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)
  )
    return Promise.reject(
      new Error('请选择 5 MiB 以内的 PNG、JPEG、GIF 或 WebP 图片。'),
    );
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () =>
      resolve({
        filename: file.name || '剪贴板.png',
        mime: file.type,
        data_b64: String(r.result).split(',')[1],
      });
    r.onerror = () => reject(new Error('图片读取失败，请重新选择。'));
    r.readAsDataURL(file);
  });
}
