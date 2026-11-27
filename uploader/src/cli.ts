/**
 * cloudy-push: hands a finished clip batch to Cloudy (upload-automation-plan.md §6, ADR 0012).
 *
 *   cloudy-push login [--base URL] [--clips DIR]   paste the API key in your own terminal
 *   cloudy-push campaigns                          the campaigns Cloudy knows, Active or not
 *   cloudy-push campaign <folder> [--save]         sets a campaign up in Cloudy from its PC profile
 *   cloudy-push rules <folder>                     the campaign's rules as Cloudy has them now (they win over the PC profile)
 *   cloudy-push check  <batch>                     fixed checks: campaign, videos, titles, captions
 *   cloudy-push plan   <batch> [--replan]          picks a time per clip per channel; prints the table
 *   cloudy-push stage  <batch>                     uploads each video once, makes one draft per clip per channel
 *   cloudy-push arm    <batch> [clip…]             gives the drafts their planned times
 *   cloudy-push status <batch>                     each post's state and live link
 *   cloudy-push cancel <batch> <clip> [--channel @handle]
 *
 * <batch> is a posts.json, or a folder with one posts.json under it (a campaign folder works when
 * it holds one batch). Every command is safe to run again: the ledger and the clientRefs pick up
 * where the last run stopped, and nothing is posted twice.
 */
import { join } from 'node:path';
import type { CampaignDetailView, Channel } from '../../app/packages/shared/src/index';
import { CloudyApi, CloudyError } from './api';
import { cmdCrMap, cmdCrSession } from './cr';
import { loadBatch, loadPostingRules, timingFor, zoneLabel, type Batch, type PostingRules } from './files';
import { DEFAULT_BASE_URL, forgetKey, loadConfig, looksLikeKey, readKey, readSecretLine, saveConfig, storeKey, type Config } from './keystore';
import { loadLedger, postKey, saveLedger, type Ledger, type LedgerPost } from './ledger';
import { facebookSkipReason, videoFacts, videoFindings, type VideoFacts } from './media';
import { detailsFromProfile, loadProfile, resolveChannels } from './profile';
import { campaignFindings, clipFindings, duplicateTitleFindings, instagramText, type Finding } from './rules';
import { formatLocal, parseWindow, planTimes } from './timeplan';

const MINUTE = 60_000;
/** States that hold a time on a channel (everything but drafts and posts that will never go out). */
const HOLDS_TIME = new Set(['scheduled', 'awaiting_approval', 'preparing', 'ready', 'blocked', 'publishing', 'retry_wait', 'paused', 'needs_review', 'partially_published', 'published']);
const PLATFORM_NAME = { instagram: 'Instagram', youtube: 'YouTube', facebook: 'Facebook' } as const;

type Platform = 'instagram' | 'youtube' | 'facebook';
interface Target {
  channel: Channel;
  platform: Platform;
  label: string;
}

interface Ctx {
  cfg: Config;
  api: CloudyApi;
  batch: Batch;
  campaign: CampaignDetailView;
  targets: Target[];
  rules: PostingRules;
  ledger: Ledger;
}

function args(argv: string[]): { cmd: string; pos: string[]; flags: Map<string, string | true> } {
  const pos: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--') && ['--base', '--clips', '--channel'].includes(a)) {
        flags.set(a, next);
        i++;
      } else flags.set(a, true);
    } else pos.push(a);
  }
  return { cmd: pos.shift() ?? 'help', pos, flags };
}

const label = (c: { handle: string | null; displayName: string }) => (c.handle ? `@${c.handle.replace(/^@/, '')}` : c.displayName);

function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length))) ?? [];
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join('  ').trimEnd()).join('\n');
}

/** The clocks of the tables: the rules' own zone, the audiences' (showZones), and the PC's when it differs. */
function clocks(r: PostingRules): { label: string; zone: string }[] {
  const out = [{ label: zoneLabel(r), zone: r.timezone }, ...r.showZones];
  const pc = Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Compare ICU's own names: Windows may report Asia/Calcutta for Asia/Kolkata.
  const canon = (zone: string) => new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  if (!out.some((z) => canon(z.zone) === canon(pc))) out.push({ label: `Your PC (${pc})`, zone: pc });
  return out;
}

/** "7 clips left to post (2 without a time); the next-batch reminder comes at 3." */
function clipsLeftLine(c: CampaignDetailView): string {
  const { total, drafts } = c.clipsLeft;
  const remind = c.details.remindAtClipsLeft;
  return `${c.name}: ${total} clip${total === 1 ? '' : 's'} left to post${drafts ? ` (${drafts} without a time yet)` : ''}; ${remind > 0 ? `Cloudy reminds you to make the next batch at ${remind}.` : 'the next-batch reminder is off.'}`;
}

