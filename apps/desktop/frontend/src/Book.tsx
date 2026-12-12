import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useRef,
  type CSSProperties,
} from 'react';
import {
  Archive,
  BookOpen,
  Check,
  ChevronRight,
  Cloud,
  CloudOff,
  Folders,
  Hash,
  Inbox,
  PanelLeft,
  RefreshCw,
  Search,
  Settings,
  SquarePen,
  X,
} from 'lucide-react';
import {
  editPhase,
  flushLocalDrafts,
  formatShortcut,
  message,
  type Request,
  type State,
} from './bridge';
import { Brand } from './Brand';
import { DeskSettings } from './DeskSettings';
import {
  Filters,
  JournalFeed,
  JournalHeading,
  Layouts,
  ReadingList,
  type OpenNote,
} from './JournalFeed';
import { Capture } from './Panel';
import { ReadingPane } from './ReadingPane';
import { SearchResults, useSearch } from './Search';
import { Notice, Tool } from './shared';
import { SidebarGroup, sidebarScope } from './SidebarSpace';
import { About, Divider, JournalSearch, PendingList } from './WorkspaceParts';
import { useJournal, type Kind } from './useJournal';
import { useDisplay, inboxStatus } from './useDisplay';

const core = [
  ['inbox', Inbox, '收件箱'],
  ['all', BookOpen, '全部收藏'],
  ['outbox', Archive, '本机发件箱'],
] as const;

// Inset macOS traffic lights span x=18…80. Center the rail on the
// middle light (49 pt), with a separate 1 pt divider.
const foldedRailWidth = 2 * 49 + 1;

type Props = { state: State; req: Request; refresh: () => void };
export function Book(props: Props) {
  const scope = sidebarScope(
    props.state.origin,
    props.state.session.account_id,
  );
  return (
    <Journal
      key={scope ?? props.state.session.account_id}
      {...props}
      scope={scope}
    />
  );
}

