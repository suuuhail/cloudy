/**
 * One run of the submit job (ADR 0013, docs/spec/clip-submissions.md "A run"). The cron program
 * cron/submitter.ts starts it every minute.
 *
 * 1. Takes its own database lock (runs never overlap), kept alive while it works.
 * 2. Bookkeeping, without Chrome: makes the submissions of newly live posts, marks the missed ones,
 *    writes the 15-minute alerts and the "sign-in ends soon" reminders.
 * 3. Stops there when nothing is due, or while any post is being published or uploaded (posting
 *    comes first; the next minute tries again). The due submissions then carry a note that says so,
 *    which a missed one keeps; so do they when Chrome cannot start or open a page.
 * 4. Starts one Chrome, and per workspace opens its saved session and tries its due submissions,
 *    earliest deadline first, one at a time, for at most 4 minutes in all. Saves the session the
 *    site renewed. Closes Chrome, and stops it by force if it hangs.
 *
 * Every try checks the Submissions page first. A submission is written `sent` before the window's
 * send button is pressed, and a sent one is only ever checked, never pressed again.
 *
 * A submit window Cloudy does not recognise is tried again on a later run, while its deadline
 * allows, and waits for a person after MAX_ATTEMPTS tries (ADR 0016).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sessionStateSchema } from '@cloudclipp/shared';
import { withNamedLock, withWorkspaceOn, type Databases } from '../db/index';
import type { ClipSubmissionRow } from '../db/types';
import type { Logger } from '../log';
import type { Vault } from '../vault/index';
import { pressSend } from './content-rewards/send';
import { reasonKind, siteCampaignNameFromTitle, soundsLikeRefusal } from './content-rewards/site';
import {
  clickWhy,
  closeBrowser,
  closeSubmitWindow,
  findPostOnSubmissions,
  openPage,
  openSubmitWindow,
  pasteLinkNoting,
  readSubmitWindow,
  settle,
  siteSubmissionIdFor,
  skipHeavyContent,
  tickAgreement,
  topmost,
  waitForSendEnabled,
  type Browser,
  type BrowserContext,
  type Page,
} from './content-rewards/steps';
import { RETRY_AFTER_MS, RUN_BUDGET_MS, SCREENSHOT_KEEP_MS, SEND_WAIT_MS, SENT_CHECK_MS, postIdOf } from './rules';
import { markSignedOut, openSession, remindSessionsEnding, storeRenewedSession, type OpenedSession } from './session';
import {
  CHROME_TROUBLE_MESSAGE,
  HELD_BACK_MESSAGE,
  NOT_REACHED_MESSAGE,
  claimNext,
  endAfterError,
  endTry,
  hasDue,
  holdAllForPerson,
  makeSubmissions,
  markSent,
  missedMessage,
  noteWaiting,
  postingBusy,
  sentNeverSeenMessage,
  tend,
  workspacesToTend,
  type PostingBusy,
  type TryEnd,
} from './store';

export interface SubmitterDeps {
  dbs: Databases;
  vault: Vault;
  log: Logger;
  /** The install's AUTH_SECRET: the lock's name is derived from it (as the publisher's is). */
  authSecret: string;
  /** Where screenshots go (`<dataDir>/submissions/`). */
  dataDir: string;
  /** Starts Chrome (cron/submitter.ts decides which). */
  launch: () => Promise<Browser>;
  /** Stops anything Chrome left running after it was closed. */
  afterClose?: () => void;
  now?: () => Date;
  /** Tests: called on every new browser context before it is used. */
  prepareContext?: (context: BrowserContext) => Promise<void>;
}

export interface SubmitterOptions {
  budgetMs?: number;
  signal?: AbortSignal;
  /** After a press, how many times to look for the post on Submissions, and how long to wait between. */
  confirmTries?: number;
  confirmWaitMs?: number;
  /** How long a greyed-out send button is given to become pressable (default SEND_WAIT_MS). */
  sendWaitMs?: number;
}