function printFindings(findings: readonly Finding[]): void {
  for (const f of findings) console.log(`  ${f.level === 'error' ? 'ERROR' : 'look '}  ${f.clipId ? `clip ${f.clipId}: ` : ''}${f.message}`);
}

function api(cfg: Config): CloudyApi {
  return new CloudyApi(cfg.baseUrl, readKey());
}

async function context(target: string): Promise<Ctx> {
  const cfg = loadConfig();
  const client = api(cfg);
  const batch = loadBatch(target);
  const list = await client.campaigns().catch((err: unknown) => {
    if (err instanceof CloudyError && err.status === 404) throw new Error('This key’s user has no Campaign tools in Cloudy (Users → Access), or Cloudy has no Campaigns section yet (upload folder 18)');
    throw err;
  });
  const wanted = batch.posts.campaign.replace(/\s+/g, ' ').trim().toLowerCase();
  const campaign = list.items.find((c) => c.name.toLowerCase() === wanted);
  if (!campaign) throw new Error(`Cloudy has no campaign named "${batch.posts.campaign}" (posts.json). Add it on the Campaigns page, or fix the name: ${list.items.map((c) => c.name).join(', ') || 'none yet'}`);
  const { items: channels } = await client.channels();
  const live = new Map(channels.map((c) => [c.id, c]));
  const targets: Target[] = [];
  for (const id of campaign.details.channelIds) {
    const ch = live.get(id);
    if (!ch) continue;
    if (ch.connectorId !== 'instagram' && ch.connectorId !== 'youtube' && ch.connectorId !== 'facebook') continue;
    if (campaign.details.platforms[ch.connectorId] !== 'cloudy') continue;
    targets.push({ channel: ch, platform: ch.connectorId, label: `${label(ch)} (${PLATFORM_NAME[ch.connectorId]})` });
  }
  const rules = loadPostingRules(join(cfg.clipsRoot, '_cloudy', 'posting-rules.json'));
  const ledger = loadLedger(batch.dir, { campaignId: campaign.id, campaign: campaign.name, batch: batch.name, baseUrl: cfg.baseUrl });
  return { cfg, api: client, batch, campaign, targets, rules, ledger };
}

const activeClips = (ctx: Ctx) => ctx.batch.posts.clips.filter((c) => !c.skip);

/** The fixed checks. Returns the findings and each clip's video facts. */
async function runCheck(ctx: Ctx, quiet = false): Promise<{ findings: Finding[]; facts: Map<string, VideoFacts | null> }> {
  const d = ctx.campaign.details;
  const platforms = new Map(ctx.targets.map((t) => [t.channel.id, t.platform]));
  const findings: Finding[] = campaignFindings(ctx.campaign.name, ctx.campaign.active, d, platforms);
  if (d.place && !ctx.rules.places[d.place]) findings.push({ level: 'error', clipId: null, message: `The place "${d.place}" is not in posting-rules.json places` });
  const track = ctx.batch.posts.instagramAudio;
  if (track && d.audio !== 'track-ok') findings.push({ level: 'error', clipId: null, message: `posts.json adds the track "${track.title}", but the campaign's rules in Cloudy say the clip's own sound only (Audio: clip-only)` });
  if (track && !ctx.targets.some((t) => t.platform === 'instagram')) findings.push({ level: 'warn', clipId: null, message: `The track "${track.title}" is for Instagram, and this campaign posts no Instagram` });
  for (const removed of ctx.campaign.channels.filter((c) => c.removed)) findings.push({ level: 'warn', clipId: null, message: `${label(removed)} is no longer connected; it is left out` });
  const facts = new Map<string, VideoFacts | null>();
  const youtube = d.platforms.youtube === 'cloudy';
  const instagram = d.platforms.instagram === 'cloudy';
  const facebook = ctx.targets.some((t) => t.platform === 'facebook');
  for (const clip of activeClips(ctx)) {
    const path = join(ctx.batch.dir, clip.file);
    const f = await videoFacts(path).catch(() => null);
    facts.set(clip.id, f);
    findings.push(...videoFindings(clip.id, path, f, { youtube, instagram, facebook }));
    findings.push(...clipFindings(d, { id: clip.id, title: clip.title ?? null, caption: clip.caption }));
  }
  findings.push(...duplicateTitleFindings(d, activeClips(ctx).map((c) => ({ id: c.id, title: c.title ?? null, caption: c.caption }))));
  if (!quiet) {
    const errors = findings.filter((f) => f.level === 'error').length;
    console.log(`${ctx.campaign.name} · batch ${ctx.batch.name} · ${activeClips(ctx).length} clips (${ctx.batch.posts.clips.length - activeClips(ctx).length} skipped) · ${ctx.targets.map((t) => t.label).join(', ') || 'no channels'}`);
    printFindings(findings);
    console.log(errors ? `${errors} error(s): nothing can be handed off until they are fixed.` : 'Check passed.');
    const manual = (['tiktok', 'x', 'instagram', 'youtube', 'facebook'] as const).filter((p) => d.platforms[p] === 'manual');
    if (manual.length) console.log(`By hand: post to ${manual.join(', ')} yourself.`);
    for (const b of d.byHand) console.log(`By hand: ${b}`);
  }
  return { findings, facts };
}

