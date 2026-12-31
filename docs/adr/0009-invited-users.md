# ADR 0009: Invited users, each with their own workspace

- **Date:** 2026-11-15
- **Status:** Proposed. Drafted by an AI session from the owner's answers of 2026-11-15; awaiting the owner's review.
- **Replaces:** [ADR 0004](0004-single-owner.md) (a single owner with many channels).
- **Changed by:** [ADR 0023](0023-temporary-guests.md) (§1.3 and §5: the database also accepts a temporary guest, who is not a sign-up; open sign-up stays unbuilt).
- **Changes:** CLAUDE.md (the "One owner" rule), README.md, `docs/PLAN.md` (§0, §1, §3.2, §3.5, §3.6, §4, §8, §9, §10 D3 and Phase 4b), `docs/hostinger-deploy.md` (a section for this release) and the run-locally guide. The specs are left for the owner to update (listed at the end).

## Context

On 2026-11-15 the owner asked for Cloudy to let other people create an account, sign in, connect their own channels and post. ADR 0004 had closed that door on 2026-11-12; on 2026-11-14 the owner had said it might come back later.

Asked how, the owner chose:

1. **Invite links.** Only people the owner invites can create an account. Strangers who find the site cannot.
2. **The owner's platform apps serve everyone.** Other users press Connect and sign in to their own YouTube, Instagram or LinkedIn account through the owner's Google, Meta and LinkedIn apps. They never create apps of their own.
3. **A Users page for the owner:** invite, disable or delete a user, and a storage cap per user. The owner does not see other users' posts or channels.

What Cloudy has today and what that means:

- **One account is enforced in four places:** a database trigger (`user_first_only` with the `install_owner` slot), a hook in the sign-in library, the sign-up route guard (with the setup key), and the screens.
- **MariaDB has no row-level security** (ADR 0003). Keeping one user's data from another depends entirely on each statement filtering by `workspace_id`. The MariaDB port already did that, engine included (plan item H4): under the whole test suite, a check reads every statement on its way to the database and fails the test when one touches a tenant table without its workspace condition (`app/apps/server/test/helpers/workspace-filter.ts`). The few scans that must cover every workspace (the publisher, the sweeper, the event projector, media cleanup) are each listed, with their reason, in `test/helpers/cross-workspace-allowed.ts`. Isolation tests for the routes already exist (`test/integration/workspace-isolation.test.ts` and others). With one workspace this was a safety net; with several it is what keeps users apart.
- **Platform apps are stored per workspace** (`app_credential`: the Google and LinkedIn apps; Instagram connects with a token made in the owner's Meta app). A second user would today have to enter apps of their own.
- **No email is sent yet.** SMTP is a Phase 4 item that has not been built.
- **The hosting plan** has 200 GB of disk, 3 GB of RAM and 600,000 inodes, shared by every site on the plan, and each database is capped at 3 GB ([hosting facts](../hosting-facts.md)).

## Decision

### 1. Accounts

1. **The first account is the owner**, created with the one-time setup key, as today. `install_owner` keeps recording who the owner is.
2. **Every later account needs an invite.** The owner creates an invite on the Users page, with an optional note of who it is for. Cloudy shows the link **once**. It is good for **one** account and **7 days**, and the owner can revoke it before it is used.
   - The link carries the invite code after `#` (`/join#…`), so it never reaches the server's access log or another site's `Referer`. The sign-up screen sends it in a request header.
   - Only a SHA-256 hash of the code is stored.
   - The person invited picks their own name, email and password. The invite is not tied to an email address.
3. **The database is the backstop**, as it is today. A new user row is accepted only if it is the first user (who becomes the owner), or if the same sign-up has just claimed an open, unexpired invite. Two sign-ups with one invite cannot both succeed, whatever the timing.
4. **Each user gets their own workspace** when the account is created, as the owner does today. Users never share a workspace. Teams stay out of scope.
5. **Forgotten passwords.** Until email exists, the owner creates a one-time **reset link** for a user on the Users page (good for 1 hour) and sends it to them however they like. The user opens it and picks a new password; every session of theirs is ended. Users cannot request a reset themselves yet.

### 2. Platform apps belong to the install

1. The owner enters the Google and LinkedIn apps in **Settings → Platform apps**, as today; the Meta app stays in Meta's dashboard. **Only the owner sees that page and its routes.**
2. Every user's Connect uses the owner's apps. They move out of the workspace tables into an **install-wide table, `platform_app`**: one row per platform, with no `workspace_id`, like the sign-in tables.
   - Each user's channels and connect requests point at it by the app's id.
   - The client secret stays sealed by the vault, in the app's own row. The migration copies today's sealed secret as it is, without opening it, so nothing has to be re-entered.
   - A test proves that a user can use the apps to connect but can never read or change them.
3. The owner cannot remove a platform app while any user's channel uses it (today's rule, now counted across all workspaces).
4. **Rate limits stay per app.** YouTube's upload allowance (100 uploads a day per Google Cloud project, plan §4) is therefore **shared by everyone, first come first served**. Per-user shares are not built.

