import {
  Fragment,
  useEffect,
  useState,
  useLayoutEffect,
  useRef,
  type ButtonHTMLAttributes,
  type ReactNode,
  type MouseEvent,
} from 'react';
import {
  Bookmark,
  BookOpen,
  Check,
  Copy,
  Folder,
  Image as ImageIcon,
  ImageOff,
  Link2,
  Pencil,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { projectToneClass } from '../../../web/src/lib/projectTone';
import {
  active,
  editPhase,
  editDraftTitle,
  message,
  pendingEditTitle,
  type DocNode,
  type State,
  type Request,
  type Detail,
  detailText,
  phase,
} from './bridge';
import {
  CollapsedDraftBanner,
  DeletedDraftPanel,
  EditStatusPanel,
  NoteEditor,
} from './EditNote';

export { Login } from './Login';

export function Tool({
  label,
  children,
  onClick,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="tool"
      title={label}
      aria-label={label}
      {...props}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
export function Notice({
  text,
  id,
  children,
}: {
  text?: string;
  id?: string;
  children?: ReactNode;
}) {
  return text ? (
    <p id={id} className="notice" role="status">
      <span>{text}</span>
      {children}
    </p>
  ) : null;
}

type ImageProps = {
  req: Request;
  id: string;
  owner?: string;
  name: string;
  thumbnail?: boolean;
};

type ImageData = { mime: string; data: string };

function dataURL({ mime, data }: ImageData) {
  return 'data:' + mime + ';base64,' + data;
}

function ImageViewer({
  req,
  id,
  name,
  owner,
  preview,
  onClose,
}: ImageProps & { preview: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [original, setOriginal] = useState(owner ? preview : '');
  const [failed, setFailed] = useState(false);
  const [zoomWidth, setZoomWidth] = useState(0);
  const zoom = zoomWidth > 0;
  const viewport = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const anchor = useRef({ x: 0.5, y: 0.5 });
  const drag = useRef({ x: 0, y: 0, left: 0, top: 0, moved: false });
  function toggleZoom(event?: MouseEvent<HTMLButtonElement>) {
    if (event?.detail && drag.current.moved) return;
    if (zoom) {
      setZoomWidth(0);
      return;
    }
    const rect = image.current?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return;
    anchor.current = event?.detail
      ? {
          x: (event.clientX - rect.left) / rect.width,
          y: (event.clientY - rect.top) / rect.height,
        }
      : { x: 0.5, y: 0.5 };
    setZoomWidth(Math.round(rect.width * 2));
  }
  useLayoutEffect(() => {
    const el = viewport.current!;
    el.scrollLeft = (el.scrollWidth - el.clientWidth) * anchor.current.x;
    el.scrollTop = (el.scrollHeight - el.clientHeight) * anchor.current.y;
  }, [zoomWidth]);
  const [attempt, setAttempt] = useState(0);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    const fit = () => setZoomWidth(0);
    window.addEventListener('resize', fit);
    return () => {
      window.removeEventListener('resize', fit);
      el.close();
    };
  }, []);
  useEffect(() => {
    // A pending outbox entry already supplied its full local attachment.
    if (owner) return;
    const c = new AbortController();
    req<ImageData>('image/' + id + '?original=1', 'GET', undefined, c.signal)
      .then((v) => {
        if (!c.signal.aborted) setOriginal(dataURL(v));
      })
      .catch(() => {
        if (!c.signal.aborted) setFailed(true);
      });
    return () => c.abort();
  }, [req, id, owner, attempt]);
  return (
    <dialog
      ref={dialog}
      className="image-viewer"
      aria-label="查看大图"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') {
          e.preventDefault();
          onClose();
        }
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="viewer-bar">
        <span title={name}>{name}</span>
        <Tool
          label={zoom ? '适应窗口' : '放大图片'}
          onClick={() => toggleZoom()}
        >
          {zoom ? <ZoomOut /> : <ZoomIn />}
        </Tool>
        <Tool label="关闭大图" autoFocus onClick={onClose}>
          <X />
        </Tool>
      </div>
      <div
        className="viewer-scroll"
        ref={viewport}
        onPointerDown={(e) => {
          const el = e.currentTarget;
          drag.current = {
            x: e.clientX,
            y: e.clientY,
            left: el.scrollLeft,
            top: el.scrollTop,
            moved: false,
          };
          if (zoom && e.button === 0 && e.pointerType === 'mouse') {
            image.current?.setPointerCapture(e.pointerId);
          }
        }}
        onPointerMove={(e) => {
          if (!image.current?.hasPointerCapture(e.pointerId)) return;
          const start = drag.current;
          const dx = start.x - e.clientX,
            dy = start.y - e.clientY;
          if (Math.abs(dx) + Math.abs(dy) > 4) start.moved = true;
          e.currentTarget.scrollLeft = start.left + dx;
          e.currentTarget.scrollTop = start.top + dy;
        }}
        data-zoom={zoom}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <button
          type="button"
          title={zoom ? '适应窗口' : '放大图片'}
          onClick={toggleZoom}
        >
          <img
            ref={image}
            width={zoomWidth || undefined}
            draggable={false}
            src={original || preview}
            alt={name}
            onError={() => {
              setOriginal('');
              setFailed(true);
            }}
          />
        </button>
      </div>
      {!original && (
        <div role="status" className="viewer-status">
          {failed ? (
            <>
              原图读取失败，当前显示预览图
              <button
                type="button"
                onClick={() => {
                  setFailed(false);
                  setAttempt((v) => v + 1);
                }}
              >
                <RotateCw /> 重试
              </button>
            </>
          ) : (
            '正在读取原图…'
          )}
        </div>
      )}
    </dialog>
  );
}

export function ImageView(props: ImageProps) {
  return <Attachment key={(props.owner ?? '') + ':' + props.id} {...props} />;
}

function Attachment(props: ImageProps) {
  const { req, id, owner, name, thumbnail } = props;
  const slot = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(
    () => !thumbnail || typeof IntersectionObserver === 'undefined',
  );
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [attempt, retry] = useState(0);
  const [expanded, expand] = useState(false);
  useEffect(() => {
    if (!thumbnail || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      ([entry]) => setVisible(entry.isIntersecting),
      { rootMargin: '180px' },
    );
    observer.observe(slot.current!);
    return () => observer.disconnect();
  }, [thumbnail]);
  useEffect(() => {
    setFailed(false);
    setLoaded(false);
    setSrc('');
    if (!visible) return;
    const ctrl = new AbortController();
    req<ImageData>(
      'image/' + id + (owner ? '?outbox=' + owner : ''),
      'GET',
      undefined,
      ctrl.signal,
    )
      .then((v) => {
        if (!ctrl.signal.aborted) setSrc(dataURL(v));
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setFailed(true);
      });
    return () => ctrl.abort();
  }, [req, id, owner, attempt, visible]);

  const image =
    src && !failed ? (
      <img
        className="attachment"
        data-loaded={loaded}
        alt={name}
        src={src}
        decoding="async"
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
      />
    ) : null;
  if (thumbnail) {
    return (
      <span ref={slot} className="attachment-thumb">
        {image ||
          (failed ? (
            <ImageOff aria-label="暂时无法读取图片" />
          ) : (
            <ImageIcon aria-hidden="true" />
          ))}
      </span>
    );
  }
  if (!image) {
    return (
      <div className="image-placeholder">
        {failed ? (
          <button type="button" onClick={() => retry((v) => v + 1)}>
            <RotateCw /> 重试图片
          </button>
        ) : (
          <span className="muted">正在读取图片…</span>
        )}
      </div>
    );
  }
  return (
    <>
      <button
        type="button"
        className="note-image"
        aria-label={'查看大图 · ' + name}
        onClick={() => expand(true)}
      >
        {image}
        <span>
          <ZoomIn />
        </span>
      </button>
      {expanded && (
        <ImageViewer {...props} preview={src} onClose={() => expand(false)} />
      )}
    </>
  );
}

export function CopyAction({
  req,
  link = false,
  text,
  onError,
  style = 'label',
}: {
  req: Request;
  link?: boolean;
  text: string;
  onError: (error: string) => void;
  style?: 'label' | 'icon' | 'url';
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copyRequest = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      copyRequest.current?.abort();
      clearTimeout(timer.current);
    },
    [],
  );
  async function copy() {
    copyRequest.current?.abort();
    const request = new AbortController();
    copyRequest.current = request;
    try {
      await req('clipboard/copy', 'POST', { text }, request.signal);
      if (request.signal.aborted) return;
      onError('');
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1400);
    } catch (e) {
      if (!request.signal.aborted) onError(message(e));
    }
  }
  const label = copied ? '已复制' : link ? '复制链接' : '复制正文';
  const Icon = copied ? Check : link && style === 'label' ? Link2 : Copy;
  return (
    <button
      type="button"
      onClick={copy}
      title={label}
      className={'copy-action copy-' + style}
      aria-label={label}
      data-copied={copied}
    >
      {style === 'url' && (
        <>
          <Link2 />
          <span className="linktext">{text}</span>
        </>
      )}
      <Icon />
      <span className="copy-feedback" aria-live="polite">
        {label}
      </span>
    </button>
  );
}

