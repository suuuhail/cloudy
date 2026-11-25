# Cloudy: automated uploads from the clip projects

*Proposal, 2026-11-20. **Part A is built** (2026-11-20: [ADR 0011](adr/0011-api-keys.md), migration 0008, upload folder 15, which needs folder 14 first). **Parts B and C are built** (2026-11-25, upload folder 19: `uploader/` with cloudy-push, `posts.json`, the `/cloudy-post` skill; the rules are read from Cloudy's Campaigns page, ADR 0012). Parts D and E are not. The owner makes the remaining choices in §11 before they are built.*
*2026-11-25, later: the owner set the posting times: three a day in IST for every platform (00:30 for the UK evening, 05:30 for the US East evening, 09:00 for the US West evening), as `slots` in `posting-rules.json`, with no attended-window limit. Cloudy now counts each campaign's clips left to post and notifies the owner when it falls to 3, to make the next batch (ADR 0012 §3b). §4 below still shows the first draft's windows.*
*2026-11-25: the posting rules of each campaign (`campaign.profile.json` → `post`) now live in Cloudy's Campaigns section ([ADR 0012](adr/0012-campaigns-section-and-pc-runs.md), upload folder 18). Parts B and C read them from there with an API key, and part D becomes runs started from the Campaigns page (ADR 0012 §4).*
*Inputs: `docs/PLAN.md`, `docs/spec/engine.md`, the platform specs, Cloudy's current API (`app/apps/server/src/api/routes/`), the clip projects in `C:\Users\user\Downloads\clips\`, and how the Claude Code desktop app runs scheduled tasks.*

---

## 0. The short version

**Why this is efficient: Cloudy keeps the clock, and Claude Code hands off whole batches.** Cloudy already publishes on time and keeps its guarantees: each post goes out once, on time, with a warning before it is due. It posts through the Dallas proxy, and it works with your PC switched off. So Claude Code never has to be awake when a post is due. Once per batch, hours or days ahead, it does only the work that needs judgement:

1. read the batch (`output/posts.json`, made from `POSTS.md`);
2. check it against the campaign's rules;
3. give every post a time (a fixed program uses your posting rules and what is already booked in Cloudy);
4. show you one table, and after you say yes,
5. upload each file once and create the scheduled posts in Cloudy (a fixed program does this, so the video files never pass through Claude);
6. after the posts go live, collect their links and handle the Content Rewards steps.

**What has to be built** (rough sizes, one person working with AI agents):

| # | Piece | Where | Size |
|---|---|---|---|
| A | API keys and a guard against duplicate posts (the "write API" you asked for on 2026-11-12) | Cloudy: ADR 0011, the next upload folder | 1–2 days, plus your review |
| B | `cloudy-push`, the uploader and time planner | Your PC: `cloudyy/uploader/`, never deployed | about 1 day |
| C | The `posts.json` batch file, the `/cloudy-post` skill, and a last step added to the clipping skill | Your PC | about half a day |
| D | Two scheduled tasks in the desktop app | Your PC | an hour, then a week of trial |

**What each batch costs you afterwards:** one message ("post thecube") and one yes. A campaign that needs Content Rewards approval before posting also needs one "arm 03" for each approved clip.

---

## 1. Why the clock stays in Cloudy

One obvious design is a Claude Code task that wakes at each posting time and uploads the clip. It is worse on every count:

| | Claude Code posts at the due time | Cloudy holds the schedule (this plan) |
|---|---|---|
| PC and app | Must be on and open. Houston's evening (19:00–22:00 CST) is 06:30–09:30 on your PC (IST) | Can be off once the batch is handed off |
| On time | Recurring desktop tasks start several minutes late, and a task that falls due while the app is closed runs at the next launch, however late that is | The engine commits at `due_at`. YouTube videos are uploaded about 30 min ahead with `publishAt`, so they go live even if Hostinger is down. Instagram Reel containers are prepared 20 min ahead |
| Exactly once | Nothing on the PC stops a retry from posting twice | An attempt row is saved before every request, and an unclear result is checked, never re-sent (engine.md) |
| Warning before it's due | None | Warnings at T−24 h and T−1 h, and a gate at T−30 min |
| After an outage | The post goes out late, at the next launch | Nothing is published more than 60 min after `due_at` unless a person chooses to (I11) |
| Where posts come from | Your PC in India | The Dallas proxy (ADR 0008) |
| Cost | One Claude session per post | One short session per batch |

---

## 2. The pipeline

```
 clip project  C:\Users\user\Downloads\clips\<campaign>
 ┌──────────────────────────────────────────────────┐
 │ render (exists)   →  output/NN.mp4 + POSTS.md    │
 │ package           →  output/posts.json           │  last step of the clipping skill
 └────────────────────────┬─────────────────────────┘
                          │  /cloudy-post   (or the daily hand-off task)
 ┌────────────────────────▼─────────────────────────┐
 │ check  →  plan times  →  YOU APPROVE (one table) │  Claude + cloudy-push
 │ stage: upload each file once, create drafts      │  cloudy-push (no AI)
 │ arm:   drafts get their times                    │
 └────────────────────────┬─────────────────────────┘
                          │  HTTPS with an API key
 ┌────────────────────────▼─────────────────────────┐
 │ Cloudy  (cloudy.vernatix.com)                    │
 │ warn T−24h / T−1h, gate T−30m, prepare, commit   │  engine on cron; your PC may be off
 │ → YouTube / Instagram through the Dallas proxy   │
 └────────────────────────┬─────────────────────────┘
                          │
 ┌────────────────────────▼─────────────────────────┐
 │ follow-up: links into the ledger, Content        │  scheduled task, and you
 │ Rewards steps, daily report                      │
 └──────────────────────────────────────────────────┘
```

| Step | Done by | AI tokens |
|---|---|---|
| Package (`posts.json`) | The clipping skill, at the end of a batch. For batches already made, Claude converts `POSTS.md` once | Few, once per batch |
| Check | `cloudy-push check` (fixed rules), plus Claude for what a rule can't judge | Few |
| Plan times | `cloudy-push plan` (a fixed program) | None |
| Approve | You | — |
| Stage and arm | `cloudy-push stage` and `arm` | None |
| Publish | Cloudy | None |
| Follow-up | `cloudy-push status` and a scheduled task | Few |

---

## 3. The batch file: `output/posts.json`

`POSTS.md` stays as the sheet you read. Its layout changes from campaign to campaign (theCUBE has a code block per platform; Social Media Justice has Title and caption lines), so a program can't read it reliably. Each batch therefore gets a twin that a program can read:

```json
{
  "version": 1,
  "campaign": {
    "name": "theCUBE SC26",
    "gate": "approve-before-post",
    "submitWithinMinutes": null,
    "endsOn": null
  },
  "channels": ["yt-main", "ig-main"],
  "clips": [
    {
      "id": "01",
      "file": "01.mp4",
      "youtube": {
        "title": "HPC built these fabrics. AI made them massive.",
        "description": "Supercomputers ran on InfiniBand long before AI showed up. …\n\n@nysewired @theCUBE\n#SC26 #AI #AIInfrastructure",
        "tags": [],
        "privacy": "public",
        "madeForKids": false
      },
      "instagram": {
        "caption": "HPC built these fabrics. AI made them massive.\n\n…",
        "shareToFeed": true,
        "place": "houston"
      }
    }
  ]
}
```

- `campaign.name` becomes the post's Cloudy campaign label (created if it doesn't exist yet), so your AI can later tell which campaign each post belonged to.
- `gate` is one of:
  - `none`;
  - `approve-before-post`: Content Rewards approves the clip and caption before you post (theCUBE);
  - `submit-after-post`, with `submitWithinMinutes`: the live link has to be submitted within that many minutes (Social Media Justice: 30).
