# cloudy-push

Hands a finished clip batch to Cloudy from the PC: checks it, plans the posting times, uploads each video once, makes the drafts and gives them their times. Cloudy then publishes on time with the PC switched off. Design: `docs/upload-automation-plan.md` §6 and [ADR 0012](../docs/adr/0012-campaigns-section-and-pc-runs.md).

**It is never deployed.** The Hostinger build ignores this folder. It has no dependencies of its own: it runs with the tools of `app/` (run `npm install` in `app/` once) and uses Cloudy's own request and response definitions from `app/packages/shared`, so it cannot drift from the API.

## Setup (once)

1. In Cloudy: **Settings → API keys → Make a key** with **Read, Media, Drafts, Schedule and Campaigns**. Your user needs **Campaign tools** (always on for the owner).
2. In **your own terminal** (never paste the key into a chat):

   ```
   uploader\cloudy-push.cmd login
   ```

   Paste the key when asked; it is not shown. It is kept encrypted for your Windows account (`%APPDATA%\cloudy-push\key.bin`, Windows DPAPI). `--base` sets another Cloudy address; `--clips` another clips folder (default `Downloads\clips`).
3. Check `<clips folder>\_cloudy\posting-rules.json` (a copy of `posting-rules.example.json`): your posting windows, daily limits and gaps.
4. Fill in each campaign on Cloudy's **Campaigns** page: platforms, channels, rules. `cloudy-push` reads them from there.

## Use

| Command | What it does |
|---|---|
| `campaigns` | The campaigns in Cloudy: Active or not, clips left, channels, open questions |
| `campaign <folder> [--save]` | Sets a campaign up in Cloudy from its PC profile (`<folder>/campaign.profile.json`): shows the details it would save; with `--save` makes the campaign if needed, saves them and sets Active (`post.active`). Needs a key with Read, Drafts and **Campaigns**. Once a campaign's details are saved, you edit them on its Cloudy page and they win: `--save` then changes nothing unless you add `--overwrite` |
| `rules <folder or name>` | The campaign's rules as Cloudy has them now (JSON): what titles and captions follow, read before writing them |
| `check <batch>` | The fixed checks: the campaign is Active with nothing open; each video exists, is vertical and short enough; titles and captions follow the campaign's rules (required lines, mentions, words and hashtags, hashtag count, emoji, banned words, no links) and the platform limits |
| `plan <batch> [--replan]` | Picks a time for each clip on each channel and prints the table, in the audience's time and your PC's. Counts what Cloudy already has booked on those channels, from every campaign. Saves the plan; nothing is sent yet |
| `stage <batch>` | Uploads each video once and makes one draft per clip per channel, each with its own `clientRef`, so nothing is ever made twice |
| `arm <batch> [clip …]` | Gives the drafts their planned times. Campaigns that approve clips first only arm the clips you name |
| `status <batch>` | Each post's state, time and live link (and the submission deadline for "link submitted after posting" campaigns, and its Content Rewards submission once Cloudy has one) |
| `cancel <batch> <clip> [--channel @handle]` | Cancels a post before it goes out |
| `logout` | Forgets the stored key |
| `cr-session [--send] [--forget]` | Content Rewards sign-in for the automatic submissions (below) |
| `cr-map <campaign> [post link …] [--show] [--images]` | Reads Content Rewards' pages for the site map (below). Never submits |

`<batch>` is a `posts.json`, or a folder with one under it. Every command can be run again: the batch's `cloudy-ledger.json` and the `clientRef`s pick up where the last run stopped. A campaign switched off in Cloudy (Active = No) is refused by `check`, `plan`, `stage` and `arm`; posts already scheduled still go out.

### posts.json

One per batch, next to its videos and POSTS.md. The clipping skill writes it.

```json
{
  "version": 1,
  "campaign": "Social Media Justice",
  "clips": [
    { "id": "c01", "file": "c01_addictive_on_purpose.mp4", "title": "It's addictive on purpose…", "caption": "…" }
  ]
}
```

`campaign` is the campaign's name in Cloudy. `title` is the YouTube title; `caption` is the post text (the Instagram caption and the YouTube description). Instagram and Facebook get the title, an empty line, then the caption. `skip: true` leaves a clip out. `batch` (optional) names the batch in each post's `clientRef`; by default it is the folder's name.

### posting-rules.json

