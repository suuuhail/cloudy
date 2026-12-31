/**
 * Content Rewards submissions in the database (ADR 0013, docs/spec/clip-submissions.md).
 *
 * Outside `engine/`: deliveries, parts, pieces and channels are only read, never changed, and the
 * engine never reads a submission. Every statement names its workspace, except the three scans
 * marked with acrossWorkspaces() (the submit job serves every workspace).
 */
import type { Kysely } from 'kysely';
import {
  CLIP_SUBMISSION_RETRY_STATES,
  SUBMITTED_PLATFORM_NAME,
  clipSubmissionSchema,
  isSubmittedPlatform,
  type ClipSubmission,
  type SubmittedPlatform,
  type ClipSubmissionState,
  type ConnectorId,
  type DeliverySubmission,
} from '@cloudclipp/shared';
import { readDetails } from '../campaign-details';
import { acrossWorkspaces, type Queryable, type Trx } from '../db/index';
import { isDuplicateKey } from '../db/errors';
import type { ClipSubmissionRow, DB } from '../db/types';
import { emitEvent } from '../events/index';
import { CLAIM_MS, MAX_ATTEMPTS, SENT_CHECK_MS, alertDue, canMove, cleanMessage, deadlineFor, submitTarget, type SubmitTarget } from './rules';

// ================================================================================================
// across workspaces (the submit job)
// ================================================================================================

/** The workspaces the submit job has bookkeeping in: a campaign switched on, or a submission not yet final. */
export async function workspacesToTend(db: Kysely<DB>): Promise<string[]> {
  const campaigns = await acrossWorkspaces({ reason: 'submissions: finds the workspaces with Submit automatically on for a campaign', tables: ['campaign'] }, () =>
    db.selectFrom('campaign').select('workspace_id').distinct().where('auto_submit_from', 'is not', null).where('archived_at', 'is', null).execute(),
  );
  const open = await acrossWorkspaces({ reason: 'submissions: finds the workspaces with submissions that are not finished', tables: ['clip_submission'] }, () =>
    db.selectFrom('clip_submission').select('workspace_id').distinct().where('state', 'in', ['waiting', 'working', 'sent']).execute(),
  );
  return [...new Set([...campaigns, ...open].map((r) => r.workspace_id))].sort();
}

/** The Sandbox: its posts are answered inside the publisher and reach no real platform. */
const PRETEND_PLATFORM: ConnectorId = 'sandbox';

/** What holds Chrome back: a delivery `publishing` (not only waiting for its recheck), or a request being sent. */
export interface PostingBusy {
  what: 'publishing' | 'sending';
  /**
   * When the oldest of them began: for a delivery, its last move into `publishing` or the end of
   * its last recheck, whichever is later (the wait for a recheck held nothing back, ADR 0021); for a
   * request, its departure.
   */
  since: Date;
}

/**
 * Whether any post is being published or sent in any workspace: Chrome then waits (ADR 0013 §6 as
 * changed by ADR 0021, spec "A run" step 3). That is a delivery in `publishing` that is not only
 * waiting for its recheck, or an attempt in flight: outcome `dispatching`, a request on its way, a
 * send or an upload at commit time (engine.md §9; the sweeper turns stale ones into `unknown`).
 * Uploads while a delivery is `preparing` have no attempt and were never counted.
 *
 * An `unknown` attempt is not in flight. Its request is over and it waits for a check, or for a
 * person, and a cancelled delivery keeps its `unknown` attempt for ever. Counting it (as
 * `open_part_id` does) stopped every submission from 2026-12-04, when a post cancelled during
 * the proxy outage kept one. A `publishing` delivery with one sends nothing until the recheck
 * decides (I5; the recheck only reads), so it does not count either (ADR 0021): during an outage
 * that wait lasted about 38 minutes, longer than a submission's 30-minute window.
 *
 * A post to the pretend platform never counts (ADR 0023): the publisher answers it itself, with
 * nothing uploaded and nothing sent. Without this, the guests of the demo could hold back the
 * submissions of real posts for as long as they like. Only a post that is known to be on a
 * pretend channel is left out.
 *
 * Only the kind and the oldest time leave here, never which post or whose: this scans every workspace.
 */
