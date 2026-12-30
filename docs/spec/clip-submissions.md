# Clip submissions

*Status: v4.3, 2026-12-30, proposed with [ADR 0023](../adr/0023-temporary-guests.md): in step 3 of a run, a post on a Sandbox channel no longer holds Chrome back. v4.2, 2026-12-06, proposed with [ADR 0021](../adr/0021-chrome-runs-while-a-post-waits-for-its-recheck.md) (the owner: "Yes, allow it"): in step 3 of a run, a delivery `publishing` that only waits for its recheck (an `unknown` attempt on one of its parts) no longer holds Chrome back. v4.1, 2026-12-05, proposed (written by an AI session with the fix for the incident of 2026-12-04; awaiting the owner's review). From 2026-12-04 a post cancelled during the proxy outage kept an `unknown` attempt; the code counted it as posting under way, so Chrome never started again and every later submission was missed without a try or a reason. v4.1: step 3 of a run says what "an attempt in flight" is (outcome `dispatching`, engine.md §9; an `unknown` attempt never holds Chrome back); a submission not tried in a minute carries a note saying why, and a missed one keeps the last thing said; a campaign page's **Submit clip** that cannot be pressed is a window Cloudy does not recognise; a try that broke off keeps a screenshot, and a pressed one whose check keeps breaking off asks a person after its 10 minutes; a replaced first part's link is never submitted. For the owner to decide: the notes' words, and whether a stall of over 30 minutes should ring the bell (today it is a warning in the submit job's log, once an hour). v4, 2026-11-29, proposed with [ADR 0017](../adr/0017-facebook-content-rewards-submissions.md) (Facebook posts are submitted too: rule 2, the missed rule, step 1, data; and corrections to the States table, which v3 described differently from the code). v3, 2026-11-28, proposed with [ADR 0016](../adr/0016-content-rewards-window-fallbacks.md) (more than one way to find each part of the submit window; a window Cloudy does not recognise is tried again before a person is asked). v2, 2026-11-26, proposed with [ADR 0013](../adr/0013-content-rewards-submissions-in-cloudy.md), which replaces ADR 0010 and this spec's v1 (a helper on the user's PC, never built). Written from first principles for Cloudy. The site's pages: [content-rewards-site.md](content-rewards-site.md).*

## Purpose

When a post of a Content Rewards campaign goes live, Cloudy submits its link to that campaign on contentrewards.com and checks that it went in, within the site's 30 minutes. Cloudy does it itself, from a cron job, with a Chrome of its own and the user's saved Content Rewards session.

Nothing here changes what is published, when, or the state of a delivery. The engine never reads any of it.

## Words

| Word | Meaning |
|---|---|
| **Campaign link** | The campaign's page on Content Rewards, kept in the campaign's details (`details.submitUrl`, ADR 0012): `https://contentrewards.com/c/campaigns/<id>` |
| **Submission** | One post's submission to its campaign (`clip_submission`). One per delivery, ever |
| **Session** | The user's signed-in Content Rewards session (the site's cookies and stored data), made on the PC with `cloudy-push cr-session` and kept encrypted (`marketplace_session`) |
| **Run** | One pass of the cron job `dist/submit-tick.js`, with one Chrome, submitting everything due |
| **Site id** | Content Rewards' own id for a submission ("Copy Submission ID" in its Payout details) |

## When a post becomes a submission

A delivery becomes a submission when **all** of these hold:

1. its state is `published`, its `verification` is `verified`, and its first part has a link (`part.permalink`); a first part `replaced` by a new one ("It's not there, publish now" on a natively scheduled post) is history, and the new one's link is the one submitted;
2. its channel is Instagram, YouTube or Facebook (a Page, ADR 0017), and its campaign's details set that platform to "Cloudy posts it" (the details' Platforms are the platforms the campaign pays on);
3. its piece's campaign is not removed (Active or Stopped alike: the Active switch is not read here, so posts of a Stopped campaign that still go out are submitted too; owner, 2026-11-26) and has details with marketplace "Content Rewards", a campaign link that is a Content Rewards campaign page, and the gate "link submitted after posting";
4. the campaign's **Submit automatically** switch is on (`campaign.auto_submit_from` is set) and the delivery went live (`delivery.published_at`) at or after that moment;
5. it has no submission yet (unique on workspace and delivery).

Rule 4 keeps old posts from being sent when the switch is first turned on. **Submit now** on a post's page queues one by hand: it skips rule 4, not the others, and only while the post's deadline has not passed.

A post Cloudy first finds after its deadline is recorded as `missed`, with its alert. **Facebook** (ADR 0017 §6): except a post that went live before migration 0013 finished on this install (`schema_migrations.finished_at`, when Cloudy began to submit Facebook); that one is left out, with no row and no alert, so the reels of the days before the release never turn into missed alerts. A Facebook post that went live after it is missed with its alert like any other.

A submission keeps a copy of what it needs (campaign link, platform, post link, live time, deadline), so later changes to the campaign do not change one already made. Submissions are made by the run (below), never by the engine.

**Deadline** = live time + the campaign's "submission deadline in minutes" (`details.submitWithinMinutes`; 30 when not set, the site's own limit).

