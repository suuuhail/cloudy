# ADR 0010: Clip submissions through a helper on the owner's PC

- **Date:** 2026-11-16
- **Status:** Superseded by [ADR 0013](0013-content-rewards-submissions-in-cloudy.md) on 2026-11-26 (submissions run inside Cloudy, without AI). Never built into a release or deployed. Drafted by an AI session from the owner's answers of 2026-11-16.
- **Changes:** `docs/spec/campaigns.md` (a campaign may carry a submission link), `docs/PLAN.md` §8 (the key for the owner's tools may write one thing: a submission result), and the new spec `docs/spec/clip-submissions.md`.

## Context

The owner posts short videos for campaigns on Content Rewards, a clipping marketplace on Whop. Each video that goes out on YouTube or Instagram has to be submitted to its Content Rewards campaign by hand: open the campaign, press submit, paste the post's link, confirm. The owner asked for this to happen by itself, using their Claude API key with Haiku.

What is known:

- **Cloudy already has both links.** It saves a YouTube video's link when the upload is accepted (`https://youtu.be/<id>`), and asks Meta for an Instagram post's link right after publishing (filled in by the automatic check a few minutes later if Meta did not give it at once). Both are stored on the post (`part.permalink`).
- **Which Content Rewards campaign a post belongs to** follows from its Cloudy campaign, once the owner has given each campaign its Content Rewards link. The owner will add these links; the campaigns accept both YouTube and Instagram posts.
- **No public API for submitting** to Content Rewards was found (Whop documents a beta API for "bounties", and nothing says Content Rewards uses it). Submitting means using the website, signed in as the owner.
- **Hostinger cannot be assumed to run a browser** (the memory limit is unknown, and nothing on shared hosting is kept running), and Cloudy should never hold the owner's Whop sign-in.
- **The owner is signed in to Content Rewards in Brave** on their PC, and wants that to be the way it works.
- The owner's wider plan will use the same mechanism: Cloudy holds the work, and something with a browser carries it out.

## Decision

1. **Cloudy keeps a list of tasks; a helper program on the owner's PC carries them out.** The helper is a small Node program in this repository (`helper/`), never deployed to Hostinger. Windows starts it on a timer. It asks Cloudy for waiting tasks, does them in a browser, and reports each result. The task list is general (each task has a `kind`); submitting a clip is the first kind, so the owner's wider plan can add others.
2. **The helper uses Brave with a profile of its own.** Brave opens a profile in one window process at a time, so the helper could not use the owner's everyday profile without closing it on every run, and a program that controls the everyday profile can reach every site the owner is signed in to. The owner signs in to Content Rewards once in the helper's Brave window; the sign-in stays in that profile on the PC and is never sent to Cloudy.
3. **Fixed steps first, Haiku as the backup.** The submission follows the steps the owner records in a video. When a page no longer matches (Content Rewards changed it), the helper shows Haiku the page and the goal and asks what to press next, for a few steps at most. If that fails, the task is marked "needs you". The Claude API key stays on the PC. This keeps AI out of Cloudy itself (PLAN §8).
4. **Never twice.** Before submitting, the helper looks for the post's link in the campaign's own list of the owner's submissions. Cloudy hands out a task with a time limit; a task whose helper went silent goes back to the list, and the next run checks before it submits. This is the publishing rule applied to submissions: when unsure, check, do not send again.
5. **No captchas, no codes.** If Content Rewards asks for a sign-in, a code or a captcha, the helper stops and marks the task "needs you". It never tries to get past them.
6. **A helper key.** The owner (or any invited user, for their own workspace) makes a key in Settings. It is shown once and stored as a hash. It can read that user's waiting tasks and report their results, and nothing else: it cannot publish, edit or delete anything. Disabling a user or revoking the key stops it at once.
7. **When a post becomes a task.** A post is submitted when it is published, Cloudy's own check has seen it live (for YouTube that means public, not still private until its scheduled time), its campaign has a submission link, and it went live after that link was added. Older posts are not submitted by themselves; a button on the post queues one by hand. One task per post, ever.
8. **The owner can see everything.** A Submissions page lists each task with its post, campaign, state and message, when the helper last called in, and a warning when ready posts have waited more than two hours (the PC may be off). Failed and "needs you" tasks can be tried again.

## Consequences

- Submissions happen only while the PC is on and Brave is installed. Posts wait, and the warning shows, when it is off.
- Content Rewards may change its pages; the Haiku backup covers small changes, and "needs you" covers the rest.
- Automated submissions may be against Whop's terms or trip its checks. Running in the owner's own browser, on the owner's own connection, at a human pace keeps this as low as it can be; the owner accepts the remaining risk.
- One new migration (0007) adds the submission link, the task list and the helper keys. Campaigns still never change what is published (campaigns.md), and the engine never reads them: tasks are made outside the engine, when the helper asks for work.
- The same task list can later be served by a rented online browser, or by Hostinger itself if a hosting test shows a browser runs there, without changing Cloudy.

## Not decided here

- Reading approvals, rejections and views back from Content Rewards (a later kind of task).
- An alert by email when tasks wait too long (Cloudy sends no email yet).
- Letting Haiku pick the campaign from its name when no link was given.
