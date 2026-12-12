import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  Copy,
  FilePlus2,
  KeyRound,
  Pencil,
  RotateCw,
  Trash2,
} from 'lucide-react';
import {
  collectionPlainText,
  editDraftChangedFields,
  editDraftCopyText,
  editPhase,
  message,
  pendingEditDraftText,
  registerDraftFlushHandler,
  type CollectionDetail,
  type EditDraft,
  type PendingEdit,
  type Request,
  type State,
} from './bridge';
import { Login, Notice } from './shared';

function newDraftSessionID(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  return (
    'ds-' +
    Date.now().toString(36) +
    '-' +
    Math.random().toString(36).slice(2, 10)
  );
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function emptyLabel(value: string, emptyText = '（空）'): string {
  return value ? value : emptyText;
}

function CopyDraftButton({
  req,
  text,
  onError,
}: {
  req: Request;
  text: string;
  onError: (msg: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const ctrl = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      ctrl.current?.abort();
      clearTimeout(timer.current);
    },
    [],
  );
  async function copy() {
    ctrl.current?.abort();
    const next = new AbortController();
    ctrl.current = next;
    try {
      await req('clipboard/copy', 'POST', { text }, next.signal);
      if (next.signal.aborted) return;
      onError('');
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1600);
    } catch (e) {
      if (!next.signal.aborted) onError(message(e));
    }
  }
  const Icon = copied ? Check : Copy;
  return (
    <button type="button" onClick={copy}>
      <Icon />
      <span aria-live="polite">{copied ? '已复制改稿' : '复制本机改稿'}</span>
    </button>
  );
}

