# Plan: start clipping from Cloudy

*Plan of action, 2026-11-25. Nothing here is built yet. It turns [ADR 0012](adr/0012-campaigns-section-and-pc-runs.md) §4 ("runs") into steps, and adds the owner's corrections of the same day. The owner sets Cloudy up with folders 18 and 19 first; the build starts after that.*

---

## 0. The short version

You start everything from a campaign's page in Cloudy: **Set up** a new campaign, **Make a batch** from a link or a file, answer the questions Claude has, approve the posting times. Claude Code does the work on your PC, and Cloudy shows its progress. When the batch is ready it is scheduled at the campaign's three daily times. When 3 clips are left, the bell tells you, and the same page has the button for the next batch.

Your PC must be on (and signed in to Windows) while Claude makes a batch. Posting never needs it.

**You do not give Cloudy a Claude key.** It goes the other way round:

- Anthropic offers no way for a website to start a session in your Claude desktop app. The documented options are your own typing, Remote Control (driven by you from claude.ai or the Claude app), cloud sessions (which cannot see your PC's files or skills), and the desktop app's scheduled tasks (on a timer, with the app open). What Anthropic does document for unattended work is Claude Code's **headless mode** (`claude -p`), started by a program on the same PC.
- Cloudy cannot reach your PC: it sits behind your home router, and opening a port at home is the one thing ADR 0012 ruled out.
- So a small program on your PC, the **runner**, asks Cloudy every 30 seconds "anything for me?", using a **Cloudy** API key (the kind you already make in Settings → API keys, with one new permission, "Runs").
- When there is a run, the runner starts **Claude Code on your PC** in headless mode, signed in with your own Claude plan (headless mode uses that login by default). No Claude secret on the server, nothing new to pay for; a batch uses your plan's usage like a session you type in.
- (If you would rather pay per use with an Anthropic API key, that key would live on your PC with the runner, encrypted like the Cloudy key, never in Cloudy. Otherwise the runner makes sure no such key is set for Claude, because a key that is set wins over your login in headless mode.)
- Every run is an ordinary Claude Code session on your PC: you can open it in the Claude desktop app afterwards, or while it waits for you.

## 1. Corrections from 2026-11-25 (done first, before any hand-off)

1. **Three posts a day per campaign, not per account.** Each campaign gets its three slots (00:30, 05:30, 09:00 IST) every day on each of its channels. Tim Chao and Social Media Justice both post to the Gigaholics Instagram, so that account gets six a day: at each slot one from each campaign.
   - When two campaigns share an account, their posts go **10 minutes apart** (00:30 and 00:40), so the account never posts two reels in the same minute. *(Confirmed by the owner, 2026-11-25.)*
   - Change: cloudy-push's planner counts the limit per campaign, and keeps any two posts on one account at least 10 minutes apart; `posting-rules.json` gets those two numbers. PC-side only: nothing to deploy. It goes into your local copy at once and into the next upload folder.
2. **No slot is ever skipped for submissions.** The "attended hours" limit stays off for every campaign (it is already off). Submissions will be automated next (the Content Rewards plan), so the posting times never wait for you.

## 2. What you will see in Cloudy

On each campaign's page, a new **Runs** panel:

| Button | What happens |
|---|---|
| **Set up campaign** | For a new campaign: paste the brief and its links. Claude makes the campaign's folder and profile on your PC, then sends the proposed details and its open questions to the campaign's page, where you check and save them (as today, only you change a campaign's details) |
| **Make a batch** | Paste a YouTube or Google Drive link, or pick a video from the campaign's `source` folder on your PC (the runner sends Cloudy the list). Claude makes the clips, checks them, and plans their times |
| **Approve times** | The batch's table of times (IST, UK, US East, US West). One tap schedules it. *(Or switch "Schedule without asking" on for the campaign; see §7)* |
| **Answer** | When Claude needs you mid-run, the run shows the question and the bell tells you; your answer goes back to the same Claude session |
| **Cancel** | Stops the run on your PC. Posts already scheduled stay (cancel them on Deliveries) |

Also on the page: **your PC's status** ("PC online, seen 20 s ago" or "waiting for your PC"), each run's progress lines (e.g. "clip 7 of 20 rendered"), and the result (clips made, posts scheduled). The "3 clips left" reminder opens this page, where **Make a batch** is.

The bell also tells you when a run needs you, finishes or fails.

## 3. What happens on your PC

1. **The runner** (`cloudyy/runner/`, like cloudy-push: Node, no installs, never deployed) starts when you sign in to Windows (a Task Scheduler task, no window) and asks Cloudy for work every 30 seconds. One run at a time.
2. **For a link**, it downloads the video into the campaign's `source` folder first (YouTube with yt-dlp; Google Drive links that are shared "anyone with the link"). A private Drive link fails with a clear message.
3. **It starts Claude Code without a window** (`claude -p "/viral-clip-editing …"`) in the campaign's folder, with a **fixed prompt for that kind of run** that names the clipping skill, and a fixed list of allowed tools (in the clips folder's `.claude/settings.json`). It runs in the mode that **refuses anything outside that list instead of waiting for a click**, so a run never hangs on a permission prompt. Permission checks are never switched off.
4. **It reads Claude's progress** as it works (Claude Code's event stream: each tool it uses, each message) and sends short lines to Cloudy.
5. **When Claude needs an answer**, it ends its turn with the question in plain words; the runner sends it to Cloudy and, once you answer, continues the same Claude session with your answer (headless mode's "resume").
6. **When a run stops part-way** (your PC restarted, your plan's usage limit was reached), the run page offers **Continue**, which resumes the same session where it stopped.
7. **When the batch is done** (posts.json written), the runner does the hand-off itself with cloudy-push: check, plan, send the times table to Cloudy, wait for your approval, then upload and schedule. As today, nothing is posted twice.
8. **Cancel** in Cloudy stops Claude (cleanly first, then by force) and everything it started on the PC.
9. While a run is going, the runner keeps the PC from going to sleep; otherwise it leaves power settings alone.
10. Every run's Claude session is kept on the PC. The run page shows the one command that opens it in the Claude desktop app (`claude --desktop --resume <session>`), to watch what Claude did or to take over by hand.

## 4. Safety

- **Cloudy never sends instructions to your PC.** A run carries only its kind, its campaign and a checked value: a file name from the runner's own list, or an https YouTube or Drive link. The prompt is fixed on the PC. A brief is saved as a file and read as data.
- Your answers to questions come from your own signed-in Cloudy account and reach only your own runner.
- **The runner's key** can read campaigns, take runs and report on them, and post through Cloudy's normal checks; nothing else. Each user's runs go only to a runner holding that user's own key (ADR 0012 §4.6).
- Claude works inside the clips folder with the fixed tool list; it never gets a "skip permissions" switch.

## 5. What gets built

**A. The corrections (§1):** cloudy-push planner and `posting-rules.json`. Tests for the per-campaign limit and the 10-minute spacing. *Built 2026-11-26 (folder 20), with the `campaigns` key scope and `cloudy-push campaign`, which the "Set up campaign" run will use.*

**B. Cloudy, upload folder 21 + migration 0011** (or the next free numbers, if the submissions work lands first; folder 20 and 0010 went to the `campaigns` key scope on 2026-11-26):
- tables for runs and their progress lines; the PC's source-file list per campaign; the runner's last-seen time;
- the "Runs" key permission;
- endpoints: for the browser (start, answer, approve, cancel, list) and for the runner (ask for work, report progress, ask a question, finish);
- the Runs panel on the campaign page, the PC status, the "Make a batch" button on the reminder, and bell notifications for runs;
- tests: who may start and see runs, one runner per user, runs never cross users, a run waits when the PC is off, cancel, questions and answers.

**C. The runner, `cloudyy/runner/`:** the loop, link downloads, starting, resuming and stopping Claude Code, reading its event stream, questions, the hand-off, keeping the PC awake, the Windows start-up task, logs. It uses the `claude` command you already have, not Anthropic's Agent SDK: the SDK is documented for API keys, while the command uses your Claude login. Tests with a stand-in for Claude.

**D. The clipping skill:** a "run" mode: no questions except ones that block the batch (asked in a form the runner can pass on), progress markers, and the hand-off left to the runner.

**E. Trial:** one Tim Chao or Social Media Justice batch started from your phone.

## 6. What you will do once (after it is built)

1. Upload folder 21 and run `migrate.js` once.
2. Install two programs the runner needs and your PC does not have yet (checked 2026-11-25):
   - **Claude Code's command-line version.** The desktop app keeps its own private copy, which a program cannot rely on; Anthropic's Windows installer puts `claude` on your PC. Sign in once if it asks (your desktop app's sign-in may already be there).
   - **yt-dlp**, for YouTube links (`winget install yt-dlp.yt-dlp`).
3. In Settings → API keys, make one key for your PC with Read, Media, Drafts, Schedule, Campaigns and Runs (it replaces cloudy-push's key).
4. In your own PowerShell: `cloudyy\runner\runner.cmd install`, paste the key. It checks steps 2 and 3, then starts with Windows from then on.

## 7. Choices for you (my recommendation first)

1. **Approve the times, or schedule straight away?** Recommended: a per-campaign switch "Schedule without asking", off at first; turn it on once you trust a campaign's batches. The times are always the campaign's three slots, so the table changes little.
2. **One PC key for cloudy-push and the runner.** Recommended: yes, one key.
3. **Later, if you want it:** a queue of links per campaign, and "start the next batch by itself when 3 clips are left", so new clips appear without a tap.

## 8. Not in this plan

Automated Content Rewards submissions: their own plan (v2: Chrome inside Cloudy, no PC program), which you will do next; whichever of the two is built first takes folder 21 and migration 0011. Also not here: TikTok and X posting; running Claude anywhere but your PC.
