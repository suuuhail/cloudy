# ADR 0013: Content Rewards submissions run inside Cloudy

- **Date:** 2026-11-26
- **Status:** Proposed. Drafted by an AI session from the owner's requests, recording and answers of 2026-11-26; awaiting the owner's review.
- **Replaces:** [ADR 0010](0010-clip-submissions-helper.md) (a helper on the owner's PC; never built or deployed).
- **Changed by:** [ADR 0016](0016-content-rewards-window-fallbacks.md) (§3, a page Cloudy does not recognise, and the consequence about site changes), [ADR 0017](0017-facebook-content-rewards-submissions.md) (§2 rule 2 and §5, Facebook posts), [ADR 0021](0021-chrome-runs-while-a-post-waits-for-its-recheck.md) (2026-12-06: §6, a post that only waits for its recheck does not hold Chrome back), [ADR 0023](0023-temporary-guests.md) §8 (2026-12-30: §6, a post to a pretend Sandbox channel does not hold Chrome back).
- **Changes:** `CLAUDE.md` (the clip-submissions rule), `docs/PLAN.md` §3.8 and §8, `docs/spec/campaigns.md` rules 4 and 8, `docs/spec/clip-submissions.md` (v2), [ADR 0011](0011-api-keys.md) (a new `submissions` scope). Plan of action: [content-rewards-plan.md](../content-rewards-plan.md). Site map: [content-rewards-site.md](../spec/content-rewards-site.md).

## Context

The owner posts clips for campaigns on Content Rewards, a clipping marketplace. Each post that goes live on Instagram or YouTube has to be submitted to its campaign on contentrewards.com, by hand: open the campaign, press **Submit clip**, paste the post's link, tick the agreement box, press **Submit clip**, then check **Submissions**. The owner showed exactly this in a narrated recording on 2026-11-26.

What is known (2026-11-26):

- **Thirty minutes.** Content Rewards takes a post only within 30 minutes of it going live ("Posted within the last 30 minutes"). Cloudy publishes at 00:30, 05:30 and 09:00 IST, three posts a day per campaign, so a person cannot be relied on to submit each one in time.
- **Cloudy already has what a submission needs:** it knows when a post went live (its own check two minutes later), the post's link (`part.permalink`), and the campaign's Content Rewards page (`details.submitUrl`, ADR 0012).
- **No public submit API.** Submitting means using the website, signed in.
- **Chrome runs on the Hostinger plan** (hosting-facts Q11, measured 2026-11-26 on the Phoenix server): it starts in 1.4 s, uses at most 550 MB, and contentrewards.com let it in without a bot check. The plan's CPU reached 100% during the test; no process or memory limit was hit. Closing Chrome hung for over 20 s.
- **The site is mapped** (`cloudy-push cr-map`, read-only, 2026-11-26): the submit window gives a word-for-word reason when a link cannot go in, its **Submit clip** button stays greyed out until every check passes and the box is ticked, and every submission shows on the Submissions page with its post's link and an id of its own.
- **The site's session** lasts 30 days from signing in (its access token one day, renewed by the site). Whether use moves the 30 days forward is not known yet.
- **The owner's choices:** no Claude API key if Cloudy can do this alone (2026-11-26); the PC should not need to be on (option A, 2026-11-17); Cloudy may hold the Content Rewards sign-in (2026-11-21); the remaining risk under the site's terms is accepted, also from a server (2026-11-26).

## Decision

### 1. Cloudy submits, from its own cron job

A new cron job, **`dist/submit-tick.js`**, every minute, next to the publisher. It starts a Chrome of its own (the one the `@sparticuz/chromium` package brings; `BROWSER_CDP_URL` points it at a Chrome elsewhere instead, without other changes), submits what is due, and closes it. The website process never runs it (ADR 0002). Its code lives in `src/submissions/`, outside `engine/`; **the engine never reads anything here, and a submission never changes a delivery.**

### 2. Which posts are submitted

A post is submitted when **all** of these hold:

1. Cloudy published it and its own check saw it live, and it has a link;
2. it is on Instagram or YouTube (or Facebook, since [ADR 0017](0017-facebook-content-rewards-submissions.md)), and its campaign lists that platform as "Cloudy posts it";
3. its campaign has not been removed (Active or Stopped alike: posts of a Stopped campaign that still go out are submitted too, which keeps the rule simple; owner, 2026-11-26), its marketplace is Content Rewards, its campaign link is a Content Rewards campaign page, and its gate is "link submitted after posting";
4. the campaign's **Submit automatically** switch is on, and the post went live after it was switched on (switching on never submits old posts);
5. it has never had a submission before. **One per post, ever.**

All campaigns can use it, the GTA campaigns included, once their details are saved in Cloudy (owner, 2026-11-26). Campaigns that approve clips before posting are not handled (owner, 2026-11-26).

### 3. Fixed steps, no AI

The steps are the owner's recording, found by the words on the page (`app/apps/server/src/submissions/content-rewards/`). **No AI runs, and no Claude key is needed.** When a page does not look as expected, the submission stops as **needs you**, with the site's own words and a screenshot. AI is not used to guess, because a wrong click on a site that pays the owner is worse than a stop.

### 4. Never twice

- Before every try, Cloudy looks for the post's link on the Submissions page. If it is there, the submission is done.
- The window's own reason is read too: "already in *this* campaign" means done; "already in *another* campaign" means failed, with that reason.
- After the send button is pressed, the submission counts as done only when **the post's link is found on the Submissions page**, the owner's own test. Its id there is kept.
- A run that stops halfway (Chrome crashed, time ran out) leaves the submission "sent, not yet seen". The next run checks first and never presses send on a guess. This is the publisher's rule ("never re-send after an unknown outcome; reconcile instead") applied to submissions.

### 5. Timing and alerts

- A submission is due as soon as Cloudy's check sees the post live, about 2 minutes after posting. Normally it goes in 3 to 6 minutes after posting.
- Its deadline is the live time plus the campaign's "submission deadline in minutes" (30).
- **15 minutes** after going live without success: a bell alert with the post's link and the campaign link, so the owner can still submit by hand (owner, 2026-11-26).
- At the deadline: **missed**, with an alert. (Except a Facebook post that went live before this install began to submit Facebook and is first found past its deadline: it is left out, with no alert; [ADR 0017](0017-facebook-content-rewards-submissions.md) §6.)
- Alerts are bell notifications: Cloudy has no e-mail or phone push.

### 6. Posting comes first

Chrome shares the plan's memory, CPU and 120 processes and threads with the publisher and the owner's other websites. So:

- Chrome never starts while any post is being uploaded or published (an attempt in flight, or a delivery in `publishing`). The run waits for the next minute. (Since [ADR 0021](0021-chrome-runs-while-a-post-waits-for-its-recheck.md): a delivery in `publishing` that only waits for its recheck, with an `unknown` attempt, does not count. Since [ADR 0023](0023-temporary-guests.md): a post on a Sandbox channel does not count.)
- One run submits every post due at that moment, one after the other, at a person's pace, and stops after 4 minutes.
- Runs never overlap: each holds a database lock, and keeps its connection busy (MariaDB drops idle connections after 20 s).
- Pictures and video are never loaded. Chrome is stopped by force 5 seconds after it is asked to close.

### 7. The sign-in

- **Cloudy never holds the owner's password and never signs in by itself.** On the PC, `cloudy-push cr-session` opens Chrome with a fresh profile of its own; the owner signs in there, from a US connection, and the session it gets (the site's cookies and stored data) is sent to Cloudy.
- Cloudy keeps it encrypted, as it keeps channel tokens, and opens it only inside the submit job. It is never shown again, never logged, and never sent anywhere but contentrewards.com. Chrome opens only contentrewards.com pages.
- After every run Cloudy saves back the session the site renewed, so a sign-in lasts as long as the site allows.
- When the site signs the session out, every waiting submission stops as needs you and the bell says to run `cr-session` again. Cloudy knows the session's end date and reminds the owner **3 days before** it ends.
- The owner asked for about three months between sign-ins. That depends on whether the site moves its 30 days forward as the session is used (being tested). Beyond the site's own limit, the only way would be Cloudy keeping the password, which this decision rules out.