export function NoteEditor({
  req,
  id,
  collection,
  pendingEdit,
  editDraft,
  plainEditable,
  onSaved,
  onCancel,
  onDiscardDraft,
  onDraftChanged,
}: {
  req: Request;
  id: string;
  collection: CollectionDetail;
  pendingEdit?: PendingEdit;
  editDraft?: EditDraft;
  plainEditable: boolean;
  onSaved: () => void;
  onCancel: () => void;
  onDiscardDraft?: () => void;
  onDraftChanged?: () => void;
}) {
  const draftSessionID = useRef<string>(newDraftSessionID());
  const draftSeq = useRef(0);
  const autosaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const autosaveCtrl = useRef<AbortController | null>(null);
  const closedByAction = useRef(false);
  const touched = useRef(false);

  const [frozenBase] = useState(() => ({
    content_version:
      editDraft?.base_content_version ??
      pendingEdit?.base_content_version ??
      collection.content_version ??
      0,
    resource_version:
      editDraft?.base_resource_version ??
      pendingEdit?.base_resource_version ??
      collection.resource_version ??
      0,
    manual_title: editDraft
      ? editDraft.base_manual_title
      : pendingEdit
        ? pendingEdit.base_manual_title
        : (collection.manual_title ?? ''),
    intent: editDraft
      ? editDraft.base_intent
      : pendingEdit
        ? pendingEdit.base_intent
        : (collection.intent ?? ''),
    plain_text: editDraft
      ? editDraft.base_plain_text
      : pendingEdit
        ? pendingEdit.base_plain_text
        : collectionPlainText(collection),
    original_url: editDraft?.base_original_url ?? collection.original_url ?? '',
    has_attachments:
      editDraft?.base_has_attachments ??
      (collection.attachments?.length ?? 0) > 0,
    plain_editable: editDraft ? editDraft.base_plain_editable : plainEditable,
  }));

  const [cleanValues] = useState(() => ({
    title: pendingEdit?.has_manual_title
      ? pendingEdit.manual_title
      : frozenBase.manual_title,
    intent: pendingEdit?.has_intent ? pendingEdit.intent : frozenBase.intent,
    body: pendingEdit?.has_document
      ? pendingEdit.plain_text
      : frozenBase.plain_text,
  }));

  const [title, setTitle] = useState(() =>
    editDraft ? editDraft.manual_title : cleanValues.title,
  );
  const [intent, setIntent] = useState(() =>
    editDraft ? editDraft.intent : cleanValues.intent,
  );
  const [body, setBody] = useState(() =>
    editDraft && frozenBase.plain_editable
      ? editDraft.plain_text
      : cleanValues.body,
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [hasLocalDraft, setHasLocalDraft] = useState(!!editDraft);
  const hasLocalDraftRef = useRef(!!editDraft);
  const [draftStatus, setDraftStatus] = useState<
    'idle' | 'saving' | 'saved' | 'restored' | 'error'
  >(editDraft ? 'restored' : 'idle');
  const ime = useRef(false);

  const values = useMemo(
    () => ({ title, intent, body }),
    [title, intent, body],
  );
  const latestValues = useRef(values);
  latestValues.current = values;
  const writing = useRef<{
    values: typeof values;
    result: Promise<boolean>;
  } | null>(null);

  const hasChanges =
    title !== cleanValues.title ||
    intent !== cleanValues.intent ||
    (frozenBase.plain_editable && body !== cleanValues.body);

  function flushDraft(vals = latestValues.current): Promise<boolean> {
    if (closedByAction.current || !touched.current)
      return Promise.resolve(true);
    clearTimeout(autosaveTimer.current);
    // Losing focus and leaving a note often happen on the same click.
    // Wait for the current write instead of cancelling and duplicating it.
    if (
      writing.current?.values === vals &&
      !autosaveCtrl.current?.signal.aborted
    )
      return writing.current.result;
    const result = writeDraft(vals).finally(() => {
      if (writing.current?.result === result) writing.current = null;
    });
    writing.current = { values: vals, result };
    return result;
  }

  async function writeDraft(vals: typeof values): Promise<boolean> {
    autosaveCtrl.current?.abort();
    const ctrl = new AbortController();
    autosaveCtrl.current = ctrl;
    const seq = ++draftSeq.current;
    setDraftStatus('saving');
    const payload: Record<string, unknown> = {
      base_content_version: frozenBase.content_version,
      base_resource_version: frozenBase.resource_version,
      base_manual_title: frozenBase.manual_title,
      base_intent: frozenBase.intent,
      base_plain_text: frozenBase.plain_text,
      base_original_url: frozenBase.original_url,
      base_has_attachments: frozenBase.has_attachments,
      base_plain_editable: frozenBase.plain_editable,
      manual_title: vals.title,
      intent: vals.intent,
      draft_session_id: draftSessionID.current,
      draft_seq: seq,
    };
    if (frozenBase.plain_editable) {
      payload.plain_text = vals.body;
    }
    try {
      const res = await req<{ saved?: boolean; stale?: boolean }>(
        'collections/' + id + '/draft',
        'PUT',
        payload,
        ctrl.signal,
      );
      if (ctrl.signal.aborted || closedByAction.current) return false;
      if (res?.stale) {
        setDraftStatus('error');
        setErr('这份草稿已在另一处变更，请先复制当前输入。');
        return false;
      }
      const nowSaved = !!res?.saved;
      const existenceChanged = nowSaved !== hasLocalDraftRef.current;
      hasLocalDraftRef.current = nowSaved;
      setHasLocalDraft(nowSaved);
      if (existenceChanged) onDraftChanged?.();
      if (vals !== latestValues.current) return false;
      touched.current = false;
      setDraftStatus(nowSaved ? 'saved' : 'idle');
      return true;
    } catch {
      if (!ctrl.signal.aborted && !closedByAction.current) {
        setDraftStatus('error');
      }
      return false;
    }
  }

  useEffect(() => {
    if (!touched.current || closedByAction.current) return;
    clearTimeout(autosaveTimer.current);
    autosaveTimer.current = setTimeout(() => {
      void flushDraft(latestValues.current);
    }, 250);
    return () => clearTimeout(autosaveTimer.current);
  }, [title, intent, body]);

  useEffect(() => {
    const flushIfDirty = async () => {
      if (closedByAction.current) return false;
      if (!touched.current) return true;
      const snapshot = latestValues.current;
      return (await flushDraft(snapshot)) && snapshot === latestValues.current;
    };
    const unregisterFlush = registerDraftFlushHandler(flushIfDirty);
    const flushNow = () => {
      void flushIfDirty();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushNow();
    };
    window.addEventListener('pagehide', flushNow);
    window.addEventListener('beforeunload', flushNow);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      unregisterFlush();
      clearTimeout(autosaveTimer.current);
      window.removeEventListener('pagehide', flushNow);
      window.removeEventListener('beforeunload', flushNow);
      document.removeEventListener('visibilitychange', onVisibility);
      if (!closedByAction.current && touched.current) {
        void flushDraft(latestValues.current);
      }
    };
  }, []);

  async function save(e?: FormEvent) {
    e?.preventDefault();
    if (busy || ime.current) return;
    clearTimeout(autosaveTimer.current);
    autosaveCtrl.current?.abort();
    closedByAction.current = true;
    setBusy(true);
    setErr('');
    try {
      const payload: {
        base_content_version: number;
        base_resource_version: number;
        base_manual_title: string;
        base_intent: string;
        base_plain_text: string;
        base_original_url: string;
        base_has_attachments: boolean;
        base_plain_editable: boolean;
        draft_session_id: string;
        manual_title: string;
        intent: string;
        plain_text?: string;
      } = {
        base_content_version: frozenBase.content_version,
        base_resource_version: frozenBase.resource_version,
        base_manual_title: frozenBase.manual_title,
        base_intent: frozenBase.intent,
        base_plain_text: frozenBase.plain_text,
        base_original_url: frozenBase.original_url,
        base_has_attachments: frozenBase.has_attachments,
        base_plain_editable: frozenBase.plain_editable,
        draft_session_id: draftSessionID.current,
        manual_title: title,
        intent,
      };
      if (frozenBase.plain_editable) {
        payload.plain_text = body;
      }
      await req('collections/' + id, 'PATCH', payload);
      onSaved();
    } catch (error) {
      closedByAction.current = false;
      setErr(message(error));
    } finally {
      setBusy(false);
    }
  }

  async function closeKeepingDraft() {
    if (busy) return;
    if (touched.current) {
      setBusy(true);
      setErr('');
      try {
        const ok = await flushDraft(latestValues.current);
        if (!ok) {
          setErr('本机暂存失败，已保留当前输入，请重试或复制。');
          return;
        }
      } finally {
        setBusy(false);
      }
    }
    closedByAction.current = true;
    onCancel();
  }

  async function discardDraft() {
    if (busy) return;
    clearTimeout(autosaveTimer.current);
    autosaveCtrl.current?.abort();
    closedByAction.current = true;
    setBusy(true);
    setErr('');
    try {
      await req(
        'collections/' +
          id +
          '/draft?session=' +
          encodeURIComponent(draftSessionID.current),
        'DELETE',
      );
      setHasLocalDraft(false);
      if (onDiscardDraft) onDiscardDraft();
      else onCancel();
    } catch (error) {
      closedByAction.current = false;
      setErr(message(error));
    } finally {
      setBusy(false);
    }
  }

  const cloudAhead =
    (collection.content_version ?? 0) > frozenBase.content_version &&
    frozenBase.content_version > 0;

  const statusText =
    draftStatus === 'saving'
      ? '正在暂存到本机…'
      : draftStatus === 'saved'
        ? '已暂存在本机（未提交）'
        : draftStatus === 'restored'
          ? '已恢复本机暂存草稿（未提交）'
          : draftStatus === 'error'
            ? '本机暂存失败，请保持页面并重试'
            : '输入仅暂存在本机，点击「保存修改」才会提交到云端';

  function markChanged() {
    touched.current = true;
    setDraftStatus('saving');
    setErr('');
  }

  return (
    <form
      className="edit-form"
      aria-label="编辑笔记"
      onSubmit={save}
      onCompositionStart={() => {
        ime.current = true;
      }}
      onCompositionEnd={() => {
        ime.current = false;
      }}
      onKeyDown={(e) => {
        const input = e.target;
        if (
          !(
            input instanceof HTMLInputElement ||
            input instanceof HTMLTextAreaElement
          ) ||
          ime.current ||
          e.nativeEvent.isComposing ||
          e.keyCode === 229
        )
          return;
        if (e.key === 'Escape') {
          e.preventDefault();
          void closeKeepingDraft();
        } else if (e.key === 'Enter' && e.metaKey) {
          e.preventDefault();
          void save();
        } else if (e.key === 'Enter' && input instanceof HTMLInputElement) {
          // Return in a one-line field must not submit a half-written note.
          e.preventDefault();
          const fields = [
            ...e.currentTarget.querySelectorAll<HTMLElement>('input,textarea'),
          ];
          fields[fields.indexOf(input) + 1]?.focus();
        }
      }}
    >
      <div className="edit-form-head">
        <strong>编辑笔记</strong>
        <small className="draft-status" role="status">
          {statusText}
        </small>
      </div>
      {cloudAhead && (
        <p className="edit-banner-message">
          云端已更新到 v{collection.content_version}（当前编辑基线 v
          {frozenBase.content_version}
          ），点击「保存修改」后将进入差异对照，不会直接覆盖云端新版本。
        </p>
      )}
      <label className="edit-field">
        <span>标题</span>
        <input
          type="text"
          aria-label="编辑标题"
          autoFocus
          value={title}
          placeholder="可选，留空可清除自定义标题"
          disabled={busy}
          onBlur={() => {
            if (touched.current) void flushDraft(latestValues.current);
          }}
          onChange={(e) => {
            markChanged();
            setTitle(e.target.value);
          }}
        />
      </label>
      <label className="edit-field">
        <span>用途</span>
        <input
          type="text"
          aria-label="编辑用途"
          value={intent}
          placeholder="可选，留空可清除用途说明"
          disabled={busy}
          onBlur={() => {
            if (touched.current) void flushDraft(latestValues.current);
          }}
          onChange={(e) => {
            markChanged();
            setIntent(e.target.value);
          }}
        />
      </label>
      {frozenBase.plain_editable ? (
        <label className="edit-field">
          <span>正文</span>
          <textarea
            aria-label="编辑正文"
            rows={7}
            value={body}
            disabled={busy}
            onBlur={() => {
              if (touched.current) void flushDraft(latestValues.current);
            }}
            onChange={(e) => {
              markChanged();
              setBody(e.target.value);
            }}
          />
        </label>
      ) : (
        <div className="edit-readonly-body" role="note">
          <div className="edit-readonly-head">
            <strong>正文为富文本或包含链接</strong>
            <button
              type="button"
              onClick={() =>
                req('window/web?id=' + id, 'POST').catch((e) =>
                  setErr(message(e)),
                )
              }
            >
              <BookOpen />
              在网页版打开 ↗
            </button>
          </div>
          <p className="muted">
            为保留格式和链接，请到网页版修改正文。标题与用途仍可在此编辑并离线保存。
          </p>
          {frozenBase.plain_text && (
            <p className="multiline">{frozenBase.plain_text}</p>
          )}
        </div>
      )}
      <Notice text={err} />
      <div className="edit-form-actions">
        {(err || draftStatus === 'error') && (
          <CopyDraftButton
            req={req}
            text={[
              title && `标题：${title}`,
              intent && `用途：${intent}`,
              frozenBase.plain_editable && body,
            ]
              .filter(Boolean)
              .join('\n\n')}
            onError={setErr}
          />
        )}
        {hasChanges || hasLocalDraft ? (
          <>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => void discardDraft()}
            >
              舍弃草稿
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void closeKeepingDraft()}
            >
              收起（保留草稿）
            </button>
          </>
        ) : (
          <button type="button" disabled={busy} onClick={onCancel}>
            取消
          </button>
        )}
        <button type="submit" className="primary" disabled={busy}>
          {busy ? '正在保存…' : '保存修改'}
        </button>
      </div>
    </form>
  );
}

