/**
 * THE ONE STEP THAT SENDS A CLIP (ADR 0013): presses the submit window's own "Submit clip".
 *
 * Only the submit job (../run.ts) calls it, after it has written the submission as `sent` (the
 * publisher's rule: write first, then send; a submission marked sent is never pressed again).
 * `cloudy-push cr-map` never imports this file. It refuses, without pressing anything, unless the
 * window is open and marked as a dialog (so its own button can be told from the page's), the
 * agreement box is ticked, and exactly one "Submit clip" button in the window can be pressed.
 * Only when nothing in the window says "Submit clip" is its send button the one found another way
 * (ADR 0016: one button named like "Submit", or the window's only submit-type button), the same
 * button readSubmitWindow has just judged pressable; the rules above apply to it unchanged.
 */
import { WORDS } from './site';
import { otherSendButton, readSubmitWindow, submitWindow, submitWindowOpen, type Locator, type Page } from './steps';

/** `pressed`: the button was clicked, or a click was started, so the clip may have gone. */
export type PressResult = { ok: true; pressed: true } | { ok: false; pressed: boolean; reason: string };

export async function pressSend(page: Page): Promise<PressResult> {
  if (!(await submitWindowOpen(page))) return { ok: false, pressed: false, reason: 'the submit window is not open' };
  const { scope, isDialog } = await submitWindow(page);
  if (!isDialog) return { ok: false, pressed: false, reason: "the submit window is not marked as a dialog, so its own button cannot be told from the page's; nothing was pressed" };
  const state = await readSubmitWindow(page);
  if (state.agreementTicked !== true) return { ok: false, pressed: false, reason: 'the agreement box is not ticked; nothing was pressed' };
  if (state.sendEnabled !== true) return { ok: false, pressed: false, reason: "the window's Submit clip button cannot be pressed; nothing was pressed" };
  const exact = scope.getByRole('button', { name: WORDS.submitClip });
  const buttons = await exact.count();
  let send: Locator | null = buttons === 1 ? exact : null;
  if (buttons === 0 && (await scope.getByRole('link', { name: WORDS.submitClip }).count()) === 0) send = await otherSendButton(scope);
  if (!send) return { ok: false, pressed: false, reason: 'the window does not have exactly one Submit clip button; nothing was pressed' };
  try {
    await send.click({ timeout: 10_000 });
  } catch (err) {
    // The click may or may not have reached the page: count it as pressed.
    return { ok: false, pressed: true, reason: `pressing Submit clip did not finish: ${(err instanceof Error ? err.message : String(err)).split('\n')[0] ?? ''}` };
  }
  return { ok: true, pressed: true };
}