export async function postingBusy(db: Kysely<DB>): Promise<PostingBusy | null> {
  // A delivery's updated_at moves with every engine write, so its last move into `publishing` says since when.
  // A publishing delivery with an `unknown` attempt only waits for its recheck: the engine sends
  // nothing for it until the reconcile decides (engine.md §10, I5), and the recheck only reads.
  // It does not hold Chrome back (ADR 0021); a resend after the recheck is a new attempt, counted below.
  // The attempts and parts below are matched on the delivery's own workspace_id, so they need no
  // exemption: the workspace-filter check still reads them.
  const publishing = await acrossWorkspaces(
    { reason: 'submissions: is a post being published in any workspace, so Chrome waits', tables: ['delivery', 'delivery_state_change'] },
    () =>
      db
        .selectFrom('delivery as d')
        .leftJoin('delivery_state_change as sc', (j) => j.onRef('sc.workspace_id', '=', 'd.workspace_id').onRef('sc.delivery_id', '=', 'd.id').on('sc.to_state', '=', 'publishing'))
        .select(['d.id', 'd.updated_at'])
        .select((eb) => eb.fn.max('sc.at').as('entered_at'))
        // When its last recheck ended (found or not found): it held nothing back until then.
        .select((eb) =>
          eb
            .selectFrom('attempt as ra')
            .innerJoin('part as rp', (j) => j.onRef('rp.workspace_id', '=', 'ra.workspace_id').onRef('rp.id', '=', 'ra.part_id'))
            .select((sub) => sub.fn.max('ra.resolved_at').as('t'))
            .whereRef('rp.workspace_id', '=', 'd.workspace_id')
            .whereRef('rp.delivery_id', '=', 'd.id')
            .where('ra.outcome', 'in', ['reconciled_found', 'reconciled_absent'])
            .as('rechecked_at'),
        )
        .where('d.state', '=', 'publishing')
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('channel as ch')
                .select('ch.id')
                .whereRef('ch.workspace_id', '=', 'd.workspace_id')
                .whereRef('ch.id', '=', 'd.channel_id')
                .where('ch.connector_id', '=', PRETEND_PLATFORM),
            ),
          ),
        )
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('attempt as a')
                .innerJoin('part as p', (j) => j.onRef('p.workspace_id', '=', 'a.workspace_id').onRef('p.id', '=', 'a.part_id'))
                .select('a.id')
                .whereRef('p.workspace_id', '=', 'd.workspace_id')
                .whereRef('p.delivery_id', '=', 'd.id')
                .where('a.outcome', '=', 'unknown'),
            ),
          ),
        )
        .groupBy(['d.workspace_id', 'd.id', 'd.updated_at'])
        .execute(),
  );
  const sending = await acrossWorkspaces({ reason: 'submissions: is a request being sent (an attempt dispatching) in any workspace, so Chrome waits', tables: ['attempt'] }, () =>
    db
      .selectFrom('attempt as a')
      .select('a.dispatched_at')
      .where('a.outcome', '=', 'dispatching')
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('part as p')
              .innerJoin('delivery as d', (j) => j.onRef('d.workspace_id', '=', 'p.workspace_id').onRef('d.id', '=', 'p.delivery_id'))
              .innerJoin('channel as ch', (j) => j.onRef('ch.workspace_id', '=', 'd.workspace_id').onRef('ch.id', '=', 'd.channel_id'))
              .select('p.id')
              .whereRef('p.workspace_id', '=', 'a.workspace_id')
              .whereRef('p.id', '=', 'a.part_id')
              .where('ch.connector_id', '=', PRETEND_PLATFORM),
          ),
        ),
      )
      .orderBy('a.dispatched_at')
      .limit(1)
      .executeTakeFirst(),
  );
  const found: PostingBusy[] = [
    ...publishing.map((r) => {
      const entered = r.entered_at ? new Date(r.entered_at) : r.updated_at;
      const rechecked = r.rechecked_at ? new Date(r.rechecked_at) : null;
      return { what: 'publishing' as const, since: rechecked && rechecked.getTime() > entered.getTime() ? rechecked : entered };
    }),
    ...(sending ? [{ what: 'sending' as const, since: sending.dispatched_at }] : []),
  ];
  if (found.length === 0) return null;
  return found.reduce((oldest, b) => (b.since.getTime() < oldest.since.getTime() ? b : oldest));
}

/**
 * The notes a run leaves on due `waiting` submissions it did not try this minute, so one whose
 * window closes meanwhile says why (its message, its missed message, its missed alert). Each names
 * no post: what holds Chrome back may be another workspace's. The waiting state already says it
 * will be tried again, so the notes do not.
 */
export const HELD_BACK_MESSAGE = 'Held back: a post was being uploaded or published, and posting comes first.';
/** Chrome could not start, or could not open a page for this workspace. Why stays in the submit job's log (it may name the server's folders). */
export const CHROME_TROUBLE_MESSAGE = "Cloudy's Chrome could not start or open a page on the server (the submit job's log says why).";
/** The run stopped (its 4 minutes ran out, or a check stopped it) before it got to this one. */
export const NOT_REACHED_MESSAGE = "Not tried: Cloudy's Chrome stopped or ran out of time before it got to this one.";
const RUN_NOTES = [HELD_BACK_MESSAGE, CHROME_TROUBLE_MESSAGE, NOT_REACHED_MESSAGE];

