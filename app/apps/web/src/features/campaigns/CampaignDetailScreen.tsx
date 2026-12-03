import {
  AUDIO_RULES,
  CAMPAIGN_GATES,
  CAMPAIGN_PLATFORMS,
  CAPTION_MAX_LIMIT,
  CAPTION_PARTS,
  CLOUDY_POSTED_PLATFORMS,
  EMOJI_RULES,
  HASHTAG_MAX_LIMIT,
  REMIND_AT_CLIPS_LEFT_MAX,
  TITLE_MAX_LIMIT,
  campaignDetailsSchema,
  type CampaignDetailView,
  type CampaignDetails,
  type CampaignDetailsInput,
  type CampaignGate,
  type CampaignPlatform,
  type CaptionPart,
  type Channel,
} from '@cloudclipp/shared';
import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowLeft, BellRing, CircleAlert, ClipboardList, FileText, FolderOpen, Hash, Megaphone, RadioTower, Save, Send, Store } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { ChannelAvatar, channelLabel } from '../../components/ChannelAvatar';
import { PageHeader } from '../../components/PageHeader';
import { Button, Chip, Field, GlassPanel, Input, PanelTitle, Select, Switch, Textarea, ToggleChip, useToast } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { campaignDetailQuery, channelsQuery, qk } from '../../lib/queries';
import { useTimeZone } from '../../lib/session';
import { formatDateTime } from '../../lib/time';
import { CancelAllPosts } from './CampaignCleanUp';
import { GATE_TEXT, PART_TEXT, PLATFORM_TEXT } from './campaign-text';

type RouteChoice = '' | 'cloudy' | 'manual';
type Tri = 'unset' | 'off' | 'on';

/** The form's own copy of the details: every field as the control holds it. */
interface Draft {
  marketplace: string;
  marketplaceRef: string;
  submitUrl: string;
  gate: '' | CampaignGate;
  submitWithinMinutes: string;
  endsOn: string;
  platforms: Record<CampaignPlatform, RouteChoice>;
  channelIds: string[];
  onePerPlatform: boolean;
  place: string;
  audio: (typeof AUDIO_RULES)[number];
  titleOn: boolean;
  titleMax: string;
  titleStyle: string;
  captionParts: CaptionPart[];
  captionMax: string;
  emoji: (typeof EMOJI_RULES)[number];
  captionStyle: string;
  requiredLines: string;
  requiredMentions: string;
  requiredWords: string;
  requiredHashtags: string;
  hashMin: string;
  hashMax: string;
  discCaption: 'unset' | 'none' | 'text';
  discText: string;
  discLabel: Tri;
  bannedWords: string;
  cautionWords: string;
  linkInBio: string;
  noUrlsInPost: boolean;
  byHand: string;
  open: string;
  pcFolder: string;
  remindAt: string;
  brief: string;
  notes: string;
}

const joinLines = (items: readonly string[]): string => items.join('\n');
const splitLines = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
const splitWords = (text: string): string[] => text.split(/[\s,]+/).filter(Boolean);
const withPrefix = (prefix: string) => (s: string) => (s.startsWith(prefix) ? s : `${prefix}${s}`);
const numberOrNull = (s: string): number | null => (s.trim() === '' ? null : Number(s));

