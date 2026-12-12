import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Cloud,
  CloudOff,
  Ellipsis,
  Maximize2,
  Minimize2,
  PencilLine,
  RotateCw,
} from 'lucide-react';
import type { Request } from './bridge';
import {
  CopyAction,
  NoteDetail,
  Notice,
  Tool,
  noteStatus,
  useNote,
  type NoteNavigation,
  type Preview,
} from './shared';

type Props = ComponentProps<typeof Preview> &
  NoteNavigation & {
    onBack: () => void;
    focused: boolean;
    obscured?: boolean;
    onToggleFocus: () => void;
    previous?: () => void;
    next?: () => void;
    position: number;
    total: number;
    onSync?: () => void;
    syncing?: boolean;
    children?: ReactNode;
  };

const faces = { song: '宋体', hei: '黑体' };
const tones = { milk: '米白', day: '亮白', moss: '青瓷', night: '夜读' };
type Preferences = {
  face: keyof typeof faces;
  tone: keyof typeof tones | 'auto';
  size: number;
};
const defaultPrefs: Preferences = { face: 'song', tone: 'auto', size: 17 };
const prefsKey = 'spark.desktop.reading';

function loadPreferences(): Preferences {
  try {
    const value = JSON.parse(localStorage.getItem(prefsKey) ?? '{}');
    const { face, tone, size } = value;
    if (
      Object.hasOwn(faces, face) &&
      (tone === 'auto' || Object.hasOwn(tones, tone)) &&
      Number.isInteger(size) &&
      size >= 15 &&
      size <= 23
    )
      return { face, tone, size };
  } catch {
    // A transient or non-persistent WebView can still use per-window settings.
  }
  return defaultPrefs;
}

function ReadingOptions({
  prefs,
  onChange,
}: {
  prefs: Preferences;
  onChange: (value: Preferences) => void;
}) {
  return (
    <>
      <div className="reader-option-title">字体</div>
      <div className="reader-faces">
        {(Object.keys(faces) as Preferences['face'][]).map((face) => (
          <button
            type="button"
            key={face}
            data-face={face}
            aria-pressed={prefs.face === face}
            onClick={() => onChange({ ...prefs, face })}
          >
            {faces[face]}
          </button>
        ))}
      </div>
      <div className="reader-size">
        <button
          type="button"
          aria-label="减小字号"
          disabled={prefs.size <= 15}
          onClick={() => onChange({ ...prefs, size: prefs.size - 1 })}
        >
          小
        </button>
        <output aria-label="字号">{prefs.size} pt</output>
        <button
          type="button"
          aria-label="增大字号"
          disabled={prefs.size >= 23}
          onClick={() => onChange({ ...prefs, size: prefs.size + 1 })}
        >
          大
        </button>
      </div>
      <div className="reader-option-title">
        阅读纸色
        <button
          type="button"
          aria-pressed={prefs.tone === 'auto'}
          onClick={() => onChange({ ...prefs, tone: 'auto' })}
        >
          跟随外观
        </button>
      </div>
      <div className="reader-tones">
        {(Object.keys(tones) as (keyof typeof tones)[]).map((tone) => (
          <button
            key={tone}
            type="button"
            aria-pressed={prefs.tone === tone}
            onClick={() => onChange({ ...prefs, tone })}
          >
            <i data-tone={tone}>{prefs.tone === tone && <Check />}</i>
            {tones[tone]}
          </button>
        ))}
      </div>
    </>
  );
}

// Keep only geometry in memory. The account's request object owns the marks,
// so a later session never restores the outgoing account's reading history.
type Place = {
  top: number;
  paragraph?: number;
  char?: number;
  offset?: number;
};
const marks = new WeakMap<Request, Map<string, Place>>();

function rememberPlace(scroll: HTMLElement, req: Request, id: string) {
  const list = marks.get(req) ?? new Map<string, Place>();
  if (!marks.has(req)) marks.set(req, list);
  list.delete(id);
  if (scroll.scrollTop <= 1) return;
  const place: Place = { top: scroll.scrollTop };
  const viewport = scroll.getBoundingClientRect();
  const prose = scroll.querySelector('.note-prose');
  if (prose) {
    const range = document.caretRangeFromPoint?.(
      prose.getBoundingClientRect().left + 10,
      viewport.top + Math.min(75, viewport.height / 5),
    );
    const node = range?.startContainer;
    const paragraph = node?.parentElement;
    if (
      range &&
      node?.nodeType === Node.TEXT_NODE &&
      paragraph?.parentElement === prose
    ) {
      const line = range.getBoundingClientRect();
      if (line.height) {
        place.paragraph = Array.prototype.indexOf.call(
          prose.children,
          paragraph,
        );
        place.char = range.startOffset;
        place.offset = line.top - viewport.top;
      }
    }
  }
  if (list.size >= 60) list.delete(list.keys().next().value!);
  list.set(id, place);
}

