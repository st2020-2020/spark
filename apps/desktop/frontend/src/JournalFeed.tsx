import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  Columns2,
  Copy,
  Ellipsis,
  ExternalLink,
  FileText,
  Folder,
  Image as Photo,
  Inbox,
  LayoutGrid,
  Link2,
  List,
  ListFilter,
  Maximize2,
  PencilLine,
  Sun,
} from 'lucide-react';
import {
  formatClock,
  groupByDay,
  type DayGroup,
} from '../../../web/src/lib/journal';
import { extractDomain } from '../../../web/src/lib/format';
import { projectToneClass } from '../../../web/src/lib/projectTone';
import { active, type Request, type Summary } from './bridge';
import { ImageView, Tool } from './shared';
import { ActionMenu, type MenuItem } from './ActionMenu';
import type { Kind, Layout } from './useJournal';

export function JournalHeading({
  now,
  title,
  inbox,
}: {
  now: Date;
  title: string;
  inbox: boolean;
}) {
  return (
    <header className="journal-heading">
      <div className="dateline">
        <Sun />
        {now.getMonth() + 1} 月 {now.getDate()} 日 <i />{' '}
        {now.toLocaleDateString('zh-CN', { weekday: 'long' })}
      </div>
      <div className="heading-text">
        <h1 title={title}>{title}</h1>
        {inbox && (
          <svg viewBox="0 0 27 27" className="rays" aria-hidden="true">
            <path
              fill="none"
              d="M3 11Q5 5 4 2 M10.8 14.8Q14 9 19 6 M16 22Q21 19.5 25 19.6"
              stroke="currentColor"
              strokeWidth="3.2"
              strokeLinecap="round"
            />
          </svg>
        )}
      </div>
    </header>
  );
}

interface FilterProps {
  kind: Kind;
  filter: (kind: Kind) => void;
  oldest: boolean;
  sort: (oldest: boolean) => void;
  partial: boolean;
}
const types = [
  ['', '全部', LayoutGrid],
  ['text', '文字', FileText],
  ['image', '图片', Photo],
  ['url', '链接', Link2],
] as const;
export function Filters({ kind, filter, oldest, sort, partial }: FilterProps) {
  const label = types.find(([id]) => id === kind)?.[1];
  return (
    <div className="feed-filters">
      <ActionMenu
        label="按类型筛选"
        className={kind ? 'active-kind' : ''}
        items={types.map(([id, label, icon]) => ({
          label,
          icon,
          selected: kind === id,
          run: () => filter(id),
        }))}
      >
        <ListFilter />
        <span>{kind ? label : '筛选'}</span>
        <ChevronDown />
      </ActionMenu>
      <ActionMenu
        label="按收藏时间排序"
        className={oldest ? 'active-kind' : ''}
        hint={
          partial
            ? '排序范围为已加载的收藏。继续加载会按所选顺序排列。'
            : undefined
        }
        items={[
          {
            label: '最新收下',
            icon: ArrowDown,
            selected: !oldest,
            run: () => sort(false),
          },
          {
            label: '最早收下',
            icon: ArrowUp,
            selected: oldest,
            run: () => sort(true),
          },
        ]}
      >
        {oldest ? <ArrowUp /> : <ArrowUpDown />}
      </ActionMenu>
    </div>
  );
}

export function Layouts({
  view,
  choose,
  read,
}: {
  view: Layout;
  choose: (mode: Layout) => void;
  read?: () => void;
}) {
  return (
    <div role="group" className="layouts" aria-label="浏览方式">
      <Tool
        label="时间线"
        aria-pressed={view === 'timeline'}
        onClick={() => choose('timeline')}
      >
        <List />
      </Tool>
      <Tool
        label="画报"
        aria-pressed={view === 'gallery'}
        onClick={() => choose('gallery')}
      >
        <LayoutGrid />
      </Tool>
      <Tool label="分栏阅读" disabled={!read} onClick={read}>
        <Columns2 />
      </Tool>
    </div>
  );
}

function Metadata({ entry }: { entry: Summary }) {
  const projects =
    entry.projects?.filter((p) => p.name && active(p.decision)) ?? [];
  const tags = entry.tags?.filter((t) => t.path && active(t.decision)) ?? [];
  const domain = extractDomain(entry.original_url);
  if (!projects.length && !tags.length && !domain) return null;
  const moreProjects = projects
    .slice(2)
    .map((p) => p.name)
    .join('、');
  const moreTags = tags
    .slice(3)
    .map((t) => '#' + t.path)
    .join('、');
  const details = [
    ...projects.map((p) => p.name),
    ...tags.map((t) => '#' + t.path),
    ...(domain ? [domain] : []),
  ];
  return (
    <span
      className="entry-meta"
      title={details.join(' · ')}
      data-rest={details.length > 2 ? '+' + (details.length - 2) : undefined}
    >
      {projects.slice(0, 2).map((p) => (
        <span className="entry-project" key={p.project_id} title={p.name}>
          <Folder className={'project-dot ' + projectToneClass(p.project_id)} />
          <span>{p.name}</span>
        </span>
      ))}
      {moreProjects && (
        <span
          role="img"
          title={moreProjects}
          aria-label={`另有 ${projects.length - 2} 个项目：${moreProjects}`}
        >
          +{projects.length - 2}
        </span>
      )}
      {tags.slice(0, 3).map((t) => (
        <span className="entry-tag" key={t.tag_id} title={t.path}>
          <i>#</i>
          <span>{t.path}</span>
        </span>
      ))}
      {moreTags && (
        <span
          role="img"
          title={moreTags}
          aria-label={`另有 ${tags.length - 3} 个标签：${moreTags}`}
        >
          +{tags.length - 3}
        </span>
      )}
      {domain && (
        <span className="entry-domain" title={domain}>
          <Link2 />
          <span>{domain}</span>
        </span>
      )}
    </span>
  );
}