function toDraft(d: CampaignDetails): Draft {
  return {
    marketplace: d.marketplace ?? '',
    marketplaceRef: d.marketplaceRef ?? '',
    submitUrl: d.submitUrl ?? '',
    gate: d.gate ?? '',
    submitWithinMinutes: d.submitWithinMinutes === null ? '' : String(d.submitWithinMinutes),
    endsOn: d.endsOn ?? '',
    platforms: { instagram: d.platforms.instagram ?? '', youtube: d.platforms.youtube ?? '', facebook: d.platforms.facebook ?? '', tiktok: d.platforms.tiktok ?? '', x: d.platforms.x ?? '' },
    channelIds: [...d.channelIds],
    onePerPlatform: d.onePerPlatform,
    place: d.place ?? '',
    audio: d.audio,
    titleOn: d.title !== null,
    titleMax: String(d.title?.maxChars ?? 60),
    titleStyle: d.title?.style ?? '',
    captionParts: [...d.caption.parts],
    captionMax: String(d.caption.maxChars),
    emoji: d.caption.emoji,
    captionStyle: d.caption.style,
    requiredLines: joinLines(d.requiredLines),
    requiredMentions: joinLines(d.requiredMentions.map((m) => (Array.isArray(m) ? m.join(' | ') : m))),
    requiredWords: joinLines(d.requiredWords),
    requiredHashtags: d.requiredHashtags.join(' '),
    hashMin: String(d.hashtagCount[0]),
    hashMax: String(d.hashtagCount[1]),
    discCaption: d.disclosure.inCaption === null ? 'unset' : d.disclosure.inCaption === false ? 'none' : 'text',
    discText: typeof d.disclosure.inCaption === 'string' ? d.disclosure.inCaption : '#ad',
    discLabel: d.disclosure.platformLabel === null ? 'unset' : d.disclosure.platformLabel ? 'on' : 'off',
    bannedWords: joinLines(d.bannedWords),
    cautionWords: joinLines(d.cautionWords),
    linkInBio: d.linkInBio ?? '',
    noUrlsInPost: d.noUrlsInPost,
    byHand: joinLines(d.byHand),
    open: joinLines(d.open),
    pcFolder: d.pcFolder ?? '',
    remindAt: String(d.remindAtClipsLeft),
    brief: d.brief ?? '',
    notes: d.notes ?? '',
  };
}

/**
 * The details to send. Channels that are no longer connected, or whose platform is not set to
 * "Cloudy posts it", are left out (the page shows why).
 */
function fromDraft(dr: Draft, live: ReadonlyMap<string, Channel>): CampaignDetailsInput {
  const platforms: CampaignDetailsInput['platforms'] = {};
  if (dr.platforms.instagram) platforms.instagram = dr.platforms.instagram;
  if (dr.platforms.youtube) platforms.youtube = dr.platforms.youtube;
  if (dr.platforms.facebook) platforms.facebook = dr.platforms.facebook;
  if (dr.platforms.tiktok === 'manual') platforms.tiktok = 'manual';
  if (dr.platforms.x === 'manual') platforms.x = 'manual';
  const channelIds = dr.channelIds.filter((id) => {
    const ch = live.get(id);
    return ch !== undefined && (CLOUDY_POSTED_PLATFORMS as readonly string[]).includes(ch.connectorId) && dr.platforms[ch.connectorId as CampaignPlatform] === 'cloudy';
  });
  return {
    marketplace: dr.marketplace,
    marketplaceRef: dr.marketplaceRef,
    submitUrl: dr.submitUrl.trim(),
    gate: dr.gate === '' ? null : dr.gate,
    submitWithinMinutes: dr.gate === 'submit-after-post' ? numberOrNull(dr.submitWithinMinutes) : null,
    endsOn: dr.endsOn === '' ? null : dr.endsOn,
    platforms,
    channelIds,
    onePerPlatform: dr.onePerPlatform,
    place: dr.place,
    audio: dr.audio,
    title: dr.titleOn ? { maxChars: Number(dr.titleMax), style: dr.titleStyle } : null,
    caption: { parts: CAPTION_PARTS.filter((p) => dr.captionParts.includes(p)), maxChars: Number(dr.captionMax), emoji: dr.emoji, style: dr.captionStyle },
    requiredLines: splitLines(dr.requiredLines),
    requiredMentions: splitLines(dr.requiredMentions).map((line) => {
      const any = line
        .split('|')
        .map((s) => s.trim())
        .filter(Boolean)
        .map(withPrefix('@'));
      return any.length > 1 ? any : (any[0] ?? line);
    }),
    requiredWords: splitLines(dr.requiredWords),
    requiredHashtags: splitWords(dr.requiredHashtags).map(withPrefix('#')),
    hashtagCount: [Number(dr.hashMin), Number(dr.hashMax)],
    disclosure: {
      inCaption: dr.discCaption === 'unset' ? null : dr.discCaption === 'none' ? false : dr.discText.trim(),
      platformLabel: dr.discLabel === 'unset' ? null : dr.discLabel === 'on',
    },
    bannedWords: splitLines(dr.bannedWords),
    cautionWords: splitLines(dr.cautionWords),
    linkInBio: dr.linkInBio.trim(),
    noUrlsInPost: dr.noUrlsInPost,
    byHand: splitLines(dr.byHand),
    open: splitLines(dr.open),
    pcFolder: dr.pcFolder.trim(),
    remindAtClipsLeft: dr.remindAt.trim() === '' ? 0 : Number(dr.remindAt),
    brief: dr.brief,
    notes: dr.notes,
  };
}