function clientRef(ctx: Ctx, clipId: string, channelId: string): string {
  return `cp/${ctx.campaign.id}/${ctx.batch.name}/${clipId}/${channelId}`;
}

/** A clip's Facebook posts that are left out (too long, too short or too small for a reel), with why. */
function facebookSkips(ctx: Ctx, facts: ReadonlyMap<string, VideoFacts | null>): Map<string, string> {
  const out = new Map<string, string>();
  for (const clip of activeClips(ctx)) {
    const why = facebookSkipReason(facts.get(clip.id) ?? null);
    if (!why) continue;
    for (const t of ctx.targets) if (t.platform === 'facebook') out.set(postKey(clip.id, t.channel.id), `${clip.id} is not posted to ${t.label}: ${why}`);
  }
  return out;
}

async function cmdPlan(ctx: Ctx, replan: boolean): Promise<void> {
  const { findings, facts } = await runCheck(ctx, true);
  const errors = findings.filter((f) => f.level === 'error');
  if (errors.length) {
    printFindings(errors);
    throw new Error('Fix these first (cloudy-push check shows everything)');
  }
  const now = Date.now();
  const r = ctx.rules;
  const from = new Date(now - 24 * 60 * MINUTE).toISOString();
  const to = new Date(now + (r.horizonDays + 1) * 24 * 60 * MINUTE).toISOString();
  const ours = new Set(Object.values(ctx.ledger.posts).map((p) => p.pieceId));
  const booked: { channelId: string; at: number; sameCampaign: boolean }[] = [];
  for (const t of ctx.targets) {
    const { items } = await ctx.api.deliveries({ from, to, channelId: t.channel.id });
    for (const d of items) {
      if (HOLDS_TIME.has(d.state) && !ours.has(d.pieceId)) booked.push({ channelId: t.channel.id, at: Date.parse(d.publishedAt ?? d.dueAt), sameCampaign: d.campaign?.id === ctx.campaign.id });
    }
  }
  // Keep the times of posts already armed; and, unless --replan, the planned times still ahead.
  const keep = new Map<string, number>();
  for (const p of Object.values(ctx.ledger.posts)) {
    if (p.state && p.state !== 'draft' && p.dueAt) keep.set(postKey(p.clipId, p.channelId), Date.parse(p.dueAt));
    else if (!replan && p.plannedAt && Date.parse(p.plannedAt) >= now + r.earliestLeadMinutes * MINUTE) keep.set(postKey(p.clipId, p.channelId), Date.parse(p.plannedAt));
  }
  if (!replan && ctx.ledger.plan) {
    for (const e of ctx.ledger.plan.entries) {
      const key = postKey(e.clipId, e.channelId);
      if (e.at && !keep.has(key) && Date.parse(e.at) >= now + r.earliestLeadMinutes * MINUTE) keep.set(key, Date.parse(e.at));
    }
  }
  const d = ctx.campaign.details;
  const skips = facebookSkips(ctx, facts);
  const entries = planTimes({
    now,
    timeZone: r.timezone,
    horizonDays: r.horizonDays,
    earliestLeadMinutes: r.earliestLeadMinutes,
    staggerSameClipMinutes: r.staggerSameClipMinutes,
    accountGapMinutes: r.accountGapMinutes,
    attendedWindows: d.gate === 'submit-after-post' && r.attendedWindows.length > 0 ? r.attendedWindows.map(parseWindow) : null,
    endsOn: d.endsOn,
    channels: ctx.targets.map((t) => ({ id: t.channel.id, label: t.label, ...timingFor(r, t.platform, t.channel) })),
    clipIds: activeClips(ctx).map((c) => c.id),
    booked,
    keep,
    skip: new Set(skips.keys()),
  });
  ctx.ledger.plan = { createdAt: new Date(now).toISOString(), entries: entries.map((e) => ({ clipId: e.clipId, channelId: e.channelId, at: e.at === null ? null : new Date(e.at).toISOString() })) };
  saveLedger(ctx.batch.dir, ctx.ledger);

  const byId = new Map(ctx.targets.map((t) => [t.channel.id, t.label]));
  const zones = clocks(r);
  const rows = [['Clip', 'Channel', ...zones.map((z) => z.label), '']];
  for (const e of entries) {
    rows.push([e.clipId, byId.get(e.channelId) ?? e.channelId, ...zones.map((z, i) => (e.at === null ? (i === 0 ? 'no free time' : '') : formatLocal(e.at, z.zone))), e.kept ? 'kept' : '']);
  }
  console.log(table(rows));
  for (const why of skips.values()) console.log(why);
  const none = entries.filter((e) => e.at === null).length;
  if (none) console.log(`${none} post(s) found no free time within ${r.horizonDays} days${d.endsOn ? ` or before ${d.endsOn}` : ''}: they stay drafts; plan again in a few days.`);
  if (d.gate === 'submit-after-post') {
    const within = d.submitWithinMinutes ? ` within ${d.submitWithinMinutes} minutes of it going live` : '';
    console.log(r.attendedWindows.length > 0 ? `Times are inside your attended windows (${r.attendedWindows.join(', ')} ${zoneLabel(r)}): submit each live link${within}.` : `Submit each live link${within}.`);
  }
  if (d.gate === 'approve-before-post') console.log('This campaign approves clips first: stage makes drafts, and only the clips you name are armed.');
  console.log('Plan saved. Next: cloudy-push stage (uploads and drafts), then cloudy-push arm (gives them these times).');
}

