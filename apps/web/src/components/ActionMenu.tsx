import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useMobileBackLayer } from '../lib/mobileBack';
import { handleMenuKeyDown } from '../lib/menuKeyboard';
import { SHEET_EXIT_MS, usePresence } from '../lib/motion';

/**
 * A "more actions" button with its menu: a popover on wide screens, a bottom sheet on phones.
 * The popover opens upwards when the window ends too soon below the button.
 * Closes on Escape (returning focus to the button), on an outside press, and when an item
 * calls `close`; arrow keys move between items.
 */
export function ActionMenu({
  label,
  menuLabel,
  trigger,
  triggerClassName,
  wrapClassName,
  children,
}: {
  /** Accessible name of the button. */
  label: string;
  /** Accessible name of the menu. */
  menuLabel: string;
  trigger: ReactNode;
  triggerClassName: string;
  wrapClassName?: string;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const presence = usePresence(open, SHEET_EXIT_MS);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [upwards, setUpwards] = useState(false);
  useLayoutEffect(() => {
    const button = buttonRef.current;
    const menu = menuRef.current;
    if (!open || !button || !menu) return;
    const position = () => {
      const rect = button.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom;
      // Measure the full menu even when a short viewport already constrains it.
      const above = Math.max(menu.offsetHeight, menu.scrollHeight) + 16 > below && rect.top > below;
      setUpwards(above);
      menu.style.setProperty('--sp-menu-room', `${Math.max(0, (above ? rect.top : below) - 16)}px`);
    };
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [open, presence.mounted]);

  const dismiss = useCallback(() => {
    const focusWasInside = wrapRef.current?.contains(document.activeElement);
    setOpen(false);
    if (focusWasInside) buttonRef.current?.focus({ preventScroll: true });
  }, []);
  useMobileBackLayer(presence.mounted, dismiss);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, dismiss]);

  return (
    <div
      ref={wrapRef}
      className={`sp-action-menu ${wrapClassName ?? ''}`}
      onBlur={(event) => {
        const next = event.relatedTarget;
        // Tab may leave the group. A WebKit pointer press may focus the enclosing card.
        if (next instanceof Node && !event.currentTarget.contains(next) && !next.contains(event.currentTarget)) {
          setOpen(false);
        }
      }}
      onKeyDown={(event) => {
        if (open) handleMenuKeyDown(event);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className={triggerClassName}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        onClick={(event) => {
          // WebKit can leave focus on the parent card. Arrow keys must target this menu.
          if (!open) event.currentTarget.focus({ preventScroll: true });
          setOpen((value) => !value);
        }}
      >
        {trigger}
      </button>

      {presence.mounted && (
        <>
          {/* Phone-only scrim: absorbs the outside tap so it never activates what lies below. */}
          <div
            className={`sp-sheet-scrim ${presence.closing ? 'is-closing' : ''}`}
            aria-hidden="true"
            onClick={dismiss}
          />
          <div
            ref={menuRef}
            className={`sp-popover sp-popover--right sp-popover--sheet ${upwards ? 'sp-popover--above' : ''} ${
              presence.closing ? 'is-closing' : ''
            }`}
            role={presence.closing ? undefined : 'menu'}
            aria-hidden={presence.closing || undefined}
            inert={presence.closing || undefined}
            aria-label={menuLabel}
          >
            {children(dismiss)}
          </div>
        </>
      )}
    </div>
  );
}
