# ADR 0017: Facebook posts are submitted to Content Rewards too

- **Date:** 2026-11-29
- **Status:** Proposed. Drafted by an AI session at the owner's request (asked whether Cloudy has a Facebook post's link after posting "for the autosubmission process", then: "Yes, add Facebook"); awaiting the owner's review.
- **Changes:** [ADR 0015](0015-facebook-pages.md) §7 (replaced); [ADR 0013](0013-content-rewards-submissions-in-cloudy.md) §2 rule 2 and §5 (missed); `docs/spec/clip-submissions.md` (v4: rule 2, the missed rule, step 1, data, and corrections to the States table); `docs/spec/content-rewards-site.md` (v3: Facebook links, still to see); `docs/spec/campaigns.md` (Platforms row); `uploader/README.md` (`cr-map`). Migration 0013.

## Context

ADR 0015 §7 kept Facebook posts out of submissions: "Content Rewards counts Instagram, YouTube, TikTok and X, so a Facebook post is never submitted."

That is not true of every campaign. On 2026-11-29 the BenDaDonnn x Puffco GTA 6 campaign page on Content Rewards (read signed in) lists **Facebook** next to TikTok, Instagram, YouTube and X, with the same pay: $1.00 per 1K views, $2.00 minimum, $400.00 maximum per clip. Cloudy posts that campaign's clips to a Facebook Page as reels at Instagram's times, so each Facebook reel is a paid post that nobody submitted, and a person cannot be relied on to do it within the site's 30 minutes.

Cloudy already has what a Facebook submission needs: its own check two minutes after posting reads the reel's `permalink_url` from Meta and keeps it as the post's link (`part.permalink`, made a full `https://www.facebook.com/…` link; `docs/spec/platforms/facebook.md` §4). Only the rules leave Facebook out.

## Decision

1. **Facebook is the third platform Cloudy submits**, under the same five rules (ADR 0013 §2). Rule 2 becomes: the post is on Instagram, YouTube or Facebook, and its campaign's details set that platform to "Cloudy posts it". The details' Platforms list already means "the platforms the campaign pays on" (`campaign-details.ts`), so no new switch is added: a campaign whose marketplace does not pay on Facebook sets Facebook to "I post it by hand" or leaves it out.
2. **The link pasted is the one Cloudy keeps** for the reel, as it is, like Instagram's.
3. **The post's id is the Facebook video id**, the number in the link. Cloudy reads it from `facebook.com` links (also `www.`, `m.` and `web.`) of the forms `/reel/<id>`, `/reels/<id>`, `/<page>/videos/<id>`, `/videos/<id>` and `/watch/?v=<id>`; the id is 5 to 25 digits. It is used, as the Instagram code and the YouTube id are, to find the post on the Submissions page (`a[href]` holding it) before every try and after the press. A link that names no video (a share link, `fb.watch`) is not guessed at: the submission ends **failed** ("Cloudy cannot read the post's link"), with its alert.
4. **Nothing else in the steps changes.** The window, its checks and reasons, never twice, the 15-minute alert, the deadline and the dry run are as for Instagram and YouTube.
5. **Data:** migration 0013 lets `clip_submission.platform` hold `facebook` (its check is dropped and made again). The API's `platform` gains `facebook`. Nothing in the engine changes.
6. **The reels of the days before are left out.** "Switching on never picks up older posts" (ADR 0013 §2 rule 4) is measured from when Submit automatically was switched on, and a campaign such as BenDaDonnn has had it on, with Facebook reels going out, since before this release. Without a rule, the first run after the release would find every one of those reels past its 30 minutes and record each as **missed**, with an alert (ADR 0013 §5). So a Facebook post that **went live before migration 0013 finished** on this install (its `finished_at` in the migration ledger, the moment this install began to submit Facebook) and that Cloudy first finds past its deadline is left out, with no row and no alert. Everything else is as for Instagram and YouTube: a reel still inside its deadline is submitted, whenever it went live, and a reel that went live after the release and is found past its deadline (the submit job was down, its link came late) is **missed**, with its alert. Instagram and YouTube do not change. *(Found by the two reviews of this change, 2026-11-29; a first version that waited for each campaign's first Facebook submission was replaced because it could leave later reels out without a word.)*

## To confirm with the first Facebook submission

1. The submit window takes a `https://www.facebook.com/reel/<id>/` link (its "linked accounts" check needs the Facebook Page linked in Content Rewards; until it is, the site refuses with its own words and the submission ends failed). `cloudy-push cr-map gta-bendadonnn <reel link>` shows this without sending.
2. How the Submissions page shows a Facebook submission: Cloudy expects a link holding the video id. If it shows another form, a pressed submission is never seen, so after 10 minutes it stops as **needs you** ("never showed on Content Rewards' Submissions page"), and is **never pressed again**. Then the check is changed to that form.
3. The form of Meta's `permalink_url` for a reel (`docs/spec/platforms/facebook.md` §9 item 6). A reel Meta gives no link for never becomes a submission (rule 1), and no submission alert comes for it: `cloudy-push status` shows it live with an empty link, and it is submitted by hand.

## Consequences

- A campaign with Facebook set to "Cloudy posts it" and **Submit automatically** on gets its Facebook reels submitted, the BenDaDonnn campaign first. Other campaigns are unchanged (on 2026-11-29 no other campaign profile on the PC posts to Facebook).
- Facebook reels that went live before the release are not submitted and not listed (§6); one still inside its 30 minutes when the release goes live is submitted.
- A browser tab of Cloudy opened before the release runs the old page, which does not know the platform `facebook`: its Submissions list fails to load once a Facebook submission exists, until the tab is reloaded.
- Up to one more Chrome submission per slot per such campaign. Runs still stop after 4 minutes and go on the next minute; the order is still the earliest deadline first.
- The PC's notes that said "Facebook posts are never submitted" (the campaign's by-hand list, the `cloudy-post` skill) are updated with this release; a campaign's by-hand list saved in Cloudy is edited on its Campaigns page.

## Alternatives considered

- **Keep Facebook by hand:** 30 minutes, three slots a day, the PC off: posts would be missed. Rejected.
- **A per-campaign "submit Facebook" switch:** the Platforms row already says which platforms a campaign pays on, and Submit automatically already switches submissions on. Not needed.
