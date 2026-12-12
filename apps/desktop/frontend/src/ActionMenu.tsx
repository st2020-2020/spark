import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Check, type LucideIcon } from 'lucide-react';

export type MenuItem = {
  label: string;
  icon: LucideIcon;
  selected?: boolean;
  run: () => void;
};

export function ActionMenu({
  label,
  children,
  items,
  className = '',
  hint,
  description,
  context,
}: {
  label: string;
  children: ReactNode;
  items: MenuItem[];
  className?: string;
  hint?: string;
  description?: string;
  context?: { x: number; y: number; dismiss: () => void };
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDialogElement>(null);
  const [triggered, setTriggered] = useState(false);
  const open = triggered || !!context;
  function close() {
    setTriggered(false);
    context?.dismiss();
  }
  useLayoutEffect(() => {
    const button = trigger.current,
      el = menu.current;
    if (!open || !button || !el) return;
    const rect = button.getBoundingClientRect();
    el.showModal();
    const below = context?.y ?? rect.bottom + 5;
    const above = (context?.y ?? rect.top) - el.offsetHeight - 5;
    const left = Math.min(
      window.innerWidth - el.offsetWidth - 8,
      context?.x ?? rect.right - el.offsetWidth,
    );
    el.style.left = Math.max(8, left) + 'px';
    el.style.top =
      Math.max(
        8,
        below + el.offsetHeight + 8 < window.innerHeight ? below : above,
      ) + 'px';
    el.querySelector<HTMLButtonElement>('[aria-checked=true]')?.focus();
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('resize', close);
      el.close();
      button.focus({ preventScroll: true });
    };
  }, [open]);
  return (
    <>
      <button
        type="button"
        ref={trigger}
        className={'menu-trigger ' + className}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        aria-description={description}
        title={label}
        onClick={() => setTriggered(true)}
      >
        {children}
      </button>
      {open && (
        <dialog
          aria-label={label}
          className="action-menu"
          ref={menu}
          onCancel={(e) => {
            e.preventDefault();
            close();
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) close();
          }}
          onKeyDown={(e) => {
            if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key))
              return;
            e.preventDefault();
            const choices = Array.from(
              e.currentTarget.querySelectorAll('button'),
            );
            const i = choices.indexOf(
              document.activeElement as HTMLButtonElement,
            );
            const next =
              e.key === 'Home'
                ? 0
                : e.key === 'End'
                  ? choices.length - 1
                  : (i + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) %
                    choices.length;
            choices[next]?.focus();
          }}
        >
          <div role="menu" aria-label={label}>
            {items.map(({ label: name, icon: Icon, selected, run }) => (
              <button
                type="button"
                role={selected === undefined ? 'menuitem' : 'menuitemradio'}
                aria-checked={selected}
                key={name}
                onClick={() => {
                  close();
                  run();
                }}
              >
                <Icon />
                <span>{name}</span>
                {selected && <Check />}
              </button>
            ))}
          </div>
          {hint && <small>{hint}</small>}
        </dialog>
      )}
    </>
  );
}
