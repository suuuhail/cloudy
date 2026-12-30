# Run CloudClipp on your Windows PC

**Time:** about 10 minutes the first time, 1 minute after that.

CloudClipp runs as one Node.js process plus a private Postgres database that lives inside the project folder. Nothing is installed as a Windows service, and nothing is reachable from the internet unless you start a tunnel yourself.

**You need:**

- Windows 10 or 11.
- **Node.js 22.12 or newer.** This PC has Node 26 at `C:\Program Files\nodejs`.
- **ffmpeg and ffprobe** (media checks and fixes). Install once with `winget install --id Gyan.FFmpeg.Essentials`, then close and reopen the terminal.
- The project folder, here `C:\Users\user\Downloads\cloudclipp`.

You don't need Docker or a separate Postgres install. `npm run db:start` runs a private Postgres from the project's own dependencies.

---

## 1. Make `node` and `npm` available in your terminal

Node is installed, but on this PC the folder isn't on `PATH`. Run this once in every new terminal, before any `npm` command.

PowerShell:

```powershell
$env:Path = 'C:\Program Files\nodejs;' + $env:Path
```

Git Bash:

```bash
export PATH="/c/Program Files/nodejs:$PATH"
```

Check it worked: `node --version` should print `v26…`.

To fix this permanently, add `C:\Program Files\nodejs` to your user `Path` in **Settings → System → About → Advanced system settings → Environment Variables**, then open a new terminal.

## 2. First-time setup

In the project folder (`cd C:\Users\user\Downloads\cloudclipp`):

```powershell
npm install
npm run setup
npm run db:start
npm run migrate
```

What each command does:

| Command | Does |
|---|---|
| `npm install` | Installs dependencies, including the Postgres binaries. |
| `npm run setup` | Creates `.env` with a new encryption key (`CLOUDCLIPP_KEK`) and auth secret, and finds ffmpeg/ffprobe. It never overwrites a value that is already set, and it never prints a secret. |
| `npm run db:start` | Starts the private Postgres on `127.0.0.1:54329`. On the first run it creates the database in `.data\pg`. Running it again when the database is already up does nothing. |
| `npm run migrate` | Creates or updates the tables and the job queues. The server refuses to start while a migration is pending and tells you to run this. |

Then check your setup:

```powershell
npm run doctor
```

Every line should say `PASS` or `WARN`. These warnings are normal at this point:

- **Encryption key:** a reminder to back up the key (see §6).
- **YouTube app credential:** not set until you add your Google client (see [connect-youtube.md](connect-youtube.md)).
- **APP_URL reachable:** the app isn't running yet.
- **Public media URL:** only needed for Instagram (see [public-media-tunnel.md](public-media-tunnel.md)).

A `FAIL` line says what to fix.

## 3. Start the app (day to day)

After a restart of your PC, start the database first. It doesn't start by itself.

```powershell
npm run db:start
npm run dev
```

`npm run dev` starts three things and keeps running in that terminal:

- the server, with the API on <http://localhost:8787>;
- the media listener on port 8788 (serves only signed media links, for Instagram);
- the web app on <http://localhost:5173>.

**Open <http://localhost:5173>.** The first time, you see **Sign up**. The first account becomes the owner. After that you see **Sign in**, and a new account needs an invite link: the owner makes one under **Users → Invite someone** and the person opens it (`/join#…`). Each person gets a workspace of their own.

Code changes reload by themselves. Stop everything with **Ctrl+C**.

### Run the built app instead (no Vite)

```powershell
npm run build
npm start
```

This serves the app and API together on port 8787. Set `APP_URL=http://localhost:8787` in `.env` first, because the server only accepts changes from the address in `APP_URL`. Then open <http://localhost:8787>.

### Try it without real accounts