function Journal({
  state,
  req,
  refresh,
  scope,
}: Props & { scope: string | null }) {
  const [tab, setTab] = useState('inbox');
  const [detail, select] = useState(
    () => new URLSearchParams(location.search).get('id') || '',
  );
  const [initialEdit, setInitialEdit] = useState(false);
  const [focused, focus] = useState(false);
  const [folded, fold] = useState(false);
  const [expanded, expand] = useState(false);
  const [width, resize] = useState(228);
  const [stackWidth, setStackWidth] = useState(334);
  const [viewport, setViewport] = useState(window.innerWidth);
  const [kind, filter] = useState<Kind>('');
  const [oldest, sort] = useState(false);
  const [about, showAbout] = useState(false);
  const [pinDialog, setPinDialog] = useState<'projects' | 'tags' | null>(null);
  const [confirmation, ask] = useState('');
  const [working, work] = useState(false);
  const [q, type] = useState(''),
    [query, commit] = useState(''),
    [highlight, mark] = useState('');
  const [focusRequest, requestFocus] = useState(0);
  const [searchRequest, requestSearch] = useState(0);
  const [navigationError, warn] = useState('');
  const pid = tab.startsWith('p:') ? tab.slice(2) : '';
  const tid = tab.startsWith('t:') ? tab.slice(2) : '';
  const expired = !!state.session.expired;
  const {
    now,
    entries,
    outbox,
    pendingEdits,
    editDrafts,
    projects,
    tags,
    error,
    setError,
    offline,
    cursor,
    busy,
    syncing,
    more,
    sync,
    reload,
    refreshDrafts,
  } = useJournal(req, expired, pid, tid, kind);
  const {
    layout,
    plain,
    archived,
    toast,
    undoID,
    justSaved,
    saved,
    archive,
    copy,
    choose,
    decorate,
  } = useDisplay(scope, req, expired, setError);
  const {
    hits,
    error: searchError,
    offline: searchOffline,
    loading: searchLoading,
  } = useSearch(req, query, !!query, expired);
  const editor = useRef<HTMLTextAreaElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const main = useRef<HTMLElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const navigation = useRef(0);
  const side = useRef<HTMLElement>(null);
  const revealGroup = useRef<'projects' | 'tags' | null>(null);
  const scrollTop = useRef(0);
  const previousDetail = useRef('');
  const reading = !!detail;
  const narrow = viewport < 1000;
  const mini = reading ? !expanded : folded;
  const drawer = reading && expanded && narrow;
  const rail = mini || drawer ? foldedRailWidth : width;
  const stackMax = Math.min(435, Math.max(226, viewport - rail - 402));
  const stack = Math.min(stackWidth, stackMax);
  const title =
    core.find(([id]) => id === tab)?.[2] ||
    (tab === 'settings' ? '设备与外观' : undefined) ||
    projects.find((p) => p.id === pid)?.name ||
    tags.find((t) => t.id === tid)?.path ||
    tags.find((t) => t.id === tid)?.name ||
    '收藏';
  const { count, label } = inboxStatus(state, editDrafts.length, offline);
  const syncBusy =
    syncing || !!state.counts.syncing || !!state.edit_counts?.syncing;
  const showFeed = tab !== 'outbox' && tab !== 'settings';
  const filtered = useMemo(() => {
    if (!showFeed) return [];
    const list =
      tab === 'inbox' ? entries.filter((e) => !archived.has(e.id)) : entries;
    return oldest ? [...list].reverse() : list;
  }, [entries, archived, tab, oldest, showFeed]);
  const visible = new Set(filtered.map((n) => n.id));
  const pending = outbox.filter(
    (o) =>
      (!pid || o.project_ids?.includes(pid)) &&
      (!tid || o.tag_ids?.includes(tid)) &&
      (!kind ||
        (kind === 'image'
          ? o.attachments?.length
          : kind === 'url'
            ? o.original_url
            : o.raw_text?.trim())),
  );
  // In the reading stack an edited note stays in its original place. Adding
  // the first draft should neither move the selection nor create a duplicate.
  const localLabels = new Map<string, string>();
  for (const edit of pendingEdits)
    localLabels.set(edit.collection_id, editPhase[edit.state]);
  for (const draft of editDrafts)
    localLabels.set(draft.collection_id, '本机草稿');
  const separate = (item: { collection_id: string }) =>
    !visible.has(item.collection_id);
  const edits = pid || tid || kind ? [] : pendingEdits;
  const drafts = pid || tid || kind ? [] : editDrafts;
  const looseEdits = edits.filter(separate);
  const looseDrafts = drafts.filter(separate);
  const pendingIDs = [
    ...pending.map((o) => o.id),
    ...looseEdits.map((e) => e.collection_id),
    ...looseDrafts.map((d) => d.collection_id),
  ];
  const order = query
    ? hits.map((h) => h.id)
    : [...new Set([...pendingIDs, ...visible])];
  const hitIndex = Math.max(
    0,
    hits.findIndex((h) => h.id === (highlight || detail)),
  );
  const position = order.indexOf(detail);

  useEffect(() => {
    const handle = () => setViewport(window.innerWidth);
    window.addEventListener('resize', handle);
    return () => {
      window.removeEventListener('resize', handle);
      navigation.current++;
    };
  }, []);
  function navigate(action: () => void) {
    const token = ++navigation.current;
    const flushed = flushLocalDrafts();
    const finish = (ok: boolean) => {
      if (token !== navigation.current) return;
      if (!ok) {
        warn('刚才的修改还未暂存。请重试，或先复制文字。');
        return;
      }
      warn('');
      action();
    };
    if (flushed === true) finish(true);
    else void flushed.then(finish);
  }
  function changeTab(tab: string) {
    setTab(tab);
    select('');
    focus(false);
    expand(false);
    setPinDialog(null);
    showAbout(false);
    type('');
    commit('');
    filter('');
    mark('');
    setError('');
    scrollTop.current = 0;
    previousDetail.current = '';
    if (main.current) main.current.scrollTop = 0;
    if (tab === 'outbox') refreshDrafts();
  }
  function nav(tab: string) {
    navigate(() => changeTab(tab));
  }
  function compose() {
    navigate(() => {
      changeTab('inbox');
      requestFocus((v) => v + 1);
    });
  }
  const open: OpenNote = (id, action) => {
    if (!id) return;
    if (query) mark(id);
    if (id === detail) return;
    navigate(() => {
      if (!detail) {
        scrollTop.current = main.current?.scrollTop ?? 0;
        expand(false);
      }
      if (drawer) expand(false);
      select(id);
      setInitialEdit(action === 'edit');
      if (action === 'focus') focus(true);
    });
  };
  function back() {
    navigate(() => {
      select('');
      focus(false);
      expand(false);
      setInitialEdit(false);
    });
  }
  function toggleSidebar() {
    if (reading) {
      focus(false);
      expand((v) => !v);
    } else fold((v) => !v);
  }
  function reveal(kind: 'projects' | 'tags') {
    revealGroup.current = kind;
    toggleSidebar();
  }
  useLayoutEffect(() => {
    const kind = revealGroup.current;
    if (mini || !kind) return;
    revealGroup.current = null;
    const list = side.current?.querySelector('.space-' + kind);
    const target =
      list?.querySelector<HTMLButtonElement>('button[aria-current]') ??
      list?.querySelector<HTMLButtonElement>('button') ??
      list?.parentElement?.querySelector<HTMLButtonElement>(
        '.space-heading button',
      );
    target?.focus({ preventScroll: true });
    list?.parentElement?.scrollIntoView({ block: 'nearest' });
    target?.scrollIntoView({ block: 'nearest' });
  }, [mini]);
  useLayoutEffect(() => {
    if (drawer && !focused && !side.current?.contains(document.activeElement))
      side.current
        ?.querySelector<HTMLButtonElement>('.sidebar-top button')
        ?.focus();
  }, [drawer, focused]);
  function search() {
    if (!reading) fold(false);
    if (drawer) expand(false);
    focus(false);
    requestSearch((v) => v + 1);
  }
  function clear() {
    type('');
    commit('');
    mark('');
    input.current?.focus();
  }

  useLayoutEffect(() => {
    if (!focusRequest) return;
    editor.current?.focus({ preventScroll: true });
    editor.current?.scrollIntoView({
      block: 'nearest',
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'auto'
        : 'smooth',
    });
  }, [focusRequest]);
  useLayoutEffect(() => {
    if (searchRequest) {
      input.current?.focus();
      input.current?.select();
    }
  }, [searchRequest]);
  useLayoutEffect(() => {
    if (!detail && previousDetail.current && main.current) {
      main.current.scrollTop = scrollTop.current;
      const entry = Array.from(
        main.current.querySelectorAll<HTMLElement>('.journal-entry'),
      ).find((row) => row.dataset.id === previousDetail.current);
      const link = entry?.querySelector<HTMLButtonElement>('.entry-body');
      if (link) {
        link.focus({ preventScroll: true });
        link.scrollIntoView({ block: 'nearest' });
      }
    }
    previousDetail.current = detail;
  }, [detail]);

  const previous = position > 0 ? () => open(order[position - 1]) : undefined;
  const next =
    position >= 0 && position < order.length - 1
      ? () => open(order[position + 1])
      : undefined;
  useEffect(() => {
    function selectEvent(event: Event) {
      const id = (event as CustomEvent<unknown>).detail;
      if (typeof id === 'string' && !confirmation) open(id);
    }
    function key(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.keyCode === 229 ||
        document.querySelector(
          'dialog[open],[role="dialog"],[aria-haspopup="dialog"][aria-expanded="true"]',
        )
      )
        return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (e.metaKey && !e.altKey && !e.ctrlKey) {
        switch (e.key.toLowerCase()) {
          case '\\':
            e.preventDefault();
            toggleSidebar();
            break;
          case 'n':
            e.preventDefault();
            compose();
            break;
          case 'k':
            e.preventDefault();
            search();
            break;
        }
        return;
      }
      if (e.key === 'Escape' && drawer) {
        e.preventDefault();
        expand(false);
        side.current
          ?.querySelector<HTMLButtonElement>('.sidebar-top button')
          ?.focus();
        return;
      }
      if (
        e.metaKey ||
        e.altKey ||
        e.ctrlKey ||
        target?.closest(
          'input,textarea,select,[contenteditable="true"],[role="separator"]',
        )
      )
        return;
      if (e.key === '?') {
        e.preventDefault();
        showAbout(true);
      } else if (e.key === 'Escape') {
        if (focused) focus(false);
        else if (detail) back();
        else if (query) clear();
        else return;
        e.preventDefault();
      } else if (detail && !drawer && !e.shiftKey) {
        if (e.key === 'ArrowDown' && next) {
          e.preventDefault();
          next();
        } else if (e.key === 'ArrowUp' && previous) {
          e.preventDefault();
          previous();
        } else if (e.key.toLowerCase() === 'f') {
          e.preventDefault();
          focus((v) => !v);
        }
      }
    }
    const newNote = () => {
      if (!confirmation) compose();
    };
    window.addEventListener('spark-detail', selectEvent);
    window.addEventListener('spark-compose', newNote);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('spark-detail', selectEvent);
      window.removeEventListener('spark-compose', newNote);
      window.removeEventListener('keydown', key);
    };
  });

  useLayoutEffect(() => {
    if (confirmation) dialog.current?.showModal();
  }, [confirmation]);
  function confirm(action: string, button: HTMLButtonElement) {
    setError('');
    trigger.current = button;
    ask(action);
  }
  function cancel() {
    dialog.current?.close();
    ask('');
    trigger.current?.focus();
  }
  async function confirmed() {
    work(true);
    try {
      if (confirmation === 'disconnect') {
        await req('session/disconnect', 'POST');
        refresh();
      } else {
        await req('outbox/' + confirmation, 'DELETE');
        select('');
        focus(false);
        reload();
      }
      ask('');
    } catch (e) {
      setError(message(e));
    } finally {
      work(false);
    }
  }

  const filters = (
    <Filters
      kind={kind}
      filter={filter}
      oldest={oldest}
      sort={sort}
      partial={!!cursor || offline || expired}
    />
  );
  const searchField = (
    <JournalSearch
      input={input}
      query={q}
      change={type}
      stack={reading}
      commit={(v) => {
        commit(v.trim());
        mark('');
      }}
      choose={() => {
        if (hits[hitIndex]) open(hits[hitIndex].id);
      }}
      step={(delta) =>
        mark(hits[hitIndex + delta]?.id ?? hits[hitIndex]?.id ?? '')
      }
      clear={clear}
    />
  );
  const matches = (
    <div className="journal-results">
      <SearchResults
        hits={hits}
        query={query}
        currentID={hits[hitIndex]?.id}
        onOpen={open}
        offline={searchOffline}
        loading={searchLoading}
      />
    </div>
  );
  const queue = (
    <PendingList
      pending={pending}
      edits={reading ? looseEdits : edits}
      drafts={reading ? looseDrafts : drafts}
      selected={detail}
      open={open}
    />
  );
  const pagination = showFeed && cursor && (
    <button disabled={busy} className="load-more" onClick={more}>
      {busy ? '正在读取…' : '加载更多'}
    </button>
  );
  const isEmpty = (!showFeed || !filtered.length) && !pendingIDs.length;
  const empty = isEmpty && (
    <div className="journal-empty">
      {!busy &&
        (kind ? <Search /> : tab === 'outbox' ? <Cloud /> : <Brand compact />)}
      <h2>
        {busy
          ? '正在读取…'
          : kind
            ? '没有符合筛选的收藏'
            : tab === 'outbox'
              ? '没有待同步的记录'
              : offline || expired
                ? '本机还没有缓存'
                : '这里还没有收藏'}
      </h2>
      {!busy &&
        (kind ? (
          <button onClick={() => filter('')}>查看全部类型</button>
        ) : tab === 'outbox' ? (
          <p>本机草稿和待同步的记录会出现在这里。</p>
        ) : tab === 'inbox' && archived.size ? (
          <button onClick={() => nav('all')}>前往全部收藏</button>
        ) : (
          <button onClick={compose}>记下第一条灵感</button>
        ))}
    </div>
  );

  const syncControl = (
    <button
      className="rail-sync"
      aria-label="立即同步"
      aria-description={syncBusy ? '同步中' : label}
      aria-busy={syncBusy}
      disabled={syncBusy}
      title={(syncBusy ? '同步中' : label) + ' · 立即同步'}
      onClick={sync}
    >
      {syncBusy ? (
        <RefreshCw className="spinning" />
      ) : offline || expired ? (
        <CloudOff />
      ) : (
        <>
          <Cloud />
          {!count && <Check />}
        </>
      )}
      <span>{syncBusy ? '同步中' : label}</span>
    </button>
  );
  const settingsLabel =
    (state.session.account_label || 'Spark') + ' · 设备与外观';
  const outboxLabel = count ? `本机发件箱 · ${count} 条待处理` : '本机发件箱';
  const badgeLimit = mini ? 99 : 999;
  const dims = {
    '--rail': rail + 'px',
    '--stack': stack + 'px',
    '--drawer': width + 'px',
  } as CSSProperties;
  const scopeCount =
    !kind && (tab === 'inbox' || tab === 'all')
      ? entries.filter((n) => !archived.has(n.id)).length
      : 0;
  const alert = navigationError || error || (query ? searchError : '');
  return (
    <div
      className="book"
      data-reading={reading}
      data-focus={focused}
      data-folded={mini}
      data-plain={plain}
      style={dims}
    >
      {drawer && !focused && (
        <button
          className="rail-scrim"
          aria-label="收起侧栏"
          onClick={() => expand(false)}
        />
      )}
      <aside ref={side} className="rail" hidden={focused} data-drawer={drawer}>
        <div className="sidebar-top">
          <Tool
            label={mini ? '展开侧栏' : '折叠侧栏'}
            aria-expanded={!mini}
            title={(mini ? '展开侧栏' : '折叠侧栏') + ' · ⌘\\'}
            onClick={toggleSidebar}
          >
            <PanelLeft />
          </Tool>
        </div>
        <div className="sidebar-scroll">
          <button
            className="identity"
            aria-label="关于 Spark 与快捷键"
            title="关于 Spark 与快捷键 · ?"
            onClick={() => showAbout(true)}
          >
            <Brand compact={mini} className={justSaved ? 'is-saved' : ''} />
          </button>
          <div className="sidebar-actions">
            <button
              className="primary compose"
              title={
                '在收件箱写随手记 ⌘N · 随手记快捷键 ' +
                formatShortcut(state.capture_key)
              }
              aria-label={
                mini || width <= 214
                  ? '随手记'
                  : '随手记 ' + formatShortcut(state.capture_key)
              }
              onClick={compose}
            >
              <SquarePen />
              <span>随手记</span>
              <kbd>⌘ N</kbd>
            </button>
            {reading || mini ? (
              <button
                className="rail-search"
                title="搜索手帐 ⌘K"
                aria-label="快搜 ⌘K"
                aria-current={query ? 'page' : undefined}
                onClick={search}
              >
                <Search />
                <span>搜索手帐</span>
                <kbd>⌘ K</kbd>
              </button>
            ) : (
              searchField
            )}
          </div>
          <nav aria-label="手帐导航" className="core-nav">
            {core.map(([value, Icon, name]) => (
              <button
                key={value}
                title={value === 'outbox' ? outboxLabel : name}
                aria-label={value === 'outbox' ? outboxLabel : undefined}
                aria-current={tab === value && !query ? 'page' : undefined}
                onClick={() => nav(value)}
              >
                <Icon />
                <span>{name}</span>
                {value === 'inbox' && scopeCount > 0 && (
                  <small aria-hidden="true">
                    {scopeCount}
                    {cursor ? '+' : ''}
                  </small>
                )}
                {value === 'outbox' && count > 0 && (
                  <small aria-hidden="true">
                    {count > badgeLimit ? `${badgeLimit}+` : count}
                  </small>
                )}
              </button>
            ))}
          </nav>
          <nav aria-label="我的空间" className="sidebar-space">
            {mini ? (
              <>
                <Tool
                  label="常用项目"
                  aria-current={pid && !query ? 'page' : undefined}
                  onClick={() => reveal('projects')}
                >
                  <Folders />
                </Tool>
                <Tool
                  label="置顶标签"
                  aria-current={tid && !query ? 'page' : undefined}
                  onClick={() => reveal('tags')}
                >
                  <Hash />
                </Tool>
              </>
            ) : (
              <>
                <SidebarGroup
                  kind="projects"
                  scope={scope}
                  choices={projects}
                  selected={query ? '' : pid}
                  customizing={pinDialog === 'projects'}
                  customize={(show) => setPinDialog(show ? 'projects' : null)}
                  onNavigate={(id) => nav('p:' + id)}
                />
                <SidebarGroup
                  kind="tags"
                  scope={scope}
                  choices={tags}
                  selected={query ? '' : tid}
                  customizing={pinDialog === 'tags'}
                  customize={(show) => setPinDialog(show ? 'tags' : null)}
                  onNavigate={(id) => nav('t:' + id)}
                />
              </>
            )}
          </nav>
        </div>
        <footer className="account">
          {mini && syncControl}
          <button
            title={settingsLabel}
            aria-label={settingsLabel}
            className="profile"
            aria-current={tab === 'settings' && !query ? 'page' : undefined}
            onClick={() => nav('settings')}
          >
            <span className="avatar" aria-hidden="true" />
            <strong>{state.session.account_label}</strong>
            <Settings />
          </button>
          {!mini && syncControl}
        </footer>
        {!mini && (
          <Divider
            label="调整侧栏宽度"
            value={width}
            min={200}
            max={300}
            initial={228}
            change={resize}
          />
        )}
      </aside>

      <main className="journal" hidden={reading} ref={main} aria-label="手帐">
        <div className="journal-scenery" aria-hidden="true" />
        <div className="journal-inner">
          <JournalHeading
            now={now}
            title={query ? '搜索结果' : title}
            inbox={!query && tab === 'inbox'}
          />
          <section
            hidden={tab !== 'inbox' || !!query}
            className="composer-holder"
          >
            <Capture
              state={state}
              req={req}
              inline={{
                editor,
                projects,
                tags,
                search,
                openRecord: open,
                onSaved: saved,
              }}
            />
          </section>
          {!reading && (
            <div className="journal-view" data-home={tab === 'inbox' && !query}>
              {expired && tab !== 'settings' && (
                <button
                  className="session-warning"
                  onClick={() => nav('settings')}
                >
                  <CloudOff />
                  会话已到期 · 重新登录
                  <ChevronRight />
                </button>
              )}
              {query ? (
                matches
              ) : tab === 'settings' ? (
                <DeskSettings
                  state={state}
                  req={req}
                  refresh={refresh}
                  compose={compose}
                  disconnect={(button) => confirm('disconnect', button)}
                  plain={plain}
                  decorate={decorate}
                  bad={setError}
                  reload={reload}
                />
              ) : (
                <>
                  {queue}
                  {showFeed && (
                    <JournalFeed
                      items={filtered}
                      req={req}
                      layout={layout}
                      plain={plain}
                      now={now}
                      partial={!!cursor}
                      open={open}
                      canEdit={state.session.can_edit === true && !expired}
                      copy={copy}
                      archived={archived}
                      archive={archive}
                      openWeb={(id) =>
                        void req(
                          'window/web?id=' + encodeURIComponent(id),
                          'POST',
                        ).catch((e) => setError(message(e)))
                      }
                      controls={
                        <div className="feed-controls">
                          {filters}
                          <Layouts
                            view={layout}
                            choose={choose}
                            read={
                              order.length ? () => open(order[0]) : undefined
                            }
                          />
                        </div>
                      }
                    />
                  )}
                  {empty}
                  {pagination}
                </>
              )}
            </div>
          )}
        </div>
      </main>
      {reading && (
        <>
          <section
            className="reading-stack"
            inert={drawer && !focused}
            hidden={focused}
            aria-label="阅读列表"
          >
            <header className="stack-title">
              <h1 title={query ? '搜索结果' : title}>
                {query ? '搜索结果' : title}
              </h1>
              <span>
                {order.length}
                {!query && cursor && showFeed ? '+' : ''}
              </span>
              {!query && showFeed && filters}
            </header>
            {searchField}
            <div className="stack-scroll">
              {query ? (
                matches
              ) : (
                <>
                  {queue}
                  {showFeed && (
                    <ReadingList
                      localLabels={localLabels}
                      items={filtered}
                      req={req}
                      open={open}
                      selected={detail}
                      now={now}
                    />
                  )}
                  {empty}
                  {pagination}
                </>
              )}
            </div>
            <Divider
              label="调整阅读列表宽度"
              value={stack}
              min={226}
              max={stackMax}
              initial={334}
              change={setStackWidth}
            />
          </section>
          <ReadingPane
            id={detail}
            req={req}
            state={state}
            editable
            localOnly={expired}
            obscured={drawer && !focused}
            initialEdit={initialEdit}
            onBack={back}
            focused={focused}
            onToggleFocus={() => focus((v) => !v)}
            previous={previous}
            next={next}
            position={position + 1}
            total={order.length}
            onProject={(id) => nav('p:' + id)}
            onTag={(id) => nav('t:' + id)}
            onSync={sync}
            syncing={syncBusy}
            onStateChange={() => {
              refresh();
              reload();
            }}
            onDraftChange={() => {
              refresh();
              refreshDrafts();
            }}
            onOpenRecord={(id) => open(id)}
          >
            {outbox.find((o) => o.id === detail)?.state === 'needs_review' && (
              <div className="review">
                <small>原编号 {detail}</small>
                <button
                  className="danger"
                  onClick={(e) => confirm(detail, e.currentTarget)}
                >
                  删除本地稿
                </button>
              </div>
            )}
          </ReadingPane>
        </>
      )}
      {about && <About close={() => showAbout(false)} />}
      {confirmation && (
        <dialog
          ref={dialog}
          role="alertdialog"
          aria-label="确认操作"
          className="confirmation"
          onCancel={(e) => {
            e.preventDefault();
            if (!working) cancel();
          }}
        >
          <strong>
            {confirmation === 'disconnect'
              ? '断开此设备？'
              : '删除这份本机原稿？'}
          </strong>
          <p>
            {confirmation === 'disconnect'
              ? count > 0
                ? `当前账号有 ${count} 条待处理记录。原稿保留在本机，重新登录此账号后可继续同步。`
                : '断开后，这台 Mac 需要重新登录才能继续使用 Spark。'
              : '本机原文和暂存图片会一并删除。'}
          </p>
          <Notice text={error} />
          <button autoFocus disabled={working} onClick={cancel}>
            取消
          </button>
          <button disabled={working} className="danger" onClick={confirmed}>
            确认{confirmation === 'disconnect' ? '断开' : '删除'}
          </button>
        </dialog>
      )}
      {!confirmation && alert && (
        <div className="book-alert">
          <Notice text={alert}>
            <Tool
              label="关闭提示"
              onClick={() => {
                warn('');
                setError('');
                if (searchError) clear();
              }}
            >
              <X />
            </Tool>
          </Notice>
        </div>
      )}
      {toast && (
        <div className="book-toast" role="status">
          <Check />
          {toast}
          {undoID && (
            <button onClick={() => archive(undoID, true)}>撤销</button>
          )}
        </div>
      )}
    </div>
  );
}
