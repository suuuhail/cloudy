# Putting Cloudy on Hostinger

What to do in hPanel and GitHub to replace the hosting test with the real app. The Hostinger
settings stay as they are: framework Hono, Node 22, entry file `dist/server.js`.

Status: rehearsed on a PC with the real build (2026-11-13). **Not yet run on Hostinger.**

## How it runs

| Program | Started by | What it does |
|---|---|---|
| `dist/server.js` | Hostinger, on demand | The website: sign-in, API, the web app, signed media at `/m/…`. It does no publishing |
| `dist/engine-tick.js` | Cron, every minute | The publisher. Takes a lock, works for 55 seconds, then finishes any upload or conversion still running (at most 20 minutes). A run that finds the lock taken ends at once |
| `dist/submit-tick.js` | Cron, every minute | Content Rewards submissions (ADR 0013). Takes its own lock; starts Chrome only when a post is due and none is being published, for at most 4 minutes |
| `dist/migrate.js` | You, once per database change | Creates or updates the tables. The website and the publisher refuse to start until it has run |

## 1. Environment variables (hPanel → the website → Environment variables)

Remove the test's variables (`SPIKE_KEY`, `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`) and set:

| Name | Value |
|---|---|
| `HOSTING` | `hostinger` |
| `APP_URL` | `https://cloudy.vernatix.com` |
| `DATABASE_URL` | `mysql://USER:PASSWORD@127.0.0.1:3306/DATABASE` with your database's user, password and name. In the password, write `#` as `%23`, `@` as `%40`, `/` as `%2F`, `:` as `%3A`, `%` as `%25` |
| `DATA_DIR` | The full path of the data folder the test found: `/home/ACCOUNT/domains/cloudy.vernatix.com/cloudy-data` |
| `CLOUDCLIPP_KEK` | 32 random bytes as base64. **Keep a copy in your password manager**: losing it means reconnecting every channel |
| `AUTH_SECRET` | At least 32 random characters |
| `SETUP_KEY` | At least 24 random characters. The sign-up screen asks for it once, when you create your account |
| `HEARTBEAT_PING_URL` | Optional: the address of a dead-man check (for example Healthchecks.io), fetched after every publisher run |
| `APP_DATABASE_URL` | Optional: a second database user limited to SELECT, INSERT, UPDATE, DELETE. Leave out to run on one user |

To make the three secrets on your PC (each prints one value; nothing is saved):

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```

Leave `PORT`, `MEDIA_PORT` and `MEDIA_PUBLIC_URL` unset. `ENABLE_SANDBOX` and `ENABLE_GUEST_LOGIN` stay unset too
unless you want the guest demo ([its section](#guest-demo-adr-0023-migration-0016)).

## 2. Push the repository

Hostinger builds on every push to `main`. The build now installs the app's packages, builds the
web app and bundles the server, so it takes longer than the test's 48 seconds.

## 3. Create the tables (once, and again whenever a release adds a migration)

Use the cron command you already have for the test, with the file name changed to `migrate.js`:

```
node --env-file=<the same .env path as before> <the same folder as before>/dist/migrate.js
```

Add it as a cron job a few minutes ahead, let it run once, check its output says
`applied 5 migration(s)`, then delete the job. (With SSH access you can run the same line by hand.)

## 4. The publisher cron job

Edit the existing every-minute job: change `cron-tick.js` to `engine-tick.js`. Delete the
30-minute test job if it is still there.

## 5. Check

1. `https://cloudy.vernatix.com/api/healthz` shows `"status":"ok"` within two minutes of step 4.
   `"dispatcher":{"ok":false}` means the publisher has not run: look at the cron job's output.
2. Open the site, create your account with the setup key, then connect channels.

## Video tools (ffmpeg and ffprobe)

Hostinger has neither program ([hosting-facts.md](hosting-facts.md), question 5). The build installs
two npm packages that bring them, both under `optionalDependencies` in the repository's
`package.json`: `ffmpeg-static` and `@ffprobe-installer/ffprobe` ([ADR 0007](adr/0007-bundled-video-tools.md)).
Cloudy runs those programs. **Set nothing in hPanel**; `FFMPEG_PATH` and `FFPROBE_PATH` still win if
you ever set them.