export interface SubmitterSummary {
  made: number;
  missed: number;
  alerted: number;
  reminded: number;
  tried: number;
  done: number;
  sent: number;
  rehearsed: number;
  needsYou: number;
  failed: number;
  /** A post was being published: Chrome was not started. */
  waited: boolean;
  /** What Chrome waited for, and since when (ISO time), when it waited. */
  waitedFor: PostingBusy['what'] | null;
  waitedSince: string | null;
  /** Chrome was started. */
  chrome: boolean;
  /** Why the run stopped early (a bot check), if it did. */
  stopped: string | null;
}

export type SubmitterResult = { ran: false; reason: 'another_run_is_working' } | { ran: true; lockLost: boolean; summary: SubmitterSummary };

/** The lock's purpose: fixed for one install, unguessable without its AUTH_SECRET. */
export function submitterLockPurpose(authSecret: string): string {
  return `submitter-${createHash('sha256').update(`submitter-lock:${authSecret}`).digest('hex').slice(0, 24)}`;
}

export async function runSubmitter(deps: SubmitterDeps, opts: SubmitterOptions = {}): Promise<SubmitterResult> {
  const held = await withNamedLock(deps.dbs.worker, submitterLockPurpose(deps.authSecret), async (lock) => {
    const signal = opts.signal ? AbortSignal.any([lock.signal, opts.signal]) : lock.signal;
    return runLocked(deps, opts, signal);
  });
  if (!held.acquired) return { ran: false, reason: 'another_run_is_working' };
  return { ran: true, lockLost: held.lost, summary: held.value };
}

/** Posting that looks busy for longer than this is said in the cron log. */
const BUSY_WARN_MS = 30 * 60_000;

function message(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '';
}

async function runLocked(deps: SubmitterDeps, opts: SubmitterOptions, signal: AbortSignal): Promise<SubmitterSummary> {
  const now = deps.now ?? (() => new Date());
  const db = deps.dbs.worker;
  const started = Date.now();
  const budget = opts.budgetMs ?? RUN_BUDGET_MS;
  const sum: SubmitterSummary = { made: 0, missed: 0, alerted: 0, reminded: 0, tried: 0, done: 0, sent: 0, rehearsed: 0, needsYou: 0, failed: 0, waited: false, waitedFor: null, waitedSince: null, chrome: false, stopped: null };
  removeOldScreenshots(deps.dataDir, now());

  const due: string[] = [];
  for (const ws of await workspacesToTend(db)) {
    await withWorkspaceOn(db, ws, async (trx) => {
      sum.made += await makeSubmissions(trx, ws, now());
      const t = await tend(trx, ws, now());
      sum.missed += t.missed;
      sum.alerted += t.alerted;
      if (await hasDue(trx, ws, now())) due.push(ws);
    });
  }
  sum.reminded = await remindSessionsEnding(db, now());
  if (due.length === 0 || signal.aborted) return sum;
  const busy = await postingBusy(db);
  if (busy) {
    sum.waited = true;
    sum.waitedFor = busy.what;
    sum.waitedSince = busy.since.toISOString();
    for (const ws of due) await withWorkspaceOn(db, ws, (trx) => noteWaiting(trx, ws, HELD_BACK_MESSAGE, now()));
    // Posting is never this slow: a delivery or a request stuck this long is the engine's to sort
    // out, and it holds every submission back meanwhile. Said in the cron log, once an hour.
    const over = now().getTime() - busy.since.getTime() - BUSY_WARN_MS;
    if (over > 0 && over % (60 * 60_000) < 60_000) {
      deps.log.warn({ waited_for: busy.what, since: sum.waitedSince }, 'posting has held Chrome back for over 30 minutes; submissions wait meanwhile');
    }
    return sum;
  }

  sum.chrome = true;
  let browser: Browser;
  try {
    browser = await deps.launch();
  } catch (err) {
    // Said on the due submissions too, so they do not go missed without a word; the reason (which may
    // name the server's folders) stays in the log. The run still fails, as before.
    for (const ws of due) await withWorkspaceOn(db, ws, (trx) => noteWaiting(trx, ws, CHROME_TROUBLE_MESSAGE, now())).catch(() => undefined);
    deps.afterClose?.();
    throw err;
  }
  const reached = new Set<string>();
  try {
    for (const ws of due) {
      if (signal.aborted || Date.now() - started > budget) break;
      reached.add(ws);
      const stop = await runWorkspace(deps, opts, browser, ws, sum, () => signal.aborted || Date.now() - started > budget, now);
      if (stop) {
        sum.stopped = stop;
        break;
      }
    }
    // The workspaces this run never got to say so (the others' are noted where their tries stopped).
    for (const ws of due) if (!reached.has(ws)) await withWorkspaceOn(db, ws, (trx) => noteWaiting(trx, ws, NOT_REACHED_MESSAGE, now()));
  } finally {
    await closeBrowser(browser, 5_000);
    deps.afterClose?.();
  }
  return sum;
}

