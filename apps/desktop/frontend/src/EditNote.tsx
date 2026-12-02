import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  Copy,
  KeyRound,
  Pencil,
  RotateCw,
  Trash2,
} from 'lucide-react';
import {
  collectionPlainText,
  editPhase,
  message,
  pendingEditDraftText,
  type CollectionDetail,
  type PendingEdit,
  type Request,
  type State,
} from './bridge';
import { Login, Notice } from './shared';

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
  plainEditable,
  onSaved,
  onCancel,
}: {
  req: Request;
  id: string;
  collection: CollectionDetail;
  pendingEdit?: PendingEdit;
  plainEditable: boolean;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [frozenBase] = useState(() => ({
    content_version:
      pendingEdit?.base_content_version ?? collection.content_version ?? 0,
    resource_version:
      pendingEdit?.base_resource_version ?? collection.resource_version ?? 0,
    manual_title: pendingEdit
      ? pendingEdit.base_manual_title
      : (collection.manual_title ?? ''),
    intent: pendingEdit ? pendingEdit.base_intent : (collection.intent ?? ''),
    plain_text: pendingEdit
      ? pendingEdit.base_plain_text
      : collectionPlainText(collection),
    original_url: collection.original_url ?? '',
    has_attachments: (collection.attachments?.length ?? 0) > 0,
    plain_editable: plainEditable,
  }));

  const [title, setTitle] = useState(() =>
    pendingEdit?.has_manual_title
      ? pendingEdit.manual_title
      : (collection.manual_title ?? ''),
  );
  const [intent, setIntent] = useState(() =>
    pendingEdit?.has_intent ? pendingEdit.intent : (collection.intent ?? ''),
  );
  const [body, setBody] = useState(() =>
    pendingEdit?.has_document
      ? pendingEdit.plain_text
      : collectionPlainText(collection),
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const ime = useRef(false);

  async function save(e?: FormEvent) {
    e?.preventDefault();
    if (busy) return;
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
        manual_title: title,
        intent,
      };
      if (frozenBase.plain_editable) {
        payload.plain_text = body;
      }
      await req('collections/' + id, 'PATCH', payload);
      onSaved();
    } catch (error) {
      setErr(message(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="edit-form" onSubmit={save} aria-label="编辑笔记">
      <div className="edit-form-head">
        <strong>编辑笔记</strong>
        <small>仅同步本次修改的字段，原有链接、附件与项目归类保持不变</small>
      </div>
      <label className="edit-field">
        <span>标题</span>
        <input
          type="text"
          aria-label="编辑标题"
          value={title}
          placeholder="可选，留空可清除自定义标题"
          disabled={busy}
          onChange={(e) => setTitle(e.target.value)}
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
          onChange={(e) => setIntent(e.target.value)}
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
            onCompositionStart={() => {
              ime.current = true;
            }}
            onCompositionEnd={() => {
              ime.current = false;
            }}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                e.metaKey &&
                !ime.current &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault();
                void save();
              }
            }}
            onChange={(e) => setBody(e.target.value)}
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
            为避免丢失格式或链接，桌面端暂不直接修改此正文；你仍可修改上方的标题与用途并离线保存。
          </p>
          {frozenBase.plain_text && (
            <p className="multiline">{frozenBase.plain_text}</p>
          )}
        </div>
      )}
      <Notice text={err} />
      <div className="edit-form-actions">
        {err && (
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
        <button type="button" disabled={busy} onClick={onCancel}>
          取消
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? '正在保存…' : '保存修改'}
        </button>
      </div>
    </form>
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
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [showReauth, setShowReauth] = useState(false);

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

  useEffect(() => {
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
              尚有 {unresolvedCount} 项双方均已修改的字段未选择保留方向，请先选择或直接点击「保留云端版本」。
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
            本机不会自动恢复云端已移入回收站或永久删除的笔记。你可以复制下方完整本机改稿，确认不需要后再放弃。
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
          <div className="edit-banner-actions">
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