- `channels` and `place` are short names defined in `posting-rules.json` (§4), not Cloudy ids. A batch file then never needs editing when a channel is reconnected.
- Platforms Cloudy can't post to (TikTok, X) are left out of the file. `/cloudy-post` lists them under "post by hand".
- `cloudy-push` adds each file's SHA-256 and length when it checks the batch.

**Who writes it.** For new batches, a final step added to the clipping skill writes `posts.json` next to `POSTS.md`, from the same data. For the batches already rendered (theCUBE 15, Social Media Justice 10, Perplexity 20, Aston 20), Claude converts each `POSTS.md` once and you check the result.

---

## 4. Posting times: `posting-rules.json` and the time planner

One file covers every campaign: `C:\Users\user\Downloads\clips\_cloudy\posting-rules.json`.

```json
{
  "timezone": "America/Chicago",
  "horizonDays": 7,
  "earliestLeadMinutes": 120,
  "staggerSameClipMinutes": 60,
  "attendedWindows": ["07:00-12:30", "19:30-23:00"],
  "places": { "houston": { "id": "115963528414384", "name": "Houston, Texas" } },
  "channels": {
    "yt-main": { "platform": "youtube",   "match": "<channel name in Cloudy>",
                 "maxPerDay": 3, "minGapMinutes": 180,
                 "windows": ["07:00-09:00", "12:00-13:00", "19:30-22:30"] },
    "ig-main": { "platform": "instagram", "match": "<account name in Cloudy>",
                 "maxPerDay": 2, "minGapMinutes": 240,
                 "windows": ["12:00-13:00", "19:30-22:30"] }
  }
}
```