What this means per platform:

- **YouTube.** Each user sees Google's "Google hasn't verified this app" screen when connecting. Google allows an unverified app at most **100 users**. Verification (plan §4) moves from optional to **recommended before inviting more than a handful of people**.
- **Instagram.** A Meta app in Development mode works only for Instagram accounts with a role on the app. The owner adds each user's Instagram account as an **Instagram Tester**. Today's connection is a token generated inside the owner's Meta app dashboard, which a user cannot do alone. Self-service connecting needs **Facebook Login for Business** (already Phase 4). Going beyond accounts with a role on the app needs Meta's App Review and business verification. Until Facebook Login for Business is built, Instagram for other users is arranged with the owner. **(verify** in Meta's documentation whether a person with a tester role can generate their own token.)
- **LinkedIn.** The owner's LinkedIn app with the two self-serve products. **(verify** in LinkedIn's documentation that members who are not the app's developer can sign in through those products without review.)

### 3. The owner's Users page

Only the owner sees it. For each user it shows: name, email, when they joined, when they last signed in, how many channels they have, storage used against their cap, and whether they are disabled. The page also lists open invites.

- **Invite:** create an invite (shown once) or revoke an open one.
- **Disable / enable:** a disabled user cannot sign in, and every session they have is ended at once. **Posts they have already scheduled still go out.** Deleting the user stops them.
- **Delete:** first disables the user and cancels their scheduled posts. It is refused while one of their posts is being sent, has an unknown outcome being checked, or could still be moved by the publisher because it could not be cancelled; the owner tries again a few minutes later. It then removes the user, their workspace, channels, stored tokens, posts and media. It cannot be undone. The posts already on the platforms stay there.
- **Storage cap:** each user has a cap on the media they keep in Cloudy. It defaults to **5 GB** (an hPanel setting, `USER_STORAGE_LIMIT_MB`), and the owner can change it per user. An upload that would go over it is refused with a message saying how much is used. The owner has no cap.
- **Reset link** (§1.5).
- The owner cannot disable or delete their own account here.

The owner does **not** see other users' posts, channels, media or campaigns in Cloudy. The owner does run the server and could read the database; users have to trust the owner, and the Users page says so in one line.

### 4. Keeping users apart

1. **What already holds stays required:** every statement names its workspace, checked under the whole test suite. Each scan across workspaces is listed with its reason. Isolation tests prove that one workspace's ids reach nothing in another's.
2. **New tests with this change:**
   - **Invites:** a sign-up without an invite, with a used, expired or revoked one, or two sign-ups racing on one invite. Exactly one account may come from each invite.
   - **Owner-only routes:** a user who is not the owner gets 404 from the Users page routes and the platform-app routes. They are told nothing exists.
   - **Shared platform apps:** a user can connect through the owner's apps, but cannot read or change them.
   - **Another user's channel** cannot be used to read the platform app's secret.
   - **Disabled users:** cannot sign in, and their existing sessions stop working at once.
   - **Delete:** removes exactly one user's rows, and touches nothing of anyone else.
3. **Engine code changes by one lookup only:** a channel's platform app is now found by its id in `platform_app`, whatever the channel's workspace. That is one argument fewer in `engine/credentials.ts` and `engine/ctx.ts`; the lookup itself is in `connectors/platform-apps.ts`. The owner reviews that change line by line (CLAUDE.md).

Strongly recommended before inviting anyone, but not part of this change: **two-factor sign-in for the owner** (plan H3). The owner's account controls everyone's platform apps.

### 5. Still not built

Open sign-up; teams or shared workspaces; roles other than owner and user; billing; per-user YouTube upload shares; the owner viewing other users' content; email (sign-up and reset work without it); self-service password reset.

## Consequences

- **Trust.** Other users' channel tokens, posts and media live on the owner's server, encrypted with the owner's key. Everyone invited depends on the owner keeping the server, the key (`CLOUDCLIPP_KEK`) and the backups safe.
- **Shared limits.** Everyone shares the YouTube upload allowance, the hosting plan's CPU, RAM and process limits, and the 3 GB database cap. "Years of one owner's posts" (plan §3.2) becomes "years divided by the number of users". The daily job's pruning matters more.
- **Google.** The 100-user cap for an unverified app, and the warning screen, apply to everyone invited.
- **Sign-in limits are shared.** Without a trusted visitor address, the sign-in library counts every attempt on the site together: 10 sign-ins and 5 sign-ups a minute for everyone. A few people will not reach that. A stranger who spams the sign-in page can lock everyone out for a minute at a time (plan item H2, a limit kept per account in the database, is the fix).
- **Instagram** is not self-service for other users until Facebook Login for Business is built.
- **Your AI's API key** (Phase 4, read-only, and the write access planned after it) becomes a key **per user**, scoped to that user's workspace.
- **ADR 0003's trade-off is reopened.** Losing row-level security cost little with one workspace. With several, tenant isolation rests on code and tests alone. That is why §4 comes first.
- **The setup key (H1) stays** for the first account. After that it does nothing.

## Alternatives considered

- **Open sign-up.** Rejected by the owner. Strangers would use the shared YouTube allowance, and Google verification and Meta App Review would be needed at once.
- **The owner creates each account.** Rejected by the owner in favour of invite links. It also needs email, or a password passed on by hand.
- **Each user brings their own platform apps.** Rejected by the owner. Every user would need a Google Cloud project, a Meta business portfolio and app, and a LinkedIn app. Many Google projects behind one service also risks YouTube's rule against spreading quota across projects.
- **Keeping platform apps as rows in the owner's workspace**, with channels in other workspaces pointing at them. That is fewer changes, but it is a reference between two workspace tables that does not carry the workspace. The doctor refuses exactly that, because such a reference is how one workspace could reach another's rows. An install-wide table states plainly that the apps belong to the install.

## Where it is built

- **Database:** `app/apps/server/src/db/migrations-mariadb/0006_invited_users.sql`. It adds `invite`, `user_status`, `password_reset_link`, `platform_app` and `workspace.storage_limit_mb`, copies the apps, and replaces the sign-up trigger with `user_insert_guard`.
- **Server:**
  - `auth/users.ts` (owner, invites, disabled users, reset links, the user list);
  - `auth/remove-user.ts` (delete);
  - `auth/index.ts` and `api/app.ts` (sign-up by invite, no session for a disabled user);
  - `api/middleware.ts` (`isOwner`, `requireOwner`);
  - `api/routes/users.ts` and `api/routes/password-reset.ts`;
  - `connectors/platform-apps.ts`;
  - `media/storage-cap.ts`.
- **Web:**
  - `features/auth/JoinScreen.tsx` (`/join`);
  - `features/auth/ResetPasswordScreen.tsx` (`/reset-password`);
  - `features/users/UsersScreen.tsx` (`/users`, owner only);
  - Settings and the connect wizard adapted for users who are not the owner.
- **Tests:**
  - `test/integration/invited-users.test.ts`, `invited-user-access.test.ts`, `user-management.test.ts`;
  - `migrate-invited-users.test.ts` (the upgrade of a live install);
  - the updated schema, isolation and review tests.

## Specs to update by the owner

- `docs/spec/first-run.md`:
  - §6: the data model, with `invite`, `user_status`, `password_reset_link`, `platform_app` and the workspace storage cap;
  - §8: the new routes (`/api/users`, `/api/invites`, `/api/password-reset`), and the platform-app routes becoming owner-only;
  - §11: sign-up by invite, the owner, disabled users;
  - §12: the doctor's trigger and table checks.
- `docs/spec/ui.md`: the Join and Reset password screens, the Users page, and Settings → Platform apps for the owner only.
- `docs/spec/connectors.md`: a channel's platform app is the install's.