/**
 * Leaves a run's note on a workspace's due `waiting` submissions. A newer note replaces an older
 * one; a message a try left is never replaced: that one says more.
 */
export async function noteWaiting(trx: Trx, workspaceId: string, note: string, now: Date): Promise<number> {
  const res = await trx
    .updateTable('clip_submission')
    .set({ message: note })
    .where('workspace_id', '=', workspaceId)
    .where('state', '=', 'waiting')
    .where('next_try_at', '<=', now)
    .where((eb) => eb.or([eb('message', 'is', null), eb.and([eb('message', 'in', RUN_NOTES), eb('message', '<>', note)])]))
    .executeTakeFirst();
  return Number(res.numUpdatedRows);
}

/** A missed one's message: the window closed, and the last thing a try or a run said about it. */
export function missedMessage(previous: string | null): string {
  return cleanMessage(`The submission window closed before it could go in.${previous ? ` Last: ${previous}` : ''}`);
}

// ================================================================================================
// per workspace: making, sweeping, alerting
// ================================================================================================

interface SwitchedOnCampaign {
  id: string;
  name: string;
  target: SubmitTarget;
  from: Date;
  dryRun: boolean;
}

/** Active and Stopped campaigns alike: a Stopped campaign's posts that still go out are submitted too (owner, 2026-11-26). */
async function switchedOnCampaigns(trx: Queryable, workspaceId: string): Promise<SwitchedOnCampaign[]> {
  const rows = await trx
    .selectFrom('campaign')
    .select(['id', 'name', 'details', 'details_updated_at', 'auto_submit_from', 'auto_submit_dry_run'])
    .where('workspace_id', '=', workspaceId)
    .where('auto_submit_from', 'is not', null)
    .where('archived_at', 'is', null)
    .execute();
  return rows.flatMap((r) => {
    const { details, saved } = readDetails(r);
    const target = saved ? submitTarget(details) : null;
    return target && r.auto_submit_from ? [{ id: r.id, name: r.name, target, from: r.auto_submit_from, dryRun: r.auto_submit_dry_run }] : [];
  });
}

/** A live post that may become a submission: its delivery, campaign, platform, link and live time. */
interface LivePost {
  deliveryId: string;
  campaignId: string;
  platform: string;
  postUrl: string;
  liveAt: Date;
}

async function livePostsWithoutSubmission(trx: Queryable, workspaceId: string, campaignIds: readonly string[], since: Date): Promise<LivePost[]> {
  if (campaignIds.length === 0) return [];
  const rows = await trx
    .selectFrom('delivery as d')
    .innerJoin('piece as p', (j) => j.onRef('p.workspace_id', '=', 'd.workspace_id').onRef('p.id', '=', 'd.piece_id'))
    .innerJoin('channel as ch', (j) => j.onRef('ch.workspace_id', '=', 'd.workspace_id').onRef('ch.id', '=', 'd.channel_id'))
    .innerJoin('part as pt', (j) => j.onRef('pt.workspace_id', '=', 'd.workspace_id').onRef('pt.delivery_id', '=', 'd.id'))
    .leftJoin('clip_submission as cs', (j) => j.onRef('cs.workspace_id', '=', 'd.workspace_id').onRef('cs.delivery_id', '=', 'd.id'))
    .select(['d.id as deliveryId', 'p.campaign_id as campaignId', 'ch.connector_id as platform', 'pt.permalink as postUrl', 'd.published_at as liveAt'])
    .where('d.workspace_id', '=', workspaceId)
    .where('p.workspace_id', '=', workspaceId)
    .where('ch.workspace_id', '=', workspaceId)
    .where('pt.workspace_id', '=', workspaceId)
    .where((eb) => eb.or([eb('cs.workspace_id', '=', workspaceId), eb('cs.workspace_id', 'is', null)]))
    .where('cs.id', 'is', null)
    .where('pt.kind', '=', 'root')
    // A root part replaced by a new one ("It's not there, publish now" on a natively scheduled post) links the old post.
    .where('pt.state', '<>', 'replaced')
    .where('d.state', '=', 'published')
    .where('d.verification', '=', 'verified')
    .where('pt.permalink', 'is not', null)
    .where('d.published_at', '>=', since)
    .where('p.campaign_id', 'in', [...campaignIds])
    .execute();
  return rows.flatMap((r) => (r.campaignId && r.postUrl && r.liveAt ? [{ deliveryId: r.deliveryId, campaignId: r.campaignId, platform: r.platform, postUrl: r.postUrl, liveAt: r.liveAt }] : []));
}