const FIELD_TEXT: Readonly<Record<string, string>> = {
  marketplace: 'Marketplace',
  marketplaceRef: 'Marketplace id',
  submitUrl: 'Campaign link',
  gate: 'Submission',
  submitWithinMinutes: 'Submission deadline',
  endsOn: 'End date',
  platforms: 'Platforms',
  channelIds: 'Channels',
  place: 'Instagram place',
  title: 'Title',
  caption: 'Caption',
  requiredLines: 'Required lines',
  requiredMentions: 'Required mentions',
  requiredWords: 'Required words',
  requiredHashtags: 'Required hashtags',
  hashtagCount: 'Hashtag count',
  disclosure: 'Disclosure',
  bannedWords: 'Banned words',
  cautionWords: 'Caution words',
  linkInBio: 'Link in bio',
  byHand: 'By hand',
  open: 'Open questions',
  pcFolder: 'PC folder',
  remindAtClipsLeft: 'Next-batch reminder',
  brief: 'Brief',
  notes: 'Notes',
};

function fieldName(path: readonly PropertyKey[]): string {
  const key = path[0] === 'details' ? path[1] : path[0];
  return typeof key === 'string' ? (FIELD_TEXT[key] ?? key) : 'Details';
}

function Section({ id, icon, title, children, hint }: { id: string; icon: ReactNode; title: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <GlassPanel as="section" aria-labelledby={`${id}-title`}>
      <PanelTitle icon={icon}>
        <span id={`${id}-title`}>{title}</span>
      </PanelTitle>
      {hint ? <p className="-mt-1 mb-3 text-xs text-ink-2">{hint}</p> : null}
      <div className="grid gap-4 sm:grid-cols-2">{children}</div>
    </GlassPanel>
  );
}

const wide = 'sm:col-span-2';

/** "7 clips left to post (2 without a time yet) · reminder at 3" (ADR 0012). */
function clipsLeftText(campaign: CampaignDetailView): string {
  const { total, drafts } = campaign.clipsLeft;
  const remind = campaign.details.remindAtClipsLeft;
  return `${total} clip${total === 1 ? '' : 's'} left to post${drafts > 0 ? ` (${drafts} without a time yet)` : ''} · ${remind > 0 ? `reminder at ${remind}` : 'no reminder'}`;
}

function ClipsLeftLine({ campaign }: { campaign: CampaignDetailView }) {
  const remind = campaign.details.remindAtClipsLeft;
  const low = campaign.active && campaign.detailsUpdatedAt !== null && remind > 0 && campaign.clipsLeft.total <= remind;
  return (
    <p className={`mt-2 flex items-center gap-1.5 text-sm font-semibold ${low ? 'text-tone-amber' : 'text-ink'}`}>
      <BellRing size={14} aria-hidden="true" />
      {clipsLeftText(campaign)}
      {low ? ' · time to make the next batch' : ''}
    </p>
  );
}

/**
 * One campaign's details (ADR 0012 §2): posting rules, channels and the Active switch. Saved as a
 * whole; the PC reads them before it hands a batch off.
 */