The numbers only show the shape of the file. You choose the windows, daily limits and gaps.

How `cloudy-push plan` picks times. It is a fixed program, so the same input always gives the same plan:

1. **It reads what is already booked from Cloudy** (`GET /api/deliveries` for the next `horizonDays`), not from local files. Posts you made by hand in Cloudy are taken into account.
2. It fills each channel's windows in order, within `maxPerDay` and `minGapMinutes`.
3. **On each channel it alternates between campaigns**, so a channel doesn't post five clips from one campaign in a row.
4. It keeps the same clip's YouTube and Instagram posts at least `staggerSameClipMinutes` apart (0 posts them at the same time).
5. It never plans a post:
   - earlier than now plus `earliestLeadMinutes` (YouTube's upload starts 30 min before the due time, and the T−30 min gate needs time to warn you);
   - after the campaign's `endsOn`;
   - beyond `horizonDays`. Media waits on the hosting disk until it is posted, so anything later waits for a later run.
6. `submit-after-post` campaigns only get times inside `attendedWindows`: the hours when someone (you, or later the Content Rewards automation) can submit before the deadline (§7).
7. `approve-before-post` clips get no time until you arm them.

Times are planned in Houston time, and Cloudy stores them in UTC. Your PC's time zone doesn't matter, and the US clock change on 14 March 2027 is handled.

---

## 5. Cloudy: API keys and the guard against duplicate posts (part A)

*Built 2026-11-20 as described here, with these details settled in [ADR 0011](adr/0011-api-keys.md): at most 10 open keys per user; expiry never, 30, 90 or 365 days; a key without `schedule` may edit a post only while it is still a draft; a key never resolves, resumes or skips a delivery; migration 0008 (not 0007).*

Today every API call needs a signed-in browser. Nothing on GitHub accepts a key. ADR 0010's helper keys exist only in the parked `upload/content rewards (temp)` folder.

**API keys**

- They are made on a new **Settings → API keys** page, each with a name, its scopes and an optional expiry date. A key is shown once, stored hashed and can be revoked; the page shows when it was last used.
- A key belongs to one user and reaches **only that user's workspace** (ADR 0009).
- A program sends it as `Authorization: Bearer …`. A request that carries both a key and a session cookie is refused.
- Scopes:

  | Scope | Allows |
  |---|---|
  | `read` | Channels, campaigns, deliveries (state, due time, link) and media details |
  | `media` | Uploading and deleting media |
  | `drafts` | Creating and editing posts as drafts, setting campaign labels, creating campaigns |
  | `schedule` | Giving a post a time, moving it and cancelling it |

- A key is never accepted for: signing in or up, the Users page, platform apps, connecting or removing channels, or the API keys page itself (a key can't make keys).
- Every write goes through the same routes and engine functions as the web app; there is no second way to publish. Posts made with a key are marked `source: api` (this value already exists).

**The guard against duplicate posts (`clientRef`)**

- `POST /api/pieces` takes an optional `clientRef`, unique within a workspace, for example `thecube-sc26/01/yt-main`.
- A second request with the same `clientRef` gets back the post that already exists; no new one is made. If the uploader times out and runs again, or you hand off the same batch twice, nothing is posted twice.
- The `clientRef` lives in its own table, written by the route in the same transaction and kept outside `engine/` (as campaign labels are). If two requests race, a unique index decides which one wins.

**Two small extras**

- Accept `text` without the editor's `doc` and build the `doc` on the server, so programs don't depend on the editor's JSON format.
- Limit writes per key (for example 60 a minute), so a program stuck in a loop can't flood the database.

**Build rules** (these come from how the upload folders work):

- Build on a copy rebuilt from what is on GitHub, not on the local tree. The local tree still holds the parked Content Rewards code: helper keys, migration 0007 and ADR 0010. The key table may follow ADR 0010's design (hashed, shown once) but must not import its code. Choose a migration number that can't clash with the parked 0007.
- Docs to update:
  - ADR 0011;
  - PLAN §8 ("your own AI reads Cloudy through the read-only key" becomes scoped keys) and the Phase 4 line;
  - the API section of the first-run spec (§8).
- Tests:
  - wrong, revoked and expired keys are refused;
  - each scope is refused wherever it doesn't apply;
  - another workspace's ids answer "not found";
  - two simultaneous creates with one `clientRef` make one post;
  - the workspace check and the isolation suites stay green.
- Part A doesn't change engine code. You still review it before it ships, as with everything that touches publishing.

---

## 6. The PC side (parts B and C)

### `cloudy-push`

A small Node 22 program in `cloudyy/uploader/`. It is never deployed; the root build ignores it. It uses Cloudy's own request and response definitions from `app/packages/shared`, so it can't drift away from the API.

| Command | What it does |
|---|---|
| `cloudy-push login` | You paste the key **in your own terminal**, and Windows Credential Manager keeps it. Claude never sees the key, and it is never written into a clip folder, a log or a prompt |
| `cloudy-push check <campaign>` | Checks that:<br>• the files exist, are vertical, last at most 3 min and are at most 256 MB;<br>• the text fits the limits: YouTube title 1–100 characters with no `<` or `>`, description at most 5,000 bytes, Instagram caption at most 2,200 characters;<br>• the `campaign.profile.json` rules hold: banned words, required hashtags, hashtag count, no links in the post;<br>• the channels exist and are connected |
| `cloudy-push plan <campaign>` | Runs the time planner (§4) and prints the table |
| `cloudy-push stage <campaign>` | Uploads each file once, then creates one draft per clip per channel, each with its `clientRef`. Cloudy runs its own checks on every draft |
| `cloudy-push arm <campaign> [clip…]` | Gives the drafts their planned times |
| `cloudy-push status [campaign]` | Reads back each post's state and live link |
| `cloudy-push cancel <campaign> <clip>` | Cancels a post before it goes out |

- **One post per clip per channel.** Each channel gets its own time, and a problem on one channel doesn't hold up the others.
- **Each file is sent once** and reused for every channel. (Cloudy also stores files by their hash, so uploading one again doesn't add a copy.)
- **One upload at a time**, one request per file. Cloudy handles Shorts only, and the hosting test took 36 s for 64 MB.
- **Running a command again is always safe.** The ledger and `clientRef` pick up where the last run stopped.
- It writes `output/cloudy-ledger.json` in the clip project, with the post id, time, state and live link for each clip and channel. Cloudy stays the source of truth; the ledger is a local copy for Claude and for you.

### The `/cloudy-post` skill

It is a user-level skill (`C:\Users\user\.claude\skills\cloudy-post\`), so every clip project shares one copy. Run it in a clip project when a batch is finished. It:

1. creates or refreshes `posts.json` from `POSTS.md` if needed;
2. runs `cloudy-push check`; Claude then reads anything the rules can't judge, such as a hook that promises money in a legal-claims campaign;
3. runs `cloudy-push plan` and shows you the table;
4. after your yes, runs `stage` and then `arm`. Campaigns that need approval first stop at drafts and get a submission pack instead: the file and caption for each clip, ready to paste into Content Rewards;
5. ends with a short summary: what goes out when, what is only a draft, and what you must post by hand (TikTok, X).

---

## 7. After posting: links, Content Rewards and the daily report

**The time-zone problem.** Your PC runs on India time, and your audience is in Houston, 11½ hours behind (10½ hours from 14 March 2027). Houston's evening falls in your early morning.

| Houston (CST) | Your PC (IST) |
|---|---|
| 07:00–12:30 | 18:30–24:00 |
| 19:30–23:00 | 07:00–10:30, the next day |

In these two bands US viewers are awake, and you probably are too, so they are the `attendedWindows` placeholder in §4. Change them to your real hours.

| Campaign gate | What happens |
|---|---|
| `none` | Nothing more; the links land in the ledger |
| `approve-before-post` (theCUBE) | The posts wait as drafts in Cloudy while you submit the pack in Content Rewards. When a clip is approved, tell Claude "arm thecube 03" (or schedule it in Cloudy), and it takes the next free time |
| `submit-after-post` (Social Media Justice, 30 min) | Its posts only get times inside the attended windows. The follow-up task lists each post as it goes live, with its link, so it can be submitted in time. Later the Content Rewards automation (on hold since 2026-11-19) takes this over, and the attended-window rule can be loosened |

Cloudy only shows notifications inside the app; email alerts are not built. The alarm for a 30-minute deadline therefore has to come from the follow-up task on the PC.

---

## 8. Claude Code desktop: two scheduled tasks

How the desktop app runs scheduled tasks (as of 2026-11-20):

- they run while the app is open;
- a task that falls due while the app is closed runs at the next launch;
- recurring tasks start a few minutes late;
- times are in the PC's local time (IST);
- each run starts fresh, with no memory of earlier runs.

None of this affects posting times, because these tasks never post. They only hand batches off and follow up:

| Task | When (IST) | What it does |
|---|---|---|
| `cloudy-handoff` | Daily at 09:00 (`0 9 * * *`) | Runs `check` and `plan` for every campaign with clips not yet handed off.<br>• In "ask" mode it leaves you the table.<br>• In "auto" mode (only for `gate: none` campaigns, and only after you turn it on) it also stages and arms them.<br>It ends with the report: yesterday's posts and their links, the next 24 h, and anything blocked, missed or needing review |
| `cloudy-followup` | Every 10 min in the attended windows (`*/10 7-10,18-23 * * *`) | Runs `cloudy-push status --since 40m` and copies new links into the ledgers. For `submit-after-post` campaigns it says "submit these now" and gives the links. It also flags anything blocked or needing review |

Both tasks run in `C:\Users\user\Downloads\clips`, so a single run sees every campaign. A late or skipped run never makes a post late, because the posts are already in Cloudy.

Cloud routines (`/schedule`) are not used for uploads: they run on Anthropic's servers and can't read the clip folders. Later they could run the follow-up while your PC is off, but they would need a `read` key stored in the cloud.

---

## 9. What a batch costs

Example: 15 clips, each going to one YouTube channel and one Instagram account (30 posts).

| | Cost |
|---|---|
| Your time | One message and one yes; plus one "arm" per approved clip in approve-first campaigns |
| Claude | One short session. The video files never pass through Claude |
| PC | A few minutes of uploading (the current clips are 9–108 MB each), then it can sleep |
| If something breaks halfway | Run it again. `clientRef` and the engine make sure nothing is posted twice |

---

## 10. Build order

| Phase | What | Done when |
|---|---|---|
| A | API keys and `clientRef` in Cloudy (§5), ADR 0011, the next upload folder | A `read` key lists your channels; two identical creates make one post; the isolation tests are green |
| B | `cloudy-push` and the time planner, tried against your local Cloudy with a Sandbox channel | A 15-clip Sandbox batch is staged, armed and published; run twice, there are still 15 posts |
| C | The `posts.json` step in the clipping skill, `/cloudy-post`, and converting the batches already made | The theCUBE and Social Media Justice batches pass `check` |
| D | The two scheduled tasks, in "ask" mode | A week of real posts with nothing missed or doubled |
| E (later) | "Auto" mode for `gate: none`; the Content Rewards automation; a small MCP server on the same keys, so any Claude chat can use Cloudy | — |

**A stopgap, if a campaign can't wait for A–C.** Claude can already fill in Cloudy's Compose page in your Chrome (Claude in Chrome), with no new code. It works, but it is slow (minutes per post) and uses many more tokens, so keep it for an urgent batch.

---

## 11. Your decisions before building

1. **What the key may do.**
   - (a) `read`, `media`, `drafts` and `schedule`, with `/cloudy-post` always asking before it arms anything until you turn on auto. *Recommended.*
   - (b) Drafts only: you press Schedule in Cloudy yourself.
2. **Posting rules:** your channels, windows, daily limits and gaps for `posting-rules.json`.
3. **Which channels each campaign posts to**, and whether TikTok and X stay manual. Cloudy has no TikTok or X connector; they are in PLAN Phase 6.
4. **The attended windows** for campaigns with a 30-minute Content Rewards deadline.
5. **Which upload folders are on GitHub** (is 13 there?), so part A is built on the right base.

---

## 12. Risks

| Risk | What prevents it |
|---|---|
| A post goes out twice after a timeout or a second run | `clientRef` allows one post per clip per channel, enforced by a unique index; the engine's attempt ledger does the rest |
| The key leaks | It is scoped, hashed and revocable, and never kept in clip folders, logs or chat. It can't touch users, platform apps, channels or keys |
| A banned word or a broken caption | `check` compares the text with `campaign.profile.json`; Cloudy then checks every draft itself (a blocking problem stops it with a 422) |
| The same clip posted on two accounts of one platform, when a campaign bans reposts | `check` warns when the campaign profile bans reposts |
| The PC is off at hand-off time | Nothing is late: the next run catches up, and posts already handed off are unaffected |
| A 30-minute submission is missed | The attended windows and the follow-up task; later, the automation |
| Disclosure settings (paid partnership, AI content) | Cloudy's post settings don't have them today, so set them by hand where a campaign requires them. Before adding them, check what the YouTube and Meta API docs allow |
| The hosting disk fills with media waiting to be posted | The 7-day horizon; Cloudy shows how much storage is used |