## States

| State | Meaning | Next |
|---|---|---|
| `waiting` | Due now, or at `next_try_at` | `working`, `missed` (its deadline passed before a try) |
| `working` | A run holds it until `claimed_until` (5 minutes) | `sent`, `done`, `rehearsed`, `needs_you`, `failed`, `missed` (the site says it is too late), `waiting` (a temporary problem, or a submit window Cloudy did not recognise: tried again 2 minutes later) |
| `sent` | The send button was pressed; the post is not yet seen on Submissions. Checked every minute while the session is signed in, never pressed again | `done` (seen), `needs_you` (still not seen 10 minutes after the press; **Try again** refuses it, since Cloudy already pressed once). While the session is signed out it stays `sent`, unchecked, until a new sign-in |
| `done` | Its link is on the Submissions page. The site id is kept when found | none |
| `rehearsed` | Dry run: every step but the final press worked | none (a dry run is never sent) |
| `needs_you` | A person is needed: signed out, a code, a captcha, a page Cloudy still does not recognise after 4 tries, or a pressed post never seen on Submissions (the 15-minute mark only rings the bell; it changes no state) | `waiting` by **Try again** (before the deadline, and never for one Cloudy already pressed) |
| `failed` | The site refused the link, with its reason (for example "This clip is already in *another campaign*. A clip can only earn once.", or not from a linked account) | `waiting` by **Try again** (before the deadline) |
| `missed` | The deadline passed before it was done | none |

A `working` submission whose claim ran out goes back to `waiting`; its `attempts` count goes up, and the next try **checks first** (below). A try that ends `waiting` after 4 attempts becomes `needs_you` (a claim that runs out is released without that check, so a run that keeps dying is tried until its deadline and ends `missed`). A `sent` one is never released to `waiting`: a run that breaks off after the press leaves it `sent`, to be checked (v4 corrects v3, which said a `sent` one went back to `waiting`; the code never did).

## A run

The cron job `dist/submit-tick.js`, every minute:

1. Takes the database lock `cloudy_submit_run` (none taken: another run is going; stop). Keeps its connection busy every few seconds.
2. Makes the submissions that are due (rules above), and marks `missed` the ones past their deadline. A missed one keeps the last thing a try or a run said about it: "The submission window closed before it could go in. Last: …" (also when a try finds the deadline passed).
3. Stops without starting Chrome when nothing is `waiting` and due, or when any delivery is `publishing` or any part has an attempt in flight: outcome `dispatching`, a request on its way, a send or an upload at commit time (engine.md §9). An `unknown` attempt is not in flight: its request is over and it waits for a check or for a person, and a cancelled delivery keeps it for ever, so it never holds Chrome back. Nor does a delivery `publishing` with an `unknown` attempt on one of its parts: it only waits for its recheck, and the engine sends nothing else for it meanwhile (engine.md §10, I5). The recheck of every platform Cloudy posts to only asks the platform (ADR 0021; a unit test fails if a platform's connector would recheck by sending again). The resend after a recheck that found nothing is an attempt in flight again, and that delivery holds Chrome back again from the end of its recheck. A post on a Sandbox channel never holds Chrome back (ADR 0023 §8): the publisher answers it itself, with nothing uploaded and nothing sent, and the guests of the demo could otherwise keep submissions waiting past their window. Posting comes first; the next minute tries again. Meanwhile each due `waiting` submission carries "Held back: a post was being uploaded or published, and posting comes first." (it names no post: what holds Chrome back may be another workspace's), and the submit job's log says what Chrome waited for and since when (a warning once an hour after 30 minutes).
4. Per workspace with something due: opens its session. A workspace without a session, or with one the site signed out, gets its submissions `needs_you` ("Sign in to Content Rewards again: `cloudy-push cr-session`").
5. Starts Chrome (pictures and video never loaded), and handles the due submissions oldest deadline first, one at a time, each claimed before its first step.
6. After each submission saves the session the site renewed (encrypted again), and its end date.
7. Stops after 4 minutes in all, whatever is left (the next minute goes on). Closes Chrome, and stops it by force after 5 seconds.

## The steps of one submission