/** "Submit automatically" to Content Rewards and its Dry run (ADR 0013). Saved at once, apart from the details. */
function AutoSubmitSection({ id, campaign }: { id: string; campaign: CampaignDetailView }) {
  const qc = useQueryClient();
  const toast = useToast();
  const tz = useTimeZone();
  const auto = campaign.autoSubmit;
  const setAuto = useMutation({
    mutationFn: (body: { on: boolean; dryRun: boolean }) => api.setCampaignAutoSubmit({ params: { id }, body }),
    onSuccess: (res) => {
      qc.setQueryData(qk.campaignDetail(id), (old: { campaign: CampaignDetailView } | undefined) => (old ? { campaign: { ...old.campaign, autoSubmit: res.campaign.autoSubmit } } : res));
      void qc.invalidateQueries({ queryKey: qk.campaignDetails });
      const a = res.campaign.autoSubmit;
      toast.success(a.on ? (a.dryRun ? 'Dry run on' : 'Submitting automatically') : 'Not submitting automatically', a.on ? 'Posts that go live from now on are handled.' : 'Posts are no longer submitted by Cloudy.');
    },
    onError: (err) => toast.problem(err, 'Could not change the switch'),
  });
  return (
    <Section
      id="submit"
      icon={<Send size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />}
      title="Content Rewards submissions"
      hint={
        auto.possible
          ? 'Cloudy submits each post of this campaign that goes live, Active or Stopped, to its Content Rewards page within the site’s minutes, and checks it shows on Submissions. Open Submissions in the menu to follow them.'
          : 'Save the details first: marketplace "Content Rewards", its campaign link, "link submitted after posting", and Instagram, YouTube or Facebook set to "Cloudy posts it".'
      }
    >
      <Switch
        className={wide}
        checked={auto.on}
        disabled={setAuto.isPending || (!auto.possible && !auto.on)}
        onCheckedChange={(on) => setAuto.mutate({ on, dryRun: auto.dryRun })}
        label="Submit automatically"
        description={auto.on && auto.since ? `On since ${formatDateTime(auto.since, tz)}: posts live from then on are submitted.` : 'Off: Cloudy submits nothing for this campaign.'}
      />
      <Switch
        className={wide}
        checked={auto.dryRun}
        disabled={setAuto.isPending}
        onCheckedChange={(dryRun) => setAuto.mutate({ on: auto.on, dryRun })}
        label="Dry run"
        description="Every step but the final press, with a screenshot. For trying it out."
      />
    </Section>
  );
}