function restorePlace(scroll: HTMLElement, req: Request, id: string) {
  const place = marks.get(req)?.get(id);
  if (!place || !scroll.clientHeight) return;
  const { paragraph, char, offset, top } = place;
  if (paragraph !== undefined && char !== undefined && offset !== undefined) {
    const node =
      scroll.querySelector('.note-prose')?.children[paragraph]?.firstChild;
    if (
      node?.nodeType === Node.TEXT_NODE &&
      (node.textContent?.length ?? 0) >= char
    ) {
      const range = document.createRange();
      range.setStart(node, char);
      range.collapse(true);
      const line = range.getBoundingClientRect();
      if (line.height) {
        scroll.scrollTop +=
          line.top - scroll.getBoundingClientRect().top - offset;
        return;
      }
    }
  }
  scroll.scrollTop = top;
}

export function ReadingPane(props: Props) {
  const [prefs, setPrefs] = useState(loadPreferences);
  function changePrefs(value: Preferences) {
    setPrefs(value);
    try {
      localStorage.setItem(prefsKey, JSON.stringify(value));
    } catch {
      // Fall back to the preferences already active in this window.
    }
  }
  return (
    <ReadingPage
      key={props.id}
      {...props}
      prefs={prefs}
      changePrefs={changePrefs}
    />
  );
}