type PreviewProps = {
  req: Request;
  id: string;
  initialEdit?: boolean;
  localOnly?: boolean;
  editable?: boolean;
  state?: State;
  onStateChange?: () => void;
  onDraftChange?: () => void;
  onOpenRecord?: (id: string) => void;
};

function canEditDetail(detail?: Detail) {
  const pending = detail?.pending_edit;
  return (
    !!detail?.collection &&
    !detail.item &&
    !detail.deleted &&
    (!!detail.has_full_detail || !!detail.edit_draft) &&
    (!pending || (pending.state === 'pending' && !pending.ever_sent))
  );
}

// Both quick search and the reading pane mount one instance per note.
export function useNote(props: PreviewProps) {
  const {
    id,
    req,
    localOnly,
    editable,
    onStateChange,
    onDraftChange,
    onOpenRecord,
  } = props;
  const [detail, setDetail] = useState<Detail>();
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [version, reload] = useState(0);
  const [editing, setEditing] = useState(false);
  const draftOpened = useRef(false);
  const requestedEdit = useRef(!!props.initialEdit);
  const refresh = () => reload((v) => v + 1);
  useEffect(() => {
    if (editing) return;
    window.addEventListener('spark-state', refresh);
    return () => window.removeEventListener('spark-state', refresh);
  }, [editing]);

  const [previewing, setPreviewing] = useState(false);
  useEffect(() => {
    if (editing) return;
    const c = new AbortController();
    let finished = false;
    setError('');
    const path = 'collections/' + id;
    function show(next: Detail, provisional: boolean) {
      if (c.signal.aborted || finished) return;
      if (!provisional) finished = true;
      setPreviewing(provisional);
      setDetail(next);
      const startEditing = requestedEdit.current && canEditDetail(next);
      if (!provisional || startEditing) requestedEdit.current = false;
      if (
        editable &&
        !next.deleted &&
        next.collection &&
        (next.edit_draft || startEditing) &&
        !draftOpened.current
      ) {
        draftOpened.current = true;
        // Freeze exactly the version that opened the draft, even if a
        // concurrent detail request resolves before the next render.
        c.abort();
        setEditing(true);
      }
    }
    // Fast responses need only one read. While the network stalls, the
    // existing local-only endpoint can supply a complete, editable copy.
    const fallback =
      !detail && !localOnly && editable
        ? setTimeout(() => {
            if (finished || c.signal.aborted) return;
            req<Detail>(path + '?local=1', 'GET', undefined, c.signal)
              .then((cached) => {
                if (
                  cached.collection &&
                  (cached.has_full_detail || cached.edit_draft)
                ) {
                  show(cached, true);
                }
              })
              // A cache miss is normal. The main request owns error reporting.
              .catch(() => {});
          }, 120)
        : undefined;
    req<Detail>(
      path + (localOnly ? '?local=1' : ''),
      'GET',
      undefined,
      c.signal,
    )
      .then((next) => show(next, false))
      .catch((e) => {
        if (c.signal.aborted) return;
        finished = true;
        setPreviewing(false);
        setDetail(undefined);
        setError(message(e));
      })
      .finally(() => clearTimeout(fallback));
    return () => {
      clearTimeout(fallback);
      c.abort();
    };
  }, [id, req, version, localOnly, editable, editing]);

  const { body, url } = detailText(detail ?? {});
  const canEdit = editable && !editing && canEditDetail(detail);

  function edit() {
    draftOpened.current = true;
    setActionError('');
    setEditing(true);
  }
  function changed(draftOnly = false) {
    setEditing(false);
    (draftOnly ? (onDraftChange ?? onStateChange) : onStateChange)?.();
    refresh();
  }
  function savedAsNew(outboxID: string, hasSibling: boolean) {
    onStateChange?.();
    if (!hasSibling && outboxID && onOpenRecord) onOpenRecord(outboxID);
    else refresh();
  }
  function openWeb() {
    req('window/web?id=' + id, 'POST').catch((e) => setActionError(message(e)));
  }

  return {
    ...props,
    detail,
    body,
    url,
    editing,
    canEdit,
    previewing,
    edit,
    changed,
    savedAsNew,
    refresh,
    error,
    actionError,
    setActionError,
    openWeb,
  };
}

