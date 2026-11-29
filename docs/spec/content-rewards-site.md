# Content Rewards: site map

*Status: v3, 2026-11-29: Facebook links ([ADR 0017](../adr/0017-facebook-content-rewards-submissions.md)): the campaign page's Facebook pay, the link Cloudy pastes and the id it looks for, and what is still to see. v2, 2026-11-28: adds the second submit window, seen on 2026-11-27, and how Cloudy finds each part ([ADR 0016](../adr/0016-content-rewards-window-fallbacks.md)). v1, 2026-11-26. From the owner's narrated recording (2026-11-26) and one read-only `cloudy-push cr-map` run on the real site (Social Media Justice, 2026-11-26 08:24 UTC, Chrome without a window, pictures and video not loaded, signed in through `cr-session` from a US connection). Nothing was submitted. Plan: [content-rewards-plan.md](../content-rewards-plan.md). Code: `app/apps/server/src/submissions/content-rewards/` (`site.ts`, `steps.ts`).*

This is what Content Rewards shows and how Cloudy finds each thing. Things are found by the words a person reads and by roles a screen reader gets, never by styling. Where only styling carries a meaning (the check icons), it is noted as a hint, never relied on.

## Pages

| Page | Address | Cloudy uses it to |
|---|---|---|
| A campaign | `https://contentrewards.com/c/campaigns/<id>` (the id is a UUID; Cloudy keeps it as the campaign's `submitUrl` / `marketplaceRef`) | open the submit window |
| Your submissions | `https://contentrewards.com/c/submissions` | confirm a submission went in |
| Your campaigns | `https://contentrewards.com/c/campaigns` | not used: the campaign link is opened directly |

The campaign page's title is `<campaign name> | Content Rewards`, e.g. "$20,000+ Social Media Justice Clipping Campaign | Content Rewards". Pages load in a few seconds from the PC; the server measured 19 s for the home page (hosting-facts Q11).

## The submit window

Opened by the campaign page's **Submit clip** button (the only control with those words while the window is closed). It is a dialog named **"Submit clip"**:

| Part | What it is (accessible role and name) |
|---|---|
| Heading | "No new clips yet" when the account has no fresh post. *Not yet seen with a fresh post: the window then probably lists it (the site fetches `/api/submission/submissions/candidate-videos`). Cloudy pastes the link either way.* |
| Text | "Post your clip, then come back. You have 30 minutes to submit it." |
| Links | "Open TikTok", "Open Instagram", "Open YouTube" (one per platform the campaign takes; Social Media Justice shows all three). Never pressed |
| Button | "N posts can't be submitted" (76 on 2026-11-26): opens the list below |
| Link field | textbox **"Clip link"**, placeholder **"Paste a link"** |
| Reason | After a link is pasted, a red paragraph above the checks says why it cannot go in (examples below). None when it can |
| Checks | Three rows: "Posted from one of your **linked accounts**", "**Not already** submitted to a campaign", "Posted within the last **30 minutes**". Each has an icon: green (`bg-[#00994d]`) when passed, red (`bg-[#f35]`, red text too) when failed. Styling only: a hint for screenshots and messages, never the test |
| Agreement | checkbox **"I've read the requirements and accept that non-compliant clips may be auto-rejected."** (a hidden input inside its label; `check()` works) |
| Send | button **"Submit clip"**, `[disabled]` until the link passes every check and the box is ticked. The one test Cloudy relies on before sending |
| Close | the Escape key closes the window (seen working every time) |

**Reasons seen** (the red paragraph, word for word):

- "This clip is already in GTA 6 Clipping Campaign - Tokyo Girl. A clip can only earn once." (an Instagram reel submitted by hand to another campaign)
- "Posted yesterday. Clips can be submitted for 30 minutes after posting." (a YouTube Short a day old; the "linked accounts" and "Not already" checks were green, "30 minutes" red)

**Link forms:** for YouTube both `https://youtu.be/<id>` (what Cloudy stores) and `https://www.youtube.com/shorts/<id>` were recognised as the same post (the site knew when it was posted). Cloudy pastes the link as it stores it. Instagram: `https://www.instagram.com/reel/<code>/`. Facebook (ADR 0017): the reel's link as Meta gives it, made a full link (expected `https://www.facebook.com/reel/<video id>/`); *not yet pasted into the window* (still to see, item 4).

**Facebook on the campaign page** (BenDaDonnn x Puffco GTA 6, read 2026-11-29): the pay blocks are per platform, in the order TikTok, Instagram, YouTube, X, **Facebook**, each with "Per 1K views", "Min payout" and "Max payout". A campaign that does not list Facebook there does not pay on it.

**What pasting does:** the page sends a request to its own address (`POST /c/campaigns/<id>`, a form action of the site) to check the link. Sending the clip is expected to use the same kind of request; the first real submission (plan step 6) will show it.

### "Can't be submitted" list

A second view of the same dialog: button **"Back"**, heading **"Can't be submitted"**, "Clips can be submitted for 30 minutes after posting.", then:

- **Accounts**: linked accounts the campaign does not take, e.g. "@gigaholics X isn't part of this campaign".
- **Recent clips**: each with its caption and a reason: "Already submitted here", "Used in <other campaign>".
- **Older clips**: each with "Posted yesterday" (and so on); "Show 30 more".

Cloudy reads it only for messages: when a post cannot go in, the row with its caption says why.

### The second window (seen 2026-11-27)

On 2026-11-27 at 18:03 UTC the Social Media Justice campaign's **Submit clip** opened another window (a screenshot Cloudy kept; pictures not loaded). Three minutes later the same campaign showed the window above again, and so did three other campaigns an hour later: the site seems to show either. What differs:

| Part | The window of 2026-11-26 | The window of 2026-11-27 |
|---|---|---|
| Top | "No new clips yet", "Post your clip, then come back…", "Open …" links, "N posts can't be submitted" | a campaign card: picture, campaign name, "$3.00 per 1K views", "Max $300 per clip", the budget bar "$1.3K/$20.8K"; then **"Submit clip link"** with TikTok, Instagram and YouTube icons |
| Link field | hint **"Paste a link"**, named "Clip link" | hint **`https://www.tiktok.com/@username/video...`** |
| Checks | shown after a link is pasted; "Not already submitted to **a** campaign" | shown before anything is pasted, each with an empty circle on the right; "Not already submitted to **any** campaign" |
| Agreement | the same sentence and box | the same sentence and box |
| Buttons | **Submit clip** (greyed out until it may be pressed) | **Cancel** and **Submit clip** (greyed out until it may be pressed) |

Not yet seen in this window: a pasted link, its red reason, and what it shows after **Submit clip**.

### How Cloudy finds each part

The first way is the one of 2026-11-26; the others are tried only when it finds nothing, only inside the window, and take a part only when exactly one matches ([ADR 0016](../adr/0016-content-rewards-window-fallbacks.md)).

| Part | Ways, in order |
|---|---|
| Campaign page's button | exactly one control "Submit clip"; else exactly one "Submit a clip", "Submit your clip", "Submit content" (never a bare "Submit") |
| Link field | hint "Paste a link"; the one text box named like "Clip link" or "Video URL"; the one whose hint is itself a link (the window of 2026-11-27); the window's only text box, when the window shows the agreement sentence or a "Submit clip" button |
| The window | the dialog holding the "Paste a link" field; else the topmost dialog holding a link field found another way, the agreement sentence or box, or a "Submit clip" button |
| Its reason | the lines above the first check, after the fixed lines of 2026-11-26, leaving out every line (or part of a line) the window showed before the link was pasted, such as the campaign card |
| Checks | "Posted from one of your linked accounts", "Not already submitted to a / any campaign", "Posted within the last / past N minutes" |
| Agreement box | the box named "I've read the requirements…"; the window's only box; the one box named with "requirements", "I agree" or "terms" |
| Send button | exactly one "Submit clip" in the window; else exactly one button named like "Submit" or "Submit link"; else the window's only submit-type button |

## Your submissions

Heading "Your submissions"; tabs Clips / Retainer and Approved / Pending / Rejected / Deleted; a campaign filter; "Newest first". Twenty cards load at first, newest first.

Each card holds, in order: the platform's links to the post (**"Open on Instagram"** / "View Video" for a reel, a `youtube.com/watch?v=<id>` link for a YouTube post), the views, **"View details"**, "More actions", and "<campaign> CPM <date>".

- **The confirmation:** a submission is in when the Submissions page has a link whose address contains the post's id: the Instagram code, the YouTube video id (`watch?v=<id>`), or the Facebook video id (expected; still to see, item 5). The cr-map run found its pasted reel this way (`a[href]`, also in `video[src]`).
- **View details** opens a dialog **"Payout details"**: campaign, date, views, **"Copy Submission ID <uuid>"** (the site's id for the submission: Cloudy can keep it), the pay terms ("Terms locked <date>") and the payout rule.
- **Campaign filter** ("All campaigns") opens a dialog "Campaign scope" with "Search campaigns" and one radio per joined campaign. Not needed for the check (the post's id is unique), but available.

## Sign-in and session

- The owner signs in with an e-mail and password, in a browser window of its own (`cloudy-push cr-session`); Cloudy never holds the password.
- Cookies that matter (names only): `__Host-cr-session` lasts **30 days**; `__Host-cr-access-token` lasts **one day** and is renewed by the site (`__Host-cr-access-token-refresh-at`); `__Host-cr-device` and `__Host-cr-client-signals` identify the device; `cr_geo_country` and `cr_geo_region` record where the sign-in came from. So the session keeps going only while the renewed cookies are saved back after each run, and the owner signs in again at most monthly (and whenever the site asks).
- Unknown until the server uses it (plan step 6, Dry run): whether the site accepts a session made in Chrome on the PC from a headless Chrome on Linux in Phoenix.

## The site's own data requests (seen, not used)

`/api/submission/submissions` (the list), `…/submissions/counts`, `…/submissions/candidate-videos` (fresh posts for the window), `…/submissions/auto-track`, `/api/submission/campaigns/<id>/my-payout-terms`, `/api/submission/payouts`. Cloudy works through the pages, as a person does, and does not call these.

## Still to see

1. The window with a **fresh** post (under 30 minutes, not submitted): whether it lists the post, and the checks all green with Submit clip enabled.
2. The **"clip submitted"** screen after pressing Submit clip, and how it closes.
3. A **TikTok-only or Instagram-only** campaign's window (Tokyo Girl): whether a YouTube link is refused with its own reason.
4. A **Facebook reel link** in the window of a campaign that pays on Facebook: whether it is taken, and whether the Facebook Page has to be a linked account (`cloudy-push cr-map gta-bendadonnn <reel link>` shows it without sending).
5. A **Facebook submission on Submissions**: the form of its link, and that it holds the video id. If it does not, a pressed Facebook submission is never seen and stops as needs you after 10 minutes, never pressed again (ADR 0017).

1 and 2 come with the first real submission (plan step 6); success never depends on them, only on the Submissions page. 4 and 5 come with the first Facebook submission.
