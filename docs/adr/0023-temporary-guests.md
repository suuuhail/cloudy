# ADR 0023: Temporary guests, in a demo of their own

- **Date:** 2026-12-30
- **Status:** Proposed. Drafted by an AI session from the owner's plan ([guest-login-plan.md](../guest-login-plan.md)); awaiting the owner's review.
- **Changes:** [ADR 0009](0009-invited-users.md) §1.3 and §5 (open sign-up stays "not built"; a temporary guest is not a sign-up), `docs/PLAN.md` (§1, §3.5, §8, §9), `docs/spec/first-run.md` (§4, §6, §8, §11, §12), `docs/spec/ui.md` (§2, §3.1, §3.3, §3.8), `docs/spec/connectors.md` (§5, §7), [ADR 0013](0013-content-rewards-submissions-in-cloudy.md) §6 with `docs/spec/clip-submissions.md` "A run" step 3 (pretend posts do not hold Chrome back, §8 below), `docs/hostinger-deploy.md`.
- **No engine code changes.** Nothing in `app/apps/server/src/engine/` is touched.

## Context

The owner wants recruiters to try Cloudy without an account: click **Try it as a guest**, write a post, publish it to a pretend platform, and watch Cloudy deal with a lost reply without posting twice.

Four things stand in the way today:

1. **Cloudy's rules say no open sign-up** (`docs/PLAN.md` §1 and §8, ADR 0009 §5), and the database refuses any new user without an invite.
2. **The Sandbox does not work on Hostinger.** It keeps its posts in the website's memory (and in `DATA_DIR/sandbox.json`). The publisher is another program, started by cron, and cannot see them. The settings check therefore refuses `ENABLE_SANDBOX` there.
3. **A 24-hour session would become 30 days.** The sign-in library extends any session that looks overdue against its own 30-day setting, on the next request.
4. **The first account becomes the owner.** A guest on an empty install would own Cloudy.

## Decision

### 1. A guest is not a sign-up

A guest has no email, no password and no way to sign in again. They get a private workspace for 24 hours, with three pretend channels, and it is deleted afterwards. They can never reach a real platform. Open sign-up, where a stranger makes an account that stays, remains something Cloudy does not do.

### 2. Off unless switched on

`ENABLE_GUEST_LOGIN` is off by default. While it is off, the sign-in page looks as before, the start address answers 404, and a guest demo that is still open stops at the next request. Guests also need `ENABLE_SANDBOX`: with that off, guest login counts as off (it never stops the website or the publisher from starting). Switched off, a demo's data stays until its 24 hours are over, and is then deleted as usual (§6).

### 3. Starting a demo

`POST /api/auth/sign-in/anonymous` is the sign-in library's own `anonymous` plugin. Before it runs, Cloudy checks, in this order:

1. Guest login is on, and an owner exists. Otherwise the address answers 404, as if it did not exist.
2. The browser is not signed in to a real account (409). A guest whose demo is still running simply goes on with it. One whose demo has ended starts a new one.
3. On Hostinger: the publisher has run in the last 5 minutes and says it has the Sandbox on too. Otherwise a guest's posts would stay "scheduled" for ever, so no demo starts (503).
4. Fewer than 50 demos exist, and fewer than 10 started in the last minute, all visitors together.

Check 4 is made while the demo's place is taken: one row in the new table `guest`, written under a lock on the owner's row. Two visitors, or two copies of the website, can never both take the last place. A demo that has ended keeps its place until its data is deleted (§6), so however fast demos are started and ended, there is never more than 50 guests' data.

**The database is the backstop.** The trigger `user_insert_guard` accepts a guest user only if an owner exists and a `guest` row for that made-up address has not ended. A guest can therefore never become the owner. Everything else about the trigger is as before.

The workspace and its three channels are made in one transaction, so a failed start can be tried again and there are never six channels. Two example drafts are added after that; if adding them fails, the demo starts without them. A guest's session keeps no IP address and no browser name.

### 4. Every request

A guest's end time is stored in Cloudy's own table and read on every request, on the database's clock. What the sign-in library does with its session does not matter. A guest whose time is up, who has no `guest` row, or whose guest login was switched off gets 401 `guest_demo_ended`. When in doubt, Cloudy refuses.

**What a guest may do is a list; everything else is refused** with 403 `guest_not_allowed`, including endpoints added later. The list lives where the API-key scopes already live, in the shared endpoint table (`guest: true` in `packages/shared/src/api/endpoints.ts`), and is matched by the same code.

| Area | A guest may |
|---|---|
| Me | read |
| Posts | make, read, edit, delete (text only) |
| Deliveries | read, publish now, reschedule, cancel |
| Channels, connectors | read (only the Sandbox) |
| Sandbox feed | read, their own workspace only |
| Notifications | read, mark as read |
| Everything else (campaigns, submissions, media, connecting, platform apps, API keys, users, invites, settings, doctor) | nothing |