type NoteView = ReturnType<typeof useNote>;

export function noteStatus(view: NoteView) {
  const d = view.detail;
  if (!d) return view.error ? '读取失败' : '正在读取…';
  if (view.error) return '未能刷新';
  if (d.deleted) return '云端已删除';
  if (view.editing) return '编辑中';
  if (view.previewing) return '本机副本 · 正在刷新';
  if (d.edit_draft) return '本机草稿 · 未提交';
  if (d.pending_edit) return editPhase[d.pending_edit.state];
  if (d.item) return phase[d.item.state];
  if (view.state?.session.expired) return '会话失效 · 已暂停';
  return d.offline ? '离线缓存' : '已同步';
}

function recordedAt(iso?: string) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const year =
    d.getFullYear() === new Date().getFullYear()
      ? ''
      : d.getFullYear() + ' 年 ';
  return (
    year +
    (d.getMonth() + 1) +
    ' 月 ' +
    d.getDate() +
    ' 日 · ' +
    d.toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  );
}

export type NoteNavigation = {
  onProject?: (id: string) => void;
  onTag?: (id: string) => void;
};

function NoteMeta({
  detail,
  onProject,
  onTag,
}: NoteNavigation & { detail: Detail }) {
  const { collection: col, item } = detail;
  const createdAt = col?.created_at ?? item?.created_at;
  const date = recordedAt(createdAt);
  const projects = col?.projects?.filter((p) => p.name && active(p.decision));
  const tags = col?.tags?.filter((t) => t.path && active(t.decision));
  if (!date && !projects?.length && !tags?.length) return null;
  if (!onProject && !onTag) {
    return (
      <div className="note-meta">
        {date && <time dateTime={createdAt}>{date}</time>}
        {!!projects?.length && (
          <span>项目 · {projects.map((p) => p.name).join('、')}</span>
        )}
        {!!tags?.length && (
          <span>标签 · {tags.map((t) => '#' + t.path).join('、')}</span>
        )}
      </div>
    );
  }
  return (
    <div className="note-meta">
      {date && <time dateTime={createdAt}>{date}</time>}
      {projects?.map(({ project_id: id, name }) => {
        const label = (
          <>
            <Folder className={projectToneClass(id)} />
            <span className="relation-name">{name}</span>
          </>
        );
        return onProject ? (
          <button
            type="button"
            key={id}
            title={'查看项目 · ' + name}
            onClick={() => onProject(id)}
          >
            {label}
          </button>
        ) : (
          <span key={id}>{label}</span>
        );
      })}
      {tags?.map(({ tag_id: id, path }) =>
        onTag ? (
          <button
            type="button"
            key={id}
            title={'查看标签 · ' + path}
            onClick={() => onTag(id)}
          >
            <span className="relation-name"># {path}</span>
          </button>
        ) : (
          <span key={id}># {path}</span>
        ),
      )}
    </div>
  );
}