export function CampaignDetailScreen({ id }: { id: string }) {
  const { data } = useSuspenseQuery(campaignDetailQuery(id));
  const { data: channelData } = useSuspenseQuery(channelsQuery);
  const campaign: CampaignDetailView = data.campaign;
  const qc = useQueryClient();
  const toast = useToast();
  const tz = useTimeZone();
  const [base, setBase] = useState<Draft>(() => toDraft(campaign.details));
  const [draft, setDraft] = useState<Draft>(base);
  const [issues, setIssues] = useState<string[]>([]);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));

  const live = useMemo(() => new Map(channelData.items.map((c) => [c.id, c])), [channelData.items]);
  const dirty = JSON.stringify(fromDraft(draft, live)) !== JSON.stringify(fromDraft(base, live));
  const dropped = campaign.channels.filter((c) => draft.channelIds.includes(c.id) && !live.has(c.id));

  const save = useMutation({
    mutationFn: (details: CampaignDetailsInput) => api.putCampaignDetails({ params: { id }, body: { details } }),
    onSuccess: (res) => {
      qc.setQueryData(qk.campaignDetail(id), res);
      void qc.invalidateQueries({ queryKey: qk.campaignDetails });
      const next = toDraft(res.campaign.details);
      setBase(next);
      setDraft(next);
      setIssues([]);
      toast.success('Details saved', 'Your PC uses them from its next hand-off.');
    },
    onError: (err) => {
      if (err instanceof ApiError && err.fieldErrors.length > 0) setIssues(err.fieldErrors.map((e) => `${fieldName(e.path.split('.'))}: ${e.message}`));
      else toast.problem(err, 'Could not save the details');
    },
  });
  const setActive = useMutation({
    mutationFn: (active: boolean) => api.setCampaignActive({ params: { id }, body: { active } }),
    onSuccess: (res) => {
      qc.setQueryData(qk.campaignDetail(id), (old: typeof data | undefined) => (old ? { campaign: { ...old.campaign, active: res.campaign.active, activeChangedAt: res.campaign.activeChangedAt } } : res));
      void qc.invalidateQueries({ queryKey: qk.campaignDetails });
      toast.success(res.campaign.active ? 'Active' : 'Stopped', res.campaign.active ? 'Your PC may hand batches off again.' : 'No new hand-offs or runs. Posts already scheduled in Cloudy still go out.');
    },
    onError: (err) => toast.problem(err, 'Could not change the switch'),
  });

  const onSave = () => {
    const details = fromDraft(draft, live);
    const checked = campaignDetailsSchema.safeParse(details);
    if (!checked.success) {
      setIssues(checked.error.issues.map((i) => `${fieldName(i.path)}: ${i.message}`));
      return;
    }
    setIssues([]);
    save.mutate(details);
  };

  const routeOptions = (p: CampaignPlatform) => [
    { value: '', label: 'Not posted' },
    ...((CLOUDY_POSTED_PLATFORMS as readonly string[]).includes(p) ? [{ value: 'cloudy', label: 'Cloudy posts it' }] : []),
    { value: 'manual', label: 'I post it by hand' },
  ];
  const toggleChannel = (cid: string, on: boolean) => set('channelIds', on ? [...draft.channelIds, cid] : draft.channelIds.filter((x) => x !== cid));
  const cloudyPlatforms = CLOUDY_POSTED_PLATFORMS.filter((p) => draft.platforms[p] === 'cloudy');

  return (
    <div className="mx-auto max-w-5xl space-y-5 pb-28">
      <Link to="/campaigns" className="cc-focus inline-flex items-center gap-1.5 rounded-pill text-sm font-semibold text-ink-2 hover:text-ink">
        <ArrowLeft size={15} aria-hidden="true" />
        Campaigns
      </Link>
      <PageHeader
        eyebrow="Campaign"
        title={campaign.name}
        actions={
          <Switch
            checked={campaign.active}
            disabled={setActive.isPending}
            onCheckedChange={(on) => setActive.mutate(on)}
            label={campaign.active ? 'Active' : 'Stopped'}
            description={campaign.active ? 'Hand-offs and runs allowed' : 'No new hand-offs or runs'}
          />
        }
      >
        <p className="text-sm text-ink-2">
          {campaign.detailsUpdatedAt ? `Saved ${formatDateTime(campaign.detailsUpdatedAt, tz)}.` : 'Not filled in yet.'} Stopping a campaign stops your PC&rsquo;s hand-offs and runs; posts already scheduled in
          Cloudy still go out.
        </p>
        <ClipsLeftLine campaign={campaign} />
      </PageHeader>

      <CancelAllPosts campaignId={campaign.id} name={campaign.name} />

      <Section id="market" icon={<Store size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />} title="Marketplace">
        <Field label="Marketplace" hint="Where clips are submitted for pay.">
          <Input value={draft.marketplace} onChange={(e) => set('marketplace', e.target.value)} maxLength={80} placeholder="Content Rewards" />
        </Field>
        <Field label="Marketplace id" hint="The marketplace's own id for the campaign.">
          <Input value={draft.marketplaceRef} onChange={(e) => set('marketplaceRef', e.target.value)} maxLength={120} />
        </Field>
        <Field label="Campaign link" className={wide}>
          <Input type="url" inputMode="url" value={draft.submitUrl} onChange={(e) => set('submitUrl', e.target.value)} placeholder="https://" />
        </Field>
        <Field label="Submission">
          <Select
            value={draft.gate}
            onValueChange={(v) => set('gate', v as Draft['gate'])}
            options={[{ value: '', label: 'Not known yet' }, ...CAMPAIGN_GATES.map((g) => ({ value: g, label: GATE_TEXT[g] }))]}
          />
        </Field>
        {draft.gate === 'submit-after-post' ? (
          <Field label="Submit within (minutes)" hint="Empty: no deadline stated.">
            <Input type="number" min={1} max={10080} value={draft.submitWithinMinutes} onChange={(e) => set('submitWithinMinutes', e.target.value)} />
          </Field>
        ) : (
          <div className="hidden sm:block" />
        )}
        <Field label="End date" hint="The last day a post may go out. Empty: none stated.">
          <Input type="date" value={draft.endsOn} onChange={(e) => set('endsOn', e.target.value)} />
        </Field>
      </Section>

      <Section
        id="where"
        icon={<RadioTower size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />}
        title="Platforms and channels"
        hint="A platform set to Not posted gets nothing. Cloudy posts Instagram, YouTube and Facebook Pages; TikTok and X are posted by hand. List only the platforms the campaign pays on: with Submit automatically on, Cloudy submits its live posts on each one it posts, Facebook included."
      >
        {CAMPAIGN_PLATFORMS.map((p) => (
          <Field key={p} label={PLATFORM_TEXT[p]}>
            <Select value={draft.platforms[p]} onValueChange={(v) => set('platforms', { ...draft.platforms, [p]: v as RouteChoice })} options={routeOptions(p)} />
          </Field>
        ))}
        <div className={`${wide} space-y-3`}>
          {cloudyPlatforms.length === 0 ? <p className="text-xs text-ink-2">Set Instagram, YouTube or Facebook to &ldquo;Cloudy posts it&rdquo; to choose its channels.</p> : null}
          {cloudyPlatforms.map((p) => {
            const options = channelData.items.filter((c) => c.connectorId === p);
            return (
              <div key={p}>
                <p className="mb-1.5 text-xs font-bold tracking-wide text-ink-2 uppercase">{PLATFORM_TEXT[p]} channels</p>
                {options.length === 0 ? (
                  <p className="text-xs text-ink-2">
                    No {PLATFORM_TEXT[p]} channel is connected.{' '}
                    <Link to="/channels" className="font-semibold text-tone-violet underline">
                      Connect one
                    </Link>
                    .
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {options.map((c) => (
                      <ToggleChip key={c.id} selected={draft.channelIds.includes(c.id)} onSelectedChange={(on) => toggleChannel(c.id, on)} icon={<ChannelAvatar channel={c} size={20} />}>
                        {channelLabel(c)}
                      </ToggleChip>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          {dropped.length > 0 ? (
            <p className="flex items-center gap-1.5 text-xs text-tone-rose">
              <CircleAlert size={13} aria-hidden="true" />
              No longer connected, dropped when you save: {dropped.map((c) => c.displayName).join(', ')}
            </p>
          ) : null}
        </div>
        <Switch
          className={wide}
          checked={draft.onePerPlatform}
          onCheckedChange={(on) => set('onePerPlatform', on)}
          label="One account per platform"
          description="A clip goes to one account on each platform at most (briefs that ban reposts)."
        />
        <Field label="Instagram place" hint="A short name your PC knows, e.g. houston.">
          <Input value={draft.place} onChange={(e) => set('place', e.target.value)} maxLength={60} />
        </Field>
        <Field label="Audio">
          <Select
            value={draft.audio}
            onValueChange={(v) => set('audio', v as Draft['audio'])}
            options={[
              { value: 'clip-only', label: 'The clip’s own sound only' },
              { value: 'track-ok', label: 'An Instagram track may be added' },
            ]}
          />
        </Field>
      </Section>

      <AutoSubmitSection id={id} campaign={campaign} />

      <Section id="copy" icon={<FileText size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />} title="Titles and captions">
        <Switch className={wide} checked={draft.titleOn} onCheckedChange={(on) => set('titleOn', on)} label="YouTube title rules" description="Off when the campaign posts no YouTube." />
        {draft.titleOn ? (
          <>
            <Field label="Title: most characters" hint={`YouTube allows ${TITLE_MAX_LIMIT}.`}>
              <Input type="number" min={1} max={TITLE_MAX_LIMIT} value={draft.titleMax} onChange={(e) => set('titleMax', e.target.value)} />
            </Field>
            <Field label="Title style">
              <Input value={draft.titleStyle} onChange={(e) => set('titleStyle', e.target.value)} maxLength={500} placeholder="The clip's hook, sentence case" />
            </Field>
          </>
        ) : null}
        <div className={wide}>
          <p className="mb-1.5 text-xs font-bold tracking-wide text-ink-2 uppercase">Caption parts, in order</p>
          <div className="flex flex-wrap gap-2">
            {CAPTION_PARTS.map((p) => (
              <ToggleChip key={p} selected={draft.captionParts.includes(p)} onSelectedChange={(on) => set('captionParts', on ? [...draft.captionParts, p] : draft.captionParts.filter((x) => x !== p))}>
                {PART_TEXT[p]}
              </ToggleChip>
            ))}
          </div>
        </div>
        <Field label="Caption: most characters" hint={`Instagram allows ${CAPTION_MAX_LIMIT.toLocaleString('en')}.`}>
          <Input type="number" min={1} max={CAPTION_MAX_LIMIT} value={draft.captionMax} onChange={(e) => set('captionMax', e.target.value)} />
        </Field>
        <Field label="Emoji">
          <Select
            value={draft.emoji}
            onValueChange={(v) => set('emoji', v as Draft['emoji'])}
            options={[
              { value: 'none', label: 'None' },
              { value: 'cta-only', label: 'Only in the call to action' },
              { value: 'some', label: 'Some' },
            ]}
          />
        </Field>
        <Field label="Caption style" className={wide}>
          <Textarea value={draft.captionStyle} onChange={(e) => set('captionStyle', e.target.value)} maxLength={1000} rows={2} />
        </Field>
      </Section>

      <Section
        id="rules"
        icon={<Hash size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />}
        title="What every post must have"
        hint="One per line. A mention line like “@a | @b” means any one of them."
      >
        <Field label="Required lines" className={wide} hint="Copied into the caption word for word.">
          <Textarea value={draft.requiredLines} onChange={(e) => set('requiredLines', e.target.value)} rows={2} />
        </Field>
        <Field label="Required mentions">
          <Textarea value={draft.requiredMentions} onChange={(e) => set('requiredMentions', e.target.value)} rows={2} placeholder="@handle" />
        </Field>
        <Field label="Required words">
          <Textarea value={draft.requiredWords} onChange={(e) => set('requiredWords', e.target.value)} rows={2} />
        </Field>
        <Field label="Required hashtags" hint="Separated by spaces.">
          <Input value={draft.requiredHashtags} onChange={(e) => set('requiredHashtags', e.target.value)} placeholder="#brandname" />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Fewest hashtags">
            <Input type="number" min={0} max={HASHTAG_MAX_LIMIT} value={draft.hashMin} onChange={(e) => set('hashMin', e.target.value)} />
          </Field>
          <Field label="Most hashtags" hint={`Instagram takes ${HASHTAG_MAX_LIMIT}.`}>
            <Input type="number" min={0} max={HASHTAG_MAX_LIMIT} value={draft.hashMax} onChange={(e) => set('hashMax', e.target.value)} />
          </Field>
        </div>
        <Field label="Disclosure in the caption">
          <Select
            value={draft.discCaption}
            onValueChange={(v) => set('discCaption', v as Draft['discCaption'])}
            options={[
              { value: 'unset', label: 'Not decided' },
              { value: 'none', label: 'None' },
              { value: 'text', label: 'The caption starts with…' },
            ]}
          />
        </Field>
        <Field label="Paid-partnership label">
          <Select
            value={draft.discLabel}
            onValueChange={(v) => set('discLabel', v as Tri)}
            options={[
              { value: 'unset', label: 'Not decided' },
              { value: 'off', label: 'Off' },
              { value: 'on', label: 'On (set by hand)' },
            ]}
          />
        </Field>
        {draft.discCaption === 'text' ? (
          <Field label="The caption starts with" className={wide}>
            <Input value={draft.discText} onChange={(e) => set('discText', e.target.value)} maxLength={60} />
          </Field>
        ) : null}
        <Field label="Banned words" hint="Never in a title or caption.">
          <Textarea value={draft.bannedWords} onChange={(e) => set('bannedWords', e.target.value)} rows={3} />
        </Field>
        <Field label="Caution words" hint="Looked at before posting.">
          <Textarea value={draft.cautionWords} onChange={(e) => set('cautionWords', e.target.value)} rows={3} />
        </Field>
        <Field label="Link in bio">
          <Input type="url" inputMode="url" value={draft.linkInBio} onChange={(e) => set('linkInBio', e.target.value)} placeholder="https://" />
        </Field>
        <Switch checked={draft.noUrlsInPost} onCheckedChange={(on) => set('noUrlsInPost', on)} label="No links in the post" description="Links go in the bio only." />
      </Section>

      <Section id="hand" icon={<ClipboardList size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />} title="By hand and open questions">
        <Field label="What you do by hand for each post" className={wide}>
          <Textarea value={draft.byHand} onChange={(e) => set('byHand', e.target.value)} rows={3} />
        </Field>
        <Field label="Open questions" className={wide} hint="While there is one, your PC's hand-off stops and asks.">
          <Textarea value={draft.open} onChange={(e) => set('open', e.target.value)} rows={3} />
        </Field>
        <Field label="Notes" className={wide}>
          <Textarea value={draft.notes} onChange={(e) => set('notes', e.target.value)} maxLength={4000} rows={2} />
        </Field>
      </Section>

      <Section id="pc" icon={<FolderOpen size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />} title="On your PC" hint="Read by your PC's programs. Cloudy never runs anything on your PC by itself.">
        <Field label="Folder inside your clips folder" hint="One folder name, e.g. brand clips.">
          <Input value={draft.pcFolder} onChange={(e) => set('pcFolder', e.target.value)} maxLength={120} />
        </Field>
        <Field label="Remind me to make the next batch at" hint="Clips left to post. Cloudy notifies you once when the count falls to this number. 0: no reminder.">
          <Input type="number" min={0} max={REMIND_AT_CLIPS_LEFT_MAX} value={draft.remindAt} onChange={(e) => set('remindAt', e.target.value)} />
        </Field>
        <Field label="Brief" className={wide} hint="The campaign's brief as text and links, for setting it up on your PC.">
          <Textarea value={draft.brief} onChange={(e) => set('brief', e.target.value)} rows={6} />
        </Field>
      </Section>

      <div className="sticky bottom-20 z-10 md:bottom-4">
        <GlassPanel strong className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 text-sm">
            {issues.length > 0 ? (
              <ul className="space-y-0.5 text-tone-rose">
                {issues.slice(0, 4).map((i) => (
                  <li key={i} className="flex items-start gap-1.5">
                    <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                    {i}
                  </li>
                ))}
              </ul>
            ) : dirty ? (
              <span className="text-ink-2">Unsaved changes</span>
            ) : (
              <span className="flex items-center gap-2 text-ink-2">
                <Megaphone size={14} aria-hidden="true" />
                {campaign.detailsUpdatedAt ? 'All saved' : 'Nothing saved yet'}
                {draft.open.trim() ? <Chip tone="amber">open questions</Chip> : null}
              </span>
            )}
          </div>
          <div className="flex gap-2">
            {dirty ? (
              <Button variant="ghost" onClick={() => {
                  setDraft(base);
                  setIssues([]);
                }} disabled={save.isPending}>
                Undo changes
              </Button>
            ) : null}
            <Button variant="primary" icon={<Save size={16} />} loading={save.isPending} disabled={!dirty && campaign.detailsUpdatedAt !== null} onClick={onSave}>
              Save details
            </Button>
          </div>
        </GlassPanel>
      </div>
    </div>
  );
}