function settingsFor(ctx: Ctx, t: Target, clip: { title?: string | null | undefined }): Record<string, unknown> {
  if (t.platform === 'youtube') return { title: (clip.title ?? '').trim(), privacy: ctx.rules.youtube.privacy, madeForKids: ctx.rules.youtube.madeForKids };
  // A Facebook reel: its text is the Instagram text (title, empty line, caption); no title, place or track.
  if (t.platform === 'facebook') return { postType: 'reel' };
  const place = ctx.campaign.details.place ? ctx.rules.places[ctx.campaign.details.place] : undefined;
  const track = ctx.campaign.details.audio === 'track-ok' ? ctx.batch.posts.instagramAudio : undefined;
  return { postType: 'reel', shareToFeed: true, ...(place ? { location: place } : {}), ...(track ? { audio: track } : {}) };
}

async function cmdStage(ctx: Ctx): Promise<void> {
  if (!ctx.ledger.plan) throw new Error('Run cloudy-push plan first (and look at the table)');
  const { findings, facts } = await runCheck(ctx, true);
  const errors = findings.filter((f) => f.level === 'error');
  if (errors.length) {
    printFindings(errors);
    throw new Error('Fix these first');
  }
  const plan = new Map(ctx.ledger.plan.entries.map((e) => [postKey(e.clipId, e.channelId), e.at]));
  let made = 0;
  let replayed = 0;
  let failed = 0;
  for (const clip of activeClips(ctx)) {
    const f = facts.get(clip.id);
    if (!f) continue;
    const wanted = ctx.targets.filter((t) => plan.has(postKey(clip.id, t.channel.id)) && !ctx.ledger.posts[postKey(clip.id, t.channel.id)]?.pieceId);
    if (wanted.length === 0) continue;
    let asset = ctx.ledger.assets[f.sha256];
    if (!asset) {
      process.stdout.write(`uploading ${clip.file} (${(f.bytes / 1024 / 1024).toFixed(1)} MB)… `);
      const up = await ctx.api.uploadVideo(join(ctx.batch.dir, clip.file));
      if (up.asset.status !== 'ready') throw new Error(`Cloudy could not take ${clip.file} (${up.asset.status})`);
      asset = { assetId: up.asset.id, file: clip.file, uploadedAt: new Date().toISOString() };
      ctx.ledger.assets[f.sha256] = asset;
      saveLedger(ctx.batch.dir, ctx.ledger);
      console.log('done');
    }
    for (const t of wanted) {
      const key = postKey(clip.id, t.channel.id);
      const at = plan.get(key) ?? null;
      const ref = clientRef(ctx, clip.id, t.channel.id);
      const res = await ctx.api
        .createPiece({
          title: `${clip.id} ${clip.title ?? ''}`.trim().slice(0, 120),
          text: t.platform === 'youtube' ? clip.caption.trim() : instagramText(clip),
          assets: [{ assetId: asset.assetId }],
          targets: [{ channelId: t.channel.id, settings: settingsFor(ctx, t, clip) }],
          schedule: at ? { mode: 'draft', at } : { mode: 'draft' },
          campaignId: ctx.campaign.id,
          clientRef: ref,
        })
        .catch((err: unknown) => {
          // An earlier run (whose ledger is gone) made this post with other text or another time.
          if (err instanceof CloudyError && err.code === 'client_ref_conflict' && typeof err.extra.pieceId === 'string') return err.extra.pieceId;
          throw err;
        });
      if (typeof res === 'string') {
        const piece = await ctx.api.piece(res);
        const dl = piece.deliveries[0];
        ctx.ledger.posts[key] = {
          clipId: clip.id,
          channelId: t.channel.id,
          channel: t.label,
          platform: t.platform,
          clientRef: ref,
          pieceId: res,
          deliveryId: dl?.id ?? null,
          plannedAt: dl && dl.state !== 'draft' ? dl.dueAt : at,
          state: dl?.state ?? null,
          dueAt: dl?.dueAt ?? null,
          publishedAt: dl?.publishedAt ?? null,
          permalink: dl?.permalink ?? null,
          error: null,
          updatedAt: new Date().toISOString(),
        };
        saveLedger(ctx.batch.dir, ctx.ledger);
        replayed++;
        console.log(`${clip.id} → ${t.label}: already in Cloudy from an earlier run (${dl?.state ?? 'unknown state'}); kept as it is. If its text must change, cancel it in Cloudy first`);
        continue;
      }
      const result = res.results[0];
      const problems = (result?.validation ?? []).filter((v) => v.status !== 'pass').map((v) => v.message);
      const post: LedgerPost = {
        clipId: clip.id,
        channelId: t.channel.id,
        channel: t.label,
        platform: t.platform,
        clientRef: ref,
        pieceId: res.piece.id,
        deliveryId: result?.deliveryId ?? null,
        plannedAt: at,
        state: result?.ok ? 'draft' : null,
        dueAt: null,
        publishedAt: null,
        permalink: null,
        error: result?.ok ? null : problems.join('; ') || 'Cloudy refused this post',
        updatedAt: new Date().toISOString(),
      };
      ctx.ledger.posts[key] = post;
      saveLedger(ctx.batch.dir, ctx.ledger);
      if (!result?.ok) failed++;
      else if (res.replayed) replayed++;
      else made++;
      console.log(`${clip.id} → ${t.label}: ${result?.ok ? (res.replayed ? 'draft already there' : 'draft made') : `refused: ${post.error}`}`);
    }
  }
  console.log(`${made} draft(s) made, ${replayed} already there, ${failed} refused. Nothing goes out until cloudy-push arm.`);
}

