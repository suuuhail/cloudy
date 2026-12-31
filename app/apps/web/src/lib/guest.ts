/**
 * The guest demo in the browser (ADR 0023). The server decides everything about it. This file only
 * remembers that this browser has a demo: the guest is deleted minutes after the end, and from then
 * on the server cannot tell the visitor what happened to it any more.
 */
const MARK = 'cc.guest-demo';

export function rememberGuestDemo(): void {
  try {
    window.localStorage.setItem(MARK, '1');
  } catch {
    // Storage is unavailable: a visitor who comes back late sees the plain sign-in page.
  }
}

export function forgetGuestDemo(): void {
  try {
    window.localStorage.removeItem(MARK);
  } catch {
    // storage unavailable
  }
}

export function hadGuestDemo(): boolean {
  try {
    return window.localStorage.getItem(MARK) !== null;
  } catch {
    return false;
  }
}

/** "23 h left", "45 min left": rounded down, so it never promises more time than there is. */
export function demoTimeLeft(endsAt: number, now: number): string {
  const minutes = Math.floor((endsAt - now) / 60_000);
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h left`;
  return minutes >= 1 ? `${minutes} min left` : 'less than a minute left';
}