Connect a **Sandbox** channel (**Channels → Connect a channel → Sandbox**). It's a fake platform built into CloudClipp. Pick a behaviour (reliable, flaky, slow, rate limited, chaos) and watch posts land under **Sandbox feed**. Turn it off with `ENABLE_SANDBOX=false` in `.env`.

To see what a visitor sees with the guest demo ([ADR 0023](../../../docs/adr/0023-temporary-guests.md)), set `ENABLE_GUEST_LOGIN=true` in `.env`, restart, sign out and press **Try it as a guest**. The button shows only once the owner's account exists.

To connect real accounts, follow [connect-instagram.md](connect-instagram.md) and [connect-youtube.md](connect-youtube.md).

## 4. Where your data lives

Everything stays in the project folder unless you change `DATA_DIR` in `.env`.

| What | Where |
|---|---|
| Settings and secrets | `.env` (never commit it; git ignores it) |
| Database files | `.data\pg\` |
| Database log | `.data\pg.log` |
| Uploaded media | `.data\media\<first 2 characters of the hash>\<sha256>` |
| Fixed copies (renditions) | `.data\media\renditions\<asset id>\` |
| Sandbox platform's posts | in the database (tables `sandbox_post` and `sandbox_part`) |
| Server log | the terminal running `npm run dev` (JSON lines; secrets are redacted) |

## 5. Stop the database

```powershell
npm run db:stop
npm run db:status
```

Stop the app (Ctrl+C) first. `db:status` prints `running`, `stopped`, or whether another program is using port 54329.

## 6. Back up

**Back up `CLOUDCLIPP_KEK` on its own, now.** It is the key that encrypts every channel's tokens and app secrets. Copy the line `CLOUDCLIPP_KEK=…` from `.env` into your password manager. Keep it separate from database backups: anyone who has both can read your tokens. If you lose the key, the data stays, but every channel has to be reconnected and every app secret entered again.

To back up everything:

1. Stop the app (Ctrl+C) and then the database (`npm run db:stop`).
2. Copy the `.data` folder and the `.env` file to your backup drive.
3. Start again with `npm run db:start` and `npm run dev`.

To restore, put both back in the project folder before `npm run db:start`.

## 7. Run the checks and tests

The database must be running (`npm run db:start`). The tests create and remove their own temporary databases, so your data isn't touched.

| Command | Checks | Time |
|---|---|---|
| `npm run typecheck` | TypeScript (strict) for shared, server and web | ~10 s |
| `npm test` | Unit, integration, engine, connector, media and web tests | ~1.5 min |
| `npm run test:chaos` | 1,000 posts on the Sandbox with crashes, restarts and platform faults; checks that nothing posts twice, late or silently | ~2 min |
| `npm run clean-room` | No code from other schedulers | ~5 s |
| `npm run build` | Production build of the web app | ~10 s |
| `npm run doctor` | Environment checks (§2) | ~5 s |

Larger chaos runs: `$env:CHAOS_N = 10000; npm run test:chaos` in PowerShell (`CHAOS_N=10000 npm run test:chaos` in Git Bash). `CHAOS_SEED` replays a run.

## 8. Troubleshooting

| You see | Do this |
|---|---|
| `'npm' is not recognized` / `npm: command not found` | Step 1 (Node on `PATH`). |
| `cannot reach the database. Is it running?` | `npm run db:start`. |
| `Database schema is not current … Run npm run migrate` | `npm run migrate`. |
| `port 54329 is used by another server` | Another Postgres uses the port. Stop it, or change the port in all three database URLs in `.env`. |
| `EADDRINUSE` on 8787, 8788 or 5173 | An older CloudClipp is still running. Close its terminal, or end the `node.exe` process in Task Manager. |
| `403` with `bad_origin` | You opened the app at an address other than `APP_URL`. Use exactly the `APP_URL` address (`localhost`, not `127.0.0.1`). |
| `/api/healthz` says 503 for the first few seconds | Normal while the engine starts; it checks that the dispatcher ticked in the last 30 s. |
