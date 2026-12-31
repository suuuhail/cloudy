# Cloudy guest login: what the merge will look like

A build plan for Claude Code. It shows the finished feature, the merge, the files, the steps and the checks.

**Where the facts come from.** I had no access to the code while writing this. I used records of earlier Claude Code sessions on Cloudy (16 November to 6 December 2026, plus a short look on 29 December), and the published source of Better Auth 1.7.20, the sign-in library Cloudy used in November.

- **[seen]** means it appears in those records. It may have changed since.
- **[proposed]** means it is my design or my guess. Claude Code must check it against the repo before using it.

---

## 0. Corrections after reading the code (2026-12-30)

The plan below is as it was written. This table says what the repository (GitHub `main` at `568bd58`) turned out to be, and what was built instead. The decision itself is [ADR 0023](adr/0023-temporary-guests.md).

| Plan | What the code says | What was done |
|---|---|---|
| Trap 1: `CLAUDE.md` says "Do not build open sign-up" | It has no such line. The rule is in `docs/PLAN.md` §1 and §8 and in ADR 0009 §5 | Those got the new wording. `CLAUDE.md` gets one line about guests; it is not on GitHub, so that line is only in the local copy |
| Trap 2: where the Sandbox keeps its data | In the website's memory, copied to `DATA_DIR/sandbox.json`. The settings check refuses `ENABLE_SANDBOX` on Hostinger | Stored in MariaDB, as planned |
| Trap 5: "both programs" | There are three: the submit job (`dist/submit-tick.js`) also refuses to start while a migration is pending | The runbook names all three |
| Next free numbers | GitHub ends at migration 0014 and ADR 0021. The owner's own copy has a migration **0015** and an ADR 0022 that were never pushed | This is migration **0016** and ADR **0023**. 0015 must go live first, or be renumbered (see the deploy notes) |
| §5: `helper.ts` | It is not on GitHub | Nothing to do |
| §5: route files added since | `campaign-details.ts` and `clip-submissions.ts` | A guest may use neither |
| §5: a file that streams live events | There is none; the screens ask again every few seconds | Nothing to do |
| §5: `pieces.ts`, "delete" | Cloudy had no way to delete a post | A delete for guests only; for everyone else it still does not exist |
| §5: extend the API-key list | Possible: the scopes are in the shared endpoint table | One table and one matcher, with a second mark (`guest`) next to `keyScope` |
| Limits: text length 2,000 | A Sandbox post may have 500 characters | Both apply: 500 for a post to a channel, 2,000 for anything a guest saves |
| Limits: posts per guest 20, "delete one to add another" | That alone lets a script publish without end | One more limit: 60 changes a minute per guest, the guard API keys already have |
| §5: do real posts go first? | The publisher takes the first due post of every workspace before anyone's second | No engine change. Measured: with 3,000 guest posts due at the same moment, a real one left 3.0 seconds after its time instead of 1.3 |
| Not in the plan | The Content Rewards job starts no Chrome while any post is being published, in any workspace. Guests could have kept it waiting past a submission's 30 minutes | Posts on Sandbox channels no longer count there (ADR 0023 §8) |
| Not in the plan | Guests are not on the Users page, so the owner would not see it if ended demos were not deleted | Settings → System counts them and warns |
| §6: `sandbox_post` sketch | No place for how often Cloudy asked to publish or was told to wait | A second small table, `sandbox_part` |
| §4: "Sandbox works" | A settings error would stop the website and the publisher from starting | Guest login simply counts as off, with a warning in the log and in Settings → System. On Hostinger a demo starts only when the publisher says it has the Sandbox on |

---

## 1. The feature in one minute

A recruiter opens cloudy.vernatix.com, clicks **Try it as a guest**, and lands in a working Cloudy. No email, no password. They write a post, publish it to a pretend platform and watch Cloudy handle a dropped reply without posting twice.

| Guests can | Guests cannot |
|---|---|
| See the dashboard, calendar and deliveries | Upload images or video |
| Write, edit, schedule and cancel text posts | Connect YouTube, Instagram, Facebook or LinkedIn |
| Publish to three Sandbox (pretend) channels | Open settings, users, invites or API keys |
| See the Sandbox feed and each post's history | See anyone else's posts, including other guests' |

