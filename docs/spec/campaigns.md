# Campaigns

*Status: v1, 2026-11-12; campaign details added 2026-11-25 (proposed with ADR 0012); rule 8 rewritten 2026-11-26 (proposed with ADR 0013, which replaces ADR 0010); rules 9 and 10 added 2026-12-03 (proposed with ADR 0019). Owner: founder. Written from first principles for Cloudy; it contains nothing from any other scheduler.*

## Purpose

A **campaign** is a name the owner puts on a post, so that reports and tools (including the owner's own AI) can tell which campaign a video or Short belonged to.

**A campaign never affects publishing.** It is not sent to any platform. Choosing, changing or clearing it never changes what is published, when, or the state of a delivery. The two clean-up buttons of rules 9 and 10 are the person's own actions (Cancel, and removing files), applied to the posts that carry the label; the label itself still changes nothing, and the engine never reads it.

## Rules

1. **The owner manages the list by hand:** add a name, remove a name. There is no automatic creation.
2. **Every post has one campaign or none.** "None" is the default.
3. **Names** are 1 to 80 characters after trimming and collapsing spaces. Two names that differ only by letter case are the same campaign.
4. **Removing a campaign** takes it out of the selector. Posts that already carry it **keep the label**, shown as removed, so history stays readable.
   - A removed campaign that no post uses is deleted outright.
   - Adding a removed name again brings the same campaign back, with the new spelling.
5. **A removed campaign cannot be newly chosen.** A post that already carries it may keep it when edited.
6. **The campaign can be set at any time**, including after the post is published, because it is only a label.
7. A workspace may hold up to 200 campaigns in the selector.
8. **A campaign may be submitted to Content Rewards.** Its details hold the campaign link (`details.submitUrl`, ADR 0012); with **Submit automatically** on (`campaign.auto_submit_from`), Cloudy submits its live posts there itself ([clip-submissions.md](clip-submissions.md), ADR 0013). This never changes what is published, when, or a delivery's state, and the engine never reads it.
9. **Cancel all not yet posted** (ADR 0019 §1, a button on the campaign's page in the Campaigns section). It presses the person's own **Cancel** once for every post of the campaign that is not finished (every state but published, failed, missed and cancelled), drafts included, each in a transaction of its own through the same function as a post's Cancel button: a YouTube post YouTube already holds is taken back first (ADR 0014), a post that is publishing stops after its current part, and a post the engine is working on or that has a live part is not cancelled and is listed back with its reason. Published posts stay published. Removed campaigns count too.
10. **Remove this campaign's files** (ADR 0019 §2, on the Media page with the campaign chosen in its filter). Rule 9 first, then every file of the campaign's posts is freed (ADR 0018) as soon as all its posts are finished: at once, or by the publisher's next runs for a post still being taken back or stopped. A file that a post of another campaign, or of none, still waits on is left alone.

## Engine guarantees it must not touch

- Setting a campaign does not bump `content_version`, does not move a `ready` delivery back to `scheduled`, and is allowed while a part is being committed (it is outside engine.md I7, which covers content, target and due time).
- The engine never reads the campaign.

## Where it appears

| Place | Behaviour |
|---|---|
| Compose → **Launch** panel | "Campaign" selector, default "None", with **Manage** to add and remove names |
| Deliveries list and detail | The campaign name as a label; on the detail page it can be changed |
| API | `campaign: { id, name, removed } \| null` on a piece and on every delivery summary |

## API

| Method and path | Body | Result |
|---|---|---|
| `GET /api/campaigns` | | `{ items: [{ id, name, createdAt }] }`, selectable campaigns, by name |
| `POST /api/campaigns` | `{ name }` | 201 `{ campaign }`; 409 `campaign_exists` if the name is already in the list |
| `DELETE /api/campaigns/:id` | | 204; removes it from the selector (rule 4) |
| `PUT /api/pieces/:id/campaign` | `{ campaignId \| null }` | `{ campaign }`; label only, allowed in every delivery state |
| `GET /api/campaigns/:id/clean-up` | | `{ campaign: { id, name, removed }, posts: { waiting, scheduled, drafts, live }, files: { count, bytes, shared } }` (rules 9, 10); session only |
| `POST /api/campaigns/:id/cancel-posts` | | `{ cancelled, takingBack, stopping, refused: [{ deliveryId, title, reason }] }` (rule 9); session only |
| `POST /api/campaigns/:id/remove-files` | | the same plus `{ freed, freedBytes, waiting, shared }` (rule 10); session only |
| `POST /api/pieces`, `PATCH /api/pieces/:id` | optional `campaignId` | as before, plus the campaign |

Errors: 404 for an unknown piece or campaign; 422 `campaign_not_found` or `campaign_removed` when a post asks for a campaign that cannot be chosen.

## Data

- `campaign (workspace_id, id, name, name_key, archived_at, …, auto_submit_from, auto_submit_dry_run)`, one row per name in a workspace (`name_key` is the lower-cased name). The last two are rule 8's switch (ADR 0013).
- `piece.campaign_id`, nullable, with a composite `(workspace_id, campaign_id)` foreign key.
- Row-level security and the workspace rules apply as for every tenant table.

## Tests

- Add, list, remove; duplicate names in any letter case; restoring a removed name.
- Create and edit a post with a campaign; clear it; refuse an unknown or removed campaign.
- Setting a campaign leaves `content_version`, the delivery state and the delivery version unchanged.
- A campaign in one workspace is invisible to, and unusable from, another.

## Campaign details (ADR 0012)

*Added 2026-11-25 with ADR 0012 (proposed). The Campaigns section of the app.*

**Who.** The owner, and each invited user the owner switches **Campaign tools** on for (Users → Access). Anyone else gets 404 from the endpoints below and does not see the section. The plain label (the Compose selector and the API above) stays for everyone.

**What.** Each campaign in the selector may carry **details**, its posting rules:

| Group | Fields |
|---|---|
| Marketplace | marketplace name, its id for the campaign, the campaign link (https), how it takes clips (none, approved before posting, link submitted after posting), the submission deadline in minutes (only with "submitted after"), the end date |
| Platforms | Instagram, YouTube, Facebook, TikTok, X: "Cloudy posts it" (Instagram, YouTube and Facebook Pages only; Facebook since ADR 0015), "I post it by hand", or not listed (not posted). These are the platforms the campaign pays on: with Submit automatically on, Cloudy submits the live posts it makes on them, Facebook included since ADR 0017 |
| Channels | the connected channels Cloudy posts it to: the user's own, on a platform set to "Cloudy posts it", one per platform when **one account per platform** is on; at most 20 |
| Post rules | the YouTube title (most characters ≤ 100, style) or none; the caption (parts in order, most characters ≤ 2,200, emoji: none, in the call to action only, some; style); required lines, mentions (a group means any one of them), words and hashtags; hashtag count [fewest, most], most ≤ 5 and room for the required ones; disclosure (caption text or none or not decided; the paid-partnership label on, off or not decided); banned and caution words; the link in bio (https); no links in the post; the Instagram place; audio (the clip's own sound only, or a track may be added) |
| By hand | what the user does for each post; open questions; notes |
| PC | the campaign's folder inside the PC's clips folder (one folder name, never a path); the next-batch reminder level (clips left, 0 to 100, 3 for a new campaign, 0: none); the brief as text and links |

Rules:

1. **Details are labels too.** The engine never reads them, and they never change what is published, when, or a delivery's state. Programs on the user's PC read them with an API key (`read`) before handing clips off.
2. **They are saved whole** and checked when saved: every key is always present, an unset value is null or empty. A campaign whose details were never saved shows the empty set.
3. **Channels are checked against the user's own workspace when saved.** A channel removed later stays in the stored details, shown as removed, until the next save, which must leave it out.
4. **Active** (a yes/no switch, on for a new campaign). Off means the PC's hand-offs and runs leave the campaign alone. Posts already scheduled in Cloudy still go out (the owner's choice, 2026-11-25), and are still submitted to Content Rewards when the campaign's Submit automatically is on (ADR 0013, the owner's choice, 2026-11-26); the switch is never read by the engine, by Compose or by the submit job. Cloudy records when it last changed.
5. **Removing a campaign** (rule 4 above) takes its details out of the section with it. If posts still carry it, the details are kept and come back when the name is added again; if none do, they are deleted with the campaign.
6. A key may read details (`read`). A key with the `campaigns` scope may also save them and set the switch, for a user with Campaign tools, through the same endpoints and checks as the browser (2026-11-26: the PC sets campaigns up from a campaign link). Removing a campaign needs the browser.

**Clips left and the next-batch reminder** (the owner's request, 2026-11-25):

7. **Clips left to post.** Each campaign shows how many of its clips have not gone out yet: the videos of its posts that have a delivery still to publish (draft, awaiting approval, changes requested, scheduled, preparing, ready, blocked, publishing, waiting to retry, paused). A clip is its post's first video or picture, so a clip handed off to Instagram and YouTube (two posts, one upload) counts once until both are out; a post without media counts as one. Published, failed, missed, cancelled, partly published and "needs review" posts are out of the count. `drafts` counts those of them with no time yet (draft or changes requested).
8. **The reminder.** For a campaign that is Active, whose details were saved, and whose level is above 0: once the campaign has been seen with more clips left than its level, Cloudy notifies the user (the bell) when the count falls to the level, once: "<campaign>: 3 clips left to post. Make the next batch now, so posting does not stop." The next batch lifts the count above the level and arms the reminder again. A campaign switched off is not reminded of and keeps its state; switched back on with the count at or below the level, it is reminded then. Level 0 means no reminder.
9. The check runs in the cron publisher once a run (every minute), before the engine, outside `engine/` (locally, where the server process runs the engine, once a minute there). It reads pieces and deliveries and writes only the event `campaign.clips_low` (subject: the campaign) and `campaign.reminder_armed_at`. A failure there never stops publishing. Clicking the notification opens the campaign.

| Method and path | Body | Result |
|---|---|---|
| `GET /api/campaign-details` | | `{ items: [campaign with details] }`, the selector's campaigns, by name |
| `GET /api/campaign-details/:id` | | `{ campaign: { id, name, active, activeChangedAt, details, detailsUpdatedAt, channels: [{ id, connectorId, displayName, handle, avatarUrl, removed }], clipsLeft: { total, drafts }, createdAt } }` |
| `PUT /api/campaign-details/:id` | `{ details }` | `{ campaign }`; 400 for a value that breaks the rules; 422 `channel_not_found`, `channel_not_routed` or `one_per_platform` |
| `PUT /api/campaign-details/:id/active` | `{ active }` | `{ campaign }` |
| `PUT /api/users/:id/campaign-tools` (the owner only) | `{ on }` | 204; 409 `owner_account` for the owner's own account |

`GET /api/me` and `GET /api/users` carry `campaignTools: boolean`.

Data: `campaign.active`, `active_changed_at`, `details` (JSON, checked by the app: `packages/shared/src/api/campaign-details.ts`), `details_updated_at`, `reminder_armed_at`; `user_status.campaign_tools_at` (migration 0009).

Tests (`test/integration/campaign-details.test.ts`): who may use the section, keys included; saving and reading back; every channel refusal; value checks; the switch; a removed campaign; each user sees only their own campaigns. (`test/integration/campaign-stock.test.ts`): the clips-left count; the reminder fires once at the level, reaches the bell and is armed again by the next batch; switched-off, level-0 and never-filled-in campaigns; each workspace on its own.