function ReadingPage(
  props: Props & {
    prefs: Preferences;
    changePrefs: (value: Preferences) => void;
  },
) {
  const {
    prefs,
    changePrefs,
    focused,
    onToggleFocus,
    onBack,
    previous,
    next,
    position,
    total,
    onSync,
    syncing,
    children,
    onProject,
    onTag,
    id,
    req,
  } = props;
  const view = useNote(props);
  const {
    body,
    url,
    detail,
    canEdit,
    editing,
    edit,
    actionError,
    setActionError,
  } = view;
  const [popup, setPopup] = useState<'type' | 'more'>();
  const popupID = useId();
  const menu = useRef<HTMLDivElement>(null);
  const openedByKey = useRef(false);
  const paper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const ready = !!detail;
  const restoredTop = useRef<number | null>(null);
  const status = noteStatus(view);
  const offline = detail?.offline || props.localOnly || !!view.error;
  const StateIcon = syncing
    ? RotateCw
    : offline
      ? CloudOff
      : status === '已同步'
        ? Cloud
        : RotateCw;
  const syncLabel = syncing ? '同步中' : status;
  const syncContent = (
    <>
      <i>
        <StateIcon className={syncing ? 'spinning' : undefined} />
        {StateIcon === Cloud && <Check />}
      </i>
      <span>{syncLabel}</span>
    </>
  );

  const restore = useCallback(() => {
    const area = paper.current;
    if (!area || !ready || editing) return;
    restorePlace(area, req, id);
    // WebKit can deliver scroll after the next font/width change. Do not
    // replace the user's anchor with our own intermediate scroll position.
    restoredTop.current = area.scrollTop;
  }, [ready, editing, req, id]);

  useLayoutEffect(() => {
    const area = paper.current!;
    if (!ready) return;
    if (editing || !marks.get(req)?.has(id)) area.scrollTop = 0;
    if (editing || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(restore);
    observer.observe(area);
    if (area.firstElementChild) observer.observe(area.firstElementChild);
    return () => observer.disconnect();
  }, [id, req, editing, ready, restore]);

  useLayoutEffect(restore, [restore, focused, prefs.face, prefs.size]);

  useEffect(() => {
    if (!popup) return;
    if (openedByKey.current) {
      menu.current
        ?.querySelector<HTMLButtonElement>('button:not(:disabled)')
        ?.focus();
    }
    const closeOutside = (event: Event) => {
      const node = event.target as Node;
      if (trigger.current?.contains(node) || menu.current?.contains(node))
        return;
      setPopup(undefined);
    };
    const closeEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      setPopup(undefined);
      trigger.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('focusin', closeOutside);
    document.addEventListener('keydown', closeEscape, true);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('focusin', closeOutside);
      document.removeEventListener('keydown', closeEscape, true);
    };
  }, [popup]);

  function popupTrigger(which: 'type' | 'more') {
    return {
      'aria-haspopup': 'dialog' as const,
      'aria-expanded': popup === which,
      'aria-controls': popup === which ? popupID : undefined,
      onClick: (e: React.MouseEvent<HTMLButtonElement>) => {
        trigger.current = e.currentTarget;
        openedByKey.current = e.detail === 0;
        setPopup(popup === which ? undefined : which);
      },
    };
  }

  return (
    <section
      className="reading-pane"
      inert={props.obscured}
      aria-label="阅读笔记"
      data-focused={focused}
      data-face={prefs.face}
      data-tone={prefs.tone}
      style={{ '--reader-size': prefs.size + 'px' } as CSSProperties}
    >
      <header className="reader-tools">
        <button
          type="button"
          className="reader-back"
          title="返回列表 · Esc"
          onClick={onBack}
        >
          <ChevronLeft />
          返回
        </button>
        <button
          type="button"
          className="reader-focus"
          onClick={onToggleFocus}
          title={focused ? '退出专注阅读 · F' : '专注阅读 · F'}
          aria-label={focused ? '退出专注' : '专注'}
          aria-pressed={focused}
        >
          {focused ? <Minimize2 /> : <Maximize2 />}
          <span>{focused ? '退出专注' : '专注'}</span>
        </button>
        <div className="reader-actions">
          <Tool
            label="字体、字号与纸色"
            className="reader-type"
            {...popupTrigger('type')}
          >
            Aa
          </Tool>
          {ready && !editing && !detail.deleted && (
            <>
              <i className="reader-rule" />
              {body && (
                <CopyAction
                  req={req}
                  style="icon"
                  text={body}
                  onError={setActionError}
                />
              )}
              {(detail.collection || url) && (
                <Tool label="更多操作" {...popupTrigger('more')}>
                  <Ellipsis />
                </Tool>
              )}
              {canEdit && (
                <button type="button" className="reader-edit" onClick={edit}>
                  <PencilLine />
                  {detail.edit_draft ? '继续编辑' : '编辑'}
                </button>
              )}
            </>
          )}
        </div>
        {popup && (
          <div
            className={'reader-popover reader-popover-' + popup}
            role="dialog"
            id={popupID}
            ref={menu}
            aria-label={popup === 'type' ? '阅读设置' : '笔记操作'}
          >
            {popup === 'type' ? (
              <ReadingOptions prefs={prefs} onChange={changePrefs} />
            ) : (
              <>
                {url && (
                  <CopyAction
                    req={req}
                    link
                    text={url}
                    onError={setActionError}
                  />
                )}
                {detail?.collection && (
                  <button
                    type="button"
                    onClick={() => {
                      setPopup(undefined);
                      view.openWeb();
                    }}
                  >
                    <BookOpen /> 在网页版打开 ↗
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </header>
      {actionError && (
        <Notice text={actionError}>
          <button type="button" onClick={() => setActionError('')}>
            知道了
          </button>
        </Notice>
      )}
      <div
        className="reading-paper"
        ref={paper}
        tabIndex={0}
        role="region"
        aria-label="笔记内容"
        onScroll={(e) => {
          if (
            !ready ||
            editing ||
            restoredTop.current === e.currentTarget.scrollTop
          )
            return;
          restoredTop.current = null;
          rememberPlace(e.currentTarget, req, id);
        }}
      >
        <NoteDetail view={view} onProject={onProject} onTag={onTag}>
          {children}
        </NoteDetail>
      </div>
      <footer className="reader-footer">
        {onSync && !props.localOnly ? (
          <button
            type="button"
            className="reader-status"
            onClick={onSync}
            disabled={syncing}
            title={syncLabel + ' · 立即同步'}
          >
            {syncContent}
          </button>
        ) : (
          <span className="reader-status">{syncContent}</span>
        )}
        {position > 0 && total > 0 && (
          <nav aria-label="切换笔记">
            <Tool
              label="上一篇"
              title="上一篇 · ↑"
              disabled={!previous}
              onClick={previous}
            >
              <ChevronLeft />
            </Tool>
            <span aria-live="polite">
              {position} / {total}
            </span>
            <Tool
              label="下一篇"
              title="下一篇 · ↓"
              disabled={!next}
              onClick={next}
            >
              <ChevronRight />
            </Tool>
          </nav>
        )}
      </footer>
    </section>
  );
}
