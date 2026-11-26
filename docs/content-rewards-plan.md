# Plan: automatic Content Rewards submissions (v3)

*Plan of action, 2026-11-26. Nothing here is built yet. It replaces plan v2 (2026-11-25, given in chat) and the PC helper of [ADR 0010](adr/0010-clip-submissions-helper.md). Written from your narrated screen recording of 2026-11-26 (transcribed on your PC; nothing was sent anywhere) and the Cloudy changes up to upload folder 20.*

---

## 0. The short version

When Cloudy publishes a post for a Content Rewards campaign, **Cloudy itself submits it**: a new cron job on your Hostinger plan opens Chrome, goes to that campaign's page, presses **Submit clip**, pastes the post's link, ticks the agreement box, presses **Submit clip**, closes the "clip submitted" screen, then opens **Submissions** and checks the post is there. Each result shows in Cloudy. Anything it cannot do reaches your bell while there is still time to submit by hand.

- **No Claude API key.** Every step is the same every time (your recording shows exactly what to press), so there is nothing for an AI to decide. When a page does not look as expected, Cloudy stops with a screenshot and tells you, instead of guessing. No AI runs anywhere, and nothing new to pay for.
- **Your PC is not needed** after a one-time sign-in that hands Cloudy a Content Rewards session.
- **The one real unknown is Hostinger.** Its own pages (read today) give the Business plan 2 CPU cores, 3 GB of memory and **120 processes and threads, shared by all your websites**. Chrome uses dozens of threads. The Chrome test in folder 12 (on GitHub since 19 Nov, never run) answers it in one cron run. If Hostinger says no, the same code uses a Chrome on a small server of yours by changing one setting (§4). Still no PC and no AI.

## 1. What changed since plan v2

- **Uploading and scheduling run through the API.** cloudy-push on your PC uploads a batch and makes its posts with your key; Cloudy publishes them at 00:30, 05:30 and 09:00 IST, three a day per campaign, ten minutes apart when two campaigns share an account. No posting time waits for you, so submissions must not either.
- **Campaign details live in Cloudy** (ADR 0012, folders 18 and 20). Each campaign has its marketplace, campaign link, gate, deadline, platforms and channels. Today:

  | Campaign | Content Rewards link | Gate | Deadline | Cloudy posts to |
  |---|---|---|---|---|
  | Social Media Justice (Active) | set | link submitted after posting | 30 min | @gigaholics Instagram + YouTube |
  | Tim Chao Clips (Active) | set | link submitted after posting | **blank** | @cloudyontimchao Instagram |
  | Clipfarm x Perplexity (off) | none | none | none | @gigaholics Instagram + YouTube |

  The GTA campaigns in your recording (gta-tokyo, gta-lauren) are not campaigns with details in Cloudy.
- **Cloudy already has both things a submission needs.** It marks a post Published when the platform accepts it and checks it is live two minutes later; the Instagram link comes from Meta, the YouTube link from the upload. Nothing has to be fetched from outside.
- **The server is in Phoenix**, so Chrome needs no US proxy.
- The PC helper of ADR 0010 (Brave on your PC, helper keys, Haiku as a backup) is dropped. Its parked code (`upload/content rewards (temp) (not yet)`, local migration 0007) gives the Submissions page and the task list; the rest goes.
- Numbers: folder 20 and migration 0010 are used. This work takes **folder 21 and migration 0011**, or 22 and 0012 if the runs plan ([runs-plan.md](runs-plan.md)) is built first.

## 2. Your recording, step by step

| # | What you did | What Cloudy will do |
|---|---|---|
| 1 | Saw the post's state turn **Published** on Deliveries | Finds posts that went live (Published, and seen live by Cloudy's own check) in a campaign with a Content Rewards link |
| 2 | Noted the campaign and the post's link | Takes both from its own records: the campaign link from the Campaigns page, the post link from the post |
| 3 | Content Rewards → Campaigns → found the campaign → View campaign | Opens the saved campaign link (`contentrewards.com/c/campaigns/<id>`) directly. No searching by name, so similar names can never be mixed up |
| 4 | Pressed **Submit clip** | The same button |
| 5 | Pasted the link, ticked the agreement box, pressed **Submit clip** | The same, after the window's three checks pass |
| 6 | The "clip submitted" screen; closed it | The same |
| 7 | Opened **Submissions** and looked for the post | Opens `contentrewards.com/c/submissions` (Pending, Newest first) and finds the post |
| 8 | If it is not there: run it again and look at the error | Checks before any second try (§3.4); otherwise marks it **needs you** with the site's message and a screenshot |