Without them a picture still uploads, but a video is refused with "The video tools (ffmpeg and
ffprobe) are not working on this server".

After a deploy, check:

1. The last line of the build log, `build-info: {…}`, ends with `"videoTools":{"ffmpeg":"ok","ffprobe":"ok"}`.
   Anything else names what went wrong (usually a download that failed during the build): deploy again.
2. Settings → System → Run checks: **ffmpeg** and **ffprobe** both pass.
3. Upload a short video in the composer. It shows a result per channel (Ready, Fixable or Blocked)
   and not an error.

## Sending posts through a proxy (optional)

The server for this site is in Mumbai ([hosting-facts.md](hosting-facts.md)), so by default every
request Cloudy sends to YouTube, Instagram and LinkedIn leaves from an Indian address. To make it
leave from another country, as your phone's VPN does, set one proxy
([ADR 0008](adr/0008-outbound-proxy.md)).

**What to get.** An HTTP or HTTPS proxy (it must accept CONNECT; a SOCKS-only proxy does not work)
with a fixed address in the country you want, not a rotating pool, and a user name and password
(not an allow-list of the server's address, which this hosting does not promise to keep). If it is
billed by data: each YouTube upload sends the whole video through it. Instagram downloads its video
from Cloudy's own address unless you also set up the media relay below. The US server in
[us-proxy-server.md](us-proxy-server.md) is both: a proxy on port 443 and the relay.

**Try it on your PC first.** This tests the login and the country, not whether Hostinger can reach
the proxy's port (Settings → System tests that, below). It should print the country code, for
example `US`:

```
curl.exe -x "http://USER:PASSWORD@HOST:PORT" https://ipinfo.io/country
```

**Set** these where you set `DATABASE_URL` (hPanel → the website → Environment variables):

| Name | Value |
|---|---|
| `OUTBOUND_PROXY_URL` | `http://USER:PASSWORD@HOST:PORT`. In the user name and password, write `#` as `%23`, `@` as `%40`, `/` as `%2F`, `:` as `%3A`, `%` as `%25` |
| `OUTBOUND_PROXY_COUNTRY` | Optional, for example `US`: Settings → System then fails if the proxy exits anywhere else |

The cron publisher is a second program: it reads its settings from the file its command names with
`--env-file`. If that is not the file hPanel writes, add the same two lines there. Then redeploy.
The publisher is the one that sends your posts, so this is the part that matters.

**Check** in Settings → System → Run checks, line "Outbound proxy". Good looks like: *Working through
HOST:PORT. Requests leave from … in United States (US). … The publisher (cron) uses it too.* The
publisher part appears after its next run, within a minute.

| What it says | What to do |
|---|---|
| The proxy could not be reached | Check host and port. Some hosting plans block outgoing connections on unusual ports: ask the provider for an address on port 443 or 80 |
| The proxy refused the user name or password (407) | Check the login in `OUTBOUND_PROXY_URL`, and the percent-encoding |
| The proxy would not open a connection to the destination | The provider's rules do not allow it: ask them |
| It must exit in United States (US), not … | The provider gave an address in another country: ask for another |
| The publisher (cron) is NOT using the proxy | The file the cron command names does not have the two lines |

While the proxy is down, posts wait and are tried again on the usual schedule; they are never sent
from this server's own address. To stop using the proxy, delete both variables and redeploy.

**Instagram's download through the relay (optional).** Instagram fetches each video, image and
cover from a link Cloudy gives it. With `MEDIA_RELAY_URL` set, that link points at a relay of ours
that forwards `/m/…` to this site, so Meta downloads from the relay's address instead of Mumbai.
Set it in both places, like the proxy:

| Name | Value |
|---|---|
| `MEDIA_RELAY_URL` | `https://media.cloudy.vernatix.com` (the relay's address, nothing after the host). Leave `MEDIA_PUBLIC_URL` empty |

**Check** in Settings → System → Run checks, line "Public media URL (MEDIA_RELAY_URL)": it passes
when Cloudy reached its own media through the relay. When the relay is down, the checks Cloudy runs before
each Instagram post report it before the post is due. To stop using the relay,
delete the variable and redeploy: Instagram then downloads from this site again.

## Known limits of this release

- The Sandbox (the built-in fake platform) is off on Hostinger unless you switch it on. It works there
  since the [guest demo](#guest-demo-adr-0023-migration-0016) release.
- Video fixes (the Fix button) run in the publisher's cron job, so one starts within about a minute
  and the fixed copy is ready a little later. Uploads that already meet a platform's rules publish
  as they are.
- Sign-in attempt limiting, two-factor sign-in and backups are not built yet (plan items H2, H3
  and Phase 4).

## Invited users (ADR 0009, migration 0006)

This release lets people you invite have their own Cloudy account. It changes the database, so:

1. **Back up the database first** (hPanel → Databases → backups, or a `mysqldump`). Migration 0006
   moves your Google and LinkedIn apps to an install-wide table. It copies the stored secret as it
   is, so you do not re-enter anything, and your channels keep working.
2. Push, then **run `migrate.js` once** (section 3). The website and the publisher refuse to start
   until it has run.
3. Optional variable: `USER_STORAGE_LIMIT_MB`, how much media a newly invited person may keep
   (default `5120`, that is 5 GB). You can change it per person on the Users page.

**Before you invite anyone.** Your account now controls everyone's platform apps. Use a long,
unique password. Two-factor sign-in is planned (plan item H3) and not built yet.

**Inviting someone.** Users → **Invite someone** → copy the link and send it yourself. It works
once, for 7 days, and you can revoke it. The person picks their own name, email and password.

**What they need per platform:**

| Platform | What happens |
|---|---|
| YouTube | They press Connect and sign in with their Google account through your Google app. Google shows them the "Google hasn't verified this app" screen (Advanced → continue). An unverified app is limited to 100 users, and everyone shares your 100 uploads a day |
| Instagram | Your Meta app is in Development mode, so only accounts with a role on it work. Add their Instagram account as an **Instagram Tester**, have them accept on instagram.com, then generate a token for it in your Meta app and give it to them to paste. Self-service connecting comes with Facebook Login for Business (Phase 4) |
| LinkedIn | They press Connect and sign in through your LinkedIn app. Whether LinkedIn lets members other than you do that without review is to be confirmed with the first person who tries |

**Forgotten passwords.** Cloudy sends no email yet. On the Users page, **Reset link** makes a
one-time link (good for an hour) that you send them.

**Sign-in limits are shared.** Until plan item H2 is built, the sign-in library counts attempts
for the whole site together: 10 sign-ins and 5 sign-ups a minute. With a handful of people that
is not reached; if someone sees "Too many requests", they wait a minute.

## API keys (ADR 0011, migration 0008)

This release lets your own programs use Cloudy's API with a key: an uploader on your PC, or
your AI. It adds two tables and changes nothing that exists, so:

1. A database backup is still good practice before any migration.
2. Push, then **run `migrate.js` once** (section 3). This time it should say
   `applied 1 migration(s)` (0008). The website and the publisher refuse to start until it has
   run.

There is nothing to set in hPanel.

**Making a key.** Settings → **API keys** → give it a name, choose what it may do, choose when
it expires → **Make the key**. Copy it straight away: Cloudy shows it once and keeps only a
hash. Every user makes their own keys, and a key works only in that user's workspace.

| Scope | Lets the program |
|---|---|
| Read | see channels, campaigns, posts, their state and live links, and notifications |
| Media | upload and delete media |
| Drafts | create and edit draft posts, set campaign labels, create campaigns |
| Schedule | give posts a time, move them, post now and cancel |

Without **Schedule**, a key can prepare drafts but never decide what goes out or when. A key can
never manage users, platform apps, channels or other keys, and never settles a post whose
outcome is unclear: those stay with you in the app.

**Keep keys out of chats, documents and project folders.** Put them in the program's own key
store. If one leaks, **Revoke** it on the same page: it stops at once.

**For programs:** send `Authorization: Bearer <key>` and no cookie. Give each post a
`clientRef` (your own name for it, such as `campaign/clip/channel`), and a repeated request gets
the first post back instead of making a second one. Each key may make 60 changes a minute.

## Campaigns section (ADR 0012, migration 0009)

This release adds **Campaigns** to the menu: each campaign's posting rules, the channels it posts
to, and an **Active** switch. It adds columns to two tables and changes nothing that exists, so:

1. A database backup is still good practice before any migration.
2. Push, then **run `migrate.js` once** (section 3). This time it should say
   `applied 1 migration(s)` (0009). The website and the publisher refuse to start until it has
   run.

There is nothing to set in hPanel.

**Who sees it.** You always do. An invited user sees it only after you switch **Campaign tools**
on for them on **Users → Access**. Each of them sees only their own campaigns and channels.

**Using it.** Campaigns → **New campaign** (or **Edit details** on one you already have) → fill
in the marketplace and link, which platforms Cloudy posts and which you post by hand, the
channels, and the title and caption rules → **Save details**. Your PC's programs read these with an
API key before they hand clips off.

**The Active switch.** Turn it off when a campaign is on hold or has ended: your PC stops handing
its clips off (and, later, starting runs for it). Posts already scheduled in Cloudy still go out,
and are still submitted to Content Rewards when Submit automatically is on; unschedule one on its
delivery page if it must not.

## Content Rewards submissions (ADR 0013, migration 0011)

This release lets Cloudy submit your live posts to their Content Rewards campaigns by itself, from
a cron job with a Chrome of its own ([content-rewards-plan.md](content-rewards-plan.md)). It also
puts back the Media page's list, which the second upload folder 20 had dropped. It adds two
tables and changes nothing that exists, so:

1. A database backup is still good practice before any migration.
2. Push, and check the build log's last line ends with `"browser":{"playwright":"ok","chrome":"ok"}`.
3. **Run `migrate.js` once** (section 3). It should say `applied 1 migration(s)` (0011). The
   website and the publisher refuse to start until it has run.
4. **Add a second every-minute cron job**, next to the publisher's, with the same command and the
   file name changed:

   ```
   node --env-file=<the same .env path as before> <the same folder as before>/dist/submit-tick.js
   ```

   It needs no new variable: it reads the same `.env` (database, `CLOUDCLIPP_KEK`, `AUTH_SECRET`,
   `DATA_DIR`). Its Chrome is the one the hosting test unpacked into `cloudy-data/browser/`.

**Your sign-in.** In Cloudy, **Settings → API keys**, make a key with Read, Media, Drafts,
Schedule, Campaigns **and Submissions**, then on your PC run `cloudy-push login` with it (it
replaces the old key). Then, with your US VPN on, `cloudy-push cr-session --send` sends the
sign-in saved on 2026-11-26 (or `cloudy-push cr-session` signs in again and sends it). The
**Submissions** page then shows "Signed in … until …". Cloudy keeps the session encrypted; it never
holds your password.

**Switching it on.** Campaigns → a campaign → **Content Rewards submissions** → **Submit
automatically**. Start with **Dry run** on: Cloudy goes through every step but the final press and
keeps a screenshot on the Submissions page. When the screenshots look right, turn Dry run off.
Only posts that go live after you switched it on are submitted; **Submit to Content Rewards now**
on a post's page takes one within its window by hand.

**What you will see.** The Submissions page lists each post: submitted (with Content Rewards'
submission ID, copied with one click, also on Deliveries), waiting, needs you, not taken (with the
site's own words) or missed. The bell tells you when a post is not in after 15 minutes, when one
needs you, and 3 days before your sign-in ends.


## Taking back scheduled YouTube posts (ADR 0014, migration 0012)

This release lets **Unschedule** and **Cancel** work on a YouTube post that Cloudy has already
uploaded to YouTube for its time (about an hour early, as a private video with a publish time).
Cloudy deletes that private video on YouTube first, from the publisher's cron job, then moves the
post to drafts or cancels it. It never deletes a video that is already public, and it works until
5 minutes before the post time. It adds one table and changes nothing that exists, so:

1. A database backup is still good practice before any migration.
2. Push, then **run `migrate.js` once** (section 3). It should say `applied 1 migration(s)` (0012).
   The website and the publisher refuse to start until it has run.

**One more Google permission.** Deleting a video needs `https://www.googleapis.com/auth/youtube.force-ssl`,
which Cloudy did not ask for before:

1. In Google Cloud, your Cloudy project → **Google Auth Platform → Data access → Add or remove
   scopes**: add `https://www.googleapis.com/auth/youtube.force-ssl`, then **Save**
   ([connect-youtube.md](../app/docs/guides/connect-youtube.md), step 3).
2. In Cloudy, **Channels**: press **Reconnect** on every YouTube channel once and allow what Google
   asks for. Uploads keep working without this; only taking a post back needs it.

**What you will see.** On a post that YouTube holds, the delivery page shows Unschedule and Cancel
again. Pressing one shows "Taking it back from YouTube"; a few seconds later the bell says
**Taken back**, or **Could not take it back** with the reason (for example "Reconnect this YouTube
channel"). Then the post stays scheduled on YouTube and still goes public at its time.

## Facebook Pages (ADR 0015, no migration)

This release adds **Facebook** as a fourth platform: text, photo and reel posts to a Facebook Page.
It adds no table and no environment variable: Facebook uses the Meta Graph version already pinned
by `INSTAGRAM_GRAPH_VERSION`, and Meta downloads photos and reels from Cloudy's media links, as it
does for Instagram (`APP_URL/m/…`, or `MEDIA_RELAY_URL` when set). So:

1. Push. There is **no** `migrate.js` step for this release.
2. In your Meta app (the one Instagram uses), add the Page permissions `pages_show_list`,
   `pages_read_engagement`, `pages_manage_posts` and `pages_read_user_content`.
3. In Cloudy, **Channels → Connect a channel → Facebook**, and follow
   [connect-facebook.md](../app/docs/guides/connect-facebook.md): a long-lived token from Graph API
   Explorer, then pick the Page.

Reels are 3 to 90 seconds; a longer clip is refused before its time. Facebook allows 30 posts per
Page per rolling 24 hours through the API.

## Content Rewards: a second submit window (ADR 0016, no migration)

On 2026-11-27 Content Rewards showed a different submit window for one try (its link field said
`https://www.tiktok.com/@username/video...` instead of "Paste a link"), and Cloudy stopped that
reel as "needs you". This release finds each part of the window in more than one way, and tries a
window it does not recognise again on the next runs instead of stopping at once. It adds no table,
no variable and no cron job, so:

1. Push. There is **no** `migrate.js` step for this release.

**What you will see.** Submissions go in from either window. If the site shows a window Cloudy
still cannot use, the Submissions page shows that post as **waiting** with what Cloudy saw and a
screenshot, and Cloudy tries again every 2 minutes; after the 4th try it says **needs you**
("Tried 4 times without success"), and the bell rings. The 15-minute alert is unchanged. A post
already marked needs you before this release stays so until you press **Try again**.

## Content Rewards: Facebook posts submitted too (ADR 0017, migration 0013)

Cloudy now submits a campaign's live **Facebook** reels to Content Rewards, like its Instagram and
YouTube posts, when the campaign sets Facebook to "Cloudy posts it" and **Submit automatically** is
on. It changes one database check (a submission's platform may now be `facebook`), so:

1. A database backup is still good practice before any migration.
2. Push, then **run `migrate.js` once** (section 3). It should say `applied 1 migration(s)` (0013).
   The website, the publisher and the submit job refuse to start until it has run, so do both
   **outside the 30 minutes after a posting slot** (00:05, 05:30 and 23:30 IST, and each campaign's
   10-minute offsets): a post that goes live while the submit job waits can miss its window.
3. On Content Rewards, link the **Facebook Page** Cloudy posts to as one of your accounts. Until it
   is linked, the site refuses each Facebook link ("Posted from one of your linked accounts") and
   the submission ends **not taken** with the site's words.
4. Optional, before the first Facebook post goes out at its time: on the PC,
   `cloudy-push cr-map gta-bendadonnn <a live Facebook reel link>` pastes the link into the
   campaign's submit window without sending and shows what the site says about it.

**What you will see.** On the Submissions page a Facebook post shows "Facebook" next to its
campaign. **Reload** any Cloudy tab that was open before the push: the old page does not know
Facebook submissions, and its Submissions list fails to load until it is reloaded. Facebook reels
that went live before this release are not submitted and not listed, and raise no "missed" alert;
one still inside its 30 minutes when the release goes live is submitted. The first Facebook submissions also confirm how Content Rewards lists a Facebook post on
its Submissions page (ADR 0017, "To confirm"): if Cloudy presses Submit clip but never sees the
post there, it says **needs you** after 10 minutes and never presses again; check the post on
Content Rewards and tell the AI session which link it shows.

## Guest demo (ADR 0023, migration 0016)

A visitor clicks **Try it as a guest** on the sign-in page and gets a working Cloudy for 24 hours: a
private workspace with three pretend channels, no email and no password. Afterwards everything they
made is deleted. **It is switched off until you switch it on**, so after this release nothing looks
different to anybody. The release adds three tables, changes the database rule that guards new
accounts, and moves the Sandbox's posts into the database.

**Before you merge**

1. **Migration 0015 comes first.** Your own copy (`D:\cloudyy`) has a migration 0015 (with ADR 0022)
   that is not on GitHub. `migrate.js` refuses a file numbered below one it has already run. So either
   release 0015 before this, or, if this goes first, rename that file to `0017_…` before you ever push it.
2. Pick a time with **no post due in the next hour**, outside the 30 minutes after a posting slot
   (00:05, 05:30 and 23:30 IST, and each campaign's 10-minute offsets). Between the end of the build and
   step 2 below, the website, the publisher and the submit job all refuse to start.
3. Back up the database (hPanel → Databases → backups).
4. Have the `migrate.js` command ready to paste (section 3).

**Merge and migrate**

1. Merge the pull request into `main` and wait for Hostinger's build to finish.
2. **Run `migrate.js` once** (section 3). It should say `applied 1 migration(s)` (0016). Delete that job.
3. `https://cloudy.vernatix.com/api/healthz` shows `"status":"ok"` within two minutes.
4. Sign in as yourself: your posts, channels and calendar look as before, and the sign-in page too.

**Switch it on** (whenever you like)

1. hPanel → the website → Environment variables, add:

   | Name | Value |
   |---|---|
   | `ENABLE_SANDBOX` | `true` |
   | `ENABLE_GUEST_LOGIN` | `true` |

2. The publisher reads the `.env` file named in its own cron command. If that is not the file hPanel
   writes, add the same two lines there. Without them a guest's posts would stay "scheduled", so Cloudy
   starts no demo until the publisher has them.
3. Redeploy. The button appears after the publisher's next run, so within about two minutes. If it does
   not, **Settings → System → Sandbox and guest demo** says what is missing.
4. In a private window: **Try it as a guest**, then **Compose**, pick all three channels, **Launch now**.
   Within a minute the Sandbox feed shows all three posts. Demo: unreliable says "Checks after a lost
   reply 1" and "Duplicates 0"; Demo: rate limited comes about half a minute later ("Told to wait 1").
   Then press **End demo**.
5. A few minutes later **Settings → System** says "Guest demos in the database: 0": the demo is deleted.
   Look again the next day. It warns if an ended demo was not deleted.

**What you will see.** With the Sandbox on, you and the people you invited also find it in "Connect a
channel", and the Sandbox feed in the menu. Guests never appear on the Users page. At most 50 demos
exist at once, 10 can start in a minute, and a guest can make 20 text posts. If hundreds of guest posts
are due in the same minute, `/api/healthz` can say "due and unclaimed" for a minute or two; your own
posts still go out first (measured: about 2 seconds later than usual at worst).

**If something goes wrong**

- **With guests:** set `ENABLE_GUEST_LOGIN` to `false` and redeploy. The button disappears and every open
  demo stops at once. What the guests made is deleted when their 24 hours are over. Your own account is
  not affected.
- **Do not undo the merge once `migrate.js` has run.** The old release refuses to start with a newer
  database. Switch the feature off, and fix it with another release.
