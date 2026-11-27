# ADR 0014: Taking back a YouTube post that YouTube already holds for its time

- **Date:** 2026-11-26
- **Status:** Proposed. Drafted by an AI session after the owner chose this option on 2026-11-26; awaiting the owner's review.
- **Changes:** `docs/spec/engine.md` (§4 note, §5, new §13.3, §15, §16), `docs/spec/connectors.md` §3, `docs/spec/platforms/youtube.md` (§2 scopes, new §3.1, §4), `app/docs/guides/connect-youtube.md`, `docs/hostinger-deploy.md` (a section for this release).

## Context

The owner reported on 2026-11-26: once a YouTube post is scheduled, it can no longer be unscheduled.

Cause: a public YouTube post is published by YouTube itself (engine.md §5, platforms/youtube.md §3). About an hour before the post time Cloudy uploads the video as **private with a publish time**, and YouTube makes it public at that minute, even if Cloudy is down. From the moment the upload finishes, the post counts as already on the platform (a live part). The transition table lets a person unschedule or cancel only while no part is live, so both buttons disappear, and the server answered "Deleting it from the platform is not supported yet." That rule is right in itself: a post that YouTube still holds must never be parked in drafts, where nothing tracks it and YouTube still publishes it.

Two ways out were put to the owner:

1. **Take it back:** Unschedule and Cancel delete the private video from YouTube, then the post leaves the schedule. YouTube still publishes on the exact minute. It needs one more Google permission.
2. **Upload at the post time:** stop uploading early. Unschedule works until the post time, but the post then depends on Cloudy's cron at that minute and can go out late, or be missed while the server is down.

The owner chose 1.

What the YouTube Data API says (official docs, read 2026-11-26):

- `videos.delete` (`DELETE https://www.googleapis.com/youtube/v3/videos?id=…`) answers **204** on success, **404 `videoNotFound`** and **403 `forbidden`** otherwise, and costs **50 units**.
- It needs one of the scopes `youtube`, `youtube.force-ssl` or `youtubepartner`. Cloudy asks only for `youtube.upload` and `youtube.readonly`, which **cannot delete or change a video**.
- `videos.update` needs the same scopes, so changing the video instead of deleting it does not avoid the new permission.

## Decision

1. **Cloudy asks Google for `youtube.force-ssl`** as well (the narrowest scope that can delete a video). Channels connected before this change keep working for uploads; to take a post back they must be reconnected once. Until then a take-back fails with "Reconnect this YouTube channel".
2. **Unschedule and Cancel are offered again** for a post YouTube holds for its time, while the post time is **at least 5 minutes away**. Clicking one does not call YouTube from the web request (hosting rule: no web request may do work that must not happen twice). It records the request and wakes the engine; the post shows "Taking it back from YouTube…".
3. **The engine's take-back job** (from cron, like every platform call):
   1. checks again that YouTube still holds the post and that the post time is at least 2 minutes away; otherwise it leaves the post scheduled and says so;
   2. writes a take-back record and commits it **before** anything is sent (the same rule as every attempt);
   3. reads the video. **It deletes it only while it is still private.** A video that is already public or unlisted is never deleted: deleting a published post stays out of scope;
   4. a video YouTube no longer has counts as taken back. After a timeout or server error it reads again to find out.
4. **Taken back:** the post moves to drafts (Unschedule) or to cancelled (Cancel). The old upload is kept in the history as replaced; scheduling the post again uploads it again.
5. **Not taken back:** the post stays scheduled on YouTube, Cloudy keeps tracking it, and the user is told at once that it will still publish at its time, and why (reconnect, quota, YouTube refused). The engine does not try again by itself; the buttons come back, so the user can.
6. **Cannot tell** (the delete and the read both failed): the post stays tracked as scheduled and the user is told Cloudy could not confirm. The usual check at the post time + 2 minutes then settles it: if the video is gone, the post goes to "Check this post".

## Consequences

- One migration (0012): a `take_back` table (the record of each take-back), and a new timer kind and job queue for the take-back job.
- The owner adds the scope on Google Cloud's **Data access** page and reconnects each YouTube channel once (`app/docs/guides/connect-youtube.md`).
- A take-back costs 50 to 52 YouTube API units of the 10,000 a day. It takes no tokens from Cloudy's rate buckets (like the verify reads); a quota error from YouTube is reported as "not taken back".
- Only YouTube can take a post back. Instagram and LinkedIn do not schedule on the platform, so nothing changes for them.
- In the last 5 minutes before the post time, a YouTube post that YouTube holds can still not be unscheduled. That is deliberate: YouTube may publish it while Cloudy is deleting it.
