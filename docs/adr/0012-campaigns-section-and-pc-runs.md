# ADR 0012: A Campaigns section with campaign details, an Active switch, and PC runs started from Cloudy

- **Date:** 2026-11-25
- **Status:** Proposed. Drafted by an AI session from the owner's request of 2026-11-25; awaiting the owner's review. The owner answered its open questions the same day (§3, §4.3) and approved building step 1, which is built (upload folder 18, migration 0009).
- **Changes:** `docs/spec/campaigns.md` (the "never affects publishing" rule, new rules for details, channels and the switch), `docs/PLAN.md` §3.8 and §8, ADR 0011 (a new `runner` scope), `docs/upload-automation-plan.md` (parts B to D are now started from Cloudy).

## Context

On 2026-11-25 the owner asked for:

- a **Campaigns section** in Cloudy where they add, update and remove each campaign's details, and **start the Claude Code work** (clipping, posting) from the dashboard at cloudy.vernatix.com;
- the section **only for users the owner approves**, on a new tab of the Users page;
- an **Active yes/no switch** per campaign, which the owner flips by hand when a campaign is on hold or has ended, to **stop its posting**;
- the **channels of each campaign chosen in Cloudy**: Tim Chao posts to the Gigaholics Instagram for now and to its own account later; Social Media Justice and Perplexity post to the Gigaholics channels.

What exists today:

- A campaign is **a label only** (`campaigns.md`): a name on a post. The engine never reads it, and the spec says it never affects publishing.
- Each campaign's details live **in files on the owner's PC**: `campaign.md` for people and `campaign.profile.json` for programs. Its `post` block (layout 2, in the clipping skill's `campaign-profile.md` §7) holds the posting rules: platforms, gate, titles and captions, required tags, disclosure, what is done by hand.
- The clipping skill runs **only when someone types in Claude Code** on the PC.
- **Cloudy cannot reach the PC** (it sits behind a home router), the web process does no background work (ADR 0002), and Hostinger cannot run Claude Code or render video for an hour.

Three written rules stand in the way, so this record changes them: `campaigns.md` ("a campaign never affects publishing"), PLAN §8 ("anything that lets a campaign change what is published"; "AI features inside Cloudy"), and PLAN §8's "roles beyond owner and user".

## Decision

### 1. Who gets the section

1. **Users → a new Access tab** lists every user with one switch: **Campaign tools**. The owner always has it. An invited user has it only after the owner turns it on.
2. It is **a switch, not a role**: it shows one section. Everything else stays as ADR 0009 has it: each user works only in their own workspace, with their own channels, campaigns and runs. The owner never sees another user's campaigns or runs.
3. **Without the switch**, the Campaigns item is not in the menu and every campaign-details, switch and run endpoint answers **404**, as owner-only routes do. The plain campaign label (Compose → Launch → Campaign) stays for everyone, as today.
4. **Turning the switch off** hides the section at once. That user's runner gets no more work. Their posts, labels and details are kept, and come back if the switch is turned on again.

### 2. Campaign details live in Cloudy

Each campaign gets a page, **Campaigns → the campaign**, where the user enters and edits:

| Group | Fields |
|---|---|
| Status | **Active** (yes/no) |
| Marketplace | Marketplace name, campaign link (https), gate (none, approved before posting, link submitted after posting), submission deadline in minutes, end date |
| Platforms | For each platform: **Cloudy posts it**, **I post it by hand**, or not posted. "Cloudy posts it" exists only for Instagram and YouTube |
| Channels | For each platform Cloudy posts, which connected channel(s). Picked from the Channels page, so a newly connected account (Tim Chao's own Instagram, later) can be chosen at once |
| Post rules | Title (most characters, style), caption (parts, most characters, emoji, style), required lines, mentions, words and hashtags, hashtag count, disclosure, banned and caution words, Instagram place, audio, link in bio, the by-hand list, notes |
| PC | The campaign's folder on the PC (e.g. `clips/tim chao`), and for a new campaign its brief (text and links) |

- These are the `post` block of `campaign.profile.json`, moved into Cloudy, plus Active, channels and the folder. **Cloudy becomes the source of truth for them.** The runner (§4) writes them into the PC files before every run, so the clipping skill keeps reading files.
- The **look and edit rules** (design, durations, framing) stay in the PC files: only the clipping skill uses them.
- Cloudy checks the values it stores (lengths, https links, known platforms and channels in the user's own workspace) but never judges a post against them: the PC's check and Cloudy's own post checks do that.
- **The engine still never reads any of it.**

### 3. The Active switch

The owner's choice (2026-11-25): **Active = No stops new work, never posts already scheduled.**

1. **Off ("Stopped"):** the PC's hand-off refuses to hand off the campaign's clips, and no new run starts for it (step 3). Posts already scheduled in Cloudy **still go out** at their times; to stop one, the user unschedules it on its delivery as today.
2. **On:** hand-offs and runs are allowed again.
3. Cloudy itself publishes exactly as before: the switch is read by the PC's programs and by runs, never by the engine or by Compose. So `campaigns.md`'s rule that a campaign never changes what is published or when **still holds unchanged**.
4. The alternative, unscheduling the campaign's posts when it is switched off, was offered and not chosen. It can be added later as a separate button without changing this switch.

### 4. Runs: Cloudy holds the request, the PC does the work

1. **A run** is a request the user makes on a campaign's page. Cloudy only stores it and shows its progress. Three kinds:

   | Run | What the PC does |
   |---|---|
   | **Set up** | A new campaign: makes its PC folder, `campaign.md` and profile from the brief (the clipping skill's step 1), and sends the open questions back to the campaign's page |
   | **Clip** | Takes a source and runs the clipping skill's whole batch (steps 2 to 8). If the campaign is Active and nothing is open, it then hands the batch off as a Post run does |
   | **Post** | Hands off a finished batch: checks it against the rules, plans the times, uploads the drafts and schedules them (`cloudy-push`) |

2. **The runner** is a small program on the PC (`cloudyy/runner/`, never deployed). Windows starts it when the user signs in. Every 30 seconds it makes one HTTPS request ("anything for me?") with an API key. It takes **one run at a time**, starts Claude Code without a window (`claude -p`) in the campaign's folder with the **fixed prompt for that kind of run**, sends progress lines and the result back, and stops the run when the user presses **Cancel** in Cloudy.
3. **Cloudy never sends a prompt.** A run carries only its kind, its campaign and checked values: a source file the runner itself listed from the campaign's `source/` folder, or an https link (YouTube or Google Drive) that the PC downloads first *(owner, 2026-11-25: both)*. A brief is written into the campaign folder as a file and read as data, never as instructions.
4. **Claude Code runs with a fixed list of allowed tools**, set in the clips folder's `.claude/settings.json`, never with permission checks switched off.
5. **Nothing posts twice.** Posting still goes only through the API key and `clientRef` (ADR 0011), so a run repeated after a crash returns the posts it already made.
6. **Each user's runs reach only a runner holding that user's own key.** The owner's PC never runs an invited user's work; an approved user runs their own runner on their own PC.
7. **The campaign page shows when the runner was last seen.** A run made while the PC is off waits, marked "waiting for your PC"; scheduled posts never need the PC.
8. **A new key scope, `runner`:** read campaign details, take runs and report on them, nothing else. The runner's key also carries `read`, `media`, `drafts` and `schedule` for Post runs.
9. **Cost:** each run uses Claude Code on the user's own Claude plan. A 20-clip batch is a long session.

### 3b. Clips left and the next-batch reminder (added 2026-11-25)

The owner asked: count the unposted videos, and when the count hits 3, notify them to make the next batch.

1. **The count lives in Cloudy, not on the PC.** The hand-off uploads every clip of a batch and makes its posts at once (drafts, then armed), so Cloudy holds the whole queue, and Cloudy is what publishes. It counts each campaign's clips that have not gone out yet; it is right with the PC switched off. A clip on Instagram and YouTube counts once. Shown on the Campaigns page and by `cloudy-push campaigns` and `status`.
2. **The reminder** is a notification in Cloudy's bell, once, when the count falls to the campaign's level (3 by default, set per campaign, 0 for none), then armed again by the next batch. Only for Active campaigns with saved details. Cloudy has no e-mail or phone push; the bell is where its alerts are.
3. It runs in the cron publisher before the engine (locally: once a minute in the server process), outside `engine/`, and only reads pieces and deliveries: a campaign still never changes what is published or when.
4. **Posting times:** the owner chose three times a day in IST for every platform (00:30 for the UK evening, 05:30 for the US East evening, 09:00 for the US West evening). They live in the PC's `posting-rules.json` as `slots`, with the UK and US clocks shown next to each planned time. A clip's Instagram and YouTube posts share a slot; a whole batch is planned up to 21 days ahead so nothing waits as an unarmed draft.
5. **Three a day per campaign, not per account** (owner, 2026-11-26). Each campaign gets all three slots on each of its channels. Campaigns that share an account post **10 minutes apart** in the same slot (00:30, 00:40), never in the same minute (`accountGapMinutes`, within `slotSpreadMinutes` of the slot). No slot is ever skipped for a submission deadline: submissions are to be automated.

### 3c. Keys may set campaigns up (added 2026-11-26)

The owner asked for campaigns to be set up from a campaign link by Claude on the PC, without the browser.

1. **A new key scope, `campaigns`:** save a campaign's details and set its Active switch, through the same endpoints and checks as the browser, for a user with Campaign tools (404 otherwise). Making a campaign stays `drafts`; removing one stays browser-only.
2. **`cloudy-push campaign <folder> [--save]`** turns the campaign's PC profile (`campaign.profile.json`, `post` block) into its details: shows them, and with `--save` makes the campaign if needed, saves them and sets the switch (`post.active`). Channels are named in the profile as `@handle` or `<name>-<platform>`; anything doubtful stops it with a message.
3. So a new campaign is: the user gives Claude the link; the clipping skill writes the profile from the brief (asking what the brief leaves open); cloudy-push saves it into Cloudy after the user's yes. Later the runs (§4) start the same from the Campaigns page.
4. Migration 0010 widens the check on `api_key.scopes`.

### 5. Data (migration 0009, built)

- `user_status.campaign_tools_at`: since when the owner lets the user use the section (NULL: not allowed). No new table: `user_status` already holds per-user switches of the install.
- `campaign.active` (default on), `campaign.active_changed_at`, `campaign.details` (one JSON object, checked by the app against `campaignDetailsSchema` in `packages/shared/src/api/campaign-details.ts`) and `campaign.details_updated_at`.
- `campaign.reminder_armed_at` (§3b): set while more clips are left than the reminder level; cleared when the reminder fires.
- **The channels are ids inside `details`**, not a table: channels are only ever soft-deleted, so a foreign key would add nothing. Saving checks each id against the user's own workspace (connected, on a platform set to "Cloudy posts it", one per platform when asked); reading shows a channel removed since as removed.
- The campaign link lives in `details.submitUrl`. The parked migration 0007 (ADR 0010) adds its own `campaign.submit_url`; the two do not clash.
- Runs (step 3) will need their own table and a `runner` key scope, in their own migration (0011 or later).
- Migration 0010 (folder 20): the `campaigns` key scope (§3c).
- 0009 is taken here because this was written first. The Content Rewards plan v2 had named 0009 and folder 18 for itself; it is not built, so it takes the next free numbers.

## Consequences

- `campaigns.md`: a section on details, channels, the Active switch and Campaign tools is added. Its rule that a campaign never changes what is published or when is unchanged (§3).
- PLAN §8: "AI features inside Cloudy" stays out. Cloudy stores requests and shows results; the AI and the video work run on the user's PC. The Access switch is noted as a section switch, not a role.
- **Built on folders 1-9, 11-15 and 17**, which are on GitHub (owner, 2026-11-25). It does not need folder 16 and shares no file with it.
- Runs need the PC on and the runner running. Publishing does not.
- **Not built here:** TikTok and X posting; Content Rewards submission and the demographics approval (the owner's own process, 2026-11-25); holding posts for a marketplace's approval.

## Alternatives considered

- **Claude Code desktop scheduled tasks checking Cloudy:** they run only while the app is open, start late, and spend tokens on every check. Rejected.
- **Running Claude in the cloud:** it cannot reach the clip files on the PC or render video. Rejected.
- **Cloudy calling the PC directly:** needs a port open at home. Rejected.
- **Keeping details only in the PC files:** no dashboard, no switch from the phone. Rejected by the request.
- **Active off unschedules the campaign's posts:** stops an ended campaign's queue at once, but makes the switch change what is published. Offered; the owner chose the simpler switch (§3).

## Build order

1. **Folder 18 (Cloudy), built 2026-11-25:** the Access tab, the Campaigns page (details, channels, Active switch), migration 0009. Useful on its own.
2. **The PC hand-off, built 2026-11-25** (upload folder 19, needs 18): the clipping skill writes `posts.json`; `uploader/` (cloudy-push) checks a batch against the rules it reads from Cloudy, plans the times, uploads, makes drafts and arms them after the user's yes. It refuses a switched-off campaign or one with open questions (upload plan parts B and C).
   Added the same day, inside folders 18 and 19 (neither was on GitHub yet): the clips-left count and the next-batch reminder (§3b), and the IST posting slots.
3. **Folder 20, built 2026-11-26:** the `campaigns` key scope and `cloudy-push campaign` (§3c), three posts a day per campaign with 10 minutes between campaigns on one account (§3b.5), and the "make the next batch" label only on campaigns whose details were saved.
4. **Folder 21 (Cloudy) and the runner:** runs, the `runner` scope, Start and Cancel buttons, progress (`docs/runs-plan.md`).
5. **Trial:** one Social Media Justice or Tim Chao batch on the Gigaholics channels.