**Four choices I made for you.** Change them here before you start building:

1. Each guest gets a private workspace that lasts 24 hours.
2. Text posts only.
3. At most 20 posts per guest and 50 guests at a time.
4. It ships switched off. Merging changes nothing for visitors until you turn it on.

---

## 2. What people will see

**Sign-in page** (`AuthScreen.tsx` [seen])

```
            Cloudy
   Email     [                    ]
   Password  [                    ]
             [      Sign in       ]

   ------------- or -------------

        [  Try it as a guest  ]
   No account needed. Posts go to pretend
   channels, and everything you make is
   deleted after 24 hours.
```

The button is missing, not greyed out, when guest login is off.

**Inside, as a guest**

```
 +--------------------------------------------------------------+
 | Guest demo. Nothing here reaches a real platform.  23 h left |
 +--------------------------------------------------------------+
 | Dashboard  |  Write a post                                   |
 | Compose    |  [ Hello from a guest...                      ] |
 | Calendar   |                                                 |
 | Deliveries |  Post to                                        |
 | Sandbox    |  [x] Demo: reliable                             |
 |   feed     |  [x] Demo: unreliable                           |
 |            |  [ ] Demo: rate limited                         |
 | End demo   |                                                 |
 |            |  [ Publish now ]   [ Schedule ]                 |
 +--------------------------------------------------------------+
```

**Sandbox feed: the screen that sells the project**

```
 Demo: unreliable      "Hello from a guest"      Published 14:02
 Posts sent: 1     Checks after a lost reply: 2     Duplicates: 0
```

The numbers are an example. The point is that when a reply is lost, Cloudy checks what happened and never sends the post again.

**Messages**

| When | Text |
|---|---|
| Demo is full | The guest demo is full right now. Please try again in an hour. |
| Demo has ended | Your guest demo has ended and its posts were deleted. You can start a new one. |
| Post limit reached | Guests can make 20 posts. Delete one to add another. |
| Time is after the demo ends | Pick a time before your demo ends. |

---

## 3. Read this before building: five traps

These are the points most likely to break the feature or the live site.

### Trap 1: Cloudy's own rules forbid open sign-up
`CLAUDE.md` says "Do not build open sign-up" and ties it to ADR 0009 [seen]. Claude Code may rightly refuse. **The first commit is therefore a decision record** saying a guest is not a sign-up: it is temporary, has no password, reaches no real platform and is deleted. `CLAUDE.md` and `docs/PLAN.md` section 8 get matching wording.

### Trap 2: the Sandbox cannot work on Hostinger yet
On Hostinger, Cloudy is two programs [seen]:

| Program | Started by | Job |
|---|---|---|
| `dist/server.js` | Hostinger | The website and API |
| `dist/engine-tick.js` | Cron, every minute | The publisher |

The Sandbox lives inside the website's process and is protected by a key made fresh at each start [seen]. The publisher is another process, so it has neither the key nor, as far as I can tell, the data. Prompt 0 checks where the data is kept. The code refuses to turn Sandbox on there [seen].

**Fix [proposed]:** store Sandbox posts and their check counts in MariaDB, and let each program run its own copy of the Sandbox app in memory over that shared table. The connector calls the app directly, with no network trip.

**Not this:** having the publisher call the website over HTTP. That adds a shared secret, depends on the website being awake, and could send pretend traffic through your US proxy.

### Trap 3: a 24-hour session will quietly become 30 days
Cloudy's sessions last 30 days and refresh daily [seen]. Better Auth decides whether to refresh by comparing the expiry with those settings. A session cut to 24 hours looks overdue, so it is extended to 30 days on the next request. I confirmed this in the 1.7.20 source.

**So store the guest's end time in Cloudy's own table** and check it on every request.

### Trap 4: a guest must never become the owner
The first account on an install becomes the owner [seen]. If guest login ran on an empty database, a visitor would own Cloudy. Guest login must refuse unless an owner already exists.