/**
 * Platforms Cloudy began to submit after "Submit automatically" could already be on, each with the
 * migration that made it submittable (ADR 0017 §6). A post on one that went live before that
 * migration finished on this install, and that Cloudy first finds past its deadline, is left out
 * (no row, no alert): it went live before Cloudy submitted that platform at all. So the first run
 * after the release never turns the Facebook reels of the days before into a burst of "missed"
 * alerts. A post still inside its deadline is submitted as usual, and a post that went live after
 * the migration is missed with its alert like any other.
 */
const SUBMITTED_SINCE_MIGRATION: Readonly<Partial<Record<SubmittedPlatform, string>>> = { facebook: '0013' };

/**
 * When a migration finished on this install (the migration ledger; not a tenant table). Null when
 * the ledger does not say, and then nothing is left out: the publisher and this job refuse to
 * start while a migration is pending, so it always says.
 */
async function migrationFinishedAt(trx: Queryable, version: string): Promise<Date | null> {
  const row = await trx.selectFrom('schema_migrations').select('finished_at').where('version', '=', version).executeTakeFirst();
  return row?.finished_at ?? null;
}

/**
 * Makes the submissions of one workspace's newly live posts (spec, "When a post becomes a
 * submission"). A post found after its deadline is recorded as missed, with its alert, except one
 * that went live before its platform was submitted at all (SUBMITTED_SINCE_MIGRATION).
 */
export async function makeSubmissions(trx: Trx, workspaceId: string, now: Date): Promise<number> {
  const campaigns = await switchedOnCampaigns(trx, workspaceId);
  if (campaigns.length === 0) return 0;
  const byId = new Map(campaigns.map((c) => [c.id, c]));
  const since = new Date(Math.min(...campaigns.map((c) => c.from.getTime())));
  const posts = await livePostsWithoutSubmission(trx, workspaceId, [...byId.keys()], since);
  const submittedSince = new Map<string, Date | null>();
  let made = 0;
  for (const p of posts) {
    const c = byId.get(p.campaignId);
    if (!c || p.liveAt < c.from) continue;
    if (!isSubmittedPlatform(p.platform)) continue;
    if (!c.target.platforms.has(p.platform)) continue;
    const deadline = deadlineFor(p.liveAt, c.target.minutes);
    const late = deadline <= now;
    const sinceMigration = SUBMITTED_SINCE_MIGRATION[p.platform];
    if (late && sinceMigration) {
      if (!submittedSince.has(sinceMigration)) submittedSince.set(sinceMigration, await migrationFinishedAt(trx, sinceMigration));
      const from = submittedSince.get(sinceMigration);
      if (from && p.liveAt < from) continue;
    }
    try {
      await trx
        .insertInto('clip_submission')
        .values({
          workspace_id: workspaceId,
          delivery_id: p.deliveryId,
          campaign_id: c.id,
          platform: p.platform,
          post_url: p.postUrl,
          campaign_url: c.target.campaignUrl,
          state: late ? 'missed' : 'waiting',
          dry_run: c.dryRun,
          live_at: p.liveAt,
          deadline_at: deadline,
          next_try_at: now,
          message: late ? 'Cloudy saw this post live only after its submission window had closed.' : null,
          finished_at: late ? now : null,
        })
        .execute();
    } catch (err) {
      // One per delivery, ever: "Submit now" made it at the same moment.
      if (isDuplicateKey(err)) continue;
      throw err;
    }
    made++;
    if (late) {
      const row = await bySubmissionDelivery(trx, workspaceId, p.deliveryId);
      if (row) await alert(trx, row, 'submission.missed', c.name);
    }
  }
  return made;
}

async function bySubmissionDelivery(trx: Queryable, workspaceId: string, deliveryId: string): Promise<ClipSubmissionRow | undefined> {
  return trx.selectFrom('clip_submission').selectAll().where('workspace_id', '=', workspaceId).where('delivery_id', '=', deliveryId).executeTakeFirst();
}

async function campaignName(trx: Queryable, workspaceId: string, campaignId: string): Promise<string> {
  const row = await trx.selectFrom('campaign').select('name').where('workspace_id', '=', workspaceId).where('id', '=', campaignId).executeTakeFirst();
  return row?.name ?? 'A campaign';
}

type AlertType = 'submission.overdue' | 'submission.needs_you' | 'submission.failed' | 'submission.missed';