function count(sum: SubmitterSummary, row: ClipSubmissionRow): void {
  if (row.state === 'done') sum.done++;
  else if (row.state === 'sent') sum.sent++;
  else if (row.state === 'rehearsed') sum.rehearsed++;
  else if (row.state === 'needs_you') sum.needsYou++;
  else if (row.state === 'failed') sum.failed++;
  else if (row.state === 'missed') sum.missed++;
}

const SIGN_IN_AGAIN = 'Content Rewards signed Cloudy out. Run `cloudy-push cr-session` on your PC to sign in again.';

/** Tries one workspace's due submissions. Returns why the whole run must stop, or null. */
async function runWorkspace(
  deps: SubmitterDeps,
  opts: SubmitterOptions,
  browser: Browser,
  ws: string,
  sum: SubmitterSummary,
  outOfTime: () => boolean,
  now: () => Date,
): Promise<string | null> {
  const db = deps.dbs.worker;
  const hold = (msg: string) => withWorkspaceOn(db, ws, (trx) => holdAllForPerson(trx, ws, msg, now())).then((n) => void (sum.needsYou += n));

  let session: OpenedSession | null;
  try {
    session = await withWorkspaceOn(db, ws, (trx) => openSession(trx, deps.vault, ws));
  } catch (err) {
    deps.log.error({ err: message(err), workspace_id: ws }, 'the saved Content Rewards session could not be opened');
    await hold('Cloudy could not read the saved Content Rewards sign-in. Run `cloudy-push cr-session` on your PC again.');
    return null;
  }
  if (!session) {
    await hold('No Content Rewards sign-in in Cloudy yet. Run `cloudy-push cr-session` on your PC.');
    return null;
  }
  if (session.signedOut) {
    await hold(SIGN_IN_AGAIN);
    return null;
  }

  // A page Chrome cannot open stops this workspace for this minute, not the others.
  const trouble = async (err: unknown): Promise<null> => {
    deps.log.error({ err: message(err), workspace_id: ws }, "Chrome could not open a page for this workspace's submissions");
    await withWorkspaceOn(db, ws, (trx) => noteWaiting(trx, ws, CHROME_TROUBLE_MESSAGE, now())).catch(() => undefined);
    return null;
  };
  const notReached = () => withWorkspaceOn(db, ws, (trx) => noteWaiting(trx, ws, NOT_REACHED_MESSAGE, now())).catch(() => undefined);
  let context: BrowserContext;
  try {
    context = await browser.newContext({ storageState: session.state, viewport: { width: 1440, height: 900 } });
  } catch (err) {
    return trouble(err);
  }
  let signedOut = false;
  // The session is saved back only once a page opened: a context that never reached the site renewed nothing.
  let reached = false;
  try {
    let page: Page;
    try {
      await deps.prepareContext?.(context);
      await skipHeavyContent(context);
      page = await context.newPage();
    } catch (err) {
      return await trouble(err);
    }
    reached = true;
    for (;;) {
      if (outOfTime()) {
        await notReached();
        break;
      }
      const sub = await withWorkspaceOn(db, ws, (trx) => claimNext(trx, ws, now()));
      if (!sub) break;
      sum.tried++;
      let outcome: TryOutcome;
      try {
        outcome = await tryOne(deps, opts, page, ws, sub, now);
      } catch (err) {
        // The log gets Playwright's first line and what stood in the way (not its whole call log, which
        // repeats the user's links and page); the submission keeps the first line and what the page showed.
        deps.log.warn({ err: clickWhy(err), submission_id: sub.id }, 'a submission try broke off');
        const shot = await screenshot(page, deps.dataDir, sub.id);
        const row = await withWorkspaceOn(db, ws, (trx) => endAfterError(trx, ws, sub.id, `This try broke off: ${message(err)}`, now(), RETRY_AFTER_MS, shot));
        count(sum, row);
        continue;
      }
      if (outcome.kind === 'signed_out') {
        signedOut = true;
        await withWorkspaceOn(db, ws, async (trx) => {
          await markSignedOut(trx, ws, now());
          if (sub.state === 'sent') await endTry(trx, ws, sub.id, { state: 'sent', nextTryAt: new Date(now().getTime() + RETRY_AFTER_MS) }, now());
          else await endTry(trx, ws, sub.id, { state: 'needs_you', message: SIGN_IN_AGAIN }, now());
        });
        await hold(SIGN_IN_AGAIN);
        break;
      }
      if (outcome.kind === 'bot_check') {
        const shot = await screenshot(page, deps.dataDir, sub.id);
        await withWorkspaceOn(db, ws, (trx) =>
          sub.state === 'sent'
            ? endTry(trx, ws, sub.id, { state: 'sent', screenshot: shot, nextTryAt: new Date(now().getTime() + RETRY_AFTER_MS) }, now())
            : endTry(trx, ws, sub.id, { state: 'needs_you', message: outcome.message, screenshot: shot }, now()),
        );
        sum.needsYou++;
        await notReached();
        return outcome.message;
      }
      const end = outcome.end;
      if (outcome.shot) end.screenshot = await screenshot(page, deps.dataDir, sub.id);
      const row = await withWorkspaceOn(db, ws, (trx) => endTry(trx, ws, sub.id, end, now()));
      count(sum, row);
    }
  } finally {
    if (!signedOut && reached) {
      try {
        const state = sessionStateSchema.parse(await context.storageState());
        await withWorkspaceOn(db, ws, (trx) => storeRenewedSession(trx, deps.vault, ws, state, now()));
      } catch (err) {
        deps.log.warn({ err: message(err), workspace_id: ws }, 'the renewed Content Rewards session could not be saved');
      }
    }
    await context.close().catch(() => undefined);
  }
  return null;
}