// Accept only Spark document nodes. In particular a mark never becomes a
// navigation target in the local WebView.
function documentNode(node: DocNode, index: number): ReactNode {
  if (node.type === 'text') {
    let label: ReactNode = node.text;
    for (const mark of node.marks ?? []) {
      if (mark.type === 'bold') label = <strong>{label}</strong>;
      if (mark.type === 'highlight') label = <mark>{label}</mark>;
      if (mark.type === 'link') {
        const href = mark.attrs?.href;
        label = (
          <span className="note-reference" title={href}>
            {label}
          </span>
        );
      }
    }
    return <Fragment key={index}>{label}</Fragment>;
  }
  const children = node.content?.map(documentNode);
  switch (node.type) {
    case 'hardBreak':
      return <br key={index} />;
    case 'paragraph':
      return <p key={index}>{children?.length ? children : <br />}</p>;
    case 'bulletList':
      return <ul key={index}>{children}</ul>;
    case 'orderedList':
      return (
        <ol key={index} start={node.attrs?.start}>
          {children}
        </ol>
      );
    case 'listItem':
      return <li key={index}>{children}</li>;
    default:
      return <Fragment key={index}>{children}</Fragment>;
  }
}

function NoteText({ body, document }: { body: string; document?: DocNode }) {
  return (
    <div className="note-prose">
      {document?.type === 'doc'
        ? document.content?.map(documentNode)
        : body.split(/\r?\n\r?\n/).map((p, i) => <p key={i}>{p || <br />}</p>)}
    </div>
  );
}

