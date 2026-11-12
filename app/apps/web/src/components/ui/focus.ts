/**
 * Focus management for dialogs, drawers and popovers (ui.md §1 accessibility): focus moves inside on
 * open, Tab cycles within, Escape closes, and focus returns to the opener on close. Listeners are
 * native (not React) so a nested dialog in its own portal is never captured by its parent's trap.
 */
import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(',');

export function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => !el.hasAttribute('inert') && el.getAttribute('aria-hidden') !== 'true' && el.getClientRects().length > 0);
}

/** Active traps, innermost last. Only the innermost one reacts. */
const stack: HTMLElement[] = [];

export interface FocusTrapOptions {
  /** Element to focus first (defaults to the first focusable, then the container). */
  initialFocus?: RefObject<HTMLElement | null>;
  onEscape?: () => void;
  /** Close when focus or a click lands outside (popovers). */
  onOutside?: (target: Node) => void;
  /** Return focus to the element that had it before opening (default true). */
  restoreFocus?: boolean;
  /** Keep Tab inside (dialogs: true; popovers: true as menus). */
  trapTab?: boolean;
}

export function useFocusTrap(ref: RefObject<HTMLElement | null>, active: boolean, opts: FocusTrapOptions = {}): void {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => {
    const root = ref.current;
    if (!active || !root) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    stack.push(root);

    const focusInitial = () => {
      const target = optsRef.current.initialFocus?.current ?? focusableWithin(root)[0] ?? root;
      target.focus({ preventScroll: true });
    };
    // After the entrance frame so animated content is in the DOM.
    const raf = requestAnimationFrame(focusInitial);

    const isTop = () => stack[stack.length - 1] === root;

    const onKeyDown = (e: KeyboardEvent) => {
      if (!isTop()) return;
      if (e.key === 'Escape' && optsRef.current.onEscape) {
        e.stopPropagation();
        e.preventDefault();
        optsRef.current.onEscape();
        return;
      }
      if (e.key !== 'Tab' || optsRef.current.trapTab === false) return;
      const items = focusableWithin(root);
      if (items.length === 0) {
        e.preventDefault();
        root.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const current = document.activeElement;
      if (e.shiftKey && (current === first || current === root)) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && current === last) {
        e.preventDefault();
        first?.focus();
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (!isTop() || !optsRef.current.onOutside) return;
      const t = e.target;
      if (t instanceof Node && !root.contains(t)) optsRef.current.onOutside(t);
    };

    root.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      cancelAnimationFrame(raf);
      root.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
      const i = stack.lastIndexOf(root);
      if (i >= 0) stack.splice(i, 1);
      if (optsRef.current.restoreFocus !== false && previous && document.contains(previous)) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [active, ref]);
}

/** Locks page scroll while a modal is open. */
export function useScrollLock(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [active]);
}
