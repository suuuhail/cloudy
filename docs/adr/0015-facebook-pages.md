# ADR 0015: Facebook Pages as a channel

- **Date:** 2026-11-27
- **Status:** Proposed. Drafted by an AI session at the owner's request ("i need to add facebook as a channel to cloudy") from Meta's developer documentation; awaiting the owner's review.
- **Changes:** `docs/PLAN.md` §1 non-goals and §8 ("Platforms beyond YouTube, Instagram, LinkedIn and Sandbox"), new `docs/spec/platforms/facebook.md` (v1), new guide `app/docs/guides/connect-facebook.md`; §8 (2026-11-27, later): `docs/spec/campaigns.md` (Platforms row) and `uploader/README.md`.

## Context

The owner asked to post to Facebook from Cloudy. The plan kept platforms other than YouTube, Instagram, LinkedIn and Sandbox out until Phase 6 (§8). The owner's clips are short vertical videos, already posted as Instagram Reels and YouTube Shorts.

What Meta's documentation says (read 2026-11-27; details and quotes in the spec):

- Meta's API posts **as a Facebook Page**, never to a personal profile.
- Text posts go to `/{page-id}/feed`, photos to `/{page-id}/photos`, and reels through the **Reels Publishing API** (start an upload, Meta downloads the file from a link, then finish with `video_state=PUBLISHED`).
- Publishing needs a **Page token** from a person who can create content on the Page, with `pages_show_list`, `pages_read_engagement` and `pages_manage_posts`. Apps in Development mode can ask any permission of people with a role on the app.
- A Page token made from a long-lived user token "do[es] not have an expiration date".
- Reels: 3 to 90 seconds, 9:16 recommended, and at most 30 API-published reels per Page per rolling 24 hours.

## Decision

1. **Facebook Pages become a fourth platform** (`facebook`), with three post types: text, photo and reel. Long videos, several photos per post, link previews and stories are not built.
2. **Connecting is a pasted token, like Instagram.** The owner's existing Meta app is used (no new app and nothing new in Settings → Platform apps). The person pastes a long-lived user token from Graph API Explorer; Cloudy lists their Pages, the person picks one, and **Cloudy stores only that Page's token**. A pasted Page token works too.
3. **Reels use the "container" rule.** The upload is made 20 minutes before the due time, as for Instagram reels, and only the finish call publishes. After an unclear answer, Cloudy reads the video's status instead of sending again. Text and photo posts have no such ID, so an unclear answer is checked by reading the Page's newest posts (the engine.md §10 lookup rule: +60 s and +5 min).
4. **One Meta Graph version for both Meta platforms:** `INSTAGRAM_GRAPH_VERSION`. No new hPanel variable.
5. **Cloudy's own limits where Meta states none:** text 2,200 characters (the same caption fits Instagram), reel title 255, alt text 1,000; 30 posts per Page per rolling 24 hours for all post types.
6. **Posts go out at their due time.** Facebook's own scheduling is not used, so Unschedule and Cancel work as for Instagram.
7. ~~**Clip submissions are unchanged:** Content Rewards counts Instagram, YouTube, TikTok and X, so a Facebook post is never submitted.~~ **Replaced by [ADR 0017](0017-facebook-content-rewards-submissions.md) (2026-11-29):** some Content Rewards campaigns pay on Facebook too, so a Facebook post of a campaign that sets Facebook to "Cloudy posts it" is submitted like an Instagram or YouTube post.
8. **Facebook in campaigns (added 2026-11-27 at the owner's request: "yes on specific campaigns, i need it added as a channel option"):** a campaign's Platforms get a Facebook row ("Cloudy posts it", "I post it by hand" or not posted), and with "Cloudy posts it" its Facebook Pages can be picked as channels, like Instagram and YouTube. `cloudy-push` then posts each clip to those Pages as a **reel** with the **Instagram text** (title, empty line, caption), at Instagram's times unless `posting-rules.json` gives `platforms.facebook` its own. A clip a reel cannot be (over 90 seconds, under 3, or smaller than 540 × 960) skips only its Facebook post, with a note, and still goes to its other channels. No Facebook location or title is set.

## Consequences

- New connector `connectors/facebook/` with its error table and contract tests; the connect route `POST /api/connect/facebook/token`; the connect wizard step that picks the Page. Per the engineering rules the owner reviews the connector before it is deployed.
- No database migration: channels store the connector id as text.
- Invited users can connect Facebook only if their Facebook account has a role on the owner's Meta app (as for Instagram, ADR 0009 §2).
- Facts that only a real token can confirm are marked **(verify)** in the spec and listed in its §9.

## Not decided here

- A Facebook location (the reel `place` parameter) for campaign posts.
- Facebook Login (a sign-in button instead of the pasted token), App Review and going public.
- Videos longer than 90 seconds (Meta's `/videos` endpoint).
