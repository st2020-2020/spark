import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import {
  ArrowUpRight,
  BookOpen,
  Camera,
  Check,
  Clipboard,
  Ellipsis,
  Folder,
  Hash,
  Image as Picture,
  Link2,
  NotebookPen,
  Search as Lens,
  X,
} from 'lucide-react';
import {
  detectURL,
  fileImage,
  message,
  type Choice,
  type FileImage as ImageFile,
  type Request,
  type State,
  type Outbox,
} from './bridge';
import { Notice, Tool } from './shared';
import { Brand } from './Brand';
import { Login } from './Login';
import { projectToneClass } from '../../../web/src/lib/projectTone';
import { Search } from './Search';

type InlineCapture = {
  editor: RefObject<HTMLTextAreaElement | null>;
  projects: Choice[];
  tags: Choice[];
  search: () => void;
  openRecord: (id: string) => void;
  onSaved?: () => void;
};

type Mention = {
  kind: '@' | '#';
  term: string;
  // Only typed @/# mentions own a range in the user's text.
  range?: { start: number; end: number };
};

function validLink(value: string) {
  if (!/^https?:\/\/[^\s/]+/i.test(value) || /[\s\\]/u.test(value))
    return false;
  try {
    const u = new URL(value);
    return !!u.hostname && !u.username && !u.password;
  } catch {
    return false;
  }
}

function fitText(el: HTMLTextAreaElement) {
  if (!el.offsetWidth) return;
  el.style.height = 'auto';
  if (el.value) el.style.height = Math.min(220, el.scrollHeight) + 'px';
}