async function cmdArm(ctx: Ctx, only: readonly string[]): Promise<void> {
  const d = ctx.campaign.details;
  const stop = campaignFindings(ctx.campaign.name, ctx.campaign.active, d, new Map(ctx.targets.map((t) => [t.channel.id, t.platform]))).filter((f) => f.level === 'error');
  if (stop.length) {
    printFindings(stop);
    throw new Error('Nothing armed');
  }
  if (d.gate === 'approve-before-post' && only.length === 0) throw new Error('This campaign approves clips first: name the approved clips, e.g. cloudy-push arm <batch> 03 07');
  const wanted = new Set(only.map((s) => s.toLowerCase()));
  const lead = ctx.rules.earliestLeadMinutes * MINUTE;
  let armed = 0;
  for (const p of Object.values(ctx.ledger.posts)) {
    if (wanted.size && !wanted.has(p.clipId.toLowerCase())) continue;
    if (!p.pieceId || p.error) continue;
    if (p.state && p.state !== 'draft') continue;
    if (!p.plannedAt) {
      console.log(`${p.clipId} → ${p.channel}: no planned time yet (run cloudy-push plan, then stage)`);
      continue;
    }
    if (Date.parse(p.plannedAt) < Date.now() + lead) {
      console.log(`${p.clipId} → ${p.channel}: its time has come too close; run cloudy-push plan --replan, then arm again`);
      continue;
    }
    const piece = await ctx.api.piece(p.pieceId);
    const res = await ctx.api.patchPiece(p.pieceId, { expectedContentVersion: piece.piece.contentVersion, schedule: { mode: 'at', at: p.plannedAt } }).catch((err: unknown) => {
      if (err instanceof CloudyError && err.code === 'key_scope') throw new Error('The API key may not give posts a time: make one with the Schedule scope (Settings → API keys) and run cloudy-push login');
      throw err;
    });
    const dl = res.deliveries[0];
    p.state = dl?.state ?? null;
    p.dueAt = dl?.dueAt ?? null;
    p.updatedAt = new Date().toISOString();
    saveLedger(ctx.batch.dir, ctx.ledger);
    armed++;
    console.log(`${p.clipId} → ${p.channel}: ${p.state} for ${formatLocal(Date.parse(p.plannedAt), ctx.rules.timezone)} ${zoneLabel(ctx.rules)}`);
  }
  console.log(`${armed} post(s) armed. Cloudy publishes them on time; your PC may be off.`);
}