type TryOutcome = { kind: 'end'; end: TryEnd; shot: boolean } | { kind: 'signed_out' } | { kind: 'bot_check'; message: string };

const BOT_CHECK = 'Content Rewards showed a check that you are human. Cloudy never answers one: submit by hand, and Cloudy tries again on its next run.';

function ended(end: TryEnd, shot = false): TryOutcome {
  return { kind: 'end', end, shot };
}

/**
 * A page Cloudy does not recognise: tried again on a later run while the deadline allows (on
 * 2026-11-27 the site showed two kinds of submit window within minutes; ADR 0016). Nothing was
 * pressed. endTry makes it needs_you once it has had MAX_ATTEMPTS tries.
 */
function notAsExpected(message: string, now: () => Date): TryOutcome {
  return ended({ state: 'waiting', message, nextTryAt: new Date(now().getTime() + RETRY_AFTER_MS) }, true);
}

/** How a reason Cloudy knows ends the try; null for no reason, or words it does not know. */
function knownReason(reason: string | null, siteCampaign: string | null): TryOutcome | null {
  if (!reason) return null;
  const kind = reasonKind(reason, siteCampaign);
  if (kind === 'already_here') return ended({ state: 'done', message: reason });
  if (kind === 'too_late') return ended({ state: 'missed', message: reason }, true);
  if (kind === 'already_elsewhere') return ended({ state: 'failed', message: reason }, true);
  return null;
}