export function Capture({
  req,
  state,
  inline,
}: {
  req: Request;
  state: State;
  inline?: InlineCapture;
}) {
  const floating = !inline;
  const [collapsed, setCollapsed] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);
  const signingIn = loginOpen && !!state.session.expired;
  const [text, write] = useState(''),
    [intent, purpose] = useState(''),
    [showIntent, expand] = useState(false),
    [images, attach] = useState<ImageFile[]>([]),
    [removed, removeURL] = useState(''),
    [manualURL, setManualURL] = useState(''),
    [urlDraft, editURL] = useState<string | null>(null),
    [urlError, setURLError] = useState(''),
    [search, find] = useState(false);
  const [projects, setProjects] = useState<Choice[]>([]),
    [tags, setTags] = useState<Choice[]>([]),
    [projectIDs, pickP] = useState<string[]>([]),
    [tagIDs, pickT] = useState<string[]>([]);
  const [clip, setClip] = useState<{
      image?: string;
      text?: string;
      available: boolean;
      change_count?: number;
    }>(),
    [err, bad] = useState(''),
    [busy, saving] = useState(false),
    [drag, dragging] = useState(false),
    [last, saved] = useState<{ id: string; at: number }>();
  const [mention, suggest] = useState<Mention | null>(null),
    [active, select] = useState(0);
  const choicesID = useId();
  const urlErrorID = useId();
  const urlInput = useRef<HTMLInputElement>(null);
  const chooser = useRef<HTMLElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  const caret = useRef<number | null>(null);
  const panelEditor = useRef<HTMLTextAreaElement>(null),
    editor = inline?.editor ?? panelEditor,
    picker = useRef<HTMLInputElement>(null),
    root = useRef<HTMLDivElement>(null),
    requestedHeight = useRef(0),
    resizeRequest = useRef(Promise.resolve()),
    reading = useRef(0),
    [importing, setImporting] = useState(false),
    pending = useRef(false),
    incoming = useRef<ImageFile[]>([]),
    ime = useRef(false);
  const url = detectURL(text);
  const edits = useRef(0);
  const dismissed = useRef<number | undefined>(undefined);
  const linked = manualURL || (url !== removed ? url : '');
  const toSave = (urlDraft ?? linked).trim();
  const availableProjects = inline?.projects ?? projects;
  const availableTags = inline?.tags ?? tags;
  const hasDraft = !!(
    text.trim() ||
    toSave ||
    intent.trim() ||
    images.length ||
    projectIDs.length ||
    tagIDs.length
  );
  const expanded = floating || !collapsed || hasDraft;
  const canSave = !!(text.trim() || images.length || toSave);
  const waiting = (state.counts.local_saved || 0) + (state.counts.syncing || 0);
  const status = [
    waiting > 0 && `${waiting} 条待同步`,
    !!state.counts.needs_review && `${state.counts.needs_review} 条需核对`,
  ]
    .filter(Boolean)
    .join(' · ');
  const openSearch = () => {
    suggest(null);
    if (inline) inline.search();
    else find(true);
  };
  const term = mention?.term.trim().toLowerCase();
  const matches = !mention
    ? []
    : (mention.kind === '@' ? availableProjects : availableTags).filter(
        (c) =>
          (mention.kind !== '@' || !c.state || c.state === 'active') &&
          (!term || c.name.toLowerCase().includes(term)),
      );
  const choices = mention?.range ? matches.slice(0, 6) : matches;
  const choiceName = mention?.kind === '@' ? '项目' : '标签';
  const current = active < choices.length ? active : 0;
  function toggleChoices(kind: Mention['kind']) {
    suggest(
      mention?.kind === kind && !mention.range ? null : { kind, term: '' },
    );
    select(0);
  }
  function closeChoices() {
    suggest(null);
    editor.current?.focus();
  }
  function changed(v: string, pos: number) {
    edits.current++;
    if (clip?.available) dismiss();
    write(v);
    const m = /(?:^|\s)([@#])([^\s@#]*)$/u.exec(v.slice(0, pos));
    suggest(
      m && !ime.current
        ? {
            kind: m[1] as Mention['kind'],
            term: m[2],
            range: { start: pos - m[2].length - 1, end: pos },
          }
        : null,
    );
    select(0);
  }
  function choose(c: Choice) {
    if (!mention) return;
    const pick = mention.kind === '@' ? pickP : pickT;
    pick((prev) => (prev.includes(c.id) ? prev : [...prev, c.id]));
    if (mention.range) {
      const { start, end } = mention.range;
      caret.current = start;
      write(text.slice(0, start) + text.slice(end));
    }
    closeChoices();
  }
  function checkLink() {
    if (urlDraft === null || !toSave) return true;
    if (Array.from(toSave).length > 4096)
      setURLError('网址长度不能超过 4,096 字符。');
    else if (!validLink(toSave)) setURLError('请输入有效的 HTTP(S) 网址。');
    else return true;
    urlInput.current?.focus();
    return false;
  }
  function finishLink(cancel = false) {
    if (!cancel) {
      if (!checkLink()) return;
      setManualURL(toSave === url ? '' : toSave);
      removeURL(toSave ? '' : url);
    }
    editURL(null);
    setURLError('');
    editor.current?.focus();
  }
  function push(files: ImageFile[]) {
    attach((prev) => {
      if (prev.length + files.length > 9) {
        bad('单条收藏最多附带 9 张图片。');
        return prev;
      }
      return [...prev, ...files];
    });
  }
  async function add(files: File[]) {
    if (pending.current || !files.length) return;
    reading.current++;
    setImporting(true);
    try {
      if (images.length + files.length > 9)
        throw new Error('单条收藏最多附带 9 张图片。');
      push(await Promise.all(files.map(fileImage)));
    } catch (e) {
      bad(message(e));
    } finally {
      reading.current--;
      setImporting(reading.current > 0);
    }
  }
  const append = (value: string) => {
    suggest(null);
    write((v) => (v ? v + '\n' : '') + value);
    editor.current?.focus();
  };
  function dismiss(sample = clip) {
    setClip(undefined);
    if (sample?.change_count === undefined) return;
    dismissed.current = sample.change_count;
    void req('clipboard/dismiss', 'POST', {
      change_count: sample.change_count,
    }).catch((e) => bad(message(e)));
  }
  function takeClip() {
    if (clip?.image)
      push([
        { filename: '剪贴板.png', mime: 'image/png', data_b64: clip.image },
      ]);
    else if (clip?.text) append(clip.text);
    dismiss();
  }
  useLayoutEffect(() => {
    const el = editor.current;
    if (!el) return;
    if (caret.current !== null) {
      el.setSelectionRange(caret.current, caret.current);
      caret.current = null;
    }
    fitText(el);
  }, [text, search, signingIn, expanded, editor]);
  useLayoutEffect(() => {
    const el = editor.current;
    if (!el || floating || typeof ResizeObserver === 'undefined') return;
    let width = el.offsetWidth;
    const observer = new ResizeObserver(() => {
      if (width === el.offsetWidth) return;
      width = el.offsetWidth;
      fitText(el);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [editor, floating]);
  useLayoutEffect(() => {
    if (mention && !mention.range) {
      chooser.current?.scrollIntoView({ block: 'nearest' });
    }
    activeOption.current?.scrollIntoView({ block: 'nearest' });
  }, [current, mention]);
  useLayoutEffect(() => {
    const el = root.current;
    if (!floating || !el) return;
    const resize = () => {
      // Measure natural content independently of the screen-constrained viewport. Children
      // can temporarily extend scrollHeight beyond the actual paper edge.
      const height = el.offsetHeight;
      if (!height || height === requestedHeight.current) return;
      requestedHeight.current = height;
      // While the panel reopens, a late compact size must not overwrite the error layout.
      resizeRequest.current = resizeRequest.current.then(async () => {
        if (height !== requestedHeight.current) return;
        try {
          await req('window/resize?height=' + height, 'POST');
        } catch {
          if (requestedHeight.current === height) requestedHeight.current = 0;
        }
      });
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    const viewport = el.parentElement;
    if (err && viewport && el.offsetHeight > viewport.clientHeight) {
      el.querySelector('.notice')?.scrollIntoView({ block: 'nearest' });
    }
    return () => observer.disconnect();
  }, [req, floating, err]);
  useEffect(() => {
    if (!floating) return;
    let live = true;
    async function load() {
      try {
        const [p, t] = await Promise.all([
          req<Choice[]>('projects'),
          req<Choice[]>('tags'),
        ]);
        if (live) {
          setProjects(p);
          setTags(t);
        }
      } catch (e) {
        if (live) bad(message(e));
      }
    }
    let latestSample = 0;
    function refresh() {
      if (document.visibilityState === 'hidden') return;
      const request = ++latestSample;
      const before = edits.current;
      req<typeof clip>('clipboard')
        .then((v) => {
          if (!live || request !== latestSample) return;
          if (v?.available && before !== edits.current) {
            dismiss(v);
            return;
          }
          if (
            v?.available &&
            v.change_count !== undefined &&
            v.change_count === dismissed.current
          )
            return;
          setClip(v);
        })
        .catch(() => {});
    }
    function show() {
      void load();
      refresh();
      requestAnimationFrame(() => editor.current?.focus());
      saved((v) => (v && Date.now() - v.at < 3000 ? v : undefined));
    }
    const image = (evt: Event) => {
      const d = (evt as CustomEvent).detail;
      if (d.account === state.session.account_id) {
        find(false);
        bad('');
        const screenshot = {
          filename: d.filename,
          data_b64: d.data,
          mime: 'image/png',
        };
        // Native shortcuts keep working while the submitted sheet is frozen.
        if (pending.current) {
          if (incoming.current.length < 9) incoming.current.push(screenshot);
          else bad('单条收藏最多附带 9 张图片。');
        } else push([screenshot]);
      }
    };
    const error = (evt: Event) => {
      find(false);
      bad((evt as CustomEvent<string>).detail);
    };
    show();
    const timer = setInterval(refresh, 1500);
    window.addEventListener('spark-show', show);
    window.addEventListener('spark-image', image);
    window.addEventListener('spark-error', error);
    window.addEventListener('spark-state', load);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener('spark-show', show);
      window.removeEventListener('spark-image', image);
      window.removeEventListener('spark-error', error);
      window.removeEventListener('spark-state', load);
    };
  }, [req, state.session.account_id, floating, editor]);
  async function save() {
    if (pending.current || reading.current || !canSave || !checkLink()) return;
    pending.current = true;
    saving(true);
    bad('');
    try {
      const result = await req<{ item: Outbox }>('capture', 'POST', {
        raw_text: text,
        intent,
        original_url: toSave,
        suppress_url: !toSave,
        project_ids: projectIDs,
        tag_ids: tagIDs,
        attachments: images.map(({ filename, data_b64 }) => ({
          filename,
          data_b64,
        })),
      });
      write('');
      purpose('');
      attach([]);
      pickP([]);
      pickT([]);
      removeURL('');
      setManualURL('');
      editURL(null);
      setURLError('');
      expand(false);
      suggest(null);
      saved({ id: result.item.id, at: Date.now() });
      if (floating && !incoming.current.length)
        await req('window/hide', 'POST');
      else inline?.onSaved?.();
    } catch (e) {
      bad(message(e));
    } finally {
      if (incoming.current.length) {
        push(incoming.current);
        incoming.current = [];
        requestAnimationFrame(() => editor.current?.focus());
      }
      pending.current = false;
      saving(false);
    }
  }
  useEffect(() => {
    if (!last) return;
    const timeout = setTimeout(
      () => saved(undefined),
      Math.max(0, last.at + 3000 - Date.now()),
    );
    return () => clearTimeout(timeout);
  }, [last]);
  function leaveLogin() {
    setLoginOpen(false);
    requestAnimationFrame(() => editor.current?.focus());
  }
  function leaveSearch() {
    find(false);
    requestAnimationFrame(() => editor.current?.focus());
  }
  const content = (
    <div
      ref={root}
      className={floating ? 'panel-content' : 'inline-capture'}
      data-expanded={expanded}
      onFocus={() => setCollapsed(false)}
      onCompositionStart={() => (ime.current = true)}
      onCompositionEnd={() => (ime.current = false)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229 || ime.current)
          return;
        if (signingIn) {
          if (e.key === 'Escape') leaveLogin();
          return;
        }
        if (e.metaKey && e.key.toLowerCase() === 'k') {
          e.preventDefault();
          e.stopPropagation();
          search ? leaveSearch() : openSearch();
        } else if (floating && e.metaKey && e.key.toLowerCase() === 'o') {
          e.preventDefault();
          void req('window/main', 'POST').catch((e) => bad(message(e)));
        } else if (
          !search &&
          !e.metaKey &&
          !e.ctrlKey &&
          mention &&
          choices.length &&
          (e.target === editor.current ||
            (e.target as HTMLElement).getAttribute('role') === 'combobox') &&
          ['ArrowUp', 'ArrowDown', 'Enter'].includes(e.key)
        ) {
          e.preventDefault();
          if (e.key === 'Enter') choose(choices[current]);
          else
            select(
              (current + choices.length + (e.key === 'ArrowDown' ? 1 : -1)) %
                choices.length,
            );
        } else if (e.key === 'Escape') {
          e.stopPropagation();
          if (mention) closeChoices();
          else if (urlDraft !== null && e.target === urlInput.current) {
            if (!toSave || validLink(toSave)) finishLink(!toSave);
            else editor.current?.focus();
          } else if (floating && !search) void req('window/hide', 'POST');
          else if (inline && !hasDraft && !importing) {
            expand(false);
            setCollapsed(true);
            if (document.activeElement instanceof HTMLElement)
              document.activeElement.blur();
          }
        } else if (!search && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          void save();
        } else if (e.target === urlInput.current && e.key === 'Enter') {
          e.preventDefault();
          finishLink();
        } else if (
          e.key === 'Tab' &&
          !e.shiftKey &&
          clip?.available &&
          e.target === editor.current
        ) {
          e.preventDefault();
          takeClip();
        }
      }}
    >
      {signingIn ? (
        <>
          <Login state={state} onSuccess={leaveLogin} />
          <button className="return-to-capture" onClick={leaveLogin}>
            返回随手记
          </button>
        </>
      ) : search ? (
        <Search
          req={req}
          back={leaveSearch}
          localOnly={state.session.expired}
        />
      ) : (
        <fieldset
          className="capture-sheet"
          disabled={busy}
          onDragOver={(e) => {
            e.preventDefault();
            dragging(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node))
              dragging(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            dragging(false);
            if (pending.current) return;
            setCollapsed(false);
            if (e.dataTransfer.files.length)
              void add([...e.dataTransfer.files]);
            else
              append(
                e.dataTransfer.getData('text/uri-list') ||
                  e.dataTransfer.getData('text/plain'),
              );
          }}
        >
          {floating && (
            <div className="panel-top">
              <Brand compact />
              <strong>随手记</strong>
              <button aria-label="快搜 ⌘K" onClick={openSearch}>
                <Lens />
                <kbd>⌘K</kbd>
              </button>
              <button
                onClick={() =>
                  req('window/main', 'POST').catch((e) => bad(message(e)))
                }
              >
                <BookOpen />
                打开手帐 <kbd>⌘O</kbd>
              </button>
            </div>
          )}
          <textarea
            ref={editor}
            aria-label="记录灵感"
            className="capture-editor resize-none"
            placeholder="此刻，想记下什么？"
            rows={1}
            value={text}
            disabled={busy}
            aria-controls={
              mention?.range && choices.length ? choicesID : undefined
            }
            aria-activedescendant={
              mention?.range && choices.length
                ? choicesID + '-' + current
                : undefined
            }
            onCompositionStart={() => {
              ime.current = true;
              suggest(null);
            }}
            onCompositionEnd={(e) => {
              ime.current = false;
              changed(e.currentTarget.value, e.currentTarget.selectionStart);
            }}
            onChange={(e) => {
              if (e.target.value === '/' && !text && !ime.current) {
                openSearch();
                return;
              }
              changed(e.target.value, e.target.selectionStart);
            }}
            onSelect={(e) => {
              if (
                mention?.range &&
                e.currentTarget.selectionStart !== mention.range.end
              ) {
                suggest(null);
              }
            }}
            onPaste={(e) => {
              if (e.clipboardData.files.length) {
                e.preventDefault();
                void add([...e.clipboardData.files]);
              }
            }}
          />
          {clip?.available && (
            <div className="capsule">
              <button onClick={takeClip}>
                <Clipboard />
                <span>{clip.image ? '刚复制的图片' : clip.text}</span>
                <kbd>Tab</kbd>
              </button>
              <Tool label="忽略剪贴板建议" onClick={() => dismiss()}>
                <X />
              </Tool>
            </div>
          )}
          {urlDraft !== null && (
            <div className="capture-link">
              <Link2 aria-hidden="true" />
              <input
                ref={urlInput}
                autoFocus
                aria-label="网址"
                aria-invalid={!!urlError}
                aria-describedby={urlError ? urlErrorID : undefined}
                type="url"
                placeholder="https://"
                spellCheck={false}
                autoComplete="off"
                value={urlDraft}
                onChange={(e) => {
                  editURL(e.target.value);
                  setURLError('');
                }}
              />
              <Tool label="确认网址" onClick={() => finishLink()}>
                <Check />
              </Tool>
              <Tool label="取消编辑网址" onClick={() => finishLink(true)}>
                <X />
              </Tool>
            </div>
          )}
          <Notice id={urlErrorID} text={urlError} />
          <div className="chips">
            {!showIntent && !!intent.trim() && (
              <button
                className="chip"
                onClick={() => expand(true)}
                title="编辑用途"
              >
                <span className="chip-label">用途 · {intent}</span>
              </button>
            )}
            {linked && urlDraft === null && (
              <button
                className="chip"
                aria-label="移除网址关联"
                title={'移除网址关联 · ' + linked}
                onClick={() => {
                  setManualURL('');
                  removeURL(url);
                }}
              >
                <Link2 />
                <span className="chip-label">{new URL(linked).hostname}</span>
                <X />
              </button>
            )}
            {[
              ...projectIDs.map((id) => ({ id, p: true })),
              ...tagIDs.map((id) => ({ id, p: false })),
            ].map(({ id, p }) => (
              <button
                className={'chip ' + (p ? 'washi ' + projectToneClass(id) : '')}
                key={(p ? '@' : '#') + id}
                title={p ? '移除项目' : '移除标签'}
                onClick={() =>
                  (p ? pickP : pickT)((ids) => ids.filter((x) => x !== id))
                }
              >
                <span className="chip-label">
                  {p ? '@' : '#'}{' '}
                  {(p ? availableProjects : availableTags).find(
                    (t) => t.id === id,
                  )?.name || (p ? '项目' : '标签')}
                </span>
                <X />
              </button>
            ))}
          </div>
          {images.length > 0 && (
            <div className="thumbs">
              {images.map((f, i) => (
                <button
                  key={i}
                  aria-label={'移除 ' + f.filename}
                  onClick={() => attach(images.filter((_, n) => i !== n))}
                >
                  <img
                    src={'data:' + f.mime + ';base64,' + f.data_b64}
                    alt={f.filename}
                  />
                  <X />
                </button>
              ))}
            </div>
          )}
          {showIntent && (
            <input
              className="intent"
              autoFocus
              aria-label="用途"
              value={intent}
              onChange={(e) => purpose(e.target.value)}
              placeholder="补一句用途，方便归类…"
            />
          )}
          {mention && (choices.length > 0 || !mention.range) && (
            <section ref={chooser} className="choices">
              {!mention.range && (
                <div className="choice-search">
                  <Lens aria-hidden="true" />
                  <input
                    key={mention.kind}
                    autoFocus
                    role="combobox"
                    placeholder={'查找' + choiceName}
                    aria-label={'查找' + choiceName}
                    aria-expanded="true"
                    aria-controls={choicesID}
                    aria-activedescendant={
                      choices.length ? choicesID + '-' + current : undefined
                    }
                    autoComplete="off"
                    value={mention.term}
                    onChange={(e) => {
                      suggest({ ...mention, term: e.target.value });
                      select(0);
                    }}
                  />
                  <Tool
                    label={'关闭' + choiceName + '选择'}
                    onClick={closeChoices}
                  >
                    <X />
                  </Tool>
                </div>
              )}
              <div
                role="listbox"
                id={choicesID}
                aria-label={'选择' + choiceName}
              >
                {choices.map((c, i) => (
                  <button
                    key={c.id}
                    role="option"
                    id={choicesID + '-' + i}
                    ref={i === current ? activeOption : undefined}
                    aria-selected={i === current}
                    tabIndex={-1}
                    aria-label={mention.kind + ' ' + c.name}
                    onClick={() => choose(c)}
                  >
                    {mention.kind === '@' ? (
                      <Folder className={'tone ' + projectToneClass(c.id)} />
                    ) : (
                      <Hash />
                    )}
                    <span>{c.name}</span>
                    {(mention.kind === '@' ? projectIDs : tagIDs).includes(
                      c.id,
                    ) && <Check />}
                  </button>
                ))}
              </div>
              {!choices.length && (
                <p role="status">
                  {term ? '没有匹配的' : '暂无可选'}
                  {choiceName}
                </p>
              )}
            </section>
          )}
          {text.length + intent.length > 40000 && (
            <small>{Array.from(text + intent).length} / 50,000</small>
          )}
          {last && Date.now() - last.at < 3000 && (
            <button
              className="capture-receipt"
              onClick={() =>
                inline
                  ? inline.openRecord(last.id)
                  : req('window/main?id=' + last.id, 'POST').catch((e) =>
                      bad(message(e)),
                    )
              }
            >
              <NotebookPen />
              本机已收下 · 查看刚才的记录 <ArrowUpRight />
            </button>
          )}
          <Notice text={err}>
            {err.includes('屏幕录制') && (
              <button
                type="button"
                onClick={() =>
                  req('window/settings', 'POST').catch((e) => bad(message(e)))
                }
              >
                前往系统设置
              </button>
            )}
          </Notice>
          {floating && (status || state.session.expired) && (
            <div className="capture-status">
              {state.session.expired && (
                <>
                  同步已暂停
                  <button onClick={() => setLoginOpen(true)}>重新登录</button>
                </>
              )}
              {status && <small role="status">{status}</small>}
            </div>
          )}
          {expanded && (
            <div className="toolbar">
              {floating && (
                <Tool
                  label="选区截屏"
                  onClick={() => {
                    bad('');
                    void req('window/screenshot', 'POST').catch((e) =>
                      bad(message(e)),
                    );
                  }}
                >
                  <Camera />
                </Tool>
              )}
              <Tool label="添加图片" onClick={() => picker.current?.click()}>
                <Picture />
              </Tool>
              <input
                ref={picker}
                hidden
                type="file"
                multiple
                accept="image/png,image/jpeg,image/webp,image/gif"
                onChange={(e) => {
                  void add([...(e.target.files || [])]);
                  e.target.value = '';
                }}
              />
              <Tool
                label={linked ? '编辑网址' : '添加网址'}
                aria-expanded={urlDraft !== null}
                onClick={() => {
                  suggest(null);
                  if (urlDraft === null) editURL(linked);
                  else finishLink();
                }}
              >
                <Link2 />
              </Tool>
              <span className="tool-divider" />
              <button
                aria-label="选择项目"
                title="选择项目 · @"
                aria-expanded={mention?.kind === '@'}
                onClick={() => toggleChoices('@')}
              >
                <Folder />
                <span>项目</span>
              </button>
              <button
                aria-label="选择标签"
                title="选择标签 · #"
                aria-expanded={mention?.kind === '#'}
                onClick={() => toggleChoices('#')}
              >
                <Hash />
                <span>标签</span>
              </button>
              <Tool
                label="用途"
                title={showIntent ? '收起用途' : intent || '添加用途'}
                aria-expanded={showIntent}
                onClick={() => {
                  suggest(null);
                  expand(!showIntent);
                }}
              >
                <Ellipsis />
              </Tool>
              <button
                className="primary save"
                disabled={busy || importing || !canSave}
                onClick={save}
              >
                {busy ? '保存中' : importing ? '读取中' : '收下'} <kbd>⌘ ↵</kbd>
              </button>
            </div>
          )}
          {drag && (
            <div className="drop">松手加入这条随手记（最多 9 张图）</div>
          )}
        </fieldset>
      )}
    </div>
  );
  return floating ? <div className="panel">{content}</div> : content;
}