/** One bell alert about one submission (projected by events/projector.ts). Never a dry run's. */
async function alert(trx: Trx, row: ClipSubmissionRow, type: AlertType, name?: string): Promise<void> {
  if (row.dry_run) return;
  await emitEvent(trx, {
    type,
    subjectKind: 'delivery',
    subjectId: row.delivery_id,
    workspaceId: row.workspace_id,
    payload: {
      submissionId: row.id,
      campaignName: name ?? (await campaignName(trx, row.workspace_id, row.campaign_id)),
      platform: row.platform,
      postUrl: row.post_url,
      campaignUrl: row.campaign_url,
      reason: row.message ?? '',
    },
  });
}

/**
 * The run's bookkeeping for one workspace: a waiting submission past its deadline (never pressed)
 * becomes missed; a claim that ran out goes back to waiting; the 15-minute alerts are written.
 */
export async function tend(trx: Trx, workspaceId: string, now: Date): Promise<{ missed: number; released: number; alerted: number }> {
  let missed = 0;
  const late = await trx
    .selectFrom('clip_submission')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('state', '=', 'waiting')
    .where('sent_at', 'is', null)
    .where('deadline_at', '<=', now)
    .forUpdate()
    .execute();
  for (const row of late) {
    // The last thing a try or the run said stays, so a missed one says why it did not go in.
    const message = missedMessage(row.message);
    await trx.updateTable('clip_submission').set({ state: 'missed', message, finished_at: now }).where('workspace_id', '=', workspaceId).where('id', '=', row.id).execute();
    await alert(trx, { ...row, message }, 'submission.missed');
    missed++;
  }
  const released = await trx
    .updateTable('clip_submission')
    .set({ state: 'waiting', claimed_until: null, next_try_at: now })
    .where('workspace_id', '=', workspaceId)
    .where('state', '=', 'working')
    .where('claimed_until', '<', now)
    .executeTakeFirst();
  let alerted = 0;
  const open = await trx
    .selectFrom('clip_submission')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('state', 'in', ['waiting', 'working', 'sent', 'needs_you', 'failed'])
    .where('alerted_at', 'is', null)
    .where('dry_run', '=', false)
    .forUpdate()
    .execute();
  for (const row of open) {
    if (!alertDue(row.live_at, now)) continue;
    await trx.updateTable('clip_submission').set({ alerted_at: now }).where('workspace_id', '=', workspaceId).where('id', '=', row.id).execute();
    await alert(trx, row, 'submission.overdue');
    alerted++;
  }
  return { missed, released: Number(released.numUpdatedRows), alerted };
}