Under `/api/auth/` only starting a demo, signing out and reading the session exist for anyone but a real user signing in or up. The library's `delete-anonymous-user`, `change-password` and `revoke-other-sessions` stay unreachable (404), as for every other user.

### 5. Limits

| Limit | Value |
|---|---|
| Demo length | 24 hours |
| Demos at once | 50 (running, or ended and not deleted yet) |
| New demos | 10 a minute, all visitors together |
| Posts per guest | 20 (the two examples are not counted) |
| Text of a post | 2,000 characters. A post to a Sandbox channel also has that platform's own limit of 500, so the 2,000 matter for drafts |
| Time of a post | before the demo ends, a draft's time too |
| Changes | 60 a minute per guest, the same guard API keys have. **Not in the plan**: "delete one to add another" would otherwise let a script make and publish posts without end |

"Text only" is checked by the server: a guest's post cannot carry media, a campaign or platform settings, and Cloudy builds the editor document from the text itself, so nothing else can be stored in it.

**Deleting a post is new, and only guests can do it.** Cloudy never deletes the record of a real post. The plan's limit message ("Delete one to add another") needs it, so `DELETE /api/pieces/:id` exists for guests alone; for anyone else it does not exist (404). It removes the post, its history, its notifications and its copy on the pretend platform in one transaction, and refuses (409) while the publisher is preparing, sending or checking it. At most two deletes run at a time: each needs a database connection of its own, and the host allows only so many.

### 6. Ending a demo

- **Access stops at the end time**, at once. **End demo** in the menu, or switching guest login off, stops it earlier.
- **The publisher deletes the data.** Each run, after publishing, the usual maintenance and letting go of the publisher's lock, removes at most 5 guests whose time is up, and begins no new one after 5 seconds. It uses the same code that deletes an invited user (`auth/remove-user.ts`). It deletes ended demos whether or not guest login is still on, and never a running one.
- **It can never hold posting back.** The next run can already publish while it works. It needs no lock of its own: every step can run twice, so two runs at once do no harm.
- A guest with a post in flight is skipped and tried again next minute. A guest's post that waits for a person ("needs review") does not hold the deletion back: nobody will ever answer, and nothing real is lost.
- An error is logged, the next guest is tried, and publishing goes on. Places taken by a start that failed are forgotten after an hour.
- **Settings → System** says how many guests exist, and warns when one that ended over an hour ago is still there. The Users page does not show guests, so nothing else would tell the owner.

### 7. The Sandbox across two programs

- What the pretend platform holds moves into MariaDB: `sandbox_post` (the posts it accepted) and `sandbox_part` (how often Cloudy asked it to publish, checked after a lost reply, and was told to wait). `DATA_DIR/sandbox.json` is no longer used.
- Every program runs its own copy of the pretend platform over those tables. The connector's requests are answered **inside the same program**: no network, no shared secret, and never through the outbound proxy. Their address (`sandbox.invalid`) cannot exist on the internet, so a program without the Sandbox sends nothing anywhere.
- `ENABLE_SANDBOX` is allowed on Hostinger, still off by default there.
- The publisher's heartbeat file also says whether it has the Sandbox on. The start check (§3) and Settings → System use it.

**The three guest channels:**

| Channel | Behaves | How Cloudy checks after a lost reply |
|---|---|---|
| Demo: reliable | accepts every post | sends again with the same key; the platform gives back the first post |
| Demo: unreliable | **every** post's first request is saved but its reply is lost | reads back the record it named before sending |
| Demo: rate limited | every post's first request is told to wait 30 seconds | as the reliable one |