### Trap 5: the merge stops Cloudy until you run the migration
Both programs refuse to start while a migration is pending [seen]. That is a safety feature, and also the likeliest cause suggested for November's outage. You cannot run the migration early either, because the old code refuses to start when it finds one it doesn't have. **Expect a few minutes offline**, and follow section 9 exactly.

---

## 4. How it works

### Starting a demo
1. The browser sends `POST /api/auth/sign-in/anonymous`. This comes from Better Auth's `anonymous` plugin.
2. Before Better Auth runs, Cloudy checks four things: guest login is on, Sandbox works, an owner exists, and fewer than 50 guests are active.
3. The existing `user.create.before` hook [seen] writes a row to a new `guest` table with the end time.
4. The database trigger `user_insert_guard` [seen] normally accepts a new user only with a claimed invite. It gets one more accepted case: an anonymous user with a matching `guest` row.
5. The existing after-hook makes a private workspace [seen]. It then adds three Sandbox channels and two example drafts.
6. The browser gets a normal session cookie and opens the dashboard.

If step 5 fails, Cloudy already retries the workspace on the next request [seen]. Adding the channels must be safe to run twice, so a retry cannot create six.

### Every request after that

```
request
  -> is there a session?                      no  -> 401
  -> is this user a guest?                    no  -> carry on as today
  -> is guest login still on?                 no  -> 401 "demo has ended"
  -> has the guest's end time passed?         yes -> 401 "demo has ended"
  -> is this endpoint on the guest list?      no  -> 403 guest_not_allowed
  -> does the row belong to this workspace?   no  -> 404 (as today)
  -> is the guest within their limits?        no  -> 409 or 422
  -> do it
```

A guest user with no `guest` row counts as ended. When in doubt, refuse.

### Ending a demo
Access stops at the end time. The website must do no background work [seen], so the cron publisher deletes the data:

1. Publishing always goes first.
2. Then it deletes a few expired guests per run, using the existing code in `auth/remove-user.ts` [seen].
3. A guest with a post in flight is skipped and tried again next minute.
4. An error here is logged and never stops publishing.

---

## 5. What a guest may call

**The rule is a list of what is allowed. Everything else is refused**, including endpoints added next year. API keys already work this way, with each key limited to the endpoints its scopes allow [seen], so extend that code instead of building a second system.

The files are in `app/apps/server/src/api/routes/` [seen, 21 November]:

| Route file | Guest access |
|---|---|
| `me.ts` | Read only |
| `pieces.ts` (posts) | Create, read, edit and delete, within limits |
| `deliveries.ts` | Read, publish, reschedule, cancel |
| `channels.ts` | Read only |
| `sandbox.ts` | Read the feed, own workspace only |
| `notifications.ts` | Read and mark as read |
| `campaigns.ts` | None |
| `media.ts` | None |
| `connect.ts` | None |
| `app-credentials.ts` | None |
| `api-keys.ts` | None |
| `helper.ts`, if it's on GitHub | None (it uses its own key, so check it separately) |
| `users.ts` (and invites) | None |
| `system.ts` | None |
| `password-reset.ts` | Unchanged; it is public and needs a code |

Also check any route file added since then, and whichever file streams live events.

**A gap to test:** paths under `/api/auth/` skip the normal session check [seen], so the guest list does not protect them. Only `sign-in/anonymous`, `sign-out` and `get-session` should do anything for a guest. Test `change-password` and `revoke-other-sessions` directly.

### Limits [proposed]

| Limit | Value | Reason |
|---|---|---|
| Demo length | 24 hours | Long enough for a recruiter to come back |
| Active guests | 50 | Protects a small hosting plan |
| New guests | 10 a minute, all visitors together | Cloudy's notes say visitors can share one counter when the server has no trusted client address |
| Posts per guest | 20 | Enough to explore |
| Text length | 2,000 characters | Stops storage abuse |
| Scheduled time | Before the demo ends | A later post would never go out |

**Your real posts share the publisher with guest posts.** Claude Code must check how jobs are picked up. Real posts should go first, or guest work should be capped per run. Leave the `slow` and `chaos` Sandbox behaviours [seen] out of the guest channels.