From the owner's recording and the site map; things are found by their words (`src/submissions/content-rewards/`). Each part of the submit window can be found in more than one way: the way of 2026-11-26 first, the others only when it finds nothing, only inside the window, and only when exactly one part matches (ADR 0016; the ways are listed in [content-rewards-site.md](content-rewards-site.md#how-cloudy-finds-each-part)):

1. **Check first.** Open Submissions. If a link there holds the post's id (Instagram code, YouTube video id, Facebook video id): `done` (with the site id when its details show it; `done` all the same when they do not open). For a `sent` submission this is the only step until it is seen or 10 minutes pass.
2. Open the campaign link. A sign-in page, a code, a captcha or a bot check: stop the run, `needs_you`.
3. Press the campaign page's **Submit clip** (only when it is the one control with those words and no submit window is open), and wait up to 15 s for the window's link field. A **Submit clip** that cannot be pressed (greyed out, or covered by something) is a window Cloudy does not recognise, below, with what stood in the way.
4. Note the window's words, then paste the post link into its link field. Never press Enter. A field that does not hold the link after it is filled in gets it typed key by key, once.
5. Read the window. Its red reason, if any, decides; a line the window showed before the link went in is never the reason:
   - "already in *this* campaign": `done`;
   - "already in *another* campaign": `failed`, with the reason word for word;
   - "can be submitted for N minutes after posting": `missed`;
   - other words that read as a refusal ("not", "isn't", "already", "invalid", "error" …): `failed`, word for word;
   - any other words: not a refusal until the send button agrees (step 7).
6. Tick the agreement box.
7. If the window's own **Submit clip** is still greyed out after up to 10 more seconds: `failed` with the window's words (a reason from step 5 when there was one).
8. Dry run: close the window (Escape), `rehearsed`, keep the screenshot. Otherwise press **Submit clip** and mark `sent` at once (before anything else can fail).
9. Close whatever the site shows next (Escape), then step 1. Seen: `done`.

**A window Cloudy does not recognise** (steps 3, 4, 6 or 7: no link field, a box that will not tick, not exactly one send button, or not exactly one **Submit clip** on the campaign page, or one that cannot be pressed): nothing is pressed; the submission goes back to `waiting` with what Cloudy saw, and the next run tries it again from step 1, 2 minutes later. After its 4th try it is `needs_you` ("Tried 4 times without success. Last: …").

Every stop keeps a screenshot of the page (in the data folder, 14 days) and the page's words in the message. So does a try that broke off (Chrome or the page failed): the submission keeps the error's first line, and the submit job's log adds what stood in the way. A pressed one whose check keeps breaking off is never pressed again; once its 10 minutes are up it is `needs_you` ("Cloudy pressed Submit clip at …, but the post never showed …").

**Notes of a run.** A due `waiting` submission a run did not try carries one note, the latest: "Held back: …" (step 3 of a run); "Cloudy's Chrome could not start or open a page on the server (the submit job's log says why)." when Chrome cannot start, or cannot open a page for its workspace (the reason may name the server's folders, so it stays in the log; one workspace's page that fails does not stop the others, and its session is not saved back); or "Not tried: Cloudy's Chrome stopped or ran out of time before it got to this one." when the run's 4 minutes ran out or a check stopped it first. A newer note replaces an older one; a message a try left is never replaced. **Try again** starts with no message.

## Alerts (the bell)

| When | Says |
|---|---|
| 15 minutes after going live, not `done` | "<campaign>: <post> is not submitted yet" with the post link and the campaign link, to submit by hand |
| `needs_you` or `failed` | the reason |
| `missed` | "<campaign>: <post> missed its submission deadline" |
| The session is signed out | "Sign in to Content Rewards again" (once until a new session arrives) |
| 3 days before the session's end date | "Your Content Rewards sign-in ends on <date>" |

## The session

- Sent from the PC (`cloudy-push cr-session`, key scope `submissions`, or the signed-in browser). Checked (site, shape) and kept encrypted with the vault, like channel tokens. Never returned by any endpoint, never logged.
- Opened only inside a run, only for contentrewards.com.
- Its **end date** is the latest end of the site's session cookie (`__Host-cr-session`), refreshed after every run.
- Removing it (the Submissions page) stops submissions for that workspace; waiting ones become `needs_you` on the next run.

## API

Users with Campaign tools; 404 for anyone else, as for the Campaigns section.