async function cmdStatus(ctx: Ctx): Promise<void> {
  const d = ctx.campaign.details;
  const rows = [['Clip', 'Channel', 'State', `Time (${zoneLabel(ctx.rules)})`, 'Link', d.gate === 'submit-after-post' ? 'Submit by' : '', 'Content Rewards']];
  for (const p of Object.values(ctx.ledger.posts)) {
    let submission = '';
    if (p.pieceId) {
      const piece = await ctx.api.piece(p.pieceId);
      const dl = piece.deliveries[0];
      submission = dl?.submission ? `${dl.submission.state.replace('_', ' ')}${dl.submission.siteSubmissionId ? ` ${dl.submission.siteSubmissionId.slice(0, 8)}` : ''}` : '';
      if (dl) {
        p.state = dl.state;
        p.dueAt = dl.dueAt;
        p.publishedAt = dl.publishedAt;
        p.permalink = dl.permalink;
        p.deliveryId = dl.id;
        p.updatedAt = new Date().toISOString();
      }
    }
    const when = p.publishedAt ?? p.dueAt ?? p.plannedAt;
    const submitBy = d.gate === 'submit-after-post' && p.publishedAt && d.submitWithinMinutes ? formatLocal(Date.parse(p.publishedAt) + d.submitWithinMinutes * MINUTE, ctx.rules.timezone) : '';
    rows.push([p.clipId, p.channel, p.error ? `refused: ${p.error}` : (p.state ?? '-'), when ? formatLocal(Date.parse(when), ctx.rules.timezone) : '-', p.permalink ?? '', submitBy, submission]);
  }
  saveLedger(ctx.batch.dir, ctx.ledger);
  console.log(rows.length > 1 ? table(rows) : 'Nothing handed off yet for this batch.');
  console.log(clipsLeftLine(ctx.campaign));
}

async function cmdCancel(ctx: Ctx, clipId: string, channel: string | undefined): Promise<void> {
  const matches = Object.values(ctx.ledger.posts).filter((p) => p.clipId.toLowerCase() === clipId.toLowerCase() && (!channel || p.channel.toLowerCase().startsWith(channel.toLowerCase())));
  if (matches.length === 0) throw new Error(`No post of clip ${clipId}${channel ? ` on ${channel}` : ''} in this batch's ledger`);
  for (const p of matches) {
    if (!p.deliveryId) continue;
    const res = await ctx.api.deliveryAction(p.deliveryId, { action: 'cancel' });
    p.state = res.delivery.state;
    p.updatedAt = new Date().toISOString();
    saveLedger(ctx.batch.dir, ctx.ledger);
    // A YouTube video already uploaded for its time: Cloudy deletes it there first, in the
    // background (ADR 0014), and the post stays `ready` until then.
    const takingBack = res.delivery.state === 'ready' && res.delivery.platformScheduled;
    console.log(`${p.clipId} → ${p.channel}: ${takingBack ? 'being taken back from the platform; run status in a minute' : p.state}`);
  }
}

async function cmdLogin(flags: Map<string, string | true>): Promise<void> {
  const cfg = loadConfig();
  const base = flags.get('--base');
  const clips = flags.get('--clips');
  if (typeof base === 'string') cfg.baseUrl = base;
  if (typeof clips === 'string') cfg.clipsRoot = clips;
  const key = await readSecretLine(`Paste your Cloudy API key for ${cfg.baseUrl} (it is not shown): `);
  if (!looksLikeKey(key)) throw new Error('That is not a Cloudy API key (they start with cloudy_ak_)');
  const me = await new CloudyApi(cfg.baseUrl, key).me();
  storeKey(key);
  saveConfig(cfg);
  console.log(`Saved for ${me.user.name} (${me.workspace.name}). Clips folder: ${cfg.clipsRoot}`);
  if (!me.campaignTools) console.log('Note: this user has no Campaign tools in Cloudy yet (Users → Access); cloudy-push needs them.');
}

