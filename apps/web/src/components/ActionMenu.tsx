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
    const button = buttonRef.current?.getBoundingClientRect();
    if (!open || !button || !menuRef.current) return;
    const below = window.innerHeight - button.bottom;
    // offsetHeight, because the opening animation is still scaling the menu.
    setUpwards(menuRef.current.offsetHeight + 12 > below && button.top > below);
  }, [open, presence.mounted]);

  const dismiss = useCallback(() => {
    const focusWasInside = wrapRef.current?.contains(document.activeElement);
    setOpen(false);
    if (focusWasInside) buttonRef.current?.focus();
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

  const close = () => setOpen(false);

  return (
    <div
      ref={wrapRef}
      className={`sp-action-menu ${wrapClassName ?? ''}`}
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
            onClick={close}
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
            {children(close)}
          </div>
        </>
      )}
    </div>
  );
}
