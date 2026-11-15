# ADR 0007: Bundled video tools (ffmpeg and ffprobe)

- **Date:** 2026-11-15
- **Status:** Proposed. Written by the AI session that made the change; awaiting the owner's review.

## Context

- Cloudy reads every uploaded video with ffprobe, and fixes it with ffmpeg (`docs/spec/first-run.md` §10).
- The hosting test ([hosting-facts.md](../hosting-facts.md), question 5) found **no ffmpeg and no ffprobe on Hostinger**. The ffmpeg that `ffmpeg-static` downloads does run there (FFmpeg 7.0.2 with libx264 and AAC). Nothing bundled ffprobe.
- The app only looked for `ffmpeg` and `ffprobe` on `PATH` (or in `FFMPEG_PATH` and `FFPROBE_PATH`). On Hostinger every video upload therefore failed with "Internal server error"; pictures were fine, because sharp reads them.
- Plan decision D4 (video fixing) was left open until the hosting test. [PLAN.md](../PLAN.md) §3.4 says: if FFmpeg runs, keep the probe and the fixes.

## Decision

1. **D4: keep the probe and the fixes**, as PLAN §3.4 recommends when FFmpeg runs on the plan.
2. **Both programs come from npm packages** in the `optionalDependencies` of the repository's `package.json`: `ffmpeg-static` (already there) and `@ffprobe-installer/ffprobe` (new, pinned). Hostinger's build installs them; nothing is set in hPanel.
3. **Which program runs**, for each tool: the path in `FFMPEG_PATH` / `FFPROBE_PATH`, else the program the package brought, else the bare name on `PATH` (`app/apps/server/src/media/bundled-tools.ts`). A PC whose `.env` sets both paths behaves as before.
4. **When ffprobe cannot start**, an upload answers `503 media_tools_unavailable` with a plain message, instead of a bare 500 or "this video may be damaged".
5. **The build reports** in `dist/build-info.json` (and so in the build log) whether each package's program is there. The doctor (Settings → System) checks the same programs the media service runs.

## Consequences

- **Size.** The Linux ffprobe is 29 MB to download and 79 MB on disk, on top of the ffmpeg already installed.
- **Licence.** Both programs are static GPL-3.0 builds. Cloudy is private and nothing is distributed; revisit if that ever changes.
- **Execute right.** The Linux ffprobe sits in its npm package without the right to run. The package's install script sets it (Hostinger's npm runs install scripts), and Cloudy sets it at start-up when it is missing.
- **Supply chain.** The ffprobe program travels inside the npm package, covered by the lockfile's integrity hash. `ffmpeg-static` still downloads its program at install time with no checksum: plan item H15 stays open.
- **Not measured on Hostinger yet:** that this ffprobe runs there. The check after the next deploy is in [hostinger-deploy.md](../hostinger-deploy.md), "Video tools".
- **Spec to update by the owner:** `docs/spec/first-run.md` §4 gives `FFMPEG_PATH` / `FFPROBE_PATH` the default "found on PATH"; it should say "the bundled program, else found on PATH". PLAN D4 should be marked decided when this record is accepted.
- **Not decided here:** bounds on a conversion's size and CPU (plan item H8).