/** One try of one submission (spec, "The steps of one submission"). */
async function tryOne(deps: SubmitterDeps, opts: SubmitterOptions, page: Page, ws: string, sub: ClipSubmissionRow, now: () => Date): Promise<TryOutcome> {
  const postId = postIdOf(sub.post_url);
  if (!postId) return ended({ state: sub.state === 'sent' ? 'needs_you' : 'failed', message: `Cloudy cannot read the post's link: ${sub.post_url}` });

  // 1. Check first: the Submissions page.
  const first = await findPostOnSubmissions(page, postId);
  if (first.look.signedOut) return { kind: 'signed_out' };
  if (first.look.botCheck) return { kind: 'bot_check', message: BOT_CHECK };
  if (first.found) {
    const siteId = await siteSubmissionIdFor(page, postId);
    return ended({ state: 'done', siteSubmissionId: siteId, message: sub.state === 'sent' ? null : 'It was already on the Submissions page.' });
  }

  // A pressed one is only ever checked.
  if (sub.state === 'sent') {
    const sentAt = sub.sent_at ?? now();
    if (now().getTime() - sentAt.getTime() < SENT_CHECK_MS) return ended({ state: 'sent', nextTryAt: new Date(now().getTime() + 60_000) });
    return ended({ state: 'needs_you', message: sentNeverSeenMessage(sentAt) }, true);
  }

  if (now() >= sub.deadline_at) return ended({ state: 'missed', message: missedMessage(sub.message) });

  // 2. The campaign page.
  const look = await openPage(page, sub.campaign_url);
  if (look.signedOut) return { kind: 'signed_out' };
  if (look.botCheck) return { kind: 'bot_check', message: BOT_CHECK };
  const siteCampaign = siteCampaignNameFromTitle(look.title);

  // 3-4. The submit window, and the link. A window Cloudy does not recognise is tried again later.
  const opened = await openSubmitWindow(page);
  if (!opened.ok) return notAsExpected(`The campaign page did not look as expected: ${opened.reason}.`, now);
  const pasted = await pasteLinkNoting(page, sub.post_url);
  if (!pasted.ok) return notAsExpected(`The submit window did not look as expected: ${pasted.reason}.`, now);
  const before = pasted.before;

  // 5. The window's own reason, if it gives one (never a line it showed before the link went in).
  //    A reason Cloudy knows ends the try, as do other words that read as a refusal. Any other
  //    words are not taken as a refusal until the send button agrees (step 7; ADR 0016).
  let window = await readSubmitWindow(page, { before });
  const known = knownReason(window.reason, siteCampaign);
  if (known) return known;
  if (window.reason && soundsLikeRefusal(window.reason)) return ended({ state: 'failed', message: window.reason }, true);
  const unsure = window.reason;

  // 6-7. The agreement box, then the send button must be pressable. A greyed-out one is given a
  //      few seconds more, while the site may still be checking the link.
  const ticked = await tickAgreement(page);
  if (!ticked.ok) return notAsExpected(`The submit window did not look as expected: ${ticked.reason}.`, now);
  window = await readSubmitWindow(page, { before });
  if (window.sendEnabled !== true) window = await waitForSendEnabled(page, { before, limitMs: opts.sendWaitMs ?? SEND_WAIT_MS });
  const words = window.reason ?? unsure;
  const late = knownReason(window.reason, siteCampaign);
  if (late) return late;
  if (window.sendEnabled === null) return notAsExpected(`The submit window did not look as expected: Cloudy found no single send button in it${words ? ` (the window said: ${words})` : ''}.`, now);
  if (window.sendEnabled !== true) {
    // A reason Cloudy knows, shown anywhere new in the window (not only above its checks).
    const shownElsewhere = knownReason(window.added, siteCampaign);
    if (shownElsewhere) return shownElsewhere;
    if (words) return ended({ state: 'failed', message: words }, true);
    return ended({ state: 'failed', message: `The window would not take it: its Submit clip button stayed greyed out${window.added ? ` (the window said: ${window.added})` : ''}.` }, true);
  }
  if (window.reason && soundsLikeRefusal(window.reason)) return ended({ state: 'failed', message: window.reason }, true);
  if (words) deps.log.info({ submission_id: sub.id, words }, 'the submit window showed words Cloudy does not know, and its send button could be pressed');

  // 8. A dry run stops here.
  if (sub.dry_run) {
    const shot = await screenshot(page, deps.dataDir, sub.id);
    await closeSubmitWindow(page);
    return ended({ state: 'rehearsed', message: `Dry run: every step worked; Submit clip was not pressed.${words ? ` The window also said: ${words}` : ''}`, screenshot: shot });
  }

  // Write first, then press.
  await withWorkspaceOn(deps.dbs.worker, ws, (trx) => markSent(trx, ws, sub.id, now()));
  const press = await pressSend(page);
  if (!press.pressed) return ended({ state: 'needs_you', message: `Submit clip was not pressed: ${press.reason}.`, clearSent: true }, true);

  // 9. Close what the site shows next, then look for the post.
  await settle(page, 10_000);
  const said = (await (await topmost(page)).innerText({ timeout: 5_000 }).catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 200);
  await page.keyboard.press('Escape').catch(() => undefined);
  const tries = opts.confirmTries ?? 3;
  for (let i = 0; i < tries; i++) {
    const seen = await findPostOnSubmissions(page, postId);
    if (seen.look.signedOut || seen.look.botCheck) break;
    if (seen.found) {
      const siteId = await siteSubmissionIdFor(page, postId);
      return ended({ state: 'done', siteSubmissionId: siteId, message: null });
    }
    if (i < tries - 1) await page.waitForTimeout(opts.confirmWaitMs ?? 5_000);
  }
  return ended({ state: 'sent', nextTryAt: new Date(now().getTime() + 60_000), message: `Submitted${said ? ` (the site said: "${said}")` : ''}; waiting for it to show on the Submissions page.` });
}

