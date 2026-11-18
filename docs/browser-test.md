# Can Chrome run inside Cloudy on Hostinger?

The owner chose (2026-11-17) to try **option A** of the Content Rewards browser plans: Cloudy runs a Chrome of its own on Hostinger, started from cron, the way it already runs its own ffmpeg. Options B (a rented browser online) and C (a helper on the owner's PC, drafted as ADR 0010 and kept aside, uncommitted, in the `content rewards (temp)` upload folder) stay as fallbacks.

Nobody knows yet whether Hostinger lets Chrome run, or how much memory it may use ([hosting-facts.md](hosting-facts.md), question 11). This test finds out in one cron run, before anything else is built on it.

## What the test does

`dist/browser-check.js`, run once by a temporary cron job:

1. Unpacks the Chrome that the `@sparticuz/chromium` package brings (a headless Chrome made for servers without browser libraries) into `browser/` in the data folder. About 215 MB. Later runs find it there.
2. Starts it with the server's own libraries. If one is missing, it starts it again with the libraries packed with it. If the data folder does not allow running programs, it tries the temporary folder.
3. Opens `example.com`, then the public home page of `contentrewards.com` (where clips are submitted), and notes whether it shows a bot check ("verify you are human") to a Chrome on this server.
4. Measures how long each step takes and how much memory Chrome uses, closes Chrome, and stops anything it left running.

It signs in nowhere, fills in nothing and does not touch the database or publishing. The only thing it leaves is the unpacked Chrome, `browser-check.json` (the details) and `browser-check-contentrewards.png` (contentrewards.com as Chrome saw it), all in the data folder. It prints no folder paths, because on Hostinger those hold the account name. It gives up after 8 minutes at most.

## How to run it

1. **Commit the upload folder** that holds this test, and let Hostinger deploy it.
2. **Check the build log.** Its last line, `build-info: {…}`, should end with `"browser":{"playwright":"ok","chrome":"ok"}`. Anything else means the packages did not install: deploy again.
3. **Add a temporary cron job.** Use the same command as for `migrate.js`, with the file name changed:

   ```
   node --env-file=<the same .env path as before> <the same folder as before>/dist/browser-check.js
   ```

   Set it a few minutes ahead, at a quiet moment (not just before a scheduled post): Chrome uses memory for about a minute.
4. **Read its output** once it has run (hPanel keeps a cron job's last output). The line that matters starts with `browser-check: RESULT`. Send the whole output to the AI session.
5. **Delete the cron job.**

To remove the unpacked Chrome later, run the same command once with ` --clean` at the end. To see contentrewards.com as the server saw it, open `browser-check-contentrewards.png` in the data folder with hPanel's File Manager.

## What the result means

| Output | Meaning | Next |
|---|---|---|
| `RESULT OK: Chrome runs on this server … and contentrewards.com loaded without a bot check` | Option A works on this plan | Build the submitter on Hostinger. It needs the recording of a submission, and a decision on how Cloudy gets the Content Rewards sign-in |
| `RESULT OK: … but contentrewards.com showed it a bot check` | Chrome runs, but contentrewards.com does not let a server Chrome in | Option B or C |
| `RESULT FAILED: Chrome did not start …` | Hostinger does not let Chrome run (memory, process or file limits; the line says which step failed) | Option B or C |
| No `RESULT` line | The job was stopped from outside, most likely for memory | Option B or C |

The memory line (`Chrome used at most … MB`) also says how much room a browser task would take next to the publisher.

## Running it on a PC

The packed Chrome only runs on Linux. On a PC, point the test at an installed Chrome; it starts it with a profile of its own, never yours:

```bash
cd app
```

```bash
BROWSER_EXECUTABLE_PATH="C:/Program Files/Google/Chrome/Application/chrome.exe" npm run browser-check
```

In PowerShell, set the variable first: `$env:BROWSER_EXECUTABLE_PATH = "C:\Program Files\Google\Chrome\Application\chrome.exe"`, then `npm run browser-check`. Without `DATA_DIR` the report goes to a folder in the system's temporary folder.