| Method and path | Who | Body | Result |
|---|---|---|---|
| `GET /api/clip-submissions` | browser; key `read` or `submissions` | | `{ items, session, lastRunAt }`: the latest 200, newest first. `session` is `{ savedAt, endsAt, signedOutAt, lastUsedAt } \| null`, never its cookies |
| `POST /api/clip-submissions` | browser | `{ deliveryId }` | 201 `{ submission }`: Submit now; 409 `already_queued`; 422 with the rule that fails (`deadline_passed` among them) |
| `POST /api/clip-submissions/:id/retry` | browser; key `submissions` | | `{ submission }`: a `needs_you` or `failed` one back to `waiting`; 422 `deadline_passed`, and 422 `not_submittable` for one whose send button Cloudy already pressed |
| `GET /api/clip-submissions/:id/screenshot` | browser | | `image/png`: what Content Rewards showed at the last stop; 404 when there is none |
| `PUT /api/campaign-details/:id/auto-submit` | browser | `{ on: boolean, dryRun: boolean }` | `{ campaign }`. Turning on sets `auto_submit_from` to now |
| `PUT /api/marketplace-session` | browser; key `submissions` | `{ site: 'contentrewards.com', state }` | `{ session }` (dates only) |
| `DELETE /api/marketplace-session` | browser | | 204 |

A delivery in the API (list and detail) gains `submission: { state, siteId, message } | null`.

## Screens

- **Campaigns → a campaign:** "Submit automatically" and "Dry run" switches, shown only when its marketplace is Content Rewards with a campaign link and the gate "link submitted after posting".
- **Submissions** (menu, after Campaigns): each submission with post, campaign, state, message and screenshot; **Try again**; the submission ID with a copy button; the last run; the saved sign-in with its end date (amber in its last 3 days) and **Remove**.
- **Deliveries:** a submitted post shows its **site id**, with a copy button (one click copies it). The post's page shows its submission and **Submit now** while allowed.

## Data

- `clip_submission (workspace_id, id, delivery_id, campaign_id, platform (`instagram`, `youtube` or `facebook`), post_url, campaign_url, state, dry_run, attempts, message, screenshot, site_submission_id, live_at, deadline_at, next_try_at, claimed_until, sent_at, confirmed_at, alerted_at, finished_at, created_at, updated_at)`, unique `(workspace_id, delivery_id)`, composite foreign keys to the delivery and the campaign.
- `marketplace_session (workspace_id, id, site, secret, ends_at, saved_at, last_used_at, signed_out_at, reminded_at)`, unique `(workspace_id, site)`; `secret` is vault-encrypted.
- `campaign.auto_submit_from` (nullable time) and `campaign.auto_submit_dry_run` (boolean).
- All are tenant tables: `workspace_id` on every row and in every query, and the workspace rules apply.

## Tests

- A post becomes a submission only when every rule holds (a Facebook reel of a campaign that sets Facebook to "Cloudy posts it" included, one whose campaign does not excluded); one per delivery when two runs race; switching on never picks up older posts; Submit now within the deadline only.
- States move only as the table says; `sent` is never pressed again without the check; a claim that runs out returns with a higher attempt count; the fourth attempt ends `needs_you`; deadlines make `missed`.
- A run starts no Chrome when nothing is due, a post is publishing or a request is on its way, and never waits for an `unknown` attempt (a post cancelled after one, as on 2026-12-04) or for a post publishing that only waits for its recheck (another post publishing, and the resend, still hold it back; since when counts from the end of the recheck; no platform's connector rechecks by sending again), nor for a post on a Sandbox channel, however long it takes (a real one next to it still holds it back); since when is the oldest of them; runs never overlap; the 4-minute limit. The notes: on due `waiting` submissions only, the latest one kept, never over a try's message; a missed one keeps the last (cut to the column); a run that stops before a submission, Chrome that cannot start (no server folder in the note), and one workspace whose page fails while another's submissions go in. A greyed-out campaign-page **Submit clip** is tried again with its reason and a screenshot, never pressed; a post on Submissions whose details do not open is still done; a try that breaks off keeps a screenshot; a pressed one whose check keeps breaking off asks a person after 10 minutes; a replaced first part's link is never submitted, by the job or by Submit now.
- The steps, against the local stand-in of the site (`test/helpers/content-rewards-standin.ts`): done when already on Submissions; the reasons; greyed-out send; dry run never presses; the send button pressed exactly once otherwise; sign-in page and bot check stop the run.
- The other kinds of window (ADR 0016), on the stand-in: the window of 2026-11-27 goes through every step and its campaign card is never a reason; a field found by its name, by a hint that is a link, or as the window's only text box; a send button named "Submit" or the only submit-type button; a send button made pressable seconds after the tick is waited for; a window with no field is never pressed, is tried again on the next run, and is `needs_you` after 4 tries. The window of 2026-11-26 still passes every earlier test unchanged.
- The session: never in an answer, a log or an error; encrypted at rest; signed-out and end-date alerts.
- Keys: `submissions` and `read` can do only what the table says; another workspace's submissions are never seen.
- Nothing in the engine changes.