The last two follow a script instead of chance (`scripted` in the channel's settings), so a visitor always sees them do it. The slow and chaos behaviours are not used: one of their answers can hang for half a minute and hold one of the publisher's four slots.

### 8. Real posts stay on time

The publisher takes the first due post of **every** workspace before anyone's second, and a channel publishes one post at a time (engine.md §6). A guest post is answered inside the program, in milliseconds. "Real posts always first" would need a change to the engine, which this decision does not make.

**Measured** (`test/integration/guest-load.test.ts`, on the development PC, 2026-12-30). A real post was made last and due at the same moment as every guest's. Its request left 1.3 seconds after its time on its own, and 3.0 seconds after it with the most the limits allow: 50 guests with 20 posts each on all three channels, 3,000 posts due at once. Of those, 49 went before it: one of each guest, never a second of anyone's. Every `npm test` runs it with two posts per guest, 300 at once (2.4 to 2.8 seconds), and checks that order, which does not depend on how fast the computer is.

**Submissions to Content Rewards stay on time too.** The submit job looks once a minute, at the full minute, and starts no Chrome while any post is being published in any workspace (ADR 0013 §6). The full minute is also when scheduled guest posts are due, so guests could have kept it waiting past a submission's 30 minutes. A post on a Sandbox channel therefore no longer counts there: the publisher answers it itself, and nothing is uploaded or sent. Real posts hold Chrome back exactly as before.

## Consequences

- **The Sandbox appears for everyone once it is on.** With `ENABLE_SANDBOX` on, the owner and invited users also see the Sandbox in "Connect a channel" and the Sandbox feed in the menu.
- **The migration comes with a short outage.** The website, the publisher **and the submit job** refuse to start until `migrate.js` has run.
- **Migration 0016 assumes 0015 goes first.** 0015 (and ADR 0022) exist only in the owner's own copy and were never pushed. `migrate.js` refuses a file numbered below one that was already applied. If guest login is released first, that file must be renumbered to 0017 before it is merged.
- **Guests use the plan's resources.** At most 50 workspaces with 22 posts each. A guest's posts are text, so they use no disk.
- **A big crowd shows on the health page.** The publisher gets through about 30 pretend posts a second. If hundreds are due at the same minute, `/api/healthz` can say "due and unclaimed" for a minute or two. Real posts are not affected.
- **Busy guests can slow the website for a moment.** Measured on the development PC: five guests who used up their minute's 60 changes at once made the owner's own requests take up to 1.2 seconds, for about two seconds. Publishing is another program and does not notice.
- **One visitor can fill the demo.** 10 starts a minute and 50 places are shared by everyone, so somebody who keeps starting demos can keep others out. They see "The guest demo is full right now." The owner and the invited users notice nothing.
- **The button appears a moment after switching on:** on Hostinger only once a publisher run has said that it has the Sandbox on.
- **A guest's data exists for a few minutes after the demo ends**, until the publisher deletes it. Nobody can reach it in that time through a guest session. The owner can read the database, as with every user.
- **Database backups keep a deleted guest** for as long as the backup is kept. A guest gives no personal details, but may type some into a post.
- **Posts from an older development Sandbox are not carried over.** Locally, posts in `sandbox.json` no longer show in the feed.
- **Guests are left out of the Users page**, and the owner's actions there answer 404 for a guest.

## Alternatives considered

- **The publisher calls the website's Sandbox over HTTP.** Rejected: it needs a shared secret, depends on the website being awake, and could send pretend traffic through the outbound proxy.
- **One shared demo account.** Rejected: visitors would see and disturb each other's posts, and one of them could fill it.
- **Shortening the guest's session to 24 hours.** Rejected: the sign-in library extends it to 30 days on the next request.
- **A second permission system for guests.** Rejected: the API keys already have an "allowed endpoints" list; guests use the same one.
- **Marking a guest's posts as deleted instead of deleting them.** Rejected: "everything you make is deleted after 24 hours" should be true, and rows of 50 guests a day would add up.

## Where it is built

- **Database:** `app/apps/server/src/db/migrations-mariadb/0016_guest_demo.sql` (`user.isAnonymous`, `guest`, `sandbox_post`, `sandbox_part`, the new `user_insert_guard`).
- **Shared:** `app/packages/shared/src/guest.ts` (every limit and message), `api/endpoints.ts` (what a guest may call).
- **Server** (`app/apps/server/src/`): `auth/guests.ts` (a place in the demo, its end), `auth/guest-workspace.ts` (the three channels), `auth/guest-posts.ts` (examples, the 20 posts, delete), `auth/guest-cleanup.ts`, `auth/remove-user.ts`, `auth/index.ts`, `api/guest-auth.ts` (start, sign out), `api/guest-rules.ts` (text only, text length, time), `api/middleware.ts`, `api/routes/`, `connectors/sandbox/`, `connectors/outbound.ts`, `connectors/http.ts`, `cron/publisher.ts`, `runtime/heartbeat.ts`, `submissions/store.ts`, `cli/guest-login-check.ts`.
- **Web** (`app/apps/web/src/`): `lib/guest.ts`, `lib/query.ts`, `router.tsx`, `features/auth/AuthScreen.tsx`, `features/shell/GuestBanner.tsx` and `AppShell.tsx`, the composer, the calendar, the deliveries and the Sandbox feed.
- **Tests:** server `test/integration/guest-login`, `guest-hosted`, `guest-access`, `guest-limits`, `guest-cleanup`, `guest-cleanup-publisher`, `guest-load` and `sandbox-two-programs.test.ts`, `test/engine/sandbox-store` and `sandbox-stored.test.ts`, `test/unit/http-local.test.ts`; web `guest-demo.test.tsx` and `lib/guest.test.ts`.