/** True when the workspace has a submission to try or check now. */
export async function hasDue(trx: Queryable, workspaceId: string, now: Date): Promise<boolean> {
  const row = await trx
    .selectFrom('clip_submission')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('state', 'in', ['waiting', 'sent'])
    .where('next_try_at', '<=', now)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

// ================================================================================================
// per workspace: one try
// ================================================================================================

/**
 * Takes the next due submission of a workspace (the earliest deadline first): a waiting one
 * becomes working, with one more attempt; a sent one is held for its check. Never presses twice:
 * a sent one is only ever checked.
 */
export async function claimNext(trx: Trx, workspaceId: string, now: Date): Promise<ClipSubmissionRow | null> {
  const row = await trx
    .selectFrom('clip_submission')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('state', 'in', ['waiting', 'sent'])
    .where('next_try_at', '<=', now)
    .orderBy('deadline_at')
    .limit(1)
    .forUpdate()
    .skipLocked()
    .executeTakeFirst();
  if (!row) return null;
  const claimedUntil = new Date(now.getTime() + CLAIM_MS);
  if (row.state === 'sent') {
    await trx.updateTable('clip_submission').set({ claimed_until: claimedUntil }).where('workspace_id', '=', workspaceId).where('id', '=', row.id).execute();
    return { ...row, claimed_until: claimedUntil };
  }
  const attempts = row.attempts + 1;
  await trx.updateTable('clip_submission').set({ state: 'working', attempts, claimed_until: claimedUntil }).where('workspace_id', '=', workspaceId).where('id', '=', row.id).execute();
  return { ...row, state: 'working', attempts, claimed_until: claimedUntil };
}

function clockUtc(d: Date): string {
  return `${d.toISOString().slice(11, 16)} UTC`;
}

/** Why a pressed submission waits for a person: it never showed on the Submissions page in time. */
export function sentNeverSeenMessage(sentAt: Date, lastError?: string): string {
  return cleanMessage(
    `Cloudy pressed Submit clip at ${clockUtc(sentAt)}, but the post never showed on Content Rewards' Submissions page. Check it there; Cloudy does not press again.${lastError ? ` Last: ${lastError}` : ''}`,
  );
}

/** Recorded before the window's send button is pressed (the publisher's rule: write first, then send). */
export async function markSent(trx: Trx, workspaceId: string, id: string, now: Date): Promise<void> {
  const res = await trx
    .updateTable('clip_submission')
    .set({ state: 'sent', sent_at: now, message: null })
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', id)
    .where('state', '=', 'working')
    .executeTakeFirst();
  if (Number(res.numUpdatedRows) !== 1) throw new Error('the submission was not held by this run');
}

export interface TryEnd {
  state: ClipSubmissionState;
  message?: string | null;
  siteSubmissionId?: string | null;
  screenshot?: string | null;
  /** For waiting or sent: when to look again. */
  nextTryAt?: Date;
  /** The send button was not pressed after all: forget the sent mark. */
  clearSent?: boolean;
}

/**
 * Records how a try ended and writes its alert. A working submission that ran out of attempts
 * waits for a person instead of trying again.
 */
export async function endTry(trx: Trx, workspaceId: string, id: string, end: TryEnd, now: Date): Promise<ClipSubmissionRow> {
  const row = await trx.selectFrom('clip_submission').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', id).forUpdate().executeTakeFirst();
  if (!row) throw new Error('the submission vanished during its try');
  let state = end.state;
  let message = end.message === undefined ? row.message : end.message === null ? null : cleanMessage(end.message);
  if (state === 'waiting' && row.attempts >= MAX_ATTEMPTS) {
    state = 'needs_you';
    message = cleanMessage(`Tried ${row.attempts} times without success. Last: ${message ?? 'no message'}`);
  }
  if (state !== row.state && !canMove(row.state, state)) throw new Error(`a submission may not go from ${row.state} to ${state}`);
  const final = state === 'done' || state === 'rehearsed' || state === 'missed' || state === 'failed' || state === 'needs_you';
  await trx
    .updateTable('clip_submission')
    .set({
      state,
      message,
      claimed_until: null,
      ...(end.siteSubmissionId !== undefined ? { site_submission_id: end.siteSubmissionId } : {}),
      ...(end.screenshot !== undefined ? { screenshot: end.screenshot } : {}),
      ...(end.nextTryAt ? { next_try_at: end.nextTryAt } : {}),
      ...(state === 'done' ? { confirmed_at: now } : {}),
      ...(end.clearSent ? { sent_at: null } : {}),
      finished_at: final ? now : null,
    })
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', id)
    .execute();
  const after = { ...row, state, message };
  if (state === 'needs_you' && row.state !== 'needs_you') await alert(trx, after, 'submission.needs_you');
  if (state === 'failed') await alert(trx, after, 'submission.failed');
  if (state === 'missed') await alert(trx, after, 'submission.missed');
  const updated = await trx.selectFrom('clip_submission').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', id).executeTakeFirst();
  if (!updated) throw new Error('the submission vanished during its try');
  return updated;
}

/** Every due submission of a workspace waits for a person (the session is missing or signed out). */
export async function holdAllForPerson(trx: Trx, workspaceId: string, message: string, now: Date): Promise<number> {
  const rows = await trx
    .selectFrom('clip_submission')
    .select(['id', 'state'])
    .where('workspace_id', '=', workspaceId)
    .where('state', '=', 'waiting')
    .where('next_try_at', '<=', now)
    .forUpdate()
    .execute();
  for (const r of rows) {
    await trx.updateTable('clip_submission').set({ state: 'working' }).where('workspace_id', '=', workspaceId).where('id', '=', r.id).execute();
    await endTry(trx, workspaceId, r.id, { state: 'needs_you', message }, now);
  }
  return rows.length;
}

// ================================================================================================
// the API
// ================================================================================================

type ViewRow = ClipSubmissionRow & { campaign_name: string };

function toView(r: ViewRow): ClipSubmission {
  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  return clipSubmissionSchema.parse({
    id: r.id,
    deliveryId: r.delivery_id,
    campaign: { id: r.campaign_id, name: r.campaign_name },
    platform: r.platform,
    postUrl: r.post_url,
    campaignUrl: r.campaign_url,
    state: r.state,
    dryRun: r.dry_run,
    attempts: r.attempts,
    message: r.message,
    siteSubmissionId: r.site_submission_id,
    hasScreenshot: r.screenshot !== null,
    liveAt: r.live_at.toISOString(),
    deadlineAt: r.deadline_at.toISOString(),
    sentAt: iso(r.sent_at),
    confirmedAt: iso(r.confirmed_at),
    finishedAt: iso(r.finished_at),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  });
}

function viewQuery(trx: Queryable, workspaceId: string) {
  return trx
    .selectFrom('clip_submission as s')
    .innerJoin('campaign as c', (j) => j.onRef('c.workspace_id', '=', 's.workspace_id').onRef('c.id', '=', 's.campaign_id'))
    .selectAll('s')
    .select('c.name as campaign_name')
    .where('s.workspace_id', '=', workspaceId)
    .where('c.workspace_id', '=', workspaceId);
}

/** The latest 200 submissions, newest first. */
export async function listSubmissions(trx: Queryable, workspaceId: string): Promise<ClipSubmission[]> {
  const rows = await viewQuery(trx, workspaceId).orderBy('s.created_at', 'desc').limit(200).execute();
  return rows.map(toView);
}

export async function getSubmission(trx: Queryable, workspaceId: string, id: string): Promise<ClipSubmission | null> {
  const row = await viewQuery(trx, workspaceId).where('s.id', '=', id).executeTakeFirst();
  return row ? toView(row) : null;
}

/** The screenshot file name of a submission, if it has one. */
export async function screenshotOf(trx: Queryable, workspaceId: string, id: string): Promise<string | null> {
  const row = await trx.selectFrom('clip_submission').select('screenshot').where('workspace_id', '=', workspaceId).where('id', '=', id).executeTakeFirst();
  return row?.screenshot ?? null;
}

export type SubmissionRefusal =
  | { code: 'not_found' }
  | { code: 'already_queued'; submission: ClipSubmission }
  | { code: 'not_submittable'; message: string }
  | { code: 'deadline_passed'; message: string };

/**
 * "Submit now" on a post's page: makes its submission even if it went live before the switch was
 * turned on (rule 4), never past its deadline, and only when the other rules hold.
 */
export async function submitByHand(trx: Trx, workspaceId: string, deliveryId: string, now: Date): Promise<{ ok: true; submission: ClipSubmission } | { ok: false; refusal: SubmissionRefusal }> {
  const existing = await bySubmissionDelivery(trx, workspaceId, deliveryId);
  if (existing) {
    const view = await getSubmission(trx, workspaceId, existing.id);
    if (view) return { ok: false, refusal: { code: 'already_queued', submission: view } };
  }
  const post = await trx
    .selectFrom('delivery as d')
    .innerJoin('piece as p', (j) => j.onRef('p.workspace_id', '=', 'd.workspace_id').onRef('p.id', '=', 'd.piece_id'))
    .innerJoin('channel as ch', (j) => j.onRef('ch.workspace_id', '=', 'd.workspace_id').onRef('ch.id', '=', 'd.channel_id'))
    .leftJoin('part as pt', (j) => j.onRef('pt.workspace_id', '=', 'd.workspace_id').onRef('pt.delivery_id', '=', 'd.id').on('pt.kind', '=', 'root').on('pt.state', '<>', 'replaced'))
    .select(['d.state', 'd.verification', 'd.published_at', 'p.campaign_id', 'ch.connector_id', 'pt.permalink'])
    .where('d.workspace_id', '=', workspaceId)
    .where('p.workspace_id', '=', workspaceId)
    .where('ch.workspace_id', '=', workspaceId)
    .where((eb) => eb.or([eb('pt.workspace_id', '=', workspaceId), eb('pt.workspace_id', 'is', null)]))
    .where('d.id', '=', deliveryId)
    .executeTakeFirst();
  if (!post) return { ok: false, refusal: { code: 'not_found' } };
  const no = (message: string) => ({ ok: false as const, refusal: { code: 'not_submittable' as const, message } });
  if (post.state !== 'published' || !post.published_at) return no('Only a published post can be submitted.');
  if (post.verification === 'vanished') return no('Cloudy could not find this post on the platform any more.');
  if (!post.permalink) return no('This post has no link yet.');
  if (!isSubmittedPlatform(post.connector_id)) return no('Only Instagram, YouTube and Facebook posts are submitted.');
  if (!post.campaign_id) return no('This post has no campaign.');
  const c = await trx
    .selectFrom('campaign')
    .select(['id', 'name', 'details', 'details_updated_at', 'auto_submit_dry_run', 'archived_at'])
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', post.campaign_id)
    .executeTakeFirst();
  if (!c || c.archived_at) return no('Its campaign was removed.');
  const { details, saved } = readDetails(c);
  const target = saved ? submitTarget(details) : null;
  if (!target) return no('Its campaign is not set up for Content Rewards (marketplace, campaign link, "link submitted after posting").');
  if (!target.platforms.has(post.connector_id)) return no(`Its campaign does not list ${SUBMITTED_PLATFORM_NAME[post.connector_id]} as "Cloudy posts it".`);
  const deadline = deadlineFor(post.published_at, target.minutes);
  if (deadline <= now) return { ok: false, refusal: { code: 'deadline_passed', message: `Content Rewards takes a post only within ${target.minutes} minutes of going live.` } };
  await trx
    .insertInto('clip_submission')
    .values({
      workspace_id: workspaceId,
      delivery_id: deliveryId,
      campaign_id: c.id,
      platform: post.connector_id,
      post_url: post.permalink,
      campaign_url: target.campaignUrl,
      dry_run: c.auto_submit_dry_run,
      live_at: post.published_at,
      deadline_at: deadline,
      next_try_at: now,
    })
    .execute();
  const made = await bySubmissionDelivery(trx, workspaceId, deliveryId);
  const view = made ? await getSubmission(trx, workspaceId, made.id) : null;
  if (!view) throw new Error('the submission vanished inside its own transaction');
  return { ok: true, submission: view };
}

/** "Try again": a needs_you or failed submission waits again, before its deadline. */
export async function retrySubmission(trx: Trx, workspaceId: string, id: string, now: Date): Promise<{ ok: true; submission: ClipSubmission } | { ok: false; refusal: SubmissionRefusal }> {
  const row = await trx.selectFrom('clip_submission').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', id).forUpdate().executeTakeFirst();
  if (!row) return { ok: false, refusal: { code: 'not_found' } };
  if (!CLIP_SUBMISSION_RETRY_STATES.includes(row.state)) return { ok: false, refusal: { code: 'not_submittable', message: `A ${row.state.replace('_', ' ')} submission cannot be tried again.` } };
  if (row.sent_at) return { ok: false, refusal: { code: 'not_submittable', message: 'Cloudy already pressed Submit clip for this post once; check Content Rewards and submit it there by hand if it is not in.' } };
  if (row.deadline_at <= now) return { ok: false, refusal: { code: 'deadline_passed', message: 'Its submission window has closed.' } };
  await trx
    .updateTable('clip_submission')
    .set({ state: 'waiting', attempts: 0, message: null, next_try_at: now, finished_at: null, claimed_until: null })
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', id)
    .execute();
  const view = await getSubmission(trx, workspaceId, id);
  if (!view) throw new Error('the submission vanished inside its own transaction');
  return { ok: true, submission: view };
}

/** Each delivery's submission, for the Deliveries list and a post's page. */
export async function submissionsOfDeliveries(trx: Queryable, workspaceId: string, deliveryIds: readonly string[]): Promise<Map<string, DeliverySubmission>> {
  const out = new Map<string, DeliverySubmission>();
  if (deliveryIds.length === 0) return out;
  const rows = await trx
    .selectFrom('clip_submission')
    .select(['id', 'delivery_id', 'state', 'site_submission_id', 'message'])
    .where('workspace_id', '=', workspaceId)
    .where('delivery_id', 'in', [...deliveryIds])
    .execute();
  for (const r of rows) out.set(r.delivery_id, { id: r.id, state: r.state, siteSubmissionId: r.site_submission_id, message: r.message });
  return out;
}

/** Fills `submission` on delivery summaries (they come from engine/views.ts, which knows nothing of submissions). */
export async function withSubmissions<T extends { id: string }>(trx: Queryable, workspaceId: string, items: readonly T[]): Promise<(T & { submission: DeliverySubmission | null })[]> {
  const subs = await submissionsOfDeliveries(
    trx,
    workspaceId,
    items.map((i) => i.id),
  );
  return items.map((i) => ({ ...i, submission: subs.get(i.id) ?? null }));
}

/**
 * A try that broke off (Chrome or the page failed): a pressed submission stays sent, to be
 * checked, never pressed again; any other waits for another try (and for a person after the
 * fourth).
 */
export async function endAfterError(trx: Trx, workspaceId: string, id: string, message: string, now: Date, retryAfterMs: number, screenshot?: string | null): Promise<ClipSubmissionRow> {
  const row = await trx.selectFrom('clip_submission').select(['state', 'sent_at']).where('workspace_id', '=', workspaceId).where('id', '=', id).executeTakeFirst();
  const next = new Date(now.getTime() + retryAfterMs);
  // The picture always belongs to the message: none taken clears the last try's.
  const shot = screenshot !== undefined ? { screenshot } : {};
  if (row?.state === 'sent') {
    // Its check keeps breaking off: once the check time is up, a person is asked (it is never pressed again).
    if (row.sent_at && now.getTime() - row.sent_at.getTime() >= SENT_CHECK_MS) {
      return endTry(trx, workspaceId, id, { state: 'needs_you', message: sentNeverSeenMessage(row.sent_at, message), ...shot }, now);
    }
    return endTry(trx, workspaceId, id, { state: 'sent', message, nextTryAt: next, ...shot }, now);
  }
  return endTry(trx, workspaceId, id, { state: 'waiting', message, nextTryAt: next, ...shot }, now);
}