export function SaveAsNewPanel({
  req,
  id,
  sourceKind,
  actionKey,
  expectedPendingUpdatedAt,
  expectedDraftSessionID,
  expectedDraftSeq,
  initialTitle,
  initialIntent,
  initialBody,
  onSavedAsNew,
  onCancel,
}: {
  req: Request;
  id: string;
  sourceKind: 'pending_edit' | 'edit_draft';
  actionKey: string;
  expectedPendingUpdatedAt?: string;
  expectedDraftSessionID?: string;
  expectedDraftSeq?: number;
  initialTitle: string;
  initialIntent: string;
  initialBody: string;
  onSavedAsNew: (newOutboxID: string) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(initialTitle);
  const [intent, setIntent] = useState(initialIntent);
  const [body, setBody] = useState(initialBody);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submitting = useRef(false);

  const emptyBody = body.trim() === '';

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (submitting.current || busy || emptyBody) return;
    submitting.current = true;
    setBusy(true);
    setErr('');
    try {
      const res = await req<{ item?: { id: string } }>(
        'edits/' + id + '/save-as-new',
        'POST',
        {
          source_kind: sourceKind,
          action_key: actionKey,
          expected_pending_updated_at: expectedPendingUpdatedAt || '',
          expected_draft_session_id: expectedDraftSessionID || '',
          expected_draft_seq: expectedDraftSeq || 0,
          manual_title: title,
          intent,
          raw_text: body,
        },
      );
      onSavedAsNew(res?.item?.id || '');
    } catch (error) {
      setErr(message(error));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <form
      className="save-as-new-panel"
      onSubmit={submit}
      aria-label="另存为新笔记预览"
    >
      <strong>另存为新笔记（核对将保存的文字）</strong>
      <p className="muted">
        将通过本机发件箱创建一条全新纯文字笔记：默认仅填入你在本机实际修改的文字，不携带原笔记图片、附件、来源网址或原项目/标签归属，且默认排除
        AI 整理。若正文中保留了链接，将按普通新建规则识别。
      </p>
      <label className="edit-field">
        <span>新笔记标题</span>
        <input
          type="text"
          aria-label="新笔记标题"
          value={title}
          placeholder="可选"
          disabled={busy}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>
      <label className="edit-field">
        <span>新笔记用途</span>
        <input
          type="text"
          aria-label="新笔记用途"
          value={intent}
          placeholder="可选"
          disabled={busy}
          onChange={(e) => setIntent(e.target.value)}
        />
      </label>
      <label className="edit-field">
        <span>新笔记正文</span>
        <textarea
          aria-label="新笔记正文"
          rows={6}
          value={body}
          placeholder="请确认或补写要保存的正文内容"
          disabled={busy}
          onChange={(e) => setBody(e.target.value)}
        />
      </label>
      {emptyBody && (
        <p className="edit-banner-message">
          正文不能为空，请先在上方补写正文后再另存为新笔记，或直接复制本机改稿。
        </p>
      )}
      <Notice text={err} />
      <div className="edit-form-actions">
        <button type="button" disabled={busy} onClick={onCancel}>
          返回
        </button>
        <button type="submit" className="primary" disabled={busy || emptyBody}>
          {busy ? '正在入队…' : '确认另存为新笔记'}
        </button>
      </div>
    </form>
  );
}

export function CollapsedDraftBanner({
  req,
  id,
  draft,
  onResumeEdit,
  onDiscarded,
}: {
  req: Request;
  id: string;
  draft: EditDraft;
  onResumeEdit: () => void;
  onDiscarded: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const { hasTitle, hasIntent, hasBody } = editDraftChangedFields(draft);

  async function discard() {
    if (busy) return;
    setBusy(true);
    setErr('');
    try {
      await req('collections/' + id + '/draft', 'DELETE');
      onDiscarded();
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="edit-banner"
      data-state="draft"
      aria-label="未提交草稿状态"
    >
      <div className="edit-banner-head">
        <span className="edit-badge">已暂存在本机（未提交）</span>
        <small>基线 v{draft.base_content_version} · 不会自动联网提交</small>
      </div>
      <div className="draft-preview">
        {hasTitle && (
          <p>
            <strong>草稿标题：</strong>
            {emptyLabel(draft.manual_title, '（清空标题）')}
          </p>
        )}
        {hasIntent && (
          <p>
            <strong>草稿用途：</strong>
            {emptyLabel(draft.intent, '（清空用途）')}
          </p>
        )}
        {hasBody && (
          <div>
            <strong>草稿正文：</strong>
            <p className="multiline">{emptyLabel(draft.plain_text)}</p>
          </div>
        )}
      </div>
      <div className="edit-banner-actions">
        <button type="button" className="primary" onClick={onResumeEdit}>
          <Pencil />
          继续编辑
        </button>
        <CopyDraftButton
          req={req}
          text={editDraftCopyText(draft)}
          onError={setErr}
        />
        <button
          type="button"
          className="danger"
          disabled={busy}
          onClick={() => void discard()}
        >
          <Trash2 />
          舍弃草稿
        </button>
      </div>
      <Notice text={err} />
    </section>
  );
}

export function DeletedDraftPanel({
  req,
  id,
  draft,
  onDiscarded,
  onSavedAsNew,
}: {
  req: Request;
  id: string;
  draft: EditDraft;
  onDiscarded: () => void;
  onSavedAsNew: (newOutboxID: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [showSaveAsNew, setShowSaveAsNew] = useState(false);
  const { hasTitle, hasIntent, hasBody } = editDraftChangedFields(draft);

  async function discard() {
    if (busy) return;
    setBusy(true);
    setErr('');
    try {
      await req('collections/' + id + '/draft', 'DELETE');
      onDiscarded();
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="edit-banner"
      data-state="deleted_conflict"
      aria-label="未提交草稿已保留"
    >
      <div className="edit-banner-head">
        <span className="edit-badge">
          <AlertTriangle aria-hidden="true" />
          云端原笔记已删除 · 未提交草稿已保留
        </span>
      </div>
      <p className="muted">
        原笔记已在云端移入回收站或永久删除，本机不会自动复活原件。你可以将下方本机文字另存为全新笔记，或复制后舍弃草稿。
      </p>
      <div className="draft-preview">
        {hasTitle && (
          <p>
            <strong>本机标题：</strong>
            {emptyLabel(draft.manual_title, '（清空标题）')}
          </p>
        )}
        {hasIntent && (
          <p>
            <strong>本机用途：</strong>
            {emptyLabel(draft.intent, '（清空用途）')}
          </p>
        )}
        {hasBody && (
          <div>
            <strong>本机正文：</strong>
            <p className="multiline">{emptyLabel(draft.plain_text)}</p>
          </div>
        )}
      </div>
      {showSaveAsNew ? (
        <SaveAsNewPanel
          req={req}
          id={id}
          sourceKind="edit_draft"
          actionKey={`draft:${id}:${draft.draft_session_id}:${draft.draft_seq}`}
          expectedDraftSessionID={draft.draft_session_id}
          expectedDraftSeq={draft.draft_seq}
          initialTitle={hasTitle ? draft.manual_title : ''}
          initialIntent={hasIntent ? draft.intent : ''}
          initialBody={hasBody ? draft.plain_text : ''}
          onSavedAsNew={onSavedAsNew}
          onCancel={() => setShowSaveAsNew(false)}
        />
      ) : (
        <div className="edit-banner-actions">
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => setShowSaveAsNew(true)}
          >
            <FilePlus2 />
            另存为新笔记
          </button>
          <CopyDraftButton
            req={req}
            text={editDraftCopyText(draft)}
            onError={setErr}
          />
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => void discard()}
          >
            <Trash2 />
            舍弃草稿
          </button>
        </div>
      )}
      <Notice text={err} />
    </section>
  );
}

type FieldChoice = 'local' | 'cloud' | null;

function initialFieldChoice(
  hasLocal: boolean,
  localVal: string,
  baseVal: string,
  cloudVal: string,
  editable = true,
): FieldChoice {
  if (!hasLocal || !editable) return 'cloud';
  if (localVal === cloudVal) return 'cloud';
  if (cloudVal === baseVal) return 'local';
  return null;
}

export function EditStatusPanel({
  req,
  id,
  edit,
  state,
  deleted = false,
  canEditInline,
  onStartEdit,
  onResolved,
  onStateChange,
  onSavedAsNew,
}: {
  req: Request;
  id: string;
  edit: PendingEdit;
  state?: State;
  deleted?: boolean;
  canEditInline: boolean;
  onStartEdit: () => void;
  onResolved: () => void;
  onStateChange?: () => void;
  onSavedAsNew?: (newOutboxID: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [showReauth, setShowReauth] = useState(false);
  const [showSaveAsNew, setShowSaveAsNew] = useState(false);

  const cloud = edit.cloud_snapshot;
  const cloudVersion = cloud?.content_version ?? 0;
  const cloudTitle = cloud?.manual_title ?? '';
  const cloudIntent = cloud?.intent ?? '';
  const cloudBody = normalizeNewlines(collectionPlainText(cloud));
  const localBody = normalizeNewlines(edit.plain_text);
  const baseBody = normalizeNewlines(edit.base_plain_text);
  const cloudPlainEditable = !!edit.cloud_plain_editable;

  const titleSameAsCloud =
    edit.has_manual_title && edit.manual_title === cloudTitle;
  const intentSameAsCloud = edit.has_intent && edit.intent === cloudIntent;
  const bodySameAsCloud = edit.has_document && localBody === cloudBody;

  const titleBothModified =
    edit.has_manual_title &&
    cloudTitle !== edit.base_manual_title &&
    !titleSameAsCloud;
  const intentBothModified =
    edit.has_intent && cloudIntent !== edit.base_intent && !intentSameAsCloud;
  const bodyBothModified =
    edit.has_document &&
    cloudPlainEditable &&
    cloudBody !== baseBody &&
    !bodySameAsCloud;

  const [titleChoice, setTitleChoice] = useState<FieldChoice>(() =>
    initialFieldChoice(
      edit.has_manual_title,
      edit.manual_title,
      edit.base_manual_title,
      cloudTitle,
    ),
  );
  const [intentChoice, setIntentChoice] = useState<FieldChoice>(() =>
    initialFieldChoice(
      edit.has_intent,
      edit.intent,
      edit.base_intent,
      cloudIntent,
    ),
  );
  const [docChoice, setDocChoice] = useState<FieldChoice>(() =>
    initialFieldChoice(
      edit.has_document,
      localBody,
      baseBody,
      cloudBody,
      cloudPlainEditable,
    ),
  );

  // A newer cloud revision must not paint with the previous confirmation.
  useLayoutEffect(() => {
    setTitleChoice(
      initialFieldChoice(
        edit.has_manual_title,
        edit.manual_title,
        edit.base_manual_title,
        cloudTitle,
      ),
    );
    setIntentChoice(
      initialFieldChoice(
        edit.has_intent,
        edit.intent,
        edit.base_intent,
        cloudIntent,
      ),
    );
    setDocChoice(
      initialFieldChoice(
        edit.has_document,
        localBody,
        baseBody,
        cloudBody,
        cloudPlainEditable,
      ),
    );
  }, [
    edit.collection_id,
    edit.updated_at,
    edit.has_manual_title,
    edit.manual_title,
    edit.base_manual_title,
    edit.has_intent,
    edit.intent,
    edit.base_intent,
    edit.has_document,
    localBody,
    baseBody,
    cloudVersion,
    cloudTitle,
    cloudIntent,
    cloudBody,
    cloudPlainEditable,
  ]);

  const draftText = pendingEditDraftText(edit);

  async function resolve(body: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    setErr('');
    try {
      await req('edits/' + id + '/resolve', 'POST', body);
      onResolved();
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  }

  const unresolvedCount =
    (edit.has_manual_title && titleChoice === null ? 1 : 0) +
    (edit.has_intent && intentChoice === null ? 1 : 0) +
    (edit.has_document && cloudPlainEditable && docChoice === null ? 1 : 0);

  const selectedLocalCount =
    (edit.has_manual_title && !titleSameAsCloud && titleChoice === 'local'
      ? 1
      : 0) +
    (edit.has_intent && !intentSameAsCloud && intentChoice === 'local'
      ? 1
      : 0) +
    (edit.has_document &&
    cloudPlainEditable &&
    !bodySameAsCloud &&
    docChoice === 'local'
      ? 1
      : 0);

  const locked = edit.state === 'syncing' || edit.ever_sent;

  return (
    <section
      className="edit-banner"
      data-state={edit.state}
      aria-label="本机改稿状态"
    >
      <div className="edit-banner-head">
        <span className="edit-badge">
          <AlertTriangle aria-hidden="true" />
          {editPhase[edit.state]}
        </span>
        {edit.state === 'conflict' && cloudVersion > 0 && (
          <small>
            基线 v{edit.base_content_version} → 云端 v{cloudVersion}
          </small>
        )}
      </div>
      {edit.last_error_message && (
        <p className="edit-banner-message">{edit.last_error_message}</p>
      )}

      {edit.state === 'conflict' && cloud && (
        <div className="conflict-panel">
          <p className="muted">
            请逐项核对本机改稿与云端最新版本。双方均已修改的字段必须先显式选择「采用本机」或「保留云端」才可提交，绝不静默覆盖。
          </p>
          <div className="conflict-fields">
            {edit.has_manual_title && (
              <div className="conflict-row">
                <div className="conflict-row-head">
                  <strong>标题</strong>
                  <span
                    className={
                      titleBothModified ? 'conflict-tag both' : 'conflict-tag'
                    }
                  >
                    {titleSameAsCloud
                      ? '两端一致'
                      : titleBothModified
                        ? '双方均已修改 · 请选择'
                        : '仅本机修改'}
                  </span>
                </div>
                {!titleSameAsCloud && (
                  <div
                    className="conflict-radios"
                    role="radiogroup"
                    aria-label="标题保留方向"
                  >
                    <label>
                      <input
                        type="radio"
                        name={`conflict-title-${id}-${cloudVersion}`}
                        aria-label="标题采用本机改稿"
                        checked={titleChoice === 'local'}
                        disabled={busy}
                        onChange={() => setTitleChoice('local')}
                      />
                      采用本机改稿
                    </label>
                    <label>
                      <input
                        type="radio"
                        name={`conflict-title-${id}-${cloudVersion}`}
                        aria-label="标题保留云端版本"
                        checked={titleChoice === 'cloud'}
                        disabled={busy}
                        onChange={() => setTitleChoice('cloud')}
                      />
                      保留云端版本
                    </label>
                  </div>
                )}
                <div className="conflict-columns">
                  <div className="conflict-col">
                    <small>本机改稿</small>
                    <p>{emptyLabel(edit.manual_title, '（清空标题）')}</p>
                  </div>
                  <div className="conflict-col">
                    <small>云端最新版</small>
                    <p>{emptyLabel(cloudTitle, '（未设置自定义标题）')}</p>
                  </div>
                </div>
              </div>
            )}

            {edit.has_intent && (
              <div className="conflict-row">
                <div className="conflict-row-head">
                  <strong>用途</strong>
                  <span
                    className={
                      intentBothModified ? 'conflict-tag both' : 'conflict-tag'
                    }
                  >
                    {intentSameAsCloud
                      ? '两端一致'
                      : intentBothModified
                        ? '双方均已修改 · 请选择'
                        : '仅本机修改'}
                  </span>
                </div>
                {!intentSameAsCloud && (
                  <div
                    className="conflict-radios"
                    role="radiogroup"
                    aria-label="用途保留方向"
                  >
                    <label>
                      <input
                        type="radio"
                        name={`conflict-intent-${id}-${cloudVersion}`}
                        aria-label="用途采用本机改稿"
                        checked={intentChoice === 'local'}
                        disabled={busy}
                        onChange={() => setIntentChoice('local')}
                      />
                      采用本机改稿
                    </label>
                    <label>
                      <input
                        type="radio"
                        name={`conflict-intent-${id}-${cloudVersion}`}
                        aria-label="用途保留云端版本"
                        checked={intentChoice === 'cloud'}
                        disabled={busy}
                        onChange={() => setIntentChoice('cloud')}
                      />
                      保留云端版本
                    </label>
                  </div>
                )}
                <div className="conflict-columns">
                  <div className="conflict-col">
                    <small>本机改稿</small>
                    <p>{emptyLabel(edit.intent, '（清空用途）')}</p>
                  </div>
                  <div className="conflict-col">
                    <small>云端最新版</small>
                    <p>{emptyLabel(cloudIntent, '（无）')}</p>
                  </div>
                </div>
              </div>
            )}

            {edit.has_document && (
              <div className="conflict-row">
                <div className="conflict-row-head">
                  <strong>正文</strong>
                  <span
                    className={
                      !cloudPlainEditable || bodyBothModified
                        ? 'conflict-tag both'
                        : 'conflict-tag'
                    }
                  >
                    {!cloudPlainEditable
                      ? '云端已含富文本 · 不可覆盖'
                      : bodySameAsCloud
                        ? '两端一致'
                        : bodyBothModified
                          ? '双方均已修改 · 请选择'
                          : '仅本机修改'}
                  </span>
                </div>
                {!cloudPlainEditable ? (
                  <p className="edit-banner-message">
                    云端正文已变更为富文本或包含链接，无法从桌面端覆盖。请复制本机改稿前往网页版合并；若同时改了标题或用途，仍可单独提交。
                  </p>
                ) : (
                  !bodySameAsCloud && (
                    <div
                      className="conflict-radios"
                      role="radiogroup"
                      aria-label="正文保留方向"
                    >
                      <label>
                        <input
                          type="radio"
                          name={`conflict-doc-${id}-${cloudVersion}`}
                          aria-label="正文采用本机改稿"
                          checked={docChoice === 'local'}
                          disabled={busy}
                          onChange={() => setDocChoice('local')}
                        />
                        采用本机改稿
                      </label>
                      <label>
                        <input
                          type="radio"
                          name={`conflict-doc-${id}-${cloudVersion}`}
                          aria-label="正文保留云端版本"
                          checked={docChoice === 'cloud'}
                          disabled={busy}
                          onChange={() => setDocChoice('cloud')}
                        />
                        保留云端版本
                      </label>
                    </div>
                  )
                )}
                <div className="conflict-columns">
                  <div className="conflict-col">
                    <small>本机改稿</small>
                    <p className="multiline">{emptyLabel(edit.plain_text)}</p>
                  </div>
                  <div className="conflict-col">
                    <small>云端最新版</small>
                    <p className="multiline">{emptyLabel(cloudBody)}</p>
                  </div>
                </div>
              </div>
            )}
          </div>
          {unresolvedCount > 0 && (
            <p className="muted">
              尚有 {unresolvedCount}{' '}
              项双方均已修改的字段未选择保留方向，请先选择或直接点击「保留云端版本」。
            </p>
          )}
          <div className="edit-banner-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => resolve({ action: 'keep_cloud' })}
            >
              保留云端版本
            </button>
            <button
              type="button"
              className="primary"
              disabled={
                busy ||
                unresolvedCount > 0 ||
                selectedLocalCount === 0 ||
                cloudVersion < 1
              }
              onClick={() =>
                resolve({
                  action: 'reapply',
                  base_content_version: cloudVersion,
                  keep_manual_title:
                    edit.has_manual_title &&
                    !titleSameAsCloud &&
                    titleChoice === 'local',
                  keep_intent:
                    edit.has_intent &&
                    !intentSameAsCloud &&
                    intentChoice === 'local',
                  keep_document:
                    edit.has_document &&
                    cloudPlainEditable &&
                    !bodySameAsCloud &&
                    docChoice === 'local',
                })
              }
            >
              按云端最新版提交所选修改
            </button>
            <CopyDraftButton req={req} text={draftText} onError={setErr} />
          </div>
        </div>
      )}

      {edit.state === 'deleted_conflict' && (
        <div className="deleted-draft">
          <p className="muted">
            本机不会自动恢复云端已移入回收站或永久删除的笔记。你可以将本机修改另存为全新笔记，或复制下方本机改稿，确认不需要后再放弃。
          </p>
          <div className="draft-preview">
            {edit.has_manual_title && (
              <p>
                <strong>本机标题：</strong>
                {emptyLabel(edit.manual_title, '（清空标题）')}
              </p>
            )}
            {edit.has_intent && (
              <p>
                <strong>本机用途：</strong>
                {emptyLabel(edit.intent, '（清空用途）')}
              </p>
            )}
            {edit.has_document && (
              <div>
                <strong>本机正文：</strong>
                <p className="multiline">{emptyLabel(edit.plain_text)}</p>
              </div>
            )}
          </div>
          {showSaveAsNew ? (
            <SaveAsNewPanel
              req={req}
              id={id}
              sourceKind="pending_edit"
              actionKey={`pending:${id}:${edit.updated_at}`}
              expectedPendingUpdatedAt={edit.updated_at}
              initialTitle={edit.has_manual_title ? edit.manual_title : ''}
              initialIntent={edit.has_intent ? edit.intent : ''}
              initialBody={edit.has_document ? edit.plain_text : ''}
              onSavedAsNew={(newID) => {
                setShowSaveAsNew(false);
                if (onSavedAsNew) onSavedAsNew(newID);
                else onResolved();
              }}
              onCancel={() => setShowSaveAsNew(false)}
            />
          ) : (
            <div className="edit-banner-actions">
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => setShowSaveAsNew(true)}
              >
                <FilePlus2 />
                另存为新笔记
              </button>
              <CopyDraftButton req={req} text={draftText} onError={setErr} />
              <button
                type="button"
                className="danger"
                disabled={busy}
                onClick={() => resolve({ action: 'discard' })}
              >
                <Trash2 />
                放弃本机改稿
              </button>
            </div>
          )}
        </div>
      )}

      {edit.state === 'scope_required' && (
        <div className="scope-upgrade-panel">
          <p className="muted">
            原设备会话仅授权保存与读取，未包含编辑权限。在应用内使用邮箱密码重新登录当前账号后，将自动提交保留的本机改稿；取消或切换其他账号均不会丢失原账号改稿。
          </p>
          {showReauth && state ? (
            <div className="inline-reauth">
              <Login
                state={state}
                title="重新登录以启用编辑"
                hint="使用当前账号的邮箱和密码重新登录，以取得桌面端跨端编辑授权。"
                onCancel={() => setShowReauth(false)}
                onSuccess={() => {
                  setShowReauth(false);
                  onStateChange?.();
                  onResolved();
                }}
              />
            </div>
          ) : (
            <div className="edit-banner-actions">
              {state && (
                <button
                  type="button"
                  className="primary"
                  onClick={() => setShowReauth(true)}
                >
                  <KeyRound />
                  重新登录以启用编辑
                </button>
              )}
              <CopyDraftButton req={req} text={draftText} onError={setErr} />
              <button
                type="button"
                className="danger"
                disabled={busy}
                onClick={() => resolve({ action: 'discard' })}
              >
                <Trash2 />
                放弃本机改稿
              </button>
            </div>
          )}
        </div>
      )}

      {edit.state === 'unsupported' && (
        <div className="unsupported-panel">
          <p className="muted">
            本机改稿已完整保留，升级服务端后将自动继续同步，不会重复触发错误。
          </p>
          <div className="edit-banner-actions">
            <CopyDraftButton req={req} text={draftText} onError={setErr} />
            {!deleted && (
              <button
                type="button"
                onClick={() =>
                  req('window/web?id=' + id, 'POST').catch((e) =>
                    setErr(message(e)),
                  )
                }
              >
                <BookOpen />
                在网页版打开 ↗
              </button>
            )}
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => resolve({ action: 'discard' })}
            >
              <Trash2 />
              放弃本机改稿
            </button>
          </div>
        </div>
      )}

      {(edit.state === 'pending' ||
        edit.state === 'syncing' ||
        edit.state === 'needs_review' ||
        edit.state === 'auth_paused') && (
        <div className="pending-draft-panel">
          <div className="draft-preview">
            {edit.has_manual_title && (
              <p>
                <strong>待同步标题：</strong>
                {emptyLabel(edit.manual_title, '（清空标题）')}
              </p>
            )}
            {edit.has_intent && (
              <p>
                <strong>待同步用途：</strong>
                {emptyLabel(edit.intent, '（清空用途）')}
              </p>
            )}
            {edit.has_document && (
              <div>
                <strong>待同步正文：</strong>
                <p className="multiline">{emptyLabel(edit.plain_text)}</p>
              </div>
            )}
          </div>
          {locked && (
            <p className="muted">
              当前改稿正在提交或等待云端幂等确认，确认前暂不支持再次改写。
            </p>
          )}
          <div className="edit-banner-actions">
            {edit.state === 'pending' && !locked && canEditInline && (
              <button type="button" onClick={onStartEdit}>
                <Pencil />
                继续编辑
              </button>
            )}
            {edit.state === 'needs_review' && (
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => resolve({ action: 'retry' })}
              >
                <RotateCw />
                立即重试
              </button>
            )}
            <CopyDraftButton req={req} text={draftText} onError={setErr} />
            {!locked && edit.state !== 'auth_paused' && (
              <button
                type="button"
                className="danger"
                disabled={busy}
                onClick={() => resolve({ action: 'discard' })}
              >
                <Trash2 />
                放弃本机改稿
              </button>
            )}
          </div>
        </div>
      )}

      <Notice text={err} />
    </section>
  );
}