**What the recording tells us:**

- **The 30-minute limit is Content Rewards' own rule.** The Submit clip window says "Post your clip, then come back. You have 30 minutes to submit it." and checks "Posted within the last 30 minutes". It looks like a rule for every campaign now, so Tim Chao's deadline in Cloudy should be 30 too (step 3 checks its window).
- **The site refuses duplicates itself** ("Not already submitted to a campaign"). Cloudy reads that check: it never submits a post twice, and uses the check as a second proof that a submission went through.
- **Only linked accounts count** ("Posted from one of your linked accounts"). Every account Cloudy posts from for a campaign must be linked in Content Rewards.
- **A campaign may not take every platform.** Tokyo Girl takes Instagram and TikTok, not YouTube. Cloudy submits only posts on the platforms the campaign's details list.

**What it could not show** (there was no fresh post, so Submit stayed grey): the window with a link pasted, the "clip submitted" screen, and whether a card on Submissions shows its post's link. Step 3 maps these without submitting anything.

## 3. How it will work

### 3.1 Where it runs

A new cron job on your Hostinger plan, `dist/submit-tick.js`, every minute, next to the publisher. Not the website itself: Hostinger stops a web request after 120 seconds and runs no background work in it (ADR 0002). Cloudy already starts ffmpeg from cron the same way. When nothing is due, the job ends at once without starting Chrome.

### 3.2 When a post is submitted

A post becomes a submission when **all** of these hold:

1. Cloudy published it and its own check saw it live;
2. its campaign (Active or Stopped: a Stopped campaign's posts that still go out are submitted too, owner 2026-11-26) has a Content Rewards link and the gate "link submitted after posting", and **automatic submissions are switched on** for it;
3. it is on a platform the campaign lists as "Cloudy posts it";
4. it went live after automatic submissions were switched on for that campaign (switching on never submits old posts);
5. it has never had a submission before (one per post, ever).

### 3.3 The steps

Exactly your recording, with buttons found by their visible words ("Submit clip", "Paste a link", the agreement sentence), so a change of colour or layout does not break it. One post at a time, at a person's pace, Chrome showing itself as what it is (no disguise). Pictures and videos are not loaded, to save memory.

### 3.4 Never twice

- **Before every try**, Cloudy looks at Submissions and at the window's "Not already submitted" check. If either says it is in, the post is marked done.
- **After pressing Submit**, the post counts as done only when it is **found on Submissions**: your own test from the recording.
- If a run stops half-way (Chrome crashed, time ran out), the next run checks first, as above. It never presses Submit on a guess. This is the publisher's rule applied to submissions: when unsure, check; never send again blind.

### 3.5 Timing and alerts

- Cloudy's live check runs two minutes after posting, so a submission normally happens **3 to 6 minutes after the post goes live**.
- **15 minutes** after going live without success: a bell alert with the post's link and the campaign link, so you can still submit by hand (from your phone it takes seconds).
- **30 minutes**: marked **missed**, with an alert.
- **Sign-in gone, a captcha or a code**: Cloudy stops at once, never tries to get past it, and alerts you. Waiting posts stay waiting until you sign in again.
- Cloudy's alerts are bell notifications only (it has no e-mail or phone push). 00:30 and 05:30 IST may be while you sleep, so retries and checks matter more than alerts.

### 3.6 Protecting posting

Posting is Cloudy's main promise, and Chrome shares the plan's memory and thread limit with the publisher. So **Chrome never starts while a post is being uploaded or published**, a run takes its own lock and gives up after 4 minutes, and Chrome only ever opens contentrewards.com.

### 3.7 The sign-in

A PC command, `cloudy-push cr-session`, opens a fresh Chrome window with a profile of its own (never your everyday browser). You sign in to Content Rewards **with your US VPN on**, as your "every operation from a US address" rule asks. The command sends the session to Cloudy, which stores it encrypted (like channel tokens), opens it only inside the submit job, never shows it again and never writes it to a log. After each run Cloudy saves the session back, so a sign-in the site renews stays renewed. When it expires, the bell tells you to run the command again. (You accepted Cloudy holding this sign-in on 2026-11-21.)

**How long a sign-in lasts (2026-11-26).** The site's session cookie (`__Host-cr-session`) ends 30 days after signing in; its access token lasts a day and the site renews it. Not known yet: whether renewing the token also moves the 30 days forward. Test: run `cr-map` again more than a day after the sign-in and compare the session's end date. If it moves, a sign-in lasts as long as Cloudy keeps using it (several times a day). If it does not, the site allows 30 days at most, and Cloudy reminds you in the bell 3 days before it ends (it knows the date). The owner asked for about three months: the only way past the site's own limit would be Cloudy keeping the password and signing in by itself, which this plan does not do (password on the server; a sign-in from a new device can ask for an e-mail code anyway).

### 3.8 What you see

- A switch per campaign on the Campaigns page: **Submit to Content Rewards automatically** (off at first), and **Dry run**: everything except the final Submit, with screenshots, for the trial.
- A **Submissions** page: each post with its campaign, state, message and screenshot, **Try again**, and when Cloudy last reached Content Rewards.
- On a post's page: its submission, and **Submit now** for a post that was missed.
- **Deliveries (owner, 2026-11-26):** each submitted post shows its Content Rewards **submission ID** (from the site's "Payout details", e.g. `bd5d069d-…`), copied with one click. Cloudy reads the ID when it confirms the post on Submissions.
- On the Submissions page: whether Cloudy is signed in, until when; remove the session.
- `cloudy-push status` shows each post's submission state next to its deadline.

### 3.9 Why no Claude API key

An AI step would only help when Content Rewards changes its pages. Then Cloudy stops with a screenshot, you submit by hand that day, and I change the step (usually one word on a button). An AI guessing at clicks on a site that pays you is a worse risk than a stop. Keeping AI out also keeps PLAN §8 ("no AI features inside Cloudy") unchanged.

## 4. Hostinger: the one real unknown

From Hostinger's own pages (read 2026-11-26): the Business plan has 2 CPU cores and 3 GB of memory, and **NPROC 120, which counts every process and thread on the plan**, including your other websites. They also say "Avoid starting extra child processes from your app". They do not mention browsers either way. Chrome is one process here but dozens of threads, so it may fit, or it may push the plan to its limit for a minute. Only a run on your plan can tell.

- **Step 1 result (2026-11-26): passed.** Chrome started in 1.4 s, contentrewards.com loaded without a bot check, and Chrome used at most 550 MB. Three things from it go into the build:
  - the home page took 19.3 s, so each page gets up to 60 s;
  - closing Chrome hung for over 20 s, so the job stops Chrome by force 5 s after asking it to close;
  - 550 MB is a sixth of the plan's memory, so pictures and videos are never loaded, and each run logs its peak memory and threads.
  - CPU hit 100% during the run, with no process or memory limit reached. A plan at its CPU limit runs slower, so the rule in §3.6 matters: Chrome never runs while a post is uploading or publishing. One Chrome run submits every post due at that moment, so there are a few runs a day, not one per post. Not loading pictures and videos also cuts the CPU use.
- **If the test passes:** this plan, as written.
- **If Chrome does not start, or the plan hits its limit:** the submit job connects to a Chrome on a small server of yours instead. `browser/chrome.ts` already supports this (`BROWSER_CDP_URL`); nothing else changes. Options: your **Dallas Nanode** (already paid for, in the US; it would run Chrome behind a login next to the proxy), or a **Hostinger VPS** with Hostinger's one-click Browserless app.
- **If contentrewards.com shows a server a bot check:** no server route will work. The last resort is your PC (the runner of the runs plan, while the PC is on).

## 5. Steps

**Step 1. Chrome test on Hostinger** (you, about 10 minutes, no code). From [browser-test.md](browser-test.md):
1. In the last build log, check the `build-info` line ends with `"browser":{"playwright":"ok","chrome":"ok"}`.
2. Add a temporary cron job, at a quiet time (not near 00:30, 05:30 or 09:00 IST): `node --env-file=<the same .env path as before> <the same folder as before>/dist/browser-check.js`
3. Paste me its whole output (the line that matters starts with `browser-check: RESULT`), then delete the cron job.
4. In hPanel's resource usage page, look for a "process limit reached" (or memory) warning around the time it ran, and tell me.

**Step 2. Content Rewards, once** (you). **Done 2026-11-26:** every channel Cloudy posts from is linked to your one Content Rewards account, and you sign in with an e-mail and password. You type them yourself in the `cr-session` window. Cloudy keeps only the session, never the password, and never signs in by itself: a sign-in from the server could ask for an e-mail code, so an ended session means a bell alert and one `cr-session` run on your PC.

**Step 3. Map what the recording could not show** (me, then you on the PC, about 15 minutes). **Built 2026-11-26:** `cloudy-push cr-session` and `cr-map` (uploader/README.md), with the Content Rewards steps the submit job will reuse in `app/apps/server/src/submissions/content-rewards/` (`site.ts`, `steps.ts`, no step that sends). Tested with real Chrome on a local stand-in of the pages built from the recording: every step works and the stand-in's send button is never pressed. PC-only for now; the files ship with folder 21. **Ran 2026-11-26** (owner signed in from a US connection; cr-map on Social Media Justice: 21 of 21 steps, nothing submitted). Results in [content-rewards-site.md](spec/content-rewards-site.md): a pasted link gets a word-for-word reason when it cannot go in; both YouTube link forms work; a submission is confirmed by its post link on the Submissions page; each submission has an id Cloudy can keep; the site's session lasts 30 days if its renewed cookies are saved back.
- I build two PC commands in cloudy-push (nothing deployed): `cr-session` (§3.7) and `cr-map`.
- `cr-map` opens a campaign page, the Submit clip window with an **old** post link pasted (so the checks show), and Submissions, then saves screenshots and the page structure for me. It **never presses Submit**.
- From that I write the site map (`docs/spec/content-rewards-site.md`): how the checks pass and fail, how a submission card shows its post, whether YouTube links must be `youtube.com/shorts/…` instead of `youtu.be/…`. The "clip submitted" screen is mapped on the first real submission (step 6); success never depends on it, only on Submissions.

**Step 4. Write it down** (me; you review). **Written 2026-11-26:** [ADR 0013](adr/0013-content-rewards-submissions-in-cloudy.md), the [clip-submissions spec v2](spec/clip-submissions.md), and the lines in `CLAUDE.md`, PLAN §3.8 and §8, `campaigns.md` rule 8, ADR 0011 (the `submissions` key scope) and the ADR index (0010 superseded). Waiting on your review. ADR 0013 "Clip submissions run inside Cloudy" (replaces ADR 0010), the clip-submissions spec v2, and the lines in `CLAUDE.md` and PLAN §8 that still describe the PC helper and Haiku.

**Step 5. Build** (me): upload folder 21 and migration 0011. **Built 2026-11-26** as `upload/21-content-rewards-submissions`, on a rebuild of what is on GitHub (folders 1–9, 11–15, 17–20; not 16). It also puts back the Media page's list, which the second folder 20 had dropped from the API table.
- Cloudy: the submissions table (one row per post, with the site's submission ID) and the stored session (with its end date, for the reminder); the submission ID with a copy button on Deliveries; `src/submissions/` outside `engine/` (finder, the steps, the Submissions check); `dist/submit-tick.js`; the campaign switches, the Submissions page, the post's page, Settings → Content Rewards; bell alerts; API (a key with `read` can list submissions).
- PC: `cloudy-push cr-session` and `cr-map`.
- Removed: the parked helper code, helper keys and local migration 0007.
- Tests: the rules of §3.2, one submission per post when two runs race, the states, "check before a second try", the session never in logs or API answers, the steps against local copies of the mapped pages, captcha and sign-in stops, the 15- and 30-minute marks, no Chrome while a post is publishing.

**Step 6. Deploy and trial** (you and me):
1. Upload folder 21; run `migrate.js` once (expect "applied 1 migration(s)").
2. Add the cron job: `node --env-file=<the same .env path> <the same folder>/dist/submit-tick.js`, every minute.
3. Run `cloudy-push cr-session` with your US VPN on.
4. Social Media Justice first, with **Dry run** on for one slot: check the screenshots on the Submissions page.
5. Dry run off: the next post submits itself and shows on Content Rewards' Submissions. Then Tim Chao.

## 6. Choices for you (my recommendation first)

**Answered by the owner, 2026-11-26:** 1 yes (Tim Chao's deadline set to 30 in Cloudy the same day); 2 **the GTA campaigns are included**: Cloudy posts for them, and the owner sets them up in Cloudy with their channels by hand; 3 yes (alert at 15 minutes); 4 yes (no approve-before-post); 5 yes (the risk is accepted for a server too).

1. **Tim Chao's deadline:** set it to 30 minutes in Cloudy, like Social Media Justice. Recommended: yes.
2. **The GTA campaigns from the recording** (gta-tokyo, gta-lauren): if Cloudy still posts for them, each needs its details saved in Cloudy (Content Rewards link, gate, 30 minutes, platforms; Tokyo Girl takes Instagram only). Otherwise leave them out.
3. **Alert time:** 15 minutes after going live. Recommended: yes.
4. **Campaigns approved before posting** (theCUBE-style): not in this version, since none of your campaigns use it now.
5. **The terms:** automated submissions may be against Content Rewards' terms or trip its checks. Cloudy acts at a person's pace, as itself, and stops at any captcha or code. You accepted this risk for the PC helper (ADR 0010); confirm it still holds when the submitting is done from a server.

## 7. Not in this plan

TikTok and X (Cloudy does not post there; you submit those by hand), the demographics approval after a payout (your own step), reading views or earnings back from Content Rewards, and any AI.

---

## Appendix A: your narration (transcribed on your PC)

> Okay, now I'll explain the entire submission process of Content Rewards. First, you'll have to detect when a post is published. So as soon as the state of a post is published, you have to look at the campaign name, which you already know, and then the link of the published post, which you also have. Once you have those things, you have to go over to Content Rewards and go to the campaigns section. Once you're inside the campaigns section, you have to navigate into the campaign of the selected post. In this case it would be this campaign. Once you are here, you have to go and click the Submit clip button and then paste the link of the post which just got published, tick the agreement box and then hit Submit clip. Now what this will do is it will show a clip submitted verification page, and then you can click off. That is the entirety of the clip submission process. Now once that is done, you'll head over to Submissions and see if the post you just submitted shows up in this section. If it does, then the submission was successful, or else you'll have to go and rerun and check on the error that just happened. So this is the process. I want you to implement this live on the Hostinger Node app.

## Appendix B: site map from the recording (v0)

| Page | Address | What is on it |
|---|---|---|
| Your campaigns | `contentrewards.com/c/campaigns` | "Search your campaigns", a card per joined campaign with **View campaign** |
| A campaign | `contentrewards.com/c/campaigns/<id>` | Name, platforms (icons), pay per 1K views, budget, **Submit clip** (top right) |
| Submit clip window | same page | "Post your clip, then come back. You have 30 minutes to submit it."; **Open TikTok** / **Open Instagram**; "N posts can't be submitted ›"; field **Paste a link**; checks "Posted from one of your linked accounts", "Not already submitted to a campaign", "Posted within the last 30 minutes"; box "I've read the requirements and accept that non-compliant clips may be auto-rejected."; **Submit clip** (grey until everything passes) |
| Submissions | `contentrewards.com/c/submissions` | Tabs Clips / Retainer, then Approved / Pending / Rejected / Deleted; "All campaigns" filter; "Newest first"; a card per clip: campaign name, CPM, date, platform icon, the video, views, **View details**, a "⋮" menu |

Still to map (step 3 and the first real submission): the checks with a link pasted, the "clip submitted" screen, where a card shows its post's link, and the sign-in page.