**Make the demo dependable.** The `flaky` behaviour may fail at random, so a recruiter might see nothing happen. On **Demo: unreliable**, the first post should always lose its reply.

---

## 6. The merge at a glance

**Branch:** `guest-login`  **Into:** `main`  **Migrations:** 1  **New settings:** 1

### Commits, in order

| # | Commit | What it leaves you with |
|---|---|---|
| 1 | Decision record: temporary guests | Rules updated, no code |
| 2 | Sandbox storage in MariaDB | Sandbox works across two programs |
| 3 | Guest accounts, off by default | Guests can be created in tests |
| 4 | Guest permissions and limits | Every other endpoint refuses guests |
| 5 | Guest clean-up in the publisher | Expired guests disappear |
| 6 | Guest screens | Button, banner, countdown, feed |
| 7 | Deploy notes | The runbook lives in the repo |

### Files

`src/` paths are inside `app/apps/server/`. The rest start at the top of the repository.

| File | Change |
|---|---|
| `docs/adr/00NN-guest-demo.md` | **New** [proposed]. Use the next free number |
| `CLAUDE.md`, `docs/PLAN.md` | Allow temporary guests |
| `src/config/schema.ts` [seen] | Add `ENABLE_GUEST_LOGIN`; allow `ENABLE_SANDBOX` on Hostinger |
| `src/db/migrations-mariadb/00NN_guest_demo.sql` | **New**. Next free number (0015 was the latest I saw, on 6 December) |
| `src/db/types.ts` [seen] | New tables, added to `TENANT_TABLES` where they have a workspace |
| `src/connectors/sandbox/` [seen] | Read and write the table; call the app directly |
| `src/auth/index.ts` [seen] | Add the `anonymous` plugin, hook branch and rate limit |
| `src/auth/guests.ts` | **New** [proposed]. Create, check, count and expire guests |
| `src/auth/remove-user.ts` [seen] | Delete Sandbox rows with the workspace |
| `src/api/middleware.ts` [seen] | Add the sign-in route to `AUTH_ROUTES`; guest check |
| `src/api/app.ts` [seen] | Checks before a demo starts, next to the sign-up check |
| `src/api/routes/pieces.ts`, `deliveries.ts` [seen] | Guest limits |
| `src/api/routes/users.ts` [seen] | Keep guests out of the owner's Users list |
| `src/cron/publisher.ts` [seen] | Clean-up after publishing |
| `app/packages/shared/src/api/` [seen] | `isGuest` and `guestEndsAt` on "me"; `guestLogin` on `/api/install` |
| `app/apps/web/src/features/auth/AuthScreen.tsx` [seen] | The guest button |
| `app/apps/web/src/lib/api.ts` [seen] | `authApi.startGuestDemo()` |
| `app/apps/web/src/components/GuestBanner.tsx` | **New** [proposed] |
| `docs/hostinger-deploy.md` [seen] | Settings and runbook |

The engine's publishing rules should not change. If Claude Code wants to edit `src/engine/`, ask it why first.

### Database sketch [proposed]

A sketch of the shape, not SQL to paste. Claude Code should match the repo's migration rules, including the `-- statement` separators.

```sql
-- Needed by Better Auth's anonymous plugin
ALTER TABLE `user` ADD COLUMN `isAnonymous` TINYINT(1) NOT NULL DEFAULT 0;

-- One row per demo. Written before the user row, so the trigger can check it.
CREATE TABLE guest (
  email       VARCHAR(255) NOT NULL PRIMARY KEY,  -- made-up address, never mailed
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at  DATETIME(3)  NOT NULL,
  KEY guest_expires_idx (expires_at)
);

-- What the pretend platform has received. Match what the Sandbox keeps in memory today.
CREATE TABLE sandbox_post (
  id            VARCHAR(36) NOT NULL PRIMARY KEY,
  workspace_id  VARCHAR(36) NOT NULL,
  channel_id    VARCHAR(36) NOT NULL,
  request_key   VARCHAR(191) NOT NULL,
  body          TEXT NOT NULL,
  checks        INT NOT NULL DEFAULT 0,           -- times Cloudy asked "did it arrive?"
  published_at  DATETIME(3) NULL,
  KEY sandbox_post_ws_idx (workspace_id, published_at)
);

-- Then recreate user_insert_guard so it also accepts:
--   NEW.isAnonymous = 1 AND a guest row exists for NEW.email that has not expired
```

