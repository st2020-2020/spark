import { version } from '../package.json';
import { useLayoutEffect, useRef, type RefObject } from 'react';
import {
  ChevronRight,
  CloudUpload,
  FilePenLine,
  Keyboard,
  PencilLine,
  Search,
  X,
} from 'lucide-react';
import { Brand } from './Brand';
import {
  editDraftTitle,
  editPhase,
  pendingEditTitle,
  phase,
  type EditDraft,
  type Outbox,
  type PendingEdit,
} from './bridge';
import { Tool } from './shared';

export function Divider({
  label,
  value,
  initial,
  min,
  max,
  change,
}: {
  label: string;
  value: number;
  initial: number;
  min: number;
  max: number;
  change: (value: number) => void;
}) {
  const start = useRef(0);
  function resize(size: number) {
    change(Math.max(min, Math.min(max, Math.round(size))));
  }
  return (
    <div
      className="grip"
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      title={label + ' · 双击还原'}
      onKeyDown={(e) => {
        if (
          !['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter'].includes(e.key)
        )
          return;
        e.preventDefault();
        resize(
          e.key === 'Home'
            ? min
            : e.key === 'End'
              ? max
              : e.key === 'Enter'
                ? initial
                : value + (e.key === 'ArrowLeft' ? -10 : 10),
        );
      }}
      onDoubleClick={() => resize(initial)}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        start.current = e.clientX - value;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId))
          resize(e.clientX - start.current);
      }}
    />
  );
}

export function JournalSearch({
  input,
  query,
  change,
  commit,
  choose,
  step,
  clear,
  stack = false,
}: {
  input: RefObject<HTMLInputElement | null>;
  query: string;
  change: (value: string) => void;
  commit: (query: string) => void;
  choose: () => void;
  step: (delta: number) => void;
  clear: () => void;
  stack?: boolean;
}) {
  const ime = useRef(false);
  return (
    <div className="journal-search">
      {stack ? (
        <Search />
      ) : (
        <Tool label="快搜 ⌘K" onClick={() => input.current?.focus()}>
          <Search />
        </Tool>
      )}
      <input
        ref={input}
        value={query}
        placeholder="搜索手帐"
        aria-label="搜索手帐"
        autoComplete="off"
        maxLength={200}
        spellCheck={false}
        onKeyDown={(e) => {
          if (ime.current || e.nativeEvent.isComposing || e.keyCode === 229)
            return;
          if (e.key === 'Escape') {
            e.preventDefault();
            if (query) clear();
            else e.currentTarget.blur();
          } else if (e.key === 'Enter' && query) {
            e.preventDefault();
            choose();
          } else if (query && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            step(e.key === 'ArrowDown' ? 1 : -1);
          }
        }}
        onCompositionStart={() => {
          ime.current = true;
        }}
        onCompositionEnd={(e) => {
          ime.current = false;
          commit(e.currentTarget.value);
        }}
        onChange={(e) => {
          change(e.target.value);
          if (!ime.current) commit(e.target.value);
        }}
      />
      {query ? (
        <Tool label="清空搜索" onClick={clear}>
          <X />
        </Tool>
      ) : (
        <kbd aria-hidden="true">⌘ K</kbd>
      )}
    </div>
  );
}

export function PendingList({
  pending,
  edits,
  drafts,
  open,
  selected,
}: {
  pending: Outbox[];
  edits: PendingEdit[];
  drafts: EditDraft[];
  open: (id: string) => void;
  selected?: string;
}) {
  const groups = [
    {
      name: '待同步随手记',
      icon: CloudUpload,
      items: pending.map((o) => ({
        id: o.id,
        title:
          o.manual_title ||
          o.raw_text ||
          o.original_url ||
          o.attachments?.[0]?.filename ||
          '随手记',
        state: o.state,
        label: phase[o.state],
      })),
    },
    {
      name: '待处理改稿',
      icon: FilePenLine,
      items: edits.map((e) => ({
        id: e.collection_id,
        title: pendingEditTitle(e),
        state: e.state,
        label: editPhase[e.state],
      })),
    },
    {
      name: '未提交草稿',
      icon: PencilLine,
      items: drafts.map((d) => ({
        id: d.collection_id,
        title: editDraftTitle(d),
        state: 'draft',
        label: '已暂存在本机（未提交）',
      })),
    },
  ];
  return (
    <>
      {groups.map(
        ({ name, items, icon: Icon }) =>
          items.length > 0 && (
            <section className="pending-list" aria-label={name} key={name}>
              <h2>
                <Icon />
                {name}
                <small>{items.length}</small>
              </h2>
              {items.map((item) => (
                <button
                  key={item.id}
                  data-state={item.state}
                  onClick={() => open(item.id)}
                  aria-current={selected === item.id ? 'true' : undefined}
                >
                  <span>
                    <strong>{item.title}</strong>
                    <small>{item.label}</small>
                  </span>
                  <ChevronRight />
                </button>
              ))}
            </section>
          ),
      )}
    </>
  );
}

const keys = [
  ['随手记', '⌘ N'],
  ['搜索手帐', '⌘ K'],
  ['收下或保存', '⌘ ↵'],
  ['切换侧栏', '⌘ \\'],
  ['切换笔记', '↑ ↓'],
  ['切换专注阅读', 'F'],
  ['快捷键', '?'],
  ['返回或收起', 'esc'],
];

export function About({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="about"
      aria-label="关于 Spark 与快捷键"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target !== e.currentTarget) return;
        const { top, left, right, bottom } =
          e.currentTarget.getBoundingClientRect();
        if (
          e.clientX < left ||
          e.clientX > right ||
          e.clientY < top ||
          e.clientY > bottom
        )
          close();
      }}
    >
      <div className="about-mast">
        <Brand />
        <Tool label="关闭" onClick={close}>
          <X />
        </Tool>
      </div>
      <div className="about-body">
        <p>
          <span>晴野 · 衔笔雀</span>
          <span>Spark for macOS {version}</span>
        </p>
        <h2>
          <Keyboard />
          手帐快捷键
        </h2>
        <dl>
          {keys.map(([name, key]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>
                <kbd>{key}</kbd>
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </dialog>
  );
}