/** Shows, and with --save makes or updates, a campaign in Cloudy from its PC profile. */
async function cmdCampaign(target: string, save: boolean, overwrite: boolean): Promise<void> {
  const cfg = loadConfig();
  const client = api(cfg);
  const profile = loadProfile(target);
  const name = profile.post.cloudy_campaign.replace(/\s+/g, ' ').trim();
  const [{ items: channels }, list] = await Promise.all([
    client.channels(),
    client.campaigns().catch((err: unknown) => {
      if (err instanceof CloudyError && err.status === 404) throw new Error('This key’s user has no Campaign tools in Cloudy (Users → Access)');
      throw err;
    }),
  ]);
  const live = channels; // GET /api/channels lists connected channels only
  const current = list.items.find((c) => c.name.toLowerCase() === name.toLowerCase()) ?? null;
  const resolved = resolveChannels(profile.post, live);
  const { details, problems } = detailsFromProfile(profile, resolved.ids, current && current.detailsUpdatedAt ? current.details : null);
  problems.unshift(...resolved.problems);

  const byId = new Map(live.map((c) => [c.id, c]));
  const routes = Object.entries(details.platforms).map(([p, how]) => `${p}: ${how === 'cloudy' ? 'Cloudy posts it' : 'by hand'}`);
  const active = profile.post.active ?? current?.active ?? true;
  const rows: string[][] = [
    ['Campaign', `${name} (${current ? 'in Cloudy: details updated' : 'new'})`],
    ['Active', active ? 'yes' : 'no (switched off)'],
    ['Marketplace', [details.marketplace ?? '-', details.submitUrl ?? ''].filter(Boolean).join(' · ')],
    ['Submission', details.gate ? `${details.gate}${details.submitWithinMinutes ? `, within ${details.submitWithinMinutes} min` : ''}` : 'not set'],
    ['Platforms', routes.join(', ') || 'none'],
    ['Channels', details.channelIds.map((id) => { const c = byId.get(id); return c ? `${label(c)} (${c.connectorId})` : id; }).join(', ') || 'none'],
    ['Title', details.title ? `up to ${details.title.maxChars} characters` : 'none (no YouTube)'],
    ['Caption', `${details.caption.parts.join(', ')}; up to ${details.caption.maxChars}; emoji ${details.caption.emoji}`],
    ['Must have', [...details.requiredLines, ...details.requiredMentions.map((m) => (Array.isArray(m) ? m.join(' or ') : m)), ...details.requiredWords, ...details.requiredHashtags].join(' | ') || '-'],
    ['Hashtags', `${details.hashtagCount[0]} to ${details.hashtagCount[1]}`],
    ['Banned / caution', `${details.bannedWords.length} / ${details.cautionWords.length} words`],
    ['By hand', String(details.byHand.length)],
    ['Open questions', details.open.length ? details.open.join(' | ') : 'none'],
    ['PC folder', details.pcFolder ?? '-'],
    ['Reminder at', String(details.remindAtClipsLeft)],
  ];
  console.log(table(rows));
  if (problems.length) {
    for (const p of problems) console.log(`  ERROR  ${p}`);
    throw new Error('Nothing saved: fix the profile (or connect the channel) first');
  }
  // Once saved, a campaign's details are the user's to change on its Cloudy page: the profile
  // never overwrites them unless asked to.
  const edited = current !== null && current.detailsUpdatedAt !== null;
  if (edited && !overwrite) {
    console.log(`"${current.name}" already has details in Cloudy (saved ${current.detailsUpdatedAt}), and they win over this profile. Nothing saved. To replace them with the profile's: --save --overwrite`);
    return;
  }
  if (!save) {
    console.log('Nothing saved yet. Run it again with --save to put this into Cloudy.');
    return;
  }
  const scopeHelp = (err: unknown): never => {
    if (err instanceof CloudyError && err.code === 'key_scope') {
      throw new Error('The API key may not do this: make one with Read, Drafts and Campaigns (Settings → API keys) and run cloudy-push login');
    }
    throw err;
  };
  const id = current?.id ?? (await client.createCampaign(name).catch(scopeHelp)).campaign.id;
  const saved = await client.saveCampaignDetails(id, details).catch(scopeHelp);
  let isActive = saved.campaign.active;
  if (isActive !== active) isActive = (await client.setCampaignActive(id, active).catch(scopeHelp)).campaign.active;
  console.log(`${current ? 'Updated' : 'Made'} "${saved.campaign.name}" in Cloudy: details saved, ${isActive ? 'Active' : 'switched off'}.`);
}

/**
 * The campaign's rules as they are in Cloudy now, as JSON: what titles and captions must follow.
 * The user edits them on the campaign's page, so they win over the PC profile's `post` block.
 * `<target>` is the campaign's folder (its profile names the campaign) or the campaign's name.
 */