### Better Auth settings

- `disableDeleteAnonymousUser: true`. Otherwise Better Auth deletes the guest itself when that browser signs in to a real account, skipping Cloudy's careful deletion order. Confirmed in the 1.7.20 source.
- Set the rate limit for `/sign-in/anonymous`.
- Keep `/delete-anonymous-user` out of `AUTH_ROUTES`.

---

## 7. Set up your copy

A push to `main` updates the live site, so all of this happens on a branch. `D:\cloudyy` has unfinished uploader work, so leave it alone and use a fresh copy.

1. On GitHub, open the Cloudy repository, then **Code > Open with GitHub Desktop**, and clone it to `D:\cloudyy-guest`.
2. In GitHub Desktop, choose **Branch > New branch** and name it `guest-login`.
3. Copy `CLAUDE.md` from `D:\cloudyy` into the new folder. You removed it from GitHub in November, and Claude Code needs its rules. If it is still missing on GitHub, don't commit it; make its wording change in both copies.
4. Save this file as `docs/guest-login-plan.md`.
5. Open the folder in Claude Code and start with prompt 0.

Never commit `.env` files or database dumps. An earlier session may have left a half-finished guest login copy on the PC. Ignore it.

---

## 8. Prompts for Claude Code

Give one prompt at a time. Read the changes and commit before moving on. That review is also how you'll be able to explain the work.

**Prompt 0: check the plan, write nothing**
```
Read CLAUDE.md and docs/guest-login-plan.md. Do not change any files.
Check every [seen] and [proposed] item against this repo and give me a table:
item, what the plan says, what the code says, what to change in the plan.
Also answer:
1. Where does the Sandbox keep its posts, and where does the code refuse ENABLE_SANDBOX on Hostinger?
2. How does the publisher choose the next job? Can guest posts delay real ones?
3. What exactly does the user_insert_guard trigger check?
4. Where are API key scopes matched to endpoints, and can guests reuse that?
5. Which migration and ADR numbers are next?
Stop there and wait for me.
```

**Prompt 1: the decision record**
```
Update docs/guest-login-plan.md with your corrections. Then write the ADR for
temporary guests, and change the "no open sign-up" wording in CLAUDE.md and
docs/PLAN.md to allow only this. No code yet.
```

**Prompt 2: Sandbox across two programs**
```
Build commit 2 of the plan. First write a failing test that creates two separate
app instances sharing one database: one schedules a Sandbox post, the other
publishes it, and the first can read it in the feed. Then make it pass.
The guest "unreliable" channel must lose the
reply to its first post every time, not at random.
Keep every existing Sandbox and chaos test passing. Do not change src/engine
without asking me.
```

**Prompt 3: guest accounts**
```
Build commit 3. ENABLE_GUEST_LOGIN is off by default. Cover these in tests:
off means the route answers 404; no owner means refused and no user is created;
the 51st guest is refused; a guest gets a private workspace with exactly three
Sandbox channels, even if set-up runs twice; a guest is refused after the end
time even when Better Auth has extended the session.
```

**Prompt 4: permissions and limits**
```
Build commit 4. Use an allow-list with refusal as the default. Write a test that
walks every endpoint in the shared endpoint list as a guest and fails if one is
neither explicitly allowed nor refused with 403. Add tests for each limit, for
the /api/auth routes, and for one guest trying to read, edit, publish and delete
another guest's post and the owner's post.
```

**Prompt 5: clean-up**
```
Build commit 5. Publishing runs first. Delete a small number of expired guests
per run through the existing remove-user code. Test: a guest with a post in
flight is skipped, then deleted later; no rows are left in any tenant table; the
owner's rows are untouched; an error in clean-up does not stop publishing.
```

