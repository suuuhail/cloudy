/**
 * Global keyboard shortcuts (ui.md §2): `n` new post, `g d` / `g c` / `g k` go to dashboard /
 * calendar / channels, `?` shortcut sheet. Ignored while typing or when a modifier is held.
 */
import { useEffect, useRef } from 'react';

export interface ShortcutDef {
  keys: string;
  label: string;
}

export const SHORTCUTS: readonly ShortcutDef[] = [
  { keys: 'n', label: 'New post (Compose)' },
  { keys: 'g d', label: 'Go to Dashboard' },
  { keys: 'g c', label: 'Go to Calendar' },
  { keys: 'g k', label: 'Go to Channels' },
  { keys: '?', label: 'Show keyboard shortcuts' },
  { keys: 'Esc', label: 'Close dialogs and popovers' },
];

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type;
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color'].includes(type);
  }
  return false;
}

export type ShortcutAction = 'compose' | 'dashboard' | 'calendar' | 'channels' | 'help';

const SEQUENCES: Readonly<Record<string, ShortcutAction>> = { d: 'dashboard', c: 'calendar', k: 'channels' };

/** Pure key interpreter (exported for tests): returns the action and the new pending prefix. */
export function interpretKey(key: string, pendingG: boolean): { action: ShortcutAction | null; pendingG: boolean } {
  if (pendingG) {
    const action = SEQUENCES[key.toLowerCase()] ?? null;
    return { action, pendingG: false };
  }
  if (key === 'g' || key === 'G') return { action: null, pendingG: true };
  if (key === 'n' || key === 'N') return { action: 'compose', pendingG: false };
  if (key === '?') return { action: 'help', pendingG: false };
  return { action: null, pendingG: false };
}

export function useShortcuts(onAction: (a: ShortcutAction) => void): void {
  const cb = useRef(onAction);
  cb.current = onAction;
  useEffect(() => {
    let pending = false;
    let timer: number | undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;
      if (document.querySelector('[aria-modal="true"]')) return; // dialogs own the keyboard
      const r = interpretKey(e.key, pending);
      pending = r.pendingG;
      window.clearTimeout(timer);
      if (pending) timer = window.setTimeout(() => (pending = false), 1200);
      if (r.action) {
        e.preventDefault();
        cb.current(r.action);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.clearTimeout(timer);
    };
  }, []);
}