function NoteDrafts({ view }: { view: NoteView }) {
  const {
    req,
    id,
    detail,
    state,
    canEdit,
    edit,
    changed,
    savedAsNew,
    onStateChange,
  } = view;
  if (!detail) return null;
  const { pending_edit: pending, edit_draft: draft, deleted } = detail;
  return (
    <>
      {draft &&
        (deleted ? (
          <DeletedDraftPanel
            req={req}
            id={id}
            draft={draft}
            onDiscarded={() => changed(true)}
            onSavedAsNew={(newID) => savedAsNew(newID, !!pending)}
          />
        ) : (
          <CollapsedDraftBanner
            req={req}
            id={id}
            draft={draft}
            onResumeEdit={edit}
            onDiscarded={() => changed(true)}
          />
        ))}
      {pending && (
        <EditStatusPanel
          req={req}
          id={id}
          edit={pending}
          state={state}
          deleted={!!deleted}
          canEditInline={!!canEdit}
          onStartEdit={edit}
          onResolved={() => changed()}
          onStateChange={onStateChange}
          onSavedAsNew={(newID) => savedAsNew(newID, !!draft)}
        />
      )}
    </>
  );
}

function NoteTitle({ title }: { title: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = heading.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () =>
      setLong(
        el.scrollHeight > parseFloat(getComputedStyle(el).lineHeight) * 3 + 1,
      );
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [title]);
  return (
    <>
      <h2 ref={heading} className={expanded ? '' : 'clamped-title'}>
        {title}
      </h2>
      {long && (
        <button
          type="button"
          className="title-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? '收起标题' : '展开完整标题'}
        </button>
      )}
    </>
  );
}