/** How often a screenshot Chrome could not capture yet is taken again, and the wait before each. */
const SHOT_RETRIES = 2;
const SHOT_RETRY_WAIT_MS = 500;

/**
 * Saves what the page shows, for the Submissions page. Null when it cannot.
 *
 * Just after a page failed to load, Chrome may not have drawn its error page yet and answers
 * "Unable to capture screenshot" at once (seen in the broke-off test, about 1 run in 4). That one is
 * taken again after a short wait; anything else (a timeout, a closed page) is not.
 */
async function screenshot(page: Page, dataDir: string, id: string): Promise<string | null> {
  const name = `${id}.png`;
  const path = join(dataDir, 'submissions', name);
  try {
    mkdirSync(join(dataDir, 'submissions'), { recursive: true });
  } catch {
    return null;
  }
  for (let i = 0; ; i++) {
    try {
      await page.screenshot({ path, timeout: 15_000 });
      return name;
    } catch (err) {
      if (i >= SHOT_RETRIES || page.isClosed() || !/Unable to capture screenshot/i.test(String(err))) return null;
      await new Promise((resolve) => setTimeout(resolve, SHOT_RETRY_WAIT_MS));
    }
  }
}

/** Screenshots are kept 14 days. Best effort. */
function removeOldScreenshots(dataDir: string, now: Date): void {
  const dir = join(dataDir, 'submissions');
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    try {
      const p = join(dir, n);
      if (now.getTime() - statSync(p).mtimeMs > SCREENSHOT_KEEP_MS) rmSync(p, { force: true });
    } catch {
      // gone already
    }
  }
}