function clock(iso: string) {
  return Number.isFinite(Date.parse(iso)) ? formatClock(iso) : '';
}
function excerpt(entry: Summary) {
  const text = entry.excerpt?.trim();
  if (!text || text === entry.display_title || text === entry.original_url)
    return '';
  return text;
}

export type OpenNote = (id: string, action?: 'focus' | 'edit') => void;
interface CardsProps {
  req: Request;
  items: Summary[];
  now: Date;
  open: OpenNote;
}

function Stamp({
  group,
  children,
  partial = false,
}: {
  group?: DayGroup<Summary>;
  children?: ReactNode;
  partial?: boolean;
}) {
  const stamp = group?.stamp;
  const name =
    stamp?.relative ||
    (stamp && !stamp.month.includes('NaN')
      ? stamp.month + stamp.day + '日'
      : '收藏');
  return (
    <header className="day-heading">
      <h2
        aria-label={stamp && !stamp.month.includes('NaN') ? stamp.label : name}
      >
        {name}
      </h2>
      {group && (
        <span>
          {group.items.length}
          {partial ? '+' : ''} 条
        </span>
      )}
      {children}
    </header>
  );
}

export function ReadingList({
  req,
  items,
  now,
  open,
  selected,
  localLabels,
}: CardsProps & { selected: string; localLabels: Map<string, string> }) {
  const current = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    current.current?.scrollIntoView({ block: 'nearest' });
  }, [selected, items.length]);
  return (
    <>
      {groupByDay(items, (n) => n.created_at, now).map((group) => (
        <section className="reading-group" key={group.stamp.key}>
          <Stamp group={group} />
          {group.items.map((item) => {
            const project = item.projects?.find(
              (p) => p.name && active(p.decision),
            );
            const summary = excerpt(item),
              domain = extractDomain(item.original_url);
            return (
              <button
                className="reading-row"
                key={item.id}
                aria-current={selected === item.id ? 'true' : undefined}
                ref={selected === item.id ? current : undefined}
                onClick={() => open(item.id)}
              >
                <span className="row-copy">
                  <strong>{item.display_title}</strong>
                  {summary && <span className="row-snippet">{summary}</span>}
                  <span className="row-foot">
                    <time dateTime={item.created_at}>
                      {clock(item.created_at)}
                    </time>
                    {localLabels.has(item.id) ? (
                      <span className="in-progress">
                        {localLabels.get(item.id)}
                      </span>
                    ) : project ? (
                      <>
                        <Folder
                          className={
                            'project-dot ' +
                            projectToneClass(project.project_id)
                          }
                        />
                        <span>{project.name}</span>
                      </>
                    ) : (
                      domain && (
                        <>
                          <Link2 />
                          <span>{domain}</span>
                        </>
                      )
                    )}
                  </span>
                </span>
                {item.cover_attachment_id && (
                  <ImageView
                    id={item.cover_attachment_id}
                    req={req}
                    name="收藏缩略图"
                    thumbnail
                  />
                )}
              </button>
            );
          })}
        </section>
      ))}
    </>
  );
}

interface FeedProps extends CardsProps {
  layout: Layout;
  plain: boolean;
  canEdit: boolean;
  archived: Set<string>;
  archive: (id: string) => void;
  openWeb: (id: string) => void;
  copy: (item: Summary, url: boolean) => void;
  controls: ReactNode;
  partial: boolean;
}

function noteActions(item: Summary, props: FeedProps) {
  const { canEdit, open, copy, archived, archive } = props;
  const returned = archived.has(item.id);
  const items: MenuItem[] = [
    { label: '专注阅读', icon: Maximize2, run: () => open(item.id, 'focus') },
    { label: '复制文字', icon: Copy, run: () => copy(item, false) },
    {
      label: '在网页版整理归属',
      icon: ExternalLink,
      run: () => props.openWeb(item.id),
    },
    {
      label: returned ? '放回本机收件箱' : '移出本机收件箱',
      icon: returned ? Inbox : Archive,
      run: () => archive(item.id),
    },
  ];
  if (canEdit)
    items.unshift({
      label: '编辑笔记',
      icon: PencilLine,
      run: () => open(item.id, 'edit'),
    });
  if (item.original_url)
    items.splice(-2, 0, {
      label: '复制链接',
      icon: Link2,
      run: () => copy(item, true),
    });
  return items;
}