export function NoteDetail({
  view,
  compact,
  children,
  onProject,
  onTag,
}: NoteNavigation & {
  view: NoteView;
  compact?: boolean;
  children?: ReactNode;
}) {
  const {
    req,
    id,
    detail,
    error,
    refresh,
    editable,
    body,
    url,
    editing,
    canEdit,
    edit,
    changed,
    actionError,
    setActionError,
    openWeb,
    onDraftChange,
    onStateChange,
  } = view;
  const retry = error && (
    <Notice text={error}>
      <button type="button" onClick={refresh}>
        重试
      </button>
    </Notice>
  );
  if (!detail)
    return (
      <div className="detail-loading">
        {retry || <p role="status">正在读取…</p>}
      </div>
    );

  const {
    item,
    collection: col,
    pending_edit: pending,
    edit_draft: draft,
  } = detail;
  const deleted = detail.deleted && !col;
  const title =
    deleted && (pending || draft)
      ? pending
        ? pendingEditTitle(pending)
        : editDraftTitle(draft!)
      : col?.display_title ||
        item?.manual_title ||
        item?.raw_text?.split('\n')[0] ||
        (deleted ? '云端已删除' : '图片收藏');
  const attachments = col?.attachments ?? item?.attachments;
  const intent = item?.intent || col?.intent;
  return (
    <article className={compact ? 'detail detail-compact' : 'detail'}>
      {compact && <small>{noteStatus(view)}</small>}
      {!editing && (
        <>
          {compact ? <h2>{title}</h2> : <NoteTitle title={title} />}
          <NoteMeta detail={detail} onProject={onProject} onTag={onTag} />
        </>
      )}
      {retry}
      {children}
      {editable &&
        !item &&
        col &&
        !detail.has_full_detail &&
        !pending &&
        !draft && (
          <Notice text="离线缓存仅含摘要，联网打开完整详情后才可编辑（不能使用摘要替代全文）。">
            <button type="button" onClick={refresh}>
              重新加载
            </button>
          </Notice>
        )}
      {editing && col ? (
        <NoteEditor
          req={req}
          id={id}
          collection={col}
          pendingEdit={pending}
          editDraft={draft}
          plainEditable={
            draft ? draft.base_plain_editable : !!detail.plain_editable
          }
          onCancel={() => changed(true)}
          onDiscardDraft={() => changed(true)}
          onDraftChanged={onDraftChange ?? onStateChange}
          onSaved={() => changed()}
        />
      ) : (
        <NoteDrafts view={view} />
      )}
      {!!attachments?.length && (
        <div className="note-photos">
          {attachments.map((file) => (
            <ImageView
              key={file.id}
              req={req}
              id={file.id}
              owner={item?.id}
              name={file.filename}
            />
          ))}
        </div>
      )}
      {!editing && body && (
        <NoteText
          body={body}
          document={detail.plain_editable ? undefined : col?.document?.content}
        />
      )}
      {!editing && !body && !detail.has_full_detail && col?.excerpt && (
        <p className="multiline">{col.excerpt}</p>
      )}
      {url &&
        (compact ? (
          <p className="linktext">{url}</p>
        ) : (
          <CopyAction
            req={req}
            link
            style="url"
            text={url}
            onError={setActionError}
          />
        ))}
      {intent && !editing && (
        <div className="note-intent" aria-label="用途">
          <Bookmark aria-hidden="true" />
          <span>{intent}</span>
        </div>
      )}
      {col?.organization?.summary && (
        <section className="note-extras">
          <h3>整理摘要</h3>
          <p>{col.organization.summary}</p>
        </section>
      )}
      {!!col?.image_notes?.length && (
        <section className="note-extras">
          <h3>图片说明</h3>
          {col.image_notes.map((n, i) => (
            <p key={i}>{n.text}</p>
          ))}
        </section>
      )}
      {item && <Notice text={item.last_error_message} />}
      {compact && <Notice text={actionError} />}
      {compact && !editing && !deleted && (
        <div className="detail-actions">
          {canEdit && (
            <button type="button" onClick={edit}>
              <Pencil /> 编辑
            </button>
          )}
          {body && (
            <CopyAction req={req} text={body} onError={setActionError} />
          )}
          {url && (
            <CopyAction req={req} link text={url} onError={setActionError} />
          )}
          {col && (
            <button type="button" onClick={openWeb}>
              <BookOpen /> 在网页版打开 ↗
            </button>
          )}
        </div>
      )}
    </article>
  );
}

function QuickPreview(props: PreviewProps) {
  const view = useNote(props);
  return <NoteDetail view={view} compact />;
}

export function Preview(props: PreviewProps) {
  return <QuickPreview key={props.id} {...props} />;
}