### 8. Stops

A sign-in page, a code, a captcha or any "verify you are human" check stops the run at once. Cloudy never tries to get past it, and nothing makes Chrome look like anything but what it is.

### 9. What the owner sees

- On each campaign's page: **Submit automatically** (off at first) and **Dry run**. A dry run goes through every step but the final press, and keeps the screenshots.
- A **Submissions** page (menu, after Campaigns): each post with its campaign, state, message and screenshot, **Try again**, when Cloudy last reached Content Rewards, and the saved sign-in: until when, and **Remove**.
- On **Deliveries**: each submitted post's Content Rewards **submission ID**, copied with one click (owner, 2026-11-26).
- On a post's page: its submission, and **Submit now** while it is still within its deadline.

### 10. Keys

A new API key scope, **`submissions`**: send the Content Rewards session (never read it back), list submissions, and Try again. `cloudy-push cr-session` uses it. Users without Campaign tools get 404, as for the Campaigns section.

## Data

Migration 0011 (or the next free number; folder 21 or the next):

- **`clip_submission`**: one row per delivery, ever (unique on workspace and delivery): campaign, platform, post link, campaign link, state, dry run or not, attempts, message, the site's submission id, live time, deadline, next try, claim time, sent time, confirmed time. A tenant table: `workspace_id`, composite keys and foreign keys, like every other.
- **`marketplace_session`**: one per workspace and site: the encrypted session, its end date, when it was saved and last used, and when the site signed it out.
- **`campaign.auto_submit_from`** (when Submit automatically was switched on; NULL when off) and **`campaign.auto_submit_dry_run`**.
- The campaign link stays in `details.submitUrl` (ADR 0012). ADR 0010's `campaign.submit_url`, its helper keys and its migration 0007 are dropped.

