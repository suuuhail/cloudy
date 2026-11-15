# Putting Cloudy on Hostinger

What to do in hPanel and GitHub to replace the hosting test with the real app. The Hostinger
settings stay as they are: framework Hono, Node 22, entry file `dist/server.js`.

Status: rehearsed on a PC with the real build (2026-11-13). **Not yet run on Hostinger.**

## How it runs

| Program | Started by | What it does |
|---|---|---|
| `dist/server.js` | Hostinger, on demand | The website: sign-in, API, the web app, signed media at `/m/…`. It does no publishing |
| `dist/engine-tick.js` | Cron, every minute | The publisher. Takes a lock, works for 55 seconds, then finishes any upload or conversion still running (at most 20 minutes). A run that finds the lock taken ends at once |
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

Leave `PORT`, `MEDIA_PORT`, `MEDIA_PUBLIC_URL` and `ENABLE_SANDBOX` unset.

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

## Known limits of this release

- The Sandbox (the built-in fake platform) is not available on Hostinger.
- Video fixes (the Fix button) run in the publisher's cron job, so one starts within about a minute
  and the fixed copy is ready a little later. Uploads that already meet a platform's rules publish
  as they are.
- Sign-in attempt limiting, two-factor sign-in and backups are not built yet (plan items H2, H3
  and Phase 4).