**Prompt 6: screens**
```
Build commit 6 using the existing components in components/ui. Follow section 2 of
the plan. Hide what guests cannot use, handle the four messages, and check the
pages at phone width and by keyboard. Then run the app locally as the two
separate programs and show me screenshots of the full guest journey.
```

**Prompt 7: review**
```
Update docs/hostinger-deploy.md from section 9 of the plan. Run typecheck, the full
tests, the chaos tests, clean-room and both builds. Then review the whole branch
as an attacker who has a guest session, and list what you tried. Fix real
problems, show me the results, and do not push.
```

---

## 9. Going live

**Before merging**
1. Pick a time with no real posts due in the next hour.
2. Back up the database in hPanel.
3. Have the `migrate.js` cron command ready to paste. It is the publisher's command with the file name changed.

**Merge and migrate**
1. Push the branch, open a pull request on GitHub and merge it.
2. When Hostinger's build finishes, run `migrate.js` once as a cron job.
3. Its output should say `applied 1 migration(s)`. Delete that job.
4. Open `https://cloudy.vernatix.com/api/healthz`. It should show `"status":"ok"` within two minutes.
5. Sign in as yourself and check that your posts, channels and calendar look normal.

**Turn it on**
1. Set `ENABLE_SANDBOX` and `ENABLE_GUEST_LOGIN` in hPanel. Use the on-value the code expects.
2. The publisher reads its settings from the file named in its cron command [seen]. If that isn't the file hPanel writes, add both lines there too. Forgetting this leaves guest posts stuck on "scheduled".
3. Redeploy.
4. In a private window, do the whole guest journey, including a post to **Demo: unreliable**.
5. The next day, check that the guest was deleted.

**If something goes wrong**
- **Guest problem:** turn `ENABLE_GUEST_LOGIN` off and redeploy. Your own account is unaffected.
- **Don't undo the merge after the migration has run.** The old code would refuse to start. Switch the feature off and fix forward.

---

## 10. Finished means

- [ ] With the setting off, nothing visible has changed
- [ ] A new visitor publishes a post within about a minute of clicking the button
- [ ] The unreliable channel shows a lost reply, then a check, and only one post
- [ ] Two guests in two browsers never see each other's data
- [ ] Every endpoint not on the guest list answers 403 to a guest
- [ ] Turning the setting off ends open demos
- [ ] Expired guests leave no rows behind
- [ ] Your real posts still go out on time while guests are active
- [ ] You can explain section 11 without notes

**If time runs short,** drop the example drafts, the rate-limited channel and the countdown. Never drop the allow-list, the limits, the clean-up or the owner check.

---

## 11. The engineering behind it

| Idea | In plain words | In this feature |
|---|---|---|
| **Authentication and authorisation** | Who are you, and what may you do? | The guest button does the first; the allow-list does the second |
| **Default deny** | Refuse anything not explicitly allowed | An endpoint added later is closed to guests until you open it |
| **Defence in depth** | More than one lock | A hidden button, a server check and a database trigger |
| **Tenant isolation** | Shared tables, separate data | `workspace_id` in every query keeps guests apart |
| **Shared state between processes** | Two programs can't see each other's memory | Sandbox data moves into MariaDB |
| **Idempotency** | Doing something twice has the effect of doing it once | Set-up that can safely run again; a lost reply never means a second post |
| **Expiry and clean-up** | Block access now, delete data soon after | An end time on each request, a cron job for deletion |
| **Capacity limits** | Protect important work from less important work | Guest caps, so real posts stay on time |
| **Feature flag** | Deploying and launching are separate events | Merged while off, switched on later |
| **Schema migrations** | Code and database must match | Merge, then migrate, then switch on |

**Your interview answer:** "I wanted recruiters to try Cloudy without giving them a real account. Each visitor gets a temporary workspace, and the server checks every request against a short list of allowed actions. The difficult part was the simulated platform. It kept its data in one program's memory, but on my hosting the website and the publisher are separate programs, so I moved that data into the database."

Use it once it is built, and only the parts you have checked yourself. Prompt 0 will confirm whether the Sandbox really kept its data in memory.
