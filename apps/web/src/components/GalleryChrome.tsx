import { ArrowLeft, Bookmark, ChevronDown, Folder, Inbox, LayoutGrid, PanelsTopLeft, Plus, Search } from 'lucide-react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { GalleryLogo } from './GalleryLogo';
import { confirmLeavingImageDraft } from '../lib/drafts';

export function GalleryHeader({ gallery, openMenu, expanded, suggestions }: {
  gallery: boolean; openMenu: () => void; expanded: boolean; suggestions: number;
}) {
  const [params, setParams] = useSearchParams();
  const grid = params.has('grid');
  return (
    <header className="gallery-header">
      <button type="button" className="gallery-brand" aria-label="灵光，更多导航" aria-expanded={expanded} onClick={openMenu}>
        <GalleryLogo />灵光<ChevronDown size={16} aria-hidden="true" />
        {suggestions > 0 && <span className="gallery-dot" aria-label={`${suggestions} 条待确认建议`} />}
      </button>
      <Link to="/collections?focus=search" aria-label="搜索全部收藏" onClick={guardNavigation}>
        <Search size={21} strokeWidth={1.8} aria-hidden="true" />
      </Link>
      {gallery ? (
        <button type="button" aria-pressed={grid} aria-label={grid ? '切换为单篇' : '切换为网格'} onClick={() => {
          const next = new URLSearchParams(params);
          if (grid) next.delete('grid'); else next.set('grid', '1');
          setParams(next, { replace: true });
        }}>
          {grid ? <PanelsTopLeft size={20} strokeWidth={1.8} aria-hidden="true" />
            : <LayoutGrid size={20} strokeWidth={1.8} aria-hidden="true" />}
        </button>
      ) : (
        <Link to="/inbox" aria-label="返回收藏画廊" onClick={guardNavigation}><ArrowLeft aria-hidden="true" /></Link>
      )}
    </header>
  );
}

function guardNavigation(event: React.MouseEvent<HTMLAnchorElement>) {
  if (!confirmLeavingImageDraft()) event.preventDefault();
}

const tabs = [
  { name: '收藏', href: '/inbox', icon: Inbox },
  { name: '项目', href: '/projects', icon: Folder },
  { name: '标记', href: '/inbox?view=marked', icon: Bookmark },
];

export function GalleryNavigation({ hidden, section, onCapture }: {
  hidden: boolean; section: string; onCapture: () => void;
}) {
  const { pathname, search, state } = useLocation();
  const origin = pathname.startsWith('/collections/') && typeof state?.from === 'string' ? state.from : pathname + search;
  const marked = section === 'inbox' && new URLSearchParams(origin.split('?')[1]).get('view') === 'marked';
  const current = marked ? '标记' : section === 'projects' ? '项目' : ['inbox', 'collections'].includes(section) ? '收藏' : null;
  return (
    <nav className="gallery-nav" hidden={hidden} aria-label="手机底部导航">
      <div>
        {tabs.map(({ name, href, icon: Icon }) => (
          <Link key={name} to={href} aria-current={name === current ? 'page' : undefined} onClick={guardNavigation}>
            <Icon size={21} strokeWidth={name === current ? 2.1 : 1.7} aria-hidden="true" /><span>{name}</span>
          </Link>
        ))}
      </div>
      <button type="button" aria-label="记一条" onClick={onCapture}><Plus size={29} strokeWidth={1.8} aria-hidden="true" /></button>
    </nav>
  );
}