One for every campaign, in `<clips folder>\_cloudy\`. Times are in `timezone` (IST, `Asia/Kolkata`); `timezoneLabel` names it in the tables and `showZones` adds the audiences' clocks (UK, US East, US West) next to each planned time. `platforms` gives each platform's posts a day, minimum gap and its times: `slots` are exact posting times (`"00:30"`, on the 5-minute grid) and `windows` are ranges (`"HH:MM-HH:MM"`: a post may start from the first time and before the second); either or both. `channels` may override them for one channel, by `@handle`. `attendedWindows` (empty: no limit) are the hours when someone can submit a live link: if set, campaigns whose link is submitted after posting only get times inside them. `earliestLeadMinutes` keeps every post at least that far ahead; `staggerSameClipMinutes` keeps a clip's YouTube post that long after its Instagram post (0: the same slot). `horizonDays` is how far ahead a batch is planned. `youtube` sets privacy and made-for-kids for every upload. A `_note` key is ignored.

The times in use: **00:05, 05:30 and 23:30 IST** on Instagram and YouTube, 21 days ahead (owner rule, 2026-11-30, US-focused: 00:05 is the day's first post, 05:30 the second for the US East and Central evening, 23:30 stays the third; 09:00 was dropped; it stands unless the owner says otherwise for a batch). `minGapMinutes` is 30, because 23:30 and the next day's 00:05 are 35 minutes apart. A Facebook Page (a campaign with Facebook set to "Cloudy posts it", ADR 0015) posts at Instagram's times unless `platforms.facebook` gives it its own. A clip longer than 90 seconds (or shorter than 3, or smaller than 540 × 960) is not posted to Facebook; `check` and `plan` say so, and its other channels still get it. `maxPerDay` is **per campaign** (owner, 2026-11-26): each campaign gets all three slots on each of its channels. Campaigns that share an account post `accountGapMinutes` (10) apart in the same slot, up to `slotSpreadMinutes` (30) after its time; `minGapMinutes` keeps one campaign's own posts apart.

### Clips left and the next-batch reminder

Cloudy counts each campaign's clips that have not gone out yet (a clip on Instagram and YouTube counts once) and shows it on the Campaigns page; `campaigns` and `status` print it too. When the count falls to the campaign's reminder level (3 unless changed on its page), Cloudy's bell says to make the next batch. That happens in Cloudy, so the PC may be off.

### Content Rewards (ADR 0013)

For the automatic Content Rewards submissions (`docs/content-rewards-plan.md`, ADR 0013; Facebook posts too, ADR 0017): Cloudy itself submits, from its own cron job. **Neither command ever submits a clip.**

- **`cr-session`**, in **your own terminal**, with your **US VPN on** (it checks the connection's country; `--any-country` skips that). It opens Content Rewards in Chrome (or Edge, or Brave; `BROWSER_EXECUTABLE_PATH` picks another) with a fresh profile of its own, never your everyday one. Sign in **in that window**, with your e-mail and password, then press Enter in the terminal. It keeps the session the site gave (its cookies and stored data, **never your password**), encrypted for your Windows account in `%APPDATA%\cloudy-push\cr-session.bin`, prints which cookies it holds and until when (names and dates only), and **sends it to Cloudy**, which keeps it encrypted for its submit job. Sending needs a key with **Submissions** (Settings → API keys). `--send` sends the saved one again without signing in. Run it again whenever Cloudy's bell says the sign-in ends or ended. `--forget` deletes the PC's copy (Cloudy's copy is removed on its Submissions page).
- **`cr-map <campaign> [post link …]`**: `<campaign>` is its Cloudy name or folder (its Content Rewards link comes from Cloudy) or the Content Rewards campaign link itself. With the saved session, a Chrome without a window opens the campaign's page, its submit window empty, with each post link pasted and with the agreement box ticked, the window's list of posts it refuses, then Submissions, one submission's details and the campaign filter. Old links are best (their checks fail, which is what the map needs to see); without links it takes Cloudy's newest live Instagram, YouTube and Facebook posts (Facebook posts are submitted too since ADR 0017; a Facebook reel link shows whether the campaign's window takes it). It presses no button that sends, and never Enter. Everything goes to `%APPDATA%\cloudy-push\cr-map\<time>\`: `report.md`, and per step a screenshot, the page outline (`.outline.yml`), its words and its HTML without scripts. `--show` shows the window; `--images` loads pictures and video (the server will not).

## Tests

```
app\node_modules\.bin\tsx --test uploader\test\*.test.ts
app\node_modules\.bin\tsc -p uploader\tsconfig.json
```