function Entry({
  entry,
  props,
  index,
}: {
  entry: Summary;
  props: FeedProps;
  index: number;
}) {
  const { req, layout, plain, open } = props;
  const [point, setPoint] = useState<{ x: number; y: number }>();
  const grid = layout === 'gallery';
  const picture = entry.cover_attachment_id;
  const domain = extractDomain(entry.original_url);
  const tag = entry.tags?.find((t) => t.path && active(t.decision));
  const summary = excerpt(entry);
  const style = domain ? 'link' : picture ? 'picture' : 'note';
  const stationery =
    !plain &&
    style === 'note' &&
    (grid || index % 3 === 1 || (index === 0 && props.items.length === 1));
  const paper = grid
    ? index % 2 === 0
      ? 'sun'
      : 'sage'
    : index % 2 === 1
      ? 'sun'
      : 'sage';
  const print = picture && (
    <span className="photo-mount">
      <ImageView id={picture} req={req} name="收藏缩略图" thumbnail />
      {domain && grid && (
        <span className="link-badge">
          <Link2 />
        </span>
      )}
    </span>
  );
  const text = (
    <span className="entry-copy">
      {grid && domain && (
        <span className="grid-source">
          <Link2 />
          {domain}
        </span>
      )}
      <strong>{entry.display_title}</strong>
      {summary && <span className="entry-excerpt">{summary}</span>}
      {grid ? (
        <span className="entry-foot">
          <time dateTime={entry.created_at}>{clock(entry.created_at)}</time>
          {tag && <span className="entry-tag"># {tag.path}</span>}
        </span>
      ) : (
        <Metadata entry={entry} />
      )}
    </span>
  );
  return (
    <div
      className="journal-entry"
      data-kind={style}
      data-id={entry.id}
      data-stationery={stationery ? paper : undefined}
    >
      {!grid && (
        <span className="entry-clock">
          <time dateTime={entry.created_at}>{clock(entry.created_at)}</time>
          <i />
        </span>
      )}
      <button
        className="entry-body"
        onClick={() => open(entry.id)}
        onContextMenu={(event) => {
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          setPoint({
            x: event.clientX || rect.left,
            y: event.clientY || rect.top,
          });
        }}
      >
        {grid && print}
        {text}
        {!grid && print}
        {stationery && <span aria-hidden="true" className="daisies" />}
      </button>
      <ActionMenu
        className="entry-more"
        items={noteActions(entry, props)}
        label="更多操作"
        description={entry.display_title}
        context={point && { ...point, dismiss: () => setPoint(undefined) }}
      >
        <Ellipsis />
      </ActionMenu>
    </div>
  );
}

export function JournalFeed(props: FeedProps) {
  const { items, now, layout, controls, partial } = props;
  const groups = useMemo(
    () => groupByDay(items, (item) => item.created_at, now),
    [items, now],
  );
  const board = useRef<HTMLDivElement>(null);
  // Fit each card to whole grid rows. DOM and keyboard traversal stay in
  // collection order even as pictures or fonts resolve asynchronously.
  useLayoutEffect(() => {
    if (!board.current) return;
    function sizeCard(card: Element, height: number) {
      (card as HTMLElement).style.gridRowEnd =
        'span ' + Math.ceil((height + 18) / 8);
    }
    const observer = new ResizeObserver((changes) => {
      for (const { target, contentRect } of changes)
        sizeCard(target, contentRect.height);
    });
    // On Back the journal restores the scroll position in the same layout
    // pass. A first asynchronous resize would move the selected card away.
    // Read all heights together before applying any grid changes.
    const cards = Array.from(board.current.children);
    const heights = cards.map((card) => card.getBoundingClientRect().height);
    cards.forEach((card, index) => {
      sizeCard(card, heights[index]);
      observer.observe(card);
    });
    return () => observer.disconnect();
  }, [layout, items]);
  let paperIndex = 0;
  if (layout === 'gallery')
    return (
      <>
        <header className="day-heading">
          <h2>收藏</h2>
          <span>
            {items.length}
            {partial ? '+' : ''} 条
          </span>
          {controls}
        </header>
        <div className="photo-grid" ref={board}>
          {items.map((entry) => (
            <Entry
              key={entry.id}
              entry={entry}
              props={props}
              index={
                entry.cover_attachment_id || entry.original_url
                  ? 0
                  : paperIndex++
              }
            />
          ))}
        </div>
      </>
    );
  return (
    <div className="timeline">
      {!groups.length && <Stamp>{controls}</Stamp>}
      {groups.map((group, i) => (
        <section className="journal-day" key={group.stamp.key}>
          <Stamp group={group}>{!i && controls}</Stamp>
          {group.items.map((entry, index) => (
            <Entry key={entry.id} entry={entry} props={props} index={index} />
          ))}
        </section>
      ))}
    </div>
  );
}