## Consequences

- Submissions happen with the PC off. The PC is needed only to sign in again.
- Cloudy holds a session that can reach the owner's Content Rewards account, including earnings. It is encrypted, used only by the submit job, only on the campaign and Submissions pages, and the owner can remove it at any time.
- Automated submissions may be against Content Rewards' terms or trip its checks. Cloudy acts at a person's pace, as itself, and stops at any check. The owner accepts the remaining risk (2026-11-26).
- A change to Content Rewards' pages stops submissions as needs you until the steps are updated. The 15-minute alert leaves time to submit by hand.
- Chrome uses the whole CPU of the plan for about a minute per run. The owner's other websites may be slower then; posting is protected by §6.
- `CLAUDE.md`: the clip-submissions rule describes this decision. PLAN §8: Content Rewards submissions run inside Cloudy without AI; "AI features inside Cloudy" stays out. `campaigns.md` rule 8 points at `details.submitUrl`. `hostinger-deploy.md` gets the steps for folder 21 (migrate, the cron job, `cr-session`) with the build.

## Alternatives considered

- **A helper on the owner's PC, in Brave (ADR 0010):** needs the PC on at 00:30 and 05:30 IST. Replaced.
- **Haiku as a backup when a page changes:** needs a Claude key; the owner chose the route without one. A stop with an alert replaces it.
- **Calling the site's own data addresses** (seen in the map, e.g. `/api/submission/submissions`): not public, can change without notice, and not how a person uses the site. Not used.
- **Cloudy keeping the password and signing in by itself:** puts the password on the server, and a sign-in from a new device can ask for an e-mail code anyway. Rejected.
- **Running inside the publisher's cron job:** a Chrome crash or a slow page must never delay a post. Rejected: its own job.
- **A rented browser online (option B):** kept as the fallback, one setting away (`BROWSER_CDP_URL`), if Hostinger ever stops Chrome.

## Build order

1. **Done 2026-11-26:** the Chrome test on Hostinger (passed), `cloudy-push cr-session` and `cr-map` (PC only), the site map.
2. **Built 2026-11-26 as upload folder 21, migration 0011:** everything in §1 to §10.
3. **Trial:** Social Media Justice with Dry run on for one slot, then off; then Tim Chao and the GTA campaigns.