async function cmdRules(target: string): Promise<void> {
  const cfg = loadConfig();
  let name = target;
  try {
    name = loadProfile(target).post.cloudy_campaign;
  } catch {
    /* not a campaign folder: a campaign name */
  }
  const { items } = await api(cfg).campaigns();
  const c = items.find((x) => x.name.toLowerCase() === name.replace(/\s+/g, ' ').trim().toLowerCase());
  if (!c) throw new Error(`Cloudy has no campaign named "${name}": ${items.map((x) => x.name).join(', ') || 'none yet'}`);
  const channels = c.channels.map((ch) => `${label(ch)} (${ch.connectorId ?? 'removed'})${ch.removed ? ' REMOVED' : ''}`);
  console.log(JSON.stringify({ campaign: c.name, active: c.active, detailsSavedAt: c.detailsUpdatedAt, clipsLeft: c.clipsLeft, channels, details: { ...c.details, channelIds: undefined } }, null, 2));
}

async function cmdCampaigns(): Promise<void> {
  const cfg = loadConfig();
  const { items } = await api(cfg).campaigns();
  const rows = [['Campaign', 'Active', 'Clips left', 'Channels', 'Open questions', 'PC folder']];
  for (const c of items) {
    const left = `${c.clipsLeft.total}${c.clipsLeft.drafts ? ` (${c.clipsLeft.drafts} no time)` : ''}`;
    rows.push([c.name, c.active ? 'yes' : 'no', left, c.channels.map((ch) => label(ch)).join(', ') || '-', String(c.details.open.length), c.details.pcFolder ?? '-']);
  }
  console.log(table(rows));
}

const HELP = `cloudy-push: hands a finished clip batch to Cloudy

  login [--base URL] [--clips DIR]   store your API key (asked for, never shown)
  logout                             forget the stored key
  campaigns                          the campaigns in Cloudy, Active or not
  campaign <folder> [--save]         set a campaign up in Cloudy from its PC profile (never over details
                                     already saved in Cloudy, unless --overwrite)
  rules  <folder or name>            the campaign's rules as Cloudy has them now
  check  <batch>                     check a batch before anything is sent
  plan   <batch> [--replan]          pick the posting times and print them
  stage  <batch>                     upload the videos and make drafts
  arm    <batch> [clip ...]          give the drafts their times
  status <batch>                     states and live links
  cancel <batch> <clip> [--channel @handle]

  cr-session [--send] [--forget]     sign in to Content Rewards in a Chrome window of its own, keep the
                                     session encrypted (never your password) and send it to Cloudy;
                                     needs your US VPN. --send sends the saved one again
  cr-map <campaign> [post link ...]  read Content Rewards' pages for the site map; never submits
         [--show] [--images]         (<campaign>: its Cloudy name or folder, or its Content Rewards link)

<batch> is a posts.json or a folder holding one. Default Cloudy: ${DEFAULT_BASE_URL}.`;

async function main(): Promise<void> {
  const { cmd, pos, flags } = args(process.argv.slice(2));
  const need = (n: number) => {
    if (pos.length < n) throw new Error(`Missing argument. Usage:\n${HELP}`);
  };
  switch (cmd) {
    case 'login':
      return cmdLogin(flags);
    case 'logout':
      forgetKey();
      console.log('The stored key is gone. Revoke it in Cloudy too if it leaked.');
      return;
    case 'campaigns':
      return cmdCampaigns();
    case 'campaign':
      need(1);
      return cmdCampaign(pos[0] as string, flags.has('--save'), flags.has('--overwrite'));
    case 'rules':
      need(1);
      return cmdRules(pos[0] as string);
    case 'check': {
      need(1);
      const ctx = await context(pos[0] as string);
      const { findings } = await runCheck(ctx);
      if (findings.some((f) => f.level === 'error')) process.exitCode = 1;
      return;
    }
    case 'plan':
      need(1);
      return cmdPlan(await context(pos[0] as string), flags.has('--replan'));
    case 'stage':
      need(1);
      return cmdStage(await context(pos[0] as string));
    case 'arm':
      need(1);
      return cmdArm(await context(pos[0] as string), pos.slice(1));
    case 'status':
      need(1);
      return cmdStatus(await context(pos[0] as string));
    case 'cancel': {
      need(2);
      const ch = flags.get('--channel');
      return cmdCancel(await context(pos[0] as string), pos[1] as string, typeof ch === 'string' ? ch : undefined);
    }
    case 'cr-session':
      return cmdCrSession(flags);
    case 'cr-map':
      need(1);
      return cmdCrMap(pos[0] as string, pos.slice(1), flags);
    default:
      console.log(HELP);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
