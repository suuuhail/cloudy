# Content Rewards: site map

*Status: v1, 2026-11-26. From the owner's narrated recording (2026-11-26) and one read-only `cloudy-push cr-map` run on the real site (Social Media Justice, 2026-11-26 08:24 UTC, Chrome without a window, pictures and video not loaded, signed in through `cr-session` from a US connection). Nothing was submitted. Plan: [content-rewards-plan.md](../content-rewards-plan.md). Code: `app/apps/server/src/submissions/content-rewards/` (`site.ts`, `steps.ts`).*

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

**Link forms:** for YouTube both `https://youtu.be/<id>` (what Cloudy stores) and `https://www.youtube.com/shorts/<id>` were recognised as the same post (the site knew when it was posted). Cloudy pastes the link as it stores it. Instagram: `https://www.instagram.com/reel/<code>/`.

**What pasting does:** the page sends a request to its own address (`POST /c/campaigns/<id>`, a form action of the site) to check the link. Sending the clip is expected to use the same kind of request; the first real submission (plan step 6) will show it.

### "Can't be submitted" list

A second view of the same dialog: button **"Back"**, heading **"Can't be submitted"**, "Clips can be submitted for 30 minutes after posting.", then:

- **Accounts**: linked accounts the campaign does not take, e.g. "@gigaholics X isn't part of this campaign".
- **Recent clips**: each with its caption and a reason: "Already submitted here", "Used in <other campaign>".
- **Older clips**: each with "Posted yesterday" (and so on); "Show 30 more".

Cloudy reads it only for messages: when a post cannot go in, the row with its caption says why.

## Your submissions

Heading "Your submissions"; tabs Clips / Retainer and Approved / Pending / Rejected / Deleted; a campaign filter; "Newest first". Twenty cards load at first, newest first.

Each card holds, in order: the platform's links to the post (**"Open on Instagram"** / "View Video" for a reel, a `youtube.com/watch?v=<id>` link for a YouTube post), the views, **"View details"**, "More actions", and "<campaign> CPM <date>".

- **The confirmation:** a submission is in when the Submissions page has a link whose address contains the post's id: the Instagram code, or the YouTube video id (`watch?v=<id>`). The cr-map run found its pasted reel this way (`a[href]`, also in `video[src]`).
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

1 and 2 come with the first real submission (plan step 6); success never depends on them, only on the Submissions page.
