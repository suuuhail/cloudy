# Hosting test app (Phase 0)

A small, throwaway app that runs on `cloudy.vernatix.com` for a few days and answers the open questions in [docs/PLAN.md](../docs/PLAN.md) §2 on the real Hostinger plan. It is not Cloudy. Phase 1 replaces it.

Answers go into [docs/hosting-facts.md](../docs/hosting-facts.md).

## What it tests

| Question (PLAN §2) | How |
|---|---|
| 1. Does cron run every minute? | `cron-tick.js` notes every start. The report shows the gaps between starts and how late each one was |
| 2. Does a folder outside `hbuilds/` survive a deploy? | The app leaves a marker in `~/cloudy-data` and `~/domains/<domain>/cloudy-data`. After a redeploy the report says whether each marker is still there |
| 3. MariaDB version and features | "Database" check: 20 probes, including the two ledger rules, `SKIP LOCKED` and `GET_LOCK` |
| 4. Does `sharp` work? | "Images" check: loads it and resizes a 2000×2000 image |
| 5. Is FFmpeg there? | "Video" check: looks for a system FFmpeg and a bundled one, then encodes a 5-second clip |
| 6. How big an upload gets through? | Probe: uploads 1 MB up to 256 MB |
| 7. Can a 300 MB file be downloaded in time? | Probe: downloads 300 MB and checks Range requests |
| 8. Cold start, and when is an idle app stopped? | The app logs its own starts and last-alive times. The probe's first request shows the delay |
| 9. Is SSH enabled? | Not testable from the app. Check hPanel → Advanced → SSH Access |
| 10. Can Node send mail? | "Mail sign-in" check (optional, needs a mailbox) |

It also records the 120-second request limit (three slow requests), the 30-minute cron limit (`cron-long.js`), server limits, and whether cron can reach the database with `--env-file`.

**Four security checks** (answers go under "Security checks" in the hosting facts):

| Question | How |
|---|---|
| S1. Are project files handed out by name (`/.env`, `/package.json`, `/dist/…`)? | Probe: asks for ten such paths without the key. It records only the status of each answer, never the content |
| S2. Does the app's port answer from the internet, around HTTPS? | Probe: reads the port from the report and tries it over plain http, without the key |
| S3. Who connects to the app? | The app counts the addresses that open connections to it. Only Hostinger's proxy on the same machine should appear (`web.proxy` in the report) |
| S4. Can a visitor choose the address the app sees for them? | Probe: sends a made-up address in the headers a proxy normally sets, and the app says what arrived. Cloudy's sign-in limit must only trust a header the proxy sets itself |

## Safety

- Every `/spike/api/*` route needs the access key in `SPIKE_KEY`, sent as an `Authorization` header. With no key set, those routes answer 503.
- The public pages (`/`, `/spike`, `/healthz`) hold no secrets and reveal nothing about the server. An error tells a caller without the key only that it failed.
- Each heavy check runs one at a time (a second click gets "busy"), and at most three test emails are sent per start of the app.
- The build writes no host name or folder path into the app folder, and the cron jobs print no folder path or database error text (Hostinger keeps their last output). The cron lock's name is derived from the access key, so another account on the same database server cannot hold it.
- Every answer carries strict browser security headers: no framing, no outside scripts or styles, HTTPS only for a day at a time, no indexing by search engines.
- The key was generated into `.env` on this PC. `.env` is not committed.
- Database probes use tables named `spike_probe_*` and drop them. Cron runs are logged to one table, `spike_run`.
- Nothing is emailed unless you press "Send a test email".

## Run it on this PC

```bash
npm install
```

```bash
npm run build
```

```bash
node --env-file=.env dist/server.js
```

Then open <http://127.0.0.1:8799/spike>, or run the probe in a second terminal:

```bash
npm run probe -- http://127.0.0.1:8799 --quick
```

## Deploy it to Hostinger

These steps change things on GitHub and Hostinger, so they are yours to do. The menu names come from Hostinger's documentation (read 2026-11-12) and may differ slightly in hPanel.

1. **GitHub.** Create an empty private repository, then commit this folder and push it to the `main` branch.
   - If Hostinger's GitHub app was given a hand-picked list of repositories, add the new one: in hPanel's repository picker choose **Manage access**, then **Refresh repositories**.
2. **Database.** In hPanel, create a new MySQL database and user. Keep the database name, user name and password.
3. **Point the site at the new repository.** Open the `cloudy.vernatix.com` dashboard → **Deployments** → **Deployment settings**.
   - Hostinger's docs describe changing the branch there, and a **Disconnect from repository** button, but not swapping the repository in place.
   - If there is no way to pick a new repository, delete the website and add it again (Websites → Add Website → Node.js) with the new repository. The placeholder site holds nothing worth keeping.
4. **Deployment settings:**

   | Setting | Value |
   |---|---|
   | Framework preset | Hono |
   | Branch | `main` |
   | Node.js version | 22 |
   | Package manager | npm |
   | Entry file | `dist/server.js` (required for Hono) |
   | Output directory | leave empty (hPanel may not show this field for Hono) |
   | Build script | `build`, detected from `package.json` (hPanel may not show this field either) |

   Choose **Save and redeploy**. Plain **Save** only applies on the next push.

5. **Environment variables.** In the website dashboard sidebar, open **Environment variables**.
   - Import `.env.hostinger` from this folder. It holds `SPIKE_KEY` and `DB_HOST=127.0.0.1`.
   - Add `DB_NAME`, `DB_USER` and `DB_PASSWORD` by hand, from step 2.
   - **Do not import `.env`.** Its `PORT`, `HOST` and `DATA_DIR` are for this PC only and would break the test on Hostinger.
   - Optional, for the mail check: `SMTP_USER`, `SMTP_PASS`, `SMTP_TEST_TO`.
   - Saving redeploys the site.

6. **Check it started.** Open `https://cloudy.vernatix.com/spike`, paste the key from `.env.hostinger`, press **Server, folders and cron**.
7. **Cron.** In that result, find `system.cron.everyMinute.command`. It is the exact command for this server. In the website dashboard → **Advanced** → **Cron Jobs**, set the schedule manually to `* * * * *` and paste the command.
8. **Run the probe** from this PC after about 10 minutes of cron runs:

   ```bash
   npm run probe -- https://cloudy.vernatix.com
   ```

   It takes about 4 minutes and saves the results under `spike/results/`.

9. **Three follow-ups** that need time:
   - **Redeploy once** (push any small change), then run the report again. `survivedDeploy: true` on a data folder answers question 2.
   - **Leave the site alone for a few hours**, then run the probe again. The first ping is the cold start, and the report shows when the idle app was stopped.
   - **Add `system.cron.thirtyMinuteLimit.command` as a cron job once**, let it run for 45 minutes, then delete the job.

## Clean up afterwards

1. Press **Remove test data** on `/spike`. It drops the `spike_*` tables and deletes the log files.
2. Delete the cron jobs in hPanel.
3. Delete the two empty `cloudy-data` folders if Phase 1 picks a different location.
